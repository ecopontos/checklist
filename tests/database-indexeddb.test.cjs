const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { fakeIndexedDB, originLocks } = require('./helpers/browser-env.cjs');

async function setup({ idb = fakeIndexedDB(), storage = new Map(), browser, fetch } = {}) {
  const context = vm.createContext({ console, crypto: require('node:crypto').webcrypto,
    ...browser, fetch, setTimeout, clearTimeout, AbortController,
    indexedDB: idb,
    localStorage: { getItem: k => storage.get(k) ?? null, removeItem: k => storage.delete(k), setItem: (k, v) => storage.set(k, v) },
    initSqlJs: () => require('../vendor/sql-wasm.js')({ locateFile: f => path.resolve('vendor', f) })
  });
  const mod = new vm.SourceTextModule(fs.readFileSync('database.js', 'utf8'), { context });
  await mod.link(() => {}); await mod.evaluate();
  const db = mod.namespace.default;
  if (!browser) await db.init();
  async function loadSync() {
    const identity = new vm.SourceTextModule(fs.readFileSync('instance-identity.js', 'utf8'), { context });
    await identity.link(() => {});
    await identity.evaluate();
    const sync = new vm.SourceTextModule(fs.readFileSync('google-sync.js', 'utf8'), { context });
    await sync.link(specifier => specifier.includes('instance-identity') ? identity : mod);
    await sync.evaluate();
    return sync.namespace;
  }
  return { db, idb, storage, loadSync };
}

const nomes = db => db.getRoteiros().map(r => r.nome);

function browserTab(locks) {
  const window = new EventTarget();
  const document = new EventTarget();
  const notices = [];
  const downloads = [];
  document.body = { append: node => notices.push(node), appendChild() {}, removeChild() {} };
  document.createElement = tag => ({
    style: {}, children: [], setAttribute() {},
    append(...children) { this.children.push(...children); },
    remove() { notices.splice(notices.indexOf(this), 1); },
    addEventListener(event, callback) { this[event] = callback; },
    ...(tag === 'a' ? { click() { downloads.push(this.download); } } : {})
  });
  const blobs = [];
  const URL = {
    createObjectURL(blob) { blobs.push(blob); return 'blob:backup'; },
    revokeObjectURL() {}
  };
  return { window, document, navigator: { locks }, notices, downloads, blobs, Blob, URL };
}

test('segunda aba espera a saída da primeira e recupera coleta offline e outbox para sincronizar', async () => {
  const locks = originLocks();
  const first = browserTab(locks);
  const second = browserTab(locks);
  const a = await setup({ browser: first });
  const b = await setup({ idb: a.idb, storage: a.storage, browser: second });
  await a.db.init();
  await assert.rejects(b.db.init(), /outra aba/);
  assert.equal(second.notices.length, 1);
  assert.equal(b.db.db, null);

  const { id } = a.db.criarRoteiro('SAT01');
  a.db.criarPonto({ idRota: 'P1', cliente: 'Ponto', roteiroId: id });
  await a.db.saveColetaOperation({ operationId: 'offline', data: '2026-10-01', roteiro: 'SAT01',
    entries: [{ id_rota: 'P1', quantidade: 1, cliente: 'Ponto', sync_id: 'coleta-1' }] });
  a.db.salvarEntidadeCadastro('pj', { nome: 'Cadastro offline' });
  await a.db.flush({ exigirPersistencia: true });

  first.window.dispatchEvent(new Event('pagehide'));
  const sent = [];
  a.storage.set('app3_gas_url', 'https://example.test/exec');
  const transferred = await setup({
    idb: a.idb, storage: a.storage, browser: browserTab(locks),
    fetch: async (_url, request) => {
      sent.push(...JSON.parse(request.body).coletas.map(item => item.sync_id));
      return { ok: true, json: async () => ({ ok: true, count: 1 }) };
    }
  });
  await transferred.db.init();
  assert.equal(transferred.db.getUnsyncedColetas()[0].sync_id, 'coleta-1');
  assert.equal(transferred.db.listarOperacoesCadastroPendentes().length, 1);
  assert.throws(() => a.db.save(), /recarregue/i);
  const { syncPendingColetas } = await transferred.loadSync();
  assert.equal((await syncPendingColetas(transferred.db)).ok, true);
  assert.deepEqual(sent, ['coleta-1']);
  const persisted = await setup({ idb: a.idb, storage: a.storage, browser: browserTab(locks) });
  await persisted.db.init({ somenteLeitura: true });
  assert.equal(persisted.db.getUnsyncedColetas().length, 0);
  assert.equal(persisted.db.listarOperacoesCadastroPendentes().length, 1);
});

