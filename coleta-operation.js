import db, { newUuid } from './database.js';
import { sendChecklistToDrive, getUltimaColeta, getUltimasQuantidades, getLastRoteirosDriveSyncLabel, syncNovidadesRoteiro } from './google-sync.js';
import { listarNovidades, desenharResumoNovidades, tituloNovidades } from './roteiro-novidades.js';
import { operationalToday, validCivilDate } from './dashboard-metrics.js';
import { startColetaSync } from './coleta-sync.js';

let currentClients = [];
let sessionData = {};
let currentSort = 'ordem';
let currentFilter = 'all';
let activeClientId = null;
let previousRouteId = '';
let operationSaved = false;
let syncState = 'idle';
let ultimaColetaData = null;
let ultimasQuantidades = {};
let checklistDataReady = null;
let checklistContext = null;
let checklistRequestId = 0;
let operationId = null;
let syncIds = {};
let savedSyncIds = new Set();
let coletaSyncCoordinator = null;
export function parseOperationQuantity(value) {
    if (value === '' || value === null || value === undefined) return 0;
    const text = String(value).trim();
    if (!/^\d+$/.test(text)) return null;
    const quantity = Number(text);
    return Number.isSafeInteger(quantity) && quantity >= 0 ? quantity : null;
}
export function validOperationDate(value, today = operationalToday()) {
    return validCivilDate(value) && value <= today;
}

async function init() {
    await db.init();
    document.getElementById('syncFreshness').textContent = getLastRoteirosDriveSyncLabel();

    const routeSelect = document.getElementById('routeSelect');
    const idSearch = document.getElementById('idSearch');
    const quickQty = document.getElementById('quickQty');
    const quickIssue = document.getElementById('quickIssue');
    const navToggle = document.getElementById('navToggle');
    const hamburger = document.querySelector('.hamburger-icon');

    document.getElementById('opDate').value = operationalToday();
    db.getRoteiros().forEach(route => {
        const option = document.createElement('option');
        option.value = route.id;
        option.textContent = route.nome;
        routeSelect.appendChild(option);
    });

    routeSelect.addEventListener('change', () => {
        const nextRouteId = routeSelect.value;
        if (hasUnsavedEntries() && !confirm('Existem registros não salvos. Deseja trocar de roteiro e descartá-los?')) {
            routeSelect.value = previousRouteId;
            return;
        }
        if (document.getElementById('checklistModal').classList.contains('open')) closeChecklistModal();
        loadRoute(nextRouteId);
    });
    document.getElementById('sortSelect').addEventListener('change', event => {
        currentSort = event.target.value;
        renderList();
    });
    document.getElementById('btnSave').addEventListener('click', saveOperation);
    document.getElementById('btnRegister').addEventListener('click', commitQuickEntry);
    document.getElementById('btnChecklist').addEventListener('click', openChecklistModal);
    document.getElementById('btnChecklistCancel').addEventListener('click', closeChecklistModal);
    document.getElementById('btnChecklistDownload').addEventListener('click', downloadChecklist);
    document.getElementById('btnChecklistSend').addEventListener('click', sendChecklistToDriveHandler);
    document.getElementById('btnRetrySync').addEventListener('click', () => coletaSyncCoordinator.refresh());

    idSearch.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            selectClientById(idSearch.value);
        }
    });
    idSearch.addEventListener('input', clearEntryError);
    quickQty.addEventListener('keydown', event => handleEntryKey(event));
    quickIssue.addEventListener('keydown', event => handleEntryKey(event));

    hamburger.setAttribute('aria-expanded', 'false');
    hamburger.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            navToggle.checked = !navToggle.checked;
            hamburger.setAttribute('aria-expanded', String(navToggle.checked));
        }
    });
    navToggle.addEventListener('change', () => hamburger.setAttribute('aria-expanded', String(navToggle.checked)));

    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        if (document.getElementById('checklistModal').classList.contains('open')) {
            closeChecklistModal();
        } else if (activeClientId !== null) {
            if (hasActiveFormEdits() && !confirm('Descartar a digitação deste ponto?')) return;
            resetQuickEntry(true);
        } else {
            navToggle.checked = false;
            hamburger.setAttribute('aria-expanded', 'false');
        }
    });
    document.getElementById('checklistModal').addEventListener('click', event => {
        if (event.target.id === 'checklistModal') closeChecklistModal();
    });
    window.addEventListener('beforeunload', event => {
        if (!hasUnsavedEntries()) return;
        event.preventDefault();
        event.returnValue = '';
    });

    coletaSyncCoordinator = startColetaSync(db, {
        onState(state) {
            if (operationSaved && state === 'syncing') syncState = 'pending';
            updateSaveState();
        },
        onResult(result) {
            const pendingIds = new Set(db.getUnsyncedColetas().map(item => item.sync_id));
            const currentPending = [...savedSyncIds].some(id => pendingIds.has(id));
            if (operationSaved) syncState = currentPending ? 'error' : 'saved';
            if (result.ok && !currentPending && savedSyncIds.size) showToast('Operação salva e sincronizada.');
            else if (!result.ok && currentPending) showToast('Salvo localmente. Sincronização pendente.');
            updateSaveState();
        }
    });

    updateStats();
    updateSaveState();
}

