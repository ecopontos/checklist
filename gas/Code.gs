/**
 * Google Apps Script Web App bridge for the SATELITE v3 checklist app.
 * Deploy as Web App (Execute as: Me, Who has access: Anyone).
 *
 * Script Properties required (Project Settings > Script Properties):
 *   SPREADSHEET_ID        - id of the Google Sheet (coletas + abas de roteiros)
 *   DRIVE_FOLDER_ID       - id of the Drive folder containing cstExportaCheckList.csv
 *   CHECKLISTS_FOLDER_ID   - id of the Drive folder that receives checklist PDFs
 *   ROUTE_CHANGES_TOKEN    - shared token used by apps and the Access frontend
 */

var TBL_ROTAS = 'tblRotas';
var TBL_CLIENTES = 'shtClientes';
var TBL_ROTEIROS = 'tblRoteiros';
var CSV_FILE_NAME = 'cstExportaCheckList.csv';
var COLETAS_SHEET_NAME = 'Coletas';
var AGENDAMENTOS_SHEET_NAME = 'verdesagendados';
var AGENDAMENTOS_HEADERS = [
    'ID', 'Cliente', 'Endereço', 'Materiais', 'Data Prevista', 'Sincronizado Em'
];
var AGENDAMENTOS_FOTOS_SUBFOLDER = 'AgendamentosFotos';
var AGENDAMENTO_FOTO_NOME_RE = /^foto_[123]\.(jpg|jpeg|png)$/i;
var AGENDAMENTO_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
var AGENDAMENTO_FOTO_MAX_BYTES = 8 * 1024 * 1024;
var ROUTE_CHANGES_SHEET_NAME = 'AlteracoesRoteiros';
var ROUTE_CHANGES_HEADERS = [
    'Change ID', 'ID Rota', 'Inativo', 'Ordem', 'Roteiro', 'Alterado Em',
    'Origem', 'Status', 'Recebido Em', 'Processado Em', 'Mensagem'
];
var ROUTE_CHANGES_MAX_DELIVERY = 2000;
var CLIENT_CHANGES_SHEET_NAME = 'AlteracoesClientes';
var CLIENT_CHANGES_HEADERS = [
    'Change ID', 'ID Cliente', 'Campos', 'Alterado Em', 'Origem',
    'Status', 'Recebido Em', 'Processado Em', 'Mensagem'
];
var CLIENT_EDITABLE_FIELDS = ['Cliente', 'Número', 'Complemento', 'CEP', 'Telefone1', 'Telefone2'];
// v13: cache.put protegido nas leituras + intercorrências atuais lidas em
// blocos. Sem mudança de contrato (respostas idênticas); o bump serve só para
// tornar o deploy verificável via ?action=status.
// v14: cadastro compartilhado (action=cadastroSync) e consultas por roteiro que
// entendem nomes antigos de roteiros renomeados no app.
// v18: action=ultimaColetaPontos — última coleta (data, quantidade e
// intercorrência) de cada parada pedida, para o perfil do cliente.
var GAS_API_VERSION = 18;
var ULTIMA_COLETA_PONTOS_MAX = 100;
var INSTANCIAS_SHEET = 'Instancias';
var INTERCORRENCIAS_RECENCIA_DIAS = [30, 60, 90];
var INTERCORRENCIAS_RECENCIA_PADRAO = 90;
// Consultas de última coleta varrem apenas as linhas mais recentes da aba
// Coletas (append-only, cronológica). Varrer a aba inteira chega a ~37s e pode
// estourar o limite do GAS. Se o roteiro não aparecer na janela, há fallback
// para varredura completa.
var COLETAS_RECENT_ROWS = 8000;
// getIntercorrenciasAtuais_ agrega a última coleta de cada ponto em toda a
// história (varredura total é inerente à semântica). Para não carregar a aba
// Coletas inteira na memória de uma vez, lê em blocos deste tamanho.
var INTERCORRENCIAS_CHUNK_ROWS = 5000;

function getConfig_() {
    var props = PropertiesService.getScriptProperties();
    return {
        spreadsheetId: props.getProperty('SPREADSHEET_ID'),
        folderId: props.getProperty('DRIVE_FOLDER_ID'),
        checklistsFolderId: props.getProperty('CHECKLISTS_FOLDER_ID'),
        routeChangesToken: props.getProperty('ROUTE_CHANGES_TOKEN')
    };
}

function jsonResponse_(obj) {
    return ContentService.createTextOutput(JSON.stringify(obj))
        .setMimeType(ContentService.MimeType.JSON);
}

function recordHeartbeat_(source, meta) {
    try {
        if (!meta || !meta.iid) { return; }
        var config = getConfig_();
        if (!config.spreadsheetId) { return; }
        var lock = LockService.getScriptLock();
        try { lock.waitLock(2000); } catch (e) { return; }
        try {
            var ss = SpreadsheetApp.openById(config.spreadsheetId);
            var sh = ss.getSheetByName(INSTANCIAS_SHEET);
            if (!sh) {
                sh = ss.insertSheet(INSTANCIAS_SHEET);
                sh.appendRow(['instanceId', 'apelido', 'appVersion', 'gasUrlConfig',
                    'gasApiVersion', 'primeiroAcesso', 'ultimoAcesso', 'ultimaAcao',
                    'totalChamadas', 'userAgent']);
            }
            var now = new Date();
            var data = sh.getDataRange().getValues();
            var rowIndex = -1;
            for (var i = 1; i < data.length; i++) {
                if (String(data[i][0]) === String(meta.iid)) { rowIndex = i + 1; break; }
            }
            if (rowIndex === -1) {
                sh.appendRow([escapeSheetTextValue_(meta.iid), escapeSheetTextValue_(meta.nick || ''),
                    escapeSheetTextValue_(meta.av || ''), escapeSheetTextValue_(meta.gu || ''),
                    GAS_API_VERSION, now, now, escapeSheetTextValue_(source || ''), 1,
                    escapeSheetTextValue_(meta.ua || '')]);
            } else {
                var prev = data[rowIndex - 1];
                var total = (Number(prev[8]) || 0) + 1;
                var primeiro = prev[5] || now;
                sh.getRange(rowIndex, 1, 1, 10).setValues([[
                    escapeSheetTextValue_(meta.iid),
                    escapeSheetTextValue_(meta.nick || prev[1] || ''),
                    escapeSheetTextValue_(meta.av || ''),
                    escapeSheetTextValue_(meta.gu || ''),
                    GAS_API_VERSION,
                    primeiro,
                    now,
                    escapeSheetTextValue_(source || ''),
                    total,
                    escapeSheetTextValue_(meta.ua || prev[9] || '')
                ]]);
            }
        } finally {
            lock.releaseLock();
        }
    } catch (err) {
        try { Logger.log('recordHeartbeat falhou: ' + err); } catch (_) { /* ignora */ }
    }
}

function doGet(e) {
    var params = (e && e.parameter) || {};

    recordHeartbeat_(params.action || 'get', {
        iid: params.iid, nick: params.nick, av: params.av, gu: params.gu, ua: params.ua
    });

    if (params.action === 'status') {
        return jsonResponse_({
            ok: true,
            service: 'satelite-gas',
            apiVersion: GAS_API_VERSION,
            novidadesRoteiros: true,
            routeChangesConfigured: Boolean(getConfig_().routeChangesToken),
            clientesSync: true,
            pontosVinculados: true,
            clientesConfigurado: Boolean(PropertiesService.getScriptProperties().getProperty('CADASTRO_CLIENTES_FILE_ID')),
            cadastroMigrado: cadastroMigrado_(),
            cadastro: true
        });
    }

    if (params.action === 'alteracoesRoteiros') {
        return getPendingRouteChanges_(params.token || '');
    }

    if (params.action === 'ultimaColeta') {
        return getUltimaColeta_(params.roteiro || '');
    }

    if (params.action === 'ultimaColetaDetalhada') {
        return getUltimaColetaDetalhada_(params.roteiro || '');
    }

    if (params.action === 'intercorrenciasRoteiro') {
        return getIntercorrenciasRoteiro_(params.roteiro || '');
    }

    if (params.action === 'ultimaColetaPontos') {
        return getUltimaColetaPontos_(params.idRotas || '');
    }

    if (params.action === 'intercorrenciasAtuais') {
        return getIntercorrenciasAtuais_(params.dias);
    }

    if (params.action === 'agendamentos') {
        return getAgendamentos_(params.data || '');
    }

    if (params.action === 'agendamentoFotos') {
        return getAgendamentoFotos_(params.id || '', params.incluirBase64 === 'true');
    }

    if (params.action === 'historicoColetas') {
        return getHistoricoColetas_(params.mes || '');
    }

    if (params.action === 'roteirosCsv') {
        if (cadastroMigrado_()) return jsonResponse_({ok:false,cadastroMigrado:true,error:'A carga pelo CSV foi desativada neste ambiente.'});
        return getRoteirosCsv_();
    }

    // Fonte de roteiros: snapshot normalizado (contrato roteiros/v1) montado das
    // abas do Sheets. Vale como action=roteiros e como padrão.
    return getRoteirosNormalizados_();
}

// O CSV do Access permanece no Drive. Devolve o texto original para que o
// importador local use exatamente as mesmas colunas da antiga leitura da LAN.
function getRoteirosCsv_() {
    return jsonResponse_(readRoteirosCsv_());
}

function readRoteirosCsv_() {
    var config = getConfig_();
    if (!config.folderId) {
        return { ok: false, error: 'DRIVE_FOLDER_ID não configurado' };
    }

    try {
        var files = DriveApp.getFolderById(config.folderId).getFilesByName(CSV_FILE_NAME);
        var latest = null;
        var modifiedTime = null;
        while (files.hasNext()) {
            var candidate = files.next();
            var candidateTime = candidate.getLastUpdated();
            if (!latest || candidateTime.getTime() > modifiedTime.getTime()) {
                latest = candidate;
                modifiedTime = candidateTime;
            }
        }
        if (!latest) {
            return { ok: false, error: 'Arquivo ' + CSV_FILE_NAME + ' não encontrado na pasta do Drive' };
        }

        var decoded = decodeCsvBlob_(latest.getBlob());
        return {
            ok: true,
            apiVersion: GAS_API_VERSION,
            source: 'drive-csv',
            content: decoded.content,
            encoding: decoded.encoding,
            modifiedTime: modifiedTime.toISOString()
        };
    } catch (err) {
        return { ok: false, error: err.message };
    }
}

function decodeCsvBlob_(blob) {
    var bytes = blob.getBytes();
    var encoding = detectCsvEncoding_(bytes);
    return {
        content: blob.getDataAsString(encoding).replace(/^\uFEFF/, ''),
        encoding: encoding
    };
}

function detectCsvEncoding_(bytes) {
    if (bytes.length >= 2) {
        var first = bytes[0] & 255;
        var second = bytes[1] & 255;
        if (first === 255 && second === 254) return 'UTF-16LE';
        if (first === 254 && second === 255) return 'UTF-16BE';
    }
    var sampleSize = Math.min(bytes.length, 200);
    var evenNulls = 0;
    var oddNulls = 0;
    for (var i = 0; i < sampleSize; i++) {
        if ((bytes[i] & 255) !== 0) continue;
        if (i % 2 === 0) evenNulls++;
        else oddNulls++;
    }
    if (sampleSize >= 8 && oddNulls >= sampleSize / 4 && oddNulls > evenNulls * 2) return 'UTF-16LE';
    if (sampleSize >= 8 && evenNulls >= sampleSize / 4 && evenNulls > oddNulls * 2) return 'UTF-16BE';
    return 'UTF-8';
}

