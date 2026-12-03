const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { harness, Sheet } = require('./helpers/gas-mock.cjs');
const { URL } = require('node:url');

const HEADER = 'Fonte;idRota;Inativo;Ordem;Roteiro;Cliente;logradouro;Número;CEP;Complemento;Telefone1;Telefone2;TipoResiduo';
const csv = (...rows) => [HEADER, ...rows].join('\r\n');
const linha = (id, roteiro, cliente, ordem = 1) => `${roteiro}-${ordem};${id};0;${ordem};${roteiro};${cliente};Rua A;10;88000000;;;;Vidro`;

// Um "aparelho": banco, localStorage e fetch próprios, falando com o mesmo GAS simulado.
async function device(gas, { token = gas.token, gasVersion, onPost } = {}) {
  const storage = new Map([['app3_gas_url', 'https://gas.test/exec'], ...(token ? [['app3_gas_route_token', token]] : [])]);
  const context = vm.createContext({ console, crypto: require('node:crypto').webcrypto, Papa: require('../vendor/papaparse.min.js'),
    AbortController, setTimeout, clearTimeout, localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) },
    initSqlJs: () => require('../vendor/sql-wasm.js')({ locateFile: f => path.resolve('vendor', f) }),
    fetch: async (_url, options) => {
      if (gasVersion === 'antigo') return { ok: true, json: async () => ({ ok: true, count: 0 }) };
      if (!options.body) return { ok: true, json: async () => JSON.parse(gas.context.doGet({ parameter: Object.fromEntries(new URL(_url).searchParams) }).value) };
      await onPost?.(JSON.parse(options.body));
      return { ok: true, json: async () => JSON.parse(gas.context.doPost({ postData: { contents: options.body } }).value) };
    } });
  const load = async (name, resolver = () => {}) => {
    const mod = new vm.SourceTextModule(fs.readFileSync(name, 'utf8'), { context, identifier: name });
    await mod.link(resolver); await mod.evaluate(); return mod;
  };
  const db = (await load('database.js')).namespace.default; await db.init();
  const identityMod = await load('instance-identity.js');
  const sync = (await load('google-sync.js', specifier =>
    specifier.includes('instance-identity') ? identityMod : undefined)).namespace;
  return { db, storage, clientes: () => sync.syncClientes(db), sync: options => sync.syncCadastro(db, options) };
}

const ponto = (d, id) => d.db.getClienteByIdRota(id);
const nomes = d => d.db.getRoteiros().map(r => r.nome).sort();
// Toda parada precisa de uma PJ; esta cria uma no aparelho.
const novaPj = (d, nome = 'Empresa') => d.db.salvarEntidadeCadastro('pj', { nome });
const parada = (d, roteiroId, dados = {}) => d.db.criarPonto({ roteiroId, pj_id: novaPj(d, dados.cliente || 'Empresa').id, ...dados });

