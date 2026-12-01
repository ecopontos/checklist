const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Sheet } = require('./helpers/gas-mock.cjs');
const { ambiente } = require('./helpers/gas-ambiente.cjs');

test('recusa rodar sem confirmar que e ambiente de teste', () => {
  const a = ambiente({ props: { SPREADSHEET_ID: 'ss' } });
  assert.throws(() => a.context.prepararTeste(), /AMBIENTE_TESTE/);
  assert.equal(a.sheets.size, 0, 'nada e criado');
});

test('recusa planilha que parece em uso (Coletas com registros)', () => {
  const sheets = new Map();
  const coletas = new Sheet();
  coletas.rows = [['ID Rota'], ['1']];
  sheets.set('Coletas', coletas);
  const a = ambiente({ sheets });
  assert.throws(() => a.context.prepararTeste(), /em uso/);
  assert.equal(sheets.has('tblRotas'), false);
});

test('cria abas com os cabecalhos que o Code.gs procura, token e pastas', () => {
  const a = ambiente();
  const relatorio = a.context.prepararTeste();
  const cabecalho = nome => a.sheets.get(nome).rows[0].map(String).join('|');
  assert.equal(cabecalho('tblRotas'), 'idRota|idPJ|idRoteiro|Ordem|Inativo');
  assert.equal(cabecalho('shtClientes'), 'idPJ|idUnico2|Cliente|Número|Complemento|CEP|Telefone1|Telefone2');
  assert.equal(cabecalho('tblRoteiros'), 'idRoteiro|Roteiro');
  assert.equal(cabecalho('Coletas'), 'ID Rota|Data|Cliente|Roteiro|Quantidade|Intercorrência|Sincronizado Em|Sync ID');
  for (const aba of ['AlteracoesRoteiros', 'AlteracoesClientes', 'verdesagendados', 'CadastroPontos', 'CadastroRoteiros']) {
    assert.ok(a.sheets.has(aba), `aba ${aba}`);
  }
  assert.equal(a.sheets.get('tblRotas').rows.length, 7);
  assert.match(a.properties.get('ROUTE_CHANGES_TOKEN'), /^[A-Za-z0-9_-]{32,}$/);
  assert.ok(relatorio.some(l => l.includes(a.properties.get('ROUTE_CHANGES_TOKEN'))), 'token novo aparece no relatorio');
  assert.ok(a.properties.get('DRIVE_FOLDER_ID') && a.properties.get('CHECKLISTS_FOLDER_ID'));
  assert.equal(a.sheets.get('shtClientes').formatCalls.length >= 4, true, 'CEP, numero e telefones como texto');
});

test('e idempotente e nunca sobrescreve dados existentes nem o token', () => {
  const a = ambiente();
  a.context.prepararTeste();
  const token = a.properties.get('ROUTE_CHANGES_TOKEN');
  const pasta = a.properties.get('DRIVE_FOLDER_ID');
  a.sheets.get('tblRotas').rows[1][3] = 99; // edicao feita pelo usuario
  const relatorio = a.context.prepararTeste();
  assert.equal(a.sheets.get('tblRotas').rows[1][3], 99);
  assert.equal(a.sheets.get('tblRotas').rows.length, 7);
  assert.equal(a.properties.get('ROUTE_CHANGES_TOKEN'), token);
  assert.equal(a.properties.get('DRIVE_FOLDER_ID'), pasta);
  assert.equal(a.folders.get(pasta).arquivos.length, 1, 'CSV nao e duplicado');
  assert.ok(relatorio.some(l => /tblRotas: já tem dados/.test(l)));
  assert.ok(!relatorio.some(l => l.startsWith('ROUTE_CHANGES_TOKEN gerado')));
});