test('falha de IndexedDB mantém gravação pendente, protege a saída e permite repetir', async () => {
  const locks = originLocks();
  const first = browserTab(locks);
  const a = await setup({ browser: first });
  await a.db.init();
  a.idb.setFailWrites(true);
  a.db.addRoteiro('SAT01');
  await assert.rejects(a.db.flush({ exigirPersistencia: true }), /abortada/);
  assert.equal(a.db.hasPendingWrites(), true);
  const backup = first.notices[0].children.find(node => node.textContent === 'Baixar backup');
  backup.click();
  assert.match(first.downloads[0], /satelite_v3_backup_.*\.db/);
  const SQL = await require('../vendor/sql-wasm.js')({ locateFile: f => path.resolve('vendor', f) });
  const snapshot = new SQL.Database(new Uint8Array(await first.blobs[0].arrayBuffer()));
  assert.equal(snapshot.exec('SELECT nome FROM roteiros')[0].values[0][0], 'SAT01');
  snapshot.close();
  const beforeUnload = new Event('beforeunload', { cancelable: true });
  Object.defineProperty(beforeUnload, 'returnValue', { writable: true });
  first.window.dispatchEvent(beforeUnload);
  assert.equal(beforeUnload.defaultPrevented, true);
  first.window.dispatchEvent(new Event('pagehide'));
  const other = await setup({ idb: a.idb, storage: a.storage, browser: browserTab(locks) });
  await assert.rejects(other.db.init(), /outra aba/);
  a.idb.setFailWrites(false);
  const retry = first.notices[0].children.find(node => node.textContent === 'Tentar salvar novamente');
  retry.click();
  assert.equal(retry.disabled, true);
  await a.db.flush({ exigirPersistencia: true });
  assert.equal(a.db.hasPendingWrites(), false);
  assert.equal(first.notices.length, 0);
});

test('browser sem Web Locks ou IndexedDB acessível para antes de abrir o banco', async () => {
  for (const [browser, idb] of [
    [browserTab(), fakeIndexedDB()],
    [browserTab(originLocks()), { open() { throw new Error('IndexedDB bloqueado'); } }]
  ]) {
    const { db, storage } = await setup({ browser, idb });
    await assert.rejects(db.init(), /navegador|armazenamento/i);
    assert.equal(db.db, null);
    assert.equal(storage.has('app3_db'), false);
    assert.equal(browser.notices.length, 1);
  }
});

test('impressão lê o retrato persistido sem tomar o bloqueio ou gravar dados', async () => {
  const locks = originLocks();
  const active = await setup({ browser: browserTab(locks) });
  await active.db.init();
  active.db.addRoteiro('SAT01');
  await active.db.flush({ exigirPersistencia: true });
  const print = await setup({ idb: active.idb, storage: active.storage, browser: browserTab(locks) });
  await print.db.init({ somenteLeitura: true });
  assert.deepEqual(nomes(print.db), ['SAT01']);
  assert.throws(() => print.db.save(), /somente leitura/);
  await assert.rejects(print.db.resetStorage(), /somente leitura/);
  active.db.addRoteiro('SAT02');
  await active.db.flush({ exigirPersistencia: true });
  assert.deepEqual(nomes(print.db), ['SAT01']);
});

