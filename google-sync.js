/**
 * Client for the Google Apps Script (GAS) Web App bridge to
 * Google Sheets (push coletas) and Google Drive (pull rotas/pontos CSV via GAS).
 */
import { appendInstanceParams, withInstanceMeta } from './instance-identity.js';

const GAS_URL_KEY = 'app3_gas_url';
const LAST_CSV_DRIVE_SYNC_KEY = 'app3_last_roteiros_csv_drive_sync';
const GAS_ROUTE_TOKEN_KEY = 'app3_gas_route_token';
export const REQUIRED_GAS_API_VERSION = 12;

function getAppConfig_() {
    return (typeof window !== 'undefined' && window.APP_CONFIG) || {};
}

export function getGasUrl() {
    return localStorage.getItem(GAS_URL_KEY) || getAppConfig_().gasUrl || '';
}

export function setGasUrl(url) {
    localStorage.setItem(GAS_URL_KEY, url);
}

export function getGasRouteToken() {
    return localStorage.getItem(GAS_ROUTE_TOKEN_KEY) || getAppConfig_().gasRouteToken || '';
}

export function setGasRouteToken(token) {
    localStorage.setItem(GAS_ROUTE_TOKEN_KEY, token);
}

export async function getGasStatus() {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };

    const data = await gasGetJsonWithRetry_(`${url}?action=status`);
    if (!data.ok) return data;
    if (!Object.prototype.hasOwnProperty.call(data, 'apiVersion')) {
        return { ok: true, service: 'satelite-gas-legado', apiVersion: 1, legacy: true };
    }

    const apiVersion = Number(data.apiVersion);
    if (data.service !== 'satelite-gas' || !Number.isInteger(apiVersion) || apiVersion < 1) {
        return { ok: false, error: 'Resposta de status do GAS inválida' };
    }

    return { ...data, apiVersion };
}

export async function pushColetas(coletas) {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };
    if (!coletas.length) return { ok: true, count: 0 };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45000);
    try {
        const res = await fetch(url, {
            method: 'POST',
            signal: controller.signal,
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(withInstanceMeta({ coletas }, url))
        });
        if (!res.ok) {
            return { ok: false, error: `Falha HTTP ${res.status}` };
        }
        return await res.json();
    } catch (e) {
        return { ok: false, error: e.name === 'AbortError' ? 'Tempo esgotado ao enviar coletas' : e.message };
    } finally {
        clearTimeout(timeout);
    }
}

const coletaSyncs = new WeakMap();

export function syncPendingColetas(db) {
    const current = coletaSyncs.get(db);
    if (current) return current;
    const task = runPendingColetas_(db).finally(() => coletaSyncs.delete(db));
    coletaSyncs.set(db, task);
    return task;
}

async function runPendingColetas_(db) {
    const pending = db.getUnsyncedColetas();
    let count = 0;
    const persist = async () => {
        try {
            await db.flush?.({ exigirPersistencia: true });
            return null;
        } catch (error) {
            return { ok: false, error: error.message, count, pending: db.getUnsyncedColetas().length };
        }
    };
    const openingError = await persist();
    if (openingError) return openingError;
    for (let offset = 0; offset < pending.length; offset += 100) {
        // Persistir o ID antes da primeira tentativa também para registros legados.
        const rows = pending.slice(offset, offset + 100);
        const batch = rows.map(c => ({
            ...c, sync_id: c.sync_id || db.ensureColetaSyncId(c.id)
        }));
        if (rows.some(c => !c.sync_id)) {
            const idError = await persist();
            if (idError) return idError;
        }
        const result = await pushColetas(batch);
        if (!result.ok) return { ...result, count, pending: db.getUnsyncedColetas().length };
        const inserted = result.count;
        const duplicates = result.duplicates ?? 0;
        if (!Number.isInteger(inserted) || !Number.isInteger(duplicates) ||
            inserted < 0 || duplicates < 0 || inserted + duplicates !== batch.length) {
            return { ok: false, error: 'O GAS não confirmou todas as coletas do lote', count, pending: db.getUnsyncedColetas().length };
        }
        if (typeof db.markColetasSynced === 'function') db.markColetasSynced(batch);
        else batch.forEach(c => db.markColetaSynced(c.id, c.sync_id));
        const ackError = await persist();
        if (ackError) return ackError;
        count += batch.length;
    }
    return { ok: true, count, pending: db.getUnsyncedColetas().length };
}