test('o GAS le as abas criadas e o CSV gerado e importado pelo proprio app', async () => {
  const a = ambiente();
  a.context.prepararTeste();

  const abas = JSON.parse(a.context.doGet({ parameter: {} }).value);
  assert.equal(abas.ok, true, abas.error);
  assert.equal(abas.contract, 'roteiros/v1');
  assert.equal(abas.counts.pontos, 6);
  assert.equal(abas.counts.clientes, 5, 'clientes deduplicados por idUnico');
  assert.equal(abas.counts.roteiros, 2);
  const padaria = abas.clientes.find(c => c.cliente === 'Padaria Teste');
  assert.ok(padaria, 'cliente Padaria Teste presente');
  assert.equal(padaria.cep, '88010000');
  const usos = abas.roteiros.reduce((n, r) => n + r.pontos.filter(p => p.idUnico === padaria.idUnico).length, 0);
  assert.equal(usos, 2, 'o mesmo cliente em dois roteiros');
  assert.equal(abas.clientes.find(c => c.cliente === 'Mercado Teste').cep, '01001000', 'zero a esquerda preservado');

  const csv = JSON.parse(a.context.doGet({ parameter: { action: 'roteirosCsv' } }).value);
  assert.equal(csv.ok, true, csv.error);

  const storage = new Map();
  const ctx = vm.createContext({ console, crypto: require('node:crypto').webcrypto, Papa: require('../vendor/papaparse.min.js'),
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) },
    initSqlJs: () => require('../vendor/sql-wasm.js')({ locateFile: f => path.resolve('vendor', f) }) });
  const mod = new vm.SourceTextModule(fs.readFileSync('database.js', 'utf8'), { context: ctx });
  await mod.link(() => {}); await mod.evaluate();
  const db = mod.namespace.default; await db.init();
  const r = db.importRoteirosCsv(csv.content);
  assert.equal(r.clientes, 6);
  assert.equal(r.roteiros, 2);
  assert.equal(db.getClienteByIdRota('2').logradouro, 'Avenida do Mar');
  assert.ok(db.getClienteByIdRota('2').id_cliente, 'idCliente vem do CSV para a edicao de clientes');
  assert.equal(db.getClienteByIdRota('6').ativo, 0);
  assert.deepEqual(db.getRoteiros().map(x => `${x.nome}:${x.tipo_residuo}`).sort(), ['SAT01:Organicos', 'SV01:Vidro']);
});

test('as filas legadas e o cadastro compartilhado funcionam na cópia', () => {
  const a = ambiente();
  a.context.prepararTeste();
  const token = a.properties.get('ROUTE_CHANGES_TOKEN');
  const idUnico = a.sheets.get('shtClientes').rows[1][1];

  const rota = JSON.parse(a.context.saveRouteChanges_([{ change_id: 'rota-teste-0001', id_rota: 3, inativo: 1, ordem: 9, roteiro: 'SAT01',
    alterado_em: '2026-10-01T10:00:00Z', origem: 'teste' }], token).value);
  assert.equal(rota.ok, true, rota.error);
  assert.equal(a.sheets.get('tblRotas').rows[3][4], true);
  assert.equal(a.sheets.get('tblRotas').rows[3][3], 9);

  const cli = JSON.parse(a.context.saveClientChanges_([{ change_id: 'cli-teste-00001', id_cliente: idUnico, campos: { Cliente: 'Padaria Renomeada' },
    alterado_em: '2026-10-01T10:00:00Z', origem: 'teste' }], token).value);
  assert.equal(cli.ok, true, cli.error);
  assert.equal(a.sheets.get('shtClientes').rows[1][2], 'Padaria Renomeada');

  const cad = JSON.parse(a.context.cadastroSync_({ token, since: 0, origem: 'teste', roteiros: [],
    pontos: [{ id_rota: 'APP-1', cliente: 'Novo', roteiro: 'SAT01', editado_em: '2026-10-01T10:00:00Z', origem: 'teste' }] }).value);
  assert.equal(cad.ok, true, cad.error);
  assert.deepEqual([...cad.accepted.pontos], ['APP-1']);
});

test('verificarTeste aprova a copia preparada e aponta o que falta', () => {
  const a = ambiente();
  a.context.prepararTeste();
  const itens = a.context.verificarTeste();
  const falhas = itens.filter(i => !i.ok);
  assert.equal(falhas.length, 0, JSON.stringify(falhas));
  assert.ok(itens.length >= 10);

  a.properties.delete('CHECKLISTS_FOLDER_ID');
  a.sheets.get('tblRotas').rows[0][4] = 'Inativo?';
  const depois = a.context.verificarTeste().filter(i => !i.ok).map(i => i.item);
  assert.ok(depois.includes('Propriedade CHECKLISTS_FOLDER_ID'));
  assert.ok(depois.includes('Aba tblRotas (cabeçalho)'));
});

test('o script de preparacao nao fica na pasta gas/, que e enviada para producao', () => {
  assert.equal(fs.existsSync('gas/PrepararTeste.gs'), false);
  assert.match(fs.readFileSync('prepare-dist.js', 'utf8'), /'gas-teste'/, 'fora do build do app');
});