test('PJ e paradas criadas offline chegam a um aparelho vazio', async () => {
  const gas = harness(), a = await device(gas), b = await device(gas);
  const rota = a.db.criarRoteiro('ROTA');
  const pj = a.db.salvarEntidadeCadastro('pj', { id: 'empresa', nome: 'Nome atual', logradouro: 'Rua cadastral', numero: '8' });
  a.db.criarPonto({ idRota: 'p1', cliente: 'Nome antigo', logradouro: 'Antiga', roteiroId: rota.id, pj_id: pj.id });
  a.db.criarPonto({ idRota: 'p2', cliente: 'Nome antigo', logradouro: 'Rua operacional', numero: '20',
    roteiroId: rota.id, pj_id: pj.id, endereco_proprio: true });
  const envio = await a.sync();
  assert.equal(envio.ok, true, envio.error);
  assert.equal(a.db.getCadastroPendenteCount(), 0);
  const carga = await b.sync();
  assert.equal(carga.ok, true, carga.error);
  assert.equal(ponto(b, 'p1').pj_id, pj.id);
  assert.equal(ponto(b, 'p1').cliente, 'Nome atual');
  assert.equal(ponto(b, 'p1').logradouro, 'Rua cadastral');
  assert.equal(ponto(b, 'p1').numero, '8');
  assert.equal(ponto(b, 'p2').logradouro, 'Rua operacional');
  a.db.saveColetaOperation({ operationId: 'op-migrado', data: '2026-10-01', roteiro: 'ROTA',
    entries: [{ id_rota: 'p1', quantidade: 1, intercorrencia: '', cliente: 'Nome atual', sync_id: 's-migrado' }] });
  a.db.salvarEntidadeCadastro('pj', { id: pj.id, nome: 'Nome novo' });
  assert.equal((await a.sync()).ok, true);
  const somentePj = await b.sync();
  assert.equal(somentePj.recebidos, 0);
  assert.equal(somentePj.clientesSincronizados, true);
  assert.equal(ponto(b, 'p1').cliente, 'Nome novo');
  a.db.applyRoteiroOrder(rota.id, ['p2', 'p1']);
  await a.sync(); await b.sync();
  const pontos = b.db.getClientesByRoteiro(ponto(b, 'p1').roteiro_id);
  assert.deepEqual(Array.from(pontos, p => [p.id_rota, p.cliente, p.logradouro]), [
    ['p2', 'Nome novo', 'Rua operacional'], ['p1', 'Nome novo', 'Rua cadastral']
  ]);
  b.db.excluirPonto('p1');
  assert.equal((await b.sync()).ok, true);
  assert.equal((await a.sync()).ok, true);
  assert.equal(ponto(a, 'p1').ativo, 0);
  assert.equal(ponto(a, 'p2').ativo, 1);
  assert.equal(a.db.getUnsyncedColetas()[0].cliente, 'Nome atual');
});

test('uma parada de PJ recusada continua pendente e não é publicada', async () => {
  const gas = harness(), a = await device(gas);
  const rota = a.db.criarRoteiro('ROTA');
  const pj = a.db.salvarEntidadeCadastro('pj', { id: 'empresa', nome: 'Empresa' });
  a.db.criarPonto({ idRota: 'p1', roteiroId: rota.id, pj_id: pj.id });
  gas.context.DriveApp.getFileById = () => { throw new Error('Drive indisponível'); };
  const result = await a.sync();
  assert.equal(result.ok, false);
  assert.equal(a.db.getCadastroPendente().pontos[0].id_rota, 'p1');
  assert.equal(gas.sheets.has('CadastroPontos'), false);
});

test('um delta remoto mais novo preserva a edição de ponto recusada', async () => {
  const gas = harness(), a = await device(gas);
  const rota = a.db.criarRoteiro('ROTA');
  const pj = a.db.salvarEntidadeCadastro('pj', { id: 'empresa', nome: 'Empresa' });
  a.db.criarPonto({ idRota: 'p1', roteiroId: rota.id, pj_id: pj.id });
  assert.equal((await a.sync()).ok, true);
  const editado = new Date(Date.now() + 1000).toISOString();
  const remoto = gas.sync({ pontos: [{ id_rota: 'p1', cliente: 'Empresa', roteiro: 'ROTA',
    pj_id: pj.id, ordem: 2, origem: 'outro', editado_em: editado }] });
  assert.deepEqual(remoto.accepted.pontos, ['p1']);
  a.db.db.run('UPDATE clientes SET ordem = ?, editado_em = ?, enviado_em = NULL WHERE id_rota = ?',
    [1000001, new Date(Date.parse(editado) - 1000).toISOString(), 'p1']);
  const resultado = await a.sync();
  assert.equal(resultado.ok, false);
  assert.equal(a.db.getCadastroPendente().pontos[0].id_rota, 'p1');
  assert.equal(Number(ponto(a, 'p1').ordem), 1000001);
});

test('uma chamada concorrente sincroniza PJ e parada criadas durante o primeiro envio', async () => {
  const gas = harness();
  let segunda;
  const a = await device(gas, { onPost: body => {
    if (body.action !== 'cadastroSync' || segunda) return;
    const rota = a.db.criarRoteiro('ROTA');
    const pj = a.db.salvarEntidadeCadastro('pj', { id: 'empresa', nome: 'Empresa' });
    a.db.criarPonto({ idRota: 'p1', roteiroId: rota.id, pj_id: pj.id });
    segunda = a.sync();
  } });
  const primeira = await a.sync();
  assert.equal(primeira.ok, true, primeira.error);
  assert.equal((await segunda).ok, true);
  assert.equal(a.db.getCadastroPendenteCount(), 0);
  assert.equal(gas.sync({ since: 0 }).pontos[0].pj_id, 'empresa');
});

