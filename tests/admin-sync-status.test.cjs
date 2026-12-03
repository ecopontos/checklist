const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function loadAdmin(overrides = {}) {
  const html = fs.readFileSync('admin.html', 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  const elements = new Map();
  const timers = [];
  const db = {
    db: { exec: () => [] },
    getUnsyncedColetas: () => [],
    getCadastroPendenteCount: () => 0,
    listarOperacoesCadastroPendentes: () => [],
    downloadDatabase() {},
    ...overrides.db
  };
  const context = vm.createContext({
    console,
    window: {},
    document: {
      getElementById(id) {
        assert.ok(ids.has(id), `Elemento ausente no HTML: ${id}`);
        if (!elements.has(id)) {
          elements.set(id, { textContent: '', className: '', value: '', style: {} });
        }
        return elements.get(id);
      }
    },
    localStorage: { removeItem() {} },
    confirm: () => false,
    alert() {},
    location: { reload() {} },
    setTimeout(fn, delay) {
      const timer = { fn, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { timer.cleared = true; },
    db,
    decodeLegacyCsvBytes: () => '',
    getGasUrl: () => 'https://example.test/gas',
    setGasUrl() {},
    getGasRouteToken: () => 'token',
    setGasRouteToken() {},
    getGasStatus: async () => ({ ok: true, apiVersion: 18, routeChangesConfigured: true }),
    syncCadastro: async () => ({ ok: true, enviados: 0, recebidos: 0 }),
    REQUIRED_GAS_API_VERSION: 18,
    getApelido: () => '',
    setApelido() {},
    ...overrides
  });
  const inline = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  const source = inline[1]
    .replace(/^\s*import[\s\S]*?from '.\/google-sync\.js';\s*$/m, '')
    .replace(/^\s*import[\s\S]*?from '.\/instance-identity\.js';\s*$/m, '')
    .replace(/\n\s*init\(\);\s*$/, '');
  vm.runInContext(source, context);
  return { context, elements, timers };
}

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('status do GAS chega e sincronizacao demorada continua ate aplicar o resultado', async () => {
  let finishSync;
  const admin = loadAdmin({
    syncCadastro: (_db, ...resto) => {
      assert.equal(resto.length, 0, 'o cadastro é sincronizado sem opções de importação');
      return new Promise(resolve => { finishSync = resolve; });
    }
  });

  const update = admin.context.window.verificarSincronizacao();
  await nextTurn();

  assert.match(admin.elements.get('gasVersionStatus').textContent, /v18: compatível/i);
  assert.match(admin.elements.get('tokenStatus').textContent, /Token do cadastro: configurado/i);

  const delayNotice = admin.timers.find(timer => !timer.cleared);
  assert.ok(delayNotice, 'a sincronização deve ter um aviso de demora');
  assert.equal(delayNotice.delay, 10000);
  delayNotice.fn();
  assert.match(admin.elements.get('syncStatusText').textContent, /continua em segundo plano/i);

  finishSync({ ok: true, recebidos: 7 });
  await update;
  assert.match(admin.elements.get('syncStatusText').textContent, /7 registro\(s\) recebido\(s\)/i);
});

test('falhas inesperadas viram erro visivel em vez de manter verificando', async () => {
  const admin = loadAdmin({
    getGasStatus: async () => { throw new Error('status indisponível'); },
    syncCadastro: async () => { throw new Error('cadastro indisponível'); }
  });

  await admin.context.window.verificarSincronizacao();

  assert.match(admin.elements.get('gasVersionStatus').textContent, /status indisponível/i);
  assert.match(admin.elements.get('tokenStatus').textContent, /GAS indisponível/i);
  assert.match(admin.elements.get('syncStatusText').textContent, /cadastro indisponível/i);
});

test('aponta GAS antigo e token ausente no GAS ou no app', async () => {
  let admin = loadAdmin({ getGasStatus: async () => ({ ok: true, apiVersion: 17, routeChangesConfigured: false }) });
  await admin.context.window.verificarSincronizacao();
  assert.match(admin.elements.get('gasVersionStatus').textContent, /v17: atualização v18 necessária/i);
  assert.match(admin.elements.get('tokenStatus').textContent, /ROUTE_CHANGES_TOKEN não configurado no GAS/);

  admin = loadAdmin({ getGasRouteToken: () => '' });
  await admin.context.window.verificarSincronizacao();
  assert.match(admin.elements.get('tokenStatus').textContent, /informe o token neste app/);
});

test('verificacao antiga conclui sem sobrescrever os indicadores da mais nova', async () => {
  let finishOldGas, finishOldSync;
  let gasCalls = 0, syncCalls = 0;
  const admin = loadAdmin({
    getGasStatus: () => ++gasCalls === 1
      ? new Promise(resolve => { finishOldGas = resolve; })
      : Promise.resolve({ ok: true, apiVersion: 18, routeChangesConfigured: true }),
    syncCadastro: () => ++syncCalls === 1
      ? new Promise(resolve => { finishOldSync = resolve; })
      : Promise.resolve({ ok: true, recebidos: 0 })
  });

  const oldUpdate = admin.context.window.verificarSincronizacao();
  await nextTurn();
  await admin.context.window.verificarSincronizacao();

  assert.match(admin.elements.get('gasVersionStatus').textContent, /v18: compatível/i);
  assert.match(admin.elements.get('syncStatusText').textContent, /Cadastro compartilhado em dia/i);

  const oldDelayNotice = admin.timers.find(timer => !timer.cleared);
  oldDelayNotice.fn();
  finishOldGas({ ok: true, apiVersion: 9, routeChangesConfigured: false });
  finishOldSync({ ok: false, error: 'rede antiga' });
  await oldUpdate;

  assert.match(admin.elements.get('gasVersionStatus').textContent, /v18: compatível/i);
  assert.match(admin.elements.get('tokenStatus').textContent, /configurado/i);
  assert.match(admin.elements.get('syncStatusText').textContent, /Cadastro compartilhado em dia/i);
});