function handleEntryKey(event) {
    if (event.key === 'Enter') {
        event.preventDefault();
        commitQuickEntry();
    }
}

function loadRoute(routeId) {
    previousRouteId = routeId;
    currentClients = routeId ? db.getClientesByRoteiro(routeId) : [];
    sessionData = {};
    ultimasQuantidades = {};
    activeClientId = null;
    currentSort = 'ordem';
    currentFilter = 'all';
    operationSaved = false;
    operationId = newUuid();
    syncIds = {};
    savedSyncIds = new Set();
    syncState = 'idle';

    document.getElementById('sortSelect').value = 'ordem';
    document.getElementById('entryPanel').hidden = !routeId || currentClients.length === 0;
    document.getElementById('opDate').disabled = false;
    resetQuickEntry(false);

    if (!routeId) {
        renderEmpty('Nenhum roteiro selecionado', 'Escolha um roteiro para iniciar a operação.');
    } else if (currentClients.length === 0) {
        renderEmpty('Roteiro sem pontos cadastrados', 'Cadastre pontos em Gestão de Roteiros antes de iniciar.');
    } else {
        renderList();
        requestAnimationFrame(() => document.getElementById('idSearch').focus());
    }
    updateStats();
    updateSaveState();
}

function normalizeId(value) {
    return String(value ?? '').trim().toLocaleLowerCase('pt-BR');
}

function clientKey(client) {
    return String(client.id_rota);
}

function selectClientById(rawId) {
    const normalizedId = normalizeId(rawId);
    if (!normalizedId) {
        showEntryError('Digite um ID para localizar o ponto.');
        return;
    }

    const client = currentClients.find(item => normalizeId(item.id_rota) === normalizedId);
    if (!client) {
        showEntryError(`ID ${String(rawId).trim()} não encontrado neste roteiro.`);
        document.getElementById('idSearch').select();
        return;
    }

    const nextClientId = clientKey(client);
    if (activeClientId !== null && activeClientId !== nextClientId && hasActiveFormEdits()) {
        commitQuickEntry();
        if (hasActiveFormEdits()) return;
    }

    activeClientId = nextClientId;
    const session = sessionData[activeClientId] || {};
    const entryClient = document.getElementById('entryClient');
    entryClient.querySelector('strong').textContent = client.cliente;
    entryClient.querySelector('span').textContent = formatAddress(client);
    entryClient.classList.add('selected');

    document.getElementById('quickQty').disabled = false;
    document.getElementById('quickIssue').disabled = false;
    document.getElementById('btnRegister').disabled = false;
    document.getElementById('quickQty').value = session.qty > 0 ? session.qty : '';
    document.getElementById('quickIssue').value = session.issue || '';
    clearEntryError();
    renderList();

    requestAnimationFrame(() => {
        const row = [...document.querySelectorAll('tr[data-id]')].find(item => item.dataset.id === activeClientId);
        if (row) row.scrollIntoView({ block: 'nearest' });
        const qtyInput = document.getElementById('quickQty');
        qtyInput.focus();
        qtyInput.select();
    });
}

function commitQuickEntry() {
    if (activeClientId === null || operationSaved) return;

    const quantityValue = document.getElementById('quickQty').value;
    const quantity = parseOperationQuantity(quantityValue);
    const issue = document.getElementById('quickIssue').value.trim();
    if (quantity === null) {
        showEntryError('Informe uma quantidade válida.');
        document.getElementById('quickQty').focus();
        return;
    }

    setSessionEntry(activeClientId, quantity, issue);
    resetQuickEntry(true);
}

function setSessionEntry(id, quantity, issue) {
    if (quantity > 0 || issue) {
        sessionData[id] = { qty: quantity, issue };
    } else {
        delete sessionData[id];
    }
    syncState = 'idle';
    renderList();
    updateStats();
    updateSaveState();
}