export async function checkAndImportRoteiros(db) {
    const url = getGasUrl();
    if (!url) return { checked: false, reason: 'no-url' };

    // A resposta pode passar por um redirecionamento transitório do Google.
    // A ação específica impede confundir a resposta de roteiros do Sheets com
    // o CSV do Drive, que contém o logradouro necessário nos formulários.
    const maxAttempts = 3;
    let res = null;
    let data = null;
    let lastError = '';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 45000);
        try {
            res = await fetch(appendInstanceParams(`${url}?action=roteirosCsv`, url), {
                method: 'GET',
                signal: controller.signal
            });
            if (res.ok) {
                data = await res.json();
                break;
            }
            const failedGoogleRedirect = res.redirected &&
                /^https:\/\/script\.googleusercontent\.com(?:\/|$)/i.test(res.url || '');
            lastError = failedGoogleRedirect
                ? `Falha HTTP ${res.status} em script.googleusercontent.com`
                : `Falha HTTP ${res.status}`;
            res = null;
        } catch (e) {
            lastError = e.name === 'AbortError'
                ? 'Tempo esgotado ao consultar o CSV do Drive'
                : e.message;
            res = null;
        } finally {
            clearTimeout(timeout);
        }
        if (attempt < maxAttempts) await new Promise(r => setTimeout(r, attempt * 1200));
    }
    if (!res) {
        return {
            checked: true,
            updated: false,
            error: `${lastError} após ${maxAttempts} tentativas. Use "Verificar agora" para repetir.`
        };
    }

    try {
        if (data.cadastroMigrado === true) {
            return { checked: true, updated: false, cadastroMigrado: true };
        }
        if (!data.ok) {
            return { checked: true, updated: false, error: data.error };
        }

        if (Number(data.apiVersion) < 12 || data.source !== 'drive-csv' ||
            typeof data.content !== 'string' || !data.content.trim()) {
            return { checked: true, updated: false, error: 'O GAS precisa da API 12 com o CSV de roteiros do Drive' };
        }

        const modifiedTime = Date.parse(data.modifiedTime);
        if (!Number.isFinite(modifiedTime)) {
            return { checked: true, updated: false, error: 'Data de modificação do CSV inválida' };
        }

        const lastSync = localStorage.getItem(LAST_CSV_DRIVE_SYNC_KEY);
        if (lastSync && modifiedTime <= Date.parse(lastSync)) {
            return { checked: true, updated: false };
        }

        const result = db.importRoteirosCsv(data.content);

        if (result.roteiros === 0 && result.clientes === 0) {
            return { checked: true, updated: false, warning: 'Nenhum roteiro/cliente retornado' };
        }

        localStorage.setItem(LAST_CSV_DRIVE_SYNC_KEY, data.modifiedTime);
        return { checked: true, updated: true, ...result };
    } catch (e) {
        return { checked: true, updated: false, error: e.message };
    }
}

export function getLastRoteirosDriveSyncLabel() {
    const lastSync = localStorage.getItem(LAST_CSV_DRIVE_SYNC_KEY);
    if (!lastSync) return 'Dados: nunca sincronizados do Drive';
    const date = new Date(lastSync);
    if (Number.isNaN(date.getTime())) return 'Dados: nunca sincronizados do Drive';
    const data = date.toLocaleDateString('pt-BR');
    const hora = date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    return `Dados atualizados em ${data} às ${hora}`;
}

// GET com timeout e retry para os endpoints JSON do GAS. O redirecionamento
// de conteúdo do Google às vezes devolve 404 transitório (ou a conexão
// oscila); tentar de novo evita erros esporádicos como "Falha HTTP 404". Só
// repete em falha de HTTP/rede — uma resposta {ok:false} legítima é devolvida
// na hora. Timeout por tentativa cobre o fallback de varredura completa do GAS.
async function gasGetJsonWithRetry_(url, { attempts = 3, timeoutMs = 45000 } = {}) {
    url = appendInstanceParams(url, getGasUrl());
    let lastError = 'erro desconhecido';
    for (let attempt = 1; attempt <= attempts; attempt++) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(url, { signal: controller.signal });
            if (res.ok) return await res.json();
            lastError = `Falha HTTP ${res.status}`;
        } catch (e) {
            lastError = e.name === 'AbortError' ? 'tempo esgotado' : e.message;
        } finally {
            clearTimeout(timeout);
        }
        if (attempt < attempts) await new Promise(r => setTimeout(r, attempt * 1200));
    }
    return { ok: false, error: lastError };
}