test('atualização aguarda aba antiga, preserva o banco e impede reabrir a versão 1', async () => {
  const legacy = await setup({ idb: null });
  legacy.db.addRoteiro('Legado');
  const idb = fakeIndexedDB({ initialVersion: 1, blockUpgrade: true });
  idb.data.set('app3_db', new Uint8Array(JSON.parse(legacy.storage.get('app3_db'))));
  const locks = originLocks();
  const first = browserTab(locks);
  const blocked = await setup({ idb, browser: first });
  await assert.rejects(blocked.db.init(), /feche.*versão anterior/i);
  assert.equal(first.notices.length, 1);
  assert.equal(blocked.db.db, null);
  assert.equal(idb.version, 1);

  idb.unblockUpgrade();
  assert.equal(idb.version, 2);
  assert.equal(idb.closed, 1, 'a abertura tardia deve fechar imediatamente');
  const reloaded = await setup({ idb, browser: browserTab(locks) });
  await reloaded.db.init();
  assert.deepEqual(nomes(reloaded.db), ['Legado']);
  await assert.rejects(new Promise((resolve, reject) => {
    const oldRequest = idb.open('satelite-checklist', 1);
    oldRequest.onsuccess = resolve;
    oldRequest.onerror = () => reject(oldRequest.error);
  }), { name: 'VersionError' });
});

test('grava no IndexedDB e recarrega de lá, sem usar o localStorage', async () => {
  const h = await setup();
  h.db.addRoteiro('SAT01');
  assert.equal(h.db.hasPendingWrites(), true);
  await h.db.flush();
  assert.equal(h.db.hasPendingWrites(), false);
  assert.equal(h.storage.has('app3_db'), false);
  assert.ok(h.idb.data.get('app3_db').length > 0);

  const reloaded = await setup({ idb: h.idb, storage: h.storage });
  assert.deepEqual(nomes(reloaded.db), ['SAT01']);
});

test('migra o banco antigo do localStorage para o IndexedDB e libera o localStorage', async () => {
  const legacy = await setup({ idb: null });
  legacy.db.addRoteiro('LEGADO');
  assert.ok(legacy.storage.has('app3_db'));

  const h = await setup({ storage: legacy.storage });
  assert.deepEqual(nomes(h.db), ['LEGADO']);
  assert.equal(h.storage.has('app3_db'), false);
  assert.ok(h.idb.data.has('app3_db'));
});

test('banco antigo que reaparece depois da migracao vira copia de seguranca, sem sobrescrever', async () => {
  const h = await setup();
  h.db.addRoteiro('ATUAL');
  await h.db.flush();

  const legacy = await setup({ idb: null });
  legacy.db.addRoteiro('ANTIGO');
  h.storage.set('app3_db', legacy.storage.get('app3_db'));

  const reloaded = await setup({ idb: h.idb, storage: h.storage });
  assert.deepEqual(nomes(reloaded.db), ['ATUAL']);
  assert.equal(h.storage.has('app3_db'), false);
  const backups = [...h.idb.data.keys()].filter(k => k.startsWith('app3_db_localstorage_'));
  assert.equal(backups.length, 1);
});

test('saves seguidos sao coalescidos e o ultimo estado prevalece', async () => {
  const h = await setup();
  h.db.addRoteiro('A'); h.db.addRoteiro('B'); h.db.addRoteiro('C');
  await h.db.flush();
  const reloaded = await setup({ idb: h.idb, storage: h.storage });
  assert.deepEqual(nomes(reloaded.db).sort(), ['A', 'B', 'C']);
});

test('resetStorage apaga o banco e ignora saves posteriores', async () => {
  const h = await setup();
  h.db.addRoteiro('X');
  await h.db.resetStorage();
  h.db.addRoteiro('Y');
  await h.db.flush();
  assert.equal(h.idb.data.has('app3_db'), false);
  const reloaded = await setup({ idb: h.idb, storage: h.storage });
  assert.equal(nomes(reloaded.db).length, 0);
});