function resetQuickEntry(focusSearch) {
    activeClientId = null;
    const idSearch = document.getElementById('idSearch');
    const quickQty = document.getElementById('quickQty');
    const quickIssue = document.getElementById('quickIssue');
    const entryClient = document.getElementById('entryClient');

    idSearch.value = '';
    quickQty.value = '';
    quickIssue.value = '';
    quickQty.disabled = true;
    quickIssue.disabled = true;
    document.getElementById('btnRegister').disabled = true;
    entryClient.querySelector('strong').textContent = 'Nenhum ponto selecionado';
    entryClient.querySelector('span').textContent = 'Digite um ID para localizar o ponto';
    entryClient.classList.remove('selected');
    clearEntryError();
    if (currentClients.length > 0) renderList();

    if (focusSearch && !operationSaved && !document.getElementById('entryPanel').hidden) {
        requestAnimationFrame(() => idSearch.focus());
    }
}

function renderEmpty(title, message) {
    document.getElementById('listContainer').innerHTML = `
        <div class="empty-state">
            <h2>${escapeHTML(title)}</h2>
            <p>${escapeHTML(message)}</p>
        </div>
    `;
}

function numericOrder(value) {
    const normalized = String(value ?? '').trim().replace(',', '.');
    const order = Number(normalized);
    return Number.isFinite(order) ? order : Number.MAX_SAFE_INTEGER;
}

function compareOrder(a, b) {
    return numericOrder(a.ordem) - numericOrder(b.ordem)
        || String(a.ordem ?? '').localeCompare(String(b.ordem ?? ''), 'pt-BR', { numeric: true })
        || clientKey(a).localeCompare(clientKey(b), 'pt-BR', { numeric: true });
}

function sortClients(list) {
    const sorted = [...list];
    if (currentSort === 'alfabetica') {
        sorted.sort((a, b) => String(a.cliente).localeCompare(String(b.cliente), 'pt-BR'));
    } else if (currentSort === 'quantidade') {
        sorted.sort((a, b) => {
            const qtyA = (sessionData[clientKey(a)] || {}).qty || 0;
            const qtyB = (sessionData[clientKey(b)] || {}).qty || 0;
            return qtyB - qtyA || compareOrder(a, b);
        });
    } else {
        sorted.sort(compareOrder);
    }
    return sorted;
}

function filterClients(list) {
    return list.filter(client => {
        const session = sessionData[clientKey(client)] || {};
        const done = session.qty > 0;
        const hasIssue = Boolean(session.issue && session.issue.trim());
        if (currentFilter === 'pending') return !done;
        if (currentFilter === 'done') return done;
        if (currentFilter === 'issues') return hasIssue;
        return true;
    });
}

