const { test } = require('node:test');
const assert = require('node:assert/strict');

const { harness, Sheet } = require('./helpers/gas-mock.cjs');

const T = (min) => new Date(Date.UTC(2026, 9, 1, 12, min)).toISOString();
const ponto = (id, over = {}) => ({ id_rota: id, cliente: `Cliente ${id}`, logradouro: 'Rua A', numero: '10', complemento: '',
  cep: '01001000', telefone1: '48999990000', telefone2: '', roteiro: 'SAT01', ordem: 1, ativo: 1, excluido: 0,
  editado_em: T(0), origem: 'dev-a', ...over });
const roteiro = (chave, over = {}) => ({ chave, nome: chave, tipo_residuo: 'Vidro', apelidos: [], editado_em: T(0), origem: 'dev-a', ...over });

test('modo migrado exige PJ e gravações de clientes antigos preservam vínculo e endereço próprio', () => {
  const h = harness({ migrado: true });
  const op = { opId: 'op', tipo: 'pj', id: 'empresa', revBase: 0, dados: { id: 'empresa', nome: 'Empresa', ativo: 1 } };
  assert.equal(JSON.parse(h.context.clientesSync_({ token: h.token, operacoes: [op] }).value).ok, true);
  const invalido = h.sync({ pontos: [ponto('sem-pj'), ponto('orfao', { pj_id: 'inexistente' })] });
  assert.deepEqual(invalido.accepted.pontos, []);
  assert.match(invalido.invalid.pontosMotivos[0].motivo, /PJ/);
  assert.deepEqual(h.sync({ pontos: [ponto('p1', { pj_id: 'empresa', endereco_proprio: 1, logradouro: 'Rua operacional' })] }).accepted.pontos, ['p1']);

  h.sync({ pontos: [ponto('p1', { editado_em: T(1), ordem: 5, logradouro: 'Rua desatualizada' })] });
  const [atual] = h.sync({ since: 0 }).pontos;
  assert.equal(atual.pj_id, 'empresa');
  assert.equal(atual.endereco_proprio, 1);
  assert.equal(atual.logradouro, 'Rua operacional');
  assert.equal(atual.ordem, 5);
  const retirada = { ...op, opId: 'retirar', revBase: 1, dados: { ...op.dados, ativo: 0 } };
  const resposta = JSON.parse(h.context.clientesSync_({ token: h.token, operacoes: [retirada] }).value);
  assert.match(resposta.invalidas[0].motivo, /ponto ativo/i);
});

test('exige o token das alteracoes', () => {
  const h = harness();
  assert.equal(JSON.parse(h.context.cadastroSync_({ token: 'errado', pontos: [] }).value).ok, false);
  const semToken = harness({ token: '' });
  assert.match(JSON.parse(semToken.context.cadastroSync_({ token: 'x' }).value).error, /não configurado/);
  assert.equal(h.sheets.has('CadastroPontos'), false, 'nada e criado sem autenticacao');
});

test('um aparelho envia e outro recebe; since evita reenviar o que ja viu', () => {
  const h = harness();
  const a = h.sync({ since: 0, origem: 'dev-a', pontos: [ponto('APP-1'), ponto('7')], roteiros: [roteiro('SAT01')] });
  assert.equal(a.ok, true);
  assert.equal(a.rev, 1);
  assert.deepEqual([...a.accepted.pontos].sort(), ['7', 'APP-1']);
  assert.equal(a.pontos.length, 0, 'o que o proprio aparelho acabou de enviar nao volta');

  const b = h.sync({ since: 0, origem: 'dev-b' });
  assert.equal(b.pontos.length, 2);
  assert.equal(b.roteiros.length, 1);
  assert.equal(b.pontos.find(p => p.id_rota === 'APP-1').cep, '01001000');
  assert.equal(b.rev, 1);

  const c = h.sync({ since: b.rev, origem: 'dev-b' });
  assert.equal(c.pontos.length + c.roteiros.length, 0);
});

test('vence a edicao mais recente; a perdedora recebe a versao do servidor', () => {
  const h = harness();
  h.sync({ pontos: [ponto('APP-1', { cliente: 'Original', editado_em: T(10) })] });

  const velha = h.sync({ origem: 'dev-b', since: 1, pontos: [ponto('APP-1', { cliente: 'Antiga', editado_em: T(5), origem: 'dev-b' })] });
  assert.deepEqual([...velha.accepted.pontos], []);
  assert.equal(velha.conflitos.pontos.length, 1);
  assert.equal(velha.conflitos.pontos[0].cliente, 'Original');

  const nova = h.sync({ origem: 'dev-b', since: 1, pontos: [ponto('APP-1', { cliente: 'Nova', editado_em: T(20), origem: 'dev-b' })] });
  assert.deepEqual([...nova.accepted.pontos], ['APP-1']);
  assert.equal(nova.rev, 2);
  assert.equal(h.sync({ since: 0 }).pontos[0].cliente, 'Nova');
});

