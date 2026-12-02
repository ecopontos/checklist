const test = require('node:test');
const assert = require('node:assert/strict');
const { conciliar } = require('../legado/conciliar-cadastro.cjs');

const uuid = '12345678-1234-4123-8123-123456789abc';
const access = {
    pjs: [{ idPJ: 1, Cliente: 'Nome igual', Telefone1: '0001', Logradouro: 'Rua antiga' },
        { idPJ: 2, Cliente: 'Nome igual' }, { idPJ: 3, Cliente: 'Outro', Telefone2: '0002' }],
    pfs: [{ idPF: 11, Nome: 'Contato A' }, { idPF: 12, Nome: 'Contato B' }],
    vinculos: [{ idContato: 11, idPJ: 1, idPF: 11, TipoContato: 'Operação' },
        { idContato: 12, idPJ: 1, idPF: 12, TipoContato: 'Financeiro' }, { idContato: 13, idPJ: 2 }],
    roteiros: [{ idRoteiro: 1, Roteiro: 'SAT01' }],
    pontos: [{ idRota: 8, idPJ: 1, idRoteiro: 1, Ordem: 2 }, { idRota: 9, idPJ: 2, idRoteiro: 1, Ordem: 3 }]
};
const cabecalhosLegados = {
    pontos: ['idRota', 'idPJ', 'idRoteiro', 'Ordem', 'Inativo'],
    pjs: ['idPJ', 'idUnico2', 'Cliente', 'Número', 'Complemento', 'CEP', 'Telefone1', 'Telefone2'],
    roteiros: ['idRoteiro', 'Roteiro']
};
const operacional = {
    pjs: [{ id: uuid, nome: 'Nome igual', telefone1: '' }],
    pontos: [{ id_rota: '8', logradouro: 'Rua operacional', endereco_proprio: 0, excluido: 1, ordem: 1, roteiro: 'SAT01' },
        { id_rota: 'APP-1', pj_id: uuid, cliente: 'Nome igual', roteiro: 'SAT01', ordem: 4 }]
};
test('concilia pelo identificador confirmado, preserva edições e repete o resultado', () => {
    const mapa = { pjs: { 1: uuid } };
    const migracao = conciliar(access, operacional, mapa);
    assert.deepEqual(conciliar(access, operacional, migracao.mapa), migracao);
    assert.equal(migracao.cadastro.pjs.length, 3);
    assert.equal(migracao.cadastro.pjs.find(p => p.id === uuid).telefone1, '');
    assert.equal(migracao.cadastro.vinculos.length, 2);
    assert.ok(migracao.cadastro.vinculos.every(v => v.pj_id === uuid));
    assert.equal(migracao.cadastro.vinculos.find(v => v.id_contato_origem === '11').tipo_contato, 'Operação');
    assert.equal(migracao.carga.pontos.find(p => p.id_rota === '8').endereco_proprio, 1);
    assert.equal(migracao.carga.pontos.find(p => p.id_rota === '8').excluido, 1);
    assert.equal(migracao.carga.pontos.find(p => p.id_rota === 'APP-1').pj_id, uuid);
    assert.equal(migracao.relatorio.totais.vinculos.incompletos, 1);
    assert.equal(migracao.relatorio.totais.pjs.telefoneSemVinculo, 1);
});

test('registra ambiguidade por nome sem vincular o UUID a nenhuma PJ do Access', () => {
    const migracao = conciliar(access, operacional);
    assert.equal(migracao.cadastro.pjs.length, 4);
    assert.equal(migracao.cadastro.pjs.find(p => p.id === uuid).id_pj_origem, undefined);
    assert.deepEqual(migracao.relatorio.pendencias.find(p => p.codigo === 'nome_nao_confirma_pj').candidatos, ['1', '2']);
});


test('prepara uma PJ exclusivamente operacional no formato aceito pelo GAS', () => {
    const migracao = conciliar(access, operacional);
    const pj = migracao.cadastro.pjs.find(p => p.id === uuid);
    assert.equal(pj.ativo, 1);
    assert.equal(pj.rev, 0);
    assert.ok(Number.isFinite(Date.parse(pj.criado_em)));
    assert.equal(pj.id_unico2, uuid);
});

