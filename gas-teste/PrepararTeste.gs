/**
 * Preparação de uma cópia de TESTE do backend do SATELITE.
 *
 * NÃO publique este arquivo no projeto de produção (por isso ele fica fora da
 * pasta gas/, que é a enviada pelo workflow "Publicar GAS"). Cole-o, junto com
 * gas/Code.gs, no projeto Apps Script da SUA planilha de teste.
 *
 * Uso (detalhes em gas-teste/README.md):
 *   1. Em "Propriedades do script", crie SPREADSHEET_ID (id da planilha de
 *      teste) e AMBIENTE_TESTE = sim.
 *   2. Execute prepararTeste() uma vez e autorize o acesso a Planilhas e Drive.
 *   3. Execute verificarTeste() para conferir o resultado.
 *
 * O script nunca sobrescreve dados: uma aba que já tem linhas de dados é
 * mantida como está, e ele se recusa a rodar numa planilha cuja aba Coletas já
 * tem registros (parece uma planilha em uso).
 */

var TESTE_PROP_AMBIENTE = 'AMBIENTE_TESTE';
var TESTE_CSV_COLUNAS = ['Fonte', 'idRota', 'Inativo', 'Ordem', 'Roteiro', 'Cliente', 'logradouro',
    'Número', 'CEP', 'Complemento', 'Telefone1', 'Telefone2', 'TipoResiduo', 'idCliente'];
var TESTE_COLETAS_HEADERS = ['ID Rota', 'Data', 'Cliente', 'Roteiro', 'Quantidade', 'Intercorrência',
    'Sincronizado Em', 'Sync ID'];

// Tabelas espelhando as do Access (cabeçalhos exatos que o Code.gs procura).
var TESTE_TBL_ROTEIROS_HEADERS = ['idRoteiro', 'Roteiro'];
var TESTE_SHT_CLIENTES_HEADERS = ['idPJ', 'idUnico2', 'Cliente', 'Número', 'Complemento', 'CEP', 'Telefone1', 'Telefone2'];
var TESTE_TBL_ROTAS_HEADERS = ['idRota', 'idPJ', 'idRoteiro', 'Ordem', 'Inativo'];

// Dados fictícios.
var TESTE_ROTEIROS = [
    { id: 1, nome: 'SAT01', tipo: 'Organicos' },
    { id: 2, nome: 'SV01', tipo: 'Vidro' }
];
var TESTE_CLIENTES = [
    { idPJ: 101, nome: 'Padaria Teste', logradouro: 'Rua das Flores', numero: '10', complemento: '', cep: '88010000', tel1: '48999990001', tel2: '' },
    { idPJ: 102, nome: 'Restaurante Teste', logradouro: 'Avenida do Mar', numero: '250', complemento: 'Loja 2', cep: '88020000', tel1: '48999990002', tel2: '48999990003' },
    { idPJ: 103, nome: 'Mercado Teste', logradouro: 'Rua Central', numero: '77', complemento: '', cep: '01001000', tel1: '48999990004', tel2: '' },
    { idPJ: 104, nome: 'Bar Teste', logradouro: 'Travessa Sul', numero: '5', complemento: 'Fundos', cep: '88030000', tel1: '', tel2: '' },
    { idPJ: 105, nome: 'Escola Teste', logradouro: 'Rua da Escola', numero: '300', complemento: '', cep: '88040000', tel1: '48999990005', tel2: '' }
];
// idRota, cliente (idPJ), roteiro (idRoteiro), ordem, inativo. O cliente 101
// está em dois roteiros (como no Access) e o 105 está inativo.
var TESTE_ROTAS = [
    { idRota: 1, idPJ: 101, idRoteiro: 1, ordem: 1, inativo: false },
    { idRota: 2, idPJ: 102, idRoteiro: 1, ordem: 2, inativo: false },
    { idRota: 3, idPJ: 103, idRoteiro: 1, ordem: 3, inativo: false },
    { idRota: 4, idPJ: 101, idRoteiro: 2, ordem: 1, inativo: false },
    { idRota: 5, idPJ: 104, idRoteiro: 2, ordem: 2, inativo: false },
    { idRota: 6, idPJ: 105, idRoteiro: 2, ordem: 3, inativo: true }
];