test('empate exato de horario e resolvido igual para todos (maior origem vence) e reenvio identico nao gera revisao', () => {
  const h = harness();
  h.sync({ pontos: [ponto('APP-1', { cliente: 'De A', editado_em: T(3), origem: 'dev-a' })] });
  const b = h.sync({ pontos: [ponto('APP-1', { cliente: 'De B', editado_em: T(3), origem: 'dev-b' })] });
  assert.deepEqual([...b.accepted.pontos], ['APP-1']);
  const a = h.sync({ pontos: [ponto('APP-1', { cliente: 'De A', editado_em: T(3), origem: 'dev-a' })] });
  assert.equal(a.conflitos.pontos[0].cliente, 'De B');
  const repetido = h.sync({ pontos: [ponto('APP-1', { cliente: 'De B', editado_em: T(3), origem: 'dev-b' })] });
  assert.equal(repetido.rev, b.rev, 'reenvio identico (resposta perdida) e idempotente');
  assert.deepEqual([...repetido.accepted.pontos], ['APP-1']);
});

test('registro invalido e descartado sozinho, sem derrubar o lote', () => {
  const h = harness();
  const r = h.sync({ pontos: [ponto('APP-1'), ponto('x y z'), ponto('APP-3', { cliente: '' }), ponto('APP-4', { ordem: 'abc' }),
    ponto('APP-5', { cliente: 'x'.repeat(300) }), ponto('APP-6', { editado_em: 'ontem' })] });
  assert.equal(r.ok, true);
  assert.deepEqual([...r.accepted.pontos], ['APP-1']);
  assert.equal(r.invalid.pontos.length, 5);
});

test('relogio adiantado nao vence conflitos para sempre', () => {
  const h = harness();
  const futuro = new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString();
  h.sync({ pontos: [ponto('APP-1', { cliente: 'Relogio errado', editado_em: futuro })] });
  const gravado = h.sheets.get('CadastroPontos').rows[1][12];
  assert.ok(Date.parse(gravado) <= Date.now() + 1000, `editado_em limitado ao agora: ${gravado}`);
  const depois = h.sync({ pontos: [ponto('APP-1', { cliente: 'Hoje', editado_em: new Date(Date.now() + 60000).toISOString(), origem: 'dev-b' })] });
  assert.deepEqual([...depois.accepted.pontos], ['APP-1']);
});

test('grava como texto antes dos valores: zero a esquerda e formulas ficam intactos', () => {
  const h = harness();
  h.sync({ pontos: [ponto('APP-1', { cep: '01001000', telefone1: '+554899990000', complemento: '=1+1', cliente: '@alguem' })] });
  const sheet = h.sheets.get('CadastroPontos');
  assert.ok(sheet.formatCalls.length >= 1);
  assert.equal(sheet.formatCalls[0].format, '@');
  assert.equal(sheet.formatCalls[0].writesBefore <= sheet.writes.length - 1, true, 'formato aplicado antes do setValues de dados');
  const row = sheet.rows[1];
  assert.equal(row[5], '01001000');
  assert.equal(row[6], '+554899990000');
  assert.equal(row[4], '=1+1');
  assert.equal(h.sync({ since: 0 }).pontos[0].complemento, '=1+1');
  assert.equal(row[9], '1', 'numeros viram texto e voltam como numero na leitura');
  assert.equal(h.sync({ since: 0 }).pontos[0].ordem, 1);
});

test('exclusao vira lapide e e entregue aos outros aparelhos', () => {
  const h = harness();
  h.sync({ pontos: [ponto('APP-1')] });
  h.sync({ pontos: [{ id_rota: 'APP-1', excluido: 1, cliente: '', roteiro: '', editado_em: T(30), origem: 'dev-a' }] });
  const b = h.sync({ since: 1 });
  assert.equal(b.pontos.length, 1);
  assert.equal(b.pontos[0].excluido, 1);
});

test('roteiros: renomear mantem a chave e propaga nome, tipo e apelidos', () => {
  const h = harness();
  h.sync({ roteiros: [roteiro('SAT01')] });
  h.sync({ roteiros: [roteiro('SAT01', { nome: 'SAT-01', tipo_residuo: 'Organicos', apelidos: ['SAT01'], editado_em: T(15) })] });
  const b = h.sync({ since: 0 });
  assert.equal(b.roteiros.length, 1);
  assert.deepEqual({ ...b.roteiros[0], apelidos: [...b.roteiros[0].apelidos] },
    { chave: 'SAT01', nome: 'SAT-01', tipo_residuo: 'Organicos', apelidos: ['SAT01'], editado_em: T(15), origem: 'dev-a' });
});

