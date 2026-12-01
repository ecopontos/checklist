import db, { newUuid } from './database.js';
import { getIntercorrenciasAtuais, checkAndImportRoteiros, syncCadastro } from './google-sync.js';
import { buildWhatsappDestinations, buildWhatsappMessage, buildWhatsappQueue, summarizeWhatsappItems } from './whatsapp-campaign.js';

let activeCampaign = null;
let contactDirectory = [];
let occurrences = null;
let queue = [];
let deferredItems = [];
let refreshPromise = null;
let busy = false;
let ready = false;
let selectedPhoneSlot = null;
let displayedItemId = null;
const selectedOccurrences = new Set();
const selectedRecipients = new Map();
const statusLabels = { pending: 'Pendente', opened: 'Aguardando confirmação', confirmed: 'Confirmado', deferred: 'Adiado', blocked: 'Bloqueado', dismissed: 'Resolvido', linked: 'Vinculado a envio anterior' };
const element = id => document.getElementById(id);
const PERIOD_STORAGE_KEY = 'app3_whatsapp_periodo_dias';
function currentPeriodDays() {
    const value = Number(element('queuePeriodFilter').value);
    return [30, 60, 90].includes(value) ? value : 90;
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
}

function setError(id, message = '') {
    element(id).textContent = message;
    element(id).hidden = !message;
}

function civilDate(value) {
    return String(value || '').replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1');
}

function currentItem() {
    return activeCampaign?.items.find(item => item.status === 'pending' || item.status === 'opened');
}

