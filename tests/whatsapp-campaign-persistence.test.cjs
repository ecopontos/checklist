const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

async function setup(saved) {
  const storage = new Map(saved ? [['app3_db', saved]] : []);
  let failPersistence = false;
  const localStorage = {
    getItem: key => storage.get(key) ?? null,
    removeItem: key => storage.delete(key),
    setItem(key, value) {
      if (failPersistence && key === 'app3_db') throw new Error('QuotaExceeded');
      storage.set(key, String(value));
    }
  };
  const context = vm.createContext({
    console,
    crypto: require('node:crypto').webcrypto,
    localStorage,
    initSqlJs: () => require('../vendor/sql-wasm.js')({
      locateFile: file => path.resolve('vendor', file)
    })
  });
  const module = new vm.SourceTextModule(fs.readFileSync('database.js', 'utf8'), { context });
  await module.link(() => {});
  await module.evaluate();
  const db = module.namespace.default;
  await db.init();
  return {
    db,
    storage,
    failPersistence: value => { failPersistence = value; }
  };
}

function item(overrides = {}) {
  return {
    itemId: 'item-1', occurrenceId: 'occ-1', idRota: '42',
    cliente: 'Cliente A', roteiro: 'R1', coletaData: '2026-09-18',
    intercorrencia: 'Bombona suja', message: 'Olá Cliente A: Bombona suja',
    phones: [{ slot: 1, exibicao: '(48) 99999-0000', digits: '5548999990000' }],
    ...overrides
  };
}

function campaign(overrides = {}) {
  return {
    campaignId: 'campaign-1',
    messageTemplate: 'Olá {nome}: {intercorrencia}',
    createdAt: '2026-09-18T11:59:00.000Z',
    items: [item()],
    ...overrides
  };
}

test('init cria o schema e campanha ativa pode ser retomada do armazenamento', async () => {
  const h = await setup();
  const tables = h.db.db.exec(`SELECT name FROM sqlite_master
    WHERE type = 'table' AND name IN ('whatsapp_campaigns', 'whatsapp_campaign_items')
    ORDER BY name`)[0].values.flat();
  assert.deepEqual(Array.from(tables), ['whatsapp_campaign_items', 'whatsapp_campaigns']);

  const created = await h.db.createWhatsappCampaign(campaign());
  assert.equal(created.items[0].status, 'pending');
  assert.equal(created.createdAt, '2026-09-18T11:59:00.000Z');

  const reloaded = await setup(h.storage.get('app3_db'));
  const active = reloaded.db.getActiveWhatsappCampaign();
  assert.equal(active.campaignId, 'campaign-1');
  assert.equal(active.items[0].message, 'Olá Cliente A: Bombona suja');
  assert.equal(active.items[0].phones[0].digits, '5548999990000');
  assert.equal(reloaded.db.getWhatsappCampaignHistory().length, 0);
});

test('transições persistem abertura e confirmação idempotente preserva o primeiro horário', async () => {
  const { db } = await setup();
  await db.createWhatsappCampaign(campaign());
  const opened = await db.transitionWhatsappCampaignItem('item-1', 'opened', {
    phoneSlot: 1, phone: '5548999990000', at: '2026-09-18T12:00:00.000Z'
  });
  assert.equal(opened.status, 'opened');
  assert.equal(db.getActiveWhatsappCampaign().items[0].status, 'opened');

  await db.transitionWhatsappCampaignItem('item-1', 'confirmed', {
    at: '2026-09-18T12:01:00.000Z'
  });
  const repeated = await db.transitionWhatsappCampaignItem('item-1', 'confirmed', {
    at: '2026-09-18T12:02:00.000Z'
  });
  assert.deepEqual(Array.from(db.getConfirmedWhatsappOccurrenceIds()), ['occ-1']);
  assert.equal(repeated.confirmedAt, '2026-09-18T12:01:00.000Z');
  assert.equal(db.getActiveWhatsappCampaign().items[0].confirmedAt, '2026-09-18T12:01:00.000Z');
});