function prepararTeste() {
    var props = PropertiesService.getScriptProperties();
    if (props.getProperty(TESTE_PROP_AMBIENTE) !== 'sim') {
        throw new Error('Defina a propriedade do script ' + TESTE_PROP_AMBIENTE + ' = sim para confirmar que este é um projeto de TESTE.');
    }
    var spreadsheetId = props.getProperty('SPREADSHEET_ID');
    if (!spreadsheetId) throw new Error('Defina a propriedade do script SPREADSHEET_ID com o id da planilha de teste.');

    var ss = SpreadsheetApp.openById(spreadsheetId);
    var coletas = ss.getSheetByName(COLETAS_SHEET_NAME);
    if (coletas && coletas.getLastRow() > 1) {
        throw new Error('A aba Coletas desta planilha já tem registros: ela parece estar em uso. Use uma planilha nova.');
    }

    var relatorio = [];
    var ids = {};
    TESTE_CLIENTES.forEach(function (cliente) { ids[cliente.idPJ] = Utilities.getUuid(); });

    relatorio.push(escreverAbaTeste_(ss, 'tblRoteiros', TESTE_TBL_ROTEIROS_HEADERS,
        TESTE_ROTEIROS.map(function (r) { return [r.id, r.nome]; }), []));
    relatorio.push(escreverAbaTeste_(ss, 'shtClientes', TESTE_SHT_CLIENTES_HEADERS,
        TESTE_CLIENTES.map(function (c) {
            return [c.idPJ, ids[c.idPJ], c.nome, c.numero, c.complemento, c.cep, c.tel1, c.tel2];
        }), [4, 6, 7, 8]));
    relatorio.push(escreverAbaTeste_(ss, 'tblRotas', TESTE_TBL_ROTAS_HEADERS,
        TESTE_ROTAS.map(function (r) { return [r.idRota, r.idPJ, r.idRoteiro, r.ordem, r.inativo]; }), []));
    relatorio.push(escreverAbaTeste_(ss, COLETAS_SHEET_NAME, TESTE_COLETAS_HEADERS, [], []));

    // Abas que o próprio Code.gs sabe criar, para sair com o formato oficial.
    getRouteChangesSheet_();
    getClientChangesSheet_();
    getAgendamentosSheet_();
    getCadastroSheet_(CADASTRO_PONTOS_SHEET_NAME, CADASTRO_PONTOS_HEADERS);
    getCadastroSheet_(CADASTRO_ROTEIROS_SHEET_NAME, CADASTRO_ROTEIROS_HEADERS);
    relatorio.push('Abas AlteracoesRoteiros, AlteracoesClientes, ' + AGENDAMENTOS_SHEET_NAME + ', ' +
        CADASTRO_PONTOS_SHEET_NAME + ' e ' + CADASTRO_ROTEIROS_SHEET_NAME + ': prontas.');

    if (!props.getProperty('ROUTE_CHANGES_TOKEN')) {
        var token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 48);
        props.setProperty('ROUTE_CHANGES_TOKEN', token);
        relatorio.push('ROUTE_CHANGES_TOKEN gerado: ' + token + '  (cole este valor no campo de token da tela Admin do app)');
    } else {
        relatorio.push('ROUTE_CHANGES_TOKEN: já configurado (mantido).');
    }

    var pastaCsv = garantirPastaTeste_(props, 'DRIVE_FOLDER_ID', 'SATELITE teste - CSV', relatorio);
    garantirPastaTeste_(props, 'CHECKLISTS_FOLDER_ID', 'SATELITE teste - Checklists', relatorio);
    relatorio.push(criarCsvTeste_(pastaCsv, ids));

    relatorio.push('Pronto. Próximos passos: implante como Web App (Executar como: Eu; Acesso: Qualquer pessoa), ' +
        'copie a URL /exec para a tela Admin do app e rode verificarTeste().');
    Logger.log(relatorio.join('\n'));
    return relatorio;
}