export async function getUltimaColeta(roteiroNome) {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };
    return gasGetJsonWithRetry_(
        `${url}?action=ultimaColeta&roteiro=${encodeURIComponent(roteiroNome)}`
    );
}

export async function getUltimasQuantidades(roteiroNome) {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };
    return gasGetJsonWithRetry_(
        `${url}?action=ultimaColetaDetalhada&roteiro=${encodeURIComponent(roteiroNome)}`
    );
}

export async function getIntercorrenciasRoteiro(roteiroNome) {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };
    return gasGetJsonWithRetry_(
        `${url}?action=intercorrenciasRoteiro&roteiro=${encodeURIComponent(roteiroNome)}`
    );
}

export const ULTIMA_COLETA_PONTOS_MIN_GAS_API_VERSION = 18;
const ULTIMA_COLETA_PONTOS_LOTE = 100;

// Última coleta (data, quantidade, intercorrência e roteiro) de cada parada,
// lida da aba Coletas compartilhada. Pede em lotes do limite aceito pelo GAS.
export async function getUltimaColetaPontos(idRotas) {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };
    const ids = [...new Set((idRotas || []).map(id => String(id ?? '').trim()).filter(Boolean))];
    const data = [];
    for (let i = 0; i < ids.length; i += ULTIMA_COLETA_PONTOS_LOTE) {
        const lote = ids.slice(i, i + ULTIMA_COLETA_PONTOS_LOTE);
        const result = await gasGetJsonWithRetry_(
            `${url}?action=ultimaColetaPontos&idRotas=${encodeURIComponent(lote.join(','))}`
        );
        if (!result || result.ok !== true) {
            return { ok: false, error: result?.error || 'Falha ao consultar a última coleta' };
        }
        if (!(Number(result.apiVersion) >= ULTIMA_COLETA_PONTOS_MIN_GAS_API_VERSION) || result.source !== 'ultimaColetaPontos') {
            return { ok: false, error: 'Atualize o GAS para a API 18 para ver a última coleta.' };
        }
        if (!Array.isArray(result.data) || result.data.some(item => !item || !lote.includes(item.id_rota) || !item.data)) {
            return { ok: false, error: 'Resposta inválida do GAS' };
        }
        data.push(...result.data);
    }
    return { ok: true, data };
}

export async function getIntercorrenciasAtuais(dias) {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };
    const diasParam = [30, 60, 90].includes(Number(dias)) ? `&dias=${Number(dias)}` : '';
    const result = await gasGetJsonWithRetry_(`${url}?action=intercorrenciasAtuais${diasParam}`);
    if (!result || typeof result !== 'object') {
        return { ok: false, error: 'Resposta vazia do GAS' };
    }
    if (result.ok !== true) {
        return { ...result, ok: false, error: result.error || 'Falha ao consultar as intercorrências atuais' };
    }
    const apiVersion = Number(result.apiVersion);
    if (!Number.isFinite(apiVersion) || apiVersion < 11 || result.source !== 'intercorrenciasAtuais') {
        return { ok: false, error: 'O GAS precisa da API 11 para consultar as intercorrências atuais' };
    }
    if (!Array.isArray(result.data)) {
        return { ok: false, error: 'Resposta inválida: data ausente' };
    }
    const invalid = result.data.some(item =>
        !item || !item.occurrenceId || !item.idRota || !item.data || !item.intercorrencia
    );
    if (invalid) {
        return { ok: false, error: 'Resposta inválida: ocorrência incompleta' };
    }
    return result;
}

export async function getAgendamentos(data = '') {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };
    const query = data
        ? `?action=agendamentos&data=${encodeURIComponent(data)}`
        : `?action=agendamentos`;
    return gasGetJsonWithRetry_(`${url}${query}`);
}