test('falha de persistência restaura memória e armazenamento durante transição', async () => {
  const h = await setup();
  await h.db.createWhatsappCampaign(campaign());
  const savedPending = h.storage.get('app3_db');
  h.failPersistence(true);
  await assert.rejects(() => h.db.transitionWhatsappCampaignItem('item-1', 'deferred', {
    at: '2026-09-18T12:00:00.000Z'
  }), /QuotaExceeded/);
  assert.equal(h.db.getActiveWhatsappCampaign().items[0].status, 'pending');
  assert.equal(h.storage.get('app3_db'), savedPending);

  const reloaded = await setup(savedPending);
  assert.equal(reloaded.db.getActiveWhatsappCampaign().items[0].status, 'pending');
});

test('uma segunda campanha ativa é rejeitada e pending impede conclusão', async () => {
  const { db } = await setup();
  await db.createWhatsappCampaign(campaign());
  await assert.rejects(() => db.createWhatsappCampaign(campaign({ campaignId: 'campaign-2' })), /ativa/i);
  await assert.rejects(() => db.completeWhatsappCampaign('campaign-1', '2026-09-18T12:03:00.000Z'), /pending|pendente/i);
  assert.equal(db.getActiveWhatsappCampaign().status, 'active');
});

test('deferred permite concluir, não confirma ocorrência e histórico contém só concluídas', async () => {
  const { db } = await setup();
  await db.createWhatsappCampaign(campaign());
  await db.transitionWhatsappCampaignItem('item-1', 'deferred', {
    at: '2026-09-18T12:00:00.000Z'
  });
  assert.deepEqual(Array.from(db.getConfirmedWhatsappOccurrenceIds()), []);
  await db.completeWhatsappCampaign('campaign-1', '2026-09-18T12:03:00.000Z');
  assert.equal(db.getActiveWhatsappCampaign(), null);

  await db.createWhatsappCampaign(campaign({
    campaignId: 'campaign-2',
    createdAt: '2026-09-18T13:00:00.000Z',
    items: [item({ itemId: 'item-2', occurrenceId: 'occ-2' })]
  }));
  const history = db.getWhatsappCampaignHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].campaignId, 'campaign-1');
  assert.equal(history[0].completedAt, '2026-09-18T12:03:00.000Z');
  assert.equal(history[0].items[0].status, 'deferred');
});

test('valida identificadores, data civil, telefones e transições permitidas', async () => {
  const { db } = await setup();
  assert.throws(() => db.createWhatsappCampaign(campaign({ campaignId: '' })), /campanha|id/i);
  assert.throws(() => db.createWhatsappCampaign(campaign({
    items: [item({ coletaData: '2026-02-30' })]
  })), /data/i);
  assert.throws(() => db.createWhatsappCampaign(campaign({
    items: [item({ phones: '5548999990000' })]
  })), /telefone|phones/i);

  await db.createWhatsappCampaign(campaign());
  await assert.rejects(() => db.transitionWhatsappCampaignItem('item-1', 'confirmed', {
    at: '2026-09-18T12:01:00.000Z'
  }), /transição|status/i);
  await assert.rejects(() => db.transitionWhatsappCampaignItem('missing', 'deferred', {
    at: '2026-09-18T12:01:00.000Z'
  }), /item/i);
});

