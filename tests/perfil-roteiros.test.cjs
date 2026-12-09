const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const storage = new Map();
const requests = [];
let fetchImpl = async () => { throw new Error('fetch nao deveria ser chamado'); };
const context = vm.createContext({
  console, window: undefined, globalThis: null,
  localStorage: { getItem: k => storage.has(k) ? storage.get(k) : null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) },
  Date, Math, JSON, Object, Array, Number, String, Boolean, Error, Map, Set,
  Uint8Array, TextEncoder, TextDecoder, setTimeout, clearTimeout, AbortController,
  crypto: require('crypto').webcrypto,
  Papa: require('../vendor/papaparse.min.js'),
  initSqlJs: async () => require('../vendor/sql-wasm.js')({ locateFile: f => path.join(process.cwd(), 'vendor', f) }),
  fetch: async (url, options) => { requests.push(url); return fetchImpl(url, options); }
});
context.globalThis = context;

const cache = new Map();
async function load(filename) {
  if (cache.has(filename)) return cache.get(filename).namespace;
  const mod = new vm.SourceTextModule(fs.readFileSync(filename, 'utf8'), { context, identifier: filename });
  cache.set(filename, mod);
  await mod.link(async spec => {
    const dep = spec.replace(/^\.\//, '');
    await load(dep);
    return cache.get(dep);
  });
  await mod.evaluate();
  return mod.namespace;
}

const HEADER = 'Fonte;idRota;Inativo;Ordem;Roteiro;Cliente;logradouro;Número;CEP;Complemento;Telefone1;Telefone2;TipoResiduo';
const linha = (id, roteiro, ordem, inativo = 0) => `${roteiro}-${ordem};${id};${inativo};${ordem};${roteiro};Cliente ${id};Rua A;10;88000000;;;;Vidro`;

(async () => {
  const db = (await load('database.js')).default;
  await db.init();
  const sync = await load('google-sync.js');
  const perfil = await load('clientes.js');

  // --- Paradas da PJ (banco local) ---
  db.importRoteirosCsv([HEADER, linha('10', 'SAT02', 3), linha('11', 'SAT01', 5), linha('12', 'SAT01', 1, 1), linha('13', 'SAT03', 1)].join('\r\n'));
  const pj = db.salvarEntidadeCadastro('pj', { nome: 'Condomínio Alfa' });
  const outraPj = db.salvarEntidadeCadastro('pj', { nome: 'Escola Beta' });
  const pf = db.salvarEntidadeCadastro('pf', { nome: 'Síndica' });
  db.salvarEntidadeCadastro('vinculo', { pj_id: pj.id, pf_id: pf.id, tipo_contato: 'Síndica' });
  db.salvarEntidadeCadastro('vinculo', { pj_id: outraPj.id, pf_id: pf.id, tipo_contato: '' });
  for (const [idRota, pjId] of [['10', pj.id], ['11', pj.id], ['12', pj.id], ['13', outraPj.id]]) {
    db.db.run('UPDATE clientes SET pj_id = ? WHERE id_rota = ?', [pjId, idRota]);
  }
  db.saveColetaOperation({ operationId: 'op1', data: '2026-11-01', roteiro: 'SAT01',
    entries: [{ id_rota: '11', quantidade: 2, intercorrencia: '', cliente: 'Cliente 11', sync_id: 's1' }] });
  db.saveColetaOperation({ operationId: 'op2', data: '2026-12-01', roteiro: 'SAT01',
    entries: [{ id_rota: '11', quantidade: 0, intercorrencia: '3', cliente: 'Cliente 11', sync_id: 's2' }] });

  const paradas = db.getParadasDasPjs([pj.id]);
  assert.deepStrictEqual(paradas.map(p => [p.id_rota, p.roteiro, p.ativo]),
    [['11', 'SAT01', true], ['10', 'SAT02', true], ['12', 'SAT01', false]], 'ativas primeiro, por roteiro e ordem');
  assert.deepStrictEqual({ ...paradas[0].ultimaColetaLocal }, { data: '2026-12-01', quantidade: 0, intercorrencia: '3' });
  assert.strictEqual(paradas[1].ultimaColetaLocal, null);
  assert.strictEqual(db.getParadasDasPjs([]).length, 0);

  // --- PJs exibidas no perfil ---
  assert.deepStrictEqual(Array.from(perfil.pjsDoPerfil(db, 'pj', pj.id)), [pj.id]);
  assert.deepStrictEqual(Array.from(perfil.pjsDoPerfil(db, 'pf', pf.id)).sort(), [pj.id, outraPj.id].sort());
  assert.deepStrictEqual(Array.from(perfil.pjsDoPerfil(db, 'pf', '')), []);

  // --- Mescla local x planilha e texto exibido ---
  const local = { ultimaColetaLocal: { data: '2026-12-01', quantidade: 0, intercorrencia: '3' } };
  assert.strictEqual(perfil.ultimaColetaDaParada(local, { data: '2026-11-20', quantidade: 4 }).origem, 'aparelho', 'coleta local mais nova vence');
  assert.strictEqual(perfil.ultimaColetaDaParada(local, { data: '2026-12-01', quantidade: 1 }).origem, 'planilha', 'empate fica com a planilha');
  assert.strictEqual(perfil.ultimaColetaDaParada({ ultimaColetaLocal: null }, null), null);
  assert.strictEqual(perfil.descreverUltimaColeta(null), 'Sem coleta registrada');
  assert.strictEqual(perfil.descreverUltimaColeta({ data: '2026-12-01', quantidade: 0, intercorrencia: '1,3' }),
    '01/12/2026 · 0 contentores · Intercorrência: Recipiente ausente, Recipiente quebrado');
  assert.strictEqual(perfil.descreverUltimaColeta({ data: '2026-12-05', quantidade: 1, intercorrencia: '' }), '05/12/2026 · 1 contentor');
  assert.strictEqual(perfil.descreverUltimaColeta({ data: '2026-12-05', quantidade: 2, intercorrencia: 'Portão fechado' }),
    '05/12/2026 · 2 contentores · Intercorrência: Portão fechado');

  // --- google-sync: consulta ultimaColetaPontos ---
  assert.strictEqual((await sync.getUltimaColetaPontos(['1'])).error, 'URL do GAS não configurada');
  storage.set('app3_gas_url', 'https://gas.example/exec');
  let resposta = { ok: true, apiVersion: 18, source: 'ultimaColetaPontos',
    data: [{ id_rota: '11', data: '2026-12-02', quantidade: 3, intercorrencia: '', roteiro: 'SAT01' }] };
  fetchImpl = async () => ({ ok: true, json: async () => resposta });
  const ok = await sync.getUltimaColetaPontos(['11', '10', '11', '']);
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.data[0].quantidade, 3);
  assert.ok(requests.at(-1).startsWith('https://gas.example/exec?action=ultimaColetaPontos&idRotas=11%2C10&'));

  resposta = { ...resposta, apiVersion: 17 };
  assert.match((await sync.getUltimaColetaPontos(['11'])).error, /API 18/);
  resposta = { ok: true, apiVersion: 18, source: 'ultimaColetaPontos', data: [{ id_rota: 'OUTRO', data: '2026-12-02' }] };
  assert.match((await sync.getUltimaColetaPontos(['11'])).error, /inválida/);

  requests.length = 0;
  resposta = { ok: true, apiVersion: 18, source: 'ultimaColetaPontos', data: [] };
  await sync.getUltimaColetaPontos(Array.from({ length: 150 }, (_, i) => 'P' + i));
  assert.strictEqual(requests.length, 2, 'pede em lotes de 100');

  // --- HTML tem o bloco do perfil ---
  const html = fs.readFileSync('clientes.html', 'utf8');
  for (const id of ['roteirosPessoa', 'roteirosLista', 'roteirosStatus', 'atualizarRoteiros']) assert.match(html, new RegExp('id="' + id + '"'));

  console.log('perfil do cliente: roteiros, última coleta local + planilha e consulta ultimaColetaPontos: OK');
})().catch(error => { console.error(error); process.exit(1); });
