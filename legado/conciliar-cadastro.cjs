const fs = require('node:fs');
const path = require('node:path');

const EPOCA = '1970-01-01T00:00:00.000Z';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const texto = value => String(value ?? '').trim();
const inativo = value => [true, -1, 1, '-1', '1'].includes(value);
const nomeChave = value => texto(value).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const basico = { ativo: 1, rev: 0, criado_em: EPOCA, atualizado_em: EPOCA };
const ordem = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function compararAbasLegadas(access, legado, relatar) {
    const pontosAtivos = [...(access.pontos ?? []), ...(Array.isArray(legado?.pontos) ? legado.pontos : [])]
        .filter(r => r && !inativo(r.Inativo));
    const referenciasAtivas = {
        pjs: new Set(pontosAtivos.map(p => texto(p.idPJ))),
        roteiros: new Set(pontosAtivos.map(p => texto(p.idRoteiro)))
    };
    let ausentes = 0;
    const essenciais = {
        pontos: ['idRota', 'idPJ', 'idRoteiro', 'Ordem', 'Inativo'],
        pjs: ['idPJ', 'idUnico2', 'Cliente', 'Número', 'Complemento', 'CEP', 'Telefone1', 'Telefone2'],
        roteiros: ['idRoteiro', 'Roteiro']
    };
    const colunas = {
        pontos: { idPJ: ['idPJ'], idRoteiro: ['idRoteiro'], Ordem: ['Ordem'], Inativo: ['Inativo'] },
        pjs: { Cliente: ['Cliente'], Telefone1: ['Telefone1', 'Telefone'], Telefone2: ['Telefone2', 'Telefone 2'],
            CEP: ['CEP'], Logradouro: ['Logradouro'], logradouro: ['Logradouro'], Número: ['Número'], Complemento: ['Complemento'], Inativo: ['Inativo'] },
        roteiros: { Roteiro: ['Roteiro'], 'Tipo de Resíduo': ['Tipo de Resíduo'] }
    };
    for (const [grupo, pk] of [['pontos', 'idRota'], ['pjs', 'idPJ'], ['roteiros', 'idRoteiro']]) {
        if (!Array.isArray(legado?.[grupo])) {
            relatar('retrato_legado_ausente', { grupo });
            ausentes++;
            continue;
        }
        const headers = Array.isArray(legado.cabecalhos?.[grupo]) ? legado.cabecalhos[grupo] : [];
        const faltantes = essenciais[grupo].filter(c => !headers.includes(c));
        if (faltantes.length) {
            relatar('retrato_legado_cabecalho_incompleto', { grupo, campos: faltantes });
            ausentes++;
            continue;
        }
        const verificaveis = headers.filter(c => essenciais[grupo].includes(c) || Object.hasOwn(colunas[grupo], c));
        const originais = new Map((access[grupo] ?? []).map(r => [texto(r[pk]), r]));
        const encontrados = new Set();
        for (const [indice, row] of legado[grupo].entries()) {
            if (grupo === 'pjs' && !texto(row?.idPJ) && texto(row?.idPF)) continue;
            const camposAusentes = verificaveis.filter(c => !Object.hasOwn(row ?? {}, c));
            if (camposAusentes.length) {
                relatar('retrato_legado_linha_incompleta', { grupo, linha: indice + 2, campos: camposAusentes });
                ausentes++;
                continue;
            }
            const id = texto(row[pk]);
            const original = originais.get(id);
            const detalhe = { grupo, id, linha: indice + 2, ...(grupo === 'pjs' ? { id_unico2: texto(row.idUnico2) } : {}) };
            if (!original || encontrados.has(id)) {
                relatar('registro_legado_sem_correspondencia_unica', { ...detalhe, impeditiva: true, chave_decisao: 'linha:' + detalhe.linha });
                continue;
            }
            encontrados.add(id);
            const campos = Object.entries(colunas[grupo]).filter(([campo, aliases]) => {
                if (!Object.hasOwn(row, campo)) return false;
                const valorAccess = aliases.map(c => original[c]).find(v => v !== undefined);
                if (campo === 'Inativo') return inativo(valorAccess) !== inativo(row[campo]);
                if (campo === 'Ordem') return Number(texto(valorAccess).replace(',', '.')) !== Number(texto(row[campo]).replace(',', '.'));
                return texto(valorAccess) !== texto(row[campo]);
            }).map(([campo]) => campo);
            if (campos.length) relatar('diferenca_abas_legadas', { ...detalhe, campos, impeditiva: true, chave_decisao: id });
        }
        for (const [id, original] of originais) {
            if (!encontrados.has(id)) relatar('registro_access_sem_linha_na_aba', {
                grupo, id, impeditiva: grupo === 'pontos' ? !inativo(original.Inativo) : referenciasAtivas[grupo].has(id), chave_decisao: id
            });
        }
    }
    // Espécie PF dentro de shtClientes: compara idPF contra tblPFisicas (nome em
    // "Nome", sem coluna Inativo) e aponta PF do Access ausentes da planilha.
    if (Array.isArray(legado?.pjs) && Array.isArray(legado.cabecalhos?.pjs)) {
        const colunasPF = {
            Cliente: ['Nome'], Telefone1: ['Telefone1', 'Telefone'], Telefone2: ['Telefone2', 'Telefone 2'],
            CEP: ['CEP'], Número: ['Número'], Complemento: ['Complemento']
        };
        const originais = new Map((access.pfs ?? []).map(r => [texto(r.idPF), r]));
        const encontrados = new Set();
        for (const [indice, row] of legado.pjs.entries()) {
            const idPF = texto(row?.idPF);
            if (texto(row?.idPJ) || !idPF) continue;
            const detalhe = { grupo: 'pfs', id: idPF, linha: indice + 2, id_unico2: texto(row.idUnico2) };
            const original = originais.get(idPF);
            if (!original || encontrados.has(idPF)) {
                relatar('registro_legado_sem_correspondencia_unica', { ...detalhe, impeditiva: true, chave_decisao: 'linha:' + detalhe.linha });
                continue;
            }
            encontrados.add(idPF);
            const campos = Object.entries(colunasPF).filter(([campo, aliases]) => {
                if (!Object.hasOwn(row, campo)) return false;
                const valorAccess = aliases.map(c => original[c]).find(v => v !== undefined);
                return texto(valorAccess) !== texto(row[campo]);
            }).map(([campo]) => campo);
            if (campos.length) relatar('diferenca_abas_legadas', { ...detalhe, campos, impeditiva: true, chave_decisao: idPF });
        }
        for (const [id] of originais) {
            if (!encontrados.has(id)) relatar('registro_access_sem_linha_na_aba', { grupo: 'pfs', id, impeditiva: false, chave_decisao: id });
        }
    }
    return ausentes;
}

