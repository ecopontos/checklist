// Pipeline da migração Access → cadastro novo, escopo CHECKLIST.
//
// Junta, numa chamada só, o que foi feito à mão no piloto:
//   1. filtra os roteiros do checklist, incluindo os dois ESCOLA-ORGANICO;
//   2. gera o mapa de UUID legado (idPJ/idPF → idUnico2 da planilha);
//   3. concilia uma base (só mapa) e gera as decisões por política fixa;
//   4. concilia o lote final, que deve sair apto:true.
//
// A política das decisões (confirmada com o responsável no piloto):
//   - diferença de nome/campo de PJ/PF/roteiro  -> confirma o valor do Access (inócuo; idPJ é legado);
//   - registro só-Access ativo (rota/PJ)         -> inclui;
//   - registro só-planilha, uuid sem par, parada com PJ deletada/inativa -> exclui (cliente fica no cadastro);
//   - ponto de ordem 0 ou sem ordem ("para fora" do Access) -> fora do roteiro (cliente fica no cadastro).
//
// Uso:
//   node legado/migrar-checklist.cjs <pasta>   // <pasta> tem access.json e operacional.json; grava <pasta>/lote-final
//
// Gere access.json com legado/exportar-cadastro.ps1 e operacional.json com legado/retratar-operacao.cjs.

const fs = require('node:fs');
const path = require('node:path');
const { conciliar, destinoForaDoGit } = require('./conciliar-cadastro.cjs');

const CHECKLIST = /^(?:VN|SOBI|SAT|SV|ESCOLA-ORGANICO-[12]$)/i;
const texto = v => String(v ?? '').trim();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Sheet(coluna da aba) -> campo do cadastro, para as decisões de confirmação.
const COL_PESSOA = { Cliente: 'nome', Telefone1: 'telefone1', Telefone2: 'telefone2', CEP: 'cep', Logradouro: 'logradouro', 'Número': 'numero', Complemento: 'complemento', Inativo: 'ativo' };
const COL_PONTO = { idPJ: 'pj_id', idRoteiro: 'roteiro', Ordem: 'ordem', Inativo: 'ativo' };
const COL_ROTEIRO = { Roteiro: 'nome', 'Tipo de Resíduo': 'tipo_residuo' };

// Mantém só os roteiros de checklist e seus pontos; preserva TODOS os clientes
// (pjs/pfs/vínculos/shtClientes) e os dados de referência (ceps/ruas/tipos).
function filtrarChecklist(access, operacional) {
    const a = { ...access };
    const nomePorIdRoteiro = new Map((a.roteiros || []).map(r => [texto(r.idRoteiro), texto(r.Roteiro)]));
    const pontoEhChecklist = p => CHECKLIST.test(nomePorIdRoteiro.get(texto(p.idRoteiro)) || '');
    a.roteiros = (a.roteiros || []).filter(r => CHECKLIST.test(texto(r.Roteiro)));
    a.pontos = (a.pontos || []).filter(pontoEhChecklist);

    const o = { ...operacional };
    o.roteiros = (o.roteiros || []).filter(r => CHECKLIST.test(texto(r.chave)) || CHECKLIST.test(texto(r.nome)));
    o.pontos = (o.pontos || []).filter(p => CHECKLIST.test(texto(p.roteiro)));
    o.novidades = (o.novidades || []).filter(n => CHECKLIST.test(texto(n.roteiro_chave)));
    if (o.legado) {
        const legNome = new Map((o.legado.roteiros || []).map(r => [texto(r.idRoteiro), texto(r.Roteiro)]));
        o.legado = { ...o.legado };
        o.legado.roteiros = (o.legado.roteiros || []).filter(r => CHECKLIST.test(texto(r.Roteiro)));
        o.legado.pontos = (o.legado.pontos || []).filter(p => CHECKLIST.test(legNome.get(texto(p.idRoteiro)) || ''));
        // o.legado.pjs (shtClientes) fica integral: clientes não são filtrados por roteiro.
    }
    return { access: a, operacional: o };
}

