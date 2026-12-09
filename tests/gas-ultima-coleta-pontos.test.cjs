const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

class RangeMock {
  constructor(sheet, row, column, rows, columns) {
    Object.assign(this, { sheet, row, column, rows, columns });
  }
  getValues() {
    return Array.from({ length: this.rows }, (_, rowOffset) =>
      Array.from({ length: this.columns }, (_, columnOffset) =>
        this.sheet.rows[this.row - 1 + rowOffset]?.[this.column - 1 + columnOffset] ?? ''
      )
    );
  }
}

class SheetMock {
  constructor() { this.rows = []; }
  getRange(row, column, rows = 1, columns = 1) {
    return new RangeMock(this, row, column, rows, columns);
  }
  getLastRow() { return this.rows.length; }
  getLastColumn() { return this.rows.reduce((max, row) => Math.max(max, row.length), 0); }
}

const sheets = new Map();
const spreadsheet = {
  getSheetByName: name => sheets.get(name) || null
};

const cacheStore = new Map();

const context = vm.createContext({
  console,
  JSON,
  Date,
  Number,
  String,
  Boolean,
  Array,
  Object,
  Math,
  isNaN,
  PropertiesService: {
    getScriptProperties: () => ({
      getProperty: key => ({ SPREADSHEET_ID: 'spreadsheet-test' })[key] || ''
    })
  },
  SpreadsheetApp: { openById: () => spreadsheet },
  CacheService: {
    getScriptCache: () => ({
      get: key => cacheStore.has(key) ? cacheStore.get(key) : null,
      put: (key, value) => { cacheStore.set(key, value); }
    })
  },
  ContentService: {
    MimeType: { JSON: 'json', TEXT: 'text' },
    createTextOutput: value => ({
      value,
      mimeType: '',
      setMimeType(mimeType) { this.mimeType = mimeType; return this; }
    })
  }
});

vm.runInContext(fs.readFileSync('gas/Code.gs', 'utf8'), context);


const HEADER = ['ID Rota', 'Data', 'Cliente', 'Roteiro', 'Quantidade', 'Intercorrência', 'Sincronizado Em', 'Sync ID'];
const coletasSheet = new SheetMock();
sheets.set('Coletas', coletasSheet);
const consultar = idRotas => JSON.parse(context.doGet({ parameter: { action: 'ultimaColetaPontos', idRotas } }).value);

coletasSheet.rows = [HEADER,
  ['1', '2026-08-01', 'CLIENTE 1', 'ROTA X', 5, '', '', ''],
  ['1', '2026-09-01', 'CLIENTE 1', 'ROTA X', 0, '1', '', ''],
  ['2', '2026-09-02', 'CLIENTE 2', 'ROTA Y', 4, '', '', ''],
  ['2', '2026-09-02', 'CLIENTE 2', 'ROTA Y', 3, 'Corrigido', '', ''],
  ['3', '2026-09-03', 'CLIENTE 3', 'ROTA X', 2, '', '', ''],
  ['1', '2026-07-01', 'CLIENTE 1', 'ROTA X', 9, 'Fora de ordem', '', '']
];

let r = consultar('1,2,9');
assert.strictEqual(r.ok, true);
assert.strictEqual(r.apiVersion, 18);
assert.strictEqual(r.source, 'ultimaColetaPontos');
assert.deepStrictEqual(r.data, [
  { id_rota: '1', data: '2026-09-01', quantidade: 0, intercorrencia: '1', roteiro: 'ROTA X' },
  { id_rota: '2', data: '2026-09-02', quantidade: 3, intercorrencia: 'Corrigido', roteiro: 'ROTA Y' }
], 'última coleta por parada, sem descartar quantidade 0, empate fica com a linha de baixo, parada sem coleta fica de fora');

assert.strictEqual(consultar('').ok, false, 'sem idRotas');
assert.strictEqual(consultar('1,=FORMULA()').ok, false, 'id inválido');
assert.strictEqual(consultar(Array.from({ length: 101 }, (_, i) => 'P' + i).join(',')).ok, false, 'limite de paradas');

// Janela recente + fallback: a parada 'ANTIGA' só aparece antes da janela.
cacheStore.clear();
context.COLETAS_RECENT_ROWS = 3;
coletasSheet.rows = [HEADER,
  ['ANTIGA', '2026-01-10', 'C', 'ROTA Z', 2, '', '', ''],
  ['NOVA', '2026-05-01', 'C', 'ROTA Z', 1, '', '', ''],
  ['NOVA', '2026-05-01', 'C', 'ROTA Z', 7, 'Mais nova', '', ''],
  ['X', '2026-06-01', 'C', 'ROTA Z', 1, '', '', ''],
  ['Y', '2026-06-02', 'C', 'ROTA Z', 1, '', '', '']
];
r = consultar('ANTIGA,NOVA');
assert.deepStrictEqual(r.data.map(p => [p.id_rota, p.data, p.quantidade]), [['ANTIGA', '2026-01-10', 2], ['NOVA', '2026-05-01', 7]],
  'fallback acha a parada antiga sem trocar a linha recente por uma antiga de mesma data');

const status = JSON.parse(context.doGet({ parameter: { action: 'status' } }).value);
assert.strictEqual(status.apiVersion, 18);

console.log('ultimaColetaPontos: última coleta por parada com quantidade e intercorrência: OK');
