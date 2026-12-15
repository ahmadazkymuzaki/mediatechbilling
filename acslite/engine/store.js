/**
 * Penyimpanan mesin ACS: perangkat, parameter, antrean tugas, kredensial Connection Request.
 * Isi tugas dan kredensial dienkripsi (AES-256-GCM); kunci di ENGINE_KEY atau berkas engine.key.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { SENSITIVE } = require('./model');

const SCOPES = ['device', 'model', 'vendor', 'default'];
const FINAL = ['completed', 'failed', 'timeout', 'cancelled'];
const MAX_ATTEMPTS = 3;
const norm = v => String(v == null ? '' : v).trim().toLowerCase();

function loadKey(dir) {
    if (process.env.ENGINE_KEY) return crypto.createHash('sha256').update(process.env.ENGINE_KEY).digest();
    const file = path.join(dir, 'engine.key');
    try { fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
}

function open(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const key = loadKey(dir);
    const db = new DatabaseSync(path.join(dir, 'engine.db'));
    db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS devices (sn TEXT PRIMARY KEY, manufacturer TEXT, oui TEXT, product_class TEXT, software TEXT, hardware TEXT,
            ip TEXT, root TEXT, cr_url TEXT, first_seen TEXT, last_inform TEXT, discovered_at INTEGER, refreshed_at INTEGER, last_boot TEXT);
        CREATE TABLE IF NOT EXISTS params (sn TEXT NOT NULL, name TEXT NOT NULL, value TEXT, type TEXT, PRIMARY KEY (sn, name)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, sn TEXT NOT NULL, name TEXT NOT NULL, payload TEXT NOT NULL,
            status TEXT NOT NULL, internal INTEGER NOT NULL DEFAULT 0, waiting TEXT, attempts INTEGER NOT NULL DEFAULT 0,
            fault_code TEXT, fault_text TEXT, result TEXT, idempotency_key TEXT UNIQUE, created_at INTEGER NOT NULL, sent_at INTEGER, finished_at INTEGER);
        CREATE INDEX IF NOT EXISTS idx_tasks_sn ON tasks(sn, status, id);
        CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, finished_at);
        CREATE TABLE IF NOT EXISTS cr_creds (scope TEXT NOT NULL, key TEXT NOT NULL, username TEXT NOT NULL, secret TEXT NOT NULL, updated_at TEXT, PRIMARY KEY (scope, key));
    `);
    const cache = new Map();
    const q = sql => cache.get(sql) || cache.set(sql, db.prepare(sql)).get(sql);
    const row = (sql, ...p) => { const r = q(sql).get(...p); return r ? { ...r } : null; };
    const rows = (sql, ...p) => q(sql).all(...p).map(r => ({ ...r }));
    const run = (sql, ...p) => q(sql).run(...p);
    const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

    const seal = text => {
        const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
        const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
        return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
    };
    const unseal = box => {
        const b = Buffer.from(box, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
        d.setAuthTag(b.subarray(12, 28));
        return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    };
    // setelah tugas selesai, nilai rahasia dibuang dari isinya
    const scrub = payload => JSON.parse(JSON.stringify(payload), (k, v) => k !== 'parameters' && k && SENSITIVE.test(k) && typeof v !== 'object' ? '***' : v);

    const device = sn => row('SELECT * FROM devices WHERE sn = ?', sn);
    function paramsOf(sn) {
        const out = {};
        for (const r of q('SELECT name, value FROM params WHERE sn = ?').all(sn)) out[r.name] = r.value;
        return out;
    }
    const typeOf = (sn, name) => (row('SELECT type FROM params WHERE sn = ? AND name = ?', sn, name) || {}).type || null;
    const hasParam = (sn, name) => !!row('SELECT 1 AS x FROM params WHERE sn = ? AND name = ?', sn, name);

    /** Simpan parameter. prefixes: subtree yang dibaca utuh, isinya lama dibuang dulu. */
    function saveParams(sn, list, prefixes = []) {
        tx(() => {
            for (const p of prefixes) run('DELETE FROM params WHERE sn = ? AND name >= ? AND name < ?', sn, p, p + '￿');
            for (const p of list) {
                if (p.name.length > 256) continue;
                run('INSERT INTO params (sn, name, value, type) VALUES (?,?,?,?) ON CONFLICT(sn, name) DO UPDATE SET value = excluded.value, type = excluded.type',
                    sn, p.name, SENSITIVE.test(p.name) ? '' : String(p.value).slice(0, 4096), p.type || 'xsd:string');
            }
        });
    }

    const publicTask = t => t && ({
        id: t.id, sn: t.sn, name: t.name, status: t.status, attempts: t.attempts, internal: !!t.internal,
        fault_code: t.fault_code || null, fault_text: t.fault_text || null, result: t.result ? JSON.parse(t.result) : null,
        payload: scrub(JSON.parse(unseal(t.payload))),
        created_at: new Date(t.created_at).toISOString(), sent_at: t.sent_at ? new Date(t.sent_at).toISOString() : null, finished_at: t.finished_at ? new Date(t.finished_at).toISOString() : null
    });

    function addTask(sn, name, payload, { internal = false, idempotencyKey = null } = {}) {
        if (idempotencyKey) {
            const old = row('SELECT * FROM tasks WHERE idempotency_key = ?', idempotencyKey);
            if (old) return { ...publicTask(old), duplicate: true };
        }
        const body = JSON.stringify(payload || {});
        if (body.length > 64 * 1024) throw new Error('Isi tugas terlalu besar.');
        const r = run('INSERT INTO tasks (sn, name, payload, status, internal, idempotency_key, created_at) VALUES (?,?,?,?,?,?,?)', sn, name, seal(body), 'queued', internal ? 1 : 0, idempotencyKey, Date.now());
        return publicTask(row('SELECT * FROM tasks WHERE id = ?', r.lastInsertRowid));
    }

    // tugas pengguna didahulukan dari discovery internal
    function takeTask(sn) {
        const t = row("SELECT * FROM tasks WHERE sn = ? AND status = 'queued' ORDER BY internal, id LIMIT 1", sn);
        if (!t) return null;
        run("UPDATE tasks SET status = 'executing', sent_at = ?, attempts = attempts + 1 WHERE id = ?", Date.now(), t.id);
        return { id: t.id, sn: t.sn, name: t.name, internal: !!t.internal, payload: JSON.parse(unseal(t.payload)) };
    }

    function finish(id, status, { code = null, text = null, result = null } = {}) {
        const t = row('SELECT * FROM tasks WHERE id = ?', id);
        if (!t || FINAL.includes(t.status)) return;
        run('UPDATE tasks SET status = ?, waiting = NULL, fault_code = ?, fault_text = ?, result = ?, payload = ?, finished_at = ? WHERE id = ?',
            status, code, text, result === null ? null : JSON.stringify(result), seal(JSON.stringify(scrub(JSON.parse(unseal(t.payload))))), Date.now(), id);
    }
    const waitFor = (id, what) => run('UPDATE tasks SET waiting = ? WHERE id = ?', what, id);

    // sesi putus sebelum ada jawaban: ulangi, atau menyerah setelah beberapa kali
    function release(t) {
        if (t.attempts >= MAX_ATTEMPTS || ['Reboot', 'FactoryReset', 'AddObject', 'Download'].includes(t.name)) return finish(t.id, 'timeout', { text: 'Perangkat tidak menjawab.' });
        run("UPDATE tasks SET status = 'queued' WHERE id = ?", t.id);
    }
    const releaseDevice = sn => rows("SELECT * FROM tasks WHERE sn = ? AND status = 'executing' AND waiting IS NULL", sn).forEach(release);
    const waitingTask = (sn, what) => rows("SELECT * FROM tasks WHERE sn = ? AND status = 'executing' AND waiting = ?", sn, what);

    const rebootTasks = sn => rows("SELECT id FROM tasks WHERE sn = ? AND name = 'Reboot' AND status = 'executing'", sn);

    function sweep(now = Date.now()) {
        for (const t of rows("SELECT * FROM tasks WHERE status = 'executing' AND waiting IS NULL AND sent_at < ?", now - 5 * 60000)) release(t);
        for (const t of rows("SELECT id FROM tasks WHERE status = 'executing' AND waiting IS NOT NULL AND sent_at < ?", now - 60 * 60000)) finish(t.id, 'timeout', { text: 'Konfirmasi dari perangkat tidak datang.' });
        for (const t of rows("SELECT id FROM tasks WHERE status = 'queued' AND created_at < ?", now - 24 * 3600000)) finish(t.id, 'timeout', { text: 'Perangkat tidak terhubung dalam 24 jam.' });
        run("DELETE FROM tasks WHERE finished_at < ?", now - 30 * 86400000);
    }

    function setCred(scope, k, username, password) {
        if (!SCOPES.includes(scope)) throw new Error('Cakupan tidak dikenal.');
        const id = scope === 'default' ? '' : norm(k);
        if (scope !== 'default' && !id) throw new Error('Isi serial, model, atau vendor.');
        if (!username || String(username).length > 128 || !password || String(password).length > 256) throw new Error('Username dan password wajib diisi.');
        run('INSERT OR REPLACE INTO cr_creds (scope, key, username, secret, updated_at) VALUES (?,?,?,?,?)', scope, id, String(username), seal(String(password)), new Date().toISOString());
    }
    function credFor(d) {
        for (const [scope, k] of [['device', norm(d.sn)], ['model', norm(d.product_class)], ['vendor', norm(d.manufacturer)], ['default', '']]) {
            const c = (k || scope === 'default') && row('SELECT * FROM cr_creds WHERE scope = ? AND key = ?', scope, k);
            if (c) return { username: c.username, password: unseal(c.secret) };
        }
        return null;
    }

    return {
        device, paramsOf, typeOf, hasParam, saveParams, addTask, takeTask, finish, waitFor, releaseDevice, waitingTask, rebootTasks, sweep, setCred, credFor,
        upsertDevice: d => run(`INSERT INTO devices (sn, manufacturer, oui, product_class, software, hardware, ip, root, cr_url, first_seen, last_inform, last_boot)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(sn) DO UPDATE SET manufacturer = excluded.manufacturer, oui = excluded.oui, product_class = excluded.product_class,
            software = excluded.software, hardware = excluded.hardware, ip = excluded.ip, root = excluded.root, cr_url = excluded.cr_url, last_inform = excluded.last_inform, last_boot = excluded.last_boot`,
        d.sn, d.manufacturer, d.oui, d.product_class, d.software, d.hardware, d.ip, d.root, d.cr_url, d.first_seen, d.last_inform, d.last_boot),
        mark: (sn, column) => run(column === 'discovered_at' ? 'UPDATE devices SET discovered_at = ? WHERE sn = ?' : 'UPDATE devices SET refreshed_at = ? WHERE sn = ?', Date.now(), sn),
        listDevices: (limit, offset) => rows('SELECT * FROM devices ORDER BY sn LIMIT ? OFFSET ?', limit, offset),
        countDevices: () => row('SELECT COUNT(*) AS n FROM devices').n,
        stats: () => ({
            devices: row('SELECT COUNT(*) AS n FROM devices').n,
            online: row('SELECT COUNT(*) AS n FROM devices WHERE last_inform > ?', new Date(Date.now() - 30 * 60000).toISOString()).n,
            tasks: Object.fromEntries(rows('SELECT status, COUNT(*) AS n FROM tasks GROUP BY status').map(r => [r.status, r.n]))
        }),
        getTask: id => publicTask(row('SELECT * FROM tasks WHERE id = ?', id)),
        listTasks: ({ sn = '', status = '', limit = 50, internal = false }) => rows(
            "SELECT * FROM tasks WHERE (? = '' OR sn = ?) AND (? = '' OR status = ?) AND (? = 1 OR internal = 0) ORDER BY id DESC LIMIT ?",
            sn, sn, status, status, internal ? 1 : 0, Math.min(Math.max(Number(limit) || 50, 1), 500)).map(publicTask),
        cancel: id => { const t = row('SELECT status FROM tasks WHERE id = ?', id); if (!t || t.status !== 'queued') return false; finish(id, 'cancelled'); return true; },
        pendingInternal: sn => !!row("SELECT 1 AS x FROM tasks WHERE sn = ? AND internal = 1 AND status IN ('queued','executing') LIMIT 1", sn),
        listCreds: () => rows('SELECT scope, key, username, updated_at FROM cr_creds ORDER BY scope, key'),
        deleteCred: (scope, k) => run('DELETE FROM cr_creds WHERE scope = ? AND key = ?', scope, scope === 'default' ? '' : norm(k)).changes > 0,
        close: () => db.close()
    };
}

module.exports = { open };