// Mapa determinístico idPJ/idPF (legado) -> idUnico2 (UUID da planilha), a partir
// de shtClientes (operacional.legado.pjs), casando pela chave legada no Access.
// Pula duplicatas de chave ou de UUID (ambiguidade) — viram pendência no lote.
function gerarMapaUuid(access, operacional) {
    const accPJ = new Set((access.pjs || []).map(r => texto(r.idPJ)).filter(Boolean));
    const accPF = new Set((access.pfs || []).map(r => texto(r.idPF)).filter(Boolean));
    const sht = (operacional.legado && operacional.legado.pjs) || [];
    const nPJ = {}, nPF = {}, nUuid = {};
    for (const r of sht) {
        const idPJ = texto(r.idPJ), idPF = texto(r.idPF), u = texto(r.idUnico2).toLowerCase();
        if (idPJ) nPJ[idPJ] = (nPJ[idPJ] || 0) + 1;
        if (idPF) nPF[idPF] = (nPF[idPF] || 0) + 1;
        if (uuid.test(u)) nUuid[u] = (nUuid[u] || 0) + 1;
    }
    const pjs = {}, pfs = {};
    for (const r of sht) {
        const u = texto(r.idUnico2);
        if (!uuid.test(u) || nUuid[u.toLowerCase()] > 1) continue;
        const idPJ = texto(r.idPJ), idPF = texto(r.idPF);
        if (idPJ && accPJ.has(idPJ) && nPJ[idPJ] === 1) pjs[idPJ] = u;
        else if (idPF && accPF.has(idPF) && nPF[idPF] === 1) pfs[idPF] = u;
    }
    return { pjs, pfs };
}

// A partir de uma conciliação-base (só com o mapa de UUID), gera as decisões por
// política fixa. `access` é usado para o valor emitido de roteiros ambíguos.
function gerarDecisoes(base, access) {
    const rel = base.relatorio, carga = base.carga, cadastro = base.cadastro, mapa = base.mapa;
    const pontoById = new Map(carga.pontos.map(p => [String(p.id_rota), p]));
    const pjById = new Map(cadastro.pjs.map(p => [p.id, p]));
    const pfById = new Map(cadastro.pfs.map(p => [p.id, p]));
    const rotById = new Map(carga.roteiros.map(r => [r.chave, r]));
    const accRot = new Map((access.roteiros || []).map(r => [texto(r.idRoteiro), { nome: texto(r.Roteiro), tipo: texto(r['Tipo de Resíduo']) }]));

    const roteiros = {}; // desambiguação (confirmado.roteiros)
    const decis = { pontos: {}, pjs: {}, pfs: {}, roteiros: {} };
    const J = 'Migração checklist: decisão automática por política';

    for (const d of rel.pendencias.filter(p => p.impeditiva)) {
        const id = texto(d.id), chaveLin = d.chave_decisao || ('linha:' + d.linha);
        if (d.codigo === 'registro_access_sem_linha_na_aba' && d.grupo === 'pontos') {
            const r = pontoById.get(id);
            decis.pontos[id] = (r && r.ativo === 1) ? { campos: { ativo: 1 }, justificativa: J } : { excluir: true, justificativa: J };
        } else if (d.codigo === 'diferenca_abas_legadas' && d.grupo === 'pontos') {
            const r = pontoById.get(id), o = {};
            for (const c of (d.campos || [])) { const f = COL_PONTO[c]; if (f && r) o[f] = r[f]; }
            if (Object.keys(o).length) decis.pontos[id] = { campos: o, justificativa: J };
        } else if (d.codigo === 'registro_access_sem_linha_na_aba' && d.grupo === 'pjs') {
            const pj = pjById.get(mapa.pjs[id]);
            if (pj && pj.nome) decis.pjs[id] = { campos: { nome: pj.nome }, justificativa: J };
        } else if (d.grupo === 'roteiros') {
            const reg = rotById.get(mapa.roteiros[id]);
            const campos = (d.campos && d.campos.length) ? d.campos : ['Roteiro'];
            const o = {};
            if (reg) { for (const c of campos) { const f = COL_ROTEIRO[c]; if (f) o[f] = reg[f]; } }
            else { // roteiro ambíguo/não mapeado -> desambigua p/ chave única e confirma o valor do Access
                roteiros[id] = 'roteiro-' + id;
                const acc = accRot.get(id) || { nome: '', tipo: '' };
                for (const c of campos) { if (c === 'Roteiro') o.nome = acc.nome; else if (c === 'Tipo de Resíduo') o.tipo_residuo = acc.tipo; }
            }
            if (Object.keys(o).length) decis.roteiros[id] = { campos: o, justificativa: J };
        } else if (d.codigo === 'diferenca_abas_legadas' && (d.grupo === 'pjs' || d.grupo === 'pfs')) {
            const reg = (d.grupo === 'pjs' ? pjById : pfById).get(mapa[d.grupo][id]), o = {};
            if (reg) for (const c of (d.campos || [])) { const f = COL_PESSOA[c]; if (f) o[f] = reg[f]; }
            decis[d.grupo][Object.keys(o).length ? id : chaveLin] = Object.keys(o).length
                ? { campos: o, justificativa: J } : { excluir: true, justificativa: J };
        } else if (!d.grupo) {
            // uuid_legado_nao_preservado: sem grupo nem chave_decisao -> exclui a LINHA nos dois buckets.
            for (const g of ['pjs', 'pfs']) decis[g][chaveLin] = { excluir: true, justificativa: J };
        } else {
            // registro_legado_sem_correspondencia_unica (pontos/pjs) -> exclui pela chave da linha.
            decis[d.grupo][chaveLin] = { excluir: true, justificativa: J };
        }
    }

    // Parada ativa com PJ deletada/inativa -> fora do roteiro (cliente permanece no cadastro).
    for (const e of rel.pendencias) {
        if (['parada_ativa_omitida', 'parada_sem_pj_valida', 'rota_sem_pj_ou_roteiro'].includes(e.codigo)) {
            const idRota = texto(e.id_rota);
            if (idRota) decis.pontos[idRota] = { excluir: true, justificativa: J };
        }
    }
    // "Para fora" do Access (Ordem 0 ou em branco): sai do roteiro, cliente fica no cadastro.
    for (const p of carga.pontos) {
        if (Number(p.ordem) === 0 && !p.excluido) decis.pontos[String(p.id_rota)] = { excluir: true, justificativa: J + ' (ordem 0 / para fora)' };
    }
    return { roteiros, decisoesLegado: decis };
}

