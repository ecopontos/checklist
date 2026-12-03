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
 * O cadastro de exemplo é gravado pelos mesmos caminhos que o app usa
 * (arquivo de clientes no Drive e cadastroSync_ nas abas CadastroRoteiros e
 * CadastroPontos). O script nunca sobrescreve dados: um cadastro que já tem
 * linhas é mantido como está, e ele se recusa a rodar numa planilha cuja aba
 * Coletas já tem registros (parece uma planilha em uso).
 */

var TESTE_PROP_AMBIENTE = 'AMBIENTE_TESTE';
var TESTE_COLETAS_HEADERS = ['ID Rota', 'Data', 'Cliente', 'Roteiro', 'Quantidade', 'Intercorrência',
    'Sincronizado Em', 'Sync ID'];
var TESTE_ARQUIVO_CLIENTES = 'cadastro-clientes.json';
var TESTE_ORIGEM = 'prepararTeste';

// Dados fictícios.
var TESTE_ROTEIROS = [
    { chave: 'sat01', nome: 'SAT01', tipo_residuo: 'Organicos' },
    { chave: 'sv01', nome: 'SV01', tipo_residuo: 'Vidro' }
];
var TESTE_PJS = [
    { id: 'pj-teste-101', nome: 'Padaria Teste', logradouro: 'Rua das Flores', numero: '10', complemento: '', cep: '88010000', telefone1: '48999990001', telefone2: '' },
    { id: 'pj-teste-102', nome: 'Restaurante Teste', logradouro: 'Avenida do Mar', numero: '250', complemento: 'Loja 2', cep: '88020000', telefone1: '48999990002', telefone2: '48999990003' },
    { id: 'pj-teste-103', nome: 'Mercado Teste', logradouro: 'Rua Central', numero: '77', complemento: '', cep: '01001000', telefone1: '48999990004', telefone2: '' },
    { id: 'pj-teste-104', nome: 'Bar Teste', logradouro: 'Travessa Sul', numero: '5', complemento: 'Fundos', cep: '88030000', telefone1: '', telefone2: '' },
    { id: 'pj-teste-105', nome: 'Escola Teste', logradouro: 'Rua da Escola', numero: '300', complemento: '', cep: '88040000', telefone1: '48999990005', telefone2: '' }
];
// A Padaria está em dois roteiros e a parada da Escola está inativa.
var TESTE_PARADAS = [
    { id_rota: 'TESTE-1', pj: 'pj-teste-101', roteiro: 'SAT01', ordem: 1, ativo: 1 },
    { id_rota: 'TESTE-2', pj: 'pj-teste-102', roteiro: 'SAT01', ordem: 2, ativo: 1 },
    { id_rota: 'TESTE-3', pj: 'pj-teste-103', roteiro: 'SAT01', ordem: 3, ativo: 1 },
    { id_rota: 'TESTE-4', pj: 'pj-teste-101', roteiro: 'SV01', ordem: 1, ativo: 1 },
    { id_rota: 'TESTE-5', pj: 'pj-teste-104', roteiro: 'SV01', ordem: 2, ativo: 1 },
    { id_rota: 'TESTE-6', pj: 'pj-teste-105', roteiro: 'SV01', ordem: 3, ativo: 0 }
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
    relatorio.push(escreverAbaTeste_(ss, COLETAS_SHEET_NAME, TESTE_COLETAS_HEADERS));

    // Abas que o próprio Code.gs sabe criar, para sair com o formato oficial.
    getAgendamentosSheet_();
    var pontosSheet = getCadastroSheet_(CADASTRO_PONTOS_SHEET_NAME, CADASTRO_PONTOS_HEADERS);
    getCadastroSheet_(CADASTRO_ROTEIROS_SHEET_NAME, CADASTRO_ROTEIROS_HEADERS);
    relatorio.push('Abas ' + AGENDAMENTOS_SHEET_NAME + ', ' + CADASTRO_PONTOS_SHEET_NAME + ' e ' +
        CADASTRO_ROTEIROS_SHEET_NAME + ': prontas.');

    var token = props.getProperty('ROUTE_CHANGES_TOKEN');
    if (!token) {
        token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 48);
        props.setProperty('ROUTE_CHANGES_TOKEN', token);
        relatorio.push('ROUTE_CHANGES_TOKEN gerado: ' + token + '  (cole este valor no campo de token do cadastro na tela Admin do app)');
    } else {
        relatorio.push('ROUTE_CHANGES_TOKEN: já configurado (mantido).');
    }

    garantirPastaTeste_(props, 'CHECKLISTS_FOLDER_ID', 'SATELITE teste - Checklists', relatorio);
    relatorio.push(garantirArquivoClientesTeste_(props, relatorio));

    if (pontosSheet.getLastRow() > 1) {
        relatorio.push('Cadastro de paradas: já tem dados, mantido como está.');
    } else {
        relatorio.push(carregarCadastroTeste_(token));
    }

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
    item('Propriedade CHECKLISTS_FOLDER_ID', props.getProperty('CHECKLISTS_FOLDER_ID'));
    item('Propriedade CADASTRO_CLIENTES_FILE_ID', props.getProperty('CADASTRO_CLIENTES_FILE_ID'));

    if (spreadsheetId) {
        var ss = SpreadsheetApp.openById(spreadsheetId);
        [[COLETAS_SHEET_NAME, TESTE_COLETAS_HEADERS], [CADASTRO_PONTOS_SHEET_NAME, CADASTRO_PONTOS_HEADERS],
            [CADASTRO_ROTEIROS_SHEET_NAME, CADASTRO_ROTEIROS_HEADERS]
        ].forEach(function (par) {
            var sheet = ss.getSheetByName(par[0]);
            if (!sheet || sheet.getLastRow() === 0) { item('Aba ' + par[0], false, 'não encontrada'); return; }
            var header = sheet.getRange(1, 1, 1, par[1].length).getValues()[0].map(String);
            item('Aba ' + par[0] + ' (cabeçalho)', header.join('|') === par[1].join('|'), header.join(', '));
        });
    }

    var status = JSON.parse(doGet({ parameter: { action: 'status' } }).getContent());
    item('API do GAS na versão 18 ou mais', status.apiVersion >= 18, 'apiVersion ' + status.apiVersion);
    var cadastro = JSON.parse(cadastroSync_({ token: token, since: 0, pontos: [], roteiros: [] }).getContent());
    item('cadastroSync responde com paradas', cadastro.ok && cadastro.pontos && cadastro.pontos.length > 0,
        cadastro.error || ((cadastro.pontos ? cadastro.pontos.length : 0) + ' paradas, rev ' + cadastro.rev));
    var clientes = { ok: false, detalhe: '' };
    try {
        var doc = lerArquivoClientes_().doc;
        clientes = { ok: doc.pjs.length > 0, detalhe: doc.pjs.length + ' PJ(s)' };
    } catch (err) {
        clientes.detalhe = String(err && err.message || err);
    }
    item('Arquivo de clientes legível', clientes.ok, clientes.detalhe);

    Logger.log(itens.map(function (i) { return (i.ok ? 'OK    ' : 'FALHA ') + i.item + (i.detalhe ? ' - ' + i.detalhe : ''); }).join('\n'));
    return itens;
}

