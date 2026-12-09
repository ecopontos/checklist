/**
 * Database module for App3 - Coleta & Roteiros
 * Uses sql.js (SQLite WebAssembly)
 */

// O banco SQLite inteiro é persistido como um único blob. No navegador/PWA
// vai para o IndexedDB (sem o limite de ~5 MB do localStorage); onde não há
// IndexedDB (ex.: testes em node:vm) continua no localStorage como antes.
const DB_KEY = 'app3_db';
// Mesmo formato que o GAS aceita no cadastro compartilhado. O id_rota aparece
// na tela e em atributos HTML; restringir os caracteres fecha a porta para
// injeção de código vinda de CSV ou digitação.
const ID_ROTA_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function idRotaValido(value) {
    return ID_ROTA_RE.test(String(value ?? '').trim());
}
const IDB_NAME = 'satelite-checklist';
const IDB_STORE = 'kv';
const IDB_VERSION = 2;
const DB_LOCK = `${IDB_NAME}:${DB_KEY}`;

class DatabaseUpgradeBlocked extends Error {}

function showDatabaseNotice(message) {
    const notice = document.createElement('section');
    notice.setAttribute('role', 'alert');
    Object.assign(notice.style, {
        position: 'fixed', inset: '0', zIndex: '2147483647', background: '#fff',
        color: '#222', padding: '2rem', font: '1rem system-ui'
    });
    const text = document.createElement('p');
    text.textContent = message;
    const retry = document.createElement('button');
    retry.textContent = 'Recarregar';
    retry.addEventListener('click', () => location.reload());
    notice.append(text, retry);
    document.body.append(notice);
    retry.focus?.();
}

function idbOpen() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(IDB_NAME, IDB_VERSION);
        let blocked = false;
        request.onupgradeneeded = event => {
            if (event.oldVersion === 0) request.result.createObjectStore(IDB_STORE);
        };
        request.onsuccess = () => {
            if (blocked) request.result.close();
            else resolve(request.result);
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () => {
            blocked = true;
            reject(new DatabaseUpgradeBlocked('Feche as abas e janelas com a versão anterior do aplicativo para concluir a atualização do banco local. Depois, recarregue esta página.'));
        };
    });
}

function idbRun(conn, mode, operation) {
    return new Promise((resolve, reject) => {
        const tx = conn.transaction(IDB_STORE, mode);
        const request = operation(tx.objectStore(IDB_STORE));
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = () => reject(tx.error || request.error);
        tx.onabort = () => reject(tx.error || new Error('Transação IndexedDB abortada.'));
    });
}

class AppDatabase {
    constructor() {
        this.db = null;
        this.SQL = null;
        this._idb = null;
        this._pendingBytes = null;
        this._writing = null;
        this._resetting = false;
        this._saveErrorNotice = null;
        this._releaseLock = null;
        this._inactive = false;
        this._initializing = null;
        this._readOnly = false;
    }

    async _acquireLock() {
        const locks = globalThis.navigator?.locks;
        if (!locks?.request) {
            throw new Error('Este navegador não oferece o bloqueio necessário para proteger os dados em várias abas. Use um navegador atualizado e abra o aplicativo por HTTPS.');
        }
        await new Promise((resolve, reject) => {
            locks.request(DB_LOCK, { ifAvailable: true }, lock => {
                if (!lock) {
                    reject(new Error('O aplicativo está em uso em outra aba ou janela. Salve o trabalho nessa aba e feche-a antes de recarregar aqui.'));
                    return;
                }
                return new Promise(release => {
                    this._releaseLock = release;
                    resolve();
                });
            }).catch(error => reject(new Error('O navegador bloqueou o acesso exclusivo aos dados locais.', { cause: error })));
        });
    }

    _releaseDatabaseLock() {
        this._idb?.close();
        this._idb = null;
        this._releaseLock?.();
        this._releaseLock = null;
    }