// Orquestra a pipeline inteira em memória e devolve o lote final conciliado.
function migrar(access, operacional) {
    const filtrado = filtrarChecklist(access, operacional);
    const mapaUuid = gerarMapaUuid(filtrado.access, filtrado.operacional);
    const base = conciliar(filtrado.access, filtrado.operacional, mapaUuid);
    const { roteiros, decisoesLegado } = gerarDecisoes(base, filtrado.access);
    const confirmado = { pjs: mapaUuid.pjs, pfs: mapaUuid.pfs, roteiros, decisoesLegado };
    return conciliar(filtrado.access, filtrado.operacional, confirmado);
}

function lerJson(arquivo) {
    return JSON.parse(fs.readFileSync(arquivo, 'utf8').replace(/^﻿/, ''));
}

function executar(args) {
    const [pasta] = args;
    if (args.length !== 1) throw new Error('Uso: node legado/migrar-checklist.cjs <pasta com access.json e operacional.json>');
    const access = lerJson(path.join(pasta, 'access.json'));
    const operacional = lerJson(path.join(pasta, 'operacional.json'));
    const destino = destinoForaDoGit(path.join(pasta, 'lote-final'));
    const { cadastro, carga, mapa, relatorio } = migrar(access, operacional);
    fs.mkdirSync(destino, { mode: 0o700 });
    for (const [nome, json] of Object.entries({ cadastro, carga, mapa, relatorio })) {
        fs.writeFileSync(path.join(destino, nome + '.json'), JSON.stringify(json, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    }
    const ativos = carga.pontos.filter(p => !p.excluido && (p.ativo === 1 || p.ativo === '1')).length;
    console.log(JSON.stringify({ apto: relatorio.apto, bloqueiosLegado: relatorio.bloqueiosLegado, bloqueiosCadastro: relatorio.bloqueiosCadastro,
        pjs: cadastro.pjs.length, pfs: cadastro.pfs.length, vinculos: cadastro.vinculos.length, roteiros: carga.roteiros.length, pontosAtivos: ativos }));
}

if (require.main === module) {
    try { executar(process.argv.slice(2)); }
    catch (err) {
        console.error(err instanceof SyntaxError ? 'JSON de entrada inválido.' : err.message);
        process.exitCode = 1;
    }
}

module.exports = { filtrarChecklist, gerarMapaUuid, gerarDecisoes, migrar, CHECKLIST };