export async function getHistoricoColetas(mes = '') {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };
    const query = mes
        ? `?action=historicoColetas&mes=${encodeURIComponent(mes)}`
        : `?action=historicoColetas`;
    return gasGetJsonWithRetry_(`${url}${query}`);
}

export async function syncAgendamentos(ops) {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };
    if (!Array.isArray(ops) || !ops.length) return { ok: true, upserts: 0, deletes: 0 };

    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(withInstanceMeta({ action: 'syncAgendamentos', ops }, url))
        });
        if (!res.ok) {
            return { ok: false, error: `Falha HTTP ${res.status}` };
        }
        return await res.json();
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

export async function uploadAgendamentoFotos(id, fotos, remover = []) {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };

    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(withInstanceMeta({
                action: 'uploadAgendamentoFotos',
                id,
                fotos: fotos || [],
                remover: remover || []
            }, url))
        });
        if (!res.ok) {
            return { ok: false, error: `Falha HTTP ${res.status}` };
        }
        return await res.json();
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

export async function getAgendamentoFotos(id, incluirBase64 = false) {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };
    const query = `?action=agendamentoFotos&id=${encodeURIComponent(id)}`
        + `&incluirBase64=${incluirBase64 ? 'true' : 'false'}`;
    return gasGetJsonWithRetry_(`${url}${query}`);
}

export async function sendChecklistToDrive(filename, pdfBase64) {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };

    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(withInstanceMeta({ checklist: { filename, pdfBase64 } }, url))
        });
        if (!res.ok) {
            return { ok: false, error: `Falha HTTP ${res.status}` };
        }
        return await res.json();
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

export async function pushRoteiroChanges(changes) {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };
    if (!changes.length) return { ok: true, count: 0, acceptedIds: [] };

    const token = getGasRouteToken();
    if (!token) {
        return { ok: false, error: 'Token de alterações de roteiros não configurado' };
    }

    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(withInstanceMeta({
                action: 'routeChanges',
                token,
                changes
            }, url))
        });
        if (!res.ok) {
            return { ok: false, error: `Falha HTTP ${res.status}` };
        }
        return await res.json();
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

export async function syncPendingRoteiroChanges(db) {
    let sentCount = 0;
    let acceptedCount = 0;
    let duplicateCount = 0;

    for (let batchNumber = 0; batchNumber < 50; batchNumber++) {
        const changes = db.getPendingRoteiroChanges(100);
        if (!changes.length) {
            return {
                ok: true,
                count: sentCount,
                acceptedCount,
                duplicateCount,
                pending: 0
            };
        }

        const result = await pushRoteiroChanges(changes);
        if (!result.ok) {
            return {
                ...result,
                count: sentCount,
                pending: db.getPendingRoteiroChangesCount()
            };
        }

        const batchIds = new Set(changes.map(change => change.change_id));
        const acceptedIds = (result.acceptedIds || []).filter(id => batchIds.has(id));
        const duplicateIds = (result.duplicateIds || []).filter(id => batchIds.has(id));
        const confirmedIds = [...new Set([...acceptedIds, ...duplicateIds])];
        if (!confirmedIds.length) {
            return {
                ok: false,
                error: 'O GAS não confirmou nenhuma alteração do lote enviado',
                count: sentCount,
                pending: db.getPendingRoteiroChangesCount()
            };
        }

        db.markRoteiroChangesSent(confirmedIds);
        sentCount += confirmedIds.length;
        acceptedCount += acceptedIds.length;
        duplicateCount += duplicateIds.length;
    }

    return {
        ok: false,
        error: 'A fila excedeu o limite de segurança de 5.000 alterações por sincronização',
        count: sentCount,
        pending: db.getPendingRoteiroChangesCount()
    };
}

export async function pushClienteChanges(changes) {
    const url = getGasUrl();
    if (!url) return { ok: false, error: 'URL do GAS não configurada' };
    if (!changes.length) return { ok: true, count: 0, acceptedIds: [] };

    const token = getGasRouteToken();
    if (!token) {
        return { ok: false, error: 'Token de alterações não configurado' };
    }

    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(withInstanceMeta({ action: 'clientChanges', token, changes }, url))
        });
        if (!res.ok) {
            return { ok: false, error: `Falha HTTP ${res.status}` };
        }
        return await res.json();
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