    // Abre o IndexedDB e devolve os bytes salvos. Na primeira execução migra o
    // banco antigo do localStorage. Se um banco antigo reaparecer depois da
    // migração (versão pré-PWA usada de novo), ele é guardado como cópia de
    // segurança no IndexedDB em vez de sobrescrever o banco atual.
    async _loadFromIndexedDb() {
        this._idb = await idbOpen();
        const stored = await idbRun(this._idb, 'readonly', store => store.get(DB_KEY));
        const legacy = localStorage.getItem(DB_KEY);
        let bytes = stored ? new Uint8Array(stored) : null;
        if (legacy) {
            const legacyBytes = new Uint8Array(JSON.parse(legacy));
            if (bytes) {
                const backupKey = `${DB_KEY}_localstorage_${new Date().toISOString()}`;
                await idbRun(this._idb, 'readwrite', store => store.put(legacyBytes, backupKey));
                console.warn(`Banco antigo do localStorage preservado no IndexedDB como "${backupKey}".`);
            } else {
                await idbRun(this._idb, 'readwrite', store => store.put(legacyBytes, DB_KEY));
                bytes = legacyBytes;
            }
            localStorage.removeItem(DB_KEY);
        }
        if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
            navigator.storage.persist().catch(() => {});
        }
        return bytes;
    }

    _installUnloadGuard() {
        if (typeof window === 'undefined' || typeof document === 'undefined') return;
        // Gravações no IndexedDB são assíncronas e o app troca de página a
        // cada menu: segura a navegação por link até o banco terminar de
        // gravar, e pede confirmação se a página for fechada no meio.
        document.addEventListener('click', event => {
            if (!this.hasPendingWrites()) return;
            const link = event.target.closest && event.target.closest('a[href]');
            if (!link || link.target === '_blank' || link.hasAttribute('download')) return;
            if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
            const href = link.href;
            if (!href || href.startsWith('javascript:') || new URL(href).origin !== location.origin) return;
            event.preventDefault();
            this.flush({ exigirPersistencia: true }).then(() => { location.href = href; })
                .catch(() => {});
        }, true);
        window.addEventListener('beforeunload', event => {
            if (!this.hasPendingWrites()) return;
            event.preventDefault();
            event.returnValue = '';
        });
        window.addEventListener('pagehide', () => {
            if (this.hasPendingWrites()) return;
            this._inactive = true;
            this._releaseDatabaseLock();
        });
        window.addEventListener('pageshow', event => {
            if (event.persisted && this._inactive) location.reload();
        });
    }

    init({ somenteLeitura = false } = {}) {
        if (!this._initializing) {
            this._readOnly = somenteLeitura;
            this._initializing = somenteLeitura ? this._openSnapshot() : this._init();
        }
        return this._initializing;
    }

    // A janela de impressão usa os dados confirmados pela aba de Roteiros.
    async _openSnapshot() {
        const conn = await idbOpen();
        let bytes;
        try {
            bytes = await idbRun(conn, 'readonly', store => store.get(DB_KEY));
        } finally {
            conn.close();
        }
        if (!bytes) throw new Error('Nenhum banco local disponível para impressão.');
        this.SQL = await initSqlJs({ locateFile: file => `./vendor/${file}` });
        this.db = new this.SQL.Database(new Uint8Array(bytes));
    }

    async _init() {
        const browser = typeof window !== 'undefined' && typeof document !== 'undefined';
        if (browser) {
            try {
                await this._acquireLock();
            } catch (error) {
                showDatabaseNotice(error.message);
                throw error;
            }
        }
        try {
            await this._openDatabase(browser);
            if (browser) {
                await this.flush({ exigirPersistencia: true });
                this._installUnloadGuard();
            }
        } catch (cause) {
            if (!browser) throw cause;
            this._saveErrorNotice?.remove();
            this._saveErrorNotice = null;
            this.db?.close();
            this.db = null;
            this._releaseDatabaseLock();
            const error = cause instanceof DatabaseUpgradeBlocked ? cause
                : new Error('Não foi possível abrir ou gravar o armazenamento local. Verifique se o navegador permite armazenar os dados deste aplicativo e recarregue.', { cause });
            showDatabaseNotice(error.message);
            throw error;
        }
    }

    async _openDatabase(browser) {
        // Load sql.js
        this.SQL = await initSqlJs({
            locateFile: file => `./vendor/${file}`
        });

        let savedBytes = null;
        if (typeof indexedDB !== 'undefined' && indexedDB) {
            try {
                savedBytes = await this._loadFromIndexedDb();
            } catch (error) {
                if (browser) throw error;
                console.warn('IndexedDB indisponível; usando localStorage.', error);
                this._idb = null;
            }
        }
        if (!this._idb) {
            if (browser) throw new Error('IndexedDB indisponível.');
            const savedDb = localStorage.getItem(DB_KEY);
            if (savedDb) savedBytes = new Uint8Array(JSON.parse(savedDb));
        }
        this.db = savedBytes ? new this.SQL.Database(savedBytes) : new this.SQL.Database();
        this.createTables();
        this.migrateSchema();
        this.migrateColetaSchema();
        this.migrateCadastroSchema();
        this.migrateNovidadesSchema();
        // Importações antigas uniam pontos pelo nome. Força uma nova leitura
        // do cadastro uma única vez depois da correção da identidade por idRota.
        // Uma base sem pontos também precisa receber o CSV, inclusive quando
        // já foi salva vazia após uma limpeza que deixou a data de importação.
        if (localStorage.getItem('app3_rota_identity_version') !== '2' ||
            !this.db.exec('SELECT 1 FROM clientes LIMIT 1').length) {
            if (typeof localStorage.removeItem === 'function') {
                localStorage.removeItem('app3_last_drive_sync');
                localStorage.removeItem('app3_last_roteiros_csv_drive_sync');
            }
            localStorage.setItem('app3_rota_identity_version', '2');
        }
    }

    // Migração idempotente: adiciona colunas de cliente em bancos locais já
    // existentes (o CREATE TABLE IF NOT EXISTS não as adicionaria). Ao incluir
    // id_cliente pela primeira vez, força um reimport para popular os campos
    // novos a partir das rows achatadas do Sheets.
    migrateSchema() {
        const cols = this._tableColumns('clientes');
        if (cols.length) {
            const adds = [];
            if (!cols.includes('id_cliente')) adds.push('id_cliente TEXT');
            if (!cols.includes('complemento')) adds.push('complemento TEXT');
            if (!cols.includes('telefone1')) adds.push('telefone1 TEXT');
            if (!cols.includes('telefone2')) adds.push('telefone2 TEXT');
            if (adds.length) {
                const addedIdCliente = adds.some(def => def.startsWith('id_cliente'));
                adds.forEach(def => this.db.run(`ALTER TABLE clientes ADD COLUMN ${def}`));
                if (addedIdCliente) {
                    localStorage.removeItem('app3_last_drive_sync');
                }
                this.save();
            }
        }

        const roteirosCols = this._tableColumns('roteiros');
        if (roteirosCols.length && !roteirosCols.includes('tipo_residuo')) {
            this.db.run('ALTER TABLE roteiros ADD COLUMN tipo_residuo TEXT');
            this.save();
        }
    }

    // O app é o dono do cadastro de clientes e roteiros. Tudo que for criado
    // ou editado aqui recebe editado_em, e a importação do CSV do Access nunca
    // sobrescreve esses registros (ver importRoteirosRows).
    migrateCadastroSchema() {
        const addColumn = (table, column) => {
            const cols = this._tableColumns(table);
            if (cols.length && !cols.includes(column)) {
                this.db.run(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
            }
        };
        addColumn('clientes', 'editado_em');
        addColumn('clientes', 'enviado_em');
        addColumn('roteiros', 'editado_em');
        addColumn('roteiros', 'enviado_em');
        // chave: nome original do roteiro (imutável), identifica o mesmo
        // roteiro em todos os dispositivos mesmo depois de renomeado.
        addColumn('roteiros', 'chave');
        this.db.run(`
            CREATE TABLE IF NOT EXISTS cadastro_sync_cursor (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                revisao INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS roteiro_alias (
                nome_origem TEXT PRIMARY KEY,
                roteiro_id INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS cliente_excluido (
                id_rota TEXT PRIMARY KEY,
                excluido_em TEXT NOT NULL
            );
        `);
        addColumn('cliente_excluido', 'enviado_em');
        // O marcador legado podia avançar antes da gravação do SQLite. Releia desde zero.
        localStorage.removeItem?.('app3_cadastro_rev');
        this.save();
    }

    _tableColumns(table) {
        const res = this.db.exec(`PRAGMA table_info(${table})`);
        if (!res.length) return [];
        const nameIdx = res[0].columns.indexOf('name');
        return res[0].values.map(v => v[nameIdx]);
    }

    migrateNovidadesSchema() {
        this.db.run(`CREATE TABLE IF NOT EXISTS roteiro_inclusoes (
            inclusao_id TEXT PRIMARY KEY, id_rota TEXT NOT NULL, roteiro_chave TEXT NOT NULL,
            incluido_em TEXT, baseline INTEGER DEFAULT 0, rev INTEGER DEFAULT 0,
            atendimento_data TEXT, atendimento_sync_id TEXT);
            CREATE TABLE IF NOT EXISTS roteiro_inclusao_atual (id_rota TEXT PRIMARY KEY, inclusao_id TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS novidades_revisoes (roteiro_chave TEXT PRIMARY KEY, rev INTEGER NOT NULL);`);
        for (const col of ['inclusao_id', 'roteiro_chave']) {
            if (!this._tableColumns('coletas').includes(col)) this.db.run(`ALTER TABLE coletas ADD COLUMN ${col} TEXT`);
        }
        this.save();
    }

    getInclusaoAtual(idRota) {
        const row = this._queryRows(`SELECT i.* FROM roteiro_inclusoes i JOIN roteiro_inclusao_atual a
            ON a.inclusao_id=i.inclusao_id WHERE a.id_rota=?`, [String(idRota)])[0];
        if (!row) return null;
        return { ...row, baseline: !!row.baseline,
            atendimento: row.atendimento_data ? { data: row.atendimento_data, sync_id: row.atendimento_sync_id } : null };
    }

    _guardarInclusao(i) {
        this.db.run(`INSERT INTO roteiro_inclusoes
            (inclusao_id,id_rota,roteiro_chave,incluido_em,baseline,rev,atendimento_data,atendimento_sync_id)
            VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(inclusao_id) DO UPDATE SET
            rev=excluded.rev, atendimento_data=excluded.atendimento_data, atendimento_sync_id=excluded.atendimento_sync_id`,
            [i.inclusao_id,i.id_rota,i.roteiro_chave,i.incluido_em || null,i.baseline ? 1:0,i.rev || 0,
                i.atendimento?.data || null,i.atendimento?.sync_id || null]);
        this.db.run('INSERT OR REPLACE INTO roteiro_inclusao_atual VALUES (?,?)',[i.id_rota,i.inclusao_id]);
    }

    aplicarInclusoesRemotas({ roteiro_chave, rev, inclusoes }) {
        if (!Number.isSafeInteger(rev) || rev < 0 || !Array.isArray(inclusoes) || !roteiro_chave) throw Error('Novidades inválidas');
        for (const i of inclusoes) {
            if (!i.inclusao_id || !idRotaValido(i.id_rota) || i.roteiro_chave !== roteiro_chave ||
                (!i.baseline && !Number.isFinite(Date.parse(i.incluido_em)))) throw Error('Inclusão inválida');
        }
        this._mutate(() => {
            const previous = this._queryRows('SELECT rev FROM novidades_revisoes WHERE roteiro_chave=?',[roteiro_chave])[0];
            if (previous && previous.rev > rev) return;
            for (const i of inclusoes) {
                const c=this.getClienteByIdRota(i.id_rota);
                if (!c) continue;
                const r=this._queryRows('SELECT COALESCE(chave,nome) AS chave FROM roteiros WHERE id=?',[c.roteiro_id])[0];
                if (r?.chave !== roteiro_chave) continue;
                const local=this.getInclusaoAtual(i.id_rota);
                if (c.editado_em && (!c.enviado_em || c.enviado_em < c.editado_em) && local && local.inclusao_id !== i.inclusao_id) continue;
                this._guardarInclusao(i);
            }
            this.db.run('INSERT OR REPLACE INTO novidades_revisoes VALUES (?,?)',[roteiro_chave,rev]);
        });
    }

    getNovidadesRoteiro(roteiroId) {
        const roteiro=this._queryRows('SELECT COALESCE(chave,nome) AS chave FROM roteiros WHERE id=?',[roteiroId])[0];
        if (!roteiro) return [];
        return this.getClientesByRoteiro(roteiroId).filter(c => c.ativo).map(c=>this.getInclusaoAtual(c.id_rota)).filter(i=>{
            if (!i || i.baseline || i.roteiro_chave !== roteiro.chave || i.atendimento) return false;
            const dia=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo'}).format(new Date(i.incluido_em));
            return !this._queryRows(`SELECT id FROM coletas WHERE inclusao_id=? AND id_rota=? AND roteiro_chave=?
                AND data>=? AND (quantidade>0 OR LENGTH(TRIM(COALESCE(intercorrencia,'')))>0) LIMIT 1`,
                [i.inclusao_id,i.id_rota,i.roteiro_chave,dia]).length;
        });
    }

    migrateColetaSchema() {
        const cols = this._tableColumns('coletas');
        if (!cols.length) return;
        const additions = [
            ['operation_id', 'TEXT'],
            ['cliente_snapshot', 'TEXT'],
            ['roteiro_snapshot', 'TEXT'],
            ['context_source', 'TEXT']
        ];
        this._mutate(() => {
            additions.forEach(([name, type]) => {
                if (!cols.includes(name)) this.db.run(`ALTER TABLE coletas ADD COLUMN ${name} ${type}`);
            });
            // Para registros antigos só é possível congelar o retrato local
            // disponível na migração. A origem fica explícita para auditoria.
            this.db.run(`UPDATE coletas SET
                cliente_snapshot = COALESCE(cliente_snapshot,
                    (SELECT cliente FROM clientes WHERE id_rota = coletas.id_rota), ''),
                roteiro_snapshot = COALESCE(roteiro_snapshot,
                    (SELECT r.nome FROM clientes cl JOIN roteiros r ON r.id = cl.roteiro_id
                     WHERE cl.id_rota = coletas.id_rota), ''),
                context_source = 'legacy-local'
                WHERE context_source IS NULL`);
        });
    }

    createTables() {
        this.db.run(`
            CREATE TABLE IF NOT EXISTS roteiros (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                nome TEXT UNIQUE NOT NULL,
                last_sync TEXT,
                sync_id TEXT
            );

            CREATE TABLE IF NOT EXISTS clientes (
                id_rota TEXT PRIMARY KEY,
                id_cliente TEXT,
                cliente TEXT NOT NULL,
                logradouro TEXT,
                numero TEXT,
                complemento TEXT,
                cep TEXT,
                telefone1 TEXT,
                telefone2 TEXT,
                roteiro_id INTEGER,
                ordem INTEGER,
                ativo INTEGER DEFAULT 1,
                pj_id TEXT,
                endereco_proprio INTEGER DEFAULT 0,
                last_sync TEXT,
                sync_id TEXT,
                FOREIGN KEY (roteiro_id) REFERENCES roteiros(id)
            );

            CREATE TABLE IF NOT EXISTS coletas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                id_rota TEXT,
                data TEXT,
                quantidade INTEGER,
                intercorrencia TEXT,
                last_sync TEXT,
                sync_id TEXT,
                operation_id TEXT,
                cliente_snapshot TEXT,
                roteiro_snapshot TEXT,
                context_source TEXT,
                FOREIGN KEY (id_rota) REFERENCES clientes(id_rota)
            );

            CREATE TABLE IF NOT EXISTS coleta_operations (
                operation_id TEXT PRIMARY KEY,
                payload TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS whatsapp_campaigns (
                campaign_id TEXT PRIMARY KEY,
                message_template TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('active','completed')),
                created_at TEXT NOT NULL,
                completed_at TEXT
            );

            CREATE TABLE IF NOT EXISTS whatsapp_campaign_items (
                item_id TEXT PRIMARY KEY,
                campaign_id TEXT NOT NULL,
                occurrence_id TEXT NOT NULL,
                id_rota TEXT NOT NULL,
                cliente_snapshot TEXT NOT NULL,
                roteiro_snapshot TEXT NOT NULL,
                coleta_data TEXT NOT NULL,
                intercorrencia_snapshot TEXT NOT NULL,
                message_snapshot TEXT NOT NULL,
                phones_snapshot TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('pending','opened','deferred','confirmed')),
                phone_slot INTEGER,
                phone_snapshot TEXT,
                opened_at TEXT,
                confirmed_at TEXT
            );

            CREATE INDEX IF NOT EXISTS idx_whatsapp_item_occurrence
                ON whatsapp_campaign_items(occurrence_id);
            CREATE INDEX IF NOT EXISTS idx_whatsapp_item_campaign
                ON whatsapp_campaign_items(campaign_id);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_one_active
                ON whatsapp_campaigns(status) WHERE status = 'active';

            CREATE TABLE IF NOT EXISTS whatsapp_dismissed_occurrences (
                occurrence_id TEXT PRIMARY KEY,
                dismissed_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS roteiro_change_outbox (
                change_id TEXT PRIMARY KEY,
                id_rota TEXT NOT NULL,
                inativo INTEGER NOT NULL,
                ordem REAL NOT NULL,
                roteiro TEXT NOT NULL,
                alterado_em TEXT NOT NULL,
                origem TEXT NOT NULL,
                sent_at TEXT
            );

            CREATE TABLE IF NOT EXISTS cliente_change_outbox (
                change_id TEXT PRIMARY KEY,
                id_cliente TEXT NOT NULL,
                campos TEXT NOT NULL,
                alterado_em TEXT NOT NULL,
                origem TEXT NOT NULL,
                sent_at TEXT
            );

            CREATE TABLE IF NOT EXISTS logradouro_legado (
                id_rota TEXT PRIMARY KEY,
                logradouro TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS cadastro_pj (
                id TEXT PRIMARY KEY, id_pj_origem TEXT, id_unico2 TEXT, nome TEXT NOT NULL,
                tipo TEXT, endereco TEXT, telefone1 TEXT, telefone2 TEXT, unidades TEXT,
                ativo INTEGER NOT NULL DEFAULT 1, rev INTEGER NOT NULL DEFAULT 0, criado_em TEXT NOT NULL, atualizado_em TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS cadastro_pf (
                id TEXT PRIMARY KEY, id_pf_origem TEXT, nome TEXT NOT NULL, tipo TEXT,
                endereco TEXT, telefone1 TEXT, telefone2 TEXT, ativo INTEGER NOT NULL DEFAULT 1,
                rev INTEGER NOT NULL DEFAULT 0, criado_em TEXT NOT NULL, atualizado_em TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS cadastro_vinculo (
                id TEXT PRIMARY KEY, id_contato_origem TEXT, pj_id TEXT NOT NULL, pf_id TEXT NOT NULL,
                tipo_contato TEXT, ativo INTEGER NOT NULL DEFAULT 1, rev INTEGER NOT NULL DEFAULT 0, criado_em TEXT NOT NULL, atualizado_em TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS cadastro_conflitos (
                tipo TEXT NOT NULL, entidade_id TEXT NOT NULL, remoto TEXT NOT NULL, motivo TEXT NOT NULL,
                PRIMARY KEY(tipo, entidade_id)
            );
            CREATE TABLE IF NOT EXISTS cadastro_outbox (
                op_id TEXT PRIMARY KEY, tipo TEXT NOT NULL, entidade_id TEXT NOT NULL,
                rev_base INTEGER NOT NULL, dados TEXT NOT NULL, criado_em TEXT NOT NULL, enviado_em TEXT
            );
        `);
        for (const [column, definition] of [['pj_id', 'TEXT'], ['endereco_proprio', 'INTEGER DEFAULT 0']]) {
            if (!this._tableColumns('clientes').includes(column)) this.db.run(`ALTER TABLE clientes ADD COLUMN ${column} ${definition}`);
        }
        for (const table of ['cadastro_pj', 'cadastro_pf', 'cadastro_vinculo']) {
            if (!this._tableColumns(table).includes('rev')) this.db.run(`ALTER TABLE ${table} ADD COLUMN rev INTEGER NOT NULL DEFAULT 0`);
        }
        for (const table of ['cadastro_pj', 'cadastro_pf']) {
            for (const column of ['logradouro', 'bairro', 'numero', 'complemento', 'cep']) {
                if (!this._tableColumns(table).includes(column)) this.db.run(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
            }
        }
        this.save();
    }

    save() {
        if (this._readOnly) throw new Error('O banco está em modo somente leitura.');
        if (this._inactive) throw new Error('Recarregue a página para acessar o banco local.');
        if (this._resetting) return;
        const data = this.db.export();
        if (this._idb) {
            this._pendingBytes = data;
            this._writeToIndexedDb();
            return;
        }
        const array = Array.from(data);
        localStorage.setItem(DB_KEY, JSON.stringify(array));
    }

    _showSaveError() {
        if (this._saveErrorNotice || typeof document === 'undefined') return;
        const notice = document.createElement('section');
        notice.setAttribute('role', 'alert');
        Object.assign(notice.style, {
            position: 'fixed', bottom: '1rem', right: '1rem', zIndex: '2147483647',
            maxWidth: '24rem', padding: '1rem', border: '1px solid #b44230',
            background: '#fff', color: '#222', font: '1rem system-ui'
        });
        const text = document.createElement('p');
        text.textContent = 'O navegador não conseguiu gravar os dados. Tente salvar novamente ou baixe um backup desta aba antes de fechá-la.';
        const backup = document.createElement('button');
        backup.textContent = 'Baixar backup';
        backup.addEventListener('click', () => this.downloadDatabase());
        const retry = document.createElement('button');
        retry.textContent = 'Tentar salvar novamente';
        retry.addEventListener('click', () => {
            retry.disabled = true;
            this.flush({ exigirPersistencia: true }).catch(() => { retry.disabled = false; });
        });
        notice.append(text, backup, retry);
        document.body.append(notice);
        this._saveErrorNotice = notice;
    }

    // Grava sempre o retrato mais recente; saves feitos durante uma gravação
    // em andamento são coalescidos na próxima volta do laço.
    _writeToIndexedDb() {
        if (this._writing) return this._writing;
        this._writing = (async () => {
            let bytes;
            try {
                while (this._pendingBytes) {
                    bytes = this._pendingBytes;
                    this._pendingBytes = null;
                    await idbRun(this._idb, 'readwrite', store => store.put(bytes, DB_KEY));
                    this._lastWriteError = null;
                }
                this._saveErrorNotice?.remove();
                this._saveErrorNotice = null;
            } catch (error) {
                this._pendingBytes ??= bytes;
                this._lastWriteError = error;
                console.error('Falha ao gravar o banco local no IndexedDB.', error);
                this._showSaveError();
            } finally {
                this._writing = null;
            }
        })();
        return this._writing;
    }

    hasPendingWrites() {
        return Boolean(this._writing || this._pendingBytes);
    }

    // Resolve quando o último save() já estiver gravado no disco.
    async flush({ exigirPersistencia = false } = {}) {
        if (this._inactive) throw new Error('Recarregue a página para acessar o banco local.');
        if (this._pendingBytes && !this._writing) this._writeToIndexedDb();
        while (this._writing) await this._writing;
        if (exigirPersistencia && this._lastWriteError) throw this._lastWriteError;
    }

    // Apaga o banco local (Admin > Resetar). Depois disso nenhum save() grava
    // mais nada até a página ser recarregada.
    async resetStorage() {
        if (this._readOnly) throw new Error('O banco está em modo somente leitura.');
        if (this._inactive) throw new Error('Recarregue a página para acessar o banco local.');
        this._resetting = true;
        this._pendingBytes = null;
        await this.flush();
        if (this._idb) await idbRun(this._idb, 'readwrite', store => store.delete(DB_KEY));
        this._pendingBytes = null;
        localStorage.removeItem(DB_KEY);
        localStorage.removeItem('app3_cadastro_rev');
        localStorage.removeItem('app3_last_drive_sync');
        localStorage.removeItem('app3_last_roteiros_csv_drive_sync');
    }

    // Descarta a mutação em memória (e qualquer gravação pendente dela) voltando
    // ao retrato anterior, depois propaga o erro.
    _restoreSnapshot(before, error) {
        this.db.close();
        this.db = new this.SQL.Database(before);
        this._pendingBytes = null;
        this._lastWriteError = null;
        this._saveErrorNotice?.remove();
        this._saveErrorNotice = null;
        throw error;
    }

    // Atômico em memória: aplica a mutação e enfileira a gravação; desfaz apenas
    // se a própria mutação (ou um save síncrono, como no localStorage) falhar. A
    // durabilidade fica a cargo de um flush explícito ou da saída da página.
    _mutate(action) {
        const before = this.db.export();
        try {
            const result = action();
            this.save();
            return result;
        } catch (error) {
            this._restoreSnapshot(before, error);
        }
    }

    // Atômico durável: além da mutação em memória, exige a confirmação da
    // gravação (inclusive a escrita assíncrona no IndexedDB) e desfaz tudo se a
    // persistência falhar. Por depender dessa confirmação, é assíncrono.
    async _persistAtomic(action) {
        const before = this.db.export();
        try {
            const result = action();
            this.save();
            await this.flush({ exigirPersistencia: true });
            return result;
        } catch (error) {
            this._restoreSnapshot(before, error);
        }
    }

    // --- Roteiros ---
    addRoteiro(nome, tipoResiduo = '') {
        this.db.run(`
            INSERT INTO roteiros (nome, tipo_residuo) VALUES (?, ?)
            ON CONFLICT(nome) DO UPDATE SET tipo_residuo = excluded.tipo_residuo
        `, [nome, tipoResiduo]);
        this.save();
    }

    getRoteiros() {
        const res = this.db.exec("SELECT id, nome, tipo_residuo FROM roteiros ORDER BY nome");
        return res.length ? res[0].values.map(v => ({ id: v[0], nome: v[1], tipo_residuo: v[2] || '' })) : [];
    }

    // --- Clientes ---
    salvarEntidadeCadastro(tipo, dados = {}) {
        dados = { ...dados,
            id_pj_origem: dados.id_pj_origem ?? dados.idPJ,
            id_pf_origem: dados.id_pf_origem ?? dados.idPF,
            id_contato_origem: dados.id_contato_origem ?? dados.idContato,
            tipo_contato: dados.tipo_contato ?? dados.TipoContato };
        const tabelas = { pj: ['cadastro_pj', 'pj'], pf: ['cadastro_pf', 'pf'], vinculo: ['cadastro_vinculo', 'vinculo'] };
        if (!tabelas[tipo]) throw new Error(`Tipo de cadastro inválido: ${tipo}`);
        const [table, prefix] = tabelas[tipo];
        const agora = new Date().toISOString();
        const id = String(dados.id || newUuid());
        const fields = tipo === 'pj'
            ? ['id','id_pj_origem','id_unico2','nome','tipo','endereco','logradouro','bairro','numero','complemento','cep','telefone1','telefone2','unidades','ativo','criado_em','atualizado_em']
            : tipo === 'pf'
                ? ['id','id_pf_origem','nome','tipo','endereco','logradouro','bairro','numero','complemento','cep','telefone1','telefone2','ativo','criado_em','atualizado_em']
                : ['id','id_contato_origem','pj_id','pf_id','tipo_contato','ativo','criado_em','atualizado_em'];
        const existing = this._queryRows(`SELECT * FROM ${table} WHERE id = ?`, [id])[0] || {};
        if (dados.ativo === false && existing.ativo) {
            const deps = tipo === 'pj' ? this._queryRows('SELECT id_rota AS id, \'ponto\' AS tipo FROM clientes WHERE pj_id = ? AND ativo = 1 UNION ALL SELECT id, \'vinculo\' FROM cadastro_vinculo WHERE pj_id = ? AND ativo = 1', [id, id]) :
                tipo === 'pf' ? this._queryRows('SELECT id, \'vinculo\' AS tipo FROM cadastro_vinculo WHERE pf_id = ? AND ativo = 1', [id]) : [];
            if (deps.length) { const error = new Error('Entidade possui dependências ativas.'); error.code = 'CADASTRO_DEPENDENCIAS_ATIVAS'; error.dependencias = deps; throw error; }
        }
        if (tipo === 'vinculo') { dados.pj_id = dados.pj_id ?? existing.pj_id; dados.pf_id = dados.pf_id ?? existing.pf_id; }
        const values = fields.map(field => field === 'id' ? id : field === 'criado_em' ? (dados.criado_em || existing.criado_em || agora) : field === 'atualizado_em' ? agora :
            field === 'ativo' ? (dados.ativo === undefined ? (existing.ativo ?? 1) : (dados.ativo === false ? 0 : 1)) : (dados[field] ?? existing[field] ?? ''));
        return this._mutate(() => {
            if (tipo === 'vinculo') {
                const refs = this._queryRows('SELECT id, ativo FROM cadastro_pj WHERE id = ? UNION ALL SELECT id, ativo FROM cadastro_pf WHERE id = ?', [dados.pj_id, dados.pf_id]);
                if (refs.length !== 2 || refs.some(row => Number(row.ativo) !== 1)) throw new Error('Vínculo exige PJ e PF ativas existentes.');
            }
            const rev = Number(existing.rev || 0);
            const quoted = fields.join(', '), marks = fields.map(() => '?').join(', ');
            this.db.run(`INSERT INTO ${table} (${quoted}) VALUES (${marks}) ON CONFLICT(id) DO UPDATE SET ${fields.filter(f => !['id','criado_em'].includes(f)).map(f => `${f}=excluded.${f}`).join(', ')}`, values);
            this.db.run(`UPDATE ${table} SET rev = rev + 1 WHERE id = ?`, [id]);
            const snapshot = this._queryRows(`SELECT * FROM ${table} WHERE id = ?`, [id])[0];
            this.db.run('INSERT INTO cadastro_outbox (op_id,tipo,entidade_id,rev_base,dados,criado_em) VALUES (?,?,?,?,?,?)', [newUuid(), prefix, id, rev, JSON.stringify(snapshot), agora]);
            return snapshot;
        });
    }

    listarEntidadesCadastro(tipo, filtro = {}) {
        const table = { pj: 'cadastro_pj', pf: 'cadastro_pf', vinculo: 'cadastro_vinculo' }[tipo];
        if (!table) throw new Error(`Tipo de cadastro inválido: ${tipo}`);
        const where = filtro.incluirRetirados ? '' : ' WHERE ativo = 1';
        const rows = this._queryRows(`SELECT * FROM ${table}${where} ORDER BY ${tipo === 'vinculo' ? 'id' : 'nome COLLATE NOCASE, id'}`);
        if (!filtro || !filtro.busca) return rows;
        const busca = String(filtro.busca).toLocaleLowerCase();
        return rows.filter(row => Object.values(row).some(value => String(value ?? '').toLocaleLowerCase().includes(busca)));
    }

    listarOperacoesCadastroPendentes() {
        return this._queryRows('SELECT op_id AS opId, tipo, entidade_id AS id, rev_base AS revBase, dados, criado_em AS criadoEm FROM cadastro_outbox WHERE enviado_em IS NULL ORDER BY rowid').map(row => ({ ...row, dados: JSON.parse(row.dados) }));
    }

    listarConflitosCadastro() {
        return this._queryRows('SELECT tipo, entidade_id AS id, remoto, motivo FROM cadastro_conflitos').map(row => ({
            ...row, remoto: JSON.parse(row.remoto),
            local: this._queryRows('SELECT * FROM cadastro_' + row.tipo + ' WHERE id = ?', [row.id])[0]
        }));
    }

    _gravarCadastroCompartilhado(tipo, registro, colunas) {
        const fields = colunas.filter(field => Object.hasOwn(registro, field));
        const marks = fields.map(() => '?').join(',');
        this.db.run(`INSERT OR REPLACE INTO cadastro_${tipo} (${fields.join(',')}) VALUES (${marks})`,
            fields.map(field => registro[field]));
    }

    aplicarRespostaClientes(resposta, enviadas) {
        const porId = new Map(enviadas.map(op => [op.opId, op]));
        const resultados = [...resposta.aceitas, ...resposta.conflitos.map(r => r.opId), ...resposta.invalidas.map(r => r.opId)];
        if (new Set(resultados).size !== enviadas.length || resultados.length !== enviadas.length ||
            resultados.some(id => !porId.has(id))) throw new Error('Resposta incompleta para o lote de clientes.');
        const canonicos = new Map();
        for (const [tipo,grupo] of [['pj','pjs'],['pf','pfs'],['vinculo','vinculos']]) {
            for (const r of resposta[grupo]) canonicos.set(tipo + '/' + r.id,r.rev);
        }
        for (const id of resposta.aceitas) {
            const op = porId.get(id);
            const rev = canonicos.get(op.tipo + '/' + op.id);
            if (!Number.isSafeInteger(rev) || rev <= op.revBase) throw new Error('Recibo sem registro na revisão confirmada.');
        }
        this._mutate(() => {
            this.db.run('BEGIN');
            for (const id of resposta.aceitas) this.db.run('DELETE FROM cadastro_outbox WHERE op_id=?',[id]);
            for (const falha of [...resposta.invalidas,...resposta.conflitos]) {
                const op = porId.get(falha.opId);
                this.db.run('INSERT OR IGNORE INTO cadastro_conflitos VALUES (?,?,?,?)',
                    [op.tipo,op.id,JSON.stringify(falha.remoto ?? null),falha.motivo || 'Revisão divergente']);
            }
            const pendentes = new Set(this._queryRows('SELECT DISTINCT tipo,entidade_id FROM cadastro_outbox')
                .map(r => r.tipo + '/' + r.entidade_id));
            const conflitos = new Set(this._queryRows('SELECT tipo,entidade_id FROM cadastro_conflitos')
                .map(r => r.tipo + '/' + r.entidade_id));
            for (const [tipo,grupo] of [['pj','pjs'],['pf','pfs'],['vinculo','vinculos']]) {
                const colunas = this._tableColumns('cadastro_' + tipo);
                for (const r of resposta[grupo]) {
                    if (!r || typeof r.id !== 'string' || !r.id || !Number.isSafeInteger(r.rev) || r.rev < 0 ||
                        ![0,1].includes(r.ativo)) throw new Error('Registro de cliente inválido.');
                    const chave = tipo + '/' + r.id;
                    if (conflitos.has(chave)) this.db.run('UPDATE cadastro_conflitos SET remoto=? WHERE tipo=? AND entidade_id=?',[JSON.stringify(r),tipo,r.id]);
                    if (!pendentes.has(chave)) this._gravarCadastroCompartilhado(tipo,r,colunas);
                }
            }
            this.db.run('COMMIT');
        });
    }

    resolverConflitoCadastro(tipo,id,decisao) {
        const conflito = this.listarConflitosCadastro().find(r => r.tipo === tipo && r.id === id);
        if (!conflito || !['local','remoto'].includes(decisao)) throw new Error('Decisão de conflito inválida.');
        return this._mutate(() => {
            this.db.run('BEGIN');
            this.db.run('DELETE FROM cadastro_outbox WHERE tipo=? AND entidade_id=?',[tipo,id]);
            this.db.run('DELETE FROM cadastro_conflitos WHERE tipo=? AND entidade_id=?',[tipo,id]);
            const colunas = this._tableColumns('cadastro_' + tipo);
            if (decisao === 'local') {
                const revBase = conflito.remoto?.rev || 0;
                const dados = {...conflito.local, rev:revBase + 1, atualizado_em:new Date().toISOString()};
                this._gravarCadastroCompartilhado(tipo,dados,colunas);
                this.db.run('INSERT INTO cadastro_outbox(op_id,tipo,entidade_id,rev_base,dados,criado_em) VALUES (?,?,?,?,?,?)',
                    [newUuid(),tipo,id,revBase,JSON.stringify(dados),dados.atualizado_em]);
            } else if (conflito.remoto) {
                this._gravarCadastroCompartilhado(tipo,conflito.remoto,colunas);
            } else this.db.run('DELETE FROM cadastro_' + tipo + ' WHERE id=?',[id]);
            this.db.run('COMMIT');
        });
    }

    retirarEntidadeCadastro(tipo, id) {
        const table = { pj: 'cadastro_pj', pf: 'cadastro_pf', vinculo: 'cadastro_vinculo' }[tipo];
        if (!table) throw new Error(`Tipo de cadastro inválido: ${tipo}`);
        if (!this._queryRows(`SELECT id FROM ${table} WHERE id = ?`, [id]).length) throw new Error('Entidade não encontrada.');
        const dependencias = tipo === 'pj'
            ? this._queryRows("SELECT id_rota AS id, 'ponto' AS tipo FROM clientes WHERE pj_id = ? AND ativo = 1", [id])
                .concat(this._queryRows('SELECT id FROM cadastro_vinculo WHERE pj_id = ? AND ativo = 1', [id]).map(row => ({ ...row, tipo: 'vinculo' })))
            : tipo === 'pf' ? this._queryRows("SELECT id, 'vinculo' AS tipo FROM cadastro_vinculo WHERE pf_id = ? AND ativo = 1", [id]) : [];
        if (dependencias.length) { const error = new Error('Entidade possui dependências ativas.'); error.code = 'CADASTRO_DEPENDENCIAS_ATIVAS'; error.dependencias = dependencias; throw error; }
        return this._mutate(() => {
            const agora = new Date().toISOString();
            this.db.run(`UPDATE ${table} SET ativo = 0, rev = rev + 1, atualizado_em = ? WHERE id = ?`, [agora, id]);
            const snapshot = this._queryRows(`SELECT * FROM ${table} WHERE id = ?`, [id])[0];
            this.db.run('INSERT INTO cadastro_outbox (op_id,tipo,entidade_id,rev_base,dados,criado_em) VALUES (?,?,?,?,?,?)', [newUuid(), tipo, id, Number(snapshot.rev) - 1, JSON.stringify(snapshot), agora]);
            return snapshot;
        });
    }

    // Se a planilha nao trouxer logradouro (ela nunca traz — só o CSV legado do
    // Access tem essa coluna), cai para o valor já salvo e, na falta dele, para
    // o backfill legado persistido em logradouro_legado. Isso torna o backfill
    // independente da ordem entre o import do CSV e o primeiro sync de uma rota
    // nova vinda do Sheets.
    upsertCliente(cliente, { origemApp = false } = {}) {
        if (!idRotaValido(cliente.idRota)) {
            throw new Error(`ID Rota inválido: "${String(cliente.idRota ?? '').slice(0, 40)}". Use só letras, números, ponto, hífen ou sublinhado (até 64).`);
        }
        cliente = { ...cliente, idRota: String(cliente.idRota).trim() };
        const anterior = this.getClienteByIdRota(cliente.idRota, { resolverCadastro: false });
        const manterEndereco = anterior?.endereco_proprio && cliente.endereco_proprio === undefined;
        this.db.run(`
            INSERT INTO clientes (id_rota, id_cliente, cliente, logradouro, numero, complemento, cep, telefone1, telefone2, roteiro_id, ordem, ativo, pj_id, endereco_proprio)
            VALUES (?, ?, ?, COALESCE(NULLIF(?, ''), (SELECT logradouro FROM logradouro_legado WHERE id_rota = ?)), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id_rota) DO UPDATE SET
                id_cliente = COALESCE(NULLIF(excluded.id_cliente, ''), id_cliente),
                cliente = excluded.cliente,
                logradouro = COALESCE(NULLIF(excluded.logradouro, ''), logradouro),
                numero = excluded.numero,
                complemento = excluded.complemento,
                cep = excluded.cep,
                telefone1 = excluded.telefone1,
                telefone2 = excluded.telefone2,
                roteiro_id = excluded.roteiro_id,
                ordem = excluded.ordem,
                ativo = excluded.ativo, pj_id = excluded.pj_id, endereco_proprio = excluded.endereco_proprio
        `, [
            cliente.idRota,
            cliente.idCliente || '',
            cliente.Cliente,
            manterEndereco ? anterior.logradouro : cliente.logradouro,
            cliente.idRota,
            manterEndereco ? anterior.numero : this._normalizeNumero(cliente.Número),
            manterEndereco ? anterior.complemento : cliente.Complemento || '',
            manterEndereco ? anterior.cep : cliente.CEP,
            this._normalizeNumero(cliente.Telefone1),
            this._normalizeNumero(cliente.Telefone2),
            cliente.roteiro_id,
            this._normalizeOrdem(cliente.Ordem),
            cliente.ativo ? 1 : 0, cliente.pj_id ?? anterior?.pj_id ?? '',
            (cliente.endereco_proprio ?? anterior?.endereco_proprio) ? 1 : 0
        ]);
        if (origemApp) {
            if (!anterior || Number(anterior.roteiro_id) !== Number(cliente.roteiro_id)) {
                const r=this._queryRows('SELECT COALESCE(chave,nome) AS chave FROM roteiros WHERE id=?',[cliente.roteiro_id])[0];
                if (r) this._guardarInclusao({ inclusao_id:this._newChangeId(),id_rota:cliente.idRota,
                    roteiro_chave:r.chave,incluido_em:new Date().toISOString(),baseline:false,rev:0 });
            }
            this.db.run('UPDATE clientes SET editado_em = ? WHERE id_rota = ?',
                [new Date().toISOString(), String(cliente.idRota)]);
            this.db.run('DELETE FROM cliente_excluido WHERE id_rota = ?', [String(cliente.idRota)]);
        }
        this.save();
    }

    getClientesByRoteiro(roteiroId) {
        const pontos = this._queryRows(
            "SELECT * FROM clientes WHERE roteiro_id = ? ORDER BY CAST(REPLACE(TRIM(ordem), ',', '.') AS REAL), id_rota COLLATE NOCASE",
            [roteiroId]
        );
        if (!pontos.some(p => p.pj_id)) return pontos;
        const pjs = new Map(this.listarEntidadesCadastro('pj', { incluirRetirados: true }).map(pj => [pj.id, pj]));
        return pontos.map(ponto => this._resolverPontoCadastro(ponto, pjs.get(ponto.pj_id)));
    }

    // Paradas (em qualquer roteiro) ligadas às PJs pedidas, com a última coleta
    // registrada NESTE aparelho. A última coleta compartilhada vem do GAS
    // (getUltimaColetaPontos) e é mesclada na tela do perfil.
    getParadasDasPjs(pjIds) {
        const ids = [...new Set((pjIds || []).map(id => String(id ?? '')).filter(Boolean))];
        if (!ids.length) return [];
        return this._queryRows(`
            SELECT c.id_rota, c.pj_id, c.roteiro_id, r.nome AS roteiro_nome, c.ordem, c.ativo,
                u.data AS coleta_data, u.quantidade AS coleta_quantidade, u.intercorrencia AS coleta_intercorrencia
            FROM clientes c
            LEFT JOIN roteiros r ON r.id = c.roteiro_id
            LEFT JOIN coletas u ON u.id = (SELECT id FROM coletas WHERE id_rota = c.id_rota ORDER BY data DESC, id DESC LIMIT 1)
            WHERE c.pj_id IN (${ids.map(() => '?').join(',')})
            ORDER BY c.ativo DESC, r.nome COLLATE NOCASE, CAST(REPLACE(TRIM(c.ordem), ',', '.') AS REAL), c.id_rota COLLATE NOCASE
        `, ids).map(p => ({
            id_rota: p.id_rota, pj_id: p.pj_id, roteiro_id: p.roteiro_id, roteiro: p.roteiro_nome || '',
            ordem: p.ordem, ativo: Boolean(Number(p.ativo)),
            ultimaColetaLocal: p.coleta_data ? { data: p.coleta_data, quantidade: Number(p.coleta_quantidade) || 0,
                intercorrencia: p.coleta_intercorrencia || '' } : null
        }));
    }

    getClienteByIdRota(idRota, { resolverCadastro = true } = {}) {
        const ponto = this._queryRows(
            "SELECT c.*, r.nome AS roteiro_nome FROM clientes c JOIN roteiros r ON c.roteiro_id = r.id WHERE c.id_rota = ?",
            [idRota]
        )[0];
        if (!ponto) return null;
        if (!resolverCadastro || !ponto.pj_id) return ponto;
        const pj = this._queryRows('SELECT nome, endereco, logradouro, numero, complemento, cep FROM cadastro_pj WHERE id = ?', [ponto.pj_id])[0];
        return this._resolverPontoCadastro(ponto, pj);
    }

    _resolverPontoCadastro(ponto, pj) {
        if (!pj) return ponto;
        ponto.cliente = pj.nome;
        if (!ponto.endereco_proprio) {
            ponto.logradouro = pj.logradouro || pj.endereco || '';
            ponto.numero = pj.numero || '';
            ponto.complemento = pj.complemento || '';
            ponto.cep = pj.cep || '';
        }
        return ponto;
    }

    getContatosWhatsapp(roteiroId) {
        return this.getWhatsappContactDirectory(roteiroId).flatMap(parada =>
            (parada.candidates || parada.phones).map(phone => ({
                ...phone,
                idRota: parada.idRota,
                nome: phone.nome || parada.cliente,
                telefoneExibicao: phone.exibicao,
                telefoneDigits: phone.digits,
                roteiroNome: parada.roteiroNome,
                tipoResiduo: parada.tipoResiduo
            }))
        );
    }

    getWhatsappContactDirectory(roteiroId = null) {
        const paradas = this._queryRows(`
            SELECT c.id_rota, c.pj_id, c.cliente, c.telefone1, c.telefone2,
                COALESCE(r.nome, '') AS roteiro_nome,
                COALESCE(r.tipo_residuo, '') AS tipo_residuo
            FROM clientes c
            LEFT JOIN roteiros r ON r.id = c.roteiro_id
            WHERE c.ativo = 1 AND (? IS NULL OR c.roteiro_id = ?)
            ORDER BY COALESCE(r.nome, ''),
                CAST(REPLACE(TRIM(c.ordem), ',', '.') AS REAL), c.id_rota COLLATE NOCASE
        `, [roteiroId, roteiroId]);
        const pjs = new Map();
        const vinculos = new Map();
        if (paradas.some(parada => parada.pj_id)) {
            for (const pj of this._queryRows('SELECT id, nome, telefone1, telefone2 FROM cadastro_pj WHERE ativo = 1')) {
                pjs.set(pj.id, pj);
            }
            for (const contato of this._queryRows(`
                SELECT v.pj_id, v.id AS vinculo_id, v.tipo_contato, p.id AS pf_id,
                       p.nome, p.telefone1, p.telefone2
                FROM cadastro_vinculo v
                JOIN cadastro_pf p ON p.id = v.pf_id AND p.ativo = 1
                WHERE v.ativo = 1
                ORDER BY p.nome COLLATE NOCASE, v.id
            `)) {
                if (!vinculos.has(contato.pj_id)) vinculos.set(contato.pj_id, []);
                vinculos.get(contato.pj_id).push(contato);
            }
        }
        return paradas.map(parada => {
            const pj = pjs.get(parada.pj_id);
            const contexto = {
                idRota: String(parada.id_rota),
                cliente: pj?.nome || parada.cliente,
                roteiroNome: parada.roteiro_nome,
                tipoResiduo: parada.tipo_residuo
            };
            if (!parada.pj_id) return { ...contexto, phones: this._getWhatsappPhones(parada) };
            const candidates = [];
            if (pj) {
                const add = (source, identity) => {
                    const phones = this._getWhatsappPhones(source);
                    if (identity.pfId && !phones.length) {
                        phones.push({ slot: null, exibicao: source.telefone1 || source.telefone2 || '', digits: '' });
                    }
                    for (const phone of phones) {
                        const candidateId = JSON.stringify([pj.id, identity.pfId || null, identity.vinculoId || null, phone.slot, phone.digits]);
                        candidates.push({ ...phone, ...identity, candidateId, pjId: pj.id, pjNome: pj.nome });
                    }
                };
                for (const pf of vinculos.get(pj.id) || []) {
                    add(pf, { pfId: pf.pf_id, vinculoId: pf.vinculo_id, nome: pf.nome, papel: pf.tipo_contato });
                }
                add(pj, { nome: 'Telefone da PJ' });
            }
            return { ...contexto, pjId: parada.pj_id, candidates, phones: candidates.filter(phone => phone.digits) };
        });
    }

    _getWhatsappPhones(cliente) {
        return [[1, cliente.telefone1], [2, cliente.telefone2]].reduce((phones, [slot, raw]) => {
            const digits = this._normalizeTelefoneDigits(raw);
            if (digits) phones.push({ slot, exibicao: raw, digits });
            return phones;
        }, []);
    }

    // Telefones abaixo de 8 digitos sao lixo (campo vazio, "0", etc.) e nunca
    // devem virar destinatario de disparo. Numeros com 10-11 digitos (DDD + numero)
    // nao possuem DDI e recebem o 55 (BR). Numeros com 12-13 digitos presume-se
    // que ja possuem codigo de pais (DDI).
    // Nota: A decisao e baseada em contagem de digitos, nao no prefixo, porque
    // o DDD 55 (Rio Grande do Sul) coincide com o DDI do Brasil.
    _normalizeTelefoneDigits(value) {
        const digits = String(value ?? '').replace(/\D/g, '');
        if (digits.length < 8) return '';
        if (digits.length <= 11) return '55' + digits;
        return digits;
    }

    applyRoteiroOrder(roteiroId, orderedIds) {
        const clientes = this.getClientesByRoteiro(roteiroId);
        if (!clientes.length) {
            throw new Error('O roteiro selecionado não possui pontos.');
        }

        const ids = orderedIds.map(id => String(id));
        const uniqueIds = new Set(ids);
        const currentById = new Map(clientes.map(cliente => [String(cliente.id_rota), cliente]));
        if (ids.length !== clientes.length || uniqueIds.size !== ids.length) {
            throw new Error('A lista reordenada contém pontos ausentes ou duplicados.');
        }
        if (ids.some(id => !currentById.has(id))) {
            throw new Error('A lista reordenada não corresponde ao roteiro selecionado.');
        }
        // O Access só conhece o nome original do roteiro (a chave).
        const routeResult = this.db.exec('SELECT COALESCE(chave, nome) FROM roteiros WHERE id = ?', [roteiroId]);
        if (!routeResult.length) throw new Error('Roteiro não encontrado.');
        const roteiroNome = String(routeResult[0].values[0][0]);
        const changed = ids.reduce((result, id, index) => {
            const cliente = currentById.get(id);
            const ordem = index + 1;
            if (this._normalizeOrdem(cliente.ordem) !== ordem) {
                result.push({ cliente, ordem });
            }
            return result;
        }, []);

        if (!changed.length) return { count: 0, changedIds: [] };

        let origem = localStorage.getItem('app3_device_id');
        if (!origem) {
            origem = this._newChangeId();
            localStorage.setItem('app3_device_id', origem);
        }
        const alteredAt = new Date().toISOString();
        let inTransaction = false;
        try {
            this.db.run('BEGIN TRANSACTION');
            inTransaction = true;
            changed.forEach(({ cliente, ordem }) => {
                this.db.run(
                    'UPDATE clientes SET ordem = ?, editado_em = ? WHERE id_rota = ? AND roteiro_id = ?',
                    [ordem, alteredAt, cliente.id_rota, roteiroId]
                );
                // Pontos criados no app (prefixo "APP-") não existem no Access.
                if (!/^\d+$/.test(String(cliente.id_rota))) return;
                this.db.run(`
                    INSERT INTO roteiro_change_outbox
                        (change_id, id_rota, inativo, ordem, roteiro, alterado_em, origem)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                `, [
                    this._newChangeId(),
                    String(cliente.id_rota),
                    cliente.ativo ? 0 : 1,
                    ordem,
                    roteiroNome,
                    alteredAt,
                    origem
                ]);
            });
            this.db.run('COMMIT');
            inTransaction = false;
        } catch (error) {
            if (inTransaction) {
                try { this.db.run('ROLLBACK'); } catch (_) { /* mantém o erro original */ }
            }
            throw error;
        }

        this.save();
        return {
            count: changed.length,
            changedIds: changed.map(({ cliente }) => String(cliente.id_rota))
        };
    }

    // --- Sincronização do cadastro entre dispositivos (GAS v14) ---
    getDeviceId() {
        let origem = localStorage.getItem('app3_device_id');
        if (!origem) {
            origem = this._newChangeId();
            localStorage.setItem('app3_device_id', origem);
        }
        return origem;
    }

    getCadastroRev() {
        return this.db.exec('SELECT revisao FROM cadastro_sync_cursor WHERE id = 1')[0]?.values[0][0] || 0;
    }

    aplicarLoteCadastroSincronizado({ confirmados, roteiros, result }) {
        const revisao = result.hasMore ? result.cursor : result.rev;
        if (!Number.isSafeInteger(revisao) || revisao < 0) throw new Error('Revisão de cadastro inválida.');
        return this._mutate(() => {
            this.db.run('BEGIN');
            this._marcarCadastroEnviado({ pontos: confirmados, roteiros });
            const conflitos = this._aplicarCadastroRemoto(result.conflitos, true);
            const recebidos = this._aplicarCadastroRemoto(result, false);
            if (Array.isArray(result.canonicos)) this._aplicarCadastroRemoto({ pontos: result.canonicos }, false);
            this.db.run('INSERT OR REPLACE INTO cadastro_sync_cursor (id, revisao) VALUES (1, ?)', [revisao]);
            this.db.run('COMMIT');
            return { conflitos, recebidos };
        });
    }

    _roteiroChave(roteiroId) {
        const res = this.db.exec('SELECT COALESCE(chave, nome) FROM roteiros WHERE id = ?', [roteiroId]);
        return res.length ? String(res[0].values[0][0]) : '';
    }

    _findRoteiroIdByChave(chave) {
        const lookups = [
            ['SELECT id FROM roteiros WHERE chave = ?', [chave]],
            ['SELECT id FROM roteiros WHERE nome = ?', [chave]],
            ['SELECT roteiro_id FROM roteiro_alias WHERE nome_origem = ?', [chave]]
        ];
        for (const [sql, params] of lookups) {
            const res = this.db.exec(sql, params);
            if (res.length) return Number(res[0].values[0][0]);
        }
        return null;
    }

    // Registros que mudaram neste aparelho e ainda não foram confirmados pelo GAS.
    getCadastroPendente({ maxPontos = 200, maxRoteiros = 100, somentePjsConfirmadas = false, ignorarPontos = [] } = {}) {
        const origem = this.getDeviceId();
        const idsIgnorados = JSON.stringify([...ignorarPontos]);
        const editados = this._queryRows(`
            SELECT c.id_rota, c.cliente, c.logradouro, c.numero, c.complemento, c.cep, c.telefone1,
                   c.telefone2, c.ordem, c.ativo, c.editado_em, c.pj_id, c.endereco_proprio, COALESCE(r.chave, r.nome) AS roteiro
            FROM clientes c JOIN roteiros r ON r.id = c.roteiro_id
            WHERE c.editado_em IS NOT NULL AND (c.enviado_em IS NULL OR c.enviado_em < c.editado_em)
            AND c.id_rota NOT IN (SELECT value FROM json_each(?))
            AND (? = 0 OR c.ativo = 0 OR COALESCE(c.pj_id, '') = '' OR NOT EXISTS (
                SELECT 1 FROM cadastro_outbox o WHERE o.tipo = 'pj' AND o.entidade_id = c.pj_id AND o.enviado_em IS NULL
            ))
            ORDER BY c.editado_em, c.id_rota LIMIT ?`, [idsIgnorados, Number(somentePjsConfirmadas), maxPontos]);
        const pontos = editados.map(row => ({
            id_rota: String(row.id_rota), cliente: row.cliente || '', logradouro: row.logradouro || '',
            numero: row.numero || '', complemento: row.complemento || '', cep: row.cep || '',
            telefone1: row.telefone1 || '', telefone2: row.telefone2 || '', roteiro: row.roteiro,
            ordem: this._normalizeOrdem(row.ordem), ativo: row.ativo ? 1 : 0, excluido: 0,
            editado_em: row.editado_em, origem, inclusao: this.getInclusaoAtual(row.id_rota),
            ...(row.pj_id ? { pj_id: row.pj_id, endereco_proprio: row.endereco_proprio ? 1 : 0 } : {})
        }));
        this._queryRows(`
            SELECT id_rota, excluido_em FROM cliente_excluido
            WHERE (enviado_em IS NULL OR enviado_em < excluido_em)
            AND id_rota NOT IN (SELECT value FROM json_each(?))
            ORDER BY excluido_em LIMIT ?`, [idsIgnorados, Math.max(0, maxPontos - pontos.length)]
        ).forEach(row => pontos.push({
            id_rota: String(row.id_rota), cliente: '', roteiro: '', excluido: 1,
            editado_em: row.excluido_em, origem
        }));
        const roteiros = this._queryRows(`
            SELECT id, nome, COALESCE(chave, nome) AS chave, tipo_residuo, editado_em FROM roteiros
            WHERE editado_em IS NOT NULL AND (enviado_em IS NULL OR enviado_em < editado_em)
            ORDER BY editado_em LIMIT ?`, [maxRoteiros]).map(row => ({
            chave: row.chave, nome: row.nome, tipo_residuo: row.tipo_residuo || '',
            apelidos: this._queryRows('SELECT nome_origem FROM roteiro_alias WHERE roteiro_id = ?', [row.id])
                .map(alias => alias.nome_origem).filter(nome => nome !== row.nome),
            editado_em: row.editado_em, origem
        }));
        return { pontos, roteiros };
    }

    getCadastroPendenteCount() {
        const count = sql => Number(this.db.exec(sql)[0]?.values[0][0] || 0);
        return count(`SELECT COUNT(*) FROM clientes WHERE editado_em IS NOT NULL AND (enviado_em IS NULL OR enviado_em < editado_em)`)
            + count(`SELECT COUNT(*) FROM cliente_excluido WHERE enviado_em IS NULL OR enviado_em < excluido_em`)
            + count(`SELECT COUNT(*) FROM roteiros WHERE editado_em IS NOT NULL AND (enviado_em IS NULL OR enviado_em < editado_em)`);
    }

    // Marca como enviado o horário exato que foi ao GAS: se o registro foi
    // editado de novo durante o envio, continua pendente.
    _marcarCadastroEnviado({ pontos = [], roteiros = [] }) {
        pontos.forEach(p => {
            if (p.excluido) {
                this.db.run('UPDATE cliente_excluido SET enviado_em = ? WHERE id_rota = ? AND excluido_em <= ?',
                    [p.editado_em, p.id_rota, p.editado_em]);
            } else {
                this.db.run('UPDATE clientes SET enviado_em = ? WHERE id_rota = ?', [p.editado_em, p.id_rota]);
            }
        });
        roteiros.forEach(r => {
            this.db.run('UPDATE roteiros SET enviado_em = ? WHERE COALESCE(chave, nome) = ?', [r.editado_em, r.chave]);
        });
    }

    // Aplica registros vindos do GAS. Sem `forcar`, uma edição local mais nova
    // que a remota é mantida (ela será enviada na próxima rodada); com `forcar`
    // (conflitos que o GAS decidiu a favor do servidor) a versão remota vale.
    _aplicarCadastroRemoto({ pontos = [], roteiros = [] }, forcar) {
        const resumo = { roteiros: 0, pontos: 0, excluidos: 0, ignorados: 0, avisos: [] };
        roteiros.forEach(r => this._aplicarRoteiroRemoto(r, forcar, resumo));
        pontos.forEach(p => this._aplicarPontoRemoto(p, forcar, resumo));
        return resumo;
    }

    _aplicarRoteiroRemoto(remoto, forcar, resumo) {
        let id = this._findRoteiroIdByChave(remoto.chave);
        if (id === null) {
            const mesmoNome = this.db.exec('SELECT id FROM roteiros WHERE nome = ? COLLATE NOCASE', [remoto.nome]);
            if (mesmoNome.length) id = Number(mesmoNome[0].values[0][0]);
        }
        if (id === null) {
            this.db.run('INSERT INTO roteiros (nome, tipo_residuo, chave, editado_em, enviado_em) VALUES (?, ?, ?, ?, ?)',
                [remoto.nome, remoto.tipo_residuo || '', remoto.chave, remoto.editado_em, remoto.editado_em]);
            id = Number(this.db.exec('SELECT id FROM roteiros WHERE nome = ?', [remoto.nome])[0].values[0][0]);
            (remoto.apelidos || []).filter(a => a !== remoto.nome).forEach(apelido =>
                this.db.run('INSERT OR REPLACE INTO roteiro_alias (nome_origem, roteiro_id) VALUES (?, ?)', [apelido, id]));
            if (remoto.chave !== remoto.nome) {
                this.db.run('INSERT OR REPLACE INTO roteiro_alias (nome_origem, roteiro_id) VALUES (?, ?)', [remoto.chave, id]);
            }
            resumo.roteiros++;
            return;
        }
        const atual = this._queryRows('SELECT nome, editado_em FROM roteiros WHERE id = ?', [id])[0];
        if (!forcar && atual.editado_em && atual.editado_em > remoto.editado_em) { resumo.ignorados++; return; }
        let nome = atual.nome;
        if (remoto.nome !== atual.nome) {
            const ocupado = this.db.exec('SELECT id FROM roteiros WHERE nome = ? COLLATE NOCASE AND id <> ?', [remoto.nome, id]);
            if (ocupado.length) {
                resumo.avisos.push(`Roteiro "${remoto.nome}" não pôde ser renomeado: já existe outro com esse nome.`);
            } else {
                nome = remoto.nome;
            }
        }
        this.db.run('UPDATE roteiros SET nome = ?, tipo_residuo = ?, chave = ?, editado_em = ?, enviado_em = ? WHERE id = ?',
            [nome, remoto.tipo_residuo || '', remoto.chave, remoto.editado_em, remoto.editado_em, id]);
        const antigos = new Set([...(remoto.apelidos || []), remoto.chave, atual.nome]);
        antigos.delete(nome);
        antigos.forEach(apelido =>
            this.db.run('INSERT OR REPLACE INTO roteiro_alias (nome_origem, roteiro_id) VALUES (?, ?)', [apelido, id]));
        this.db.run('DELETE FROM roteiro_alias WHERE nome_origem = ? COLLATE NOCASE', [nome]);
        resumo.roteiros++;
    }

    _aplicarPontoRemoto(remoto, forcar, resumo) {
        const idRota = String(remoto.id_rota ?? '').trim();
        if (!idRotaValido(idRota)) { resumo.ignorados++; return; }
        const local = this._queryRows('SELECT editado_em, enviado_em, roteiro_id, pj_id, endereco_proprio, logradouro, numero, complemento, cep FROM clientes WHERE id_rota = ?', [idRota])[0];
        const lapide = this._queryRows('SELECT excluido_em, enviado_em FROM cliente_excluido WHERE id_rota = ?', [idRota])[0];
        const tempoLocal = [local?.editado_em, lapide?.excluido_em].filter(Boolean).sort().pop();
        const pendente = (local?.editado_em && (!local.enviado_em || local.enviado_em < local.editado_em)) ||
            (lapide && (!lapide.enviado_em || lapide.enviado_em < lapide.excluido_em));
        if (pendente || (!forcar && tempoLocal && tempoLocal > remoto.editado_em)) { resumo.ignorados++; return; }

        if (remoto.excluido) {
            const coletas = Number(this.db.exec('SELECT COUNT(*) FROM coletas WHERE id_rota = ?', [idRota])[0].values[0][0]);
            if (local && coletas > 0) {
                // Há histórico de coleta neste aparelho: só inativa para não quebrar relatórios.
                this.db.run('UPDATE clientes SET ativo = 0, editado_em = ?, enviado_em = ? WHERE id_rota = ?',
                    [remoto.editado_em, remoto.editado_em, idRota]);
            } else {
                this.db.run('DELETE FROM clientes WHERE id_rota = ?', [idRota]);
                this.db.run('INSERT OR REPLACE INTO cliente_excluido (id_rota, excluido_em, enviado_em) VALUES (?, ?, ?)',
                    [idRota, remoto.editado_em, remoto.editado_em]);
            }
            resumo.excluidos++;
            return;
        }

        let roteiroId = this._findRoteiroIdByChave(remoto.roteiro);
        if (roteiroId === null) {
            this.db.run('INSERT INTO roteiros (nome, tipo_residuo, chave) VALUES (?, ?, ?)', [remoto.roteiro, '', remoto.roteiro]);
            roteiroId = Number(this.db.exec('SELECT id FROM roteiros WHERE nome = ?', [remoto.roteiro])[0].values[0][0]);
        }
        const endereco = remoto.endereco_proprio === undefined && local?.endereco_proprio ? local : remoto;
        this.db.run(`
            INSERT INTO clientes (id_rota, cliente, logradouro, numero, complemento, cep, telefone1, telefone2,
                                  roteiro_id, ordem, ativo, editado_em, enviado_em, pj_id, endereco_proprio)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id_rota) DO UPDATE SET
                cliente = excluded.cliente, logradouro = excluded.logradouro, numero = excluded.numero,
                complemento = excluded.complemento, cep = excluded.cep, telefone1 = excluded.telefone1,
                telefone2 = excluded.telefone2, roteiro_id = excluded.roteiro_id, ordem = excluded.ordem,
                ativo = excluded.ativo, editado_em = excluded.editado_em, enviado_em = excluded.enviado_em,
                pj_id = excluded.pj_id, endereco_proprio = excluded.endereco_proprio
        `, [idRota, remoto.cliente, endereco.logradouro || '', endereco.numero || '', endereco.complemento || '',
            endereco.cep || '', remoto.telefone1 || '', remoto.telefone2 || '', roteiroId,
            this._normalizeOrdem(remoto.ordem), remoto.ativo ? 1 : 0, remoto.editado_em, remoto.editado_em,
            remoto.pj_id ?? local?.pj_id ?? '', (remoto.endereco_proprio ?? local?.endereco_proprio) ? 1 : 0]);
        this.db.run('DELETE FROM cliente_excluido WHERE id_rota = ?', [idRota]);
        if (remoto.inclusao) this._guardarInclusao(remoto.inclusao);
        resumo.pontos++;
    }

    _upsertRoteiroImportado(nome, tipoResiduo, sobrescrever) {
        this.db.run(`
            INSERT INTO roteiros (nome, tipo_residuo) VALUES (?, ?)
            ON CONFLICT(nome) DO UPDATE SET tipo_residuo = CASE
                WHEN roteiros.editado_em IS NOT NULL AND ? = 0 THEN roteiros.tipo_residuo
                ELSE excluded.tipo_residuo END
        `, [nome, tipoResiduo, sobrescrever ? 1 : 0]);
        if (sobrescrever) this.db.run('UPDATE roteiros SET editado_em = NULL WHERE nome = ?', [nome]);
        this.save();
    }

    // --- Cadastro editado no app ---
    _requireNome(value, label) {
        const nome = String(value ?? '').trim().replace(/\s+/g, ' ');
        if (!nome) throw new Error(`Informe o ${label}.`);
        return nome;
    }

    _roteiroExiste(nome, ignorarId = null) {
        const res = this.db.exec(
            'SELECT id FROM roteiros WHERE nome = ? COLLATE NOCASE AND id IS NOT ?', [nome, ignorarId]);
        const alias = this.db.exec(
            'SELECT roteiro_id FROM roteiro_alias WHERE nome_origem = ? COLLATE NOCASE AND roteiro_id IS NOT ?',
            [nome, ignorarId]);
        return Boolean(res.length || alias.length);
    }

    criarRoteiro(nome, tipoResiduo = '') {
        const limpo = this._requireNome(nome, 'nome do roteiro');
        if (this._roteiroExiste(limpo)) throw new Error(`Já existe um roteiro chamado "${limpo}".`);
        this.db.run('INSERT INTO roteiros (nome, tipo_residuo, editado_em, chave) VALUES (?, ?, ?, ?)',
            [limpo, String(tipoResiduo || '').trim(), new Date().toISOString(), limpo]);
        this.save();
        return this.getRoteiros().find(r => r.nome === limpo);
    }

    // Renomeia e/ou muda o tipo de resíduo. O nome antigo vira alias para a
    // importação do Access continuar encontrando o roteiro, e todos os pontos
    // dele ficam protegidos contra sobrescrita.
    atualizarRoteiro(id, { nome, tipoResiduo }) {
        const atual = this.getRoteiros().find(r => r.id === Number(id));
        if (!atual) throw new Error('Roteiro não encontrado.');
        const novoNome = nome === undefined ? atual.nome : this._requireNome(nome, 'nome do roteiro');
        const novoTipo = tipoResiduo === undefined ? atual.tipo_residuo : String(tipoResiduo || '').trim();
        if (novoNome === atual.nome && novoTipo === atual.tipo_residuo) return atual;
        if (novoNome !== atual.nome && this._roteiroExiste(novoNome, atual.id)) {
            throw new Error(`Já existe um roteiro chamado "${novoNome}".`);
        }
        const agora = new Date().toISOString();
        this._mutate(() => {
            this.db.run('UPDATE roteiros SET nome = ?, tipo_residuo = ?, editado_em = ?, chave = COALESCE(chave, ?) WHERE id = ?',
                [novoNome, novoTipo, agora, atual.nome, atual.id]);
            if (novoNome !== atual.nome) {
                this.db.run('INSERT OR REPLACE INTO roteiro_alias (nome_origem, roteiro_id) VALUES (?, ?)',
                    [atual.nome, atual.id]);
                this.db.run('DELETE FROM roteiro_alias WHERE nome_origem = ? COLLATE NOCASE', [novoNome]);
                this.db.run('UPDATE clientes SET editado_em = ? WHERE roteiro_id = ?', [agora, atual.id]);
            }
        });
        return this.getRoteiros().find(r => r.id === atual.id);
    }

    proximaOrdemRoteiro(roteiroId) {
        const res = this.db.exec(
            "SELECT MAX(CAST(REPLACE(TRIM(ordem), ',', '.') AS REAL)) FROM clientes WHERE roteiro_id = ?", [roteiroId]);
        const max = res.length ? Number(res[0].values[0][0]) : 0;
        return Math.floor(Number.isFinite(max) ? max : 0) + 1;
    }

    gerarIdRotaApp() {
        return `APP-${newUuid()}`;
    }

    criarPonto({ idRota, cliente, logradouro, numero, complemento, cep, telefone1, telefone2, roteiroId, ordem, ativo = true, pj_id, endereco_proprio = false }) {
        const pj = pj_id ? this._queryRows('SELECT nome, ativo FROM cadastro_pj WHERE id = ?', [pj_id])[0] : null;
        if (pj_id && (!pj || (ativo && !pj.ativo))) throw new Error('Selecione uma PJ ativa para a parada.');
        const nome = this._requireNome(cliente || pj?.nome, 'nome do cliente');
        if (!this.getRoteiros().some(r => r.id === Number(roteiroId))) throw new Error('Selecione um roteiro.');
        const id = String(idRota || '').trim() || this.gerarIdRotaApp();
        if (this.getClienteByIdRota(id)) throw new Error(`Já existe um ponto com o ID Rota "${id}".`);
        this.upsertCliente({
            idRota: id, idCliente: '', Cliente: nome, logradouro: logradouro || '', Número: numero || '',
            Complemento: complemento || '', CEP: cep || '', Telefone1: telefone1 || '', Telefone2: telefone2 || '',
            roteiro_id: Number(roteiroId),
            Ordem: ordem === undefined || ordem === '' ? this.proximaOrdemRoteiro(roteiroId) : ordem,
            ativo, pj_id, endereco_proprio
        }, { origemApp: true });
        return id;
    }

    // Só exclui pontos sem histórico de coleta; os demais devem ser inativados
    // para não quebrar relatórios. A exclusão fica registrada para a
    // importação do Access não recriar o ponto.
    excluirPonto(idRota) {
        const id = String(idRota);
        if (!this.getClienteByIdRota(id)) throw new Error('Ponto não encontrado.');
        const coletas = this.db.exec('SELECT COUNT(*) FROM coletas WHERE id_rota = ?', [id]);
        if (coletas.length && Number(coletas[0].values[0][0]) > 0) {
            throw new Error('Este ponto já tem coletas registradas. Inative-o em vez de excluir.');
        }
        this._mutate(() => {
            this.db.run('DELETE FROM roteiro_change_outbox WHERE id_rota = ? AND sent_at IS NULL', [id]);
            this.db.run('DELETE FROM clientes WHERE id_rota = ?', [id]);
            this.db.run('INSERT OR REPLACE INTO cliente_excluido (id_rota, excluido_em) VALUES (?, ?)',
                [id, new Date().toISOString()]);
        });
    }

    // Marca pontos como editados no app (ordem, status, etc.).
    marcarPontosEditados(idRotas) {
        const agora = new Date().toISOString();
        [].concat(idRotas).forEach(id =>
            this.db.run('UPDATE clientes SET editado_em = ? WHERE id_rota = ?', [agora, String(id)]));
        this.save();
    }

    // CSV no mesmo formato do export do Access, para devolver ao legado.
    exportRoteirosCsv() {
        const header = ['Fonte', 'idRota', 'Inativo', 'Ordem', 'Roteiro', 'Cliente', 'logradouro',
            'Número', 'CEP', 'Complemento', 'Telefone1', 'Telefone2', 'TipoResiduo'];
        const res = this.db.exec(`
            SELECT c.id_rota, c.ativo, c.ordem, r.nome, c.cliente, c.logradouro, c.numero, c.cep,
                   c.complemento, c.telefone1, c.telefone2, COALESCE(r.tipo_residuo, '')
            FROM clientes c JOIN roteiros r ON r.id = c.roteiro_id
            ORDER BY r.nome COLLATE NOCASE, CAST(REPLACE(TRIM(c.ordem), ',', '.') AS REAL), c.id_rota`);
        const campo = value => {
            const text = String(value ?? '');
            return /[;"\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
        };
        const linhas = (res.length ? res[0].values : []).map(v => {
            const [idRota, ativo, ordem, roteiro, cliente, logradouro, numero, cep, complemento, t1, t2, tipo] = v;
            const ordemNum = this._normalizeOrdem(ordem);
            const fonte = `${roteiro}-${ordemNum}`;
            return [fonte, idRota, ativo ? 0 : 1, ordemNum.toFixed(2).replace('.', ','), roteiro, cliente,
                logradouro, numero, cep, complemento, t1, t2, tipo].map(campo).join(';');
        });
        return [header.join(';'), ...linhas].join('\r\n');
    }

    downloadRoteirosCsv() {
        // BOM para o Excel/Access abrirem os acentos corretamente.
        const blob = new Blob(['\uFEFF', this.exportRoteirosCsv()], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `satelite_roteiros_${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    _normalizeOrdem(value) {
        const normalized = String(value ?? '').trim().replace(',', '.');
        const order = Number(normalized);
        return Number.isFinite(order) ? order : 0;
    }

    _normalizeNumero(value) {
        // Planilhas exportam número de endereço formatado como decimal
        // (ex: "123,00"). Remove o ",00"/".00" artificial, preservando
        // valores não puramente numéricos (ex: "123A", "S/N").
        const str = String(value ?? '').trim();
        const match = str.match(/^(\d+)[.,]0+$/);
        return match ? match[1] : str;
    }

    importRoteirosCsv(csvText, options) {
        const cleanText = String(csvText || '').replace(/^\uFEFF/, '');
        const results = Papa.parse(cleanText, {
            header: true,
            skipEmptyLines: true,
            dynamicTyping: true
        });
        return this.importRoteirosRows(results.data, options);
    }

    // Importa a partir de linhas achatadas ja em objeto (mesmas colunas do CSV).
    // Usado tanto pelo import manual de CSV quanto pela sincronizacao com o
    // Sheets (action=roteiros), que entrega as linhas direto em JSON.
    //
    // O app é o dono do cadastro: pontos criados/editados aqui (editado_em) e
    // pontos excluídos aqui nunca são tocados pela importação, a menos que
    // { sobrescreverEditados: true } seja pedido explicitamente (importação
    // manual com a opção marcada). Linhas preservadas vão em `preservados`.
    importRoteirosRows(dataRows, { sobrescreverEditados = false } = {}) {
        const rows = Array.isArray(dataRows) ? dataRows : [];

        const comOrdemValida = rows.filter(row => {
            const ordem = this._getCsvVal(row, 'Ordem');
            if (ordem === null || ordem === undefined || ordem === '') return false;
            // Number() nao entende decimal com virgula (formato do export do
            // Access, ex: "0,00") e vira NaN — que passaria no !== 0 sem
            // querer. _normalizeOrdem trata a virgula antes de comparar.
            return this._normalizeOrdem(ordem) !== 0;
        });

        const porIdRota = new Map();
        const idRotasConflitantes = new Set();
        comOrdemValida.forEach(row => {
            const id = String(this._getCsvVal(row, 'idRota') || this._getCsvVal(row, 'id Rota') || '').trim();
            if (!id) return;
            const anterior = porIdRota.get(id);
            if (anterior) {
                const assinatura = value => JSON.stringify(Object.entries(value)
                    .map(([key, item]) => [key.trim().toLocaleLowerCase('pt-BR'), item])
                    .sort(([a], [b]) => a.localeCompare(b)));
                // O export do Access as vezes traz o mesmo idRota em duas linhas
                // divergindo SO no telefone (mesma ordem/roteiro/cliente/logradouro).
                // Antes isso lancava e abortava o CSV inteiro, derrubando todos os
                // pontos por causa de um telefone. Agora aplica last-wins (a
                // estrutura da rota e identica) e apenas registra o idRota para
                // revisao na origem — reportado em conflitosIdRota.
                if (assinatura(anterior) !== assinatura(row)) {
                    idRotasConflitantes.add(id);
                }
            }
            porIdRota.set(id, row);
        });
        const data = [...porIdRota.values()];

        const uniqueRoteiros = [...new Set(data.map(r => this._getCsvVal(r, 'Roteiro')).filter(Boolean))];
        const tipoResiduoPorRoteiro = {};
        data.forEach(row => {
            const nome = this._getCsvVal(row, 'Roteiro');
            if (nome && !(nome in tipoResiduoPorRoteiro)) {
                tipoResiduoPorRoteiro[nome] = this._getCsvVal(row, 'TipoResiduo') ||
                    this._getCsvVal(row, 'Tipo de Resíduo') || '';
            }
        });
        // Nomes de roteiros renomeados no app continuam apontando para o
        // roteiro renomeado, em vez de recriar o nome antigo.
        const aliasRes = this.db.exec('SELECT nome_origem, roteiro_id FROM roteiro_alias');
        const aliases = new Map(aliasRes.length ? aliasRes[0].values.map(v => [v[0], v[1]]) : []);
        uniqueRoteiros.filter(name => !aliases.has(name))
            .forEach(name => this._upsertRoteiroImportado(name, tipoResiduoPorRoteiro[name] || '', sobrescreverEditados));

        const roteiros = this.getRoteiros();
        const routeMap = {};
        roteiros.forEach(r => routeMap[r.nome] = r.id);
        aliases.forEach((id, nome) => { routeMap[nome] = id; });

        const editadosRes = this.db.exec('SELECT id_rota FROM clientes WHERE editado_em IS NOT NULL');
        const editados = new Set(editadosRes.length ? editadosRes[0].values.map(v => String(v[0])) : []);
        const excluidosRes = this.db.exec('SELECT id_rota FROM cliente_excluido');
        const excluidos = new Set(excluidosRes.length ? excluidosRes[0].values.map(v => String(v[0])) : []);

        // Preserva localmente qualquer id_rota/id_cliente com alteração ainda
        // não enviada ao Sheets (fila de push): sem isso, um import automático
        // (que roda a cada abertura do app) reverteria silenciosamente uma
        // reordenação de rota ou edição de cliente feita no app antes dela
        // ser sincronizada.
        const idRotasPendentes = this._getPendingRoteiroIdRotas();
        const idClientesPendentes = this._getPendingClienteIds();

        let clientesCount = 0;
        let pulados = 0;
        let preservados = 0;
        const idRotasInvalidos = [];
        data.forEach(row => {
            const idRota = this._getCsvVal(row, 'idRota') || this._getCsvVal(row, 'id Rota');
            const clienteNome = this._getCsvVal(row, 'Cliente');
            const roteiroName = this._getCsvVal(row, 'Roteiro');

            if (!idRota || !clienteNome) return;

            const idRotaStr = idRota.toString().trim();
            if (!idRotaValido(idRotaStr)) { idRotasInvalidos.push(idRotaStr.slice(0, 40)); return; }
            if (!sobrescreverEditados && (editados.has(idRotaStr) || excluidos.has(idRotaStr))) { preservados++; return; }
            if (idRotasPendentes.has(idRotaStr)) { pulados++; return; }

            const idClienteAtual = this._getIdClienteByIdRota(idRotaStr);
            if (idClienteAtual && idClientesPendentes.has(idClienteAtual)) { pulados++; return; }

            this.upsertCliente({
                idRota: idRotaStr,
                idCliente: this._getCsvVal(row, 'idCliente') || '',
                Cliente: clienteNome,
                logradouro: this._getCsvVal(row, 'Logradouro') || this._getCsvVal(row, 'Rua') || '',
                Número: this._getCsvVal(row, 'Número') || this._getCsvVal(row, 'Num') || this._getCsvVal(row, 'Nº') || '',
                Complemento: this._getCsvVal(row, 'Complemento') || '',
                CEP: this._getCsvVal(row, 'CEP') || '',
                Telefone1: this._getCsvVal(row, 'Telefone1') || '',
                Telefone2: this._getCsvVal(row, 'Telefone2') || '',
                roteiro_id: routeMap[roteiroName],
                Ordem: this._getCsvVal(row, 'Ordem') || 0,
                ativo: this._getCsvVal(row, 'Inativo') != 1
            });
            if (sobrescreverEditados) {
                this.db.run('UPDATE clientes SET editado_em = NULL WHERE id_rota = ?', [idRotaStr]);
                this.db.run('DELETE FROM cliente_excluido WHERE id_rota = ?', [idRotaStr]);
            }
            clientesCount++;
        });

        return {
            roteiros: uniqueRoteiros.length,
            clientes: clientesCount,
            pulados,
            preservados,
            idRotasInvalidos,
            conflitosIdRota: [...idRotasConflitantes]
        };
    }

    _getPendingRoteiroIdRotas() {
        const res = this.db.exec("SELECT DISTINCT id_rota FROM roteiro_change_outbox WHERE sent_at IS NULL");
        return res.length ? new Set(res[0].values.map(v => String(v[0]))) : new Set();
    }

    _getPendingClienteIds() {
        const res = this.db.exec("SELECT DISTINCT id_cliente FROM cliente_change_outbox WHERE sent_at IS NULL");
        return res.length ? new Set(res[0].values.map(v => String(v[0]))) : new Set();
    }

    _getIdClienteByIdRota(idRota) {
        const res = this.db.exec("SELECT id_cliente FROM clientes WHERE id_rota = ?", [idRota]);
        return res.length && res[0].values.length ? String(res[0].values[0][0] || '') : '';
    }

    _getCsvVal(row, name) {
        const key = Object.keys(row).find(k => k.toLowerCase().trim() === name.toLowerCase());
        return key ? row[key] : null;
    }

    // Backfill pontual do logradouro a partir do CSV legado do Access
    // (cstExportaCheckList.csv), casado por id_rota. Ao contrário de
    // importRoteirosRows, atualiza SOMENTE a coluna logradouro — não toca em
    // ordem/ativo/roteiro_id/complemento/telefones, que já vêm do Sheets e
    // seriam apagados/revertidos se passassem pelo import genérico.
    //
    // Toda linha também é gravada em logradouro_legado, mesmo quando o
    // cliente ainda não existe localmente (rota nova que o Sheets ainda não
    // sincronizou): upsertCliente consulta essa tabela ao criar o cliente, o
    // que evita perder o dado por causa da ordem entre este import e o
    // próximo sync de roteiros.
    importLogradourosCsv(csvText) {
        const cleanText = String(csvText || '').replace(/^﻿/, '');
        const results = Papa.parse(cleanText, { header: true, skipEmptyLines: true });
        const rows = Array.isArray(results.data) ? results.data : [];

        let updated = 0;
        let semLogradouro = 0;
        let semCorrespondencia = 0;

        rows.forEach(row => {
            const idRota = String(this._getCsvVal(row, 'idRota') || '').trim();
            const logradouro = String(this._getCsvVal(row, 'logradouro') || '').trim();
            if (!idRota) return;
            if (!logradouro) { semLogradouro++; return; }

            this.db.run(`
                INSERT INTO logradouro_legado (id_rota, logradouro) VALUES (?, ?)
                ON CONFLICT(id_rota) DO UPDATE SET logradouro = excluded.logradouro
            `, [idRota, logradouro]);

            this.db.run('UPDATE clientes SET logradouro = ? WHERE id_rota = ?', [logradouro, idRota]);
            if (this.db.getRowsModified() > 0) {
                updated++;
            } else {
                semCorrespondencia++;
            }
        });

        this.save();
        return { updated, semLogradouro, semCorrespondencia, total: rows.length };
    }

    // --- Alterações de roteiros pendentes para a planilha ---
    queueRoteiroChange(idRota) {
        const cliente = this.getClienteByIdRota(idRota);
        if (!cliente || !/^\d+$/.test(String(cliente.id_rota))) {
            return { queued: false, reason: 'not-access-record' };
        }

        let origem = localStorage.getItem('app3_device_id');
        if (!origem) {
            origem = this._newChangeId();
            localStorage.setItem('app3_device_id', origem);
        }

        const change = {
            change_id: this._newChangeId(),
            id_rota: String(cliente.id_rota),
            inativo: cliente.ativo ? 0 : 1,
            ordem: this._normalizeOrdem(cliente.ordem),
            roteiro: this._roteiroChave(cliente.roteiro_id) || cliente.roteiro_nome,
            alterado_em: new Date().toISOString(),
            origem
        };

        this.db.run(`
            INSERT INTO roteiro_change_outbox
                (change_id, id_rota, inativo, ordem, roteiro, alterado_em, origem)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `, [
            change.change_id,
            change.id_rota,
            change.inativo,
            change.ordem,
            change.roteiro,
            change.alterado_em,
            change.origem
        ]);
        this.save();
        return { queued: true, change };
    }

    getPendingRoteiroChanges(limit = 50) {
        const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 100));
        const res = this.db.exec(`
            SELECT change_id, id_rota, inativo, ordem, roteiro, alterado_em, origem
            FROM roteiro_change_outbox
            WHERE sent_at IS NULL
            ORDER BY alterado_em, change_id
            LIMIT ?
        `, [safeLimit]);
        if (!res.length) return [];
        return res[0].values.map(values => {
            const row = {};
            res[0].columns.forEach((column, index) => {
                row[column] = values[index];
            });
            return row;
        });
    }

    markRoteiroChangesSent(changeIds) {
        const sentAt = new Date().toISOString();
        changeIds.forEach(changeId => {
            this.db.run(
                "UPDATE roteiro_change_outbox SET sent_at = ? WHERE change_id = ?",
                [sentAt, changeId]
            );
        });
        this.save();
    }

    getPendingRoteiroChangesCount() {
        const res = this.db.exec(
            "SELECT COUNT(*) FROM roteiro_change_outbox WHERE sent_at IS NULL"
        );
        return res.length ? Number(res[0].values[0][0]) : 0;
    }

    // --- Alterações de cliente pendentes para a planilha (shtClientes) ---
    queueClienteChange(idCliente, campos) {
        const id = String(idCliente || '').trim();
        if (!id || !campos || !Object.keys(campos).length) {
            return { queued: false, reason: 'no-change' };
        }
        let origem = localStorage.getItem('app3_device_id');
        if (!origem) {
            origem = this._newChangeId();
            localStorage.setItem('app3_device_id', origem);
        }
        const change = {
            change_id: this._newChangeId(),
            id_cliente: id,
            campos: JSON.stringify(campos),
            alterado_em: new Date().toISOString(),
            origem
        };
        this.db.run(`
            INSERT INTO cliente_change_outbox
                (change_id, id_cliente, campos, alterado_em, origem)
            VALUES (?, ?, ?, ?, ?)
        `, [change.change_id, change.id_cliente, change.campos, change.alterado_em, change.origem]);
        this.save();
        return { queued: true, change };
    }

    // Atualiza no cache local todas as linhas do mesmo cliente (id_cliente),
    // para a edição refletir imediatamente em todos os roteiros dele.
    updateClienteLocal(idCliente, campos) {
        const colByField = {
            Cliente: 'cliente',
            'Número': 'numero',
            Complemento: 'complemento',
            CEP: 'cep',
            Telefone1: 'telefone1',
            Telefone2: 'telefone2'
        };
        const id = String(idCliente || '').trim();
        if (!id) return;
        Object.keys(campos).forEach(field => {
            const col = colByField[field];
            if (!col) return;
            let value = campos[field];
            if (col === 'numero') value = this._normalizeNumero(value);
            this.db.run(`UPDATE clientes SET ${col} = ? WHERE id_cliente = ?`, [value, id]);
        });
        this.db.run('UPDATE clientes SET editado_em = ? WHERE id_cliente = ?', [new Date().toISOString(), id]);
        this.save();
    }

    getPendingClienteChanges(limit = 50) {
        const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 100));
        const res = this.db.exec(`
            SELECT change_id, id_cliente, campos, alterado_em, origem
            FROM cliente_change_outbox
            WHERE sent_at IS NULL
            ORDER BY alterado_em, change_id
            LIMIT ?
        `, [safeLimit]);
        if (!res.length) return [];
        return res[0].values.map(values => {
            const row = {};
            res[0].columns.forEach((column, index) => { row[column] = values[index]; });
            try { row.campos = JSON.parse(row.campos); } catch (_) { row.campos = {}; }
            return row;
        });
    }

    markClienteChangesSent(changeIds) {
        const sentAt = new Date().toISOString();
        changeIds.forEach(changeId => {
            this.db.run(
                "UPDATE cliente_change_outbox SET sent_at = ? WHERE change_id = ?",
                [sentAt, changeId]
            );
        });
        this.save();
    }

    getPendingClienteChangesCount() {
        const res = this.db.exec(
            "SELECT COUNT(*) FROM cliente_change_outbox WHERE sent_at IS NULL"
        );
        return res.length ? Number(res[0].values[0][0]) : 0;
    }

    // --- Campanhas de WhatsApp ---
    _queryRows(sql, params = []) {
        const res = this.db.exec(sql, params);
        if (!res.length) return [];
        return res[0].values.map(values => Object.fromEntries(
            res[0].columns.map((column, index) => [column, values[index]])
        ));
    }

    _readWhatsappCampaignItem(row) {
        const phones = JSON.parse(row.phones_snapshot);
        const occurrenceIds = phones[0]?.occurrenceIds;
        const duplicateOf = phones[0]?.duplicateOf;
        return {
            ...(occurrenceIds ? { occurrenceIds } : {}),
            ...(duplicateOf ? { duplicateOf } : {}),
            itemId: row.item_id,
            occurrenceId: row.occurrence_id,
            idRota: row.id_rota,
            cliente: row.cliente_snapshot,
            roteiro: row.roteiro_snapshot,
            coletaData: row.coleta_data,
            intercorrencia: row.intercorrencia_snapshot,
            message: row.message_snapshot,
            phones,
            status: row.status,
            phoneSlot: row.phone_slot,
            phone: row.phone_snapshot,
            openedAt: row.opened_at,
            confirmedAt: row.confirmed_at
        };
    }

    _readWhatsappCampaign(row) {
        const campaign = {
            campaignId: row.campaign_id,
            messageTemplate: row.message_template,
            status: row.status,
            createdAt: row.created_at,
            items: this._queryRows(`
                SELECT * FROM whatsapp_campaign_items
                WHERE campaign_id = ? ORDER BY rowid
            `, [row.campaign_id]).map(item => this._readWhatsappCampaignItem(item))
        };
        if (row.completed_at) campaign.completedAt = row.completed_at;
        return campaign;
    }

    _requireWhatsappId(value, label) {
        const normalized = String(value ?? '').trim();
        if (!normalized) throw new Error(`${label} obrigatório`);
        return normalized;
    }

    _requireWhatsappTimestamp(value, label) {
        const normalized = typeof value === 'string' ? value.trim() : '';
        if (!normalized || !Number.isFinite(Date.parse(normalized))) {
            throw new Error(`${label} inválido`);
        }
        return new Date(normalized).toISOString();
    }

    _requireCivilDate(value) {
        const day = typeof value === 'string' ? value : '';
        const date = new Date(`${day}T12:00:00Z`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(date.getTime()) ||
            date.toISOString().slice(0, 10) !== day) {
            throw new Error('Data de coleta inválida');
        }
        return day;
    }

    _normalizeWhatsappCampaignInput(input) {
        if (!input || typeof input !== 'object') throw new Error('Campanha inválida');
        const campaignId = this._requireWhatsappId(input.campaignId, 'ID da campanha');
        const messageTemplate = String(input.messageTemplate ?? '').trim();
        if (!messageTemplate) throw new Error('Modelo de mensagem obrigatório');
        const createdAt = this._requireWhatsappTimestamp(input.createdAt, 'Data de criação');
        if (!Array.isArray(input.items) || !input.items.length) {
            throw new Error('Campanha deve conter itens');
        }
        const items = input.items.map(source => {
            if (!source || typeof source !== 'object') throw new Error('Item de campanha inválido');
            if (!Array.isArray(source.phones)) throw new Error('Telefones do item devem ser um array');
            const phones = source.phones.map(phone => {
                if (!phone || !Number.isInteger(phone.slot) || phone.slot < 1 ||
                    !String(phone.digits ?? '').trim()) {
                    throw new Error('Telefone de campanha inválido');
                }
                return {
                    slot: phone.slot,
                    exibicao: String(phone.exibicao ?? ''),
                    digits: String(phone.digits).trim(),
                    ...(Array.isArray(phone.recipients) && phone.recipients.length ? {
                        recipients: phone.recipients.map(recipient => ({
                            pjId: String(recipient.pjId ?? ''),
                            pjNome: String(recipient.pjNome ?? ''),
                            vinculoId: String(recipient.vinculoId ?? ''),
                            pfId: String(recipient.pfId ?? ''),
                            nome: String(recipient.nome ?? ''),
                            papel: String(recipient.papel ?? ''),
                            slot: recipient.slot,
                            exibicao: String(recipient.exibicao ?? '')
                        }))
                    } : {})
                };
            });
            return {
                itemId: this._requireWhatsappId(source.itemId, 'ID do item'),
                occurrenceId: this._requireWhatsappId(source.occurrenceId, 'ID da ocorrência'),
                occurrenceIds: Array.isArray(source.occurrenceIds) ? source.occurrenceIds.map(id =>
                    this._requireWhatsappId(id, 'ID da ocorrência')) : [],
                idRota: this._requireWhatsappId(source.idRota, 'ID da rota'),
                cliente: String(source.cliente ?? ''),
                roteiro: String(source.roteiro ?? ''),
                coletaData: this._requireCivilDate(source.coletaData),
                intercorrencia: String(source.intercorrencia ?? ''),
                message: String(source.message ?? ''),
                phones
            };
        });
        if (new Set(items.map(item => item.itemId)).size !== items.length) {
            throw new Error('ID de item duplicado na campanha');
        }
        return { campaignId, messageTemplate, createdAt, items };
    }

    _whatsappDestinationKey(item, digits) {
        return JSON.stringify([item.idRota, item.message, digits]);
    }

    _groupWhatsappDestinations(items) {
        const grouped = new Map();
        const result = [];
        for (const item of items) {
            const phone = item.phones[0];
            if (!phone?.recipients) {
                result.push(item);
                continue;
            }
            const key = this._whatsappDestinationKey(item, phone.digits);
            const occurrenceIds = new Set([item.occurrenceId, ...item.occurrenceIds]);
            const existing = grouped.get(key);
            if (!existing) {
                phone.occurrenceIds = [...occurrenceIds];
                grouped.set(key, phone);
                result.push(item);
                continue;
            }
            existing.occurrenceIds = [...new Set([...existing.occurrenceIds, ...occurrenceIds])];
            for (const recipient of phone.recipients) {
                if (!existing.recipients.some(current => current.pjId === recipient.pjId &&
                    current.vinculoId === recipient.vinculoId && current.pfId === recipient.pfId &&
                    current.slot === recipient.slot && current.nome === recipient.nome)) {
                    existing.recipients.push(recipient);
                }
            }
        }
        return result;
    }

    createWhatsappCampaign(input) {
        const campaign = this._normalizeWhatsappCampaignInput(input);
        return this._persistAtomic(() => {
            if (this._queryRows("SELECT campaign_id FROM whatsapp_campaigns WHERE status = 'active'").length) {
                throw new Error('Já existe uma campanha ativa');
            }
            if (this._queryRows('SELECT campaign_id FROM whatsapp_campaigns WHERE campaign_id = ?', [campaign.campaignId]).length) {
                throw new Error('ID de campanha já utilizado');
            }
            const confirmed = new Map();
            for (const row of this._queryRows("SELECT * FROM whatsapp_campaign_items WHERE status = 'confirmed'")) {
                const sent = this._readWhatsappCampaignItem(row);
                const key = this._whatsappDestinationKey(sent, sent.phone);
                const list = confirmed.get(key) || [];
                list.push(sent);
                confirmed.set(key, list);
            }
            const items = this._groupWhatsappDestinations(campaign.items).filter(item => {
                const phone = item.phones[0];
                if (!phone?.recipients) return true;
                const sent = confirmed.get(this._whatsappDestinationKey(item, phone.digits)) || [];
                const earlier = new Set(sent.flatMap(entry => entry.occurrenceIds || [entry.occurrenceId]));
                const newOccurrences = phone.occurrenceIds.filter(id => !earlier.has(id));
                if (!newOccurrences.length) return false;
                if (sent.length) phone.duplicateOf = sent[0].duplicateOf || sent[0].itemId;
                return true;
            });
            if (!items.length) throw new Error('Os números selecionados já têm confirmação para esta mensagem.');
            this.db.run(`
                INSERT INTO whatsapp_campaigns
                    (campaign_id, message_template, status, created_at)
                VALUES (?, ?, 'active', ?)
            `, [campaign.campaignId, campaign.messageTemplate, campaign.createdAt]);
            items.forEach(item => {
                this.db.run(`
                    INSERT INTO whatsapp_campaign_items
                        (item_id, campaign_id, occurrence_id, id_rota, cliente_snapshot,
                         roteiro_snapshot, coleta_data, intercorrencia_snapshot,
                         message_snapshot, phones_snapshot, status, phone_slot, phone_snapshot)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `, [
                    item.itemId, campaign.campaignId, item.occurrenceId, item.idRota,
                    item.cliente, item.roteiro, item.coletaData, item.intercorrencia,
                    item.message, JSON.stringify(item.phones),
                    item.phones[0]?.duplicateOf ? 'confirmed' : 'pending',
                    item.phones[0]?.duplicateOf ? item.phones[0].slot : null,
                    item.phones[0]?.duplicateOf ? item.phones[0].digits : null
                ]);
            });
            return this._readWhatsappCampaign(this._queryRows(
                'SELECT * FROM whatsapp_campaigns WHERE campaign_id = ?', [campaign.campaignId]
            )[0]);
        });
    }

    getActiveWhatsappCampaign() {
        const rows = this._queryRows(
            "SELECT * FROM whatsapp_campaigns WHERE status = 'active' LIMIT 1"
        );
        return rows.length ? this._readWhatsappCampaign(rows[0]) : null;
    }

    transitionWhatsappCampaignItem(itemId, status, details = {}) {
        const normalizedId = this._requireWhatsappId(itemId, 'ID do item');
        const allowed = {
            pending: new Set(['opened', 'deferred']),
            deferred: new Set(['opened']),
            opened: new Set(['confirmed', 'deferred']),
            confirmed: new Set(['confirmed'])
        };
        if (!['opened', 'deferred', 'confirmed'].includes(status)) {
            throw new Error('Status de campanha inválido');
        }
        return this._persistAtomic(() => {
            const rows = this._queryRows(`
                SELECT i.* FROM whatsapp_campaign_items i
                JOIN whatsapp_campaigns c ON c.campaign_id = i.campaign_id
                WHERE i.item_id = ? AND c.status = 'active'
            `, [normalizedId]);
            if (!rows.length) throw new Error('Item de campanha ativa não encontrado');
            const current = rows[0];
            if (!allowed[current.status] || !allowed[current.status].has(status)) {
                throw new Error(`Transição de status inválida: ${current.status} -> ${status}`);
            }
            if (current.status === 'confirmed' && status === 'confirmed') {
                return this._readWhatsappCampaignItem(current);
            }
            if (status === 'opened') {
                const selectedPhone = JSON.parse(current.phones_snapshot).find(phone =>
                    phone.slot === details.phoneSlot && phone.digits === details.phone
                );
                if (!selectedPhone) throw new Error('Telefone de abertura não pertence ao item');
                const openedAt = this._requireWhatsappTimestamp(details.at, 'Data de abertura');
                this.db.run(`
                    UPDATE whatsapp_campaign_items
                    SET status = 'opened', phone_slot = ?, phone_snapshot = ?, opened_at = ?
                    WHERE item_id = ?
                `, [selectedPhone.slot, selectedPhone.digits, openedAt, normalizedId]);
            } else if (status === 'confirmed') {
                const confirmedAt = this._requireWhatsappTimestamp(details.at, 'Data de confirmação');
                this.db.run(`
                    UPDATE whatsapp_campaign_items
                    SET status = 'confirmed', confirmed_at = COALESCE(confirmed_at, ?)
                    WHERE item_id = ?
                `, [confirmedAt, normalizedId]);
            } else {
                this.db.run(
                    "UPDATE whatsapp_campaign_items SET status = 'deferred' WHERE item_id = ?",
                    [normalizedId]
                );
            }
            return this._readWhatsappCampaignItem(this._queryRows(
                'SELECT * FROM whatsapp_campaign_items WHERE item_id = ?', [normalizedId]
            )[0]);
        });
    }

    async completeWhatsappCampaign(campaignId, completedAt) {
        const normalizedId = this._requireWhatsappId(campaignId, 'ID da campanha');
        const normalizedCompletedAt = this._requireWhatsappTimestamp(completedAt, 'Data de conclusão');
        await this._persistAtomic(() => {
            const campaigns = this._queryRows(
                "SELECT campaign_id FROM whatsapp_campaigns WHERE campaign_id = ? AND status = 'active'",
                [normalizedId]
            );
            if (!campaigns.length) throw new Error('Campanha ativa não encontrada');
            const pending = this._queryRows(`
                SELECT item_id FROM whatsapp_campaign_items
                WHERE campaign_id = ? AND status IN ('pending', 'opened') LIMIT 1
            `, [normalizedId]);
            if (pending.length) throw new Error('Itens pending impedem concluir a campanha');
            this.db.run(`
                UPDATE whatsapp_campaigns
                SET status = 'completed', completed_at = ?
                WHERE campaign_id = ?
            `, [normalizedCompletedAt, normalizedId]);
        });
    }

    getConfirmedWhatsappOccurrenceIds() {
        const confirmedLegacy = new Set();
        const confirmedDestinations = new Set();
        const selectedDestinations = new Map();
        for (const row of this._queryRows('SELECT * FROM whatsapp_campaign_items')) {
            const item = this._readWhatsappCampaignItem(row);
            const phone = item.phones[0];
            if (item.status === 'confirmed') {
                confirmedDestinations.add(this._whatsappDestinationKey(item, item.phone));
                if (!phone?.recipients) confirmedLegacy.add(item.occurrenceId);
            }
            if (!phone?.recipients) continue;
            const key = this._whatsappDestinationKey(item, phone.digits);
            for (const occurrenceId of item.occurrenceIds || [item.occurrenceId]) {
                if (!selectedDestinations.has(occurrenceId)) selectedDestinations.set(occurrenceId, new Set());
                selectedDestinations.get(occurrenceId).add(key);
            }
        }
        for (const [occurrenceId, destinations] of selectedDestinations) {
            if ([...destinations].every(key => confirmedDestinations.has(key))) confirmedLegacy.add(occurrenceId);
            else confirmedLegacy.delete(occurrenceId);
        }
        return [...confirmedLegacy].sort();
    }

    getDeferredWhatsappItems() {
        const rows = this._queryRows(`
            SELECT i.* FROM whatsapp_campaign_items i
            JOIN whatsapp_campaigns c ON c.campaign_id = i.campaign_id
            WHERE i.status = 'confirmed' OR (i.status = 'deferred' AND c.status = 'completed')
            ORDER BY i.rowid DESC
        `).map(row => this._readWhatsappCampaignItem(row));
        const confirmed = new Set(rows.filter(item => item.status === 'confirmed')
            .map(item => this._whatsappDestinationKey(item, item.phone)));
        const dismissed = new Set(this.getDismissedWhatsappOccurrenceIds());
        const deferred = new Map();
        for (const item of rows) {
            const phone = item.phones[0];
            if (item.status !== 'deferred' || !phone?.recipients) continue;
            const key = this._whatsappDestinationKey(item, phone.digits);
            const occurrenceIds = (item.occurrenceIds || [item.occurrenceId]).filter(id => !dismissed.has(id));
            if (!confirmed.has(key) && !deferred.has(key) && occurrenceIds.length) {
                const occurrenceId = occurrenceIds.includes(item.occurrenceId) ? item.occurrenceId : occurrenceIds[0];
                deferred.set(key, { ...item, occurrenceId, occurrenceIds });
            }
        }
        return [...deferred.values()];
    }

    dismissWhatsappOccurrence(occurrenceId, at) {
        const id = this._requireWhatsappId(occurrenceId, 'ID da ocorrência');
        const dismissedAt = this._requireWhatsappTimestamp(at, 'Data de resolução');
        return this._persistAtomic(() => {
            this.db.run(`
                INSERT OR IGNORE INTO whatsapp_dismissed_occurrences (occurrence_id, dismissed_at)
                VALUES (?, ?)
            `, [id, dismissedAt]);
            return id;
        });
    }

    restoreWhatsappOccurrence(occurrenceId) {
        const id = this._requireWhatsappId(occurrenceId, 'ID da ocorrência');
        return this._persistAtomic(() => {
            this.db.run('DELETE FROM whatsapp_dismissed_occurrences WHERE occurrence_id = ?', [id]);
            return id;
        });
    }

    getDismissedWhatsappOccurrenceIds() {
        return this._queryRows(`
            SELECT occurrence_id FROM whatsapp_dismissed_occurrences ORDER BY occurrence_id
        `).map(row => row.occurrence_id);
    }

    getWhatsappCampaignHistory() {
        return this._queryRows(`
            SELECT * FROM whatsapp_campaigns
            WHERE status = 'completed' ORDER BY created_at DESC, campaign_id
        `).map(campaign => this._readWhatsappCampaign(campaign));
    }

    _newChangeId() {
        if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
            return globalThis.crypto.randomUUID();
        }
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, char => {
            const random = Math.floor(Math.random() * 16);
            const value = char === 'x' ? random : (random & 0x3) | 0x8;
            return value.toString(16);
        });
    }

    // --- Coletas ---
    addColeta(coleta) {
        return this._mutate(() => this._insertColeta(coleta));
    }

    _validateColeta(coleta) {
        if (!String(coleta.id_rota ?? '').trim()) throw new Error('ID do ponto obrigatório');
        if (!Number.isSafeInteger(coleta.quantidade) || coleta.quantidade < 0) {
            throw new Error('Quantidade deve ser um inteiro não negativo');
        }
        const day = typeof coleta.data === 'string' ? coleta.data : '';
        const date = new Date(`${day}T12:00:00Z`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(date.getTime()) ||
            date.toISOString().slice(0, 10) !== day) {
            throw new Error('Data de coleta inválida');
        }
        const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit'
        }).formatToParts(new Date()).map(part => [part.type, part.value]));
        if (day > `${parts.year}-${parts.month}-${parts.day}`) {
            throw new Error('Data de coleta futura não permitida');
        }
    }

    _insertColeta(coleta) {
        this._validateColeta(coleta);
        const syncId = coleta.sync_id || this._newChangeId();
        const context = this.getClienteByIdRota(String(coleta.id_rota));
        const inclusao = this.getInclusaoAtual(coleta.id_rota);
        this.db.run(`
            INSERT INTO coletas
                (id_rota, data, quantidade, intercorrencia, sync_id, operation_id,
                 cliente_snapshot, roteiro_snapshot, context_source, inclusao_id, roteiro_chave)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'event', ?, ?)
        `, [
            String(coleta.id_rota), coleta.data, coleta.quantidade,
            coleta.intercorrencia || '', syncId, coleta.operation_id || null,
            coleta.cliente ?? context?.cliente ?? '',
            coleta.roteiro ?? context?.roteiro_nome ?? '',
            coleta.inclusao_id ?? inclusao?.inclusao_id ?? null,
            coleta.roteiro_chave ?? inclusao?.roteiro_chave ?? null
        ]);
        return this.db.exec('SELECT last_insert_rowid()')[0].values[0][0];
    }

    saveColetaOperation({ operationId, data, roteiro, entries }) {
        if (!String(operationId || '').trim() || !Array.isArray(entries) || !entries.length) {
            throw new Error('Operação sem identidade ou registros');
        }
        const normalized = entries.map(entry => ({
            id_rota: String(entry.id_rota ?? '').trim(), data,
            quantidade: entry.quantidade, intercorrencia: entry.intercorrencia || '',
            cliente: entry.cliente ?? '', roteiro: roteiro || '',
            sync_id: entry.sync_id || `${operationId}:${entry.id_rota}`,
            operation_id: operationId
        })).sort((a, b) => a.id_rota.localeCompare(b.id_rota, 'pt-BR', { numeric: true }));
        normalized.forEach(entry => this._validateColeta(entry));
        if (new Set(normalized.map(entry => entry.id_rota)).size !== normalized.length ||
            new Set(normalized.map(entry => entry.sync_id)).size !== normalized.length) {
            throw new Error('Ponto ou identificador duplicado na operação');
        }
        const payload = JSON.stringify(normalized);
        const previous = this.db.exec(
            'SELECT payload FROM coleta_operations WHERE operation_id = ?', [operationId]
        );
        if (previous.length) {
            if (previous[0].values[0][0] !== payload) {
                throw new Error('Operação já salva com conteúdo diferente');
            }
        } else {
            this._mutate(() => {
                normalized.forEach(entry => {
                    if (this.db.exec('SELECT id FROM coletas WHERE sync_id = ?', [entry.sync_id]).length) {
                        throw new Error('Conflito de identificador de coleta');
                    }
                    this._insertColeta(entry);
                });
                this.db.run(
                    'INSERT INTO coleta_operations (operation_id, payload) VALUES (?, ?)',
                    [operationId, payload]
                );
            });
        }
        const result = this.db.exec(
            'SELECT id, sync_id, id_rota FROM coletas WHERE operation_id = ? ORDER BY id',
            [operationId]
        );
        return result.length ? result[0].values.map(([id, sync_id, id_rota]) => ({ id, sync_id, id_rota })) : [];
    }

    getUltimaQuantidade(idRota) {
        const res = this.db.exec(
            "SELECT quantidade FROM coletas WHERE id_rota = ? ORDER BY data DESC, id DESC LIMIT 1",
            [String(idRota)]
        );
        if (!res.length || !res[0].values.length) return null;
        return res[0].values[0][0];
    }

    getColetasByDate(data) {
        const res = this.db.exec(`
            SELECT c.*, COALESCE(c.cliente_snapshot, cl.cliente, '') AS cliente
            FROM coletas c
            LEFT JOIN clientes cl ON c.id_rota = cl.id_rota
            WHERE c.data = ?
        `, [data]);
        if (!res.length) return [];
        const cols = res[0].columns;
        return res[0].values.map(v => {
            const obj = {};
            cols.forEach((c, i) => obj[c] = v[i]);
            return obj;
        });
    }

    markColetaSynced(id, syncId) {
        this.markColetasSynced([{ id, sync_id: syncId }]);
    }

    markColetasSynced(coletas) {
        this._mutate(() => {
            const syncedAt = new Date().toISOString();
            coletas.forEach(coleta => {
                const current = this.db.exec('SELECT sync_id FROM coletas WHERE id = ?', [coleta.id]);
                if (!current.length || current[0].values[0][0] !== coleta.sync_id) {
                    throw new Error('Identidade da coleta mudou durante o envio');
                }
                this.db.run('UPDATE coletas SET last_sync = ? WHERE id = ?', [syncedAt, coleta.id]);
            });
        });
    }

    ensureColetaSyncId(id) {
        const row = this.db.exec('SELECT sync_id FROM coletas WHERE id = ?', [id]);
        if (!row.length) throw new Error('Coleta não encontrada');
        const existing = row[0].values[0][0];
        if (existing) return existing;
        const syncId = this._newChangeId();
        this._mutate(() => {
            this.db.run('UPDATE coletas SET sync_id = ? WHERE id = ?', [syncId, id]);
        });
        return syncId;
    }

    getUnsyncedColetas() {
        const res = this.db.exec(`
            SELECT c.id, c.id_rota, c.data, c.quantidade, c.intercorrencia,
                COALESCE(c.cliente_snapshot, cl.cliente, '') AS cliente,
                COALESCE(c.roteiro_snapshot, r.nome, '') AS roteiro, c.sync_id, c.inclusao_id, c.roteiro_chave
            FROM coletas c
            LEFT JOIN clientes cl ON c.id_rota = cl.id_rota
            LEFT JOIN roteiros r ON cl.roteiro_id = r.id
            WHERE c.last_sync IS NULL
            ORDER BY c.data DESC
        `);
        if (!res.length) return [];
        const cols = res[0].columns;
        return res[0].values.map(v => {
            const obj = {};
            cols.forEach((c, i) => obj[c] = v[i]);
            return obj;
        });
    }

    // --- Export/Backup ---
    downloadDatabase() {
        const data = this.db.export();
        const blob = new Blob([data], { type: 'application/x-sqlite3' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `satelite_v3_backup_${new Date().toISOString().slice(0,10)}.db`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }
}

// O export do Access (cstExportaCheckList.csv) sai em UTF-16LE com BOM;
// detecta pelo BOM em vez de assumir UTF-8, para não corromper acentos.
// Usado pelo upload manual do CSV no Admin.
export function decodeLegacyCsvBytes(buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) {
        return new TextDecoder('utf-16le').decode(buffer);
    }
    if (bytes[0] === 0xFE && bytes[1] === 0xFF) {
        return new TextDecoder('utf-16be').decode(buffer);
    }
    return new TextDecoder('utf-8').decode(buffer);
}

// UUID v4 com fallback para origens inseguras (http://IP-da-LAN): o
// crypto.randomUUID só existe em contexto seguro (HTTPS/localhost); sem o
// fallback, telas inteiras quebram com TypeError ao servir o app por IP.
export function newUuid() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, char => {
        const random = Math.floor(Math.random() * 16);
        const value = char === 'x' ? random : (random & 0x3) | 0x8;
        return value.toString(16);
    });
}

const db = new AppDatabase();
export default db;
