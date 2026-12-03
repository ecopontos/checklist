const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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
  assert.equal(sheets.has('CadastroPontos'), false);
});

test('cria abas, token, pastas e o cadastro de exemplo pelo caminho do app', () => {
  const a = ambiente();
  const relatorio = a.context.prepararTeste();
  const cabecalho = nome => a.sheets.get(nome).rows[0].map(String).join('|');
  assert.equal(cabecalho('Coletas'), 'ID Rota|Data|Cliente|Roteiro|Quantidade|Intercorrência|Sincronizado Em|Sync ID');
  for (const aba of ['verdesagendados', 'CadastroPontos', 'CadastroRoteiros']) assert.ok(a.sheets.has(aba), `aba ${aba}`);
  for (const aba of ['tblRotas', 'shtClientes', 'tblRoteiros', 'AlteracoesRoteiros', 'AlteracoesClientes']) {
    assert.equal(a.sheets.has(aba), false, `sem a aba legada ${aba}`);
  }
  assert.equal(a.sheets.get('CadastroPontos').rows.length, 7);
  assert.equal(a.sheets.get('CadastroRoteiros').rows.length, 3);
  const token = a.properties.get('ROUTE_CHANGES_TOKEN');
  assert.match(token, /^[A-Za-z0-9_-]{32,}$/);
  assert.ok(relatorio.some(l => l.includes(token)), 'token novo aparece no relatorio');
  assert.ok(a.properties.get('CHECKLISTS_FOLDER_ID'));
  assert.equal(a.properties.has('DRIVE_FOLDER_ID'), false);

  const doc = JSON.parse(a.files.get(a.properties.get('CADASTRO_CLIENTES_FILE_ID')).texto);
  assert.equal(doc.pjs.length, 5);

  const cad = JSON.parse(a.context.cadastroSync_({ token, since: 0, pontos: [], roteiros: [] }).value);
  assert.equal(cad.ok, true, cad.error);
  assert.equal(cad.pontos.length, 6);
  const padaria = doc.pjs.find(pj => pj.nome === 'Padaria Teste');
  assert.equal(cad.pontos.filter(p => p.pj_id === padaria.id).length, 2, 'a mesma PJ em dois roteiros');
  assert.equal(cad.pontos.find(p => p.cliente === 'Mercado Teste').cep, '01001000', 'zero a esquerda preservado');
  assert.equal(cad.pontos.find(p => p.cliente === 'Escola Teste').ativo, 0);
  assert.deepEqual(cad.roteiros.map(r => `${r.nome}:${r.tipo_residuo}`).sort(), ['SAT01:Organicos', 'SV01:Vidro']);
});

test('e idempotente e nunca sobrescreve dados existentes nem o token', () => {
  const a = ambiente();
  a.context.prepararTeste();
  const token = a.properties.get('ROUTE_CHANGES_TOKEN');
  const arquivo = a.properties.get('CADASTRO_CLIENTES_FILE_ID');
  a.sheets.get('CadastroPontos').rows[1][9] = 99; // edicao feita pelo usuario
  const relatorio = a.context.prepararTeste();
  assert.equal(a.sheets.get('CadastroPontos').rows[1][9], 99);
  assert.equal(a.sheets.get('CadastroPontos').rows.length, 7);
  assert.equal(a.properties.get('ROUTE_CHANGES_TOKEN'), token);
  assert.equal(a.properties.get('CADASTRO_CLIENTES_FILE_ID'), arquivo);
  assert.equal(a.files.size, 1, 'arquivo de clientes nao e duplicado');
  assert.ok(relatorio.some(l => /Cadastro de paradas: já tem dados/.test(l)));
  assert.ok(!relatorio.some(l => l.startsWith('ROUTE_CHANGES_TOKEN gerado')));
});

test('o cadastro compartilhado aceita novas paradas e PJs na cópia', () => {
  const a = ambiente();
  a.context.prepararTeste();
  const token = a.properties.get('ROUTE_CHANGES_TOKEN');
  const cad = JSON.parse(a.context.cadastroSync_({ token, since: 0, origem: 'teste', roteiros: [],
    pontos: [{ id_rota: 'APP-1', pj_id: 'pj-teste-104', cliente: 'Novo', roteiro: 'SAT01', editado_em: '2026-10-01T10:00:00Z', origem: 'teste' }] }).value);
  assert.equal(cad.ok, true, cad.error);
  assert.deepEqual([...cad.accepted.pontos], ['APP-1']);

  const cli = JSON.parse(a.context.clientesSync_({ token, operacoes: [{ opId: 'op-teste-0001', tipo: 'pj', id: 'pj-nova',
    revBase: 0, dados: { id: 'pj-nova', nome: 'Nova PJ', ativo: 1 } }] }).value);
  assert.equal(cli.ok, true, cli.error);
  assert.deepEqual([...cli.aceitas], ['op-teste-0001'], JSON.stringify(cli));
});

test('verificarTeste aprova a copia preparada e aponta o que falta', () => {
  const a = ambiente();
  a.context.prepararTeste();
  const itens = a.context.verificarTeste();
  const falhas = itens.filter(i => !i.ok);
  assert.equal(falhas.length, 0, JSON.stringify(falhas));
  assert.ok(itens.length >= 9);

  a.properties.delete('CHECKLISTS_FOLDER_ID');
  a.sheets.get('CadastroRoteiros').rows[0][1] = 'Nome?';
  const depois = a.context.verificarTeste().filter(i => !i.ok).map(i => i.item);
  assert.ok(depois.includes('Propriedade CHECKLISTS_FOLDER_ID'));
  assert.ok(depois.includes('Aba CadastroRoteiros (cabeçalho)'));
});

test('o script de preparacao nao fica na pasta gas/, que e enviada para producao', () => {
  assert.equal(fs.existsSync('gas/PrepararTeste.gs'), false);
  assert.match(fs.readFileSync('prepare-dist.js', 'utf8'), /'gas-teste'/, 'fora do build do app');
});