export async function syncPendingClienteChanges(db) {
    let sentCount = 0;
    let acceptedCount = 0;
    let duplicateCount = 0;
    let invalidCount = 0;

    for (let batchNumber = 0; batchNumber < 50; batchNumber++) {
        const changes = db.getPendingClienteChanges(100);
        if (!changes.length) {
            return { ok: true, count: sentCount, acceptedCount, duplicateCount, invalidCount, pending: 0 };
        }

        const result = await pushClienteChanges(changes);
        if (!result.ok) {
            return { ...result, count: sentCount, pending: db.getPendingClienteChangesCount() };
        }

        const batchIds = new Set(changes.map(change => change.change_id));
        const acceptedIds = (result.acceptedIds || []).filter(id => batchIds.has(id));
        const duplicateIds = (result.duplicateIds || []).filter(id => batchIds.has(id));
        const invalidIds = (result.invalidIds || []).filter(id => batchIds.has(id));
        const confirmedIds = [...new Set([...acceptedIds, ...duplicateIds])];
        if (!confirmedIds.length && !invalidIds.length) {
            return {
                ok: false,
                error: 'O GAS não confirmou nenhuma alteração do lote enviado',
                count: sentCount,
                pending: db.getPendingClienteChangesCount()
            };
        }

        // Alteracoes invalidas (rejeitadas pela validacao do GAS) nunca vao
        // ter sucesso reenviando - marcadas como enviadas pra nao travar a
        // fila pra sempre, mas contadas a parte de aceitas/duplicadas.
        db.markClienteChangesSent([...new Set([...confirmedIds, ...invalidIds])]);
        sentCount += confirmedIds.length;
        acceptedCount += acceptedIds.length;
        duplicateCount += duplicateIds.length;
        invalidCount += invalidIds.length;
    }

    return {
        ok: false,
        error: 'A fila excedeu o limite de segurança por sincronização',
        count: sentCount,
        pending: db.getPendingClienteChangesCount()
    };
}

// --- Cadastro compartilhado (pontos e roteiros editados no app) ---
// Envia o que mudou neste aparelho e recebe o que mudou nos outros, pela ação
// cadastroSync do GAS (v14+). Conflitos: vence a edição mais recente.
export const CADASTRO_MIN_GAS_API_VERSION = 14;
const CADASTRO_MAX_ROUNDS = 100;
const cadastroSyncs = new WeakMap();
const novidadesSyncs = new WeakMap();

export function syncNovidadesRoteiro(db, roteiroId) {
    let pending=novidadesSyncs.get(db);
    if (!pending) { pending=new Map(); novidadesSyncs.set(db,pending); }
    const key=String(roteiroId);
    if (pending.has(key)) return pending.get(key);
    const task=(async()=>{
        try {
            const cadastro=await syncCadastro(db);
            if (!cadastro.ok) return cadastro;
            const roteiro=db.getRoteiros().find(r=>String(r.id)===key);
            if (!roteiro) return {ok:false,error:'Roteiro não encontrado'};
            const chave=roteiro.chave || roteiro.nome;
            const result=await postCadastro_(getGasUrl(),{action:'novidadesRoteiro',token:getGasRouteToken(),roteiro:chave});
            if (!result.ok) return result;
            if (Number(result.apiVersion)<17 || result.novidadesRoteiros!==true || result.roteiro_chave!==chave || !Array.isArray(result.inclusoes)) {
                return {ok:false,error:'Novidades indisponíveis: atualize o GAS para API 17.'};
            }
            db.aplicarInclusoesRemotas(result);
            await db.flush();
            return {ok:true,rev:result.rev};
        } catch(e) {return {ok:false,error:e.message};}
    })().finally(()=>pending.delete(key));
    pending.set(key,task);
    return task;
}

export function syncCadastro(db, { importarCsv = false } = {}) {
    const current = cadastroSyncs.get(db);
    if (current) {
        if (!importarCsv || current.importarCsv) return current.task;
        return current.task.then(result => result.migrado ? result : syncCadastro(db, { importarCsv: true }));
    }
    const task = runCadastroSync_(db, importarCsv)
        .catch(error => ({ ok: false, error: error.message }))
        .finally(() => cadastroSyncs.delete(db));
    cadastroSyncs.set(db, { importarCsv, task });
    return task;
}

