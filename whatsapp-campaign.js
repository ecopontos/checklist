function clonePhones(phones) {
    return Array.isArray(phones) ? phones.map(phone => ({
        ...phone,
        ...(phone.recipients ? { recipients: phone.recipients.map(recipient => ({ ...recipient })) } : {})
    })) : [];
}

function formatCivilDate(date) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
    return match ? `${match[3]}/${match[2]}/${match[1]}` : '';
}

const ISSUE_DESCRIPTIONS = [
    'Recipiente ausente', 'Recipiente em quantidade insuficiente', 'Recipiente quebrado',
    'Recipiente preso em corrente', 'Recipiente trancado no depósito',
    'Resíduo contaminado/misturado', 'Sacolas/Sacos presentes no recipiente', 'Outro'
];

export function describeIssue(value) {
    const raw = String(value ?? '');
    const codes = raw.split(/[,;]/).map(code => code.trim());
    if (!codes.every(code => /^[1-8]$/.test(code))) return raw;
    return codes.map(code => ISSUE_DESCRIPTIONS[Number(code) - 1]).join(', ');
}

export function buildWhatsappMessage(template, occurrence) {
    const source = occurrence || {};
    const replacements = {
        nome: source.cliente || source.nome || 'estabelecimento',
        intercorrencia: describeIssue(source.intercorrencia),
        data: formatCivilDate(source.data || source.coletaData),
        residuo: source.residuo || source.tipoResiduo || ''
    };
    return String(template ?? '').replace(
        /\{(nome|intercorrencia|data|residuo)\}/gi,
        (_match, key) => replacements[key.toLowerCase()]
    );
}

export function buildWhatsappQueue({
    occurrences = [],
    contacts = [],
    confirmedOccurrenceIds = [],
    dismissedOccurrenceIds = [],
    activeItems = []
} = {}) {
    const remoteById = new Map(occurrences.map(item => [item.occurrenceId, item]));
    const activeIds = new Set(activeItems.flatMap(item => item.occurrenceIds || [item.occurrenceId]));
    const confirmedIds = new Set(confirmedOccurrenceIds);
    const dismissedIds = new Set(dismissedOccurrenceIds);
    const contactsByRoute = new Map(contacts.map(contact => [String(contact.idRota), contact]));

    const active = activeItems.map(item => {
        const remote = remoteById.get(item.occurrenceId) || {};
        return {
            ...remote,
            ...item,
            data: item.coletaData || item.data || remote.data || '',
            phones: clonePhones(item.phones)
        };
    });

    const fresh = occurrences
        .filter(item => !activeIds.has(item.occurrenceId) && !confirmedIds.has(item.occurrenceId))
        .map(occurrence => {
            const contact = contactsByRoute.get(String(occurrence.idRota));
            const phones = clonePhones(contact && contact.phones);
            const item = { ...occurrence, status: 'pending', phones,
                ...(contact?.candidates ? { candidates: clonePhones(contact.candidates), cliente: contact.cliente } : {}),
                residuo: occurrence.residuo || occurrence.tipoResiduo || contact?.tipoResiduo || '',
                dismissed: dismissedIds.has(occurrence.occurrenceId) };
            if (!contact) item.blockedReason = 'Cadastro não localizado';
            else if (!(item.candidates || phones).some(phone => phone.digits)) item.blockedReason = 'Sem telefone válido';
            return item;
        })
        .sort((left, right) => {
            const byDate = String(right.data || '').localeCompare(String(left.data || ''));
            if (byDate) return byDate;
            const byRoute = String(left.roteiro || '').localeCompare(String(right.roteiro || ''), 'pt-BR', { sensitivity: 'base' });
            if (byRoute) return byRoute;
            return String(left.cliente || '').localeCompare(String(right.cliente || ''), 'pt-BR', { sensitivity: 'base' });
        });

    return [...active, ...fresh];
}

export function buildWhatsappDestinations(item, selectedIds, message) {
    const destinations = new Map();
    for (const candidate of item.candidates || []) {
        if (!candidate.digits || !selectedIds?.has(candidate.candidateId)) continue;
        if (!destinations.has(candidate.digits)) {
            destinations.set(candidate.digits, {
                slot: 1, digits: candidate.digits, exibicao: candidate.exibicao, recipients: []
            });
        }
        destinations.get(candidate.digits).recipients.push({ ...candidate });
    }
    return [...destinations.values()].map(phone => ({ ...item, message, phones: [phone] }));
}

export function summarizeWhatsappItems(items) {
    return (Array.isArray(items) ? items : []).reduce((summary, item) => {
        summary.total += 1;
        if (item && item.blockedReason) summary.blocked += 1;
        else if (item?.duplicateOf) summary.linked += 1;
        else if (item && Object.prototype.hasOwnProperty.call(summary, item.status)) {
            summary[item.status] += 1;
        }
        return summary;
    }, { pending: 0, opened: 0, confirmed: 0, deferred: 0, blocked: 0, linked: 0, total: 0 });
}