function renderList() {
    if (currentClients.length === 0) return;

    const clientsToShow = filterClients(sortClients(currentClients));
    const container = document.getElementById('listContainer');
    const routeSelect = document.getElementById('routeSelect');
    // Novidades refletem o roteiro inteiro (igual ao PDF), não a visão filtrada: o aviso
    // pode contar pontos que o filtro atual esconde.
    const novidades = listarNovidades(db, routeSelect.value, currentClients);
    const novosIds = new Set(novidades.map(n => n.id_rota));
    const rows = clientsToShow.map((client, index) => {
        const id = clientKey(client);
        const session = sessionData[id] || {};
        const done = session.qty > 0;
        const hasIssue = Boolean(session.issue && session.issue.trim());
        const statusClass = hasIssue ? 'issue' : done ? 'done' : '';
        const statusLabel = hasIssue ? 'Intercorrência' : done ? 'Coletado' : 'Pendente';
        const disabled = operationSaved ? 'disabled' : '';
        return `
            <tr data-id="${escapeHTML(id)}" class="${done ? 'done' : ''} ${activeClientId === id ? 'selected' : ''}">
                <td class="mono">${escapeHTML(client.ordem || index + 1)}</td>
                <td class="mono">${escapeHTML(id)}</td>
                <td><div class="client-cell">${novosIds.has(String(client.id_rota)) ? '<span class="novo-badge">NOVO</span>' : ''}<span class="client-name" title="${escapeHTML(client.cliente)}">${escapeHTML(client.cliente)}</span></div></td>
                <td><span class="address" title="${escapeHTML(formatAddress(client))}">${escapeHTML(formatAddress(client))}</span></td>
                <td><input type="number" min="0" class="table-input table-qty" data-role="qty" value="${session.qty > 0 ? session.qty : ''}" ${disabled}></td>
                <td><input type="text" class="table-input" data-role="issue" value="${escapeHTML(session.issue || '')}" placeholder="Sem intercorrência" ${disabled}></td>
                <td><span class="status-badge ${statusClass}"><span class="status-dot"></span>${statusLabel}</span></td>
            </tr>
        `;
    }).join('');
    const tableRows = rows || `
        <tr class="filter-empty-row">
            <td colspan="7">
                <div class="filter-empty" role="status">
                    <strong>Nenhum ponto neste filtro</strong>
                    <span>Selecione outro filtro para continuar.</span>
                </div>
            </td>
        </tr>
    `;

    const aviso = novidades.length
        ? `<div class="novidades-aviso" role="status">${escapeHTML(tituloNovidades(novidades.length))}</div>`
        : '';
    container.innerHTML = `
        ${aviso}
        <div class="table-toolbar">
            <h2>Pontos do roteiro</h2>
            <div class="filter-group" aria-label="Filtrar pontos">
                <button type="button" class="filter-btn ${currentFilter === 'all' ? 'active' : ''}" data-filter="all">Todos</button>
                <button type="button" class="filter-btn ${currentFilter === 'pending' ? 'active' : ''}" data-filter="pending">Pendentes</button>
                <button type="button" class="filter-btn ${currentFilter === 'done' ? 'active' : ''}" data-filter="done">Coletados</button>
                <button type="button" class="filter-btn ${currentFilter === 'issues' ? 'active' : ''}" data-filter="issues">Intercorrências</button>
            </div>
        </div>
        <div class="table-container">
            <table>
                <thead><tr>
                    <th class="col-order">Ordem</th>
                    <th class="col-id">ID</th>
                    <th class="col-client">Cliente</th>
                    <th class="col-address">Endereço</th>
                    <th class="col-qty">Qtd.</th>
                    <th class="col-issue">Intercorrência</th>
                    <th class="col-status">Status</th>
                </tr></thead>
                <tbody>${tableRows}</tbody>
            </table>
        </div>
    `;

    bindTableEvents();
}

function bindTableEvents() {
    document.querySelectorAll('.filter-btn').forEach(button => {
        button.addEventListener('click', () => {
            currentFilter = button.dataset.filter;
            renderList();
        });
    });

    document.querySelectorAll('tbody tr[data-id]').forEach(row => {
        const id = row.dataset.id;
        const qtyInput = row.querySelector('[data-role="qty"]');
        const issueInput = row.querySelector('[data-role="issue"]');

        row.addEventListener('click', event => {
            if (event.target.matches('input') || operationSaved) return;
            selectClientById(id);
        });

        const updateFromRow = () => {
            const quantity = parseOperationQuantity(qtyInput.value);
            if (quantity === null) {
                showEntryError('Informe uma quantidade inteira, não negativa e segura.');
                qtyInput.focus();
                return;
            }
            setSessionEntry(id, quantity, issueInput.value.trim());
        };
        qtyInput.addEventListener('change', updateFromRow);
        issueInput.addEventListener('change', updateFromRow);
        [qtyInput, issueInput].forEach(input => {
            input.addEventListener('keydown', event => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    updateFromRow();
                    requestAnimationFrame(() => document.getElementById('idSearch').focus());
                    return;
                }
                if (event.key === 'Tab' && !event.shiftKey) {
                    // renderList() rebuilds the whole table on commit, which destroys
                    // the field the browser was about to focus mid-Tab. Commit first,
                    // then manually focus the next field once the new DOM exists.
                    event.preventDefault();
                    updateFromRow();
                    requestAnimationFrame(() => focusNextRowField(id, input === qtyInput ? 'issue' : 'next-qty'));
                }
            });
        });
    });
}

function focusNextRowField(currentId, target) {
    if (target === 'issue') {
        document.querySelector(`tr[data-id="${CSS.escape(currentId)}"] [data-role="issue"]`)?.focus();
        return;
    }

    const rowsEls = [...document.querySelectorAll('tbody tr[data-id]')];
    const idx = rowsEls.findIndex(r => r.dataset.id === currentId);
    const nextQty = idx !== -1 ? rowsEls[idx + 1]?.querySelector('[data-role="qty"]') : null;
    (nextQty || document.getElementById('idSearch')).focus();
}