function verificarDecisoesLegado(pendencias, confirmado, mapa, cadastro, carga) {
    const colunas = {
        pontos: { idPJ: 'pj_id', idRoteiro: 'roteiro', Ordem: 'ordem', Inativo: 'ativo' },
        pjs: { Cliente: 'nome', Telefone1: 'telefone1', Telefone2: 'telefone2', CEP: 'cep', Logradouro: 'logradouro',
            logradouro: 'logradouro', Número: 'numero', Complemento: 'complemento', Inativo: 'ativo' },
        pfs: { Cliente: 'nome', Telefone1: 'telefone1', Telefone2: 'telefone2', CEP: 'cep',
            Número: 'numero', Complemento: 'complemento' },
        roteiros: { Roteiro: 'nome', 'Tipo de Resíduo': 'tipo_residuo' }
    };
    const indices = {
        pontos: new Map(carga.pontos.map(p => [p.id_rota, p])),
        pjs: new Map(cadastro.pjs.map(p => [p.id, p])),
        pfs: new Map(cadastro.pfs.map(p => [p.id, p])),
        roteiros: new Map(carga.roteiros.map(r => [r.chave, r]))
    };
    const decisoes = { pontos: {}, pjs: {}, pfs: {}, roteiros: {} };
    let bloqueios = 0;
    for (const d of pendencias.filter(p => p.impeditiva)) {
        const grupo = confirmado.decisoesLegado?.[d.grupo];
        const decisao = Object.hasOwn(grupo ?? {}, d.chave_decisao) ? grupo[d.chave_decisao] : null;
        const porLegado = d.grupo === 'pontos' ? d.id : mapa[d.grupo][d.id];
        const id = d.codigo === 'registro_legado_sem_correspondencia_unica' ? texto(decisao?.id) || porLegado : porLegado;
        const registro = indices[d.grupo].get(id);
        const campos = decisao?.campos ? Object.keys(decisao.campos) : [];
        const obrigatorios = d.campos?.map(c => colunas[d.grupo][c]) ??
            (d.grupo === 'pontos' ? ['ativo'] : ['nome']);
        const camposValidados = campos.length > 0 && obrigatorios.every(c => campos.includes(c)) &&
            campos.every(c => Object.values(colunas[d.grupo]).includes(c) && registro?.[c] === decisao.campos[c]);
        const excluido = decisao?.excluir === true && (!registro || inativo(registro.excluido) || registro.ativo === 0);
        d.decisao_conferida = Boolean(texto(decisao?.justificativa) && (decisao.excluir === true ? excluido : camposValidados));
        if (d.decisao_conferida) {
            Object.defineProperty(decisoes[d.grupo], d.chave_decisao, { value: decisao, enumerable: true });
        } else {
            bloqueios++;
        }
    }
    mapa.decisoesLegado = decisoes;
    return bloqueios;
}