for (const indexedDb of [true, false]) {
  test(`resetStorage remove os marcadores do Drive (${indexedDb ? 'IndexedDB' : 'localStorage'})`, async () => {
    const h = await setup({ idb: indexedDb ? fakeIndexedDB() : null });
    h.db.addRoteiro('SAT01');
    h.storage.set('app3_last_drive_sync', '2026-09-25T10:00:00Z');
    h.storage.set('app3_last_roteiros_csv_drive_sync', '2026-09-25T10:00:00Z');
    h.storage.set('app3_cadastro_rev', '541');
    h.storage.set('app3_gas_url', 'https://gas.example/exec');
    h.storage.set('app3_gas_route_token', 'token-preservado');

    await h.db.resetStorage();

    assert.equal(h.storage.has('app3_cadastro_rev'), false);
    assert.equal(h.storage.has('app3_last_drive_sync'), false);
    assert.equal(h.storage.has('app3_last_roteiros_csv_drive_sync'), false);
    assert.equal(h.storage.get('app3_gas_url'), 'https://gas.example/exec');
    assert.equal(h.storage.get('app3_gas_route_token'), 'token-preservado');
  });
}

test('outbox de cadastro PJ sobrevive a fechar e reabrir IndexedDB', async () => {
  const h = await setup();
  h.db.salvarEntidadeCadastro('pj', { nome: 'Persistente' });
  await h.db.flush();
  const reloaded = await setup({ idb: h.idb, storage: h.storage });
  assert.equal(reloaded.db.listarEntidadesCadastro('pj')[0].nome, 'Persistente');
  assert.equal(reloaded.db.listarOperacoesCadastroPendentes().length, 1);
});

test('cursor de pontos acompanha o retrato do IndexedDB em falha, reabertura e reset', async () => {
  const gas = require('./helpers/gas-mock.cjs').harness({ migrado: true });
  const idb = fakeIndexedDB();
  const storage = new Map([['app3_gas_url', 'https://gas.test/exec'], ['app3_gas_route_token', gas.token],
    ['app3_cadastro_rev', '900']]);
  const since = [];
  let falhar = true;
  const fetch = async (url, options) => {
    if (!options.body) return { ok: true, json: async () => JSON.parse(gas.context.doGet({
      parameter: Object.fromEntries(new URL(url).searchParams)
    }).value) };
    const body = JSON.parse(options.body);
    if (body.action === 'cadastroSync') {
      since.push(body.since);
      idb.setFailWrites(falhar);
    }
    return { ok: true, json: async () => JSON.parse(gas.context.doPost({ postData: { contents: options.body } }).value) };
  };
  const data = '2026-10-01T00:00:00Z';
  gas.sync({ roteiros: [{ chave: 'SAT', nome: 'SAT', editado_em: data, origem: 'outro' }] });
  const abrir = () => setup({ idb, storage, fetch });
  const sincronizar = async h => (await h.loadSync()).syncCadastro(h.db);
  const a = await abrir();
  await a.db.flush();
  const falha = await sincronizar(a);
  assert.deepEqual(since, [0], 'cursor legado pode estar adiantado');
  assert.equal(falha.ok, false);
  falhar = false;
  idb.setFailWrites(false);
  const b = await abrir();
  assert.equal(b.db.getCadastroRev(), 0);
  assert.equal(b.db.getRoteiros().length, 0);
  assert.equal((await sincronizar(b)).ok, true);
  assert.ok(b.db.getCadastroRev() > 0);
  const c = await abrir();
  assert.equal(c.db.getCadastroRev(), b.db.getCadastroRev());
  assert.deepEqual(nomes(c.db), ['SAT']);
  await c.db.resetStorage();
  const d = await abrir();
  assert.equal((await sincronizar(d)).ok, true);
  assert.deepEqual(since, [0, 0, 0]);
  assert.deepEqual(nomes(d.db), ['SAT']);
});