test('diretório agrupa os telefones normalizados por idRota', async () => {
  const { db } = await setup();
  db.addRoteiro('R1', 'Orgânicos');
  const roteiroId = db.getRoteiros()[0].id;
  db.upsertCliente({
    idRota: '42', idCliente: 'cliente-42', Cliente: 'Cliente A', logradouro: '',
    'Número': '', Complemento: '', CEP: '', Telefone1: '(48) 99999-0000',
    Telefone2: '48 3333-4444', roteiro_id: roteiroId, Ordem: 1, ativo: true
  });
  db.upsertCliente({
    idRota: '43', idCliente: 'cliente-43', Cliente: 'Sem telefone', logradouro: '',
    'Número': '', Complemento: '', CEP: '', Telefone1: '123', Telefone2: '',
    roteiro_id: roteiroId, Ordem: 2, ativo: true
  });

  const directory = db.getWhatsappContactDirectory();
  assert.equal(directory.length, 2);
  assert.equal(directory[0].idRota, '42');
  assert.equal(directory[0].cliente, 'Cliente A');
  assert.equal(directory[0].roteiroNome, 'R1');
  assert.equal(directory[0].tipoResiduo, 'Orgânicos');
  assert.equal(directory[1].idRota, '43');
  assert.equal(directory[1].phones.length, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(directory[0].phones)), [
    { slot: 1, exibicao: '(48) 99999-0000', digits: '5548999990000' },
    { slot: 2, exibicao: '48 3333-4444', digits: '554833334444' }
  ]);
});

test('diretório usa o tipo de resíduo cadastrado no SQLite e exclui clientes inativos', async () => {
  const { db } = await setup();
  db.addRoteiro('ROTA-VIDRO', 'Vidro');
  const roteiroId = db.getRoteiros()[0].id;
  for (const [idRota, ativo] of [['1', true], ['2', false]]) {
    db.upsertCliente({ idRota, idCliente: idRota, Cliente: 'Teste', logradouro: '',
      'Número': '', Complemento: '', CEP: '', Telefone1: '', Telefone2: '',
      roteiro_id: roteiroId, Ordem: 1, ativo });
  }
  const directory = db.getWhatsappContactDirectory();
  assert.equal(directory.length, 1);
  assert.equal(directory[0].idRota, '1');
  assert.equal(directory[0].tipoResiduo, 'Vidro');
});

test('normaliza instantes em UTC e ordena histórico pela cronologia entre offsets', async () => {
  const { db } = await setup();
  const first = await db.createWhatsappCampaign(campaign({
    createdAt: '2026-09-18T10:30:00-03:00'
  }));
  assert.equal(first.createdAt, '2026-09-18T13:30:00.000Z');
  const opened = await db.transitionWhatsappCampaignItem('item-1', 'opened', {
    phoneSlot: 1, phone: '5548999990000', at: '2026-09-18T12:00:00-03:00'
  });
  assert.equal(opened.openedAt, '2026-09-18T15:00:00.000Z');
  const confirmed = await db.transitionWhatsappCampaignItem('item-1', 'confirmed', {
    at: '2026-09-18T16:00:00+01:00'
  });
  assert.equal(confirmed.confirmedAt, '2026-09-18T15:00:00.000Z');
  await db.completeWhatsappCampaign('campaign-1', '2026-09-18T13:00:00-03:00');

  await db.createWhatsappCampaign(campaign({
    campaignId: 'campaign-2',
    createdAt: '2026-09-18T14:00:00+02:00',
    items: [item({ itemId: 'item-2', occurrenceId: 'occ-2' })]
  }));
  await db.transitionWhatsappCampaignItem('item-2', 'deferred');
  await db.completeWhatsappCampaign('campaign-2', '2026-09-18T17:00:00+02:00');

  const history = db.getWhatsappCampaignHistory();
  assert.deepEqual(Array.from(history, entry => entry.campaignId), ['campaign-1', 'campaign-2']);
  assert.equal(history[0].completedAt, '2026-09-18T16:00:00.000Z');
  assert.equal(history[1].createdAt, '2026-09-18T12:00:00.000Z');
  assert.equal(history[1].completedAt, '2026-09-18T15:00:00.000Z');
});