function updateStats() {
    const total = currentClients.length;
    let done = 0;
    let totalQty = 0;
    let issues = 0;

    Object.values(sessionData).forEach(entry => {
        if (entry.qty > 0) done++;
        totalQty += entry.qty || 0;
        if (entry.issue && entry.issue.trim()) issues++;
    });

    document.getElementById('s-total').textContent = total;
    document.getElementById('s-done').textContent = done;
    document.getElementById('s-qty').textContent = totalQty;
    document.getElementById('s-issues').textContent = issues;
    document.getElementById('s-pending').textContent = Math.max(total - done, 0);
    document.getElementById('progressFill').style.width = total ? `${Math.round((done / total) * 100)}%` : '0%';
}

function getEntries() {
    return Object.entries(sessionData).filter(([, entry]) => entry.qty > 0 || (entry.issue && entry.issue.trim()));
}

function hasUnsavedEntries() {
    return !operationSaved && (getEntries().length > 0 || hasActiveFormEdits());
}
function hasActiveFormEdits() {
    if (activeClientId === null) return false;
    return Boolean(document.getElementById('quickQty')?.value.trim() || document.getElementById('quickIssue')?.value.trim());
}

function hasInvalidTableQuantity() {
    const invalid = [...document.querySelectorAll('tbody tr[data-id] [data-role="qty"]')]
        .find(input => parseOperationQuantity(input.value) === null);
    if (!invalid) return false;
    showEntryError('Corrija a quantidade inválida antes de salvar.');
    invalid.focus();
    return true;
}

function updateSaveState() {
    const entries = getEntries();
    const button = document.getElementById('btnSave');
    const label = document.getElementById('btnSaveLabel');
    const summary = document.getElementById('saveSummary');
    const indicator = document.getElementById('syncIndicator');
    const retry = document.getElementById('btnRetrySync');
    const countLabel = entries.length === 1 ? '1 registro' : `${entries.length} registros`;

    indicator.className = `sync-indicator ${syncState}`;
    retry.hidden = db.getUnsyncedColetas().length === 0;
    if (operationSaved) {
        button.disabled = true;
        label.textContent = 'Operação salva';
        const stateText = syncState === 'saved' ? 'sincronizado' : syncState === 'error' ? 'sincronização pendente' : 'sincronizando';
        summary.innerHTML = `<strong>${countLabel}</strong> salvos · ${stateText}`;
    } else {
        button.disabled = entries.length === 0;
        label.textContent = entries.length ? `Salvar operação · ${entries.length}` : 'Salvar operação';
        summary.innerHTML = `<strong>${countLabel}</strong> prontos para salvar`;
    }
}

async function saveOperation() {
    const date = document.getElementById('opDate').value;
    if (!validOperationDate(date)) {
        alert('Informe uma data civil válida, até hoje.');
        return;
    }
    if (hasInvalidTableQuantity()) return;
    if (activeClientId !== null && hasActiveFormEdits()) {
        commitQuickEntry();
        if (hasActiveFormEdits()) return;
    }
    const entries = getEntries();
    if (!date) {
        alert('Selecione a data da operação.');
        return;
    }
    if (entries.length === 0 || operationSaved) return;

    const routeSelect = document.getElementById('routeSelect');
    const roteiroNome = routeSelect.options[routeSelect.selectedIndex]?.textContent || '';

    try {
        const payload = entries.map(([id, entry]) => {
            const client = currentClients.find(item => clientKey(item) === id);
            return {
                id_rota: id,
                data: date,
                quantidade: entry.qty,
                intercorrencia: entry.issue || '',
                cliente: client ? client.cliente : '',
                roteiro: roteiroNome,
                sync_id: syncIds[id] || (syncIds[id] = newUuid())
            };
        });
        const savedColetas = await db.saveColetaOperation({ operationId, data: date, roteiro: roteiroNome, entries: payload });
        await db.flush({ exigirPersistencia: true });
        savedSyncIds = new Set(savedColetas.map(item => item.sync_id));

        operationSaved = true;
        syncState = 'pending';
        document.getElementById('opDate').disabled = true;
        resetQuickEntry(false);
        renderList();
        updateSaveState();
        showToast('Operação salva localmente.');
        coletaSyncCoordinator.refresh();
    } catch (error) {
        syncState = 'error';
        updateSaveState();
        alert(`Não foi possível salvar a operação: ${error.message}`);
    }
}

function showToast(message) {
    const toast = document.getElementById('toast');
    toast.textContent = message || 'Operação salva com sucesso!';
    toast.style.opacity = '1';
    setTimeout(() => { toast.style.opacity = '0'; }, 3000);
}