test('carrega uma cópia do cadastro e ativa apenas o piloto vazio', () => {
  const a = ambiente();
  a.context.prepararTeste();
  a.properties.set('PILOTO_PLANILHA_ID', 'ss-teste');
  a.properties.set('PILOTO_CURSOR_MAXIMO', '9600');
  a.properties.set('PILOTO_CADASTRO_ORIGEM_ID', 'cadastro-origem');
  a.properties.set('PILOTO_CARGA_ORIGEM_ID', 'carga-origem');
  const data = '2026-11-30T00:00:00.000Z';
  const cadastro = { schemaVersion: 1, rev: 0, recibos: [], pfs: [], vinculos: [],
    pjs: [{ id: 'pj-1', nome: 'Teste privado', rev: 0, ativo: 1, criado_em: data, atualizado_em: data }] };
  const anterior = { inclusao_id: 'inc-anterior', id_rota: '9', roteiro_chave: 'sat00', baseline: true, atual: false, rev: 42 };
  const inclusao = { inclusao_id: 'inc-atual', id_rota: '9', roteiro_chave: 'sat01', incluido_em: data,
    baseline: false, atual: true, rev: 43, atendimento: { data: '2026-11-30', sync_id: 'coleta-9' } };
  const carga = { apta: false, revisaoCadastroBase: 9500, revisaoNovidadesBase: 875,
    novidades: [anterior, inclusao],
    roteiros: [{ chave: 'sat01', nome: 'Nome atual', apelidos: ['SAT01'], editado_em: data, origem: 'TESTE' }],
    pontos: [{ id_rota: '9', pj_id: 'pj-1', cliente: 'Teste privado', roteiro: 'SAT01', inclusao, editado_em: data, origem: 'TESTE' }] };
  const ler = valor => ({ getSize: () => Buffer.byteLength(JSON.stringify(valor)), getBlob: () => ({ getDataAsString: () => JSON.stringify(valor) }) });
  const arquivos = new Map([['cadastro-origem', { ...ler(cadastro), makeCopy: () => {
    arquivos.set('cadastro-copia', ler(cadastro));
    return { getId: () => 'cadastro-copia' };
  } }], ['carga-origem', ler(carga)]]);
  a.context.DriveApp.getFileById = id => arquivos.get(id);
  assert.throws(() => a.context.carregarPilotoCadastro(), /lote|diverg/i);
  assert.equal(arquivos.has('cadastro-copia'), false);
  carga.apta = true;
  const sheet = a.sheets.get('CadastroPontos');
  sheet.maxRows = 1;
  sheet.maxColumns = 17;
  a.context.SpreadsheetApp.flush = () => { throw new Error('interrompido'); };
  assert.throws(() => a.context.carregarPilotoCadastro(), /interrompido/);
  assert.equal(a.properties.has('CADASTRO_CLIENTES_FILE_ID'), false);
  assert.equal(a.properties.has('CADASTRO_CLIENTES_MIGRADO'), false);
  assert.equal(sheet.getMaxRows(), 2);
  assert.equal(sheet.getMaxColumns(), 19);
  const previa = arquivos.get('cadastro-copia');
  a.context.SpreadsheetApp.flush = () => {};
  const resultado = a.context.carregarPilotoCadastro();
  assert.equal(arquivos.get('cadastro-copia'), previa);
  assert.equal(resultado.pontos, 1);
  assert.equal(a.properties.get('CADASTRO_CLIENTES_FILE_ID'), 'cadastro-copia');
  assert.equal(a.properties.get('CADASTRO_CLIENTES_MIGRADO'), 'true');
  const ponto = a.sheets.get('CadastroPontos').rows[1];
  assert.equal(ponto[17], 'pj-1');
  assert.ok(ponto[14] > 9600);
  const delta = JSON.parse(a.context.cadastroSync_({
    token: a.properties.get('ROUTE_CHANGES_TOKEN'), since: 9600, pontos: [], roteiros: []
  }).getContent());
  assert.deepEqual(delta.pontos.map(p => p.id_rota), ['9']);
  const salvo = JSON.parse(ponto[16]);
  assert.equal(salvo.roteiro_chave, 'sat01');
  assert.equal(salvo.atendimento.sync_id, 'coleta-9');
  assert.ok(salvo.rev > 875);
  assert.ok(a.sheets.get('NovidadesRoteiros').rows[1][8] > 875);
  assert.equal(a.sheets.get('NovidadesRoteiros').rows[2][7], 'coleta-9');
  const pasta = a.context.DriveApp.createFolder();
  a.properties.set('PILOTO_PASTA_RETRATO_ID', pasta.id);
  a.context.retratarAbasPiloto();
  const retrato = JSON.parse(pasta.arquivos[0].texto);
  assert.equal(retrato.revisaoCadastroBase, Number(ponto[14]));
  assert.ok(retrato.legado.cabecalhos.pontos.includes('Ordem'));
  assert.equal(retrato.legado.pontos.length, 6);
  assert.equal(retrato.novidades.find(i => i.atual).atendimento.sync_id, 'coleta-9');
  assert.equal(retrato.pjs[0].id, 'pj-1');
  assert.throws(() => a.context.carregarPilotoCadastro(), /vazio|ativado/);
});