async function postCadastro_(url, body) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60000);
    try {
        const res = await fetch(url, {
            method: 'POST',
            signal: controller.signal,
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(withInstanceMeta(body, url))
        });
        if (!res.ok) return { ok: false, error: `Falha HTTP ${res.status}` };
        return await res.json();
    } catch (e) {
        return { ok: false, error: e.name === 'AbortError' ? 'Tempo esgotado ao sincronizar o cadastro' : e.message };
    } finally {
        clearTimeout(timeout);
    }
}

async function runCadastroSync_(db, importarCsv) {
    const url = getGasUrl();
    if (!url) return { ok: false, skipped: true, error: 'URL do GAS não configurada' };
    const status = await getGasStatus();
    if (!status.ok) return status;
    const migrado = status.cadastroMigrado === true;
    let csv;
    if (!migrado && importarCsv) {
        csv = await checkAndImportRoteiros(db);
    }
    const token = getGasRouteToken();
    if (!token) return { ok: false, skipped: true, csv, migrado, error: 'Token de alterações não configurado' };

    const total = { enviados: 0, recebidos: 0, excluidos: 0, invalidos: 0, avisos: [], csv, migrado, clientesSincronizados: false };
    const opsPjConsideradas = new Set();
    const pontosRetidos = new Set();
    let erroPonto;
    for (let round = 0; round < CADASTRO_MAX_ROUNDS; round++) {
        const novasPjs = db.listarOperacoesCadastroPendentes().filter(op => op.tipo === 'pj' && !opsPjConsideradas.has(op.opId));
        if ((round === 0 && (migrado || status.clientesConfigurado)) || novasPjs.length) {
            novasPjs.forEach(op => opsPjConsideradas.add(op.opId));
            const clientes = await sincronizarFilaClientes(db);
            if (!clientes.ok && (migrado || novasPjs.length)) return { ...clientes, ...total };
            total.clientesSincronizados ||= clientes.ok;
        }
        const pendente = db.getCadastroPendente({
            maxPontos: 200, maxRoteiros: 100, somentePjsConfirmadas: true, ignorarPontos: pontosRetidos
        });
        if (status.pontosVinculados !== true && pendente.pontos.some(p => p.pj_id)) {
            return { ok: false, error: 'O GAS precisa oferecer suporte a paradas vinculadas à PJ.', ...total,
                pendentes: db.getCadastroPendenteCount() };
        }
        const result = await postCadastro_(url, {
            action: 'cadastroSync',
            token,
            since: db.getCadastroRev(),
            incluirRevZero: round === 0,
            origem: db.getDeviceId(),
            pontos: pendente.pontos,
            roteiros: pendente.roteiros
        });
        if (!result.ok) return { ...result, ...total, pendentes: db.getCadastroPendenteCount() };

        // Um GAS antigo desconhece a ação e responde ok como se fosse uma coleta
        // vazia: sem estes campos nada foi realmente gravado.
        if (Number(result.apiVersion) < CADASTRO_MIN_GAS_API_VERSION || !result.accepted || !result.conflitos) {
            return {
                ok: false,
                error: `O GAS precisa ser atualizado para a API v${CADASTRO_MIN_GAS_API_VERSION} (cadastro compartilhado).`,
                ...total,
                pendentes: db.getCadastroPendenteCount()
            };
        }

        const invalidos = new Set(result.invalid?.pontos || []);
        const retidos = pendente.pontos.filter(p => invalidos.has(p.id_rota) && (migrado || result.cadastroMigrado || p.pj_id));
        retidos.forEach(p => pontosRetidos.add(p.id_rota));
        erroPonto ||= result.invalid?.pontosMotivos?.find(p => pontosRetidos.has(p.id_rota))?.motivo;
        const confirmados = pendente.pontos.filter(p => !pontosRetidos.has(p.id_rota));
        const { conflitos, recebidos } = db.aplicarLoteCadastroSincronizado({
            confirmados, roteiros: pendente.roteiros, result
        });
        await db.flush({ exigirPersistencia: true });
        total.enviados += confirmados.length + pendente.roteiros.length;
        total.invalidos += (result.invalid?.pontos?.length || 0) + (result.invalid?.roteiros?.length || 0);

        total.recebidos += recebidos.pontos + recebidos.roteiros + conflitos.pontos + conflitos.roteiros;
        total.excluidos += recebidos.excluidos + conflitos.excluidos;
        total.avisos.push(...recebidos.avisos, ...conflitos.avisos);

        const pendentes = db.getCadastroPendenteCount();
        if (!result.hasMore) {
            const loteVazio = !pendente.pontos.length && !pendente.roteiros.length;
            if (!pendentes || loteVazio) {
                const operacoes = db.listarOperacoesCadastroPendentes();
                if (operacoes.some(op => op.tipo === 'pj' && !opsPjConsideradas.has(op.opId))) continue;
                // Todos os pontos enviáveis já tiveram sua vez. O GAS valida
                // as dependências de cada retirada contra o cadastro confirmado.
                if (operacoes.some(retiraPj)) {
                    const clientes = await sincronizarFilaClientes(db, opsPjConsideradas);
                    if (!clientes.ok) return { ...clientes, ...total };
                    total.clientesSincronizados = true;
                }
                if (!pendentes) return { ok: true, ...total, pendentes: 0 };
                const error = pontosRetidos.size ? (erroPonto || 'Há pontos com dados inválidos.')
                    : 'Há paradas aguardando a confirmação da PJ no Drive.';
                return { ok: false, error, ...total, pendentes };
            }
        }
    }
    return {
        ok: false,
        error: 'O cadastro excedeu o limite de segurança de rodadas; tente sincronizar novamente.',
        ...total,
        pendentes: db.getCadastroPendenteCount()
    };
}