test('associa ponto APP sem PJ pelo UUID operacional confirmado e conserva cursor e histórico', () => {
    const inc = { inclusao_id: 'inc-APP', id_rota: 'APP-2', roteiro_chave: 'sat01', rev: 38 };
    const atual = {
        ...operacional, revisaoCadastroBase: 4512, revisaoNovidadesBase: 38, novidades: [inc],
        pontos: [{ id_rota: 'APP-2', id_cliente: uuid, cliente: 'Nome igual', roteiro: 'SAT01', logradouro: 'Rua da operação', endereco_proprio: 0, inclusao: inc }]
    };
    const migracao = conciliar(access, atual, { pjs: { 1: uuid }, pontos: { 'APP-2': uuid } });
    const ponto = migracao.carga.pontos.find(p => p.id_rota === 'APP-2');
    assert.equal(ponto.pj_id, uuid);
    assert.equal(ponto.endereco_proprio, 1);
    assert.deepEqual(migracao.carga.novidades, [inc]);
    assert.equal(migracao.carga.revisaoCadastroBase, 4512);
    assert.equal(migracao.carga.revisaoNovidadesBase, 38);
    assert.equal(migracao.mapa.pontos['APP-2'], uuid);
});

test('extrai retrato SQLite com UUID, retirada e histórico sem modificar a origem', () => {
    const { DatabaseSync } = require('node:sqlite');
    const { retratarBanco } = require('../legado/retratar-operacao.cjs');
    const db = new DatabaseSync(':memory:');
    db.exec(`
        CREATE TABLE roteiros (id INTEGER, chave TEXT, nome TEXT, tipo_residuo TEXT);
        CREATE TABLE clientes (id_rota TEXT, id_cliente TEXT, roteiro_id INTEGER, cliente TEXT, ativo INTEGER);
        CREATE TABLE cliente_excluido (id_rota TEXT, excluido_em TEXT);
        CREATE TABLE roteiro_inclusoes (inclusao_id TEXT, id_rota TEXT, roteiro_chave TEXT, incluido_em TEXT, baseline INTEGER, rev INTEGER,
            atendimento_data TEXT, atendimento_sync_id TEXT);
        CREATE TABLE roteiro_inclusao_atual (id_rota TEXT, inclusao_id TEXT);
        CREATE TABLE novidades_revisoes (roteiro_chave TEXT, rev INTEGER);
        INSERT INTO roteiros VALUES (1, 'sat01', 'SAT01', 'Orgânico');
        INSERT INTO clientes VALUES ('APP-1', '${uuid}', 1, 'PJ de teste', 1);
        INSERT INTO cliente_excluido VALUES ('8', '2026-11-30T10:00:00Z');
        INSERT INTO roteiro_inclusoes VALUES ('inclusao-1', 'APP-1', 'sat01', '2026-11-01T10:00:00Z', 0, 45, '2026-11-02', 'coleta-1');
        INSERT INTO roteiro_inclusao_atual VALUES ('APP-1', 'inclusao-1');
        INSERT INTO novidades_revisoes VALUES ('sat01', 55);
        PRAGMA query_only=ON;
    `);
    try {
        const retrato = retratarBanco(db, 900);
        assert.equal(retrato.revisaoCadastroBase, 900);
        assert.equal(retrato.revisaoNovidadesBase, 55);
        assert.equal(retrato.pontos.find(p => p.id_rota === 'APP-1').id_cliente, uuid);
        assert.equal(retrato.pontos.find(p => p.id_rota === 'APP-1').inclusao.atendimento.sync_id, 'coleta-1');
        assert.equal(retrato.pontos.find(p => p.id_rota === '8').excluido, 1);
        assert.deepEqual(retratarBanco(db, 900), retrato);
    } finally { db.close(); }
});

test('relata repetição exata de papel conservando os dois vínculos', () => {
    const duplicado = { ...access.vinculos[0], idContato: 17 };
    const migracao = conciliar({ ...access, vinculos: [...access.vinculos, duplicado] });
    assert.equal(migracao.cadastro.vinculos.length, 3);
    assert.deepEqual(migracao.relatorio.pendencias.find(p => p.codigo === 'vinculos_repetidos').ids, ['contato-11', 'contato-17']);
});

test('mantém a escolha de endereço dos pontos APP já vinculados', () => {
    const atual = { ...operacional, pontos: [{
        id_rota: 'APP-3', pj_id: uuid, logradouro: 'Rua de snapshot', endereco_proprio: 0, roteiro: 'SAT01'
    }] };
    const migracao = conciliar(access, atual, { pjs: { 1: uuid }, pontos: { 'APP-3': uuid } });
    assert.equal(migracao.carga.pontos.find(p => p.id_rota === 'APP-3').endereco_proprio, 0);
});

