import db from './database.js';
import { syncClientes, getUltimaColetaPontos } from './google-sync.js';
import { describeIssue } from './whatsapp-campaign.js';

const camposPessoa = [
    ['nome', 'Nome'], ['tipo', 'Tipo'], ['endereco', 'Endereço'], ['logradouro', 'Logradouro'],
    ['bairro', 'Bairro'], ['numero', 'Número'], ['complemento', 'Complemento'], ['cep', 'CEP'],
    ['telefone1', 'Telefone 1'], ['telefone2', 'Telefone 2'], ['unidades', 'Unidades']
];
const tipos = { pj: 'Pessoa jurídica', pf: 'Pessoa física', vinculo: 'Vínculo' };
const opcoesTipoPessoa = {
    pj: ['Condomínio Residencial', 'Condomínio Comercial', 'Pessoa Física', 'Comercial Individual',
        'Escola', 'Hospital', 'Hospedagem'],
    pf: ['Morador', 'Síndico', 'Subsíndico', 'Zelador', 'Administrator', 'Gerente',
        'Proprietário', 'Ponto', 'Outro']
};
const pagina = 50;

const normalizar = valor => String(valor ?? '').normalize('NFD').replace(/\p{M}/gu, '').trim().toLocaleLowerCase('pt-BR');
const normalizarCep = valor => String(valor ?? '').replace(/\D/g, '');

export function buscarPessoas(banco, tipo, busca) {
    const termos = normalizar(busca).split(/\s+/).filter(Boolean);
    return banco.listarEntidadesCadastro(tipo).filter(pessoa => {
        const texto = normalizar([pessoa.id, ...camposPessoa.map(([campo]) => pessoa[campo])].join(' '));
        return termos.every(termo => texto.includes(termo));
    });
}

// Encurta só a EXIBIÇÃO do idRota em listas: ids curtos (numéricos do Access)
// ficam inteiros; ids longos (APP-<uuid>) são truncados com reticências. O id
// original permanece íntegro onde é usado (ações, data-*, buscas).
export function abreviarIdRota(id) {
    const texto = String(id ?? '');
    return texto.length > 14 ? texto.slice(0, 12) + '…' : texto;
}

export function salvarPessoa(banco, tipo, id, dados) {
    const registro = { id };
    for (const [campo] of camposPessoa) {
        if (Object.hasOwn(dados, campo) && (campo !== 'unidades' || tipo === 'pj')) {
            registro[campo] = String(dados[campo] ?? '').trim();
        }
    }
    if (!registro.nome) throw new Error('Informe o nome do cadastro.');
    return banco.salvarEntidadeCadastro(tipo, registro);
}

export function vinculosDaPessoa(banco, tipo, id) {
    const pares = new Map(banco.listarEntidadesCadastro(tipo === 'pj' ? 'pf' : 'pj', { incluirRetirados: true }).map(p => [p.id, p]));
    return banco.listarEntidadesCadastro('vinculo')
        .filter(v => (tipo === 'pj' ? v.pj_id : v.pf_id) === id)
        .map(v => ({ ...v, pessoa: pares.get(tipo === 'pj' ? v.pf_id : v.pj_id) }));
}

export function camposPontoComPj(banco, id, enderecoProprio, campos, { permitirPjRetirada = false } = {}) {
    const pj = banco.listarEntidadesCadastro('pj', { incluirRetirados: permitirPjRetirada }).find(p => p.id === id);
    if (!pj) throw new Error('Selecione uma PJ ativa para a parada.');
    return {
        pj_id: pj.id,
        cliente: pj.nome,
        endereco_proprio: enderecoProprio,
        logradouro: enderecoProprio ? campos.logradouro : '',
        numero: enderecoProprio ? campos.numero : '',
        complemento: enderecoProprio ? campos.complemento : '',
        cep: enderecoProprio ? campos.cep : ''
    };
}

export function pontoTemEnderecoProprio(ponto) {
    return Boolean(ponto?.endereco_proprio || (ponto && !ponto.pj_id &&
        ['logradouro', 'numero', 'complemento', 'cep'].some(campo => String(ponto[campo] ?? '').trim())));
}

