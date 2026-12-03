const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

async function setup() {
  const storage = new Map();
  const context = vm.createContext({ console, crypto: require('node:crypto').webcrypto,
    localStorage: { getItem: k => storage.get(k) ?? null, removeItem: k => storage.delete(k), setItem: (k, v) => storage.set(k, v) },
    initSqlJs: () => require('../vendor/sql-wasm.js')({ locateFile: f => path.resolve('vendor', f) }) });
  const mod = new vm.SourceTextModule(fs.readFileSync('database.js', 'utf8'), { context });
  await mod.link(() => {}); await mod.evaluate();
  const db = mod.namespace.default; await db.init();
  return db;
}

const ponto = (db, id) => db.getClienteByIdRota(id);
// Roteiro SAT01 com as paradas '1' (A) e '2' (B), criadas pelo próprio app.
function baseSat01(db) {
  const rid = db.criarRoteiro('SAT01', 'Vidro').id;
  db.criarPonto({ idRota: '1', cliente: 'A', roteiroId: rid, ordem: 1 });
  db.criarPonto({ idRota: '2', cliente: 'B', roteiroId: rid, ordem: 2 });
  return rid;
}

test('novo ponto ganha id APP-UUID, vai para o fim do roteiro e pode ser reordenado', async () => {
  const db = await setup();
  const rid = baseSat01(db);
  const novo = db.criarPonto({ cliente: '  Padaria   Nova ', roteiroId: rid, telefone1: '48999990000' });
  assert.match(novo, /^APP-[a-f0-9-]{36}$/i);
  const outro = db.criarPonto({ cliente: 'Outro', roteiroId: rid });
  assert.equal(ponto(db, novo).cliente, 'Padaria Nova');
  assert.equal(Number(ponto(db, novo).ordem), 3);
  assert.ok(ponto(db, novo).editado_em);
  assert.throws(() => db.criarPonto({ idRota: '1', cliente: 'X', roteiroId: rid }), /Já existe/);
  assert.throws(() => db.criarPonto({ cliente: '', roteiroId: rid }), /nome do cliente/);
  const r = db.applyRoteiroOrder(rid, [novo, '1', '2', outro]);
  assert.equal(r.count > 0, true);
});

test('ponto excluido vira lapide; com coletas so pode ser inativado', async () => {
  const db = await setup();
  baseSat01(db);
  db.saveColetaOperation({ operationId: 'op', data: '2026-10-01', roteiro: 'SAT01',
    entries: [{ id_rota: '2', quantidade: 1, intercorrencia: '', cliente: 'B', sync_id: 's1' }] });
  assert.throws(() => db.excluirPonto('2'), /coletas/);
  db.excluirPonto('1');
  assert.equal(ponto(db, '1'), null);
  assert.ok(db.getCadastroPendenteCount() >= 1, 'a exclusao fica pendente para os outros aparelhos');
  db.criarPonto({ idRota: '1', cliente: 'Recriado', roteiroId: ponto(db, '2').roteiro_id });
  assert.equal(ponto(db, '1').cliente, 'Recriado');
});

test('roteiro: criar, renomear com alias e tipo de residuo', async () => {
  const db = await setup();
  baseSat01(db);
  const sat = db.getRoteiros().find(r => r.nome === 'SAT01');
  const criado = db.criarRoteiro('NOVO', 'Organicos');
  assert.equal(criado.tipo_residuo, 'Organicos');
  assert.throws(() => db.criarRoteiro('novo'), /Já existe/);
  assert.throws(() => db.criarRoteiro('  '), /nome do roteiro/);

  db.atualizarRoteiro(sat.id, { nome: 'SAT-01', tipoResiduo: 'Organicos' });
  assert.throws(() => db.atualizarRoteiro(sat.id, { nome: 'NOVO' }), /Já existe/);
  const nomes = db.getRoteiros().map(x => x.nome).sort();
  assert.deepEqual([...nomes], ['NOVO', 'SAT-01']);
  assert.equal(db.getRoteiros().find(x => x.id === sat.id).tipo_residuo, 'Organicos');
  assert.equal(ponto(db, '1').roteiro_nome, 'SAT-01', 'as paradas acompanham o roteiro renomeado');
});