const clientesSyncs = new WeakMap();

function retiraPj(op) {
    return op.tipo === 'pj' && Number(op.dados.ativo) === 0;
}

export function syncClientes(db) {
    if (db.listarOperacoesCadastroPendentes().some(retiraPj) && db.getCadastroPendenteCount()) {
        return syncCadastro(db);
    }
    return sincronizarFilaClientes(db);
}

function sincronizarFilaClientes(db, retiradasLiberadas) {
    if (clientesSyncs.has(db)) return clientesSyncs.get(db);
    const task = runClientesSync_(db, retiradasLiberadas).catch(e => ({ok:false,error:e.message}))
        .finally(() => clientesSyncs.delete(db));
    clientesSyncs.set(db,task);
    return task;
}

async function runClientesSync_(db, retiradasLiberadas) {
    const url = getGasUrl(), token = getGasRouteToken();
    if (!url || !token) return {ok:false,skipped:true,error:'Configure a URL e o token do cadastro.'};
    const bloqueados = new Set(db.listarConflitosCadastro().map(r => r.tipo + '/' + r.id));
    const aguardarPontos = db.getCadastroPendenteCount() > 0;
    const adiados = new Set();
    const fila = db.listarOperacoesCadastroPendentes().filter(op => {
        const chave = op.tipo + '/' + op.id;
        if (aguardarPontos && retiraPj(op) && !retiradasLiberadas?.has(op.opId)) adiados.add(chave);
        return !adiados.has(chave) && !bloqueados.has(chave);
    });
    let enviados = 0, rev;
    do {
        const ativos = new Set(db.listarOperacoesCadastroPendentes().map(op => op.opId));
        const operacoes = fila.splice(0,500).filter(op => ativos.has(op.opId) && !bloqueados.has(op.tipo + '/' + op.id));
        const r = await postCadastro_(url,{action:'clientesSync',token,operacoes});
        if (!r.ok) return r;
        if (r.clientesSync !== true || !Number.isSafeInteger(r.rev) || r.rev < 0 ||
            !['pjs','pfs','vinculos','aceitas','conflitos','invalidas'].every(k => Array.isArray(r[k])))
            return {ok:false,error:'O GAS precisa oferecer a sincronização de clientes.'};
        db.aplicarRespostaClientes(r,operacoes);
        for (const c of db.listarConflitosCadastro()) bloqueados.add(c.tipo + '/' + c.id);
        await db.flush({exigirPersistencia:true});
        enviados += r.aceitas.length;
        rev = r.rev;
    } while (fila.length);
    return {ok:true,rev,enviados,conflitos:db.listarConflitosCadastro().length};
}