test('carga de revisão zero continua após uma parada inválida', async () => {
  const gas = harness();
  const sh = new Sheet();
  sh.rows = [Array.from(gas.context.CADASTRO_PONTOS_HEADERS)];
  for (let i = 1; i <= 1502; i++) {
    sh.rows.push(['p' + i, 'Empresa', '', '', '', '', '', '', 'ROTA', i, 1, 0, '2026-10-01T00:00:00.000Z', 'migração',
      i === 1502 ? 1 : 0, '', 'null', '', 0]);
  }
  gas.sheets.set('CadastroPontos', sh);
  let enviosInvalidos = 0;
  const a = await device(gas, { onPost: body => {
    if (body.pontos?.some(p => p.id_rota === 'invalido')) enviosInvalidos++;
  } });
  const rota = a.db.criarRoteiro('OUTRA');
  a.db.criarPonto({ idRota: 'invalido', cliente: 'Sem PJ', roteiroId: rota.id });
  const resultado = await a.sync();
  assert.equal(resultado.ok, false);
  assert.ok(ponto(a, 'p1502'), 'o delta seguinte precisa chegar apesar da edição recusada');
  assert.equal(a.db.getCadastroPendente().pontos[0].id_rota, 'invalido');
  assert.equal(enviosInvalidos, 1);
});

test('roteiro e ponto criados num aparelho aparecem no outro', async () => {
  const gas = harness();
  const a = await device(gas), b = await device(gas);
  const novo = a.db.criarRoteiro('ESCOLAS', 'Organicos');
  const id = parada(a, novo.id, { cliente: 'Padaria', endereco_proprio: true, logradouro: 'Rua Nova', cep: '01001000' });
  assert.equal(a.db.getCadastroPendenteCount() > 0, true);

  const ra = await a.sync();
  assert.equal(ra.ok, true, ra.error);
  assert.equal(a.db.getCadastroPendenteCount(), 0);

  const rb = await b.sync();
  assert.equal(rb.ok, true, rb.error);
  assert.deepEqual(nomes(b), ['ESCOLAS']);
  assert.equal(ponto(b, id).cliente, 'Padaria');
  assert.equal(ponto(b, id).cep, '01001000');
  assert.equal(ponto(b, id).roteiro_nome, 'ESCOLAS');
  assert.equal(b.db.getRoteiros()[0].tipo_residuo, 'Organicos');
  assert.equal(b.db.getCadastroPendenteCount(), 0, 'o que veio do GAS nao volta como pendente');
  assert.equal((await b.sync()).recebidos, 0);
});

test('edicao de um aparelho chega ao outro e a importacao manual de CSV nao a desfaz', async () => {
  const gas = harness();
  const a = await device(gas), b = await device(gas);
  const rota = a.db.criarRoteiro('SAT01');
  const p1 = parada(a, rota.id, { idRota: '1', cliente: 'Original 1', endereco_proprio: true, logradouro: 'Rua A' });
  parada(a, rota.id, { idRota: '2', cliente: 'Original 2', endereco_proprio: true, logradouro: 'Rua B' });
  await a.sync(); await b.sync();

  a.db.upsertCliente({ idRota: p1, Cliente: 'Original 1', logradouro: 'Rua Editada em A', Número: '10', CEP: '88000000', Telefone1: '', Telefone2: '',
    roteiro_id: ponto(a, p1).roteiro_id, Ordem: 1, ativo: true, endereco_proprio: true }, { origemApp: true });
  await a.sync(); await b.sync();
  assert.equal(ponto(b, '1').logradouro, 'Rua Editada em A');
  assert.equal(ponto(b, '2').logradouro, 'Rua B');

  b.db.importRoteirosCsv(csv(linha(1, 'SAT01', 'Original 1', 1)));
  assert.equal(ponto(b, '1').logradouro, 'Rua Editada em A', 'CSV antigo nao sobrescreve o que veio de outro aparelho');
});