// Confere a cópia de teste sem alterar dados (só garante as abas do cadastro).
function verificarTeste() {
    var props = PropertiesService.getScriptProperties();
    var itens = [];
    function item(nome, ok, detalhe) { itens.push({ item: nome, ok: Boolean(ok), detalhe: detalhe || '' }); }

    var spreadsheetId = props.getProperty('SPREADSHEET_ID');
    item('Propriedade SPREADSHEET_ID', spreadsheetId);
    var token = props.getProperty('ROUTE_CHANGES_TOKEN') || '';
    item('Propriedade ROUTE_CHANGES_TOKEN (mín. 32 caracteres)', /^[A-Za-z0-9_-]{32,}$/.test(token));
    item('Propriedade DRIVE_FOLDER_ID', props.getProperty('DRIVE_FOLDER_ID'));
    item('Propriedade CHECKLISTS_FOLDER_ID', props.getProperty('CHECKLISTS_FOLDER_ID'));

    if (spreadsheetId) {
        var ss = SpreadsheetApp.openById(spreadsheetId);
        [['tblRoteiros', TESTE_TBL_ROTEIROS_HEADERS], ['shtClientes', TESTE_SHT_CLIENTES_HEADERS],
            ['tblRotas', TESTE_TBL_ROTAS_HEADERS], [COLETAS_SHEET_NAME, TESTE_COLETAS_HEADERS]
        ].forEach(function (par) {
            var sheet = ss.getSheetByName(par[0]);
            if (!sheet || sheet.getLastRow() === 0) { item('Aba ' + par[0], false, 'não encontrada'); return; }
            var header = sheet.getRange(1, 1, 1, par[1].length).getValues()[0].map(String);
            item('Aba ' + par[0] + ' (cabeçalho)', header.join('|') === par[1].join('|'), header.join(', '));
        });
    }

    var status = JSON.parse(doGet({ parameter: { action: 'status' } }).getContent());
    item('API do GAS na versão 14 ou mais', status.apiVersion >= 14, 'apiVersion ' + status.apiVersion);
    var cadastro = JSON.parse(cadastroSync_({ token: token, since: 0, pontos: [], roteiros: [] }).getContent());
    item('cadastroSync responde', cadastro.ok, cadastro.error || ('rev ' + cadastro.rev));
    var planilha = JSON.parse(doGet({ parameter: {} }).getContent());
    item('Leitura de roteiros pelas abas', planilha.ok && planilha.counts && planilha.counts.pontos > 0,
        planilha.error || ((planilha.counts ? planilha.counts.pontos : 0) + ' pontos'));
    var csv = JSON.parse(doGet({ parameter: { action: 'roteirosCsv' } }).getContent());
    item('Leitura do CSV no Drive', csv.ok, csv.error || csv.modifiedTime);

    Logger.log(itens.map(function (i) { return (i.ok ? 'OK    ' : 'FALHA ') + i.item + (i.detalhe ? ' - ' + i.detalhe : ''); }).join('\n'));
    return itens;
}

// Cria a aba com cabeçalho e linhas de exemplo, sem nunca sobrescrever dados.
// colunasTexto: colunas (base 1) gravadas como texto, para manter zeros à esquerda.
function escreverAbaTeste_(ss, nome, headers, linhas, colunasTexto) {
    var sheet = ss.getSheetByName(nome);
    if (sheet && sheet.getLastRow() > 1) return 'Aba ' + nome + ': já tem dados, mantida como está.';
    if (!sheet) sheet = ss.insertSheet(nome);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    if (linhas.length) {
        colunasTexto.forEach(function (coluna) {
            sheet.getRange(2, coluna, linhas.length, 1).setNumberFormat('@');
        });
        sheet.getRange(2, 1, linhas.length, headers.length).setValues(linhas);
    }
    return 'Aba ' + nome + ': criada' + (linhas.length ? ' com ' + linhas.length + ' linha(s) de exemplo.' : ' (só o cabeçalho).');
}

function garantirPastaTeste_(props, chave, nome, relatorio) {
    var id = props.getProperty(chave);
    if (id) {
        try {
            var existente = DriveApp.getFolderById(id);
            relatorio.push(chave + ': pasta existente mantida.');
            return existente;
        } catch (err) {
            relatorio.push(chave + ' aponta para uma pasta inacessível; criando outra.');
        }
    }
    var pasta = DriveApp.createFolder(nome);
    props.setProperty(chave, pasta.getId());
    relatorio.push(chave + ': pasta "' + nome + '" criada no seu Drive.');
    return pasta;
}