// L\u00EA tblRotas + shtClientes + tblRoteiros e devolve o snapshot normalizado
// (contrato roteiros/v1) que o desktop/logistics consome. Substitui o antigo
// formato achatado.
function getRoteirosNormalizados_() {
    var config = getConfig_();
    if (!config.spreadsheetId) {
        return jsonResponse_({ ok: false, error: 'SPREADSHEET_ID n\u00E3o configurado' });
    }

    var ss;
    try {
        ss = SpreadsheetApp.openById(config.spreadsheetId);
    } catch (err) {
        return jsonResponse_({ ok: false, error: 'N\u00E3o foi poss\u00EDvel abrir a planilha ' + config.spreadsheetId + ': ' + err.message });
    }

    var sheetRotas = ss.getSheetByName(TBL_ROTAS);
    var sheetClientes = ss.getSheetByName(TBL_CLIENTES);
    var sheetRoteiros = ss.getSheetByName(TBL_ROTEIROS);

    var missing = [];
    if (!sheetRotas) missing.push(TBL_ROTAS);
    if (!sheetClientes) missing.push(TBL_CLIENTES);
    if (!sheetRoteiros) missing.push(TBL_ROTEIROS);
    if (missing.length) {
        return jsonResponse_({ ok: false, error: 'Aba(s) n\u00E3o encontrada(s): ' + missing.join(', ') });
    }

    try {
        var norm = buildRoteirosNormalizados_(
            sheetRotas.getDataRange().getValues(),
            sheetClientes.getDataRange().getValues(),
            sheetRoteiros.getDataRange().getValues()
        );

        var pontos = 0;
        for (var i = 0; i < norm.roteiros.length; i++) pontos += norm.roteiros[i].pontos.length;

        // "S\u00F3 reimporta quando muda": data de modifica\u00E7\u00E3o da planilha.
        var modifiedTime;
        try {
            modifiedTime = DriveApp.getFileById(config.spreadsheetId).getLastUpdated().toISOString();
        } catch (e) {
            modifiedTime = new Date().toISOString();
        }

        return jsonResponse_({
            ok: true,
            apiVersion: GAS_API_VERSION,
            contract: 'roteiros/v1',
            modifiedTime: modifiedTime,
            counts: { clientes: norm.clientes.length, roteiros: norm.roteiros.length, pontos: pontos },
            skipped: norm.skipped,
            skippedDetalhe: norm.skippedDetalhe,
            conflitosIdUnico: norm.conflitosIdUnico,
            clientes: norm.clientes,
            roteiros: norm.roteiros
        });
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

// Fun\u00E7\u00E3o pura (sem chamadas ao Sheets), test\u00E1vel: recebe as matrizes de
// getValues() das 3 abas (tblRotas, shtClientes, tblRoteiros) e devolve a
// vis\u00E3o normalizada { clientes, roteiros, skipped, skippedDetalhe,
// conflitosIdUnico } do contrato roteiros/v1.
// Junta tblRotas -> cliente por idPJ e -> roteiro por idRoteiro; emite cliente
// deduplicado por idUnico (= idUnico2). logradouro \u00E9 lido defensivamente
// (coluna a confirmar na aba real; "" se ausente). Tipo de Res\u00EDduo N\u00C3O faz
// parte do contrato v1.
// Ordem vem do Sheets como n\u00FAmero (1) ou texto com v\u00EDrgula decimal do
// export do Access ("1,00"). Number("1,00") \u00E9 NaN; troca a v\u00EDrgula antes.
function parseOrdem_(val) {
    if (val === '' || val === null || val === undefined) return 0;
    var num = (typeof val === 'number') ? val : Number(String(val).trim().replace(',', '.'));
    return isNaN(num) ? 0 : num;
}

function buildRoteirosNormalizados_(rotasValues, clientesValues, roteirosValues) {
    if (!rotasValues || rotasValues.length < 2) {
        return {
            clientes: [], roteiros: [], skipped: 0,
            skippedDetalhe: { semCliente: 0, semRoteiro: 0, idUnicoConflitante: 0 }, conflitosIdUnico: []
        };
    }

    function headerMap_(headers) {
        var map = {};
        for (var i = 0; i < headers.length; i++) {
            var col = String(headers[i]).trim();
            if (col) map[col] = i;
        }
        return map;
    }

    var mapRotas = headerMap_(rotasValues[0]);
    var mapClientes = headerMap_(clientesValues[0]);
    var mapRoteiros = headerMap_(roteirosValues[0]);

    var colLogradouro = mapClientes['logradouro'];
    var clientesByIdPJ = {};
    for (var c = 1; c < clientesValues.length; c++) {
        var rowC = clientesValues[c];
        var keyPJ = cleanIntString_(rowC[mapClientes['idPJ']]);
        if (!keyPJ) continue;
        clientesByIdPJ[keyPJ] = {
            idUnico: String(rowC[mapClientes['idUnico2']] || '').trim(),
            uuid: null,
            cliente: String(rowC[mapClientes['Cliente']] || '').trim(),
            logradouro: colLogradouro === undefined ? '' : String(rowC[colLogradouro] || '').trim(),
            numero: cleanIntString_(rowC[mapClientes['N\u00FAmero']]),
            cep: cleanIntString_(rowC[mapClientes['CEP']]),
            complemento: String(rowC[mapClientes['Complemento']] || '').trim(),
            telefone1: formatPhone_(rowC[mapClientes['Telefone1']]),
            telefone2: formatPhone_(rowC[mapClientes['Telefone2']])
        };
    }

    var roteirosById = {};
    for (var t = 1; t < roteirosValues.length; t++) {
        var rowT = roteirosValues[t];
        var keyRoteiro = cleanIntString_(rowT[mapRoteiros['idRoteiro']]);
        if (!keyRoteiro) continue;
        roteirosById[keyRoteiro] = String(rowT[mapRoteiros['Roteiro']] || '').trim();
    }

    // idUnico2 repetido em idPJ diferentes, com dados diferentes, faria pontos
    // de um cliente mostrarem os dados de outro (o último venceria em silêncio).
    // Só conta idPJ realmente usados por algum ponto; cópias idênticas são o
    // mesmo cliente e não conflitam. Pontos de um idUnico em conflito são
    // descartados e o idUnico vai em conflitosIdUnico para correção na origem.
    var assinaturasPorIdUnico = {};
    for (var rr = 1; rr < rotasValues.length; rr++) {
        var usado = clientesByIdPJ[cleanIntString_(rotasValues[rr][mapRotas['idPJ']])];
        if (!usado || !usado.idUnico) continue;
        var assinatura = JSON.stringify([usado.cliente, usado.logradouro, usado.numero, usado.cep,
            usado.complemento, usado.telefone1, usado.telefone2]);
        (assinaturasPorIdUnico[usado.idUnico] = assinaturasPorIdUnico[usado.idUnico] || {})[assinatura] = true;
    }
    var conflitosIdUnico = Object.keys(assinaturasPorIdUnico).filter(function (idUnico) {
        return Object.keys(assinaturasPorIdUnico[idUnico]).length > 1;
    });
    var emConflito = {};
    conflitosIdUnico.forEach(function (idUnico) { emConflito[idUnico] = true; });

    var clientesByIdUnico = {};
    var gruposByRoteiro = {};
    var ordemGrupos = [];
    var skipped = 0;
    var skippedDetalhe = { semCliente: 0, semRoteiro: 0, idUnicoConflitante: 0 };

    for (var r = 1; r < rotasValues.length; r++) {
        var rowR = rotasValues[r];
        var cliente = clientesByIdPJ[cleanIntString_(rowR[mapRotas['idPJ']])];

        // Ponto sem cliente, sem nome, ou sem idUnico (a FK do contrato): descarta.
        if (!cliente || !cliente.cliente || !cliente.idUnico) { skipped++; skippedDetalhe.semCliente++; continue; }
        if (emConflito[cliente.idUnico]) { skipped++; skippedDetalhe.idUnicoConflitante++; continue; }

        // Ponto cujo idRoteiro não existe em tblRoteiros: antes virava um grupo
        // de nome vazio; agora é descartado e contado.
        var nomeRoteiro = roteirosById[cleanIntString_(rowR[mapRotas['idRoteiro']])] || '';
        if (!nomeRoteiro) { skipped++; skippedDetalhe.semRoteiro++; continue; }

        if (!gruposByRoteiro[nomeRoteiro]) {
            gruposByRoteiro[nomeRoteiro] = { roteiro: nomeRoteiro, pontos: [] };
            ordemGrupos.push(nomeRoteiro);
        }

        var ordemVal = rowR[mapRotas['Ordem']];
        var inativoVal = rowR[mapRotas['Inativo']];

        gruposByRoteiro[nomeRoteiro].pontos.push({
            idRota: cleanIntString_(rowR[mapRotas['idRota']]),
            idUnico: cliente.idUnico,
            ordem: parseOrdem_(ordemVal),
            inativo: (inativoVal === true || String(inativoVal).trim() === '1' || String(inativoVal).toLowerCase() === 'true') ? 1 : 0
        });

        clientesByIdUnico[cliente.idUnico] = cliente;
    }

    var clientes = [];
    for (var k in clientesByIdUnico) {
        if (Object.prototype.hasOwnProperty.call(clientesByIdUnico, k)) {
            clientes.push(clientesByIdUnico[k]);
        }
    }

    var roteiros = ordemGrupos.map(function (nome) { return gruposByRoteiro[nome]; });

    return {
        clientes: clientes,
        roteiros: roteiros,
        skipped: skipped,
        skippedDetalhe: skippedDetalhe,
        conflitosIdUnico: conflitosIdUnico
    };
}

// Remove o ".0" artificial que o Sheets pode anexar a inteiros (o app trata
// N\u00FAmero/CEP/idRota como texto). No Apps Script os n\u00FAmeros normalmente j\u00E1
// chegam sem o ".0"; o regex cobre o caso de c\u00E9lula textual.
function cleanIntString_(val) {
    if (val === undefined || val === null || val === '') return '';
    // Remove o sufixo ".0"/",00" que o Sheets/export do Access pode anexar a
    // inteiros. Só casa quando TUDO após o separador é zero — "1,50" fica intacto.
    return String(val).trim().replace(/[.,]0+$/, '');
}

function formatPhone_(val) {
    if (val === undefined || val === null || val === '') return '';
    if (typeof val === 'number') return val.toFixed(0);
    return String(val).trim().replace(/[.,]0+$/, '');
}

function getUltimaColeta_(roteiroNome) {
    var config = getConfig_();
    if (!config.spreadsheetId) {
        return jsonResponse_({ ok: false, error: 'SPREADSHEET_ID não configurado' });
    }
    if (!roteiroNome) {
        return jsonResponse_({ ok: false, error: 'Parâmetro roteiro ausente' });
    }

    try {
        var ss = SpreadsheetApp.openById(config.spreadsheetId);
        var sheet = ss.getSheetByName(COLETAS_SHEET_NAME);
        if (!sheet || sheet.getLastRow() < 2) {
            return jsonResponse_({ ok: true, data: null });
        }

        var roteiroAlvo = roteiroNome.trim();
        var nomesAlvo = nameSet_(getRoteiroNomesEquivalentes_(ss, roteiroAlvo));
        var lastRow = sheet.getLastRow();

        // Cache com chave que inclui lastRow: novas coletas mudam lastRow e
        // invalidam a entrada automaticamente. Evita revarrer a aba Coletas
        // (que pode ter milhares de linhas) a cada geração de checklist.
        var cache = CacheService.getScriptCache();
        var cacheKey = 'uc:' + lastRow + ':' + roteiroAlvo + nameSetCacheSuffix_(nomesAlvo);
        var cached = cache.get(cacheKey);
        if (cached !== null) {
            return jsonResponse_({ ok: true, data: cached === '' ? null : cached });
        }

        var header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
        var colData = header.indexOf('Data');
        var colRoteiro = header.indexOf('Roteiro');
        if (colData === -1 || colRoteiro === -1) {
            return jsonResponse_({ ok: false, error: 'Colunas Data/Roteiro não encontradas na aba ' + COLETAS_SHEET_NAME });
        }

        // Lê apenas o intervalo de colunas necessário (Data..Roteiro) e apenas
        // as linhas mais recentes.
        var minCol = Math.min(colData, colRoteiro);
        var width = Math.max(colData, colRoteiro) - minCol + 1;
        var dOff = colData - minCol;
        var rOff = colRoteiro - minCol;

        function scanLastDate(startRow) {
            var num = lastRow - startRow + 1;
            if (num < 1) return null;
            var values = sheet.getRange(startRow, minCol + 1, num, width).getValues();
            var ld = null;
            for (var i = 0; i < values.length; i++) {
                if (nomesAlvo[String(values[i][rOff]).trim()] !== true) continue;
                var normalized = normalizeDateValue_(values[i][dOff]);
                if (normalized && (!ld || normalized > ld)) {
                    ld = normalized;
                }
            }
            return ld;
        }

        var recentStart = Math.max(2, lastRow - COLETAS_RECENT_ROWS + 1);
        var lastDate = scanLastDate(recentStart);
        // Fallback: roteiro não coletado dentro da janela recente — varre tudo.
        if (!lastDate && recentStart > 2) {
            lastDate = scanLastDate(2);
        }

        try { cache.put(cacheKey, lastDate || '', 21600); } catch (_) { /* cache é opcional */ }
        return jsonResponse_({ ok: true, data: lastDate });
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

function normalizeDateValue_(value) {
    if (!value) return null;
    if (Object.prototype.toString.call(value) === '[object Date]') {
        return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    }
    var match = String(value).trim().match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : null;
}

function getUltimaColetaDetalhada_(roteiroNome) {
    var config = getConfig_();
    if (!config.spreadsheetId) {
        return jsonResponse_({ ok: false, error: 'SPREADSHEET_ID não configurado' });
    }
    if (!roteiroNome) {
        return jsonResponse_({ ok: false, error: 'Parâmetro roteiro ausente' });
    }

    try {
        var ss = SpreadsheetApp.openById(config.spreadsheetId);
        var sheet = ss.getSheetByName(COLETAS_SHEET_NAME);
        if (!sheet || sheet.getLastRow() < 2) {
            return jsonResponse_({ ok: true, data: [] });
        }

        var roteiroAlvo = roteiroNome.trim();
        var nomesAlvo = nameSet_(getRoteiroNomesEquivalentes_(ss, roteiroAlvo));
        var lastRow = sheet.getLastRow();

        var cache = CacheService.getScriptCache();
        var cacheKey = 'ucd:' + lastRow + ':' + roteiroAlvo + nameSetCacheSuffix_(nomesAlvo);
        var cached = cache.get(cacheKey);
        if (cached !== null) {
            return jsonResponse_({ ok: true, data: JSON.parse(cached) });
        }

        var header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
        var colIdRota = header.indexOf('ID Rota');
        var colData = header.indexOf('Data');
        var colRoteiro = header.indexOf('Roteiro');
        var colQuantidade = header.indexOf('Quantidade');
        if (colIdRota === -1 || colData === -1 || colRoteiro === -1 || colQuantidade === -1) {
            return jsonResponse_({ ok: false, error: 'Colunas ID Rota/Data/Roteiro/Quantidade não encontradas na aba ' + COLETAS_SHEET_NAME });
        }

        var wanted = [colIdRota, colData, colRoteiro, colQuantidade];
        var minCol = Math.min.apply(null, wanted);
        var width = Math.max.apply(null, wanted) - minCol + 1;
        var iOff = colIdRota - minCol;
        var dOff = colData - minCol;
        var rOff = colRoteiro - minCol;
        var qOff = colQuantidade - minCol;

        // Varre apenas as linhas recentes (ver getUltimaColeta_). Retorna os
        // recipientes coletados na data mais recente do roteiro, ou null se o
        // roteiro não aparecer no intervalo (dispara o fallback completo).
        function computeFromRange(startRow) {
            var num = lastRow - startRow + 1;
            if (num < 1) return null;
            var values = sheet.getRange(startRow, minCol + 1, num, width).getValues();
            var ld = null;
            for (var i = 0; i < values.length; i++) {
                if (nomesAlvo[String(values[i][rOff]).trim()] !== true) continue;
                var normalized = normalizeDateValue_(values[i][dOff]);
                if (normalized && (!ld || normalized > ld)) {
                    ld = normalized;
                }
            }
            if (!ld) return null;
            var pontos = {};
            for (var j = 0; j < values.length; j++) {
                if (nomesAlvo[String(values[j][rOff]).trim()] !== true) continue;
                if (normalizeDateValue_(values[j][dOff]) !== ld) continue;
                var idRota = String(values[j][iOff]).trim();
                if (!idRota) continue;
                var quantidade = Number(values[j][qOff]) || 0;
                if (quantidade > 0) {
                    pontos[idRota] = quantidade;
                }
            }
            return Object.keys(pontos).map(function (idRota) {
                return { id_rota: idRota, quantidade: pontos[idRota] };
            });
        }

        var recentStart = Math.max(2, lastRow - COLETAS_RECENT_ROWS + 1);
        var data = computeFromRange(recentStart);
        // Fallback: roteiro não coletado dentro da janela recente — varre tudo.
        if (data === null && recentStart > 2) {
            data = computeFromRange(2);
        }
        if (data === null) data = [];

        // put pode lançar se o payload passar de ~100KB por entrada; nesse caso
        // não cachear equivale a um miss e a resposta consultada segue válida.
        try { cache.put(cacheKey, JSON.stringify(data), 21600); } catch (_) { /* cache é opcional */ }
        return jsonResponse_({ ok: true, data: data });
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

// Le a aba Coletas e devolve, por cliente do roteiro pedido, a intercorrencia
// da coleta MAIS RECENTE desse cliente (nao a data mais recente do roteiro
// inteiro, como em getUltimaColetaDetalhada_ — um cliente pode ter sido
// coletado num dia diferente do resto do roteiro). Nao filtra por
// quantidade: uma intercorrencia tipica ("recusou coleta", "sem bombona") e
// registrada com quantidade 0, e getUltimaColetaDetalhada_ descartaria
// exatamente esses registros.
function getIntercorrenciasRoteiro_(roteiroNome) {
    var config = getConfig_();
    if (!config.spreadsheetId) {
        return jsonResponse_({ ok: false, error: 'SPREADSHEET_ID não configurado' });
    }
    if (!roteiroNome) {
        return jsonResponse_({ ok: false, error: 'Parâmetro roteiro ausente' });
    }

    try {
        var ss = SpreadsheetApp.openById(config.spreadsheetId);
        var sheet = ss.getSheetByName(COLETAS_SHEET_NAME);
        if (!sheet || sheet.getLastRow() < 2) {
            return jsonResponse_({ ok: true, data: [] });
        }

        var roteiroAlvo = roteiroNome.trim();
        var nomesAlvo = nameSet_(getRoteiroNomesEquivalentes_(ss, roteiroAlvo));
        var lastRow = sheet.getLastRow();

        var cache = CacheService.getScriptCache();
        var cacheKey = 'ic:' + lastRow + ':' + roteiroAlvo + nameSetCacheSuffix_(nomesAlvo);
        var cached = cache.get(cacheKey);
        if (cached !== null) {
            return jsonResponse_({ ok: true, data: JSON.parse(cached) });
        }

        var header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
        var colIdRota = header.indexOf('ID Rota');
        var colData = header.indexOf('Data');
        var colRoteiro = header.indexOf('Roteiro');
        var colIntercorrencia = header.indexOf('Intercorrência');
        if (colIdRota === -1 || colData === -1 || colRoteiro === -1 || colIntercorrencia === -1) {
            return jsonResponse_({ ok: false, error: 'Colunas ID Rota/Data/Roteiro/Intercorrência não encontradas na aba ' + COLETAS_SHEET_NAME });
        }

        var wanted = [colIdRota, colData, colRoteiro, colIntercorrencia];
        var minCol = Math.min.apply(null, wanted);
        var width = Math.max.apply(null, wanted) - minCol + 1;
        var iOff = colIdRota - minCol;
        var dOff = colData - minCol;
        var rOff = colRoteiro - minCol;
        var xOff = colIntercorrencia - minCol;

        function computeFromRange(startRow) {
            var num = lastRow - startRow + 1;
            if (num < 1) return null;
            var values = sheet.getRange(startRow, minCol + 1, num, width).getValues();
            var ultimaPorPonto = {};
            var achouRoteiro = false;
            for (var i = 0; i < values.length; i++) {
                if (nomesAlvo[String(values[i][rOff]).trim()] !== true) continue;
                achouRoteiro = true;
                var idRota = String(values[i][iOff]).trim();
                if (!idRota) continue;
                var normalized = normalizeDateValue_(values[i][dOff]);
                if (!normalized) continue;
                var atual = ultimaPorPonto[idRota];
                if (!atual || normalized > atual.data) {
                    ultimaPorPonto[idRota] = {
                        data: normalized,
                        intercorrencia: String(values[i][xOff] || '').trim()
                    };
                }
            }
            // achouRoteiro=false sinaliza "roteiro nao aparece nesta janela",
            // dispara o fallback de varredura completa. achouRoteiro=true com
            // ultimaPorPonto vazio (ou so intercorrencias vazias) e um
            // resultado valido: retorna [] em vez de forcar a varredura toda.
            if (!achouRoteiro) return null;
            return Object.keys(ultimaPorPonto)
                .map(function (idRota) {
                    return {
                        id_rota: idRota,
                        data: ultimaPorPonto[idRota].data,
                        intercorrencia: ultimaPorPonto[idRota].intercorrencia
                    };
                })
                .filter(function (ponto) { return ponto.intercorrencia !== ''; });
        }

        var recentStart = Math.max(2, lastRow - COLETAS_RECENT_ROWS + 1);
        var data = computeFromRange(recentStart);
        if (data === null && recentStart > 2) {
            data = computeFromRange(2);
        }
        if (data === null) data = [];

        // put pode lançar se o payload passar de ~100KB por entrada; nesse caso
        // não cachear equivale a um miss e a resposta consultada segue válida.
        try { cache.put(cacheKey, JSON.stringify(data), 21600); } catch (_) { /* cache é opcional */ }
        return jsonResponse_({ ok: true, data: data });
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

// Última coleta de cada parada pedida (idRotas separados por vírgula), em
// qualquer roteiro: data, quantidade de contentores, intercorrência e o
// roteiro registrado na planilha. Diferente de getUltimaColetaDetalhada_, não
// descarta quantidade 0 (é onde costumam estar as intercorrências) e não
// depende da data mais recente do roteiro inteiro. Paradas sem coleta na aba
// ficam de fora da resposta.
function getUltimaColetaPontos_(idRotasParam) {
    var config = getConfig_();
    if (!config.spreadsheetId) {
        return jsonResponse_({ ok: false, error: 'SPREADSHEET_ID não configurado' });
    }
    var ids = {};
    var lista = String(idRotasParam || '').split(',');
    for (var k = 0; k < lista.length; k++) {
        var id = lista[k].trim();
        if (!id) continue;
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
            return jsonResponse_({ ok: false, error: 'ID Rota inválido: ' + id.slice(0, 40) });
        }
        ids[id] = true;
    }
    var pedidos = Object.keys(ids).sort();
    if (!pedidos.length) {
        return jsonResponse_({ ok: false, error: 'Parâmetro idRotas ausente' });
    }
    if (pedidos.length > ULTIMA_COLETA_PONTOS_MAX) {
        return jsonResponse_({ ok: false, error: 'Peça no máximo ' + ULTIMA_COLETA_PONTOS_MAX + ' paradas por consulta' });
    }

    try {
        var ss = SpreadsheetApp.openById(config.spreadsheetId);
        var sheet = ss.getSheetByName(COLETAS_SHEET_NAME);
        var resposta = { ok: true, apiVersion: GAS_API_VERSION, source: 'ultimaColetaPontos', data: [] };
        if (!sheet || sheet.getLastRow() < 2) {
            return jsonResponse_(resposta);
        }
        var lastRow = sheet.getLastRow();

        var cache = CacheService.getScriptCache();
        var cacheKey = 'ucp:' + lastRow + ':' + pedidos.join(',');
        // Chaves do CacheService têm limite de 250 caracteres: pedidos longos
        // simplesmente não usam cache.
        var usarCache = cacheKey.length <= 240;
        var cached = usarCache ? cache.get(cacheKey) : null;
        if (cached !== null) {
            resposta.data = JSON.parse(cached);
            return jsonResponse_(resposta);
        }

        var header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
        var colIdRota = header.indexOf('ID Rota');
        var colData = header.indexOf('Data');
        var colRoteiro = header.indexOf('Roteiro');
        var colQuantidade = header.indexOf('Quantidade');
        var colIntercorrencia = header.indexOf('Intercorrência');
        if (colIdRota === -1 || colData === -1 || colRoteiro === -1 || colQuantidade === -1 || colIntercorrencia === -1) {
            return jsonResponse_({ ok: false, error: 'Colunas ID Rota/Data/Roteiro/Quantidade/Intercorrência não encontradas na aba ' + COLETAS_SHEET_NAME });
        }

        var wanted = [colIdRota, colData, colRoteiro, colQuantidade, colIntercorrencia];
        var minCol = Math.min.apply(null, wanted);
        var width = Math.max.apply(null, wanted) - minCol + 1;
        var ultimas = {};

        // Em empate de data vale a linha mais abaixo (registrada depois). As
        // linhas antigas (fallback) são lidas depois das recentes, então nelas
        // só uma data estritamente maior substitui o que já foi achado.
        function varrer(startRow, endRow, antigas) {
            var num = endRow - startRow + 1;
            if (num < 1) return;
            var values = sheet.getRange(startRow, minCol + 1, num, width).getValues();
            for (var i = 0; i < values.length; i++) {
                var idRota = String(values[i][colIdRota - minCol]).trim();
                if (ids[idRota] !== true) continue;
                var data = normalizeDateValue_(values[i][colData - minCol]);
                if (!data) continue;
                var atual = ultimas[idRota];
                if (atual && (data < atual.data || (antigas && data === atual.data))) continue;
                ultimas[idRota] = {
                    id_rota: idRota,
                    data: data,
                    quantidade: Number(values[i][colQuantidade - minCol]) || 0,
                    intercorrencia: String(values[i][colIntercorrencia - minCol] || '').trim(),
                    roteiro: String(values[i][colRoteiro - minCol] || '').trim()
                };
            }
        }

        var recentStart = Math.max(2, lastRow - COLETAS_RECENT_ROWS + 1);
        varrer(recentStart, lastRow, false);
        // Fallback só se faltar alguma parada: linhas antigas nunca têm data
        // posterior às recentes em uma aba cronológica, mas a comparação de
        // data em varrer() mantém o resultado correto mesmo fora de ordem.
        var faltando = pedidos.some(function (id) { return !ultimas[id]; });
        if (faltando && recentStart > 2) {
            varrer(2, recentStart - 1, true);
        }

        resposta.data = pedidos.filter(function (id) { return ultimas[id]; })
            .map(function (id) { return ultimas[id]; });
        if (usarCache) {
            try { cache.put(cacheKey, JSON.stringify(resposta.data), 21600); } catch (_) { /* cache é opcional */ }
        }
        return jsonResponse_(resposta);
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

function normalizeOccurrenceInstant_(value) {
    return Object.prototype.toString.call(value) === '[object Date]'
        ? value.toISOString()
        : String(value == null ? '' : value).trim();
}

function legacyOccurrenceId_(item) {
    var canonical = JSON.stringify([
        item.idRota, item.data, item.cliente, item.roteiro,
        String(item.quantidade), item.intercorrencia, item.sincronizadoEm
    ]);
    var digest = Utilities.computeDigest(
        Utilities.DigestAlgorithm.SHA_256,
        canonical,
        Utilities.Charset.UTF_8
    );
    return 'legacy:' + digest.map(function (byte) {
        return ('0' + ((byte + 256) % 256).toString(16)).slice(-2);
    }).join('');
}

// Estado acumulável para agregar a última coleta por ponto sem carregar a aba
// Coletas inteira na memória: getIntercorrenciasAtuais_ lê em blocos e dobra
// cada bloco aqui. buildIntercorrenciasAtuais_ (abaixo) mantém a assinatura
// antiga (array completo com cabeçalho na linha 0) delegando aos mesmos passos.
function newIntercorrenciasState_() {
    return {
        columns: null,
        latestByRoute: Object.create(null),
        quality: { invalidDates: 0, missingRouteIds: 0, legacyIds: 0, excludedRecords: 0 },
        nextIndex: 1
    };
}

function setIntercorrenciasHeader_(state, header) {
    var columns = Object.create(null);
    (header || []).forEach(function (name, index) {
        columns[String(name == null ? '' : name).trim()] = index;
    });
    var required = ['ID Rota', 'Data', 'Cliente', 'Roteiro', 'Quantidade', 'Intercorrência', 'Sincronizado Em', 'Sync ID'];
    for (var r = 0; r < required.length; r++) {
        if (columns[required[r]] === undefined) {
            throw new Error('Coluna ' + required[r] + ' não encontrada na aba ' + COLETAS_SHEET_NAME);
        }
    }
    state.columns = columns;
}

// Dobra um bloco de linhas de dados (sem cabeçalho) no estado. O índice
// monotônico (nextIndex) reproduz o desempate por posição do laço original:
// em datas iguais, a linha mais abaixo na aba vence. Como os blocos chegam na
// ordem da aba, o resultado é idêntico ao da varredura de uma vez só.
function foldIntercorrenciasRows_(state, rows) {
    var columns = state.columns;
    var colIdRota = columns['ID Rota'];
    var colData = columns['Data'];
    var colSyncId = columns['Sync ID'];
    var quality = state.quality;
    var latestByRoute = state.latestByRoute;

    for (var k = 0; k < rows.length; k++) {
        var row = rows[k];
        var index = state.nextIndex++;
        if (row.every(function (value) { return value === '' || value === null; })) continue;

        var idRota = String(row[colIdRota] == null ? '' : row[colIdRota]).trim();
        var data = normalizeHistoryDate_(row[colData]);
        if (!data) quality.invalidDates++;
        if (!idRota) quality.missingRouteIds++;
        if (!data || !idRota) {
            quality.excludedRecords++;
            continue;
        }

        if (!String(row[colSyncId] == null ? '' : row[colSyncId]).trim()) {
            quality.legacyIds++;
        }
        var current = latestByRoute[idRota];
        if (!current || data > current.data || (data === current.data && index > current.index)) {
            latestByRoute[idRota] = { row: row, idRota: idRota, data: data, index: index };
        }
    }
}

function finalizeIntercorrenciasAtuais_(state) {
    if (!state.columns) return { data: [], quality: state.quality };

    var columns = state.columns;
    var colCliente = columns['Cliente'];
    var colRoteiro = columns['Roteiro'];
    var colQuantidade = columns['Quantidade'];
    var colIntercorrencia = columns['Intercorrência'];
    var colSincronizadoEm = columns['Sincronizado Em'];
    var colSyncId = columns['Sync ID'];
    var latestByRoute = state.latestByRoute;

    var data = Object.keys(latestByRoute).map(function (idRota) {
        var current = latestByRoute[idRota];
        var row = current.row;
        var syncId = String(row[colSyncId] == null ? '' : row[colSyncId]).trim();
        var item = {
            idRota: current.idRota,
            data: current.data,
            cliente: String(row[colCliente] || '').trim(),
            roteiro: String(row[colRoteiro] || '').trim(),
            quantidade: Number(row[colQuantidade]),
            intercorrencia: String(row[colIntercorrencia] || '').trim(),
            sincronizadoEm: normalizeOccurrenceInstant_(row[colSincronizadoEm])
        };
        return {
            occurrenceId: syncId || legacyOccurrenceId_(item),
            idRota: item.idRota,
            data: item.data,
            cliente: item.cliente,
            roteiro: item.roteiro,
            intercorrencia: item.intercorrencia
        };
    }).filter(function (item) { return item.intercorrencia !== ''; });

    return { data: data, quality: state.quality };
}

// Assinatura antiga preservada (array completo com cabeçalho na linha 0):
// dobra tudo de uma vez. Mantida para os testes e chamadas diretas.
function buildIntercorrenciasAtuais_(values) {
    var state = newIntercorrenciasState_();
    if (!Array.isArray(values) || values.length < 2) {
        return { data: [], quality: state.quality };
    }
    setIntercorrenciasHeader_(state, values[0]);
    foldIntercorrenciasRows_(state, values.slice(1));
    return finalizeIntercorrenciasAtuais_(state);
}

function normalizeRecencyDays_(value) {
    var n = parseInt(value, 10);
    return INTERCORRENCIAS_RECENCIA_DIAS.indexOf(n) >= 0 ? n : INTERCORRENCIAS_RECENCIA_PADRAO;
}

function intercorrenciasCacheKey_(dias) {
    return 'intercorrenciasAtuais:v2:dias=' + dias;
}

// Indireção testável do relógio; testes substituem para resultados determinísticos.
function intercorrenciasHoje_() {
    return new Date();
}

function recencyCutoffCivil_(dias, today, tz) {
    var base = Object.prototype.toString.call(today) === '[object Date]' ? today : intercorrenciasHoje_();
    var cutoff = new Date(base.getTime());
    cutoff.setDate(cutoff.getDate() - dias);
    return Utilities.formatDate(cutoff, tz || 'GMT', 'yyyy-MM-dd');
}

function filterByRecencyWindow_(data, cutoffCivil) {
    if (!cutoffCivil) return data;
    return data.filter(function (item) {
        return String(item.data || '') >= cutoffCivil;
    });
}

function getIntercorrenciasAtuais_(dias) {
    var config = getConfig_();
    if (!config.spreadsheetId) {
        return jsonResponse_({ ok: false, error: 'SPREADSHEET_ID não configurado' });
    }
    var janela = normalizeRecencyDays_(dias);
    var cacheKey = intercorrenciasCacheKey_(janela);

    try {
        var cache = null;
        try { cache = CacheService.getScriptCache(); } catch (_) { /* cache é opcional */ }
        var cached = null;
        if (cache) {
            try { cached = cache.get(cacheKey); } catch (_) { /* cache é opcional */ }
        }
        if (cached !== null) {
            try { return jsonResponse_(JSON.parse(cached)); } catch (_) { /* cache inválido equivale a miss */ }
        }

        var ss = SpreadsheetApp.openById(config.spreadsheetId);
        var planilhaTz = (ss.getSpreadsheetTimeZone && ss.getSpreadsheetTimeZone()) || 'GMT';
        var sheet = ss.getSheetByName(COLETAS_SHEET_NAME);
        if (!sheet) {
            return jsonResponse_({ ok: false, error: 'Aba ' + COLETAS_SHEET_NAME + ' não encontrada' });
        }
        var result = {
            ok: true,
            apiVersion: GAS_API_VERSION,
            source: 'intercorrenciasAtuais',
            generatedAt: new Date().toISOString(),
            data: [],
            quality: { invalidDates: 0, missingRouteIds: 0, legacyIds: 0, excludedRecords: 0 }
        };
        var lastRow = sheet.getLastRow();
        if (lastRow >= 2) {
            var lastCol = sheet.getLastColumn();
            var state = newIntercorrenciasState_();
            setIntercorrenciasHeader_(state, sheet.getRange(1, 1, 1, lastCol).getValues()[0]);
            // Lê a aba em blocos e dobra cada um no estado, descartando-o em
            // seguida: o pico de memória fica em um bloco, não na aba inteira.
            for (var start = 2; start <= lastRow; start += INTERCORRENCIAS_CHUNK_ROWS) {
                var num = Math.min(INTERCORRENCIAS_CHUNK_ROWS, lastRow - start + 1);
                foldIntercorrenciasRows_(state, sheet.getRange(start, 1, num, lastCol).getValues());
            }
            var built = finalizeIntercorrenciasAtuais_(state);
            var cutoff = recencyCutoffCivil_(janela, intercorrenciasHoje_(), planilhaTz);
            result.data = filterByRecencyWindow_(built.data, cutoff);
            result.quality = built.quality;
        }
        if (cache) {
            try { cache.put(cacheKey, JSON.stringify(result), 300); } catch (_) { /* cache é opcional */ }
        }
        return jsonResponse_(result);
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

function doPost(e) {
    try {
        var body = JSON.parse(e.postData.contents);

        recordHeartbeat_(body.action || 'post', body.inst || {});

        if (body.action === 'routeChanges') {
            return saveRouteChanges_(body.changes || [], body.token || '');
        }

        if (body.action === 'clientChanges') {
            return saveClientChanges_(body.changes || [], body.token || '');
        }

        if (body.action === 'clientesSync') return clientesSync_(body);
        if (body.action === 'cadastroSync') {
            return cadastroSync_(body);
        }
        if (body.action === 'novidadesRoteiro') return novidadesRoteiro_(body);

        if (body.action === 'getRouteChanges') {
            return getPendingRouteChanges_(body.token || '');
        }

        if (body.action === 'confirmRouteChanges') {
            return confirmRouteChanges_(
                body.changeIds || [],
                body.token || '',
                body.message || ''
            );
        }

        if (body.action === 'syncAgendamentos') {
            return syncAgendamentos_(body.ops || []);
        }

        if (body.action === 'uploadAgendamentoFotos') {
            return uploadAgendamentoFotos_(body.id || '', body.fotos || [], body.remover || []);
        }

        if (body.checklist) {
            return saveChecklist_(body.checklist);
        }

        return saveColetas_(body.coletas || []);
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

function textResponse_(text) {
    return ContentService.createTextOutput(text)
        .setMimeType(ContentService.MimeType.TEXT);
}

function routeChangesAuthError_(providedToken) {
    var expectedToken = getConfig_().routeChangesToken;
    if (!expectedToken) return 'ROUTE_CHANGES_TOKEN não configurado no GAS';
    if (!safeEqual_(String(providedToken || ''), String(expectedToken))) {
        return 'Token de alterações de roteiros inválido';
    }
    return '';
}

function safeEqual_(left, right) {
    if (left.length !== right.length) return false;
    var difference = 0;
    for (var i = 0; i < left.length; i++) {
        difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
    }
    return difference === 0;
}

function getRouteChangesSheet_() {
    var config = getConfig_();
    if (!config.spreadsheetId) {
        throw new Error('SPREADSHEET_ID não configurado');
    }

    var spreadsheet = SpreadsheetApp.openById(config.spreadsheetId);
    var sheet = spreadsheet.getSheetByName(ROUTE_CHANGES_SHEET_NAME);
    if (!sheet) {
        sheet = spreadsheet.insertSheet(ROUTE_CHANGES_SHEET_NAME);
        sheet.getRange(1, 1, 1, ROUTE_CHANGES_HEADERS.length)
            .setValues([ROUTE_CHANGES_HEADERS]);
        sheet.setFrozenRows(1);
        return sheet;
    }

    if (sheet.getLastRow() === 0) {
        sheet.getRange(1, 1, 1, ROUTE_CHANGES_HEADERS.length)
            .setValues([ROUTE_CHANGES_HEADERS]);
        sheet.setFrozenRows(1);
        return sheet;
    }

    var header = sheet.getRange(1, 1, 1, ROUTE_CHANGES_HEADERS.length)
        .getValues()[0];
    for (var i = 0; i < ROUTE_CHANGES_HEADERS.length; i++) {
        if (String(header[i]) !== ROUTE_CHANGES_HEADERS[i]) {
            throw new Error('Cabeçalho inválido na aba ' + ROUTE_CHANGES_SHEET_NAME);
        }
    }
    return sheet;
}

function normalizeRouteChange_(change) {
    var changeId = String(change.change_id || change.changeId || '').trim();
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(changeId)) {
        throw new Error('Change ID inválido');
    }

    var idRota = String(change.id_rota || change.idRota || '').trim();
    if (!/^\d+$/.test(idRota) || Number(idRota) <= 0) {
        throw new Error('ID Rota inválido para ' + changeId);
    }

    var rawInativo = change.inativo;
    if (![true, false, 0, 1, '0', '1'].some(function (value) {
        return value === rawInativo;
    })) {
        throw new Error('Inativo inválido para ' + changeId);
    }
    var inativo = rawInativo === true || rawInativo === 1 || rawInativo === '1';

    var ordem = Number(change.ordem);
    if (!Number.isFinite(ordem) || ordem < 0) {
        throw new Error('Ordem inválida para ' + changeId);
    }

    var roteiro = String(change.roteiro || '').trim();
    if (!roteiro || roteiro.length > 255 || /[\t\r\n]/.test(roteiro)) {
        throw new Error('Roteiro inválido para ' + changeId);
    }

    var alteredAt = new Date(change.alterado_em || change.alteradoEm || '');
    if (isNaN(alteredAt.getTime())) {
        throw new Error('Data da alteração inválida para ' + changeId);
    }

    var origem = String(change.origem || '').trim();
    if (!origem || origem.length > 100 || /[\t\r\n]/.test(origem)) {
        throw new Error('Origem inválida para ' + changeId);
    }

    return {
        changeId: changeId,
        idRota: Number(idRota),
        inativo: inativo ? 1 : 0,
        ordem: ordem,
        roteiro: roteiro,
        alteredAt: alteredAt.toISOString(),
        origem: origem
    };
}

function saveRouteChanges_(changes, token) {
    var authError = routeChangesAuthError_(token);
    if (authError) return jsonResponse_({ ok: false, error: authError });
    if (!Array.isArray(changes) || changes.length > 100) {
        return jsonResponse_({ ok: false, error: 'O lote deve conter no máximo 100 alterações' });
    }

    try {
        var normalized = changes.map(normalizeRouteChange_);
        var lock = LockService.getScriptLock();
        lock.waitLock(30000);
        try {
            var sheet = getRouteChangesSheet_();
            var lastRow = sheet.getLastRow();
            var existingValues = lastRow > 1
                ? sheet.getRange(2, 1, lastRow - 1, 1).getValues()
                : [];
            var existingIds = {};
            existingValues.forEach(function (row) {
                existingIds[String(row[0])] = true;
            });

            var now = new Date().toISOString();
            var rows = [];
            var acceptedIds = [];
            var duplicateIds = [];
            var accepted = [];
            normalized.forEach(function (change) {
                if (existingIds[change.changeId]) {
                    duplicateIds.push(change.changeId);
                    return;
                }
                existingIds[change.changeId] = true;
                acceptedIds.push(change.changeId);
                accepted.push(change);
                rows.push([
                    change.changeId,
                    change.idRota,
                    change.inativo,
                    change.ordem,
                    change.roteiro,
                    change.alteredAt,
                    change.origem,
                    'PENDENTE',
                    now,
                    '',
                    ''
                ]);
            });

            // Aplica em tblRotas ANTES de gravar o log de auditoria: se a
            // aplicacao falhar, o log nao e escrito e o reenvio reprocessa como
            // aceito (aplicar Ordem/Inativo e idempotente, repetir e seguro).
            var applyResult = applyRouteChangesToRotas_(accepted);

            if (rows.length) {
                sheet.getRange(
                    sheet.getLastRow() + 1,
                    1,
                    rows.length,
                    ROUTE_CHANGES_HEADERS.length
                ).setValues(rows);
            }

            return jsonResponse_({
                ok: true,
                count: acceptedIds.length,
                acceptedIds: acceptedIds,
                duplicateIds: duplicateIds,
                skippedApply: applyResult.skipped.length
            });
        } finally {
            lock.releaseLock();
        }
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

// Aplica as alteracoes aceitas na aba tblRotas (Ordem/Inativo), por idRota.
// Escrita direcionada apenas nas celulas alteradas, para nao sobrescrever
// edicoes manuais concorrentes. Lanca em erro de configuracao/coluna ausente.
function applyRouteChangesToRotas_(changes) {
    if (!changes || !changes.length) return { applied: 0, skipped: [] };

    var config = getConfig_();
    if (!config.spreadsheetId) throw new Error('SPREADSHEET_ID nao configurado');
    var sheet = SpreadsheetApp.openById(config.spreadsheetId).getSheetByName(TBL_ROTAS);
    if (!sheet) throw new Error('Aba nao encontrada: ' + TBL_ROTAS);

    var header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    var colIdRota = header.indexOf('idRota');
    var colInativo = header.indexOf('Inativo');
    var colOrdem = header.indexOf('Ordem');
    if (colIdRota === -1) throw new Error('Coluna idRota nao encontrada em ' + TBL_ROTAS);
    if (colInativo === -1) throw new Error('Coluna Inativo nao encontrada em ' + TBL_ROTAS);
    if (colOrdem === -1) throw new Error('Coluna Ordem nao encontrada em ' + TBL_ROTAS);

    var lastRow = sheet.getLastRow();
    var idRowMap = {};
    if (lastRow > 1) {
        var idValues = sheet.getRange(2, colIdRota + 1, lastRow - 1, 1).getValues();
        for (var i = 0; i < idValues.length; i++) {
            var key = cleanIntString_(idValues[i][0]);
            if (key) idRowMap[key] = i + 2; // numero real da linha na planilha
        }
    }

    var plan = planRotaWrites_(idRowMap, changes);

    // Inativo e Ordem sao colunas adjacentes em tblRotas: grava as duas de uma
    // vez quando possivel. Inativo como booleano (respeita o checkbox).
    var adjacent = (colOrdem === colInativo + 1);
    plan.writes.forEach(function (w) {
        if (adjacent) {
            sheet.getRange(w.row, colInativo + 1, 1, 2).setValues([[w.inativo, w.ordem]]);
        } else {
            sheet.getRange(w.row, colInativo + 1).setValue(w.inativo);
            sheet.getRange(w.row, colOrdem + 1).setValue(w.ordem);
        }
    });

    return { applied: plan.writes.length, skipped: plan.skipped };
}

// Funcao pura (sem chamadas ao Sheets), testavel: dado idRota->linha e as
// alteracoes aceitas, devolve as escritas {row, ordem, inativo} e os idRota sem
// linha correspondente (skipped).
function planRotaWrites_(idRowMap, changes) {
    var writes = [];
    var skipped = [];
    for (var i = 0; i < changes.length; i++) {
        var ch = changes[i];
        var key = cleanIntString_(ch.idRota);
        var row = idRowMap[key];
        if (!row) { skipped.push(key); continue; }
        writes.push({ row: row, ordem: Number(ch.ordem), inativo: ch.inativo === 1 });
    }
    return { writes: writes, skipped: skipped };
}

// ===== Alteracoes de cliente (subprojeto B): grava campos em shtClientes =====

function saveClientChanges_(changes, token) {
    var authError = routeChangesAuthError_(token);
    if (authError) return jsonResponse_({ ok: false, error: authError });
    if (!Array.isArray(changes) || changes.length > 100) {
        return jsonResponse_({ ok: false, error: 'O lote deve conter no maximo 100 alteracoes' });
    }

    try {
        // Cada alteracao e validada individualmente: uma alteracao invalida
        // (ex: texto longo demais, com quebra de linha) e descartada sozinha
        // em vez de travar o lote inteiro - antes, um unico item invalido
        // fazia o .map() lancar e nenhuma alteracao do lote era aplicada,
        // inclusive as validas, travando a fila do cliente para sempre.
        var normalized = [];
        var invalidIds = [];
        changes.forEach(function (change) {
            try {
                normalized.push(normalizeClientChange_(change));
            } catch (err) {
                var fallbackId = String((change && (change.change_id || change.changeId)) || '').trim();
                if (fallbackId) invalidIds.push(fallbackId);
            }
        });
        var lock = LockService.getScriptLock();
        lock.waitLock(30000);
        try {
            var sheet = getClientChangesSheet_();
            var lastRow = sheet.getLastRow();
            var existingValues = lastRow > 1
                ? sheet.getRange(2, 1, lastRow - 1, 1).getValues()
                : [];
            var existingIds = {};
            existingValues.forEach(function (row) { existingIds[String(row[0])] = true; });

            var now = new Date().toISOString();
            var rows = [];
            var acceptedIds = [];
            var duplicateIds = [];
            var accepted = [];
            normalized.forEach(function (change) {
                if (existingIds[change.changeId]) {
                    duplicateIds.push(change.changeId);
                    return;
                }
                existingIds[change.changeId] = true;
                acceptedIds.push(change.changeId);
                accepted.push(change);
                rows.push([
                    change.changeId,
                    change.idCliente,
                    JSON.stringify(change.campos),
                    change.alteredAt,
                    change.origem,
                    'PENDENTE',
                    now,
                    '',
                    ''
                ]);
            });

            // Aplica em shtClientes ANTES de gravar o log (mesma logica do A):
            // se a aplicacao falhar, o log nao e escrito e o reenvio reprocessa
            // (gravar os mesmos campos e idempotente).
            var applyResult = applyClientChangesToClientes_(accepted);

            if (rows.length) {
                sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, CLIENT_CHANGES_HEADERS.length)
                    .setValues(rows);
            }

            return jsonResponse_({
                ok: true,
                count: acceptedIds.length,
                acceptedIds: acceptedIds,
                duplicateIds: duplicateIds,
                invalidIds: invalidIds,
                skippedApply: applyResult.skipped.length
            });
        } finally {
            lock.releaseLock();
        }
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

function normalizeClientChange_(change) {
    var changeId = String(change.change_id || change.changeId || '').trim();
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(changeId)) {
        throw new Error('Change ID invalido');
    }

    var idCliente = String(change.id_cliente || change.idCliente || '').trim();
    if (!idCliente || idCliente.length > 100 || /[\t\r\n]/.test(idCliente)) {
        throw new Error('ID Cliente invalido para ' + changeId);
    }

    var rawCampos = change.campos;
    if (!rawCampos || typeof rawCampos !== 'object') {
        throw new Error('Campos invalidos para ' + changeId);
    }
    var campos = {};
    var count = 0;
    for (var i = 0; i < CLIENT_EDITABLE_FIELDS.length; i++) {
        var field = CLIENT_EDITABLE_FIELDS[i];
        if (Object.prototype.hasOwnProperty.call(rawCampos, field)) {
            var value = rawCampos[field];
            if (value === null || value === undefined) value = '';
            value = String(value);
            if (value.length > 255 || /[\t\r\n]/.test(value)) {
                throw new Error('Valor invalido no campo ' + field + ' para ' + changeId);
            }
            campos[field] = value;
            count++;
        }
    }
    if (!count) throw new Error('Nenhum campo editavel para ' + changeId);

    var alteredAt = new Date(change.alterado_em || change.alteradoEm || '');
    if (isNaN(alteredAt.getTime())) {
        throw new Error('Data da alteracao invalida para ' + changeId);
    }

    var origem = String(change.origem || '').trim();
    if (!origem || origem.length > 100 || /[\t\r\n]/.test(origem)) {
        throw new Error('Origem invalida para ' + changeId);
    }

    return {
        changeId: changeId,
        idCliente: idCliente,
        campos: campos,
        alteredAt: alteredAt.toISOString(),
        origem: origem
    };
}

function getClientChangesSheet_() {
    var config = getConfig_();
    if (!config.spreadsheetId) throw new Error('SPREADSHEET_ID nao configurado');
    var spreadsheet = SpreadsheetApp.openById(config.spreadsheetId);
    var sheet = spreadsheet.getSheetByName(CLIENT_CHANGES_SHEET_NAME);
    if (!sheet) {
        sheet = spreadsheet.insertSheet(CLIENT_CHANGES_SHEET_NAME);
        sheet.getRange(1, 1, 1, CLIENT_CHANGES_HEADERS.length).setValues([CLIENT_CHANGES_HEADERS]);
        sheet.setFrozenRows(1);
        return sheet;
    }
    if (sheet.getLastRow() === 0) {
        sheet.getRange(1, 1, 1, CLIENT_CHANGES_HEADERS.length).setValues([CLIENT_CHANGES_HEADERS]);
        sheet.setFrozenRows(1);
        return sheet;
    }
    var header = sheet.getRange(1, 1, 1, CLIENT_CHANGES_HEADERS.length).getValues()[0];
    for (var i = 0; i < CLIENT_CHANGES_HEADERS.length; i++) {
        if (String(header[i]) !== CLIENT_CHANGES_HEADERS[i]) {
            throw new Error('Cabecalho invalido na aba ' + CLIENT_CHANGES_SHEET_NAME);
        }
    }
    return sheet;
}

var FORMULA_TRIGGER_CHARS_ = ['=', '+', '-', '@'];

// Previne injecao de formula no Sheets: um valor que comeca com =, +, - ou @
// seria interpretado como formula se gravado cru. Prefixar com aspa simples
// forca o Sheets a tratar como texto literal (mesmo efeito de digitar ='foo'
// na UI) - a aspa nao aparece no valor salvo/exibido.
function escapeSheetTextValue_(value) {
    var str = String(value);
    if (str && FORMULA_TRIGGER_CHARS_.indexOf(str.charAt(0)) !== -1) {
        return "'" + str;
    }
    return str;
}

// Aplica as alteracoes aceitas em shtClientes, por idUnico2 (UUID). Escrita
// direcionada apenas nas celulas dos campos enviados. Lanca em coluna ausente.
function applyClientChangesToClientes_(changes) {
    if (!changes || !changes.length) return { applied: 0, skipped: [] };

    var config = getConfig_();
    if (!config.spreadsheetId) throw new Error('SPREADSHEET_ID nao configurado');
    var sheet = SpreadsheetApp.openById(config.spreadsheetId).getSheetByName(TBL_CLIENTES);
    if (!sheet) throw new Error('Aba nao encontrada: ' + TBL_CLIENTES);

    var header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    var colUuid = header.indexOf('idUnico2');
    if (colUuid === -1) throw new Error('Coluna idUnico2 nao encontrada em ' + TBL_CLIENTES);
    var colByField = {};
    for (var f = 0; f < CLIENT_EDITABLE_FIELDS.length; f++) {
        var field = CLIENT_EDITABLE_FIELDS[f];
        var idx = header.indexOf(field);
        if (idx === -1) throw new Error('Coluna ' + field + ' nao encontrada em ' + TBL_CLIENTES);
        colByField[field] = idx;
    }

    var lastRow = sheet.getLastRow();
    var uuidRowMap = {};
    if (lastRow > 1) {
        var uuidValues = sheet.getRange(2, colUuid + 1, lastRow - 1, 1).getValues();
        for (var i = 0; i < uuidValues.length; i++) {
            var key = String(uuidValues[i][0] || '').trim();
            if (key) uuidRowMap[key] = i + 2;
        }
    }

    var plan = planClienteWrites_(uuidRowMap, changes);

    // Grava so as celulas dos campos enviados (uma por campo alterado).
    // Formato de texto ('@') evita que CEP/telefone percam zero a esquerda
    // virando numero; escapeSheetTextValue_ evita injecao de formula.
    plan.writes.forEach(function (w) {
        for (var field in w.campos) {
            if (!Object.prototype.hasOwnProperty.call(w.campos, field)) continue;
            var range = sheet.getRange(w.row, colByField[field] + 1);
            range.setNumberFormat('@');
            range.setValue(escapeSheetTextValue_(w.campos[field]));
        }
    });

    return { applied: plan.writes.length, skipped: plan.skipped };
}

// Funcao pura (sem chamadas ao Sheets), testavel: dado uuid->linha e as
// alteracoes aceitas, devolve as escritas {row, campos} e os UUID sem linha.
function planClienteWrites_(uuidRowMap, changes) {
    var writes = [];
    var skipped = [];
    for (var i = 0; i < changes.length; i++) {
        var ch = changes[i];
        var key = String(ch.idCliente || '').trim();
        var row = uuidRowMap[key];
        if (!row) { skipped.push(key); continue; }
        writes.push({ row: row, campos: ch.campos });
    }
    return { writes: writes, skipped: skipped };
}

function getPendingRouteChanges_(token) {
    var authError = routeChangesAuthError_(token);
    if (authError) return jsonResponse_({ ok: false, error: authError });

    try {
        var sheet = getRouteChangesSheet_();
        var lastRow = sheet.getLastRow();
        var lines = [
            'changeId\tidRota\tInativo\tOrdem\tRoteiro\tAlteradoEm\tOrigem'
        ];
        if (lastRow > 1) {
            var values = sheet.getRange(
                2,
                1,
                lastRow - 1,
                ROUTE_CHANGES_HEADERS.length
            ).getValues();
            var pendingCount = 0;
            for (var i = 0; i < values.length && pendingCount < ROUTE_CHANGES_MAX_DELIVERY; i++) {
                var row = values[i];
                if (String(row[7]) !== 'PENDENTE') continue;
                lines.push([
                    row[0], row[1], row[2] ? 1 : 0, row[3],
                    row[4], row[5], row[6]
                ].join('\t'));
                pendingCount++;
            }
        }
        return textResponse_(lines.join('\r\n'));
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

function confirmRouteChanges_(changeIds, token, message) {
    var authError = routeChangesAuthError_(token);
    if (authError) return jsonResponse_({ ok: false, error: authError });
    if (!Array.isArray(changeIds) || changeIds.length > ROUTE_CHANGES_MAX_DELIVERY) {
        return jsonResponse_({ ok: false, error: 'Confirmação inválida' });
    }

    try {
        var wanted = {};
        changeIds.forEach(function (changeId) {
            wanted[String(changeId)] = true;
        });

        var lock = LockService.getScriptLock();
        lock.waitLock(30000);
        try {
            var sheet = getRouteChangesSheet_();
            var lastRow = sheet.getLastRow();
            if (lastRow <= 1) {
                return jsonResponse_({ ok: true, count: 0 });
            }

            var values = sheet.getRange(
                2,
                1,
                lastRow - 1,
                ROUTE_CHANGES_HEADERS.length
            ).getValues();
            var now = new Date().toISOString();
            var count = 0;
            values.forEach(function (row) {
                if (!wanted[String(row[0])]) return;
                row[7] = 'PROCESSADO';
                row[9] = now;
                row[10] = String(message || '').slice(0, 500);
                count++;
            });
            if (count) {
                sheet.getRange(
                    2,
                    1,
                    values.length,
                    ROUTE_CHANGES_HEADERS.length
                ).setValues(values);
            }
            return jsonResponse_({ ok: true, count: count });
        } finally {
            lock.releaseLock();
        }
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

function getAgendamentosSheet_() {
    var config = getConfig_();
    if (!config.spreadsheetId) {
        throw new Error('SPREADSHEET_ID não configurado');
    }

    var spreadsheet = SpreadsheetApp.openById(config.spreadsheetId);
    var sheet = spreadsheet.getSheetByName(AGENDAMENTOS_SHEET_NAME);

    if (sheet && sheet.getLastRow() > 0) {
        var header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
        var hasId = String(header[0]).trim() === 'ID';
        var missing = AGENDAMENTOS_HEADERS.filter(function (name, i) {
            return !hasId && i === 0
                ? false
                : String(header[i] || '').trim() !== name;
        });
        if (hasId && !missing.length) {
            return sheet;
        }
        // Aba existente sem o formato esperado: reescreve o cabeçalho com a
        // coluna ID. Linhas antigas digitadas manualmente ficam com ID vazio
        // (somente-leitura na UI, mas aparecem no PDF).
        sheet.getRange(1, 1, 1, AGENDAMENTOS_HEADERS.length)
            .setValues([AGENDAMENTOS_HEADERS]);
        sheet.setFrozenRows(1);
        return sheet;
    }

    if (sheet) {
        sheet.getRange(1, 1, 1, AGENDAMENTOS_HEADERS.length)
            .setValues([AGENDAMENTOS_HEADERS]);
        sheet.setFrozenRows(1);
        return sheet;
    }

    sheet = spreadsheet.insertSheet(AGENDAMENTOS_SHEET_NAME);
    sheet.getRange(1, 1, 1, AGENDAMENTOS_HEADERS.length)
        .setValues([AGENDAMENTOS_HEADERS]);
    sheet.setFrozenRows(1);
    return sheet;
}

function getAgendamentos_(data) {
    var config = getConfig_();
    if (!config.spreadsheetId) {
        return jsonResponse_({ ok: false, error: 'SPREADSHEET_ID não configurado' });
    }

    var dataAlvo = String(data || '').trim();
    if (dataAlvo && !/^\d{4}-\d{2}-\d{2}$/.test(dataAlvo)) {
        return jsonResponse_({ ok: false, error: 'Data inválida' });
    }

    try {
        var sheet = getAgendamentosSheet_();
        var lastRow = sheet.getLastRow();
        if (lastRow < 2) {
            return jsonResponse_({ ok: true, data: [] });
        }

        var cache = CacheService.getScriptCache();
        var revision = PropertiesService.getScriptProperties().getProperty('AGENDAMENTOS_CACHE_REVISION') || '0';
        var cacheKey = 'age:' + revision + ':' + lastRow + ':' + (dataAlvo || '*');
        var cached = cache.get(cacheKey);
        if (cached !== null) {
            return jsonResponse_({ ok: true, data: JSON.parse(cached) });
        }

        var values = sheet.getRange(
            2,
            1,
            lastRow - 1,
            AGENDAMENTOS_HEADERS.length
        ).getValues();
        var rows = [];
        for (var i = 0; i < values.length; i++) {
            var row = values[i];
            // O Sheets converte "YYYY-MM-DD" para data interna ao gravar;
            // normaliza Date/string para "YYYY-MM-DD" antes de comparar.
            var dataPrevista = normalizeDateValue_(row[4]) || '';
            if (dataAlvo && dataPrevista !== dataAlvo) continue;
            rows.push({
                id: String(row[0] || '').trim(),
                cliente: String(row[1] || ''),
                endereco: String(row[2] || ''),
                materiais: String(row[3] || ''),
                dataPrevista: dataPrevista,
                sincronizadoEm: String(row[5] || '')
            });
        }

        try { cache.put(cacheKey, JSON.stringify(rows), 600); } catch (_) { /* cache é opcional */ }
        return jsonResponse_({ ok: true, data: rows });
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

function normalizeAgendamento_(op) {
    if (op.op !== 'upsert' && op.op !== 'delete') {
        throw new Error('Operação inválida (esperado upsert ou delete)');
    }

    var id = String(op.id || '').trim();
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) {
        throw new Error('ID de agendamento inválido');
    }

    if (op.op === 'delete') {
        return { op: 'delete', id: id };
    }

    var cliente = String(op.cliente || '').trim();
    if (!cliente) {
        throw new Error('Cliente é obrigatório para ' + id);
    }
    if (cliente.length > 255 || /[\t\r\n]/.test(cliente)) {
        throw new Error('Cliente inválido para ' + id);
    }

    var endereco = String(op.endereco || '').trim();
    if (endereco.length > 255 || /[\t\r\n]/.test(endereco)) {
        throw new Error('Endereço inválido para ' + id);
    }

    var materiais = String(op.materiais || '').trim();
    if (materiais.length > 500 || /[\t\r\n]/.test(materiais)) {
        throw new Error('Materiais inválidos para ' + id);
    }

    var dataPrevista = String(op.dataPrevista || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dataPrevista)) {
        throw new Error('Data Prevista inválida para ' + id);
    }

    return {
        op: 'upsert',
        id: id,
        cliente: cliente,
        endereco: endereco,
        materiais: materiais,
        dataPrevista: dataPrevista
    };
}

function syncAgendamentos_(ops) {
    var config = getConfig_();
    if (!config.spreadsheetId) {
        return jsonResponse_({ ok: false, error: 'SPREADSHEET_ID não configurado' });
    }
    if (!Array.isArray(ops) || ops.length > 200) {
        return jsonResponse_({ ok: false, error: 'O lote deve conter no máximo 200 operações' });
    }

    try {
        var normalized = ops.map(normalizeAgendamento_);
        var lock = LockService.getScriptLock();
        lock.waitLock(30000);
        try {
            var sheet = getAgendamentosSheet_();
            var lastRow = sheet.getLastRow();
            var values = lastRow > 1
                ? sheet.getRange(2, 1, lastRow - 1, AGENDAMENTOS_HEADERS.length).getValues()
                : [];

            var byId = {};
            values.forEach(function (row) {
                var id = String(row[0] || '').trim();
                if (id) byId[id] = row;
            });

            var now = new Date().toISOString();
            var upserts = 0;
            var deletes = 0;
            var updated = [];
            normalized.forEach(function (op) {
                if (op.op === 'delete') {
                    var target = byId[op.id];
                    if (!target) return;
                    target[0] = '__DELETE__';
                    deletes++;
                    return;
                }

                var existing = byId[op.id];
                if (existing) {
                    existing[1] = op.cliente;
                    existing[2] = op.endereco;
                    existing[3] = op.materiais;
                    existing[4] = op.dataPrevista;
                    existing[5] = now;
                } else {
                    updated.push([
                        op.id, op.cliente, op.endereco, op.materiais,
                        op.dataPrevista, now
                    ]);
                }
                upserts++;
            });

            var newRows = [];
            for (var i = 0; i < values.length; i++) {
                if (values[i][0] === '__DELETE__') continue;
                newRows.push(values[i]);
            }
            updated.forEach(function (row) { newRows.push(row); });

            if (newRows.length) {
                sheet.getRange(2, 1, newRows.length, AGENDAMENTOS_HEADERS.length)
                    .setValues(newRows);
            }
            if (values.length > newRows.length) {
                sheet.getRange(
                    2 + newRows.length,
                    1,
                    values.length - newRows.length,
                    AGENDAMENTOS_HEADERS.length
                ).clearContent();
            }

            // Uma nova revisão invalida todas as consultas, inclusive por data.
            // Atualizada sob o mesmo lock da escrita; leitores antigos só podem
            // preencher chaves da revisão anterior.
            if (upserts || deletes) {
                var properties = PropertiesService.getScriptProperties();
                var revision = Number(properties.getProperty('AGENDAMENTOS_CACHE_REVISION') || 0);
                properties.setProperty('AGENDAMENTOS_CACHE_REVISION', String(revision + 1));
            }

            return jsonResponse_({
                ok: true,
                upserts: upserts,
                deletes: deletes
            });
        } finally {
            lock.releaseLock();
        }
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

// Obtém/cria a subpasta "AgendamentosFotos" dentro de CHECKLISTS_FOLDER_ID.
// O ID resolvido é guardado no cache para evitar re-resolução a cada chamada.
function getAgendamentosFotosFolder_() {
    var config = getConfig_();
    if (!config.checklistsFolderId) {
        throw new Error('CHECKLISTS_FOLDER_ID não configurado');
    }

    var cache = CacheService.getScriptCache();
    var cacheKey = 'agefotos:root:' + config.checklistsFolderId;
    var cachedId = cache.get(cacheKey);
    if (cachedId) {
        try {
            return DriveApp.getFolderById(cachedId);
        } catch (e) {
            // Pasta em cache não existe mais: recria abaixo.
        }
    }

    var parent = DriveApp.getFolderById(config.checklistsFolderId);
    var it = parent.getFoldersByName(AGENDAMENTOS_FOTOS_SUBFOLDER);
    var folder = it.hasNext() ? it.next() : parent.createFolder(AGENDAMENTOS_FOTOS_SUBFOLDER);
    cache.put(cacheKey, folder.getId(), 21600);
    return folder;
}

// Obtém/cria a subpasta "AgendamentosFotos/<id>".
function getAgendamentoFotosFolder_(id, criar) {
    if (!AGENDAMENTO_ID_RE.test(id)) {
        throw new Error('ID de agendamento inválido');
    }
    var root = getAgendamentosFotosFolder_();
    var it = root.getFoldersByName(id);
    if (it.hasNext()) return it.next();
    return criar ? root.createFolder(id) : null;
}

function uploadAgendamentoFotos_(id, fotos, remover) {
    var config = getConfig_();
    if (!config.checklistsFolderId) {
        return jsonResponse_({ ok: false, error: 'CHECKLISTS_FOLDER_ID não configurado' });
    }
    if (!AGENDAMENTO_ID_RE.test(String(id || '').trim())) {
        return jsonResponse_({ ok: false, error: 'ID de agendamento inválido' });
    }
    if (!Array.isArray(fotos) || fotos.length > 3) {
        return jsonResponse_({ ok: false, error: 'Máximo de 3 fotos por agendamento' });
    }
    if (!Array.isArray(remover)) {
        remover = [];
    }

    id = String(id).trim();

    // Valida tudo antes de tocar no Drive.
    var validas = [];
    for (var i = 0; i < fotos.length; i++) {
        var foto = fotos[i] || {};
        var nome = String(foto.nome || '').trim();
        if (!AGENDAMENTO_FOTO_NOME_RE.test(nome)) {
            return jsonResponse_({ ok: false, error: 'Nome de foto inválido: ' + nome });
        }
        var base64 = String(foto.base64 || '');
        if (!base64) {
            return jsonResponse_({ ok: false, error: 'base64 ausente para ' + nome });
        }
        var bytes;
        try {
            bytes = Utilities.base64Decode(base64);
        } catch (e) {
            return jsonResponse_({ ok: false, error: 'base64 inválido para ' + nome });
        }
        if (bytes.length > AGENDAMENTO_FOTO_MAX_BYTES) {
            return jsonResponse_({ ok: false, error: 'Foto ' + nome + ' excede 8 MB' });
        }
        var mime = /\.png$/i.test(nome) ? 'image/png' : 'image/jpeg';
        validas.push({ nome: nome, bytes: bytes, mime: mime });
    }

    var removerValidos = [];
    for (var r = 0; r < remover.length; r++) {
        var rn = String(remover[r] || '').trim();
        if (AGENDAMENTO_FOTO_NOME_RE.test(rn)) removerValidos.push(rn);
    }

    try {
        var lock = LockService.getScriptLock();
        lock.waitLock(30000);
        try {
            var folder = getAgendamentoFotosFolder_(id, true);

            // Remoções explícitas + substituição de mesmo nome: descarta os
            // arquivos existentes cujo nome está em remover ou vai ser regravado.
            var descartar = {};
            removerValidos.forEach(function (n) { descartar[n] = true; });
            validas.forEach(function (f) { descartar[f.nome] = true; });

            Object.keys(descartar).forEach(function (nome) {
                var existing = folder.getFilesByName(nome);
                while (existing.hasNext()) {
                    existing.next().setTrashed(true);
                }
            });

            validas.forEach(function (f) {
                var blob = Utilities.newBlob(f.bytes, f.mime, f.nome);
                folder.createFile(blob);
            });

            return jsonResponse_({ ok: true, count: validas.length });
        } finally {
            lock.releaseLock();
        }
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

function getAgendamentoFotos_(id, incluirBase64) {
    var config = getConfig_();
    if (!config.checklistsFolderId) {
        return jsonResponse_({ ok: false, error: 'CHECKLISTS_FOLDER_ID não configurado' });
    }
    if (!AGENDAMENTO_ID_RE.test(String(id || '').trim())) {
        return jsonResponse_({ ok: false, error: 'ID de agendamento inválido' });
    }

    try {
        var folder = getAgendamentoFotosFolder_(String(id).trim(), false);
        if (!folder) {
            return jsonResponse_({ ok: true, fotos: [] });
        }

        var fotos = [];
        ['foto_1', 'foto_2', 'foto_3'].forEach(function (slot) {
            ['jpg', 'jpeg', 'png'].forEach(function (ext) {
                var nome = slot + '.' + ext;
                var it = folder.getFilesByName(nome);
                if (!it.hasNext()) return;
                var file = it.next();
                var item = { nome: nome, slot: slot };
                if (incluirBase64) {
                    item.base64 = Utilities.base64Encode(file.getBlob().getBytes());
                    item.mime = /\.png$/i.test(nome) ? 'image/png' : 'image/jpeg';
                }
                fotos.push(item);
            });
        });

        return jsonResponse_({ ok: true, fotos: fotos });
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

function normalizeHistoryDate_(value) {
    var text = Object.prototype.toString.call(value) === '[object Date]'
        ? Utilities.formatDate(value, 'America/Sao_Paulo', 'yyyy-MM-dd')
        : String(value || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
    var date = new Date(text + 'T12:00:00Z');
    return isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text ? text : null;
}

function getHistoricoColetas_(mes) {
    var config = getConfig_();
    if (!config.spreadsheetId) {
        return jsonResponse_({ ok: false, error: 'SPREADSHEET_ID não configurado' });
    }

    var mesParam = String(mes || '').trim();
    if (mesParam && !normalizeHistoryDate_(mesParam + '-01')) {
        return jsonResponse_({ ok: false, error: 'Formato de mês inválido (use YYYY-MM)' });
    }

    try {
        var ss = SpreadsheetApp.openById(config.spreadsheetId);
        var sheet = ss.getSheetByName(COLETAS_SHEET_NAME);
        var quality = { invalidDates: 0, invalidQuantities: 0, excludedRecords: 0 };
        if (!sheet || sheet.getLastRow() < 2) {
            return jsonResponse_({ ok: true, data: [], quality: quality });
        }

        var cache = CacheService.getScriptCache();
        var lastRow = sheet.getLastRow();
        var cacheKey = 'coletas:v3:' + lastRow + ':' + (mesParam || '*');
        var cached = null;
        try { cached = cache.get(cacheKey); } catch (_) { /* cache é opcional */ }
        if (cached !== null) {
            return jsonResponse_(JSON.parse(cached));
        }

        var values = sheet.getRange(2, 1, lastRow - 1, 8).getValues();
        var rows = [];
        for (var i = 0; i < values.length; i++) {
            var row = values[i];
            if (row.every(function (v) { return v === '' || v === null; })) continue;
            var data = normalizeHistoryDate_(row[1]);
            var quantity = Number(row[4]);
            var validQuantity = (typeof row[4] === 'number' || (typeof row[4] === 'string' && row[4].trim() !== '')) &&
                Number.isSafeInteger(quantity) && quantity >= 0;
            if (!data) quality.invalidDates++;
            if (!validQuantity) quality.invalidQuantities++;
            if (!data || !validQuantity) { quality.excludedRecords++; continue; }
            if (mesParam && !data.startsWith(mesParam)) continue;
            rows.push({
                idRota: String(row[0] || ''),
                data: data,
                cliente: String(row[2] || ''),
                roteiro: String(row[3] || ''),
                quantidade: quantity,
                intercorrencia: String(row[5] || ''),
                sincronizadoEm: String(row[6] || ''),
                syncId: String(row[7] || '')
            });
        }

        // Históricos grandes podem exceder a capacidade de uma entrada do cache.
        // A resposta consultada continua válida mesmo se não puder ser guardada.
        var result = { ok: true, data: rows, quality: quality };
        try { cache.put(cacheKey, JSON.stringify(result), 300); } catch (_) { /* cache é opcional */ }
        return jsonResponse_(result);
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

function saveColetas_(coletas) {
    var config = getConfig_();
    if (!config.spreadsheetId) {
        return jsonResponse_({ ok: false, error: 'SPREADSHEET_ID não configurado' });
    }

    if (!Array.isArray(coletas)) {
        return jsonResponse_({ ok: false, error: 'coletas deve ser uma lista' });
    }

    // Valida o lote completo antes de adquirir/escrever na planilha, para que
    // uma linha inválida nunca produza append parcial.
    var hojeSP = Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'yyyy-MM-dd');
    var validadas = [];
    for (var v = 0; v < coletas.length; v++) {
        var item = coletas[v] || {};
        var data = item.data;
        var dataTexto = typeof data === 'string' ? data.trim() : '';
        var dataValida = /^\d{4}-\d{2}-\d{2}$/.test(dataTexto);
        if (dataValida) {
            var dataObj = new Date(dataTexto + 'T12:00:00Z');
            dataValida = isFinite(dataObj.getTime()) && dataObj.toISOString().slice(0, 10) === dataTexto && dataTexto <= hojeSP;
        }
        if (!dataValida) return jsonResponse_({ ok: false, error: 'Data inválida na coleta ' + (v + 1) });
        if (typeof item.quantidade !== 'number' || !Number.isSafeInteger(item.quantidade) || item.quantidade < 0) {
            return jsonResponse_({ ok: false, error: 'Quantidade inválida na coleta ' + (v + 1) });
        }
        var idRota = String(item.id_rota == null ? '' : item.id_rota).trim();
        var syncId = String(item.sync_id == null ? '' : item.sync_id).trim();
        if (!idRota || !syncId) return jsonResponse_({ ok: false, error: 'id_rota e sync_id são obrigatórios na coleta ' + (v + 1) });
        validadas.push({ item: item, data: dataTexto, idRota: idRota, syncId: syncId });
    }

    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
        var ss = SpreadsheetApp.openById(config.spreadsheetId);
        var sheet = ss.getSheetByName(COLETAS_SHEET_NAME);
        if (!sheet) {
            sheet = ss.insertSheet(COLETAS_SHEET_NAME);
            sheet.appendRow(['ID Rota', 'Data', 'Cliente', 'Roteiro', 'Quantidade', 'Intercorrência', 'Sincronizado Em', 'Sync ID', 'Inclusao ID', 'Roteiro Chave']);
        }
        sheet.getRange(1,9,1,2).setValues([['Inclusao ID','Roteiro Chave']]);

        // Dedup por Sync ID (8ª coluna). Um reenvio após falha de resposta
        // traz o mesmo sync_id da 1ª tentativa; ignora os que já estão na aba
        // (e também repetidos dentro do próprio lote) para não duplicar.
        var lastRow = sheet.getLastRow();
        var vistos = Object.create(null);
        if (lastRow > 1) {
            var ids = sheet.getRange(2, 8, lastRow - 1, 1).getValues();
            for (var i = 0; i < ids.length; i++) {
                var existente = String(ids[i][0] || '').trim();
                if (existente) vistos[existente] = true;
            }
        }

        var now = new Date().toISOString();
        var novos = [];
        var duplicados = 0;
        validadas.forEach(function (v) {
            var c = v.item;
            var sid = v.syncId;
            if (sid) {
                if (vistos[sid]) { duplicados++; return; }
                vistos[sid] = true;
            }
            novos.push([
                v.idRota,
                v.data,
                c.cliente || '',
                c.roteiro || '',
                c.quantidade,
                c.intercorrencia || '',
                now,
                sid,
                String(c.inclusao_id || ''), String(c.roteiro_chave || '')
            ]);
        });

        if (novos.length) {
            sheet.getRange(sheet.getLastRow() + 1, 1, novos.length, 10).setValues(novos);
        }

        try {
            var cacheColetas = CacheService.getScriptCache();
            INTERCORRENCIAS_RECENCIA_DIAS.forEach(function (dias) {
                cacheColetas.remove(intercorrenciasCacheKey_(dias));
            });
        } catch (_) { /* cache é opcional */ }

        return jsonResponse_({ ok: true, count: novos.length, duplicates: duplicados });
    } finally {
        lock.releaseLock();
    }
}

function saveChecklist_(checklist) {
    var config = getConfig_();
    if (!config.checklistsFolderId) {
        return jsonResponse_({ ok: false, error: 'CHECKLISTS_FOLDER_ID não configurado' });
    }
    if (!checklist.filename || !checklist.pdfBase64) {
        return jsonResponse_({ ok: false, error: 'filename ou pdfBase64 ausente' });
    }

    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
        var folder = DriveApp.getFolderById(config.checklistsFolderId);
        var existing = folder.getFilesByName(checklist.filename);
        var antigos = [];
        while (existing.hasNext()) antigos.push(existing.next());
        var bytes = Utilities.base64Decode(checklist.pdfBase64);
        var blob = Utilities.newBlob(bytes, 'application/pdf', checklist.filename);
        folder.createFile(blob);
        var aviso = null;
        for (var i = 0; i < antigos.length; i++) {
            try { antigos[i].setTrashed(true); } catch (cleanupError) { aviso = 'Arquivo novo salvo, mas não foi possível remover o arquivo anterior: ' + cleanupError.message; }
        }
        var resposta = { ok: true };
        if (aviso) resposta.warning = aviso;
        return jsonResponse_(resposta);
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    } finally {
        lock.releaseLock();
    }
}

// ===== Cadastro compartilhado (v14) =====
//
// O app é o dono dos pontos e roteiros editados nele. Cada dispositivo envia
// os registros que alterou e recebe os alterados pelos outros, usando duas abas
// que só o GAS escreve (as tabelas do Access - tblRotas/shtClientes/tblRoteiros -
// não são tocadas):
//
//   CadastroPontos   - uma linha por ponto (chave: ID Rota; "APP-n" ou o idRota do Access)
//   CadastroRoteiros - uma linha por roteiro (chave imutável = nome original)
//
// Conflitos: vence a edição mais recente (Editado Em); em empate exato vence a
// maior Origem, para todos os dispositivos chegarem ao mesmo resultado. Cada
// gravação recebe um número de revisão crescente (Rev) e o dispositivo pede
// "tudo com Rev maior que X". Excluir um ponto grava Excluido=1 (lápide).
// Episódios compartilhados: os primeiros oito campos de Coletas permanecem compatíveis.
var NOVIDADES_HEADERS = ['Inclusao ID','ID Rota','Roteiro Chave','Incluido Em','Baseline','Atual','Atendimento Data','Atendimento Sync ID','Rev'];

function parseInclusao_(value) {
    try { return value ? JSON.parse(String(value)) : null; } catch (_) { return null; }
}

function normalizeInclusaoCadastro_(i, id, roteiro, nowMs) {
    if (!i) return null;
    if (!/^[A-Za-z0-9._:-]{1,150}$/.test(String(i.inclusao_id || '')) || i.id_rota !== id || i.roteiro_chave !== roteiro) throw Error('Inclusão inválida');
    return { inclusao_id:i.inclusao_id,id_rota:id,roteiro_chave:roteiro,
        incluido_em:i.baseline ? null : cadastroTimestamp_(i.incluido_em,nowMs),baseline:!!i.baseline,rev:0,atendimento:null };
}

function novidadesRead_(ss) {
    var sh=ss.getSheetByName('NovidadesRoteiros');
    if (!sh || sh.getLastRow()<2) return [];
    return sh.getRange(2,1,sh.getLastRow()-1,9).getValues().map(function(r) {
        return {inclusao_id:String(r[0]),id_rota:String(r[1]),roteiro_chave:String(r[2]),incluido_em:r[3] ? String(r[3]):null,
            baseline:String(r[4])==='1',atual:String(r[5])==='1',atendimento:r[6]?{data:String(r[6]),sync_id:String(r[7])}:null,rev:Number(r[8])};
    });
}

function novidadesWrite_(ss, items) {
    var sh=getCadastroSheet_('NovidadesRoteiros',NOVIDADES_HEADERS);
    writeCadastroTable_(sh,items.map(function(i) {return [i.inclusao_id,i.id_rota,i.roteiro_chave,i.incluido_em || '',i.baseline?1:0,i.atual?1:0,
        i.atendimento?i.atendimento.data:'',i.atendimento?i.atendimento.sync_id:'',i.rev];}),9);
}

function novidadesSnapshot_(ss) {
    var migrado=cadastroMigrado_();
    var csv=migrado ? {ok:true,modifiedTime:new Date().toISOString()} : readRoteirosCsv_();
    if (!csv.ok) throw Error(csv.error);
    if (!isFinite(Date.parse(csv.modifiedTime))) throw Error('Data do CSV inválida');
    var rows=migrado ? [['idRota','Roteiro']] : Utilities.parseCsv(csv.content,';'), headers=rows.shift() || [];
    function idx(n) {return headers.indexOf(n);}
    if (idx('idRota')<0 || idx('Roteiro')<0) throw Error('CSV sem identidade de ponto/roteiro');
    var aliases=Object.create(null), rs=ss.getSheetByName(CADASTRO_ROTEIROS_SHEET_NAME);
    if(rs) readCadastroRows_(rs,8).map(cadastroRowToRoteiro_).forEach(function(r){
        [r.chave,r.nome].concat(r.apelidos).forEach(function(n){aliases[n]=r.chave;});
    });
    var map=Object.create(null);
    rows.forEach(function(r){
        var id=String(r[idx('idRota')] || '').trim(), roteiro=String(r[idx('Roteiro')] || '').trim();
        if (!id && !roteiro) return;
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(id) || !roteiro) throw Error('CSV contém vínculo inválido');
        map[id]={id_rota:id,roteiro_chave:aliases[roteiro] || roteiro,incluido_em:csv.modifiedTime};
    });
    var ps=ss.getSheetByName(CADASTRO_PONTOS_SHEET_NAME);
    if(ps) readCadastroRows_(ps,CADASTRO_PONTOS_HEADERS.length).map(cadastroRowToPonto_).forEach(function(p){
        if(p.excluido) {delete map[p.idRota];return;}
        map[p.idRota]={id_rota:p.idRota,roteiro_chave:aliases[p.roteiro] || p.roteiro,
            incluido_em:p.editadoEm,inclusao:p.inclusao};
    });
    return {pontos:Object.keys(map).map(function(k){return map[k];}),version:csv.modifiedTime};
}

function reconcileNovidades_(ss,snapshot,nowIso) {
    var props=PropertiesService.getScriptProperties(), initialized=props.getProperty('NOVIDADES_BASELINE_V1');
    var items=novidadesRead_(ss), current=Object.create(null), changed=false;
    var rev=items.reduce(function(m,i){return Math.max(m,i.rev);},0)+1;
    items.forEach(function(i){if(i.atual) current[i.id_rota]=i;});
    snapshot.pontos.forEach(function(p){
        var old=current[p.id_rota], explicit=p.inclusao;
        if(old && old.roteiro_chave===p.roteiro_chave && (!explicit || explicit.inclusao_id===old.inclusao_id)) return;
        if(old) old.atual=false;
        // Baseline deterministic: retry of a partially written initialization cannot create duplicates.
        var baseline=!initialized && !explicit;
        var id=explicit ? explicit.inclusao_id : baseline ? 'baseline:'+p.id_rota : Utilities.getUuid();
        var existing=items.filter(function(i){return i.inclusao_id===id;})[0];
        if(existing) {existing.atual=true;current[p.id_rota]=existing;changed=true;return;}
        var item={inclusao_id:id,id_rota:p.id_rota,roteiro_chave:p.roteiro_chave,
            incluido_em:baseline?null:(explicit?explicit.incluido_em:p.incluido_em || nowIso),
            baseline:explicit?explicit.baseline:baseline,atual:true,atendimento:null,rev:rev};
        items.push(item);current[p.id_rota]=item;changed=true;
    });
    // Missing points are retained as history; reactivation of the same binding is not a new inclusion.
    if(changed || !initialized) novidadesWrite_(ss,items);
    if(!initialized) props.setProperty('NOVIDADES_BASELINE_V1',nowIso);
    return items;
}

function reconcileAtendimentosNovidades_(ss,roteiroChave) {
    var items=novidadesRead_(ss), sh=ss.getSheetByName(COLETAS_SHEET_NAME), changed=false;
    if(!sh) return items;
    var pending=items.filter(function(i){return i.atual && !i.baseline && !i.atendimento && i.roteiro_chave===roteiroChave;});
    if(!pending.length) return items;
    var names=getRoteiroNomesEquivalentes_(ss,roteiroChave), rev=items.reduce(function(m,i){return Math.max(m,i.rev);},0)+1;
    var byPoint=Object.create(null);
    pending.forEach(function(i){byPoint[i.id_rota]=i;});
    for(var start=2;start<=sh.getLastRow();start+=5000){
        var rows=sh.getRange(start,1,Math.min(5000,sh.getLastRow()-start+1),10).getValues();
        rows.forEach(function(r,offset){
            var i=byPoint[String(r[0])]; if(!i || i.atendimento) return;
            var date=normalizeDateValue_(r[1]);
            var included=Utilities.formatDate(new Date(i.incluido_em),'America/Sao_Paulo','yyyy-MM-dd');
            if(!date || date<included || !(Number(r[4])>0 || String(r[5] || '').trim())) return;
            if(r[8]) {if(String(r[8])!==i.inclusao_id || String(r[9])!==i.roteiro_chave) return;}
            else {
                if(names.indexOf(String(r[3]))<0 || !(Date.parse(r[6])>=Date.parse(i.incluido_em))) return;
                // Without an episode id, repeated transfers to the same route are ambiguous.
                if(items.filter(function(x){return x.id_rota===i.id_rota && x.roteiro_chave===i.roteiro_chave;}).length>1) return;
                sh.getRange(start+offset,9,1,2).setValues([[i.inclusao_id,i.roteiro_chave]]);
            }
            i.atendimento={data:date,sync_id:String(r[7])};i.rev=rev;changed=true;
        });
    }
    if(changed) novidadesWrite_(ss,items);
    return items;
}

function novidadesRoteiro_(body) {
    var auth=routeChangesAuthError_(body.token); if(auth) return jsonResponse_({ok:false,error:auth});
    var lock=LockService.getScriptLock();
    try {
        var roteiro=cadastroText_(body.roteiro,255,'Roteiro'); if(!roteiro) throw Error('Roteiro obrigatório');
        lock.waitLock(30000);
        var ss=SpreadsheetApp.openById(getConfig_().spreadsheetId);
        reconcileNovidades_(ss,novidadesSnapshot_(ss),new Date().toISOString());
        var items=reconcileAtendimentosNovidades_(ss,roteiro);
        return jsonResponse_({ok:true,apiVersion:GAS_API_VERSION,novidadesRoteiros:true,roteiro_chave:roteiro,
            rev:items.reduce(function(m,i){return Math.max(m,i.rev);},0),
            inclusoes:items.filter(function(i){return i.atual && i.roteiro_chave===roteiro;})});
    } catch(e) {return jsonResponse_({ok:false,error:e.message});}
    finally {lock.releaseLock();}
}

var CADASTRO_PONTOS_SHEET_NAME = 'CadastroPontos';
var CADASTRO_PONTOS_HEADERS = [
    'ID Rota', 'Cliente', 'Logradouro', 'Número', 'Complemento', 'CEP',
    'Telefone1', 'Telefone2', 'Roteiro', 'Ordem', 'Ativo', 'Excluido',
    'Editado Em', 'Origem', 'Rev', 'Atualizado Em', 'Inclusao', 'PJ ID', 'Endereco Proprio'
];
var CADASTRO_ROTEIROS_SHEET_NAME = 'CadastroRoteiros';
var CADASTRO_ROTEIROS_HEADERS = [
    'Chave', 'Nome', 'Tipo Resíduo', 'Apelidos', 'Editado Em', 'Origem', 'Rev', 'Atualizado Em'
];
var CADASTRO_MAX_PONTOS_POR_LOTE = 200;
var CADASTRO_MAX_ROTEIROS_POR_LOTE = 100;
var CADASTRO_PULL_LIMIT = 1500;
var CADASTRO_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
var CADASTRO_MAX_APELIDOS = 50;

function cadastroText_(value, max, label) {
    var text = value === null || value === undefined ? '' : String(value);
    // Quebras de linha e tabs não fazem sentido em campos de uma linha e
    // quebrariam a planilha; viram espaço em vez de derrubar o registro.
    text = text.replace(/[\t\r\n]+/g, ' ').trim();
    if (text.length > max) throw new Error(label + ' excede ' + max + ' caracteres');
    return text;
}

function cadastroFlag_(value, label) {
    if (value === true || value === 1 || value === '1') return 1;
    if (value === false || value === 0 || value === '0' || value === '' || value === null || value === undefined) return 0;
    throw new Error(label + ' inválido');
}

// Data da edição no dispositivo. Relógio adiantado demais é limitado ao
// "agora" do servidor, senão um aparelho com data errada venceria todos os
// conflitos para sempre.
function cadastroTimestamp_(value, nowMs) {
    var parsed = new Date(value || '');
    if (isNaN(parsed.getTime())) throw new Error('Data da edição inválida');
    var ms = parsed.getTime();
    if (ms > nowMs + CADASTRO_FUTURE_TOLERANCE_MS) ms = nowMs;
    return new Date(ms).toISOString();
}

function normalizeCadastroPonto_(raw, nowMs) {
    raw = raw || {};
    var idRota = String(raw.id_rota === null || raw.id_rota === undefined ? '' : raw.id_rota).trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(idRota)) throw new Error('ID Rota inválido');
    var excluido = cadastroFlag_(raw.excluido, 'Excluido');
    var cliente = cadastroText_(raw.cliente, 255, 'Cliente');
    var roteiro = cadastroText_(raw.roteiro, 255, 'Roteiro');
    var pjId = raw.pj_id === undefined ? undefined : cadastroText_(raw.pj_id, 255, 'PJ ID');
    if (!excluido && ((!cliente && !pjId) || !roteiro)) throw new Error('Cliente e roteiro são obrigatórios');
    var ordem = Number(String(raw.ordem === null || raw.ordem === undefined || raw.ordem === '' ? 0 : raw.ordem).replace(',', '.'));
    if (!isFinite(ordem) || ordem < 0 || ordem > 1000000) throw new Error('Ordem inválida');
    var origem = cadastroText_(raw.origem, 100, 'Origem');
    if (!origem) throw new Error('Origem obrigatória');
    return {
        idRota: idRota,
        pj_id: pjId,
        endereco_proprio: raw.endereco_proprio === undefined ? undefined : cadastroFlag_(raw.endereco_proprio, 'Endereço próprio'),
        cliente: cliente,
        logradouro: cadastroText_(raw.logradouro, 255, 'Logradouro'),
        numero: cadastroText_(raw.numero, 255, 'Número'),
        complemento: cadastroText_(raw.complemento, 255, 'Complemento'),
        cep: cadastroText_(raw.cep, 255, 'CEP'),
        telefone1: cadastroText_(raw.telefone1, 255, 'Telefone1'),
        telefone2: cadastroText_(raw.telefone2, 255, 'Telefone2'),
        roteiro: roteiro,
        ordem: ordem,
        ativo: cadastroFlag_(raw.ativo === undefined ? 1 : raw.ativo, 'Ativo'),
        excluido: excluido,
        editadoEm: cadastroTimestamp_(raw.editado_em, nowMs),
        origem: origem,
        inclusao: normalizeInclusaoCadastro_(raw.inclusao, idRota, roteiro, nowMs)
    };
}

function normalizeCadastroRoteiro_(raw, nowMs) {
    raw = raw || {};
    var chave = cadastroText_(raw.chave, 255, 'Chave');
    var nome = cadastroText_(raw.nome, 255, 'Nome');
    if (!chave || !nome) throw new Error('Chave e nome do roteiro são obrigatórios');
    var apelidos = [];
    if (raw.apelidos !== undefined && raw.apelidos !== null) {
        if (!Array.isArray(raw.apelidos) || raw.apelidos.length > CADASTRO_MAX_APELIDOS) {
            throw new Error('Apelidos inválidos');
        }
        raw.apelidos.forEach(function (item) {
            var apelido = cadastroText_(item, 255, 'Apelido');
            if (apelido && apelidos.indexOf(apelido) === -1) apelidos.push(apelido);
        });
    }
    var origem = cadastroText_(raw.origem, 100, 'Origem');
    if (!origem) throw new Error('Origem obrigatória');
    return {
        chave: chave,
        nome: nome,
        tipoResiduo: cadastroText_(raw.tipo_residuo, 255, 'Tipo de resíduo'),
        apelidos: apelidos,
        editadoEm: cadastroTimestamp_(raw.editado_em, nowMs),
        origem: origem
    };
}

function cadastroPontoSignature_(r) {
    return JSON.stringify([r.cliente, r.logradouro, r.numero, r.complemento, r.cep, r.telefone1,
        r.telefone2, r.roteiro, Number(r.ordem), Number(r.ativo), Number(r.excluido), r.pj_id, r.endereco_proprio]);
}

function cadastroRoteiroSignature_(r) {
    return JSON.stringify([r.nome, r.tipoResiduo, r.apelidos]);
}

// Regra de conflito (função pura): true se `incoming` deve substituir `existing`.
function cadastroIncomingWins_(incoming, existing, signatureOf) {
    if (!existing) return true;
    var novo = Date.parse(incoming.editadoEm);
    var atual = Date.parse(existing.editadoEm);
    if (novo !== atual) return novo > atual;
    if (signatureOf(incoming) === signatureOf(existing)) return false;
    return incoming.origem > existing.origem;
}

// Função pura: aplica `incoming` sobre `existingByKey` (mapa chave -> registro)
// e devolve o novo mapa mais as listas accepted/rejected/unchanged. Registros
// repetidos no mesmo lote são resolvidos pela mesma regra.
function mergeCadastro_(existingByKey, incoming, keyOf, signatureOf) {
    var current = {};
    Object.keys(existingByKey).forEach(function (key) { current[key] = existingByKey[key]; });
    var result = { current: current, changed: {}, accepted: [], rejected: [], unchanged: [] };
    incoming.forEach(function (record) {
        var key = keyOf(record);
        var existing = current[key];
        if (cadastroIncomingWins_(record, existing, signatureOf)) {
            current[key] = record;
            result.changed[key] = true;
            result.accepted.push(key);
        } else if (existing && signatureOf(existing) === signatureOf(record)) {
            result.unchanged.push(key);
        } else {
            result.rejected.push(key);
        }
    });
    return result;
}

function cadastroPontoToRow_(r, rev, atualizadoEm) {
    return [r.idRota, r.cliente, r.logradouro, r.numero, r.complemento, r.cep, r.telefone1, r.telefone2,
        r.roteiro, r.ordem, r.ativo, r.excluido, r.editadoEm, r.origem, rev, atualizadoEm, JSON.stringify(r.inclusao || null),
        r.pj_id, r.endereco_proprio];
}

function cadastroRowToPonto_(row) {
    return {
        idRota: String(row[0]).trim(), cliente: String(row[1]), logradouro: String(row[2]),
        numero: String(row[3]), complemento: String(row[4]), cep: String(row[5]),
        telefone1: String(row[6]), telefone2: String(row[7]), roteiro: String(row[8]),
        ordem: Number(row[9]) || 0, ativo: Number(row[10]) === 1 ? 1 : 0,
        excluido: Number(row[11]) === 1 ? 1 : 0, editadoEm: String(row[12]),
        origem: String(row[13]), rev: Number(row[14]) || 0, atualizadoEm: String(row[15] || ''),
        inclusao: parseInclusao_(row[16]),
        pj_id: String(row[17] || ''),
        endereco_proprio: Number(row[18]) === 1 ? 1 : 0
    };
}

function cadastroRoteiroToRow_(r, rev, atualizadoEm) {
    return [r.chave, r.nome, r.tipoResiduo, JSON.stringify(r.apelidos), r.editadoEm, r.origem, rev, atualizadoEm];
}

function parseApelidos_(value) {
    try {
        var parsed = JSON.parse(String(value || '[]'));
        return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch (_) {
        return [];
    }
}

function cadastroRowToRoteiro_(row) {
    return {
        chave: String(row[0]), nome: String(row[1]), tipoResiduo: String(row[2]),
        apelidos: parseApelidos_(row[3]), editadoEm: String(row[4]), origem: String(row[5]),
        rev: Number(row[6]) || 0, atualizadoEm: String(row[7] || '')
    };
}

function cadastroPontoToJson_(r) {
    return {
        id_rota: r.idRota, cliente: r.cliente, logradouro: r.logradouro, numero: r.numero,
        complemento: r.complemento, cep: r.cep, telefone1: r.telefone1, telefone2: r.telefone2,
        roteiro: r.roteiro, ordem: r.ordem, ativo: r.ativo, excluido: r.excluido,
        editado_em: r.editadoEm, origem: r.origem, inclusao: r.inclusao || null,
        pj_id: r.pj_id, endereco_proprio: r.endereco_proprio
    };
}

function cadastroRoteiroToJson_(r) {
    return {
        chave: r.chave, nome: r.nome, tipo_residuo: r.tipoResiduo, apelidos: r.apelidos,
        editado_em: r.editadoEm, origem: r.origem
    };
}

function getCadastroSheet_(name, headers) {
    var config = getConfig_();
    if (!config.spreadsheetId) throw new Error('SPREADSHEET_ID não configurado');
    var spreadsheet = SpreadsheetApp.openById(config.spreadsheetId);
    var sheet = spreadsheet.getSheetByName(name);
    if (!sheet) sheet = spreadsheet.insertSheet(name);
    if (sheet.getLastRow() === 0) {
        sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
        sheet.setFrozenRows(1);
        return sheet;
    }
    var header = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
    for (var i = 0; i < headers.length; i++) {
        if (name === CADASTRO_PONTOS_SHEET_NAME && i >= 16 && !header[i]) {
            sheet.getRange(1,i + 1).setValue(headers[i]); continue;
        }
        if (String(header[i]) !== headers[i]) throw new Error('Cabeçalho inválido na aba ' + name);
    }
    return sheet;
}

function readCadastroRows_(sheet, width) {
    var lastRow = sheet.getLastRow();
    return lastRow > 1 ? sheet.getRange(2, 1, lastRow - 1, width).getValues() : [];
}

// Grava o bloco inteiro de uma vez (uma chamada à planilha). O formato de
// texto ('@') é aplicado ANTES dos valores: assim CEP e telefones mantêm o zero
// à esquerda e nenhum valor é interpretado como fórmula.
function writeCadastroTable_(sheet, rows, width) {
    if (!rows.length) return;
    var range = sheet.getRange(2, 1, rows.length, width);
    range.setNumberFormat('@');
    range.setValues(rows);
}

// Recorta as páginas por Rev sem partir um grupo de mesma revisão ao meio.
// Devolve os registros e o cursor a usar como "since" na próxima chamada.
function paginateCadastroByRev_(records, limit) {
    records.sort(function (a, b) { return a.rev - b.rev; });
    if (records.length <= limit) return { records: records, hasMore: false, cursor: null };
    var cut = limit;
    var lastRev = records[cut - 1].rev;
    if (records[cut].rev === lastRev) {
        while (cut > 0 && records[cut - 1].rev === lastRev) cut--;
        if (cut === 0) {
            cut = limit;
            while (cut < records.length && records[cut].rev === lastRev) cut++;
        }
        return { records: records.slice(0, cut), hasMore: cut < records.length, cursor: cut < records.length ? records[cut - 1].rev : null };
    }
    return { records: records.slice(0, cut), hasMore: true, cursor: lastRev };
}

function cadastroSync_(body) {
    var authError = routeChangesAuthError_(body.token);
    if (authError) return jsonResponse_({ ok: false, error: authError });

    var pontosIn = body.pontos === undefined ? [] : body.pontos;
    var roteirosIn = body.roteiros === undefined ? [] : body.roteiros;
    if (!Array.isArray(pontosIn) || pontosIn.length > CADASTRO_MAX_PONTOS_POR_LOTE) {
        return jsonResponse_({ ok: false, error: 'O lote deve conter no máximo ' + CADASTRO_MAX_PONTOS_POR_LOTE + ' pontos' });
    }
    if (!Array.isArray(roteirosIn) || roteirosIn.length > CADASTRO_MAX_ROTEIROS_POR_LOTE) {
        return jsonResponse_({ ok: false, error: 'O lote deve conter no máximo ' + CADASTRO_MAX_ROTEIROS_POR_LOTE + ' roteiros' });
    }
    var since = Number(body.since === undefined ? 0 : body.since);
    if (!isFinite(since) || since < 0) return jsonResponse_({ ok: false, error: 'Parâmetro since inválido' });

    try {
        var nowMs = Date.now();
        var invalid = { pontos: [], roteiros: [], pontosMotivos: [] };
        function pontoInvalido(id, motivo) {
            invalid.pontos.push(id);
            invalid.pontosMotivos.push({id_rota:id,motivo:motivo});
        }
        var pontos = [];
        pontosIn.forEach(function (raw) {
            try { pontos.push(normalizeCadastroPonto_(raw, nowMs)); }
            catch (err) { pontoInvalido(String((raw && raw.id_rota) || ''), err.message); }
        });
        var roteiros = [];
        roteirosIn.forEach(function (raw) {
            try { roteiros.push(normalizeCadastroRoteiro_(raw, nowMs)); }
            catch (err) { invalid.roteiros.push(String((raw && raw.chave) || '')); }
        });

        var lock = LockService.getScriptLock();
        lock.waitLock(30000);
        try {
            var sheetP = getCadastroSheet_(CADASTRO_PONTOS_SHEET_NAME, CADASTRO_PONTOS_HEADERS);
            var novidadesWarning = null;
            var novidadesSs = SpreadsheetApp.openById(getConfig_().spreadsheetId);
            try { reconcileNovidades_(novidadesSs, novidadesSnapshot_(novidadesSs), new Date(nowMs).toISOString()); }
            catch (e) { novidadesWarning = e.message; }
            var sheetR = getCadastroSheet_(CADASTRO_ROTEIROS_SHEET_NAME, CADASTRO_ROTEIROS_HEADERS);
            var widthP = CADASTRO_PONTOS_HEADERS.length;
            var widthR = CADASTRO_ROTEIROS_HEADERS.length;
            var rowsP = readCadastroRows_(sheetP, widthP);
            var rowsR = readCadastroRows_(sheetR, widthR);

            var existingP = {};
            var orderP = [];
            rowsP.forEach(function (row) {
                var record = cadastroRowToPonto_(row);
                if (!record.idRota) return;
                if (!existingP[record.idRota]) orderP.push(record.idRota);
                existingP[record.idRota] = record;
            });
            var existingR = {};
            var orderR = [];
            rowsR.forEach(function (row) {
                var record = cadastroRowToRoteiro_(row);
                if (!record.chave) return;
                if (!existingR[record.chave]) orderR.push(record.chave);
                existingR[record.chave] = record;
            });

            var maxRev = 0;
            orderP.forEach(function (key) { maxRev = Math.max(maxRev, existingP[key].rev); });
            orderR.forEach(function (key) { maxRev = Math.max(maxRev, existingR[key].rev); });

            var migrado = cadastroMigrado_(), pjs;
            pontos = pontos.filter(function(p) {
                var old = existingP[p.idRota];
                if (p.pj_id === undefined) p.pj_id = old ? old.pj_id : '';
                if (p.endereco_proprio === undefined) {
                    p.endereco_proprio = old ? old.endereco_proprio : 0;
                    if (old && old.endereco_proprio) {
                        ['logradouro','numero','complemento','cep'].forEach(function(campo) { p[campo] = old[campo]; });
                    }
                }
                if (p.excluido) return true;
                if (migrado && !p.pj_id && (!old || old.excluido || old.pj_id || (p.ativo && !old.ativo))) {
                    pontoInvalido(p.idRota, 'Selecione uma PJ válida para a parada.');
                    return false;
                }
                if (p.pj_id && (p.ativo || !old || old.pj_id !== p.pj_id)) {
                    if (!pjs) pjs = new Map(lerArquivoClientes_().doc.pjs.map(function(pj) { return [pj.id,pj]; }));
                    var pj = pjs.get(p.pj_id);
                    if (!pj || (p.ativo && pj.ativo !== 1)) {
                        pontoInvalido(p.idRota, 'A PJ da parada precisa existir e estar ativa para uso.');
                        return false;
                    }
                    if (!p.cliente) p.cliente = pj.nome;
                }
                return true;
            });
            var mergedP = mergeCadastro_(existingP, pontos, function (r) { return r.idRota; }, cadastroPontoSignature_);
            Object.keys(mergedP.changed).forEach(function(key) {
                var old=existingP[key], next=mergedP.current[key];
                if (old && old.roteiro === next.roteiro && !next.inclusao) next.inclusao=old.inclusao;
            });
            var mergedR = mergeCadastro_(existingR, roteiros, function (r) { return r.chave; }, cadastroRoteiroSignature_);
            var wrote = mergedP.accepted.length > 0 || mergedR.accepted.length > 0;
            var rev = wrote ? maxRev + 1 : maxRev;

            if (wrote) {
                var agora = new Date(nowMs).toISOString();
                Object.keys(mergedP.changed).forEach(function (key) {
                    if (orderP.indexOf(key) === -1) orderP.push(key);
                    mergedP.current[key].rev = rev;
                });
                Object.keys(mergedR.changed).forEach(function (key) {
                    if (orderR.indexOf(key) === -1) orderR.push(key);
                    mergedR.current[key].rev = rev;
                });
                if (Object.keys(mergedP.changed).length) {
                    writeCadastroTable_(sheetP, orderP.map(function (key) {
                        var record = mergedP.current[key];
                        return cadastroPontoToRow_(record, record.rev, mergedP.changed[key] ? agora : (record.atualizadoEm || agora));
                    }), widthP);
                }
                if (Object.keys(mergedR.changed).length) {
                    writeCadastroTable_(sheetR, orderR.map(function (key) {
                        var record = mergedR.current[key];
                        return cadastroRoteiroToRow_(record, record.rev, mergedR.changed[key] ? agora : (record.atualizadoEm || agora));
                    }), widthR);
                }
            }

            try {
                var estadoNovidades = reconcileNovidades_(novidadesSs, novidadesSnapshot_(novidadesSs), new Date(nowMs).toISOString());
                estadoNovidades.forEach(function(i) { if (i.atual && mergedP.current[i.id_rota]) mergedP.current[i.id_rota].inclusao=i; });
                novidadesWarning = null;
            } catch(e) { novidadesWarning=e.message; }
            // Tudo que mudou depois de `since`, menos o que este próprio envio acabou de gravar.
            function pullRegistro(r) {
                return (r.rev > since || (migrado && since === 0 && body.incluirRevZero === true)) && !(wrote && r.rev === rev);
            }
            var pullP = orderP.map(function (key) { return mergedP.current[key]; }).filter(pullRegistro);
            var pullR = orderR.map(function (key) { return mergedR.current[key]; })
                .filter(pullRegistro);
            var page = paginateCadastroByRev_(pullP, CADASTRO_PULL_LIMIT);

            return jsonResponse_({
                ok: true,
                apiVersion: GAS_API_VERSION,
                cadastroMigrado: migrado,
                rev: rev,
                novidadesWarning: novidadesWarning,
                canonicos: mergedP.accepted.concat(mergedP.unchanged).map(function(key) { return cadastroPontoToJson_(mergedP.current[key]); }),
                hasMore: page.hasMore,
                cursor: page.cursor,
                pontos: page.records.map(cadastroPontoToJson_),
                roteiros: pullR.map(cadastroRoteiroToJson_),
                accepted: {
                    pontos: mergedP.accepted.concat(mergedP.unchanged),
                    roteiros: mergedR.accepted.concat(mergedR.unchanged)
                },
                // Edições rejeitadas por serem mais antigas: o dispositivo adota a versão do servidor.
                conflitos: {
                    pontos: mergedP.rejected.map(function (key) { return cadastroPontoToJson_(existingP[key]); }),
                    roteiros: mergedR.rejected.map(function (key) { return cadastroRoteiroToJson_(existingR[key]); })
                },
                invalid: invalid
            });
        } finally {
            lock.releaseLock();
        }
    } catch (err) {
        return jsonResponse_({ ok: false, error: err.message });
    }
}

// ===== Roteiros renomeados: nomes equivalentes nas consultas de coleta =====

// Nomes pelos quais um roteiro já foi chamado (chave original, nome atual e
// apelidos). A aba Coletas guarda o nome que o roteiro tinha na época da
// coleta; sem isso, renomear um roteiro zeraria "última coleta" e intercorrências.
function getRoteiroNomesEquivalentes_(ss, nome) {
    var alvo = String(nome || '').trim();
    var nomes = [alvo];
    try {
        var sheet = ss.getSheetByName(CADASTRO_ROTEIROS_SHEET_NAME);
        if (!sheet || sheet.getLastRow() < 2) return nomes;
        var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 4).getValues();
        values.forEach(function (row) {
            var grupo = [String(row[0]).trim(), String(row[1]).trim()]
                .concat(parseApelidos_(row[3]).map(function (item) { return item.trim(); }))
                .filter(function (item) { return item; });
            if (grupo.indexOf(alvo) === -1) return;
            grupo.forEach(function (item) { if (nomes.indexOf(item) === -1) nomes.push(item); });
        });
    } catch (_) { /* sem cadastro, vale só o nome pedido */ }
    return nomes;
}

function nameSet_(names) {
    var set = {};
    names.forEach(function (name) { set[name] = true; });
    return set;
}

// Sufixo da chave de cache: muda quando o conjunto de nomes muda (renomeação),
// invalidando respostas antigas sem esperar o TTL.
function nameSetCacheSuffix_(set) {
    var names = Object.keys(set).sort();
    if (names.length < 2) return '';
    var hash = 5381;
    var text = names.join('|');
    for (var i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
    return ':n' + names.length + 'h' + hash;
}


var clientesGrupos_ = { pj: 'pjs', pf: 'pfs', vinculo: 'vinculos' };

function cadastroMigrado_() {
    return PropertiesService.getScriptProperties().getProperty('CADASTRO_CLIENTES_MIGRADO') === 'true';
}

function lerArquivoClientes_() {
    var id = PropertiesService.getScriptProperties().getProperty('CADASTRO_CLIENTES_FILE_ID');
    if (!id) throw new Error('Arquivo de clientes não configurado.');
    var file = DriveApp.getFileById(id);
    var doc = JSON.parse(file.getBlob().getDataAsString('UTF-8'));
    if (!doc || doc.schemaVersion !== 1 || !Number.isSafeInteger(doc.rev) || doc.rev < 0 ||
        !['pjs','pfs','vinculos','recibos'].every(function(k){return Array.isArray(doc[k]);}))
        throw new Error('Formato do arquivo de clientes incompatível.');
    return {file:file,doc:doc};
}

function clientesSync_(body) {
    var auth = routeChangesAuthError_(body.token);
    if (auth) return jsonResponse_({ok:false,error:auth});
    var ops = body.operacoes || [];
    if (!Array.isArray(ops) || ops.length > 500) return jsonResponse_({ok:false,error:'Lote de clientes inválido.'});
    var lock = LockService.getScriptLock();
    try {
        lock.waitLock(30000);
        var arquivo = lerArquivoClientes_(), doc = arquivo.doc;
        var indices = {}, recibos = new Map(), bloqueados = new Set();
        Object.keys(clientesGrupos_).forEach(function(tipo) {
            var indice = new Map();
            doc[clientesGrupos_[tipo]].forEach(function(r,i) {
                if (!r || typeof r.id !== 'string' || !r.id || indice.has(r.id) ||
                    !Number.isSafeInteger(r.rev) || r.rev < 0 || [0,1].indexOf(r.ativo) < 0)
                    throw new Error('Registro inválido no arquivo de clientes.');
                if (typeof r.criado_em !== 'string' || !Number.isFinite(Date.parse(r.criado_em)) ||
                    typeof r.atualizado_em !== 'string' || !Number.isFinite(Date.parse(r.atualizado_em)) ||
                    (tipo !== 'vinculo' && (typeof r.nome !== 'string' || !r.nome.trim())))
                    throw new Error('Campos obrigatórios inválidos no arquivo de clientes.');
                indice.set(r.id,i);
            });
            indices[tipo] = indice;
        });
        doc.vinculos.forEach(function(v) {
            var pj = atual('pj',v.pj_id), pf = atual('pf',v.pf_id);
            if (!pj || !pf || (v.ativo && (!pj.ativo || !pf.ativo)))
                throw new Error('Referência inválida no arquivo de clientes.');
        });
        doc.recibos.forEach(function(r) {
            if (!r || typeof r.opId !== 'string' || recibos.has(r.opId)) throw new Error('Recibo inválido no arquivo.');
            recibos.set(r.opId,r);
        });
        var aceitas = [], conflitos = [], invalidas = [], alterado = false, pontosAtivos;
        function atual(tipo,id) { return doc[clientesGrupos_[tipo]][indices[tipo].get(id)] || null; }
        ops.forEach(function(op) {
            var key, remoto = null;
            try {
                if (!op || !Object.prototype.hasOwnProperty.call(clientesGrupos_,op.tipo) ||
                    typeof op.id !== 'string' || !op.id.trim() || typeof op.opId !== 'string' || !op.opId ||
                    !Number.isSafeInteger(op.revBase) || op.revBase < 0 || !op.dados || op.dados.id !== op.id)
                    throw new Error('Identificação da operação inválida.');
                key = op.tipo + '/' + op.id;
                remoto = atual(op.tipo,op.id);
                if (recibos.has(op.opId)) {
                    var recibo = recibos.get(op.opId);
                    if (recibo.tipo !== op.tipo || recibo.id !== op.id || recibo.revBase !== op.revBase)
                        throw new Error('Identificador de operação reutilizado.');
                    aceitas.push(op.opId); return;
                }
                if (bloqueados.has(key) || op.revBase !== (remoto ? remoto.rev : 0)) {
                    bloqueados.add(key);
                    conflitos.push({opId:op.opId,remoto:remoto}); return;
                }
                var r = {};
                var campos = op.tipo === 'vinculo' ? ['id','id_contato_origem','pj_id','pf_id','tipo_contato'] :
                    ['id','nome','tipo','endereco','logradouro','bairro','numero','complemento','cep','telefone1','telefone2']
                        .concat(op.tipo === 'pj' ? ['id_pj_origem','id_unico2','unidades'] : ['id_pf_origem']);
                campos.concat(['criado_em','atualizado_em']).forEach(function(campo) {
                    var valor = op.dados[campo];
                    if (valor === undefined || valor === null) return;
                    if (typeof valor !== 'string' && typeof valor !== 'number') throw new Error('Campo inválido: ' + campo);
                    r[campo] = String(valor);
                });
                r.ativo = op.dados.ativo;
                if ([0,1].indexOf(r.ativo) < 0) throw new Error('Situação inválida.');
                if (op.tipo === 'vinculo') {
                    var pj = atual('pj',r.pj_id), pf = atual('pf',r.pf_id);
                    if (!pj || !pf || (r.ativo && (!pj.ativo || !pf.ativo))) throw new Error('Vínculo exige PJ e PF existentes e ativas.');
                } else {
                    if (typeof r.nome !== 'string' || !r.nome.trim()) throw new Error('Nome obrigatório.');
                    if (!r.ativo && doc.vinculos.some(function(v){ return v.ativo && v[op.tipo + '_id'] === op.id; }))
                        throw new Error('Existem vínculos ativos.');
                    if (!r.ativo && op.tipo === 'pj') {
                        if (!pontosAtivos) {
                            try {
                                var sh = getCadastroSheet_(CADASTRO_PONTOS_SHEET_NAME,CADASTRO_PONTOS_HEADERS);
                                pontosAtivos = readCadastroRows_(sh,CADASTRO_PONTOS_HEADERS.length).map(cadastroRowToPonto_);
                            } catch (err) { throw {infraestrutura:true,message:err.message}; }
                        }
                        if (pontosAtivos.some(function(p){return p.ativo && !p.excluido && p.pj_id === op.id;}))
                            throw new Error('Existe ponto ativo associado à PJ.');
                    }
                }
                r.rev = op.revBase + 1;
                r.criado_em = (remoto && remoto.criado_em) || r.criado_em || new Date().toISOString();
                r.atualizado_em = r.atualizado_em || r.criado_em;
                if (!Number.isFinite(Date.parse(r.criado_em)) || !Number.isFinite(Date.parse(r.atualizado_em)))
                    throw new Error('Data do cadastro inválida.');
                var lista = doc[clientesGrupos_[op.tipo]], pos = indices[op.tipo].get(op.id);
                if (pos === undefined) { indices[op.tipo].set(op.id,lista.length); lista.push(r); } else lista[pos] = r;
                var reciboNovo = {opId:op.opId,tipo:op.tipo,id:op.id,revBase:op.revBase};
                recibos.set(op.opId,reciboNovo); doc.recibos.push(reciboNovo);
                doc.rev++; alterado = true; aceitas.push(op.opId);
            } catch (e) {
                if (e.infraestrutura) throw e;
                if (key) bloqueados.add(key);
                invalidas.push({opId:op && op.opId,motivo:e.message,remoto:remoto});
            }
        });
        if (alterado) arquivo.file.setContent(JSON.stringify(doc));
        return jsonResponse_({ok:true,clientesSync:true,rev:doc.rev,pjs:doc.pjs,pfs:doc.pfs,vinculos:doc.vinculos,
            aceitas:aceitas,conflitos:conflitos,invalidas:invalidas});
    } catch (e) {
        return jsonResponse_({ok:false,error:e.message});
    } finally { lock.releaseLock(); }
}