test('conflito: a edicao mais recente vence nos dois aparelhos', async () => {
  const gas = harness();
  const a = await device(gas), b = await device(gas);
  const rota = a.db.criarRoteiro('SAT01');
  parada(a, rota.id, { idRota: '1', cliente: 'Empresa', endereco_proprio: true, logradouro: 'Original' });
  await a.sync(); await b.sync();
  const edita = (d, rua, quando) => {
    d.db.upsertCliente({ idRota: '1', Cliente: 'Empresa', logradouro: rua, Número: '10', CEP: '1', Telefone1: '', Telefone2: '',
      roteiro_id: ponto(d, '1').roteiro_id, Ordem: 1, ativo: true, endereco_proprio: true }, { origemApp: true });
    d.db.db.run('UPDATE clientes SET editado_em = ? WHERE id_rota = ?', [quando, '1']);
  };
  // As duas edições são posteriores à criação da parada; a de A é a mais recente.
  edita(a, 'Mais nova (A)', new Date(Date.now() + 2000).toISOString());
  edita(b, 'Mais velha (B)', new Date(Date.now() + 1000).toISOString());
  await a.sync();
  const rb = await b.sync();
  assert.equal(rb.ok, true, rb.error);
  assert.equal(ponto(b, '1').logradouro, 'Mais nova (A)');
  assert.equal(b.db.getCadastroPendenteCount(), 0);
  await a.sync();
  assert.equal(ponto(a, '1').logradouro, 'Mais nova (A)');
});

test('renomear roteiro propaga e mantem o nome original como apelido', async () => {
  const gas = harness();
  const a = await device(gas), b = await device(gas);
  const sat = a.db.criarRoteiro('SAT01');
  parada(a, sat.id, { idRota: '1', cliente: 'A' });
  await a.sync(); await b.sync();

  a.db.atualizarRoteiro(sat.id, { nome: 'SAT-01', tipoResiduo: 'Organicos' });
  await a.sync(); await b.sync();
  assert.deepEqual(nomes(b), ['SAT-01']);
  assert.equal(b.db.getRoteiros()[0].tipo_residuo, 'Organicos');
  b.db.importRoteirosCsv(csv(linha(1, 'SAT01', 'A', 1)));
  assert.deepEqual(nomes(b), ['SAT-01'], 'reimportar nao recria SAT01');
});

test('reordenar no organizador propaga a nova ordem', async () => {
  const gas = harness();
  const a = await device(gas), b = await device(gas);
  const rota = a.db.criarRoteiro('SAT01');
  parada(a, rota.id, { idRota: '1', cliente: 'A', ordem: 1 });
  parada(a, rota.id, { idRota: '2', cliente: 'B', ordem: 2 });
  await a.sync(); await b.sync();
  a.db.applyRoteiroOrder(ponto(a, '1').roteiro_id, ['2', '1']);
  await a.sync(); await b.sync();
  assert.equal(Number(ponto(b, '2').ordem), 1);
  assert.equal(Number(ponto(b, '1').ordem), 2);
});

test('exclusao propaga; aparelho com coletas do ponto apenas o inativa', async () => {
  const gas = harness();
  const a = await device(gas), b = await device(gas), c = await device(gas);
  const sat = a.db.criarRoteiro('NOVO');
  const id = parada(a, sat.id, { cliente: 'Temporario' });
  await a.sync(); await b.sync(); await c.sync();
  c.db.saveColetaOperation({ operationId: 'op', data: '2026-10-01', roteiro: 'NOVO',
    entries: [{ id_rota: id, quantidade: 1, intercorrencia: '', cliente: 'Temporario', sync_id: 's1' }] });

  a.db.excluirPonto(id);
  await a.sync();
  assert.equal((await b.sync()).ok, true);
  assert.equal(ponto(b, id), null);
  assert.equal((await c.sync()).ok, true);
  assert.equal(ponto(c, id).ativo, 0, 'tem coletas: fica inativo');
  b.db.importRoteirosCsv(csv(linha(id, 'NOVO', 'Voltou')));
  assert.equal(ponto(b, id), null, 'lapide impede que o CSV recrie o ponto');
});