function showEntryError(message) {
    const search = document.getElementById('idSearch');
    document.getElementById('entryError').textContent = message;
    search.setAttribute('aria-invalid', 'true');
}

function clearEntryError() {
    document.getElementById('entryError').textContent = '';
    document.getElementById('idSearch').removeAttribute('aria-invalid');
}

function formatAddress(client) {
    const base = [client.logradouro, client.numero].filter(Boolean).join(', ');
    const completo = [base, client.complemento].filter(Boolean).join(' - ');
    return completo || 'Endereço não informado';
}

function escapeHTML(value) {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#039;');
}

// Pré-seleciona o tipo de resíduo cadastrado no roteiro, para a folha não sair
// com o tipo de outro roteiro. Um tipo que não está na lista vira uma opção
// extra, para o PDF imprimir exatamente o que o roteiro tem cadastrado.
function aplicarTipoResiduoDoRoteiro(roteiroId) {
    const select = document.getElementById('tipoResiduo');
    const roteiro = db.getRoteiros().find(r => String(r.id) === String(roteiroId));
    const porNome = roteiro && typeof window.getTipoResiduoPorRoteiro === 'function'
        ? window.getTipoResiduoPorRoteiro(roteiro.nome) : '';
    const tipo = String((roteiro && roteiro.tipo_residuo) || porNome || '').trim();
    select.querySelectorAll('option[data-do-roteiro]').forEach(option => option.remove());
    if (!tipo) return;
    const opcoes = [...select.options].map(option => option.value);
    let escolhido = typeof window.escolherOpcaoTipoResiduo === 'function'
        ? window.escolherOpcaoTipoResiduo(opcoes, tipo) : '';
    if (!escolhido) {
        const extra = document.createElement('option');
        extra.value = tipo;
        extra.textContent = tipo;
        extra.dataset.doRoteiro = '1';
        select.appendChild(extra);
        escolhido = tipo;
    }
    select.value = escolhido;
}

function openChecklistModal() {
    const routeSelect = document.getElementById('routeSelect');
    if (!routeSelect.value) {
        alert('Selecione um roteiro primeiro.');
        return;
    }
    document.getElementById('proxData').value = '';
    aplicarTipoResiduoDoRoteiro(routeSelect.value);
    document.getElementById('checklistModal').classList.add('open');
    requestAnimationFrame(() => document.getElementById('proxData').focus());

    const roteiroNome = routeSelect.options[routeSelect.selectedIndex]?.textContent || '';
    const requestId = ++checklistRequestId;
    checklistContext = { requestId, roteiroNome };
    ultimasQuantidades = {};
    // Carrega os dois dados do GAS SEQUENCIALMENTE (data da última coleta e
    // quantidades por ponto). Em paralelo, o GAS enfileira as duas execuções
    // e o tempo total dispara (medido ~154s), estourando o timeout do cliente
    // e resultando em "Não foi possível buscar". A promessa é guardada para
    // que a geração do PDF aguarde ambos antes de montar o documento (senão
    // "Qtd. Ant." sai em branco e "Recipientes Previstos: 0").
    checklistDataReady = (async () => {
        const novidades = await syncNovidadesRoteiro(db, routeSelect.value);
        if (requestId !== checklistContext?.requestId) return;
        await loadUltimaColeta(roteiroNome, requestId);
        await loadUltimasQuantidades(roteiroNome, requestId);
        if (requestId === checklistContext?.requestId && !novidades.ok) {
            document.getElementById('ultimaColeta').value += ` | Novidades: ${novidades.error || 'sincronização pendente'}`;
        }
    })();
}

async function waitForChecklistData(requestId = checklistContext?.requestId) {
    const ready = checklistDataReady;
    if (!ready) return false;
    await ready;
    return requestId === checklistContext?.requestId;
}

async function loadUltimaColeta(roteiroNome, contextId = checklistContext?.requestId) {
    const requestId = contextId;
    ultimaColetaData = null;
    const field = document.getElementById('ultimaColeta');
    const sendBtn = document.getElementById('btnChecklistSend');

    field.value = 'Buscando...';
    sendBtn.disabled = true;

    const result = await getUltimaColeta(roteiroNome);

    sendBtn.disabled = false;
    if (requestId !== checklistContext?.requestId) return;

    if (result.ok && result.data) {
        ultimaColetaData = result.data;
        field.value = formatDateBR(result.data);
    } else if (result.ok) {
        field.value = 'Nenhuma coleta anterior registrada';
    } else {
        field.value = `Não foi possível buscar: ${result.error || 'verifique a conexão'}`;
    }
}