test('abertura exige correspondência exata com slot e digits do snapshot', async () => {
  const { db } = await setup();
  await db.createWhatsappCampaign(campaign({
    items: [item({
      phones: [
        { slot: 1, exibicao: '(48) 99999-0000', digits: '5548999990000' },
        { slot: 2, exibicao: '(48) 3333-4444', digits: '554833334444' }
      ]
    })]
  }));

  await assert.rejects(() => db.transitionWhatsappCampaignItem('item-1', 'opened', {
    phoneSlot: 3, phone: '554833334444', at: '2026-09-18T12:00:00.000Z'
  }), /telefone|slot/i);
  await assert.rejects(() => db.transitionWhatsappCampaignItem('item-1', 'opened', {
    phoneSlot: 1, phone: '554833334444', at: '2026-09-18T12:00:00.000Z'
  }), /telefone|slot/i);
  assert.equal(db.getActiveWhatsappCampaign().items[0].status, 'pending');

  const opened = await db.transitionWhatsappCampaignItem('item-1', 'opened', {
    phoneSlot: 2, phone: '554833334444', at: '2026-09-18T12:00:00.000Z'
  });
  assert.equal(opened.status, 'opened');
  assert.equal(opened.phoneSlot, 2);
  assert.equal(opened.phone, '554833334444');
});

test('resolve, restaura e lista ocorrências de forma idempotente e durável', async () => {
  const h = await setup();
  assert.deepEqual(Array.from(h.db.getDismissedWhatsappOccurrenceIds()), []);

  await h.db.dismissWhatsappOccurrence('occ-1', '2026-11-05T12:00:00.000Z');
  await h.db.dismissWhatsappOccurrence('occ-1', '2026-11-05T13:00:00.000Z'); // idempotente
  await h.db.dismissWhatsappOccurrence('occ-2', '2026-11-05T12:30:00.000Z');
  assert.deepEqual(Array.from(h.db.getDismissedWhatsappOccurrenceIds()), ['occ-1', 'occ-2']);

  // Persistência sobrevive ao reload do armazenamento
  const reloaded = await setup(h.storage.get('app3_db'));
  assert.deepEqual(Array.from(reloaded.db.getDismissedWhatsappOccurrenceIds()), ['occ-1', 'occ-2']);

  await reloaded.db.restoreWhatsappOccurrence('occ-1');
  await reloaded.db.restoreWhatsappOccurrence('inexistente'); // idempotente
  assert.deepEqual(Array.from(reloaded.db.getDismissedWhatsappOccurrenceIds()), ['occ-2']);
});

test('resolver valida identificador e timestamp', async () => {
  const { db } = await setup();
  assert.throws(() => db.dismissWhatsappOccurrence('', '2026-11-05T12:00:00.000Z'), /ocorr|id/i);
  assert.throws(() => db.dismissWhatsappOccurrence('occ-1', 'nao-e-data'), /data|inválid/i);
});


test('repetir campanha parcial mantém só o número ainda sem confirmação para a mesma mensagem', async () => {
  const { db } = await setup();
  const first = item({ phones: [{ ...item().phones[0], recipients: [{ pjId: 'pj1', nome: 'Ana' }] }] });
  const second = item({ itemId: 'item-2',
    phones: [{ slot: 1, digits: '5548988880000', recipients: [{ pjId: 'pj1', nome: 'Bia' }] }] });
  await db.createWhatsappCampaign(campaign({ items: [first, second] }));
  await db.transitionWhatsappCampaignItem(first.itemId, 'opened', {
    phoneSlot: 1, phone: first.phones[0].digits, at: '2026-09-18T12:00:00Z'
  });
  await db.transitionWhatsappCampaignItem(first.itemId, 'confirmed', { at: '2026-09-18T12:01:00Z' });
  await db.transitionWhatsappCampaignItem(second.itemId, 'deferred');
  await db.completeWhatsappCampaign('campaign-1', '2026-09-18T12:02:00Z');
  assert.equal(db.getConfirmedWhatsappOccurrenceIds().length, 0);

  const retry = await db.createWhatsappCampaign(campaign({ campaignId: 'campaign-2',
    items: [{ ...first, itemId: 'retry-1' }, { ...second, itemId: 'retry-2' }]
  }));
  assert.deepEqual(Array.from(retry.items, entry => entry.itemId), ['retry-2']);
});