function verificarUuidsLegados(legado, mapa, cadastro, relatar, confirmado = {}) {
    if (!Array.isArray(legado?.pjs)) return 0;
    const entidadesCadastro = [...cadastro.pjs, ...cadastro.pfs];
    const cadastros = new Map(entidadesCadastro.map(p => [p.id, p]));
    const donos = new Map();
    const linhaPorUuid = new Map();
    function adicionar(m, chave, valor) {
        if (!m.has(chave)) m.set(chave, new Set());
        m.get(chave).add(valor);
    }
    for (const p of entidadesCadastro) {
        for (const id of [p.id, p.id_unico2]) {
            if (uuid.test(id ?? '')) adicionar(donos, id.toLowerCase(), p.id);
        }
    }
    // shtClientes combina PJ e PF: cada linha preserva o UUID contra o cadastro
    // da sua espécie (idPJ → pjs, senão idPF → pfs).
    const linhas = legado.pjs.flatMap((r, i) => {
        const id_unico2 = texto(r?.idUnico2);
        if (!uuid.test(id_unico2)) return [];
        const tipo = texto(r.idPJ) ? 'pjs' : (texto(r.idPF) ? 'pfs' : 'pjs');
        const id = texto(r.idPJ) || texto(r.idPF);
        const grupo = mapa.decisoesLegado[tipo] ?? {};
        const chave = 'linha:' + (i + 2);
        const decisao = Object.hasOwn(grupo, chave) ? grupo[chave] : null;
        // Exclusão deliberada (do confirmado) dispensa a preservação do UUID da linha,
        // pela chave da linha OU pela chave legada (idPJ/idPF). Cobre registros-lixo
        // (nome vazio no Access) cujo cliente permanece na planilha/app.
        const grupoConf = confirmado.decisoesLegado?.[tipo] ?? {};
        const excConf = (Object.hasOwn(grupoConf, chave) ? grupoConf[chave] : null) ?? (Object.hasOwn(grupoConf, id) ? grupoConf[id] : null);
        if (decisao?.excluir === true || (excConf?.excluir === true && texto(excConf.justificativa))) return [];
        const pj_id = texto(decisao?.id) || (Object.hasOwn(mapa[tipo], id) ? mapa[tipo][id] : '');
        adicionar(linhaPorUuid, id_unico2.toLowerCase(), id || chave);
        return [{ id, linha: i + 2, id_unico2, pj_id }];
    });
    let bloqueios = 0;
    for (const r of linhas) {
        const valor = r.id_unico2.toLowerCase();
        const proprietarios = donos.get(valor) ?? new Set();
        const conflito = linhaPorUuid.get(valor).size > 1 || [...proprietarios].some(id => id !== r.pj_id);
        if (!conflito && texto(cadastros.get(r.pj_id)?.id_unico2).toLowerCase() === valor) continue;
        relatar(conflito ? 'uuid_legado_conflitante' : 'uuid_legado_nao_preservado', { ...r, impeditiva: true });
        bloqueios++;
    }
    return bloqueios;
}