test('lotes acima do limite sao recusados', () => {
  const h = harness();
  assert.equal(h.sync({ pontos: Array.from({ length: 201 }, (_, i) => ponto(`APP-${i}`)) }).ok, false);
  assert.equal(h.sync({ pontos: 'x' }).ok, false);
  assert.equal(h.sync({ since: -1 }).ok, false);
});

test('paginacao nao parte um grupo de mesma revisao', () => {
  const h = harness();
  const recs = [];
  for (let rev = 1; rev <= 5; rev++) for (let i = 0; i < 3; i++) recs.push({ rev, id: `${rev}-${i}` });
  const p1 = h.context.paginateCadastroByRev_(recs.slice(), 7);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.records.length, 6);
  assert.equal(p1.cursor, 2);
  const p2 = h.context.paginateCadastroByRev_(recs.filter(r => r.rev > p1.cursor), 7);
  assert.equal(p2.records.length, 6, 'revisoes 3 e 4 inteiras; a 5 fica para a proxima');
  assert.equal(p2.cursor, 4);
  const p3 = h.context.paginateCadastroByRev_(recs.filter(r => r.rev > p2.cursor), 7);
  assert.equal(p3.hasMore, false);
  assert.equal(p3.records.length, 3);
  assert.equal(h.context.paginateCadastroByRev_(recs.slice(), 100).hasMore, false);
});

test('carga importa todos os pontos quando uma revisão ultrapassa 1500 linhas', () => {
  const h = harness({ migrado: true });
  const sh = new Sheet();
  sh.rows = [Array.from(h.context.CADASTRO_PONTOS_HEADERS)];
  for (let i = 1; i <= 1502; i++) {
    const p = h.context.normalizeCadastroPonto_(ponto(String(i)), Date.now());
    sh.rows.push(Array.from(h.context.cadastroPontoToRow_(p, i === 1502 ? 8 : 7, T(0))));
  }
  h.sheets.set('CadastroPontos', sh);
  const primeira = h.sync({ since: 0 });
  assert.equal(primeira.ok, true, primeira.error);
  assert.equal(primeira.pontos.length, 1501);
  assert.equal(primeira.hasMore, true);
  assert.equal(primeira.cursor, 7);
  const segunda = h.sync({ since: primeira.cursor });
  assert.deepEqual(segunda.pontos.map(p => p.id_rota), ['1502']);
  assert.equal(segunda.hasMore, false);
});

test('consultas de coleta por roteiro entendem o nome antigo e o novo', () => {
  const h = harness();
  const coletas = new Sheet();
  coletas.rows = [['ID Rota', 'Data', 'Cliente', 'Roteiro', 'Quantidade', 'Intercorrência', 'Sincronizado Em', 'Sync ID'],
    ['1', '2026-09-20', 'A', 'SAT01', 1, '', '', 's1'],
    ['1', '2026-09-27', 'A', 'SAT-01', 1, '', '', 's2'],
    ['2', '2026-09-28', 'B', 'OUTRO', 1, '', '', 's3']];
  h.sheets.set('Coletas', coletas);
  const consulta = nome => JSON.parse(h.context.getUltimaColeta_(nome).value).data;
  assert.equal(consulta('SAT-01'), '2026-09-27', 'sem cadastro: so o nome pedido');
  assert.equal(consulta('SAT01'), '2026-09-20');

  h.sync({ roteiros: [roteiro('SAT01', { nome: 'SAT-01', apelidos: ['SAT01'] })] });
  assert.equal(consulta('SAT-01'), '2026-09-27');
  assert.equal(consulta('SAT01'), '2026-09-27', 'nome antigo enxerga as coletas do nome novo');
  assert.equal(consulta('OUTRO'), '2026-09-28');
  assert.deepEqual([...h.context.getRoteiroNomesEquivalentes_({ getSheetByName: n => h.sheets.get(n) }, 'SAT01')].sort(), ['SAT-01', 'SAT01']);
});

test('status informa capacidades de cadastro e novidades', () => {
  const h = harness();
  const status = JSON.parse(h.context.doGet({ parameter: { action: 'status' } }).value);
  assert.ok(status.apiVersion >= 17);
  assert.equal(status.novidadesRoteiros, true);
  assert.equal(status.cadastro, true);
});