export function dadosDoPontoMudaram(anterior, atual) {
    return ['pj_id', 'id_cliente', 'cliente', 'ativo', 'endereco_proprio', 'logradouro', 'numero',
        'complemento', 'cep', 'telefone1', 'telefone2']
        .some(campo => String(anterior[campo] ?? '') !== String(atual[campo] ?? ''));
}

export function rotuloPessoa(pessoa) {
    const referencia = pessoa.logradouro || pessoa.endereco || pessoa.telefone1 || pessoa.id;
    return pessoa.nome + ' — ' + referencia + (pessoa.numero && pessoa.logradouro ? ', ' + pessoa.numero : '');
}

function detalhePessoa(pessoa) {
    const endereco = pessoa.logradouro
        ? pessoa.logradouro + (pessoa.numero ? ', ' + pessoa.numero : '')
        : pessoa.endereco;
    return [endereco, pessoa.telefone1].filter(Boolean).join(' · ');
}

// PJs cujas paradas aparecem no perfil: a própria PJ ou, para uma PF, as PJs
// dos vínculos ativos.
export function pjsDoPerfil(banco, tipo, id) {
    if (!id) return [];
    if (tipo === 'pj') return [id];
    if (tipo !== 'pf') return [];
    return [...new Set(vinculosDaPessoa(banco, 'pf', id).map(v => v.pj_id).filter(Boolean))];
}

// Junta a última coleta deste aparelho com a da planilha compartilhada: vale a
// de data mais recente; no empate, a compartilhada (já consolidada). Uma coleta
// local ainda não enviada pode ser mais nova que a planilha.
export function ultimaColetaDaParada(parada, remota) {
    const local = parada.ultimaColetaLocal;
    if (remota && (!local || remota.data >= local.data)) return { ...remota, origem: 'planilha' };
    return local ? { ...local, origem: 'aparelho' } : null;
}

export function formatarDataCivil(data) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(data ?? ''));
    return m ? m[3] + '/' + m[2] + '/' + m[1] : String(data ?? '');
}

export function descreverUltimaColeta(coleta) {
    if (!coleta) return 'Sem coleta registrada';
    const qtd = Number(coleta.quantidade) || 0;
    const partes = [formatarDataCivil(coleta.data), qtd + (qtd === 1 ? ' contentor' : ' contentores')];
    const intercorrencia = describeIssue(String(coleta.intercorrencia ?? '').trim());
    if (intercorrencia) partes.push('Intercorrência: ' + intercorrencia);
    return partes.join(' · ');
}

const elemento = id => document.getElementById(id);
const no = (tag, texto, className) => Object.assign(document.createElement(tag), { textContent: texto }, className ? { className } : {});
function botao(texto, acao, className = 'btn btn-outline btn-sm') {
    const button = no('button', texto, className);
    button.type = 'button';
    button.addEventListener('click', acao);
    return button;
}

function definirTipoPessoa(campo, valor, tipoCadastro) {
    campo.replaceChildren(new Option('Selecione', ''), ...opcoesTipoPessoa[tipoCadastro].map(opcao => new Option(opcao, opcao)));
    const atual = String(valor ?? '');
    if (atual && ![...campo.options].some(opcao => opcao.value === atual)) {
        campo.add(new Option(atual, atual));
    }
    campo.value = atual;
    campo.dataset.valorInicial = atual;
}