// Cria a aba só com o cabeçalho, sem nunca sobrescrever dados.
function escreverAbaTeste_(ss, nome, headers) {
    var sheet = ss.getSheetByName(nome);
    if (sheet && sheet.getLastRow() > 1) return 'Aba ' + nome + ': já tem dados, mantida como está.';
    if (!sheet) sheet = ss.insertSheet(nome);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    return 'Aba ' + nome + ': criada (só o cabeçalho).';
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

// Cria o arquivo de clientes (PJs de exemplo) usado pelo clientesSync e pela
// validação das paradas. Um arquivo já configurado e legível é mantido.
function garantirArquivoClientesTeste_(props, relatorio) {
    if (props.getProperty('CADASTRO_CLIENTES_FILE_ID')) {
        try {
            lerArquivoClientes_();
            return 'CADASTRO_CLIENTES_FILE_ID: arquivo existente mantido.';
        } catch (err) {
            relatorio.push('CADASTRO_CLIENTES_FILE_ID aponta para um arquivo inacessível; criando outro.');
        }
    }
    var pasta = garantirPastaTeste_(props, 'TESTE_CADASTRO_FOLDER_ID', 'SATELITE teste - Cadastro', relatorio);
    var agora = new Date().toISOString();
    var doc = { schemaVersion: 1, rev: 0, pfs: [], vinculos: [], recibos: [],
        pjs: TESTE_PJS.map(function (pj) {
            return { id: pj.id, nome: pj.nome, logradouro: pj.logradouro, numero: pj.numero, complemento: pj.complemento,
                cep: pj.cep, telefone1: pj.telefone1, telefone2: pj.telefone2, ativo: 1, rev: 0, criado_em: agora, atualizado_em: agora };
        }) };
    var arquivo = pasta.createFile(Utilities.newBlob(JSON.stringify(doc), 'application/json', TESTE_ARQUIVO_CLIENTES));
    props.setProperty('CADASTRO_CLIENTES_FILE_ID', arquivo.getId());
    return 'CADASTRO_CLIENTES_FILE_ID: arquivo ' + TESTE_ARQUIVO_CLIENTES + ' criado com ' + TESTE_PJS.length + ' PJs de exemplo.';
}

// Grava roteiros e paradas de exemplo pelo mesmo caminho que o app usa.
function carregarCadastroTeste_(token) {
    var agora = new Date().toISOString();
    var pjs = {};
    TESTE_PJS.forEach(function (pj) { pjs[pj.id] = pj; });
    var resposta = JSON.parse(cadastroSync_({
        token: token, since: 0, origem: TESTE_ORIGEM,
        roteiros: TESTE_ROTEIROS.map(function (r) {
            return { chave: r.chave, nome: r.nome, tipo_residuo: r.tipo_residuo, apelidos: [], editado_em: agora, origem: TESTE_ORIGEM };
        }),
        pontos: TESTE_PARADAS.map(function (p) {
            var pj = pjs[p.pj];
            return { id_rota: p.id_rota, pj_id: pj.id, endereco_proprio: 0, cliente: pj.nome, logradouro: pj.logradouro,
                numero: pj.numero, complemento: pj.complemento, cep: pj.cep, telefone1: pj.telefone1, telefone2: pj.telefone2,
                roteiro: p.roteiro, ordem: p.ordem, ativo: p.ativo, excluido: 0, editado_em: agora, origem: TESTE_ORIGEM };
        })
    }).getContent());
    if (!resposta.ok) throw new Error('Falha ao gravar o cadastro de exemplo: ' + resposta.error);
    if (resposta.invalid.pontos.length || resposta.invalid.roteiros.length) {
        throw new Error('Cadastro de exemplo recusado: ' + JSON.stringify(resposta.invalid));
    }
    return 'Cadastro de exemplo: ' + resposta.accepted.roteiros.length + ' roteiro(s) e ' +
        resposta.accepted.pontos.length + ' parada(s) gravados.';
}
