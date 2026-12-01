const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { destinoForaDoGit, lerJson } = require('./conciliar-cadastro.cjs');
const EPOCA = '1970-01-01T00:00:00.000Z';

function retratarBanco(db, revisaoCadastroBase) {
    const tabelas = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
    const ler = (tabela, ordem) => tabelas.has(tabela) ?
        db.prepare('SELECT * FROM ' + tabela + ' ORDER BY ' + ordem).all() : [];
    if (!tabelas.has('clientes') || !tabelas.has('roteiros')) throw new Error('Backup do app incompatível.');
    const cursorBackup = tabelas.has('cadastro_sync_cursor')
        ? (db.prepare('SELECT MAX(revisao) AS revisao FROM cadastro_sync_cursor').get().revisao ?? 0)
        : null;
    const cursorInformado = Number.isSafeInteger(revisaoCadastroBase) && revisaoCadastroBase >= 0
        ? revisaoCadastroBase : null;
    if (cursorBackup === null && cursorInformado === null) {
        throw new Error('Informe o cursor de cadastro do perfil do qual o banco foi exportado.');
    }
    const revisaoBase = Math.max(cursorBackup ?? 0, cursorInformado ?? 0);
    const aliases = ler('roteiro_alias', 'nome_origem');
    const porId = new Map(ler('roteiros', 'id').map(r => [r.id, r.chave || r.nome]));
    const roteiros = ler('roteiros', 'nome').map(r => ({
        chave: porId.get(r.id), nome: r.nome, tipo_residuo: r.tipo_residuo ?? '',
        apelidos: aliases.filter(a => a.roteiro_id === r.id).map(a => a.nome_origem),
        editado_em: r.editado_em || EPOCA, origem: 'APP'
    }));
    const ponteiros = new Set(ler('roteiro_inclusao_atual', 'id_rota').map(r => r.inclusao_id));
    const novidades = ler('roteiro_inclusoes', 'inclusao_id').map(i => ({
        inclusao_id: i.inclusao_id, id_rota: i.id_rota, roteiro_chave: i.roteiro_chave,
        incluido_em: i.incluido_em, baseline: Boolean(i.baseline), atual: ponteiros.has(i.inclusao_id), rev: i.rev,
        atendimento: i.atendimento_data ? { data: i.atendimento_data, sync_id: i.atendimento_sync_id } : null
    }));
    const atuais = new Map(novidades.filter(i => i.atual).map(i => [i.id_rota, i]));
    const camposPonto = ['id_rota', 'id_cliente', 'pj_id', 'cliente', 'logradouro', 'numero', 'complemento',
        'cep', 'telefone1', 'telefone2', 'ordem', 'ativo', 'endereco_proprio'];
    const pontos = new Map(ler('clientes', 'id_rota').map(p => [p.id_rota, {
        ...Object.fromEntries(camposPonto.filter(k => p[k] !== undefined).map(k => [k, p[k]])),
        roteiro: porId.get(p.roteiro_id), excluido: 0, editado_em: p.editado_em || EPOCA,
        origem: 'APP', inclusao: atuais.get(p.id_rota) ?? null
    }]));
    for (const lapide of ler('cliente_excluido', 'id_rota')) {
        const ponto = pontos.get(lapide.id_rota);
        if (ponto && Date.parse(ponto.editado_em) > Date.parse(lapide.excluido_em)) continue;
        pontos.set(lapide.id_rota, {
            ...ponto, id_rota: lapide.id_rota, excluido: 1, ativo: 0, editado_em: lapide.excluido_em, origem: 'APP'
        });
    }
    const revisaoNovidadesBase = [...novidades, ...ler('novidades_revisoes', 'roteiro_chave')]
        .reduce((max, r) => Math.max(max, r.rev || 0), 0);
    return {
        revisaoCadastroBase: revisaoBase, revisaoNovidadesBase,
        pjs: ler('cadastro_pj', 'id'), pfs: ler('cadastro_pf', 'id'), vinculos: ler('cadastro_vinculo', 'id'),
        pontos: [...pontos.values()].sort((a, b) => a.id_rota < b.id_rota ? -1 : a.id_rota > b.id_rota ? 1 : 0),
        roteiros, novidades
    };
}

function agregarRetratos(local, compartilhado) {
    const resultado = { ...local, ...compartilhado };
    for (const campo of ['revisaoCadastroBase', 'revisaoNovidadesBase']) {
        resultado[campo] = Math.max(local[campo] ?? 0, compartilhado[campo] ?? 0);
    }
    for (const [campo, id, data] of [
        ['pontos', 'id_rota', 'editado_em'], ['roteiros', 'chave', 'editado_em'],
        ['pjs', 'id', 'atualizado_em'], ['pfs', 'id', 'atualizado_em'], ['vinculos', 'id', 'atualizado_em'],
        ['novidades', 'inclusao_id', 'rev']
    ]) {
        const mapa = new Map(local[campo].map(r => [r[id], r]));
        for (const remoto of compartilhado[campo] ?? []) {
            const anterior = mapa.get(remoto[id]);
            const compare = data === 'rev' ? Number : Date.parse;
            if (!anterior || compare(remoto[data]) >= compare(anterior[data])) {
                mapa.set(remoto[id], { ...anterior, ...remoto });
            }
        }
        resultado[campo] = [...mapa.values()];
    }
    const atuaisPorPonto = new Map(resultado.novidades.filter(i => i.atual).map(i => [i.id_rota, i]));
    for (const i of compartilhado.novidades ?? []) {
        if (i.atual) atuaisPorPonto.set(i.id_rota, i);
    }
    resultado.novidades = resultado.novidades.map(i => ({
        ...i, atual: i.inclusao_id === atuaisPorPonto.get(i.id_rota)?.inclusao_id
    }));
    return resultado;
}

function executar([backup, cursor, destino, compartilhado]) {
    if (!backup || !/^\d+$/.test(cursor ?? '') || !destino) {
        throw new Error('Uso: node legado/retratar-operacao.cjs backup.db cursor arquivo-novo.json [abas-compartilhadas.json]');
    }
    const saida = destinoForaDoGit(destino);
    const db = new DatabaseSync(backup, { readOnly: true });
    try {
        const local = retratarBanco(db, Number(cursor));
        const resultado = compartilhado ? agregarRetratos(local, lerJson(compartilhado)) : local;
        fs.writeFileSync(saida, JSON.stringify(resultado, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        console.log(JSON.stringify({ pontos: resultado.pontos.length, roteiros: resultado.roteiros.length, novidades: resultado.novidades.length }));
    } finally { db.close(); }
}

if (require.main === module) {
    try { executar(process.argv.slice(2)); }
    catch (_) {
        console.error('Falha ao extrair o retrato. Verifique backup.db, cursor e destino novo fora de qualquer checkout.');
        process.exitCode = 1;
    }
}
module.exports = { retratarBanco, agregarRetratos };