test('confirmar novo destinatário não oculta outro que ficou adiado', async () => {
  const { db } = await setup();
  const date = '2026-09-18T12:00:00Z';
  const destination = (itemId, digits) => item({ itemId,
    phones: [{ slot: 1, digits, recipients: [{ nome: itemId }] }] });
  const send = async entry => {
    await db.transitionWhatsappCampaignItem(entry.itemId, 'opened', { phoneSlot: 1, phone: entry.phones[0].digits, at: date });
    await db.transitionWhatsappCampaignItem(entry.itemId, 'confirmed', { at: date });
  };
  const a = destination('a', '5548999990000');
  const b = destination('b', '5548988880000');
  const c = destination('c', '5548977770000');
  await db.createWhatsappCampaign(campaign({ items: [a, b] }));
  await send(a);
  await db.transitionWhatsappCampaignItem(b.itemId, 'deferred');
  await db.completeWhatsappCampaign('campaign-1', date);
  await db.createWhatsappCampaign(campaign({ campaignId: 'campaign-2', items: [c] }));
  await send(c);
  assert.deepEqual(Array.from(db.getConfirmedWhatsappOccurrenceIds()), []);
  await db.completeWhatsappCampaign('campaign-2', date);
  const retry = { ...b, itemId: 'b-retry' };
  await db.createWhatsappCampaign(campaign({ campaignId: 'campaign-3', items: [retry] }));
  await send(retry);
  assert.deepEqual(Array.from(db.getConfirmedWhatsappOccurrenceIds()), ['occ-1']);
});

test('mesma mensagem e número em uma parada compartilham envio entre ocorrências', async () => {
  const { db } = await setup();
  const date = '2026-09-18T12:00:00Z';
  const original = item({ phones: [{ ...item().phones[0], recipients: [{ nome: 'Ana' }] }] });
  const other = { ...original, itemId: 'item-2', occurrenceId: 'occ-2',
    phones: [{ ...original.phones[0], recipients: [{ nome: 'Bia' }] }] };
  const created = await db.createWhatsappCampaign(campaign({ items: [original, other] }));
  assert.equal(created.items.length, 1);
  assert.deepEqual(Array.from(created.items[0].occurrenceIds), ['occ-1', 'occ-2']);
  assert.deepEqual(Array.from(created.items[0].phones[0].recipients, r => r.nome), ['Ana', 'Bia']);
  await db.transitionWhatsappCampaignItem(original.itemId, 'opened', { phoneSlot: 1, phone: original.phones[0].digits, at: date });
  await db.transitionWhatsappCampaignItem(original.itemId, 'confirmed', { at: date });
  assert.deepEqual(Array.from(db.getConfirmedWhatsappOccurrenceIds()), ['occ-1', 'occ-2']);
  await db.completeWhatsappCampaign('campaign-1', date);
  const later = await db.createWhatsappCampaign(campaign({ campaignId: 'campaign-2', items: [
    { ...original, itemId: 'item-3', occurrenceId: 'occ-3' },
    { ...original, itemId: 'item-4', occurrenceId: 'occ-4', message: 'Outra mensagem' },
    { ...original, itemId: 'item-5', occurrenceId: 'occ-5', idRota: '43' }
  ] }));
  assert.deepEqual(Array.from(later.items, entry => [entry.occurrenceId, entry.status]),
    [['occ-3', 'confirmed'], ['occ-4', 'pending'], ['occ-5', 'pending']]);
  assert.deepEqual(Array.from(db.getConfirmedWhatsappOccurrenceIds()), ['occ-1', 'occ-2', 'occ-3']);
  assert.equal(later.items[0].duplicateOf, original.itemId);
  assert.equal(later.items[0].openedAt, null);
  assert.equal(later.items[0].confirmedAt, null);
});