test('bloqueia destino dentro de checkout', () => {
    const path = require('node:path');
    const { destinoForaDoGit } = require('../legado/conciliar-cadastro.cjs');
    assert.throws(() => destinoForaDoGit(path.join(__dirname, 'arquivo-restrito.json')), /fora de qualquer checkout/);
});

test('sinaliza alterações que existem apenas nas abas legadas da operação', () => {
    const snapshot = {
        ...operacional,
        legado: {
            pontos: [{ idRota: 8, idPJ: 1, idRoteiro: 1, Ordem: 22, Inativo: true }],
            pjs: [{ idPJ: 1, Cliente: 'Nome no Sheets', idUnico2: uuid, Telefone1: '0009', Telefone2: '', Número: '', CEP: '', Complemento: '' }],
            roteiros: [{ idRoteiro: 1, Roteiro: 'SAT01' }],
            cabecalhos: cabecalhosLegados
        }
    };
    const { relatorio, carga } = conciliar(access, snapshot);
    assert.deepEqual(relatorio.pendencias.find(p => p.codigo === 'diferenca_abas_legadas' && p.grupo === 'pontos').campos, ['Ordem', 'Inativo']);
    assert.deepEqual(relatorio.pendencias.find(p => p.codigo === 'diferenca_abas_legadas' && p.grupo === 'pjs').campos, ['Cliente', 'Telefone1']);
    assert.equal(carga.apta, false);
    const retrato = {
        ...snapshot,
        pjs: [{ id: uuid, nome: 'Nome no Sheets', telefone1: '0009' }],
        pontos: [{ id_rota: '8', ativo: 0, ordem: 22, roteiro: 'SAT01' }]
    };
    const decisoes = {
        pjs: { 1: uuid },
        decisoesLegado: {
            pontos: { 8: { campos: { ordem: 22, ativo: 0 }, justificativa: 'Conferido na planilha' } },
            pjs: { 1: { campos: { nome: 'Nome no Sheets', telefone1: '0009' }, justificativa: 'Conferido na planilha' } }
        }
    };
    const incompleto = conciliar(access, retrato, decisoes);
    assert.equal(incompleto.carga.apta, false, 'o ponto ativo do Access ausente nas abas requer decisão');
    decisoes.decisoesLegado.pontos[9] = { campos: { ativo: 1 }, justificativa: 'Inclusão do Access aprovada' };
    decisoes.decisoesLegado.pjs[2] = { campos: { nome: 'Nome igual' }, justificativa: 'PJ do Access confirmada' };
    assert.equal(conciliar(access, retrato, decisoes).carga.apta, true);
    retrato.pontos[0].ordem = 3;
    assert.equal(conciliar(access, retrato, decisoes).carga.apta, false, 'a justificativa sozinha não substitui a conferência do valor');
});


test('impede carga de diagnóstico sem as três abas legadas', () => {
    const puro = conciliar(access);
    assert.equal(puro.carga.apta, false);
    assert.equal(puro.relatorio.bloqueiosLegado, 3);
    const parcial = conciliar(access, { legado: { pontos: access.pontos, pjs: access.pjs } });
    assert.equal(parcial.carga.apta, false);
    assert.ok(parcial.relatorio.pendencias.some(p => p.codigo === 'retrato_legado_ausente' && p.grupo === 'roteiros'));
});


test('recusa linhas com apenas IDs mesmo quando os cabeçalhos são declarados completos', () => {
    const { carga, relatorio } = conciliar(access, {
        legado: {
            cabecalhos: cabecalhosLegados,
            pontos: [{ idRota: 8 }, { idRota: 9 }],
            pjs: [{ idPJ: 1 }, { idPJ: 2 }, { idPJ: 3 }],
            roteiros: [{ idRoteiro: 1 }]
        }
    });
    assert.equal(carga.apta, false);
    assert.ok(relatorio.pendencias.some(p => p.codigo === 'retrato_legado_linha_incompleta' && p.grupo === 'pjs'));
});