function conciliar(access, operacional = {}, confirmado = {}) {
    const pendencias = [];
    const relatar = (codigo, detalhes) => pendencias.push({ codigo, ...detalhes });
    const abasAusentes = compararAbasLegadas(access, operacional.legado, relatar);
    const mapa = { pjs: {}, pfs: {}, vinculos: {}, roteiros: {}, pontos: {} };
    const totais = {};
    function indexar(rows, campo, grupo) {
        const registros = new Map();
        for (const row of rows ?? []) {
            const id = texto(row[campo]);
            if (!id || registros.has(id)) throw new Error('Chave ausente ou repetida em ' + grupo);
            registros.set(id, row);
        }
        return new Map([...registros].sort(([a], [b]) => ordem(a, b)));
    }
    const ceps = indexar(access.ceps, 'CEP', 'ceps');
    const ruas = indexar(access.ruas, 'idRua', 'ruas');
    const tiposPJ = indexar(access.tiposPJ, 'idPJtipo', 'tiposPJ');
    const tiposPF = indexar(access.tiposPF, 'idPJtipo', 'tiposPF');
    function camposEndereco(row) {
        const cep = texto(row.CEP);
        const ref = ceps.get(cep);
        return {
            logradouro: texto(row.Logradouro || ref?.logradouro || ruas.get(texto(ref?.idRua))?.Logradouro),
            numero: texto(row['Número']),
            complemento: texto(row.Complemento),
            cep
        };
    }
    const enderecosPJ = new Map();
    function pessoa(row, grupo, idOrigem) {
        const endereco = camposEndereco(row);
        if (endereco.cep && !endereco.logradouro) relatar('cep_sem_logradouro', { grupo, idOrigem, cep: endereco.cep });
        const tipoId = texto(grupo === 'pjs' ? row.idClienteTipo : row['Tipo de Cliente']);
        const tipos = grupo === 'pjs' ? tiposPJ : tiposPF;
        if (tipoId && tipos.size && !tipos.has(tipoId)) relatar('tipo_sem_referencia', { grupo, idOrigem, tipoId });
        const nome = texto(row.Cliente ?? row.Nome);
        if (!nome) relatar('pessoa_sem_nome', { grupo, idOrigem });
        if (grupo === 'pjs') enderecosPJ.set(idOrigem, endereco);
        return {
            nome, tipo: texto(tipos.get(tipoId)?.['Tipo de PJ'] ?? tipoId),
            endereco: Object.values(endereco).filter(Boolean).join(', '),
            ...endereco,
            telefone1: texto(row.Telefone1 ?? row.Telefone),
            telefone2: texto(row.Telefone2 ?? row['Telefone 2']),
            ativo: inativo(row.Inativo) ? 0 : 1,
            ...(grupo === 'pjs' ? { unidades: texto(row['N° Unidades']) } : {})
        };
    }
    function entidades(grupo, chave, campoOrigem, prefixo, campos) {
        const fonte = indexar(access[grupo], chave, grupo);
        const existentes = indexar(operacional[grupo], 'id', grupo);
        const saida = new Map([...existentes].map(([id, item]) => [id, {
            ...basico, ...item, id,
            ...((grupo === 'pjs' || grupo === 'pfs') && uuid.test(id) ? { id_unico2: texto(item.id_unico2) || id } : {})
        }]));
        const alegados = new Map();
        const idsUsados = new Set();
        for (const [id, item] of existentes) {
            const legado = texto(item[campoOrigem]);
            if (!legado) continue;
            if (alegados.has(legado)) throw new Error('Mais de uma correspondência operacional em ' + grupo);
            alegados.set(legado, id);
        }
        let importados = 0;
        let pendentes = 0;
        for (const [legado, original] of fonte) {
            const explicitamente = texto(Object.hasOwn(confirmado[grupo] ?? {}, legado) ? confirmado[grupo][legado] : '');
            const alegado = alegados.get(legado);
            const id = explicitamente || alegado || prefixo + '-' + legado;
            if ((alegado && alegado !== id) || idsUsados.has(id) || (existentes.get(id)?.[campoOrigem] &&
                texto(existentes.get(id)[campoOrigem]) !== legado) || (!explicitamente && !alegado && existentes.has(id))) {
                throw new Error('Correspondências de IDs conflitantes em ' + grupo);
            }
            idsUsados.add(id);
            const dados = campos(original, legado);
            if (!dados || (!dados.nome && grupo !== 'vinculos' && !existentes.get(id)?.nome)) {
                pendentes++;
                continue;
            }
            const atual = existentes.get(id);
            if (atual) {
                const divergencias = Object.keys(dados).filter(c => Object.hasOwn(atual, c) && atual[c] !== dados[c]);
                if (divergencias.length) relatar('edicao_operacional_preservada', { grupo, id, legado, campos: divergencias });
            }
            Object.defineProperty(mapa[grupo], legado, { value: id, enumerable: true });
            saida.set(id, {
                ...basico, ...dados, ...atual, id, [campoOrigem]: legado,
                ...((grupo === 'pjs' || grupo === 'pfs') && uuid.test(id) ? { id_unico2: texto(atual?.id_unico2) || id } : {})
            });
            importados++;
        }
        totais[grupo] = { access: fonte.size, importados, pendentes, somenteOperacional: saida.size - importados };
        return saida;
    }

    // Um UUID novo só toma o lugar do ID legado com correspondência confirmada
    // ou com a chave legada já explícita no registro operacional.
    const pjs = entidades('pjs', 'idPJ', 'id_pj_origem', 'pj', (row, id) => pessoa(row, 'pjs', id));
    const pfs = entidades('pfs', 'idPF', 'id_pf_origem', 'pf', (row, id) => pessoa(row, 'pfs', id));
    for (const [id, pj] of pjs) {
        if (pj.id_pj_origem) continue;
        const candidatos = [...pjs.values()].filter(c => c.id_pj_origem && nomeChave(c.nome) === nomeChave(pj.nome));
        if (candidatos.length) relatar('nome_nao_confirma_pj', { id, candidatos: candidatos.map(c => c.id_pj_origem) });
    }
    let incompletos = 0;
    const vinculos = entidades('vinculos', 'idContato', 'id_contato_origem', 'contato', (row, id) => {
        const idPJ = texto(row.idPJ);
        const idPF = texto(row.idPF);
        const pj = pjs.get(mapa.pjs[idPJ]);
        const pf = pfs.get(mapa.pfs[idPF]);
        if (!pj || !pf) {
            const incompleto = !idPJ || !idPF;
            if (incompleto) incompletos++;
            relatar('vinculo_sem_pessoa', { id, idPJ, idPF, motivo: incompleto ? 'chave_ausente' : 'referencia_nao_importada' });
            return null;
        }
        return { pj_id: pj.id, pf_id: pf.id, tipo_contato: texto(row.TipoContato), ativo: pj.ativo && pf.ativo ? 1 : 0 };
    });
    for (const v of vinculos.values()) {
        const pj = pjs.get(v.pj_id);
        const pf = pfs.get(v.pf_id);
        if (!pj || !pf || (v.ativo && (!pj.ativo || !pf.ativo))) throw new Error('Vínculo operacional inválido.');
    }
    totais.vinculos.incompletos = incompletos;
    const repetidosPorPapel = new Map();
    for (const v of vinculos.values()) {
        const chave = JSON.stringify([v.pj_id, v.pf_id, v.tipo_contato ?? '']);
        const ids = repetidosPorPapel.get(chave) ?? [];
        ids.push(v.id);
        repetidosPorPapel.set(chave, ids);
    }
    for (const [chave, ids] of repetidosPorPapel) {
        if (ids.length < 2) continue;
        const [pj_id, pf_id, tipo_contato] = JSON.parse(chave);
        relatar('vinculos_repetidos', { pj_id, pf_id, tipo_contato, ids: ids.sort(ordem) });
    }
    const pjComContato = new Set((access.vinculos ?? []).map(v => texto(v.idPJ)));
    totais.pjs.telefoneSemVinculo = (access.pjs ?? []).filter(pj =>
        !pjComContato.has(texto(pj.idPJ)) &&
        (texto(pj.Telefone1 ?? pj.Telefone) || texto(pj.Telefone2 ?? pj['Telefone 2']))
    ).length;

    const roteiros = indexar(operacional.roteiros, 'chave', 'roteiros operacionais');
    const nomesOrigem = new Map();
    const chavesRoteiros = new Set();
    const roteirosAccess = indexar(access.roteiros, 'idRoteiro', 'roteiros');
    for (const [id, row] of roteirosAccess) {
        const nome = texto(row.Roteiro);
        if (!nome) {
            relatar('roteiro_sem_nome', { id });
            continue;
        }
        const existentes = [...roteiros.values()].filter(r => [r.chave, r.nome, ...(r.apelidos ?? [])].some(n => nomeChave(n) === nomeChave(nome)));
        const chave = texto(Object.hasOwn(confirmado.roteiros ?? {}, id) ? confirmado.roteiros[id] : '') ||
            (existentes.length === 1 ? existentes[0].chave : 'roteiro-' + id);
        if (chavesRoteiros.has(chave) || existentes.length > 1 && !confirmado.roteiros?.[id]) {
            relatar('roteiro_ambiguo', { id, candidatos: existentes.map(r => r.chave) });
            continue;
        }
        chavesRoteiros.add(chave);
        Object.defineProperty(mapa.roteiros, id, { value: chave, enumerable: true });
        if (!roteiros.has(chave)) roteiros.set(chave, { chave, nome, tipo_residuo: texto(row['Tipo de Resíduo']), editado_em: EPOCA, origem: 'ACCESS' });
        nomesOrigem.set(id, roteiros.get(chave).nome);
    }

    const indexPontosOperacionais = indexar(operacional.pontos, 'id_rota', 'pontos operacionais');
    const pontos = new Map(indexPontosOperacionais);
    const pontosAccess = indexar(access.pontos, 'idRota', 'pontos');
    const impedimentosCadastro = new Set();
    // Exclusão deliberada e justificada tira a parada do roteiro sem bloquear: a
    // identidade já está ausente/inativa (requisito da exclusão); o cliente ativo
    // permanece no cadastro por conta própria (entidades importa todos).
    const exclusaoAprovadaPonto = id_rota => {
        const d = confirmado.decisoesLegado?.pontos?.[texto(id_rota)];
        return Boolean(d && d.excluir === true && texto(d.justificativa));
    };
    let rotasImportadas = 0;
    for (const [id_rota, row] of pontosAccess) {
        const atual = pontos.get(id_rota);
        const legado = texto(row.idPJ);
        const pj_id = mapa.pjs[legado];
        const roteiro = nomesOrigem.get(texto(row.idRoteiro));
        const pj = pjs.get(pj_id);
        const endereco = enderecosPJ.get(legado);
        if (!pj || !roteiro) relatar('rota_sem_pj_ou_roteiro', { id_rota, idPJ: legado, idRoteiro: texto(row.idRoteiro) });
        if ((!pj || !roteiro) && !atual) {
            if (!inativo(row.Inativo) && !exclusaoAprovadaPonto(id_rota)) {
                impedimentosCadastro.add(id_rota);
                relatar('parada_ativa_omitida', { id_rota });
            }
            continue;
        }
        const divergente = atual && endereco && Object.keys(endereco).some(k => Object.hasOwn(atual, k) && texto(atual[k]) !== endereco[k]);
        if (divergente) relatar('endereco_operacional_preservado', { id_rota, pj_id });
        if (atual?.pj_id && pj_id && atual.pj_id !== pj_id) relatar('pj_operacional_preservada', { id_rota, pj_id, pj_operacional: atual.pj_id });
        pontos.set(id_rota, {
            id_rota, pj_id, roteiro, cliente: pj?.nome || '', ...endereco,
            telefone1: pj?.telefone1 || '', telefone2: pj?.telefone2 || '',
            ordem: Number(texto(row.Ordem).replace(',', '.')), ativo: inativo(row.Inativo) ? 0 : 1,
            excluido: 0, editado_em: EPOCA, origem: 'ACCESS', ...atual,
            pj_id: atual?.pj_id || pj_id,
            endereco_proprio: divergente && !atual?.pj_id ? 1 : atual?.endereco_proprio ?? (divergente ? 1 : 0)
        });
        rotasImportadas++;
    }
    totais.pontos = { access: pontosAccess.size, importados: rotasImportadas, pendentes: pontosAccess.size - rotasImportadas, somenteOperacional: pontos.size - rotasImportadas };
    totais.roteiros = { access: roteirosAccess.size, importados: chavesRoteiros.size, pendentes: roteirosAccess.size - chavesRoteiros.size, somenteOperacional: roteiros.size - chavesRoteiros.size };
    const comparar = (a, b) => ordem(JSON.stringify(a), JSON.stringify(b));
    const valores = (m, c) => [...m.values()].sort((a, b) => ordem(a[c], b[c]));
    const revisaoMaxima = (base, registros) => {
        const revisoes = [base ?? 0, ...registros.map(r => r.rev ?? 0)];
        if (revisoes.some(rev => !Number.isSafeInteger(rev) || rev < 0)) throw new Error('Revisão operacional inválida.');
        return revisoes.reduce((max, rev) => Math.max(max, rev), 0);
    };
    const novidades = [...(operacional.novidades ?? [])].sort((a, b) => ordem(a.inclusao_id, b.inclusao_id));
    const carga = {
        revisaoCadastroBase: revisaoMaxima(operacional.revisaoCadastroBase, [...pontos.values(), ...roteiros.values()]),
        revisaoNovidadesBase: revisaoMaxima(operacional.revisaoNovidadesBase, novidades),
        novidades,
        pontos: valores(pontos, 'id_rota').map(p => {
            const resultado = { editado_em: EPOCA, origem: 'APP', ...p, id_rota: texto(p.id_rota) };
            const idConfirmado = Object.hasOwn(confirmado.pontos ?? {}, resultado.id_rota) ? texto(confirmado.pontos[resultado.id_rota]) : '';
            if (idConfirmado) {
                if (!pjs.has(idConfirmado)) throw new Error('Correspondência de parada aponta para uma PJ ausente.');
                Object.defineProperty(mapa.pontos, resultado.id_rota, { value: idConfirmado, enumerable: true });
                const operacional = indexPontosOperacionais.get(resultado.id_rota);
                if (operacional?.pj_id && operacional.pj_id !== idConfirmado) {
                    relatar('pj_operacional_preservada', { id_rota: resultado.id_rota, pj_id: idConfirmado, pj_operacional: operacional.pj_id });
                } else {
                    resultado.pj_id = idConfirmado;
                    const pj = pjs.get(idConfirmado);
                    const difereDaPJ = operacional && !operacional.pj_id &&
                        ['logradouro', 'numero', 'complemento', 'cep'].some(campo =>
                            Object.hasOwn(operacional, campo) && texto(operacional[campo]) !== texto(pj[campo]));
                    if (difereDaPJ) {
                        resultado.endereco_proprio = 1;
                        if (!pontosAccess.has(resultado.id_rota)) relatar('endereco_operacional_preservado', { id_rota: resultado.id_rota, pj_id: idConfirmado });
                    }
                }
            }
            if (exclusaoAprovadaPonto(resultado.id_rota)) { resultado.excluido = 1; resultado.ativo = 0; return resultado; }
            const pj = pjs.get(resultado.pj_id);
            if (!pj || (!inativo(p.excluido) && ![0, '0', false].includes(p.ativo) && !pj.ativo)) {
                if (!inativo(p.excluido) || resultado.pj_id) impedimentosCadastro.add(resultado.id_rota);
                relatar('parada_sem_pj_valida', { id_rota: resultado.id_rota, pj_id: resultado.pj_id,
                    id_cliente: texto(p.id_cliente), motivo: pj ? 'pj_inativa' : 'pj_nao_identificada' });
            }
            if (!inativo(p.excluido) && ![...roteiros.values()].some(r => r.chave === p.roteiro || r.nome === p.roteiro || r.apelidos?.includes(p.roteiro))) {
                impedimentosCadastro.add(resultado.id_rota);
                relatar('parada_sem_roteiro', { id_rota: resultado.id_rota, roteiro: p.roteiro });
            }
            return resultado;
        }),
        roteiros: valores(roteiros, 'chave').map(r => ({ editado_em: EPOCA, origem: 'APP', ...r }))
    };
    const cadastro = {
        schemaVersion: 1, rev: Number(operacional.rev ?? 0), pjs: valores(pjs, 'id'), pfs: valores(pfs, 'id'),
        vinculos: valores(vinculos, 'id'), recibos: operacional.recibos ?? []
    };
    const bloqueiosLegado = abasAusentes + verificarDecisoesLegado(pendencias, confirmado, mapa, cadastro, carga) +
        verificarUuidsLegados(operacional.legado, mapa, cadastro, relatar, confirmado);
    const bloqueiosCadastro = impedimentosCadastro.size;
    carga.apta = bloqueiosLegado === 0 && bloqueiosCadastro === 0;
    return { cadastro, carga, mapa, relatorio: { apto: carga.apta, bloqueiosLegado, bloqueiosCadastro, totais, pendencias: pendencias.sort(comparar) } };
}