async function loadUltimasQuantidades(roteiroNome, contextId = checklistContext?.requestId) {
    const requestId = contextId;
    const result = await getUltimasQuantidades(roteiroNome);
    if (requestId !== checklistContext?.requestId) return;
    if (!result.ok || !Array.isArray(result.data)) {
        const errMsg = result.error || 'resposta inesperada';
        console.warn('getUltimasQuantidades falhou:', errMsg, result);
        const field = document.getElementById('ultimaColeta');
        const dateText = field ? field.value : '';
        if (!dateText.includes('Não foi possível')) {
            field.value = dateText + ` | Qtd. Ant.: ${errMsg}`;
        }
        return;
    }

    const next = {};
    result.data.forEach(item => {
        const idRota = String(item.id_rota);
        if (idRota) next[idRota] = item.quantidade;
    });
    ultimasQuantidades = next;
    console.log('ultimasQuantidades carregadas:', result.data, '-> chaves:', Object.keys(next));
}

function closeChecklistModal() {
    checklistRequestId++;
    checklistContext = null;
    checklistDataReady = null;
    document.getElementById('checklistModal').classList.remove('open');
    document.getElementById('btnChecklist').focus();
}

function formatDateBR(dateStr) {
    if (!dateStr) return '____/____/________';
    const parts = dateStr.split('-');
    return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : dateStr;
}

function buildChecklistDoc() {
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
    const routeSelect = document.getElementById('routeSelect');
    const roteiroNome = routeSelect.options[routeSelect.selectedIndex]?.textContent || '';
    const clientes = db.getClientesByRoteiro(routeSelect.value);
    const novidades = listarNovidades(db, routeSelect.value, clientes);
    const novosIds = new Set(novidades.map(n => n.id_rota));
    const dataColeta = ultimaColetaData || '';
    const proxData = document.getElementById('proxData').value;
    const tipoResiduo = document.getElementById('tipoResiduo').value;
    const motorista = document.getElementById('checklistMotorista').value.trim();
    const veiculo = document.getElementById('checklistVeiculo').value.trim();

    console.log('buildChecklistDoc ultimasQuantidades:', ultimasQuantidades);
    let totalPrevisto = 0;
    const rows = clientes.map((client, index) => {
        const session = sessionData[clientKey(client)] || {};
        const qtdAnt = ultimasQuantidades[clientKey(client)]
            ?? db.getUltimaQuantidade(client.id_rota)
            ?? 0;
        if (qtdAnt > 0) totalPrevisto += qtdAnt;
        const logradouroCompleto = [client.logradouro, client.complemento].filter(Boolean).join(' - ');
        return [
            client.ordem || index + 1,
            novosIds.has(String(client.id_rota)) ? { content: `NOVO - ${client.cliente}`, styles: { fontStyle: 'bold' } } : client.cliente,
            logradouroCompleto,
            client.numero || '',
            client.cep || '',
            qtdAnt || '',
            '',
            session.issue || ''
        ];
    });

    // Impresso lido pelo motorista em campo: letras grandes, preto puro e
    // colunas de preenchimento em branco para a caneta aparecer.
    const margem = 8;
    const pageHeight = doc.internal.pageSize.getHeight();
    const larguraUtil = doc.internal.pageSize.getWidth() - margem * 2;
    doc.setTextColor(0);
    doc.setFont(undefined, 'bold');
    doc.setFontSize(22);
    const tituloLinhas = doc.splitTextToSize(`Checklist Coleta ${roteiroNome}`, larguraUtil);
    doc.text(tituloLinhas, margem, 15);
    let cabecalhoY = 15 + (tituloLinhas.length - 1) * 9 + 8;
    doc.setFontSize(13);
    [
        `Data da Coleta: ${formatDateBR(proxData)}     Coleta Anterior: ${formatDateBR(dataColeta)}`,
        `Tipo de Resíduo: ${tipoResiduo}     Total de Pontos: ${clientes.length}     Recipientes Previstos: ${totalPrevisto}`,
        [motorista && `Motorista: ${motorista}`, veiculo && `Veículo: ${veiculo}`].filter(Boolean).join('     ')
    ].filter(Boolean).forEach(texto => {
        const linhas = doc.splitTextToSize(texto, larguraUtil);
        doc.text(linhas, margem, cabecalhoY);
        cabecalhoY += linhas.length * 6;
    });

    const codigosProblemas = [
        '1. Recipiente ausente',
        '2. Recipiente em quantidade insuficiente',
        '3. Recipiente quebrado',
        '4. Recipiente preso em corrente',
        '5. Recipiente trancado no depósito',
        '6. Resíduo contaminado/misturado',
        '7. Sacolas/Sacos presentes no recipiente',
        '8. Outro'
    ];
    // Fixed bottom reserve, big enough for the per-page legend plus the
    // signature block (which only gets drawn once, on the final page).
    const footerReserve = 42;

    doc.autoTable({
        startY: desenharResumoNovidades(doc, novidades, { startY: cabecalhoY, bottomReserve: footerReserve }),
        rowPageBreak: 'avoid',
        head: [['Ord.', 'Cliente', 'Logradouro', 'Nº', 'CEP', 'Qtd. Ant.', 'Qtd. Coletada', 'Cód. Problema']],
        body: rows,
        theme: 'grid',
        styles: {
            fontSize: 13,
            cellPadding: 2,
            valign: 'middle',
            textColor: 0,
            lineColor: 0,
            lineWidth: 0.4
        },
        headStyles: { fillColor: 0, textColor: 255, fontStyle: 'bold', fontSize: 12, lineColor: 255 },
        alternateRowStyles: { fillColor: [235, 235, 235] },
        columnStyles: {
            0: { cellWidth: 15, halign: 'center', fontStyle: 'bold' },
            1: { fontStyle: 'bold', fontSize: 14 },
            3: { cellWidth: 19, halign: 'center', fontStyle: 'bold' },
            4: { cellWidth: 25, fontSize: 11 },
            5: { cellWidth: 17, halign: 'center', fontStyle: 'bold', fontSize: 14 },
            6: { cellWidth: 26, fillColor: 255 },
            7: { cellWidth: 26, fillColor: 255 }
        },
        margin: { top: 10, left: margem, right: margem, bottom: footerReserve },
        didDrawPage: () => {
            const titleY = pageHeight - footerReserve + 6;
            doc.setTextColor(0);
            doc.setFontSize(11);
            doc.setFont(undefined, 'bold');
            doc.text('Códigos de Problemas:', margem, titleY);
            doc.setFontSize(10);
            const colunasLegenda = [0, 67, 144, 222];
            codigosProblemas.forEach((codigo, i) => {
                doc.text(codigo, margem + colunasLegenda[i % 4], titleY + 6 + Math.floor(i / 4) * 5);
            });
        }
    });

    const signatureY = pageHeight - 14;
    doc.setFontSize(12);
    doc.setLineWidth(0.4);
    doc.setDrawColor(0);
    [['Motorista', 75], ['Supervisor', 222]].forEach(([papel, centro]) => {
        doc.line(centro - 40, signatureY, centro + 40, signatureY);
        doc.text(papel, centro, signatureY + 6, { align: 'center' });
    });

    return {
        doc,
        filename: `Checklist_${roteiroNome}_${proxData || 'sem-data'}.pdf`
    };
}