test('exige e preserva o UUID que existe somente em shtClientes', () => {
    const extracao = {
        ...access, pjs: [access.pjs[0]], vinculos: [], pontos: [access.pontos[0]]
    };
    const legado = {
        cabecalhos: cabecalhosLegados, pontos: [{ ...access.pontos[0], Inativo: false }], roteiros: extracao.roteiros,
        pjs: [{ ...access.pjs[0], idUnico2: uuid, Número: '', CEP: '', Complemento: '', Telefone2: '' }]
    };
    const semConfirmar = conciliar(extracao, { legado });
    assert.equal(semConfirmar.carga.apta, false);
    assert.ok(semConfirmar.relatorio.pendencias.some(p => p.codigo === 'uuid_legado_nao_preservado'));
    const confirmado = conciliar(extracao, { legado }, { pjs: { 1: uuid } });
    assert.equal(confirmado.carga.apta, true);
    assert.equal(confirmado.cadastro.pjs[0].id_unico2, uuid);
    assert.equal(confirmado.carga.pontos[0].pj_id, uuid);
    const jaVinculado = conciliar(extracao, {
        legado, pjs: [{ id: 'pj-no-app', id_pj_origem: '1', id_unico2: uuid, nome: 'Nome igual' }]
    });
    assert.equal(jaVinculado.carga.apta, true);
    assert.equal(jaVinculado.cadastro.pjs[0].id_unico2, uuid);
    assert.equal(jaVinculado.carga.pontos[0].pj_id, 'pj-no-app');
    const duplicado = { ...legado, pjs: [...legado.pjs, { ...legado.pjs[0], idPJ: 2 }] };
    assert.ok(conciliar(extracao, { legado: duplicado }, { pjs: { 1: uuid } })
        .relatorio.pendencias.some(p => p.codigo === 'uuid_legado_conflitante'));
    const conflito = conciliar(extracao, { legado, pjs: [{ id: uuid, nome: 'Outro cliente' }] });
    assert.equal(conflito.carga.apta, false);
    assert.ok(conflito.relatorio.pendencias.some(p => p.codigo === 'uuid_legado_conflitante'));
});

test('exige e preserva o UUID de PF que existe somente em shtClientes', () => {
    const extracao = { ...access, pjs: [], vinculos: [], pontos: [], pfs: [access.pfs[0]] };
    const legado = {
        cabecalhos: cabecalhosLegados, pontos: [], roteiros: extracao.roteiros,
        pjs: [{ idPJ: '', idPF: 11, idUnico2: uuid, Cliente: 'Contato A', Número: '', CEP: '', Complemento: '', Telefone1: '', Telefone2: '' }]
    };
    const semConfirmar = conciliar(extracao, { legado });
    assert.equal(semConfirmar.carga.apta, false);
    assert.ok(semConfirmar.relatorio.pendencias.some(p => p.codigo === 'uuid_legado_nao_preservado'));
    const confirmado = conciliar(extracao, { legado }, { pfs: { 11: uuid } });
    assert.equal(confirmado.carga.apta, true);
    assert.equal(confirmado.cadastro.pfs[0].id_unico2, uuid);
    assert.equal(confirmado.cadastro.pfs[0].id, uuid);
});

test('detecta divergência de campo em PF entre Access e planilha', () => {
    const extracao = { ...access, pjs: [], vinculos: [], pontos: [], pfs: [{ idPF: 11, Nome: 'Nome no Access' }] };
    const legado = {
        cabecalhos: cabecalhosLegados, pontos: [], roteiros: extracao.roteiros,
        pjs: [{ idPJ: '', idPF: 11, idUnico2: uuid, Cliente: 'Nome na planilha', Número: '', CEP: '', Complemento: '', Telefone1: '', Telefone2: '' }]
    };
    const migracao = conciliar(extracao, { legado }, { pfs: { 11: uuid } });
    assert.equal(migracao.carga.apta, false);
    const dif = migracao.relatorio.pendencias.find(p => p.codigo === 'diferenca_abas_legadas' && p.grupo === 'pfs');
    assert.deepEqual(dif.campos, ['Cliente']);
});