function reconcileQueue() {
    deferredItems = db.getDeferredWhatsappItems();
    queue = buildWhatsappQueue({ occurrences: occurrences || [], contacts: contactDirectory,
        confirmedOccurrenceIds: db.getConfirmedWhatsappOccurrenceIds(),
        dismissedOccurrenceIds: db.getDismissedWhatsappOccurrenceIds(),
        activeItems: activeCampaign?.items || [] });
    const selectable = new Map(queue.filter(item => !item.itemId && !item.blockedReason && !item.dismissed)
        .map(item => [item.occurrenceId, item]));
    for (const id of selectedOccurrences) {
        if (!selectable.has(id) || selectable.get(id).candidates) selectedOccurrences.delete(id);
    }
    for (const [id, recipients] of selectedRecipients) {
        const item = selectable.get(id);
        if (!item?.candidates) {
            selectedRecipients.delete(id);
            continue;
        }
        for (const key of recipients) {
            if (!item.candidates.some(candidate => candidate.candidateId === key && candidate.digits)) recipients.delete(key);
        }
        if (!recipients.size) selectedRecipients.delete(id);
    }
    const route = element('queueRouteFilter').value;
    const routes = [...new Set(queue.map(item => item.roteiro).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
    element('queueRouteFilter').innerHTML = '<option value="">Todos os roteiros</option>' + routes.map(name =>
        `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('');
    element('queueRouteFilter').value = routes.includes(route) ? route : '';
    renderQueue();
}

function renderQueue() {
    const counts = summarizeWhatsappItems(queue.filter(item => !item.dismissed));
    const pending = counts.pending + counts.opened + counts.deferred + counts.blocked;
    for (const [id, count] of [['queuePendingCount', pending], ['queueOpenedCount', counts.opened], ['queueConfirmedCount', counts.confirmed]]) {
        element(id).textContent = occurrences === null && !activeCampaign ? '—' : String(count);
    }
    const search = element('queueSearch').value.trim().toLocaleLowerCase('pt-BR');
    const route = element('queueRouteFilter').value;
    const showDismissed = !!element('showDismissedToggle').checked;
    const filtered = queue.filter(item => (showDismissed || !item.dismissed) &&
        (!route || item.roteiro === route) &&
        `${item.cliente} ${item.intercorrencia} ${item.roteiro}`.toLocaleLowerCase('pt-BR').includes(search));
    element('queueList').innerHTML = filtered.map(item => {
        const status = item.dismissed ? 'dismissed' : (item.blockedReason ? 'blocked' : item.duplicateOf ? 'linked' : item.status);
        const disabled = busy || !!activeCampaign || !!item.blockedReason || !!item.itemId || !!item.dismissed;
        const rowAction = item.dismissed
            ? `<button class="btn btn-outline" data-action="desfazer-resolucao" data-occurrence-id="${escapeHtml(item.occurrenceId)}" ${busy ? 'disabled' : ''}>Desfazer</button>`
            : (!item.itemId && !item.blockedReason
                ? `<button class="btn btn-outline" data-action="resolver-ocorrencia" data-occurrence-id="${escapeHtml(item.occurrenceId)}" ${busy || !!activeCampaign ? 'disabled' : ''}>Resolver</button>`
                : '');
        const occurrenceId = escapeHtml(item.occurrenceId);
        const legacyCheckbox = item.candidates ? '' : `<input type="checkbox"
            aria-label="Selecionar ${escapeHtml(item.cliente)}" data-change-action="alternar-ocorrencia" data-occurrence-id="${occurrenceId}"
            ${selectedOccurrences.has(item.occurrenceId) ? 'checked' : ''} ${disabled ? 'disabled' : ''}>`;
        const recipients = item.candidates?.map(candidate => {
            const key = escapeHtml(candidate.candidateId);
            const label = escapeHtml(recipientLabel(candidate));
            if (!candidate.digits) return `<div class="queue-meta">${label} · Sem telefone válido</div>`;
            return `<label><input type="checkbox" data-change-action="alternar-destinatario"
                data-occurrence-id="${occurrenceId}" data-candidate-id="${key}"
                ${selectedRecipients.get(item.occurrenceId)?.has(candidate.candidateId) ? 'checked' : ''}
                ${disabled ? 'disabled' : ''}>
                <span>${label} · ${escapeHtml(candidate.exibicao || candidate.digits)}</span></label>`;
        }).join('') || '';
        return `<article class="queue-row status-${escapeHtml(status)}">
            <div>${legacyCheckbox}<strong>${escapeHtml(item.cliente)}</strong><br>
                <span class="queue-meta">${escapeHtml(item.roteiro)} · ${escapeHtml(civilDate(item.data))}</span>
            </div><p>${escapeHtml(item.intercorrencia)}</p>${recipients}
            <p class="queue-meta">${escapeHtml(statusLabels[status] || status)}${item.blockedReason ? `: ${escapeHtml(item.blockedReason)}` : ''}</p>
            ${rowAction}</article>`;
    }).join('') || `<p class="hint">${occurrences === null ? 'Aguardando consulta à fonte. A campanha local continua disponível.' :
        queue.length ? 'Nenhum item corresponde aos filtros.' : 'Nenhuma pendência na fonte consultada.'}</p>`;
    const selectionCount = selectedOccurrences.size + selectedRecipients.size;
    element('queueSelection').textContent = activeCampaign ? 'Retome a campanha abaixo antes de iniciar outra.' :
        `${selectionCount} ocorrência(s) selecionada(s) · ${counts.blocked} bloqueada(s)`;
    element('startCampaignButton').disabled = !ready || busy || !!refreshPromise || !!activeCampaign || !selectionCount;
    element('campaignComposer').hidden = !!activeCampaign;
    element('deferredWhatsappPanel').hidden = !!activeCampaign || !deferredItems.length;
    element('deferredWhatsappList').innerHTML = deferredItems.map(item => {
        const phone = item.phones[0];
        return `<article class="queue-row"><strong>${escapeHtml(item.cliente)}</strong>
            <p class="queue-meta">${escapeHtml(item.roteiro)} · ${escapeHtml(civilDate(item.coletaData))}</p>
            <p>${escapeHtml(recipientNames(phone))} · ${escapeHtml(phone.exibicao || phone.digits)}</p>
            <pre>${escapeHtml(item.message)}</pre>
            <button class="btn btn-outline" data-action="retomar-envio-adiado" data-item-id="${escapeHtml(item.itemId)}"
                ${busy ? 'disabled' : ''}>Retomar envio</button></article>`;
    }).join('');
}

function recipientLabel(recipient) {
    return [recipient.nome, recipient.papel].filter(Boolean).join(' · ');
}

function recipientNames(phone) {
    return (phone?.recipients || []).map(recipientLabel).join(', ');
}

function linkedCount(summary) {
    return summary.linked ? ` · ${summary.linked} vinculado(s) a envio anterior` : '';
}

function renderActiveCampaign() {
    element('campaignPanel').hidden = !activeCampaign;
    if (!activeCampaign) return;
    const item = currentItem();
    const summary = summarizeWhatsappItems(activeCampaign.items);
    element('campaignProgress').textContent = `${summary.confirmed} confirmado(s), ${summary.deferred} adiado(s) de ${summary.total} envio(s)${linkedCount(summary)}. Retomada salva neste dispositivo.`;
    element('campaignCurrent').hidden = !item;
    element('completeCampaignButton').hidden = !!item;
    element('completeCampaignButton').disabled = busy;
    if (!item) return;
    if (displayedItemId !== item.itemId) {
        displayedItemId = item.itemId;
        selectedPhoneSlot = item.phoneSlot || (item.phones[0]?.recipients ? item.phones[0].slot : null);
    }
    element('campaignClient').textContent = item.cliente;
    element('campaignOccurrence').textContent = `${item.roteiro} · ${civilDate(item.coletaData)} · ${item.intercorrencia}`;
    element('campaignStatus').textContent = statusLabels[item.status];
    element('campaignStatus').className = `status-${item.status}`;
    element('campaignPreview').textContent = item.message;
    element('campaignPhones').innerHTML = item.phones.map(phone =>
        `<button class="btn btn-outline" data-action="selecionar-telefone" data-slot="${escapeHtml(phone.slot)}"
            aria-pressed="${phone.slot === selectedPhoneSlot}" ${busy || item.status === 'opened' ? 'disabled' : ''}>
            ${escapeHtml(recipientNames(phone) || `Telefone ${phone.slot}`)}: ${escapeHtml(phone.exibicao || phone.digits)}</button>`).join('');
    element('openWhatsappButton').disabled = busy || item.status !== 'pending' || !selectedPhoneSlot;
    element('confirmWhatsappButton').disabled = busy || item.status !== 'opened';
    element('deferWhatsappButton').disabled = busy;
}

function renderHistory() {
    const history = db.getWhatsappCampaignHistory();
    element('campaignHistory').innerHTML = history.map(campaign => {
        const counts = summarizeWhatsappItems(campaign.items);
        return `<details><summary>${escapeHtml(campaign.createdAt)} · ${counts.total} envio(s) · ${counts.confirmed} confirmado(s)${linkedCount(counts)}</summary>
            <button class="btn btn-outline" data-action="exportar-campanha" data-campaign-id="${escapeHtml(campaign.campaignId)}">Exportar XLSX</button>
            ${campaign.items.map(item => `<article class="history-item status-${escapeHtml(item.status)}">
                <strong>${escapeHtml(item.cliente)}</strong>
                <p class="queue-meta">ID do envio: ${escapeHtml(item.itemId)}</p>
                <p>${escapeHtml(item.roteiro)} · ${escapeHtml(civilDate(item.coletaData))} · ${escapeHtml(item.intercorrencia)}</p>
                <p>${escapeHtml(statusLabels[item.duplicateOf ? 'linked' : item.status])} · Telefone: ${escapeHtml(item.phone || (item.phones[0]?.recipients && item.phones[0]?.digits) || 'Não aberto')}</p>
                ${item.occurrenceIds?.length > 1 ? `<p>Ocorrências: ${escapeHtml(item.occurrenceIds.join(', '))}</p>` : ''}
                ${item.phones[0]?.recipients ? `<p>Destinatários: ${escapeHtml(recipientNames(item.phones[0]))}</p>` : ''}
                <p class="queue-meta">${item.duplicateOf
                    ? `Envio original: ${escapeHtml(item.duplicateOf)}`
                    : `Abertura: ${escapeHtml(item.openedAt || '—')} · Confirmação: ${escapeHtml(item.confirmedAt || '—')}`}</p>
                <pre>${escapeHtml(item.message)}</pre></article>`).join('')}</details>`;
    }).join('') || '<p class="hint">Nenhuma campanha concluída neste dispositivo.</p>';
}

export async function initWhatsappSender() {
    try {
        await db.init();
        try {
            const savedPeriod = localStorage.getItem(PERIOD_STORAGE_KEY);
            if (['30', '60', '90'].includes(savedPeriod)) element('queuePeriodFilter').value = savedPeriod;
        } catch (_) { /* preferência é opcional */ }
        activeCampaign = db.getActiveWhatsappCampaign();
        contactDirectory = db.getWhatsappContactDirectory();
        ready = true;
        renderActiveCampaign();
        renderHistory();
        reconcileQueue();
        await refreshWhatsappQueue();
    } catch (error) {
        setError('campaignError', `Não foi possível carregar os dados locais: ${error.message}`);
    }
}

export function refreshWhatsappQueue() {
    if (refreshPromise) return refreshPromise;
    if (!ready) return Promise.resolve();
    element('refreshQueueButton').disabled = true;
    refreshPromise = (async () => {
        try {
            const dias = currentPeriodDays();
            try { localStorage.setItem(PERIOD_STORAGE_KEY, String(dias)); } catch (_) { /* preferência é opcional */ }
            const imported = await checkAndImportRoteiros(db);
            if (imported.error || imported.warning || !imported.checked) {
                throw new Error(imported.error || imported.warning || 'CSV do Drive não configurado');
            }
            if (imported.cadastroMigrado) {
                const cadastro = await syncCadastro(db);
                if (!cadastro.ok) throw new Error(cadastro.error || 'Não foi possível sincronizar o cadastro.');
            }
            const result = await getIntercorrenciasAtuais(dias);
            if (!result?.ok || !Array.isArray(result.data)) throw new Error(result?.error || 'Resposta inválida da fonte');
            contactDirectory = db.getWhatsappContactDirectory();
            occurrences = result.data;
            reconcileQueue();
            setError('queueError');
            element('queueSource').textContent = `Fonte: intercorrências atuais · Atualizada em ${new Date().toLocaleString('pt-BR')}`;
        } catch (error) {
            setError('queueError', `Não foi possível atualizar a fila: ${error.message}`);
            element('queueSource').textContent = occurrences === null ?
                'Fonte indisponível. Exibindo apenas a campanha salva, quando houver.' :
                'Atualização indisponível. A última fila consultada e a campanha salva foram preservadas.';
        } finally {
            element('refreshQueueButton').disabled = false;
        }
    })().finally(() => { refreshPromise = null; renderQueue(); });
    renderQueue();
    return refreshPromise;
}

export function applyWhatsappFilters() { renderQueue(); }

export function toggleWhatsappOccurrence(id, checked) {
    if (busy || activeCampaign) return;
    const item = queue.find(entry => entry.occurrenceId === id);
    if (!item || item.candidates || item.dismissed || item.blockedReason || item.itemId) return;
    if (checked) selectedOccurrences.add(id);
    else selectedOccurrences.delete(id);
    renderQueue();
}

export function toggleWhatsappRecipient(id, candidateId, checked) {
    if (busy || activeCampaign) return;
    const item = queue.find(entry => entry.occurrenceId === id);
    if (!item || item.dismissed || item.itemId ||
        !item.candidates?.some(candidate => candidate.candidateId === candidateId && candidate.digits)) return;
    const recipients = selectedRecipients.get(id) || new Set();
    if (checked) recipients.add(candidateId);
    else recipients.delete(candidateId);
    if (recipients.size) selectedRecipients.set(id, recipients);
    else selectedRecipients.delete(id);
    renderQueue();
}

export async function resolveWhatsappOccurrence(id) {
    if (busy || activeCampaign) return;
    const item = queue.find(entry => entry.occurrenceId === id);
    if (!item || item.itemId || item.blockedReason || item.dismissed) return;
    setBusy(true);
    try {
        await db.dismissWhatsappOccurrence(id, new Date().toISOString());
        selectedOccurrences.delete(id);
        reconcileQueue();
        setError('queueError');
    } catch (error) {
        setError('queueError', `Não foi possível resolver a ocorrência: ${error.message}`);
    } finally {
        setBusy(false);
    }
}

export async function restoreWhatsappOccurrence(id) {
    if (busy) return;
    setBusy(true);
    try {
        await db.restoreWhatsappOccurrence(id);
        reconcileQueue();
        setError('queueError');
    } catch (error) {
        setError('queueError', `Não foi possível desfazer: ${error.message}`);
    } finally {
        setBusy(false);
    }
}

export function selectWhatsappPhone(slot) {
    const item = currentItem();
    if (busy || !item || item.status !== 'pending' || !item.phones.some(phone => phone.slot === slot)) return;
    selectedPhoneSlot = slot;
    renderActiveCampaign();
}

function setBusy(value) {
    busy = value;
    renderActiveCampaign();
    renderQueue();
}

export async function startWhatsappCampaign() {
    if (!ready || busy || refreshPromise) return;
    setError('campaignError');
    try {
        activeCampaign = db.getActiveWhatsappCampaign();
        if (activeCampaign) {
            renderActiveCampaign();
            reconcileQueue();
            showWhatsappTab('queue');
            return;
        }
        const selected = queue.filter(item => !item.blockedReason && !item.itemId && !item.dismissed &&
            (selectedOccurrences.has(item.occurrenceId) || selectedRecipients.has(item.occurrenceId)));
        const messageTemplate = element('campaignMessage').value.trim();
        if (!selected.length || !messageTemplate) throw new Error('Selecione ocorrências e preencha a mensagem.');
        const campaign = {
            campaignId: newUuid(), messageTemplate, createdAt: new Date().toISOString(),
            items: selected.flatMap(item => {
                const message = buildWhatsappMessage(messageTemplate, item);
                return item.candidates ? buildWhatsappDestinations(item, selectedRecipients.get(item.occurrenceId), message)
                    : [{ ...item, message }];
            }).map(item => ({ ...item, itemId: newUuid(), coletaData: item.data }))
        };
        setBusy(true);
        activeCampaign = await db.createWhatsappCampaign(campaign);
        selectedOccurrences.clear();
        selectedRecipients.clear();
        reconcileQueue();
    } catch (error) {
        setError('campaignError', `Não foi possível iniciar a campanha: ${error.message}`);
    } finally {
        setBusy(false);
    }
}

export async function resumeDeferredWhatsapp(itemId) {
    if (!ready || busy || activeCampaign) return;
    const item = db.getDeferredWhatsappItems().find(entry => entry.itemId === itemId);
    if (!item) {
        reconcileQueue();
        return;
    }
    setError('campaignError');
    setBusy(true);
    try {
        activeCampaign = await db.createWhatsappCampaign({
            campaignId: newUuid(), createdAt: new Date().toISOString(), messageTemplate: item.message,
            items: [{ ...item, itemId: newUuid() }]
        });
        reconcileQueue();
    } catch (error) {
        setError('campaignError', `Não foi possível retomar o envio: ${error.message}`);
    } finally {
        setBusy(false);
    }
}

function replaceSavedItem(saved) {
    activeCampaign.items = activeCampaign.items.map(item => item.itemId === saved.itemId ? saved : item);
    reconcileQueue();
}

export async function openCurrentWhatsapp() {
    const item = currentItem();
    if (busy || !item || item.status !== 'pending') return;
    const phone = item.phones.find(entry => entry.slot === selectedPhoneSlot);
    if (!phone) { setError('campaignError', 'Selecione um telefone antes de abrir o WhatsApp.'); return; }
    setError('campaignError');
    setBusy(true);
    let externalOpened = false;
    try {
        await window.openWhatsappUrl(`https://wa.me/${phone.digits}?text=${encodeURIComponent(item.message)}`);
        externalOpened = true;
        const saved = await db.transitionWhatsappCampaignItem(item.itemId, 'opened', {
            phoneSlot: phone.slot, phone: phone.digits, at: new Date().toISOString()
        });
        replaceSavedItem(saved);
    } catch (error) {
        setError('campaignError', externalOpened ?
            `Não foi possível registrar a abertura: ${error.message}. O item continua pendente; verifique o WhatsApp antes de tentar novamente.` :
            `Não foi possível abrir o WhatsApp: ${error.message}`);
    } finally {
        setBusy(false);
    }
}

async function transitionCurrent(status) {
    const item = currentItem();
    if (busy || !item || (status === 'confirmed' && item.status !== 'opened')) return;
    setError('campaignError');
    setBusy(true);
    try {
        const saved = await db.transitionWhatsappCampaignItem(item.itemId, status, { at: new Date().toISOString() });
        replaceSavedItem(saved);
    } catch (error) {
        setError('campaignError', `Não foi possível salvar a alteração: ${error.message}. O item foi mantido.`);
    } finally {
        setBusy(false);
    }
}

export function confirmCurrentWhatsapp() { return transitionCurrent('confirmed'); }
export function deferCurrentWhatsapp() { return transitionCurrent('deferred'); }

export async function completeWhatsappCampaign() {
    if (busy || !activeCampaign || activeCampaign.items.some(item => !['confirmed', 'deferred'].includes(item.status))) return;
    setError('campaignError');
    setBusy(true);
    try {
        await db.completeWhatsappCampaign(activeCampaign.campaignId, new Date().toISOString());
        activeCampaign = null;
        displayedItemId = null;
        selectedPhoneSlot = null;
        renderHistory();
        reconcileQueue();
    } catch (error) {
        setError('campaignError', `Não foi possível concluir a campanha: ${error.message}`);
    } finally {
        setBusy(false);
    }
}

export function showWhatsappTab(tab) {
    const history = tab === 'history';
    element('queueTab').hidden = history;
    element('historyTab').hidden = !history;
    element('queueTabButton').setAttribute('aria-selected', String(!history));
    element('historyTabButton').setAttribute('aria-selected', String(history));
}

export function exportWhatsappCampaign(campaignId) {
    try {
        const campaign = db.getWhatsappCampaignHistory().find(entry => entry.campaignId === campaignId);
        if (!campaign) throw new Error('Campanha não encontrada');
        const rows = campaign.items.map(item => ({
            Campanha: campaign.campaignId, 'ID do envio': item.itemId, 'Criada em': campaign.createdAt, 'Concluída em': campaign.completedAt,
            Ocorrência: (item.occurrenceIds || [item.occurrenceId]).join(', '), Cliente: item.cliente, Roteiro: item.roteiro,
            Data: item.coletaData, Intercorrência: item.intercorrencia, Status: statusLabels[item.duplicateOf ? 'linked' : item.status],
            'Envio original': item.duplicateOf || '',
            Destinatários: recipientNames(item.phones[0]),
            Telefone: item.phone || (item.phones[0]?.recipients && item.phones[0]?.digits) || '', Abertura: item.openedAt || '', Confirmação: item.confirmedAt || '', Mensagem: item.message
        }));
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), 'Campanha');
        XLSX.writeFile(workbook, `campanha-whatsapp-${campaign.campaignId}.xlsx`);
    } catch (error) {
        showWhatsappTab('queue');
        setError('campaignError', `Não foi possível exportar: ${error.message}`);
    }
}

Object.assign(window, { initWhatsappSender, refreshWhatsappQueue, startWhatsappCampaign,
    openCurrentWhatsapp, confirmCurrentWhatsapp, deferCurrentWhatsapp, completeWhatsappCampaign,
    showWhatsappTab, exportWhatsappCampaign, applyWhatsappFilters, toggleWhatsappOccurrence,
    selectWhatsappPhone, toggleWhatsappRecipient, resumeDeferredWhatsapp, resolveWhatsappOccurrence, restoreWhatsappOccurrence });

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initWhatsappSender, { once: true });
else initWhatsappSender();