async function downloadChecklist() {
    const requestId = checklistContext?.requestId;
    if (!await waitForChecklistData(requestId)) return;
    const { doc, filename } = buildChecklistDoc();
    const tauri = window.__TAURI__;
    if (tauri && tauri.core && typeof tauri.core.invoke === 'function') {
        const pdfBase64 = doc.output('datauristring').split(',')[1];
        tauri.core.invoke('save_checklist_pdf', { pdfBase64, filename })
            .then(path => alert(`PDF baixado: ${path}`))
            .catch(error => alert(`Não foi possível baixar o PDF: ${error}`));
        return;
    }
    doc.save(filename);
}

async function sendChecklistToDriveHandler() {
    if (!document.getElementById('proxData').value) {
        alert('Preencha a data da próxima coleta para enviar ao Drive.');
        return;
    }

    const requestId = checklistContext?.requestId;
    if (!await waitForChecklistData(requestId)) return;
    const { doc, filename } = buildChecklistDoc();
    const pdfBase64 = doc.output('datauristring').split(',')[1];
    const result = await sendChecklistToDrive(filename, pdfBase64);
    if (result.ok && !result.warning) {
        alert('Checklist enviado para o Drive com sucesso!');
        closeChecklistModal();
    } else if (result.ok) {
        alert(`Checklist novo enviado, mas a substituição ficou incompleta: ${result.warning}`);
    } else {
        alert(`Falha ao enviar: ${result.error || 'erro desconhecido'}`);
    }
}

init();