test('exclusão deliberada mantém a parada fora do roteiro sem bloquear o cadastro', () => {
    const dados = {
        roteiros: [{ idRoteiro: 1, Roteiro: 'SAT01' }],
        pjs: [{ idPJ: 1, Cliente: 'Cliente Ativo' }, { idPJ: 5, Cliente: 'Cliente Inativo', Inativo: true }],
        pfs: [], vinculos: [],
        pontos: [
            { idRota: 8, idPJ: 99, idRoteiro: 1, Ordem: 2, Inativo: false },
            { idRota: 9, idPJ: 5, idRoteiro: 1, Ordem: 3, Inativo: false }
        ]
    };
    assert.equal(conciliar(dados).relatorio.bloqueiosCadastro, 2);
    const decisoes = { decisoesLegado: { pontos: {
        8: { excluir: true, justificativa: 'PJ deletada: fora do roteiro' },
        9: { excluir: true, justificativa: 'PJ inativa: fora do roteiro' }
    } } };
    const m = conciliar(dados, {}, decisoes);
    assert.equal(m.relatorio.bloqueiosCadastro, 0);
    assert.equal(m.carga.pontos.some(p => p.id_rota === '8' && !p.excluido), false);
    const r9 = m.carga.pontos.find(p => p.id_rota === '9');
    assert.equal(r9.excluido, 1);
    assert.equal(r9.ativo, 0);
    assert.ok(m.cadastro.pjs.some(p => p.nome === 'Cliente Ativo'), 'cliente ativo permanece no cadastro');
});

test('exclusão por idPJ dispensa a preservação do UUID da linha (PJ sem ficha no Access)', () => {
    const extracao = { ...access, pjs: [{ idPJ: 1, Cliente: '' }], pfs: [], vinculos: [], pontos: [] };
    const legado = {
        cabecalhos: cabecalhosLegados, pontos: [], roteiros: extracao.roteiros,
        pjs: [{ idPJ: 1, idUnico2: uuid, Cliente: '', Número: '', CEP: '', Complemento: '', Telefone1: '', Telefone2: '' }]
    };
    const sem = conciliar(extracao, { legado });
    assert.ok(sem.relatorio.pendencias.some(p => p.codigo === 'uuid_legado_nao_preservado'));
    const decisoes = { decisoesLegado: { pjs: { 1: { excluir: true, justificativa: 'nome vazio no Access; cliente na planilha' } } } };
    const com = conciliar(extracao, { legado }, decisoes);
    assert.equal(com.relatorio.bloqueiosLegado, 0);
    assert.ok(!com.relatorio.pendencias.some(p => p.codigo === 'uuid_legado_nao_preservado' && !p.decisao_conferida));
});

test('bloqueia a perda de parada ativa ao omitir uma PJ incompleta e mantém vínculos pendentes', () => {
    const dados = {
        ...access, pjs: [{ ...access.pjs[0], Cliente: '' }, access.pjs[1], access.pjs[2]],
        pfs: [{ idPF: 11, Nome: '' }, access.pfs[1]]
    };
    const legado = {
        cabecalhos: cabecalhosLegados, pontos: dados.pontos.map(p => ({ ...p, Inativo: false })),
        roteiros: dados.roteiros,
        pjs: dados.pjs.map(p => ({ idUnico2: '', Cliente: '', Número: '', CEP: '', Complemento: '', Telefone1: '', Telefone2: '', ...p }))
    };
    const lote = conciliar(dados, { legado });
    assert.equal(lote.carga.apta, false);
    assert.equal(lote.relatorio.bloqueiosCadastro, 1);
    assert.equal(lote.carga.pontos.some(p => p.id_rota === '8'), false);
    assert.equal(lote.relatorio.totais.pfs.pendentes, 1);
    assert.equal(lote.relatorio.totais.vinculos.pendentes, 3);
});

test('extrai o cursor do backup e combina com o maior cursor legado informado', () => {
    const { DatabaseSync } = require('node:sqlite');
    const { retratarBanco } = require('../legado/retratar-operacao.cjs');
    const db = new DatabaseSync(':memory:');
    try {
        db.exec('CREATE TABLE clientes (id_rota TEXT); CREATE TABLE roteiros (id INTEGER, nome TEXT)');
        assert.throws(() => retratarBanco(db), /cursor/i);
        assert.equal(retratarBanco(db, 8).revisaoCadastroBase, 8);
        db.exec('CREATE TABLE cadastro_sync_cursor (id INTEGER, revisao INTEGER)');
        assert.equal(retratarBanco(db).revisaoCadastroBase, 0);
        db.exec('INSERT INTO cadastro_sync_cursor VALUES (1, 42)');
        assert.equal(retratarBanco(db).revisaoCadastroBase, 42);
        assert.equal(retratarBanco(db, 8).revisaoCadastroBase, 42);
        assert.equal(retratarBanco(db, 95).revisaoCadastroBase, 95);
    } finally { db.close(); }
});
