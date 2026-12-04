const test = require('node:test');
const assert = require('node:assert/strict');
const { filtrarChecklist, gerarMapaUuid, migrar } = require('../legado/migrar-checklist.cjs');

const uuid1 = '11111111-1111-4111-8111-111111111111';
const uuid2 = '22222222-2222-4222-8222-222222222222';
const uuid3 = '33333333-3333-4333-8333-333333333333';
const uuid4 = '44444444-4444-4444-8444-444444444444';
const cabecalhos = {
    pontos: ['idRota', 'idPJ', 'idRoteiro', 'Ordem', 'Inativo'],
    pjs: ['idPJ', 'idUnico2', 'Cliente', 'Número', 'Complemento', 'CEP', 'Telefone1', 'Telefone2'],
    roteiros: ['idRoteiro', 'Roteiro']
};

test('filtrarChecklist mantém os roteiros do checklist e preserva todos os clientes', () => {
    const access = {
        roteiros: [{ idRoteiro: 1, Roteiro: 'SAT01' }, { idRoteiro: 2, Roteiro: 'RC01' }],
        pjs: [{ idPJ: 1, Cliente: 'A' }, { idPJ: 2, Cliente: 'B' }], pfs: [{ idPF: 5, Nome: 'C' }], vinculos: [{ idContato: 9 }],
        pontos: [{ idRota: 10, idPJ: 1, idRoteiro: 1 }, { idRota: 12, idPJ: 2, idRoteiro: 2 }]
    };
    const operacional = { pontos: [{ id_rota: 'X', roteiro: 'SAT01' }, { id_rota: 'Y', roteiro: 'RC01' }], roteiros: [{ chave: 'SAT01' }, { chave: 'RC01' }] };
    const { access: a, operacional: o } = filtrarChecklist(access, operacional);
    assert.deepEqual(a.roteiros.map(r => r.Roteiro), ['SAT01']);
    assert.deepEqual(a.pontos.map(p => p.idRota), [10]);
    assert.equal(a.pjs.length, 2, 'clientes PJ preservados');
    assert.equal(a.pfs.length, 1, 'clientes PF preservados');
    assert.deepEqual(o.pontos.map(p => p.id_rota), ['X']);
    assert.deepEqual(o.roteiros.map(r => r.chave), ['SAT01']);
});

test('inclui os dois ESCOLA-ORGANICO nas fontes da migração', () => {
    const nomes = ['ESCOLA-ORGANICO-1', 'ESCOLA-ORGANICO-2', 'ESCOLA-ORGANICO-10'];
    const roteiros = nomes.map((Roteiro, idRoteiro) => ({ idRoteiro, Roteiro }));
    const pontos = roteiros.map(({ idRoteiro }) => ({ idRoteiro, idRota: idRoteiro + 100 }));
    const legado = { roteiros, pontos };
    const operacional = {
        legado,
        roteiros: nomes.map(chave => ({ chave })),
        pontos: nomes.map(roteiro => ({ roteiro })),
        novidades: nomes.map(roteiro_chave => ({ roteiro_chave }))
    };
    const resultado = filtrarChecklist(legado, operacional);
    for (const fonte of [resultado.access, resultado.operacional.legado]) {
        assert.deepEqual(fonte.roteiros, roteiros.slice(0, 2));
        assert.deepEqual(fonte.pontos, pontos.slice(0, 2));
    }
    for (const grupo of ['roteiros', 'pontos', 'novidades']) {
        assert.deepEqual(resultado.operacional[grupo], operacional[grupo].slice(0, 2));
    }
});

test('gerarMapaUuid casa idPJ/idPF com idUnico2 e pula duplicatas', () => {
    const access = { pjs: [{ idPJ: 1 }, { idPJ: 2 }], pfs: [{ idPF: 5 }] };
    const operacional = { legado: { pjs: [
        { idPJ: 1, idUnico2: uuid1 },
        { idPF: 5, idUnico2: uuid2 },
        { idPJ: 9, idUnico2: uuid3 },       // 9 não existe no Access -> ignorado
        { idPJ: 2, idUnico2: uuid3 }, { idPJ: 2, idUnico2: uuid4 } // idPJ 2 duplicado -> pulado
    ] } };
    const mapa = gerarMapaUuid(access, operacional);
    assert.equal(mapa.pjs['1'], uuid1);
    assert.equal(mapa.pfs['5'], uuid2);
    assert.equal(mapa.pjs['9'], undefined);
    assert.equal(mapa.pjs['2'], undefined, 'idPJ duplicado em shtClientes é pulado');
});

test('migrar filtra escopo, tira os de ordem 0 do roteiro e preserva o cliente, apto:true', () => {
    const access = {
        roteiros: [{ idRoteiro: 1, Roteiro: 'SAT01' }, { idRoteiro: 2, Roteiro: 'RC01' }],
        pjs: [{ idPJ: 1, idUnico2: '', Cliente: 'Cliente A' }], pfs: [], vinculos: [],
        pontos: [
            { idRota: 10, idPJ: 1, idRoteiro: 1, Ordem: 1, Inativo: false },  // checklist, com ordem -> fica
            { idRota: 11, idPJ: 1, idRoteiro: 1, Ordem: 0, Inativo: false },  // ordem 0 "para fora" -> sai do roteiro
            { idRota: 12, idPJ: 1, idRoteiro: 2, Ordem: 1, Inativo: false }   // RC01 não-checklist -> fora do escopo
        ]
    };
    const operacional = {
        roteiros: [{ chave: 'SAT01', nome: 'SAT01', tipo_residuo: '', apelidos: [] }],
        legado: {
            cabecalhos,
            pontos: [
                { idRota: 10, idPJ: 1, idRoteiro: 1, Ordem: 1, Inativo: false },
                { idRota: 11, idPJ: 1, idRoteiro: 1, Ordem: 0, Inativo: false }
            ],
            pjs: [{ idPJ: 1, idUnico2: uuid1, Cliente: 'Cliente A', Número: '', Complemento: '', CEP: '', Telefone1: '', Telefone2: '' }],
            roteiros: [{ idRoteiro: 1, Roteiro: 'SAT01' }]
        }
    };
    const { cadastro, carga, relatorio } = migrar(access, operacional);
    assert.equal(relatorio.apto, true);
    assert.deepEqual(carga.roteiros.map(r => r.nome), ['SAT01'], 'só o roteiro de checklist');
    const ativos = carga.pontos.filter(p => !p.excluido && p.ativo === 1);
    assert.deepEqual(ativos.map(p => p.id_rota), ['10'], 'só o ponto com ordem fica no roteiro');
    assert.equal(carga.pontos.some(p => p.id_rota === '12'), false, 'ponto de roteiro não-checklist não entra');
    assert.ok(cadastro.pjs.some(p => p.nome === 'Cliente A'), 'cliente preservado no cadastro');
});