// Gera o cstExportaCheckList.csv de exemplo (mesmo formato que o app importa e exporta).
function criarCsvTeste_(pasta, idsCliente) {
    if (pasta.getFilesByName(CSV_FILE_NAME).hasNext()) {
        return 'CSV ' + CSV_FILE_NAME + ': já existe na pasta, mantido.';
    }
    function campo(valor) {
        var texto = String(valor === null || valor === undefined ? '' : valor);
        return /[;"\r\n]/.test(texto) ? '"' + texto.replace(/"/g, '""') + '"' : texto;
    }
    var linhas = [TESTE_CSV_COLUNAS.join(';')];
    TESTE_ROTAS.forEach(function (rota) {
        var cliente = TESTE_CLIENTES.filter(function (c) { return c.idPJ === rota.idPJ; })[0];
        var roteiro = TESTE_ROTEIROS.filter(function (r) { return r.id === rota.idRoteiro; })[0];
        linhas.push([roteiro.nome + '-' + rota.ordem, rota.idRota, rota.inativo ? 1 : 0,
            rota.ordem.toFixed(2).replace('.', ','), roteiro.nome, cliente.nome, cliente.logradouro,
            cliente.numero, cliente.cep, cliente.complemento, cliente.tel1, cliente.tel2, roteiro.tipo,
            idsCliente[cliente.idPJ]].map(campo).join(';'));
    });
    pasta.createFile(Utilities.newBlob(linhas.join('\r\n'), 'text/csv', CSV_FILE_NAME));
    return 'CSV ' + CSV_FILE_NAME + ': criado na pasta com ' + TESTE_ROTAS.length + ' pontos de exemplo.';
}

/** Carrega uma cópia do lote em uma planilha de ensaio vazia. */
function carregarPilotoCadastro() {
    var inicio = Date.now();
    var props = PropertiesService.getScriptProperties();
    var ssId = props.getProperty('SPREADSHEET_ID');
    if (props.getProperty(TESTE_PROP_AMBIENTE) !== 'sim' || !ssId || ssId !== props.getProperty('PILOTO_PLANILHA_ID')) {
        throw new Error('Confirme o ID da planilha isolada em PILOTO_PLANILHA_ID.');
    }
    var fonteId = props.getProperty('PILOTO_CADASTRO_ORIGEM_ID');
    var cargaId = props.getProperty('PILOTO_CARGA_ORIGEM_ID');
    if (!fonteId || !cargaId || fonteId === cargaId) throw new Error('Informe os dois arquivos privados do lote.');
    var cursor = props.getProperty('PILOTO_CURSOR_MAXIMO');
    if (!/^\d+$/.test(cursor || '') || !Number.isSafeInteger(Number(cursor))) throw new Error('Informe PILOTO_CURSOR_MAXIMO.');
    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
        if (props.getProperty('CADASTRO_CLIENTES_FILE_ID') || cadastroMigrado_()) {
            throw new Error('Use um projeto de ensaio sem cadastro configurado ou ativado.');
        }
        var ss = SpreadsheetApp.openById(ssId);
        var estado = JSON.parse(props.getProperty('PILOTO_CARGA_PENDENTE') || 'null');
        [COLETAS_SHEET_NAME, CADASTRO_PONTOS_SHEET_NAME, CADASTRO_ROTEIROS_SHEET_NAME, 'NovidadesRoteiros'].forEach(function (nome) {
            var aba = ss.getSheetByName(nome);
            if (aba && aba.getLastRow() > 1 && (!estado || nome === COLETAS_SHEET_NAME)) throw new Error('Use um cadastro de ensaio vazio.');
        });

        var fonte = DriveApp.getFileById(fonteId);
        var conteudo = fonte.getBlob().getDataAsString('UTF-8');
        var doc = JSON.parse(conteudo);
        var textoCarga = DriveApp.getFileById(cargaId).getBlob().getDataAsString('UTF-8');
        var carga = JSON.parse(textoCarga);
        if (carga.apta !== true) throw new Error('Lote com divergências pendentes. Confira o relatório restrito.');
        var assinatura = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, JSON.stringify([ssId, fonteId, cargaId, cursor, conteudo, textoCarga])).join(',');
        if (estado && assinatura !== estado.assinatura) throw new Error('Use os arquivos e as propriedades originais para retomar a carga.');
        var tempoCarga = estado ? estado.tempoCarga : inicio;
        var leituraMs = Date.now() - inicio;
        if (doc.schemaVersion !== 1 || !Number.isSafeInteger(doc.rev) || doc.rev < 0 ||
            !['pjs', 'pfs', 'vinculos', 'recibos'].every(function (k) { return Array.isArray(doc[k]); }) ||
            !Array.isArray(carga.pontos) || !Array.isArray(carga.roteiros)) {
            throw new Error('Lote incompatível com o cadastro.');
        }
        function indexar(registros, campo, validar) {
            var mapa = new Map();
            registros.forEach(function (r) {
                if (!r || typeof r[campo] !== 'string' || !r[campo] || mapa.has(r[campo]) || (validar && !validar(r))) {
                    throw new Error('Registro inválido ou duplicado no lote.');
                }
                mapa.set(r[campo], r);
            });
            return mapa;
        }
        function entidadeValida(r) {
            return [0, 1].indexOf(r.ativo) >= 0 && Number.isSafeInteger(r.rev) && r.rev >= 0 &&
                Number.isFinite(Date.parse(r.criado_em)) && Number.isFinite(Date.parse(r.atualizado_em));
        }
        function pessoaValida(r) { return entidadeValida(r) && typeof r.nome === 'string' && r.nome.trim(); }
        var pjs = indexar(doc.pjs, 'id', pessoaValida);
        var pfs = indexar(doc.pfs, 'id', pessoaValida);
        indexar(doc.recibos, 'opId');
        indexar(doc.vinculos, 'id', function (v) {
            var pj = pjs.get(v.pj_id), pf = pfs.get(v.pf_id);
            return entidadeValida(v) && pj && pf && (!v.ativo || (pj.ativo && pf.ativo));
        });
        function revisaoBase(valores, tamanho) {
            if (valores.some(function (r) { return !Number.isSafeInteger(r) || r < 0; })) throw new Error('Revisão de origem inválida.');
            var base = valores.reduce(function (max, r) { return Math.max(max, r); }, 0);
            if (!Number.isSafeInteger(base + tamanho)) throw new Error('Revisão de origem excede o limite.');
            return base;
        }
        var roteiros = carga.roteiros.map(function (r) { return normalizeCadastroRoteiro_(r, tempoCarga); });
        indexar(roteiros, 'chave');
        var nomes = new Map();
        roteiros.forEach(function (r) {
            [r.chave, r.nome].concat(r.apelidos).forEach(function (n) {
                nomes.set(n, !nomes.has(n) || nomes.get(n) === r.chave ? r.chave : null);
            });
        });
        var historico = carga.novidades || [];
        var revNovidades = revisaoBase([carga.revisaoNovidadesBase === undefined ? 0 : carga.revisaoNovidadesBase].concat(historico.map(function (i) {
            return i.rev === undefined ? 0 : i.rev;
        })), 1) + 1;
        function normalizarEpisodio(raw, id, chave, atual) {
            var inc = normalizeInclusaoCadastro_(Object.assign({}, raw, { roteiro_chave: chave }), id, chave, tempoCarga);
            inc.atual = atual;
            inc.rev = revNovidades;
            if (raw.atendimento) {
                var data = String(raw.atendimento.data || '');
                var sync = cadastroText_(raw.atendimento.sync_id, 255, 'Sync ID');
                if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || !Number.isFinite(Date.parse(data)) || !sync) throw new Error('Atendimento inválido no histórico.');
                inc.atendimento = { data: data, sync_id: sync };
            }
            return inc;
        }
        indexar(historico, 'inclusao_id');
        var episodios = new Map(), atuais = new Map();
        historico.forEach(function (i) {
            if (!/^[A-Za-z0-9._-]{1,64}$/.test(i.id_rota || '') || !i.roteiro_chave) throw new Error('Identidade inválida no histórico.');
            var inc = normalizarEpisodio(i, i.id_rota, nomes.get(i.roteiro_chave) || i.roteiro_chave, Boolean(i.atual));
            if (inc.atual && atuais.has(inc.id_rota)) throw new Error('Mais de um episódio atual na mesma parada.');
            if (inc.atual) atuais.set(inc.id_rota, inc);
            episodios.set(inc.inclusao_id, inc);
        });
        var pontos = carga.pontos.map(function (raw) {
            var p = normalizeCadastroPonto_(Object.assign({}, raw, { inclusao: null }), tempoCarga);
            p.pj_id = p.pj_id || '';
            p.endereco_proprio = p.endereco_proprio || 0;
            var pj = pjs.get(p.pj_id), chave = nomes.get(p.roteiro);
            if ((p.pj_id && !pj) || (!p.excluido && (!pj || (p.ativo && !pj.ativo) || !chave))) {
                throw new Error('Parada com referência pendente. Revise o relatório do lote.');
            }
            var anterior = atuais.get(p.idRota);
            if (raw.inclusao) {
                var i = raw.inclusao;
                if ((nomes.get(i.roteiro_chave) || i.roteiro_chave) !== (chave || p.roteiro)) throw new Error('Roteiro da inclusão não corresponde à parada.');
                var existente = episodios.get(i.inclusao_id);
                if (existente && (existente.id_rota !== p.idRota || existente.roteiro_chave !== (chave || p.roteiro))) {
                    throw new Error('Identidade de inclusão duplicada.');
                }
                p.inclusao = existente || normalizarEpisodio(i, p.idRota, chave || p.roteiro, !p.excluido);
            } else if (!p.excluido) {
                p.inclusao = anterior && anterior.roteiro_chave === chave ? anterior :
                    normalizarEpisodio({ inclusao_id: 'baseline:' + p.idRota, id_rota: p.idRota, baseline: true }, p.idRota, chave, true);
                if (p.inclusao !== anterior && episodios.has(p.inclusao.inclusao_id)) throw new Error('Conflito com episódio de referência já usado.');
            }
            if (anterior && anterior !== p.inclusao && !p.excluido) anterior.atual = false;
            if (p.inclusao) {
                if (!p.excluido) p.inclusao.atual = true;
                episodios.set(p.inclusao.inclusao_id, p.inclusao);
            }
            return p;
        });
        indexar(pontos, 'idRota');
        var revInicial = revisaoBase([Number(cursor), carga.revisaoCadastroBase === undefined ? 0 : carga.revisaoCadastroBase].concat(
            carga.pontos.concat(carga.roteiros).map(function (r) { return r.rev === undefined ? 0 : r.rev; })
        ), pontos.length + roteiros.length);
        function literal(linha) {
            return linha.map(function (v) { return typeof v === 'string' && v.charAt(0) === '=' ? "'" + v : v; });
        }
        function gravar(nome, headers, linhas) {
            var existente = ss.getSheetByName(nome);
            if (existente && existente.getMaxColumns() < headers.length) {
                var colunas = existente.getMaxColumns();
                existente.insertColumnsAfter(colunas, headers.length - colunas);
            }
            var aba = getCadastroSheet_(nome, headers);
            if (aba.getMaxRows() < linhas.length + 1) aba.insertRowsAfter(aba.getMaxRows(), linhas.length + 1 - aba.getMaxRows());
            writeCadastroTable_(aba, linhas.map(literal), headers.length);
        }
        var bytes = fonte.getSize();
        var gravacaoInicio = Date.now();
        if (!estado) {
            estado = { assinatura: assinatura, tempoCarga: tempoCarga, copiaId: fonte.makeCopy('SATELITE ensaio - cadastro de clientes').getId() };
            props.setProperty('PILOTO_CARGA_PENDENTE', JSON.stringify(estado));
        }
        var gravacaoMs = Date.now() - gravacaoInicio;
        if (DriveApp.getFileById(estado.copiaId).getBlob().getDataAsString('UTF-8') !== conteudo) {
            throw new Error('A cópia de cadastro do piloto foi alterada durante a carga.');
        }
        var agora = new Date(tempoCarga).toISOString();
        gravar(CADASTRO_ROTEIROS_SHEET_NAME, CADASTRO_ROTEIROS_HEADERS,
            roteiros.map(function (r, i) { return cadastroRoteiroToRow_(r, revInicial + i + 1, agora); }));
        gravar(CADASTRO_PONTOS_SHEET_NAME, CADASTRO_PONTOS_HEADERS,
            pontos.map(function (p, i) { return cadastroPontoToRow_(p, revInicial + roteiros.length + i + 1, agora); }));
        gravar('NovidadesRoteiros', NOVIDADES_HEADERS, Array.from(episodios.values()).map(function (i) {
            return [i.inclusao_id, i.id_rota, i.roteiro_chave, i.incluido_em || '', i.baseline ? 1 : 0, i.atual ? 1 : 0,
                i.atendimento ? i.atendimento.data : '', i.atendimento ? i.atendimento.sync_id : '', i.rev];
        }));
        SpreadsheetApp.flush();
        props.setProperties({
            CADASTRO_CLIENTES_FILE_ID: estado.copiaId, CADASTRO_CLIENTES_MIGRADO: 'true', NOVIDADES_BASELINE_V1: agora
        });
        var resumo = {
            pjs: pjs.size, pfs: pfs.size, vinculos: doc.vinculos.length, pontos: pontos.length, roteiros: roteiros.length,
            bytes: bytes, leituraMs: leituraMs, copiaDriveMs: gravacaoMs, cargaTotalMs: Date.now() - inicio
        };
        Logger.log(JSON.stringify(resumo));
        return resumo;
    } finally { lock.releaseLock(); }
}

