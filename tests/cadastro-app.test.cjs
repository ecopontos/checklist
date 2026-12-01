const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

async function setup() {
  const storage = new Map();
  const context = vm.createContext({ console, crypto: require('node:crypto').webcrypto,
    Papa: require('../vendor/papaparse.min.js'),
    localStorage: { getItem: k => storage.get(k) ?? null, removeItem: k => storage.delete(k), setItem: (k, v) => storage.set(k, v) },
    initSqlJs: () => require('../vendor/sql-wasm.js')({ locateFile: f => path.resolve('vendor', f) }) });
  const mod = new vm.SourceTextModule(fs.readFileSync('database.js', 'utf8'), { context });
  await mod.link(() => {}); await mod.evaluate();
  const db = mod.namespace.default; await db.init();
  return db;
}

const HEADER = 'Fonte;idRota;Inativo;Ordem;Roteiro;Cliente;logradouro;Número;CEP;Complemento;Telefone1;Telefone2;TipoResiduo';
const csv = (...linhas) => [HEADER, ...linhas].join('\r\n');
const linha = (id, roteiro, cliente, ordem = 1, tipo = 'Vidro') => `${roteiro}-${ordem};${id};0;${ordem};${roteiro};${cliente};Rua A;10;88000000;;;;${tipo}`;
const ponto = (db, id) => db.getClienteByIdRota(id);

test('importacao nao sobrescreve ponto editado no app, mas atualiza os demais e traz os novos', async () => {
  const db = await setup();
  db.importRoteirosCsv(csv(linha(1, 'SAT01', 'Original 1', 1), linha(2, 'SAT01', 'Original 2', 2)));
  db.upsertCliente({ idRota: '1', Cliente: 'Editado no app', logradouro: 'Rua B', Número: '5', CEP: '1',
    Telefone1: '', Telefone2: '', roteiro_id: ponto(db, '1').roteiro_id, Ordem: 1, ativo: true }, { origemApp: true });

  const r = db.importRoteirosCsv(csv(linha(1, 'SAT01', 'Do Access 1', 1), linha(2, 'SAT01', 'Do Access 2', 2), linha(3, 'SAT01', 'Novo', 3)));
  assert.equal(ponto(db, '1').cliente, 'Editado no app');
  assert.equal(ponto(db, '2').cliente, 'Do Access 2');
  assert.equal(ponto(db, '3').cliente, 'Novo');
  assert.equal(r.preservados, 1);

  db.importRoteirosCsv(csv(linha(1, 'SAT01', 'Do Access 1')), { sobrescreverEditados: true });
  assert.equal(ponto(db, '1').cliente, 'Do Access 1');
  assert.equal(ponto(db, '1').editado_em, null);
});

test('reordenar ou inativar protege o ponto de ser desfeito por um CSV antigo', async () => {
  const db = await setup();
  db.importRoteirosCsv(csv(linha(1, 'SAT01', 'A', 1), linha(2, 'SAT01', 'B', 2)));
  const rid = ponto(db, '1').roteiro_id;
  db.applyRoteiroOrder(rid, ['2', '1']);
  db.importRoteirosCsv(csv(linha(1, 'SAT01', 'A', 1), linha(2, 'SAT01', 'B', 2)));
  assert.equal(Number(ponto(db, '2').ordem), 1);
  assert.equal(Number(ponto(db, '1').ordem), 2);
});

test('novo ponto ganha id APP-UUID, vai para o fim do roteiro e pode ser reordenado', async () => {
  const db = await setup();
  db.importRoteirosCsv(csv(linha(1, 'SAT01', 'A', 1), linha(2, 'SAT01', 'B', 2)));
  const rid = ponto(db, '1').roteiro_id;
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
  assert.equal(db.getPendingRoteiroChangesCount(), 2, 'so os pontos do Access entram na fila de sincronizacao');
});