test('GAS antigo (sem cadastroSync) e detectado e nada e dado como enviado', async () => {
  const gas = harness();
  const a = await device(gas, { gasVersion: 'antigo' });
  a.db.criarRoteiro('NOVO');
  const r = await a.sync();
  assert.equal(r.ok, false);
  assert.match(r.error, /sincronização de clientes|API v14/);
  assert.equal(a.db.getCadastroPendenteCount(), 1, 'continua pendente');
});

test('sem token a sincronizacao e pulada sem erro e sem perder pendencias', async () => {
  const gas = harness();
  const a = await device(gas, { token: '' });
  a.db.criarRoteiro('NOVO');
  const r = await a.sync();
  assert.equal(r.ok, false);
  assert.equal(r.skipped, true);
  assert.equal(a.db.getCadastroPendenteCount(), 1);
});

test('token errado e falha do GAS nao marcam nada como enviado', async () => {
  const gas = harness();
  const a = await device(gas, { token: 'token-errado-com-mais-de-trinta-caracteres' });
  a.db.criarRoteiro('NOVO');
  const r = await a.sync();
  assert.equal(r.ok, false);
  assert.equal(a.db.getCadastroPendenteCount(), 1);
});

test('mais de um lote: 450 pontos sao enviados e recebidos por inteiro', async () => {
  const gas = harness();
  const a = await device(gas), b = await device(gas);
  const rot = a.db.criarRoteiro('GRANDE');
  const pj = novaPj(a);
  for (let i = 0; i < 450; i++) a.db.criarPonto({ cliente: `Cliente ${i}`, roteiroId: rot.id, pj_id: pj.id });
  const ra = await a.sync();
  assert.equal(ra.ok, true, ra.error);
  assert.equal(ra.enviados, 451);
  const rb = await b.sync();
  assert.equal(rb.ok, true, rb.error);
  assert.equal(b.db.getClientesByRoteiro(b.db.getRoteiros()[0].id).length, 450);
});

test('clientes preservam conflito entre aparelhos e reaplicam na revisao atual', async () => {
  const gas = harness(), a = await device(gas), b = await device(gas);
  const edit = (d,nome) => d.db.salvarEntidadeCadastro('pj',{id:'empresa',nome});
  edit(a,'Um'); edit(a,'Dois');
  assert.equal((await a.clientes()).ok,true);
  await b.clientes();
  edit(b,'Compartilhada'); await b.clientes();
  edit(a,'Local'); edit(a,'Local final'); await a.clientes();
  assert.equal(a.db.listarConflitosCadastro()[0].remoto.nome,'Compartilhada');
  a.db.resolverConflitoCadastro('pj','empresa','local');
  await a.clientes(); await b.clientes();
  assert.equal(b.db.listarEntidadesCadastro('pj')[0].nome,'Local final');
});


test('edição durante envio sobrevive à confirmação e versão antiga preserva a fila', async () => {
  const gas = harness(), d = await device(gas);
  d.db.salvarEntidadeCadastro('pf',{id:'pessoa',nome:'Antes'});
  const envio = d.clientes();
  d.db.salvarEntidadeCadastro('pf',{id:'pessoa',nome:'Durante'});
  assert.equal((await envio).ok,true);
  assert.equal(d.db.listarOperacoesCadastroPendentes().length,1);
  assert.equal(d.db.listarEntidadesCadastro('pf')[0].nome,'Durante');
  assert.equal((await d.clientes()).ok,true);
  const antigo = await device(gas,{gasVersion:'antigo'});
  antigo.db.salvarEntidadeCadastro('pj',{nome:'Pendente'});
  assert.equal((await antigo.clientes()).ok,false);
  assert.equal(antigo.db.listarOperacoesCadastroPendentes().length,1);
});


test('recibo sem linha canônica na revisão aceita preserva a fila', async () => {
  const d = await device(harness());
  const local = d.db.salvarEntidadeCadastro('pj',{nome:'Local'});
  const ops = d.db.listarOperacoesCadastroPendentes();
  for (const pjs of [[],[{...local,rev:0}]]) {
    assert.throws(() => d.db.aplicarRespostaClientes({pjs,pfs:[],vinculos:[],aceitas:[ops[0].opId],invalidas:[],conflitos:[]},ops));
    assert.equal(d.db.listarOperacoesCadastroPendentes().length,1);
  }
});