function destinoForaDoGit(nome) {
    const pasta = fs.realpathSync(path.dirname(nome));
    for (let dir = pasta; ; dir = path.dirname(dir)) {
        if (fs.existsSync(path.join(dir, '.git'))) throw new Error('Use uma pasta restrita fora de qualquer checkout.');
        if (path.dirname(dir) === dir) break;
    }
    return path.join(pasta, path.basename(nome));
}

function lerJson(nome) {
    return JSON.parse(fs.readFileSync(nome, 'utf8').replace(/^\uFEFF/, ''));
}

function executar(args) {
    const [access, operacional, confirmado, pasta] = args;
    if (args.length !== 4) throw new Error('Uso: node legado/conciliar-cadastro.cjs access.json operacional.json mapa.json|-- pasta-nova');
    const destino = destinoForaDoGit(pasta);
    const resultado = conciliar(lerJson(access), lerJson(operacional), confirmado === '--' ? {} : lerJson(confirmado));
    fs.mkdirSync(destino, { mode: 0o700 });
    for (const [nome, json] of Object.entries(resultado)) {
        fs.writeFileSync(path.join(destino, nome + '.json'), JSON.stringify(json, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    }
    const { apto, bloqueiosLegado, bloqueiosCadastro, totais } = resultado.relatorio;
    console.log(JSON.stringify({ apto, bloqueiosLegado, bloqueiosCadastro, totais }));
}

if (require.main === module) {
    try { executar(process.argv.slice(2)); }
    catch (err) {
        // Não reproduz erros de parse com fragmentos do JSON ou caminhos de origem.
        console.error(err instanceof SyntaxError ? 'JSON de entrada inválido.' : err.code ?
            'Não foi possível ler ou gravar os arquivos do lote.' : err.message);
        process.exitCode = 1;
    }
}
module.exports = { conciliar, destinoForaDoGit, lerJson };