test('ponto excluido nao volta na importacao; com coletas so pode ser inativado', async () => {
  const db = await setup();
  db.importRoteirosCsv(csv(linha(1, 'SAT01', 'A', 1), linha(2, 'SAT01', 'B', 2)));
  db.saveColetaOperation({ operationId: 'op', data: '2026-10-01', roteiro: 'SAT01',
    entries: [{ id_rota: '2', quantidade: 1, intercorrencia: '', cliente: 'B', sync_id: 's1' }] });
  assert.throws(() => db.excluirPonto('2'), /coletas/);
  db.excluirPonto('1');
  assert.equal(ponto(db, '1'), null);
  const r = db.importRoteirosCsv(csv(linha(1, 'SAT01', 'A', 1), linha(2, 'SAT01', 'B', 2)));
  assert.equal(ponto(db, '1'), null);
  assert.equal(r.preservados >= 1, true);
  db.criarPonto({ idRota: '1', cliente: 'Recriado', roteiroId: ponto(db, '2').roteiro_id });
  assert.equal(ponto(db, '1').cliente, 'Recriado');
});

test('roteiro: criar, renomear com alias e tipo de residuo preservado na importacao', async () => {
  const db = await setup();
  db.importRoteirosCsv(csv(linha(1, 'SAT01', 'A', 1, 'Vidro')));
  const sat = db.getRoteiros().find(r => r.nome === 'SAT01');
  const criado = db.criarRoteiro('NOVO', 'Organicos');
  assert.equal(criado.tipo_residuo, 'Organicos');
  assert.throws(() => db.criarRoteiro('novo'), /Já existe/);
  assert.throws(() => db.criarRoteiro('  '), /nome do roteiro/);

  db.atualizarRoteiro(sat.id, { nome: 'SAT-01', tipoResiduo: 'Organicos' });
  assert.throws(() => db.atualizarRoteiro(sat.id, { nome: 'NOVO' }), /Já existe/);
  const r = db.importRoteirosCsv(csv(linha(1, 'SAT01', 'A', 1, 'Vidro'), linha(9, 'SAT01', 'Chegou do Access', 2, 'Vidro')));
  const nomes = db.getRoteiros().map(x => x.nome).sort();
  assert.deepEqual([...nomes], ['NOVO', 'SAT-01'], 'o nome antigo nao e recriado');
  assert.equal(db.getRoteiros().find(x => x.id === sat.id).tipo_residuo, 'Organicos');
  assert.equal(ponto(db, '9').roteiro_nome, 'SAT-01', 'ponto novo do Access cai no roteiro renomeado');
  assert.equal(r.preservados, 1);
});

test('exporta o CSV legado e reimporta sem perder dados', async () => {
  const db = await setup();
  db.importRoteirosCsv(csv(linha(1, 'SAT01', '"Cliente; com ""aspas"""', 1)));
  const novo = db.criarPonto({ cliente: 'Do app', roteiroId: ponto(db, '1').roteiro_id, logradouro: 'Rua Nova', numero: '7' });
  const exportado = db.exportRoteirosCsv();
  assert.match(exportado, /^Fonte;idRota;Inativo;Ordem;Roteiro;Cliente;logradouro;Número;CEP;Complemento;Telefone1;Telefone2;TipoResiduo\r\n/);
  assert.match(exportado, /"Cliente; com ""aspas"""/);
  assert.match(exportado, /;1,00;SAT01;/);

  const outro = await setup();
  const r = outro.importRoteirosCsv(exportado);
  assert.equal(r.clientes, 2);
  assert.equal(ponto(outro, novo).cliente, 'Do app');
  assert.equal(ponto(outro, novo).logradouro, 'Rua Nova');
  assert.equal(ponto(outro, '1').cliente, 'Cliente; com "aspas"');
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

test('importacao ignora linhas com id_rota invalido e informa quais', async () => {
  const db = await setup();
  const r = db.importRoteirosCsv(csv(linha(1, 'SAT01', 'Bom', 1), linha("9' onclick=alert(1)", 'SAT01', 'Ruim', 2), linha(3, 'SAT01', 'Outro bom', 3)));
  assert.equal(r.clientes, 2);
  assert.equal(r.idRotasInvalidos.length, 1);
  assert.equal(ponto(db, '1').cliente, 'Bom');
  assert.equal(ponto(db, '3').cliente, 'Outro bom');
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