test('clientes exigem token e confirmam reenvio sem incrementar revisao', () => {
  const h = harness();
  const sync = (token, operacoes) => JSON.parse(h.context.doPost({postData:{contents:JSON.stringify({action:'clientesSync',token,operacoes})}}).value);
  const op = {opId:'primeira',tipo:'pj',id:'empresa',revBase:0,dados:{id:'empresa',nome:'Empresa',ativo:1}};
  assert.equal(sync('errado',[]).ok,false);
  assert.equal(sync(h.token,[op]).rev,1);
  const repetida = sync(h.token,[op]);
  assert.equal(repetida.rev,1);
  assert.equal(repetida.aceitas[0],'primeira');
  assert.equal(sync(h.token,[{...op,opId:'outra'}]).conflitos[0].remoto.nome,'Empresa');
});


test('bairro enviado pelo app é preservado no arquivo de clientes', () => {
  const h = harness();
  const sync = operacoes => JSON.parse(h.context.clientesSync_({token:h.token,operacoes}).value);
  const op = {opId:'op-bairro',tipo:'pj',id:'empresa',revBase:0,
    dados:{id:'empresa',nome:'Empresa',ativo:1,logradouro:'Rua das Flores',bairro:'Centro',cep:'88000000'}};
  const r = sync([op]);
  assert.equal(r.ok,true);
  assert.equal(r.pjs[0].logradouro,'Rua das Flores');
  assert.equal(r.pjs[0].bairro,'Centro');
  // Outro aparelho consultando o arquivo recebe o bairro.
  const outro = JSON.parse(h.context.clientesSync_({token:h.token,operacoes:[]}).value);
  assert.equal(outro.pjs.find(p => p.id === 'empresa').bairro,'Centro');
});


test('clientes mantém operações independentes e falha de leitura não sobrescreve o Drive', () => {
  const h = harness();
  const call = ops => JSON.parse(h.context.clientesSync_({token:h.token,operacoes:ops}).value);
  const op = (id,tipo,dados) => ({opId:id,id,tipo,revBase:0,dados:{id,ativo:1,...dados}});
  assert.equal(call([op('a','pj',{nome:'A'})]).rev,1);
  const r = call([op('ligacao','vinculo',{pj_id:'a',pf_id:'ausente'}),op('b','pf',{nome:'B'})]);
  assert.deepEqual(r.aceitas,['b']);
  assert.equal(r.invalidas[0].opId,'ligacao');
  assert.equal(r.pjs[0].nome,'A');
  let gravacoes = 0;
  h.context.DriveApp.getFileById = () => ({getBlob:() => ({getDataAsString:() => 'arquivo incompleto'}),setContent:() => gravacoes++});
  assert.equal(call([op('c','pj',{nome:'C'})]).ok,false);
  assert.equal(gravacoes,0);
});


test('falha ao conferir paradas cancela o lote inteiro e permite repetir', () => {
  const h = harness();
  const op = (id,ativo) => ({opId:id,tipo:'pj',id,revBase:0,dados:{id,ativo,nome:id}});
  const lote = [op('nova',1),op('retirada',0)];
  const sync = ops => JSON.parse(h.context.clientesSync_({token:h.token,operacoes:ops}).value);
  const original = h.context.getCadastroSheet_;
  h.context.getCadastroSheet_ = () => {throw new Error('Planilha indisponível');};
  assert.equal(sync(lote).ok,false);
  h.context.getCadastroSheet_ = original;
  assert.equal(sync([]).rev,0);
  assert.deepEqual(sync(lote).aceitas,['nova','retirada']);
});


test('documento com registro incompleto ou referência órfã recusa leitura e escrita', () => {
  const h = harness(), base = {id:'pj',ativo:1,rev:1,nome:'PJ',criado_em:T(0),atualizado_em:T(0)};
  let gravacoes = 0;
  for (const [pj,vinculos] of [[{...base,nome:''},[]],[{...base,criado_em:'inválida'},[]],
      [base,[{...base,id:'v',pj_id:'pj',pf_id:'órfã'}]]]) {
    const doc = {schemaVersion:1,rev:1,pjs:[pj],pfs:[],vinculos,recibos:[]};
    h.context.DriveApp.getFileById = () => ({getBlob:() => ({getDataAsString:() => JSON.stringify(doc)}),setContent:() => gravacoes++});
    const op = {opId:'nova',id:'nova',tipo:'pj',revBase:0,dados:{id:'nova',ativo:1,nome:'Outra'}};
    for (const operacoes of [[],[op]]) assert.equal(JSON.parse(h.context.clientesSync_({token:h.token,operacoes}).value).ok,false);
  }
  assert.equal(gravacoes,0);
});
