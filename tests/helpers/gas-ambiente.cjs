const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Sheet } = require('./gas-mock.cjs');

// Ambiente simulado do Apps Script (planilha, Drive, propriedades) com o
// gas/Code.gs e o gas-teste/PrepararTeste.gs carregados.
function ambiente({ props = { SPREADSHEET_ID: 'ss-teste', AMBIENTE_TESTE: 'sim' }, sheets = new Map() } = {}) {
  const properties = new Map(Object.entries(props));
  const folders = new Map();
  const files = new Map();
  let nextFolder = 1;
  let nextFile = 1;
  const novaPasta = () => {
    const id = `pasta-${nextFolder++}`;
    const arquivos = [];
    const pasta = { id, arquivos, getId: () => id,
      getFilesByName: nome => { const achados = arquivos.filter(a => a.nome === nome); let i = 0; return { hasNext: () => i < achados.length, next: () => achados[i++] }; },
      createFile: blob => { const fileId = `arquivo-${nextFile++}`;
        const arquivo = { id: fileId, nome: blob.nome, texto: blob.texto, getId: () => fileId, getLastUpdated: () => new Date('2026-10-01T12:00:00Z'),
          setContent(texto) { arquivo.texto = texto; return arquivo; },
          getBlob: () => ({ getBytes: () => Array.from(Buffer.from(arquivo.texto)), getDataAsString: () => arquivo.texto }) };
        arquivos.push(arquivo); files.set(fileId, arquivo); return arquivo; } };
    folders.set(id, pasta);
    return pasta;
  };
  const spreadsheet = { getSheetByName: n => sheets.get(n) || null, insertSheet: n => { const s = new Sheet(); sheets.set(n, s); return s; } };
  const saida = value => ({ value, getContent: () => value, setMimeType() { return this; } });
  const logs = [];
  const context = vm.createContext({ console, JSON, Date, Number, String, Boolean, Array, Object, Math, isFinite, isNaN, RegExp, Error,
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => properties.get(k) ?? null, setProperty: (k, v) => properties.set(k, String(v)),
      setProperties: obj => Object.entries(obj).forEach(([k, v]) => properties.set(k, String(v))) }) },
    SpreadsheetApp: { openById: () => spreadsheet, flush() {} },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    CacheService: { getScriptCache: () => ({ get: () => null, put() {} }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: saida },
    Utilities: { DigestAlgorithm: { SHA_256: 'sha256' }, computeDigest: (alg, text) => [...require('node:crypto').createHash(alg).update(text).digest()], getUuid: () => require('node:crypto').randomUUID(), newBlob: (texto, tipo, nome) => ({ texto, tipo, nome }),
      // Só o formato 'yyyy-MM-dd' é usado pelo GAS nas coletas.
      formatDate: date => new Date(date).toISOString().slice(0, 10) },
    DriveApp: { createFolder: () => novaPasta(), getFolderById: id => { if (!folders.has(id)) throw new Error('pasta inexistente'); return folders.get(id); },
      getFileById: id => { if (!files.has(id)) throw new Error('sem acesso'); return files.get(id); } },
    Logger: { log: m => logs.push(m) } });
  vm.runInContext(fs.readFileSync('gas/Code.gs', 'utf8'), context);
  vm.runInContext(fs.readFileSync('gas-teste/PrepararTeste.gs', 'utf8'), context);
  return { context, properties, sheets, folders, files, logs };
}

module.exports = { ambiente };