function abrirCadastro() {
    const tipo = elemento('tipoPessoa');
    const busca = elemento('buscaPessoa');
    const form = elemento('pessoaForm');
    const buscaVinculo = elemento('buscaVinculo');
    const escolhaVinculo = elemento('pessoaVinculo');
    const papel = elemento('papelVinculo');
    const mensagem = elemento('mensagem');
    const atualizar = elemento('sincronizarClientes');
    const status = elemento('statusClientes');
    let id = '';
    let revisaoEditor;
    let quantidade = pagina;
    let sincronizando = false;
    let sincronizarNovamente = false;
    let tipoEditor = tipo.value;
    let cepConsulta = '';
    // Última coleta compartilhada (planilha) por id_rota, da consulta ao GAS.
    let ultimasRemotas = new Map();
    let consultados = new Set();
    let consultaPerfil = 0;
    let statusRemoto = '';

    function renderPessoas() {
        const encontrados = buscarPessoas(db, tipo.value, busca.value);
        const itens = encontrados.slice(0, quantidade).map(p => {
            const li = no('li', '');
            const item = botao('', () => { if (confirmarTroca()) abrirPessoa(p); }, 'pessoa-item');
            item.append(no('span', p.nome, 'pessoa-nome'));
            const detalhe = detalhePessoa(p);
            if (detalhe) item.append(no('span', detalhe, 'pessoa-detalhe'));
            if (id === p.id) item.setAttribute('aria-current', 'true');
            li.append(item);
            return li;
        });
        const vazio = busca.value.trim() ? 'Nenhum cadastro encontrado para esta busca.' : 'Nenhum cadastro ainda. Use “+ Novo” para criar.';
        elemento('pessoas').replaceChildren(...(itens.length ? itens : [no('li', vazio, 'vazio')]));
        elemento('contagemPessoas').textContent = encontrados.length
            ? (encontrados.length > itens.length ? 'Mostrando ' + itens.length + ' de ' + encontrados.length : encontrados.length + (encontrados.length === 1 ? ' cadastro' : ' cadastros'))
            : '';
        elemento('maisPessoas').hidden = encontrados.length <= quantidade;
    }

    function renderOpcoesVinculo() {
        const outroTipo = tipo.value === 'pj' ? 'pf' : 'pj';
        const anterior = escolhaVinculo.value;
        const pessoas = buscarPessoas(db, outroTipo, buscaVinculo.value);
        escolhaVinculo.replaceChildren(new Option('Selecione um cadastro', ''), ...pessoas.map(p => new Option(rotuloPessoa(p), p.id)));
        if (pessoas.some(p => p.id === anterior)) escolhaVinculo.value = anterior;
    }

    function renderVinculos() {
        const pj = tipo.value === 'pj';
        const box = elemento('vinculosPessoa');
        box.hidden = !id;
        if (!id) return;
        const vinculos = vinculosDaPessoa(db, tipo.value, id);
        elemento('vinculosTitulo').textContent = pj ? 'Pessoas vinculadas' : 'PJs vinculadas a esta pessoa';
        elemento('buscaVinculoLabel').textContent = pj ? 'Buscar uma PF' : 'Buscar uma PJ';
        elemento('escolhaVinculoLabel').textContent = pj ? 'PF existente' : 'PJ existente';
        const lista = elemento('vinculosLista');
        const campoEmEdicao = lista.contains(document.activeElement) ? document.activeElement : null;
        const anteriores = new Map([...lista.querySelectorAll('li[data-vinculo]')].map(li => [li.dataset.vinculo, li]));
        const temRascunho = li => {
            const campo = li?.querySelector('input');
            return campo && campo.value !== campo.defaultValue;
        };
        const itens = vinculos.map(v => {
            const anterior = anteriores.get(v.id);
            anteriores.delete(v.id);
            if (temRascunho(anterior)) return anterior;
            const nome = v.pessoa ? rotuloPessoa(v.pessoa) : (pj ? v.pf_id : v.pj_id);
            const li = no('li', '');
            li.append(no('span', nome, 'vinculo-nome'));
            li.dataset.vinculo = v.id;
            const campo = document.createElement('input');
            campo.defaultValue = v.tipo_contato ?? '';
            campo.placeholder = 'Papel no vínculo';
            campo.setAttribute('aria-label', 'Papel de ' + nome);
            li.append(campo, botao('Salvar papel', () => executar(() => {
                const atual = db.listarEntidadesCadastro('vinculo').find(item => item.id === v.id);
                if (atual?.rev !== v.rev) throw new Error('O vínculo mudou durante esta edição. Abra o cadastro novamente.');
                db.salvarEntidadeCadastro('vinculo', { id: v.id, tipo_contato: campo.value.trim() });
                campo.defaultValue = campo.value = campo.value.trim();
            })), botao('Desvincular', () => {
                if (confirm('Desvincular ' + nome + '?')) executar(() => db.retirarEntidadeCadastro('vinculo', v.id));
            }, 'btn btn-danger btn-sm'));
            return li;
        });
        for (const anterior of anteriores.values()) {
            if (!temRascunho(anterior)) continue;
            if (!anterior.querySelector('[data-vinculo-retirado]')) {
                const aviso = no('p', 'O vínculo foi retirado durante a edição. O papel digitado ficou neste formulário para consulta.');
                aviso.dataset.vinculoRetirado = '';
                anterior.append(aviso);
                for (const acao of anterior.querySelectorAll('button')) acao.disabled = true;
            }
            itens.push(anterior);
        }
        lista.replaceChildren(...(itens.length ? itens : [no('li', 'Nenhum vínculo ativo.', 'vazio')]));
        if (campoEmEdicao && lista.contains(campoEmEdicao)) campoEmEdicao.focus();
        renderOpcoesVinculo();
    }

    function renderRoteiros() {
        const box = elemento('roteirosPessoa');
        box.hidden = !id;
        if (!id) return;
        const pjIds = pjsDoPerfil(db, tipo.value, id);
        const paradas = db.getParadasDasPjs(pjIds);
        const nomesPj = tipo.value === 'pf' && pjIds.length > 1
            ? new Map(db.listarEntidadesCadastro('pj', { incluirRetirados: true }).map(p => [p.id, p.nome]))
            : null;
        const itens = paradas.map(p => {
            const li = no('li', '');
            if (!p.ativo) li.classList.add('inativa');
            const cabecalho = no('div', '', 'roteiro-cabecalho');
            cabecalho.append(no('strong', p.roteiro || 'Sem roteiro'));
            const detalhes = [p.ordem !== null && p.ordem !== '' ? 'Ordem ' + p.ordem : '', 'ID ' + abreviarIdRota(p.id_rota)];
            if (nomesPj) detalhes.unshift(nomesPj.get(p.pj_id) || p.pj_id);
            cabecalho.append(no('span', detalhes.filter(Boolean).join(' · '), 'roteiro-detalhe'));
            if (!p.ativo) cabecalho.append(no('span', 'Inativa', 'roteiro-selo'));
            const coleta = ultimaColetaDaParada(p, ultimasRemotas.get(p.id_rota));
            const linha = no('p', 'Última coleta: ' + descreverUltimaColeta(coleta), 'roteiro-coleta');
            if (coleta?.intercorrencia) linha.classList.add('com-intercorrencia');
            li.append(cabecalho, linha);
            if (coleta?.origem === 'planilha' && coleta.roteiro && p.roteiro && coleta.roteiro !== p.roteiro) {
                li.append(no('small', 'Registrada no roteiro ' + coleta.roteiro, 'roteiro-detalhe'));
            }
            return li;
        });
        const vazio = tipo.value === 'pj'
            ? 'Esta PJ não está em nenhum roteiro.'
            : (pjIds.length ? 'As PJs vinculadas não estão em nenhum roteiro.' : 'Sem PJ vinculada: nenhum roteiro para mostrar.');
        elemento('roteirosLista').replaceChildren(...(itens.length ? itens : [no('li', vazio, 'vazio')]));
        const pendentes = paradas.map(p => p.id_rota).filter(idRota => !consultados.has(idRota));
        if (pendentes.length) void consultarUltimasColetas(paradas.map(p => p.id_rota));
        elemento('roteirosStatus').textContent = paradas.length ? statusRemoto : '';
    }

    // Cada id_rota é consultado uma vez por abertura do cadastro; uma falha não
    // gera nova tentativa automática (o botão "Atualizar" ou a volta da
    // conexão tentam de novo).
    async function consultarUltimasColetas(idRotas) {
        const consulta = ++consultaPerfil;
        for (const idRota of idRotas) consultados.add(idRota);
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            statusRemoto = 'Sem conexão: mostrando só as coletas registradas neste aparelho.';
            elemento('roteirosStatus').textContent = statusRemoto;
            return;
        }
        statusRemoto = 'Consultando a última coleta na planilha…';
        elemento('roteirosStatus').textContent = statusRemoto;
        let resultado;
        try {
            resultado = await getUltimaColetaPontos(idRotas);
        } catch (error) {
            resultado = { ok: false, error: error.message };
        }
        if (consulta !== consultaPerfil) return;
        if (resultado.ok) {
            for (const item of resultado.data) ultimasRemotas.set(item.id_rota, item);
            statusRemoto = 'Última coleta conferida na planilha compartilhada.';
        } else {
            statusRemoto = 'Planilha indisponível (' + resultado.error + '): mostrando só as coletas registradas neste aparelho.';
        }
        renderRoteiros();
    }

    function abrirPessoa(pessoa = {}, { preservarVinculos = false } = {}) {
        if ((pessoa.id || '') !== id || tipo.value !== tipoEditor) {
            ultimasRemotas = new Map();
            consultados = new Set();
            statusRemoto = '';
            consultaPerfil++;
        }
        id = pessoa.id || '';
        tipoEditor = tipo.value;
        revisaoEditor = pessoa.rev;
        form.reset();
        if (!preservarVinculos) {
            elemento('vinculosLista').replaceChildren();
            buscaVinculo.value = '';
            papel.value = '';
            escolhaVinculo.value = '';
        }
        const pj = tipo.value === 'pj';
        elemento('editorPessoa').hidden = false;
        elemento('editorTipo').textContent = tipos[tipo.value];
        elemento('pessoaTitulo').textContent = pessoa.nome || 'Novo cadastro';
        elemento('retirarPessoa').hidden = !id;
        elemento('unidadesCampo').hidden = !pj;
        form.elements.namedItem('unidades').disabled = !pj;
        elemento('telefoneLabel').textContent = pj ? 'Telefone da PJ' : 'Telefone 1';
        elemento('telefoneAlternativoLabel').textContent = pj ? 'Telefone da PJ (alternativo)' : 'Telefone 2';
        for (const [campo] of camposPessoa) {
            const input = form.elements.namedItem(campo);
            if (campo === 'tipo') {
                definirTipoPessoa(input, pessoa[campo], tipo.value);
                continue;
            }
            input.defaultValue = input.value = pessoa[campo] ?? '';
        }
        cepConsulta = normalizarCep(pessoa.cep);
        elemento('cepStatus').textContent = '';
        renderPessoas();
        renderVinculos();
        renderRoteiros();
        if (window.matchMedia?.('(max-width: 900px)').matches) {
            elemento('editorPessoa').scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        form.elements.namedItem('nome').focus({ preventScroll: true });
    }

    function descreverVersao(conflito, registro, rotulo) {
        const bloco = no('section', '');
        bloco.append(no('h3', rotulo));
        if (!registro) {
            bloco.append(no('p', 'Registro ausente.'));
            return bloco;
        }
        const dados = conflito.tipo === 'vinculo'
            ? [['pj_id', 'PJ'], ['pf_id', 'PF'], ['tipo_contato', 'Papel']]
            : camposPessoa;
        const lista = no('ul', '');
        for (const [campo, nome] of dados) {
            if (!registro[campo] && !conflito.local?.[campo] && !conflito.remoto?.[campo]) continue;
            let valor = registro[campo];
            if (valor && (campo === 'pj_id' || campo === 'pf_id')) {
                const pessoa = db.listarEntidadesCadastro(campo.slice(0, 2), { incluirRetirados: true }).find(p => p.id === valor);
                valor = pessoa ? rotuloPessoa(pessoa) : valor;
            }
            lista.append(no('li', nome + ' — ' + (valor || 'vazio')));
        }
        lista.append(no('li', Number(registro.ativo) ? 'Ativo' : 'Retirado'));
        bloco.append(lista);
        return bloco;
    }

    function renderConflitos() {
        const conflitos = db.listarConflitosCadastro();
        elemento('conflitosClientes').hidden = !conflitos.length;
        elemento('conflitosLista').replaceChildren(...conflitos.map(c => {
            const item = no('article', '');
            const comparacao = no('div', '');
            comparacao.className = 'comparacao';
            comparacao.append(descreverVersao(c, c.local, 'Neste aparelho'), descreverVersao(c, c.remoto, 'Compartilhada'));
            const resolver = decisao => {
                if (tipo.value === c.tipo && id === c.id && !confirmarTroca()) return;
                executar(() => {
                    db.resolverConflitoCadastro(c.tipo, c.id, decisao);
                    if (tipo.value === c.tipo && id === c.id) {
                        id = '';
                        elemento('editorPessoa').hidden = true;
                    }
                });
            };
            item.append(no('p', tipos[c.tipo] + ' · ' + c.motivo), comparacao,
                botao('Aceitar versão compartilhada', () => {
                    if (confirm('Substituir a edição deste aparelho pela versão compartilhada?')) resolver('remoto');
                }), botao('Reaplicar edição local', () => resolver('local')));
            return item;
        }));
    }

    function atualizarStatus(texto, estado) {
        const total = db.listarOperacoesCadastroPendentes().length;
        const pendentes = total === 0 ? 'Tudo sincronizado' : total === 1 ? '1 alteração pendente' : total + ' alterações pendentes';
        status.textContent = pendentes + (texto ? ' · ' + texto : '');
        status.dataset.estado = estado || (total ? 'pendente' : 'ok');
    }

    function verificarRevisao() {
        if (!id) return;
        const atual = db.listarEntidadesCadastro(tipo.value).find(p => p.id === id);
        if (!atual || atual.rev !== revisaoEditor) {
            throw new Error('O cadastro mudou durante esta edição. Abra o registro novamente para conferir os dados atuais.');
        }
    }

    function confirmarTroca() {
        if (elemento('editorPessoa').hidden) return true;
        const campos = [...form.querySelectorAll('input'), ...elemento('vinculosLista').querySelectorAll('input')];
        const tipoCampo = form.elements.namedItem('tipo');
        const rascunho = campos.some(input => input.value !== input.defaultValue) ||
            tipoCampo.value !== tipoCampo.dataset.valorInicial || papel.value || escolhaVinculo.value;
        return !rascunho || confirm('Descartar as alterações ainda não salvas neste formulário?');
    }

    async function sincronizar() {
        if (sincronizando) {
            sincronizarNovamente = true;
            return;
        }
        sincronizando = atualizar.disabled = true;
        atualizarStatus('Sincronizando…', 'sincronizando');
        try {
            do {
                sincronizarNovamente = false;
                const resultado = await syncClientes(db);
                atualizarStatus(resultado.ok ? 'Sincronização concluída' : resultado.error, resultado.ok ? undefined : 'erro');
                renderPessoas();
                renderVinculos();
                renderRoteiros();
                renderConflitos();
            } while (sincronizarNovamente);
        } finally {
            sincronizando = atualizar.disabled = false;
        }
    }

    function executar(acao) {
        try {
            acao();
            mensagem.textContent = '✓ Alteração salva neste aparelho.';
            mensagem.dataset.tipo = 'ok';
            renderPessoas();
            renderVinculos();
            renderRoteiros();
            renderConflitos();
            atualizarStatus();
            void sincronizar();
        } catch (error) {
            const dependencias = error.dependencias || [];
            mensagem.dataset.tipo = 'erro';
            mensagem.textContent = [error.message, ...dependencias.map(dep => {
                if (dep.tipo === 'vinculo') {
                    const vinculo = vinculosDaPessoa(db, tipo.value, id).find(v => v.id === dep.id);
                    return 'Vínculo com ' + (vinculo?.pessoa?.nome || dep.id);
                }
                const ponto = db.getClienteByIdRota(dep.id);
                const roteiro = db.getRoteiros().find(r => r.id === ponto?.roteiro_id);
                return 'Parada ' + dep.id + (roteiro ? ' no roteiro ' + roteiro.nome : '');
            })].join('\n');
        }
    }

    const botoesTipo = [...document.querySelectorAll('.segmented [data-tipo]')];
    const marcarTipo = () => botoesTipo.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tipo === tipo.value)));
    for (const b of botoesTipo) {
        b.addEventListener('click', () => {
            if (tipo.value === b.dataset.tipo) return;
            tipo.value = b.dataset.tipo;
            tipo.dispatchEvent(new Event('change'));
        });
    }
    tipo.addEventListener('change', () => {
        if (!confirmarTroca()) {
            tipo.value = tipoEditor;
            marcarTipo();
            return;
        }
        marcarTipo();
        id = '';
        tipoEditor = tipo.value;
        quantidade = pagina;
        mensagem.textContent = '';
        elemento('editorPessoa').hidden = true;
        renderPessoas();
    });
    busca.addEventListener('input', () => { quantidade = pagina; renderPessoas(); });
    elemento('maisPessoas').addEventListener('click', () => { quantidade += pagina; renderPessoas(); });
    elemento('novaPessoa').addEventListener('click', () => { if (confirmarTroca()) abrirPessoa(); });
    elemento('retirarPessoa').addEventListener('click', () => {
        if (!confirm('Retirar o cadastro de ' + form.elements.namedItem('nome').value + '?')) return;
        executar(() => {
            verificarRevisao();
            db.retirarEntidadeCadastro(tipo.value, id);
            id = '';
            elemento('editorPessoa').hidden = true;
        });
    });
    form.addEventListener('submit', event => {
        event.preventDefault();
        executar(() => {
            verificarRevisao();
            abrirPessoa(salvarPessoa(db, tipo.value, id, Object.fromEntries(new FormData(form))), { preservarVinculos: true });
        });
    });

    // Busca automática de endereço pelo ViaCEP quando o usuário edita o CEP.
    // Logradouro e bairro são readonly: só o ViaCEP os preenche. Consulta só
    // acontece se o CEP mudou desde a abertura do registro (nunca sobrescreve
    // o que já está salvo ao apenas abrir). Falha de rede/CEP inválido não
    // bloqueia o formulário: só informa no status.
    const cepInput = form.elements.namedItem('cep');
    const cepStatus = elemento('cepStatus');
    async function buscarCep() {
        const cep = normalizarCep(cepInput.value);
        cepStatus.textContent = '';
        if (cep.length !== 8) return;
        if (cep === cepConsulta) return;
        cepStatus.textContent = 'Consultando CEP…';
        try {
            const resp = await fetch(`https://viacep.com.br/ws/${cep}/json/`);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const data = await resp.json();
            if (data.erro) {
                cepStatus.textContent = 'CEP não encontrado.';
                return;
            }
            form.elements.namedItem('logradouro').value = data.logradouro || '';
            form.elements.namedItem('bairro').value = data.bairro || '';
            cepConsulta = cep;
            const partes = [data.logradouro, data.bairro, data.localidade, data.uf].filter(Boolean);
            cepStatus.textContent = partes.length ? `✓ ${partes.join(', ')}` : 'CEP válido.';
        } catch {
            cepStatus.textContent = 'Sem conexão com o ViaCEP — preencha o endereço no campo de texto livre.';
        }
    }
    cepInput.addEventListener('blur', () => void buscarCep());
    cepInput.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); void buscarCep(); }
    });
    buscaVinculo.addEventListener('input', renderOpcoesVinculo);
    elemento('vinculoForm').addEventListener('submit', event => {
        event.preventDefault();
        const pj_id = tipo.value === 'pj' ? id : escolhaVinculo.value;
        const pf_id = tipo.value === 'pf' ? id : escolhaVinculo.value;
        executar(() => {
            db.salvarEntidadeCadastro('vinculo', { pj_id, pf_id, tipo_contato: papel.value.trim() });
            papel.value = '';
            escolhaVinculo.value = '';
        });
    });
    atualizar.addEventListener('click', sincronizar);
    elemento('atualizarRoteiros').addEventListener('click', () => {
        consultados = new Set();
        renderRoteiros();
    });

    db.init().then(() => {
        renderPessoas();
        renderConflitos();
        atualizarStatus();
        atualizar.disabled = false;
        elemento('novaPessoa').disabled = false;
        window.addEventListener('online', () => {
            consultados = new Set();
            void sincronizar();
        });
        if (navigator.onLine) void sincronizar();
    }).catch(error => {
        status.textContent = error.message;
        status.dataset.estado = 'erro';
    });
}

if (typeof document !== 'undefined' && elemento('clientesApp')) abrirCadastro();