/** Exporta o retrato das abas de uma cópia isolada, sem editar a planilha. */
function retratarAbasPiloto() {
    var props = PropertiesService.getScriptProperties();
    var id = props.getProperty('SPREADSHEET_ID');
    var pastaId = props.getProperty('PILOTO_PASTA_RETRATO_ID');
    if (props.getProperty(TESTE_PROP_AMBIENTE) !== 'sim' || !id || id !== props.getProperty('PILOTO_PLANILHA_ID') || !pastaId) {
        throw new Error('Confirme o ID da cópia da planilha e a pasta privada de retratos.');
    }
    var ss = SpreadsheetApp.openById(id);
    function ler(nome, width, mapear) {
        var aba = ss.getSheetByName(nome);
        return aba ? readCadastroRows_(aba, width).map(mapear) : [];
    }
    var pontos = ler(CADASTRO_PONTOS_SHEET_NAME, CADASTRO_PONTOS_HEADERS.length, function (linha) {
        var p = cadastroRowToPonto_(linha);
        return {
            id_rota: p.idRota, pj_id: p.pj_id, cliente: p.cliente, roteiro: p.roteiro,
            logradouro: p.logradouro, numero: p.numero, complemento: p.complemento, cep: p.cep,
            telefone1: p.telefone1, telefone2: p.telefone2, ordem: p.ordem, ativo: p.ativo, excluido: p.excluido,
            endereco_proprio: p.endereco_proprio, editado_em: p.editadoEm, origem: p.origem, rev: p.rev, inclusao: p.inclusao
        };
    });
    var roteiros = ler(CADASTRO_ROTEIROS_SHEET_NAME, CADASTRO_ROTEIROS_HEADERS.length, function (linha) {
        var r = cadastroRowToRoteiro_(linha);
        return { chave: r.chave, nome: r.nome, tipo_residuo: r.tipoResiduo, apelidos: r.apelidos,
            editado_em: r.editadoEm, origem: r.origem, rev: r.rev };
    });
    function lerLegado(nome) {
        var aba = ss.getSheetByName(nome);
        if (!aba) throw new Error('A cópia da planilha precisa das três abas legadas.');
        var valores = aba.getDataRange().getValues();
        var headers = valores.shift().map(function (campo) { return String(campo || '').trim(); });
        return { cabecalhos: headers, linhas: valores.map(function (linhas) {
            var obj = Object.create(null);
            headers.forEach(function (campo, i) { if (campo) obj[campo] = linhas[i]; });
            return obj;
        }) };
    }
    var legado = { cabecalhos: {} };
    var nomesLegados = { pontos: 'tblRotas', pjs: 'shtClientes', roteiros: 'tblRoteiros' };
    Object.keys(nomesLegados).forEach(function (grupo) {
        var tabela = lerLegado(nomesLegados[grupo]);
        legado.cabecalhos[grupo] = tabela.cabecalhos;
        legado[grupo] = tabela.linhas;
    });
    var novidades = novidadesRead_(ss);
    function revisao(registros) { return registros.reduce(function (max, r) { return Math.max(max, r.rev); }, 0); }
    var retrato = {
        pontos: pontos, roteiros: roteiros, novidades: novidades, legado: legado,
        revisaoCadastroBase: revisao(pontos.concat(roteiros)), revisaoNovidadesBase: revisao(novidades)
    };
    if (props.getProperty('CADASTRO_CLIENTES_FILE_ID')) {
        var doc = lerArquivoClientes_().doc;
        ['pjs', 'pfs', 'vinculos', 'rev', 'recibos'].forEach(function (k) { retrato[k] = doc[k]; });
    }
    var pasta = DriveApp.getFolderById(pastaId);
    var nome = 'abas-compartilhadas.json';
    if (pasta.getFilesByName(nome).hasNext()) throw new Error('Use uma pasta privada nova para este retrato.');
    pasta.createFile(Utilities.newBlob(JSON.stringify(retrato), 'application/json', nome));
    Logger.log(JSON.stringify({ pontos: pontos.length, roteiros: roteiros.length, novidades: novidades.length }));
}