test('id_rota so aceita letras, numeros, ponto, hifen e sublinhado (ate 64)', async () => {
  const db = await setup();
  const rid = db.criarRoteiro('SAT01').id;
  for (const ruim of ["x');alert(1);//", 'a b', '<img>', 'x'.repeat(65), 'ação']) {
    assert.throws(() => db.criarPonto({ idRota: ruim, cliente: 'X', roteiroId: rid }), /ID Rota inválido/, ruim);
  }
  assert.equal(db.criarPonto({ idRota: '  123  ', cliente: 'Aparado', roteiroId: rid }), '123');
  assert.equal(db.criarPonto({ idRota: 'APP-9.x_1', cliente: 'Ok', roteiroId: rid }), 'APP-9.x_1');
  assert.equal(ponto(db, '123').cliente, 'Aparado');
});

test('cadastro local salva PJ e cria operação durável', async () => {
  const db = await setup();
  const pj = db.salvarEntidadeCadastro('pj', { nome: 'Acme', idPJ: 'LEG-1', endereco: 'Rua A', telefone1: '48999990000' });
  assert.ok(pj.id);
  assert.equal(db.listarEntidadesCadastro('pj')[0].nome, 'Acme');
  const ops = db.listarOperacoesCadastroPendentes();
  assert.equal(ops.length, 1);
  assert.equal(ops[0].tipo, 'pj');
  assert.equal(ops[0].id, pj.id);
  assert.equal(ops[0].dados.nome, 'Acme');
  assert.equal(typeof ops[0].revBase, 'number');
});

test('cadastro permite PF compartilhada e retirada isolada de vínculo', async () => {
  const db = await setup();
  const pj1 = db.salvarEntidadeCadastro('pj', { nome: 'A' });
  const pj2 = db.salvarEntidadeCadastro('pj', { nome: 'B' });
  const pf = db.salvarEntidadeCadastro('pf', { nome: 'Maria', telefone1: '48999990000' });
  const v1 = db.salvarEntidadeCadastro('vinculo', { pj_id: pj1.id, pf_id: pf.id, TipoContato: 'Gestora' });
  const v2 = db.salvarEntidadeCadastro('vinculo', { pj_id: pj2.id, pf_id: pf.id, TipoContato: 'Financeiro' });
  assert.equal(db.listarEntidadesCadastro('vinculo').length, 2);
  db.retirarEntidadeCadastro('vinculo', v1.id);
  assert.equal(db.listarEntidadesCadastro('vinculo').length, 1);
  assert.equal(db.listarEntidadesCadastro('vinculo')[0].id, v2.id);
});

test('retirada de PJ em uso devolve dependências ativas', async () => {
  const db = await setup();
  const pj = db.salvarEntidadeCadastro('pj', { nome: 'A' });
  const roteiro = db.criarRoteiro('R');
  db.criarPonto({ cliente: 'A', roteiroId: roteiro.id, pj_id: pj.id });
  assert.throws(() => db.retirarEntidadeCadastro('pj', pj.id), error => {
    assert.equal(error.code, 'CADASTRO_DEPENDENCIAS_ATIVAS');
    assert.equal(error.dependencias.length, 1);
    return true;
  });
});

test('edição parcial preserva campos e vínculo não aceita PF retirada', async () => {
  const db = await setup();
  const pj = db.salvarEntidadeCadastro('pj', { nome: 'A', telefone1: '111', logradouro: 'Rua A' });
  const pf = db.salvarEntidadeCadastro('pf', { nome: 'Maria' });
  db.salvarEntidadeCadastro('pf', { id: pf.id, ativo: false });
  assert.throws(() => db.salvarEntidadeCadastro('vinculo', { pj_id: pj.id, pf_id: pf.id }), /PJ e PF ativas/);
  const edited = db.salvarEntidadeCadastro('pj', { id: pj.id, nome: 'B' });
  assert.equal(edited.telefone1, '111');
  assert.equal(edited.logradouro, 'Rua A');
  assert.equal(edited.rev, 2);
});