test('resolução feita durante flush cancela sucessoras do lote seguinte', async () => {
  const d = await device(harness());
  const local = d.db.salvarEntidadeCadastro('pj',{id:'conflito',nome:'Local'});
  await d.clientes();
  d.db.db.run('UPDATE cadastro_pj SET rev=0 WHERE id=?',[local.id]);
  // Simula 501 alterações offline da mesma entidade sem exportar o banco a cada linha.
  for (let i=0;i<501;i++) d.db.db.run('INSERT INTO cadastro_outbox(op_id,tipo,entidade_id,rev_base,dados,criado_em) VALUES (?,?,?,?,?,?)',
    ['op'+i,'pj',local.id,i,JSON.stringify({...local,nome:'Obsoleta'}),local.criado_em]);
  const aplicar = d.db.aplicarRespostaClientes.bind(d.db), envios = [];
  d.db.aplicarRespostaClientes = (r,ops) => {envios.push(...ops); return aplicar(r,ops);};
  d.db.flush = async () => {
    if (d.db.listarConflitosCadastro().length) d.db.resolverConflitoCadastro('pj',local.id,'remoto');
  };
  assert.equal((await d.clientes()).ok,true);
  assert.equal(envios.some(op => op.opId === 'op500'),false);
  assert.equal(d.db.listarConflitosCadastro().length,0);
});

test('retirar ponto e PJ offline confirma ambos sem conflito', async () => {
  const gas = harness(), a = await device(gas), b = await device(gas);
  const rota = a.db.criarRoteiro('ROTA');
  const pj = a.db.salvarEntidadeCadastro('pj', { nome: 'Empresa' });
  const id = a.db.criarPonto({ roteiroId: rota.id, pj_id: pj.id });
  assert.equal((await a.sync()).ok, true);
  a.db.excluirPonto(id);
  a.db.retirarEntidadeCadastro('pj', pj.id);
  assert.equal((await a.clientes()).ok, true);
  assert.equal(a.db.listarConflitosCadastro().length, 0);
  assert.equal(a.db.listarOperacoesCadastroPendentes().length, 0);
  assert.equal((await b.sync()).ok, true);
  assert.deepEqual(Array.from(b.db.listarEntidadesCadastro('pj'), p => p.id), ['pj-teste'], 'so a PJ de base do GAS simulado');
});

test('dois aparelhos criam paradas offline com identidades independentes', async () => {
  const gas = harness(), a = await device(gas), b = await device(gas);
  const criar = (d, nome) => parada(d, d.db.criarRoteiro('SAT').id, { cliente: nome });
  const primeiro = criar(a, 'Primeiro'), segundo = criar(b, 'Segundo');
  assert.notEqual(primeiro, segundo);
  await a.sync(); await b.sync(); await a.sync();
  assert.equal(ponto(a, primeiro).cliente, 'Primeiro');
  assert.equal(ponto(a, segundo).cliente, 'Segundo');
});

test('ponto invalido de outra PJ permite confirmar retirada independente', async () => {
  const gas = harness(), a = await device(gas), b = await device(gas);
  const rota = a.db.criarRoteiro('ROTA');
  const pjA = a.db.salvarEntidadeCadastro('pj', { nome: 'Retirar' });
  const pjB = a.db.salvarEntidadeCadastro('pj', { nome: 'Manter' });
  const primeiro = a.db.criarPonto({ roteiroId: rota.id, pj_id: pjA.id });
  const segundo = a.db.criarPonto({ roteiroId: rota.id, pj_id: pjB.id });
  assert.equal((await a.sync()).ok, true);
  a.db.excluirPonto(primeiro);
  a.db.retirarEntidadeCadastro('pj', pjA.id);
  a.db.db.run('UPDATE clientes SET ordem=1000001, enviado_em=NULL WHERE id_rota=?', [segundo]);
  assert.equal((await a.sync()).ok, false);
  assert.equal(a.db.getCadastroPendente().pontos[0].id_rota, segundo);
  assert.equal(a.db.listarOperacoesCadastroPendentes().length, 0);
  assert.equal(a.db.listarConflitosCadastro().length, 0);
  assert.equal((await b.sync()).ok, true);
  assert.deepEqual(Array.from(b.db.listarEntidadesCadastro('pj'), p => p.nome).filter(n => n !== 'PJ Teste'), ['Manter']);
});
