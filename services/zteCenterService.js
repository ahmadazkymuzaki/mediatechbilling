'use strict';
/**
 * ZTE Center — manajemen OLT ZTE C300/C320 (ZXAN V1.2 & V2.1) tanpa Web GUI.
 *
 * Arsitektur hybrid:
 *  - SNMP (services/zteService.js, tidak diubah) untuk monitoring cepat & cache ONU (olt_onus).
 *  - ZteTelnetSessionManager (file ini) untuk perintah show, konfigurasi, dan OMCI:
 *    mutex per OLT, sesi login dipakai ulang (idle TTL 15 dtk), deteksi prompt dinamis,
 *    penanganan --More--, deteksi error CLI, blokir perintah destruktif.
 *
 * Aksi tulis: pratinjau script (dry-run) → hash rencana → eksekusi. Semua dicatat di
 * zte_cli_audit_logs dengan password tersensor. Aksi tulis nonaktif secara default
 * (setting `zte_center_write_enabled`).
 */

const net = require('net');
const crypto = require('crypto');
const logger = require('../config/logger');
const G = require('./zteCenter/cliGuard');
const P = require('./zteCenter/parsers');
const S = require('./zteCenter/scripts');

// ============================================================================
// ENGINE
// ============================================================================

const PROMPT_ANY = /(?:^|\n)\s*([A-Za-z0-9_.\-]+)(\([A-Za-z0-9\-_]+\))?#\s*$/;
const MORE_RE = /\s*-+\s*More\s*-+\s*$|--More--\s*$/i;
const CONFIRM_YESNO = /\[yes\/no\]\s*:?\s*$|Confirm to[^\n]*$/i;
const CONFIRM_YN = /\[y\/n\]\s*:?\s*$|\(y\/n\)\s*:?\s*$/i;

function escapeRe(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function modeFromSuffix(suffix) {
    if (!suffix) return 'exec';
    return suffix.replace(/[()]/g, '');
}

class ZteTelnetSession {
    constructor(socket, { logger: log, label }) {
        this.socket = socket;
        this.log = log;
        this.label = label;
        this.buf = '';
        this.hostname = null;
        this.mode = null;
        this.closed = false;
        this.waiter = null;
        this.idleTimer = null;
        socket.setNoDelay(true);
        socket.on('data', (d) => this._onData(d));
        socket.on('close', () => this._onClose(new Error('Koneksi Telnet ditutup oleh OLT')));
        socket.on('error', (e) => this._onClose(new Error(`Koneksi Telnet gagal: ${e.message}`)));
    }

    _stripIac(chunk) {
        const out = [];
        for (let i = 0; i < chunk.length; i++) {
            const b = chunk[i];
            if (b === 0xff && i + 1 < chunk.length) {
                const cmd = chunk[i + 1];
                if (cmd >= 0xfb && cmd <= 0xfe && i + 2 < chunk.length) {
                    const opt = chunk[i + 2];
                    // Tolak semua opsi kecuali echo/suppress-go-ahead yang diminta server
                    if (cmd === 0xfd) this._raw(Buffer.from([0xff, 0xfc, opt]));
                    else if (cmd === 0xfb) this._raw(Buffer.from([0xff, opt === 0x01 || opt === 0x03 ? 0xfd : 0xfe, opt]));
                    i += 2;
                    continue;
                }
                if (cmd === 0xff) { out.push(0xff); i += 1; continue; }
                i += 1;
                continue;
            }
            if (b !== 0x00) out.push(b);
        }
        return Buffer.from(out).toString('latin1');
    }

    _raw(buf) {
        if (!this.closed) {
            try { this.socket.write(buf); } catch (_) { /* diabaikan */ }
        }
    }

    _send(text) {
        this._raw(Buffer.from(`${text}\r\n`, 'latin1'));
    }

    _onData(chunk) {
        this.buf += this._stripIac(chunk);
        if (this.buf.length > 8 * 1024 * 1024) this.buf = this.buf.slice(-4 * 1024 * 1024);
        const w = this.waiter;
        if (!w) return;
        if (chunk.length && w.arm) w.arm();

        // Pola hanya dicek pada ekor buffer agar output besar (running-config) tetap ringan.
        const tail = this.buf.slice(-300);
        if (MORE_RE.test(tail)) {
            this.buf = this.buf.replace(MORE_RE, '');
            this._raw(Buffer.from(' '));
            return;
        }
        if (w.kind === 'login') return this._loginStep(w);

        if (CONFIRM_YESNO.test(tail) || CONFIRM_YN.test(tail)) {
            if (w.confirmAnswered) return;
            w.confirmAnswered = true;
            const yn = CONFIRM_YN.test(tail);
            if (w.confirm === 'yes') {
                this._send(yn ? 'y' : 'yes');
            } else {
                w.refused = true;
                this._send(yn ? 'n' : 'no');
            }
            return;
        }
        const m = tail.match(this._promptRe());
        if (m) {
            const out = this.buf;
            this.buf = '';
            this.mode = modeFromSuffix(m[2]);
            this._resolve(null, { raw: out, mode: this.mode, refused: !!w.refused });
        }
    }

    _promptRe() {
        if (!this.hostname) return PROMPT_ANY;
        return new RegExp(`(?:^|\\n)\\s*(${escapeRe(this.hostname)})(\\([A-Za-z0-9\\-_]+\\))?#\\s*$`);
    }

    _loginStep(w) {
        const b = this.buf;
        if (/(Username|Login)\s*:\s*$/i.test(b)) {
            if (w.userSent >= 2) return this._resolve(new G.ZteCliError('Login Telnet ditolak (username/password salah)'));
            w.userSent += 1;
            w.passSent = false;
            this.buf = '';
            this._send(w.username);
            return;
        }
        if (/Password\s*:\s*$/i.test(b)) {
            this.buf = '';
            w.passSent = true;
            this._send(w.password);
            return;
        }
        if (/(%Error|Login failed|Bad password|authentication failed)/i.test(b) && !w.passSent) {
            return this._resolve(new G.ZteCliError('Login Telnet ditolak'));
        }
        const gt = b.match(/(?:^|\n)\s*([A-Za-z0-9_.\-]+)>\s*$/);
        if (gt && !w.enableSent) {
            w.enableSent = true;
            this.buf = '';
            this._send('enable');
            return;
        }
        const m = b.match(PROMPT_ANY);
        if (m && w.passSent) {
            this.hostname = m[1];
            this.mode = modeFromSuffix(m[2]);
            this.buf = '';
            this._resolve(null, { hostname: this.hostname });
        }
    }

    _resolve(err, val) {
        const w = this.waiter;
        if (!w) return;
        this.waiter = null;
        clearTimeout(w.timer);
        clearTimeout(w.hardTimer);
        if (err) w.reject(err); else w.resolve(val);
    }

    _onClose(err) {
        if (this.closed) return;
        this.closed = true;
        clearTimeout(this.idleTimer);
        this._resolve(err);
    }

    _wait(kind, timeoutMs, extra = {}) {
        return new Promise((resolve, reject) => {
            if (this.closed) return reject(new G.ZteCliError('Sesi Telnet sudah tertutup'));
            const fail = (msg) => () => {
                if (this.waiter !== w) return;
                this.waiter = null;
                clearTimeout(w.timer);
                clearTimeout(w.hardTimer);
                reject(new G.ZteCliError(msg));
            };
            // Timeout tanpa-aktivitas: di-reset setiap ada data masuk (output lambat tapi mengalir tetap ditunggu).
            const idleMsg = kind === 'login'
                ? `Login Telnet timeout (${Math.round(timeoutMs / 1000)} dtk)`
                : `OLT tidak merespons dalam ${Math.round(timeoutMs / 1000)} dtk`;
            const w = { kind, resolve, reject, ...extra };
            w.arm = () => { clearTimeout(w.timer); w.timer = setTimeout(fail(idleMsg), timeoutMs); };
            w.arm();
            w.hardTimer = setTimeout(fail('Perintah melebihi batas waktu maksimum (15 menit)'), Math.max(timeoutMs, 15 * 60000));
            this.waiter = w;
            // Proses data yang mungkin sudah ada di buffer
            if (this.buf) this._onData(Buffer.alloc(0));
        });
    }

    async login(username, password, timeoutMs) {
        const nudge = setTimeout(() => { if (!this.buf) this._raw(Buffer.from('\r\n')); }, 1500);
        try {
            await this._wait('login', timeoutMs, { username, password, userSent: 0, passSent: false, enableSent: false });
        } finally {
            clearTimeout(nudge);
        }
        await this.exec('terminal length 0', { timeoutMs: 10000 });
        return this.hostname;
    }

    /** Kirim satu perintah, tunggu prompt. Return { output, mode, refused }. */
    async exec(cmd, { timeoutMs = 30000, confirm = null } = {}) {
        this.buf = '';
        const p = this._wait('cmd', timeoutMs, { confirm, confirmAnswered: false, refused: false });
        this._send(cmd);
        const r = await p;
        return { output: cleanOutput(r.raw, cmd, this.hostname), mode: r.mode, refused: r.refused };
    }

    close() {
        if (this.closed) return;
        clearTimeout(this.idleTimer);
        try {
            if (this.mode && this.mode !== 'exec') this._send('end');
            this._send('exit');
        } catch (_) { /* diabaikan */ }
        const s = this.socket;
        setTimeout(() => { try { s.destroy(); } catch (_) { /* diabaikan */ } }, 300);
        this.closed = true;
    }
}

function cleanOutput(raw, cmd, hostname) {
    let lines = String(raw || '').replace(/\r/g, '').replace(/\x08/g, '').split('\n');
    // Hapus echo perintah
    const idx = lines.findIndex((l) => l.trim() === String(cmd).trim() || l.trim().endsWith(String(cmd).trim()));
    if (idx >= 0 && idx < 3) lines = lines.slice(idx + 1);
    // Hapus prompt terakhir
    const promptRe = hostname ? new RegExp(`^\\s*${escapeRe(hostname)}(\\([^)]*\\))?#\\s*$`) : /^\s*[A-Za-z0-9_.\-]+(\([^)]*\))?#\s*$/;
    while (lines.length && (promptRe.test(lines[lines.length - 1]) || lines[lines.length - 1].trim() === '')) lines.pop();
    while (lines.length && lines[0].trim() === '') lines.shift();
    return lines.join('\n');
}

class ZteTelnetSessionManager {
    constructor(opts = {}) {
        this.idleTtlMs = opts.idleTtlMs ?? 15000;
        this.loginTimeoutMs = opts.loginTimeoutMs ?? 30000;
        this.commandTimeoutMs = opts.commandTimeoutMs ?? 30000;
        this.omciTimeoutMs = opts.omciTimeoutMs ?? 60000;
        this.omciIntervalMs = opts.omciIntervalMs ?? 3000;
        this.connectTimeoutMs = opts.connectTimeoutMs ?? 10000;
        this.connect = opts.connect || ((host, port) => net.connect({ host, port }));
        this.log = opts.logger || logger;
        this.queues = new Map();
        this.sessions = new Map();
        this.stats = { logins: 0, commands: 0 };
    }

    static telnetPort(olt) {
        const explicit = Number(olt.telnet_port);
        if (explicit > 0 && explicit < 65536) return explicit;
        const wp = Number(olt.web_port);
        if (!wp || [80, 443, 8080, 8090, 8443].includes(wp)) return 23;
        return wp;
    }

    /** Antrekan fn untuk OLT tertentu (mutex per OLT). */
    enqueue(key, fn) {
        const prev = this.queues.get(key) || Promise.resolve();
        const run = prev.catch(() => {}).then(fn);
        const tail = run.catch(() => {});
        this.queues.set(key, tail);
        tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
        return run;
    }

    async _session(olt) {
        const key = String(olt.id);
        const cur = this.sessions.get(key);
        if (cur && !cur.closed) {
            clearTimeout(cur.idleTimer);
            return cur;
        }
        const port = ZteTelnetSessionManager.telnetPort(olt);
        const socket = await new Promise((resolve, reject) => {
            const s = this.connect(olt.ip_address, port);
            const t = setTimeout(() => { s.destroy(); reject(new G.ZteCliError(`Tidak bisa terhubung ke ${olt.ip_address}:${port} (timeout)`)); }, this.connectTimeoutMs);
            s.once('connect', () => { clearTimeout(t); resolve(s); });
            s.once('error', (e) => { clearTimeout(t); reject(new G.ZteCliError(`Tidak bisa terhubung ke ${olt.ip_address}:${port}: ${e.code || e.message}`)); });
        });
        const sess = new ZteTelnetSession(socket, { logger: this.log, label: olt.name });
        this.sessions.set(key, sess);
        try {
            await sess.login(olt.username || '', olt.password || '', this.loginTimeoutMs);
            this.stats.logins += 1;
        } catch (e) {
            sess.close();
            this.sessions.delete(key);
            throw e;
        }
        return sess;
    }

    _scheduleIdle(olt, sess) {
        clearTimeout(sess.idleTimer);
        sess.idleTimer = setTimeout(() => {
            sess.close();
            if (this.sessions.get(String(olt.id)) === sess) this.sessions.delete(String(olt.id));
        }, this.idleTtlMs);
        if (sess.idleTimer.unref) sess.idleTimer.unref();
    }

    /**
     * Jalankan daftar langkah (string atau objek step dari scripts.js) secara berurutan
     * dalam satu sesi. Berhenti pada error CLI pertama.
     * Return { success, hostname, results:[{cmd, output, error}], error, failedIndex }.
     */
    run(olt, steps, opts = {}) {
        return this.enqueue(String(olt.id), () => this._run(olt, steps, opts));
    }

    async _run(olt, rawSteps, { stopOnError = true } = {}) {
        const steps = rawSteps.map((s) => (typeof s === 'string' ? { cmd: s } : s));
        for (const s of steps) {
            if (s.cmd !== undefined) {
                const why = G.blockedReason(s.cmd);
                if (why) throw new G.ZteCliError(`Perintah diblokir: ${why}`, { blocked: true, line: s.cmd });
                G.assertSafeArg(s.cmd, 'Perintah', { maxLen: 400 });
            }
        }
        let sess;
        const results = [];
        try {
            sess = await this._session(olt);
            for (let i = 0; i < steps.length; i++) {
                const st = steps[i];
                if (st.delayMs) { await sleep(st.delayMs); continue; }
                if (st.waitOmci) {
                    await this._waitOmci(sess, st.waitOmci);
                    continue;
                }
                this.stats.commands += 1;
                const r = await sess.exec(st.cmd, { timeoutMs: st.timeoutMs || this.commandTimeoutMs, confirm: st.confirm || null });
                const err = r.refused
                    ? { info: false, message: 'Perintah meminta konfirmasi dan dibatalkan otomatis', line: st.cmd }
                    : G.detectCliError(r.output);
                const entry = { cmd: st.cmd, output: r.output, mode: r.mode, error: err && !err.info ? err : null, empty: !!(err && err.info) };
                results.push(entry);
                if (entry.error && stopOnError) {
                    await this._toExec(sess);
                    this._scheduleIdle(olt, sess);
                    return { success: false, hostname: sess.hostname, results, failedIndex: i, error: { ...entry.error, cmd: st.cmd } };
                }
            }
            await this._toExec(sess);
            this._scheduleIdle(olt, sess);
            return { success: true, hostname: sess.hostname, results };
        } catch (e) {
            if (sess) {
                sess.close();
                if (this.sessions.get(String(olt.id)) === sess) this.sessions.delete(String(olt.id));
            }
            const err = e instanceof G.ZteCliError ? e : new G.ZteCliError(e.message);
            err.results = results;
            throw err;
        }
    }

    async _toExec(sess) {
        if (!sess.closed && sess.mode && sess.mode !== 'exec') {
            await sess.exec('end', { timeoutMs: 10000 });
        }
    }

    async _waitOmci(sess, onuIface) {
        const o = G.onuAddress(onuIface);
        const wasMode = sess.mode;
        await this._toExec(sess);
        const deadline = Date.now() + this.omciTimeoutMs;
        let phase = null;
        while (Date.now() < deadline) {
            const r = await sess.exec(`show gpon onu state ${o.iface}`, { timeoutMs: 20000 });
            const row = P.parseOnuState(r.output).find((x) => x.onuId === o.onuId);
            phase = row ? row.phase : null;
            if (row && /working/i.test(row.phase) && /enable/i.test(row.omcc)) break;
            await sleep(this.omciIntervalMs);
            phase = phase || 'tidak ditemukan';
        }
        if (!phase || !/working/i.test(phase)) {
            throw new G.ZteCliError(`ONU ${o.onuIface} belum siap OMCI (phase: ${phase || 'tidak ditemukan'}). Konfigurasi interface sudah terpasang, ulangi bagian pon-onu-mng setelah ONU online.`);
        }
        if (wasMode && wasMode !== 'exec') await sess.exec('configure terminal', { timeoutMs: 10000 });
    }

    closeAll() {
        for (const s of this.sessions.values()) s.close();
        this.sessions.clear();
    }
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

// ============================================================================
// STORE (SQLite via dbService) — hanya CREATE TABLE IF NOT EXISTS
// ============================================================================

const db = () => require('./dbService');

let schemaReady = null;
function ensureSchema() {
    if (!schemaReady) {
        schemaReady = (async () => {
            const { dbRun } = db();
            await dbRun(`CREATE TABLE IF NOT EXISTS zte_cli_audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
                admin_id INTEGER,
                admin_username TEXT,
                olt_id INTEGER,
                olt_name TEXT,
                action TEXT NOT NULL,
                target TEXT,
                commands TEXT,
                status TEXT NOT NULL,
                output TEXT,
                error TEXT,
                duration_ms INTEGER
            )`);
            await dbRun('CREATE INDEX IF NOT EXISTS idx_zte_audit_olt_time ON zte_cli_audit_logs (olt_id, created_at)');
            await dbRun(`CREATE TABLE IF NOT EXISTS zte_olt_state (
                olt_id INTEGER PRIMARY KEY,
                unsaved_changes INTEGER NOT NULL DEFAULT 0,
                last_change_at TEXT,
                last_change_by TEXT,
                last_write_at TEXT,
                last_write_by TEXT
            )`);
            await dbRun(`CREATE TABLE IF NOT EXISTS zte_config_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                olt_id INTEGER NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
                created_by TEXT,
                note TEXT,
                line_count INTEGER,
                size_bytes INTEGER,
                sha256 TEXT,
                content TEXT NOT NULL
            )`);
            await dbRun('CREATE INDEX IF NOT EXISTS idx_zte_snap_olt ON zte_config_snapshots (olt_id, created_at)');
            await dbRun(`CREATE TABLE IF NOT EXISTS zte_provision_templates (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                olt_id INTEGER,
                is_default INTEGER NOT NULL DEFAULT 0,
                params TEXT NOT NULL,
                created_by TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
            )`);
        })().catch((e) => { schemaReady = null; throw e; });
    }
    return schemaReady;
}

async function audit(entry) {
    await ensureSchema();
    const out = entry.output ? G.maskSecrets(entry.output, entry.secrets).slice(0, 4000) : null;
    const res = await db().dbRun(`INSERT INTO zte_cli_audit_logs
        (admin_id, admin_username, olt_id, olt_name, action, target, commands, status, output, error, duration_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [
        entry.admin?.id || null, entry.admin?.username || null, entry.olt?.id || null, entry.olt?.name || null,
        entry.action, entry.target || null, G.maskSecrets(entry.commands || '', entry.secrets),
        entry.status, out, entry.error ? G.maskSecrets(entry.error, entry.secrets).slice(0, 1000) : null, entry.durationMs || null
    ]);
    return res.lastID;
}

async function markUnsaved(oltId, by) {
    await ensureSchema();
    await db().dbRun(`INSERT INTO zte_olt_state (olt_id, unsaved_changes, last_change_at, last_change_by)
        VALUES (?, 1, datetime('now','localtime'), ?)
        ON CONFLICT(olt_id) DO UPDATE SET unsaved_changes = 1, last_change_at = excluded.last_change_at, last_change_by = excluded.last_change_by`, [oltId, by || null]);
}

async function markSaved(oltId, by) {
    await ensureSchema();
    await db().dbRun(`INSERT INTO zte_olt_state (olt_id, unsaved_changes, last_write_at, last_write_by)
        VALUES (?, 0, datetime('now','localtime'), ?)
        ON CONFLICT(olt_id) DO UPDATE SET unsaved_changes = 0, last_write_at = excluded.last_write_at, last_write_by = excluded.last_write_by`, [oltId, by || null]);
}

async function getState(oltId) {
    await ensureSchema();
    return (await db().dbGet('SELECT * FROM zte_olt_state WHERE olt_id = ?', [oltId])) || { olt_id: oltId, unsaved_changes: 0 };
}

// ============================================================================
// SERVICE
// ============================================================================

const manager = new ZteTelnetSessionManager();
const cache = new Map();

function cached(key, ttlMs, fn, force = false) {
    const hit = cache.get(key);
    if (!force && hit && Date.now() - hit.at < ttlMs) return hit.promise;
    const promise = fn();
    cache.set(key, { at: Date.now(), promise });
    promise.catch(() => cache.delete(key));
    return promise;
}

function invalidate(oltId) {
    for (const k of cache.keys()) if (k.startsWith(`${oltId}:`)) cache.delete(k);
}

const isZte = (olt) => /^zte/i.test(String(olt?.brand || ''));

function publicOlt(o) {
    return { id: o.id, name: o.name, ip_address: o.ip_address, brand: o.brand, snmp_port: o.snmp_port };
}

async function listZteOlts() {
    const rows = await db().dbAll("SELECT id, name, ip_address, brand, snmp_port FROM olts WHERE LOWER(COALESCE(brand,'')) LIKE 'zte%' ORDER BY name");
    return rows.map(publicOlt);
}

async function getOlt(id) {
    const olt = await db().dbGet('SELECT * FROM olts WHERE id = ?', [Number(id)]);
    if (!olt) throw Object.assign(new G.ZteCliError('OLT tidak ditemukan'), { status: 404 });
    if (!isZte(olt)) throw Object.assign(new G.ZteCliError('OLT ini bukan merek ZTE'), { status: 400 });
    return olt;
}

/** Jalankan perintah show (read-only) dan kembalikan output per perintah. */
async function show(olt, cmds, opts = {}) {
    for (const c of cmds) {
        if (!G.isReadOnlyCommand(c)) throw new G.ZteCliError(`Bukan perintah baca: ${c}`);
    }
    const r = await manager.run(olt, cmds.map((c) => ({ cmd: c, timeoutMs: opts.timeoutMs || 90000 })), { stopOnError: false });
    const out = {};
    r.results.forEach((x, i) => { out[cmds[i]] = { output: x.output, error: x.error, empty: x.empty }; });
    return { hostname: r.hostname, out };
}

const outOf = (res, cmd) => (res.out[cmd] && !res.out[cmd].error ? res.out[cmd].output : '');

async function snmpProbe(olt) {
    try {
        const snmp = require('net-snmp');
        const session = snmp.createSession(olt.ip_address, olt.snmp_community || 'public', {
            port: olt.snmp_port || 161, timeout: Number(process.env.ZTE_CENTER_SNMP_TIMEOUT_MS) || 3000, retries: process.env.ZTE_CENTER_SNMP_TIMEOUT_MS ? 0 : 1, version: snmp.Version2c
        });
        const vbs = await new Promise((resolve, reject) => {
            session.get(['1.3.6.1.2.1.1.5.0', '1.3.6.1.2.1.1.3.0'], (err, v) => { session.close(); if (err) reject(err); else resolve(v); });
        });
        const ticks = Number(vbs[1].value) || 0;
        return { ok: true, sysName: String(vbs[0].value || '').replace(/\0/g, ''), uptimeSeconds: Math.floor(ticks / 100) };
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

async function header(oltId, { force = false } = {}) {
    const olt = await getOlt(oltId);
    return cached(`${olt.id}:header`, 30000, async () => {
        const [snmpRes, state] = await Promise.all([snmpProbe(olt), getState(olt.id)]);
        let telnet = { ok: false };
        let sys = {};
        let fan = {};
        let uncfg = [];
        try {
            const cmds = ['show system-group', 'show fan', 'show gpon onu uncfg'];
            const r = await show(olt, cmds);
            sys = P.parseSystemGroup(outOf(r, cmds[0]));
            fan = P.parseFan(outOf(r, cmds[1]));
            uncfg = P.parseUncfg(outOf(r, cmds[2]));
            telnet = { ok: true, hostname: r.hostname };
        } catch (e) {
            telnet = { ok: false, error: e.message };
        }
        return {
            olt: publicOlt(olt),
            snmp: snmpRes,
            telnet,
            hostname: sys.hostname || telnet.hostname || snmpRes.sysName || null,
            model: sys.model,
            version: sys.version,
            uptime: sys.uptime || null,
            uptimeSeconds: sys.uptimeSeconds ?? snmpRes.uptimeSeconds ?? null,
            temperature: fan.envTemperature ?? null,
            fanTemperature: fan.fanTemperature ?? null,
            uncfgCount: uncfg.length,
            unsaved: !!state.unsaved_changes,
            lastWriteAt: state.last_write_at || null,
            lastChangeAt: state.last_change_at || null,
            writeEnabled: writeEnabled()
        };
    }, force);
}

async function chassis(oltId, { force = false } = {}) {
    const olt = await getOlt(oltId);
    return cached(`${olt.id}:chassis`, 60000, async () => {
        const cmds = ['show card', 'show fan', 'show processor', 'show vlan summary'];
        const r = await show(olt, cmds);
        const cards = P.parseCard(outOf(r, cmds[0]));
        const cpu = P.parseProcessor(outOf(r, cmds[2]));
        cards.forEach((c) => { c.cpu = cpu.find((x) => x.slot === c.slot) || null; });
        return { cards, fan: P.parseFan(outOf(r, cmds[1])), vlans: P.parseVlanSummary(outOf(r, cmds[3])) };
    }, force);
}

async function runningConfig(olt, force = false) {
    return cached(`${olt.id}:runcfg`, 5 * 60000, async () => {
        // running-config besar & lambat di OLT jarak jauh: idle timeout panjang (di-reset tiap data masuk)
        const r = await show(olt, ['show running-config'], { timeoutMs: 300000 });
        return outOf(r, 'show running-config');
    }, force);
}

/**
 * Port uplink dibaca per port dari kartu uplink (`show card`), tanpa running-config penuh:
 * nama port (xgei_/gei_) dideteksi dari `show interface`, lalu `show running-config interface <port>`
 * untuk mode/VLAN dan `optical-module-info` untuk SFP.
 */
async function uplinks(oltId, { force = false } = {}) {
    const olt = await getOlt(oltId);
    return cached(`${olt.id}:uplinks`, 60000, async () => {
        const ch = await chassis(oltId, { force });
        const pairs = [];
        ch.cards.filter((c) => c.role === 'uplink' && c.online && c.port).forEach((c) => {
            for (let p = 1; p <= c.port; p++) pairs.push([`xgei_${c.shelf}/${c.slot}/${p}`, `gei_${c.shelf}/${c.slot}/${p}`]);
        });
        if (!pairs.length) return [];
        const r1 = await show(olt, pairs.flat().map((n) => `show interface ${n}`));
        const valid = (n) => { const x = r1.out[`show interface ${n}`]; return x && !x.error && /\bis\s+\w+/.test(x.output); };
        const names = pairs.map(([a, b]) => (valid(a) ? a : (valid(b) ? b : null))).filter(Boolean);
        const r2 = await show(olt, names.flatMap((n) => [`show running-config interface ${n}`, `show interface optical-module-info ${n}`]));
        return names.map((n) => {
            const blk = P.parseRunningInterfaces(outOf(r2, `show running-config interface ${n}`))[n];
            return {
                name: n,
                ...P.parseUplinkConfig(blk),
                status: P.parseInterfaceStatus(outOf(r1, `show interface ${n}`)),
                optical: P.parseOpticalModule(outOf(r2, `show interface optical-module-info ${n}`))
            };
        });
    }, force);
}

// ------------------------------------------------------------------ job latar belakang
// Operasi panjang (snapshot running-config, ukur optik PON, uplink) dijalankan sebagai job
// agar request HTTP tidak terputus timeout proxy; UI mem-poll status job.

const jobs = new Map();
const JOB_KINDS = {
    snapshot: (oltId, p, admin) => snapshot(oltId, admin, p.note),
    optical: (oltId, p) => opticalPon(oltId, p.pon),
    uplinks: (oltId, p) => uplinks(oltId, { force: !!p.force }),
    pons: (oltId, p) => ponPorts(oltId, { force: !!p.force })
};

async function startJob(oltId, kind, params = {}, admin = null) {
    if (!JOB_KINDS[kind]) throw Object.assign(new G.ZteCliError('Jenis job tidak dikenal'), { status: 400 });
    const olt = await getOlt(oltId);
    const key = `${olt.id}:${kind}:${JSON.stringify(params)}`;
    for (const j of jobs.values()) if (j.key === key && j.status === 'running') return publicJob(j);
    const job = { id: crypto.randomUUID(), key, kind, oltId: olt.id, status: 'running', startedAt: new Date().toISOString(), result: null, error: null };
    jobs.set(job.id, job);
    Promise.resolve()
        .then(() => JOB_KINDS[kind](olt.id, params, admin))
        .then((r) => { job.status = 'done'; job.result = r; })
        .catch((e) => { job.status = 'failed'; job.error = e.message; })
        .finally(() => {
            job.finishedAt = new Date().toISOString();
            const t = setTimeout(() => jobs.delete(job.id), 30 * 60000);
            if (t.unref) t.unref();
        });
    return publicJob(job);
}

function publicJob(j) {
    return { id: j.id, kind: j.kind, oltId: j.oltId, status: j.status, startedAt: j.startedAt, finishedAt: j.finishedAt || null, result: j.result, error: j.error };
}

function getJob(id) {
    const j = jobs.get(String(id));
    if (!j) throw Object.assign(new G.ZteCliError('Job tidak ditemukan / kedaluwarsa'), { status: 404 });
    return publicJob(j);
}

async function ponPorts(oltId, { force = false } = {}) {
    const olt = await getOlt(oltId);
    return cached(`${olt.id}:pons`, 60000, async () => {
        const ch = await chassis(oltId);
        const pons = [];
        ch.cards.filter((c) => c.role === 'pon' && c.online && c.port).forEach((c) => {
            for (let p = 1; p <= c.port; p++) pons.push(`${c.shelf}/${c.slot}/${p}`);
        });
        const cmds = pons.map((p) => `show interface gpon-olt_${p}`);
        const r = cmds.length ? await show(olt, cmds) : { out: {} };
        return pons.map((p) => ({ pon: p, ...P.parseInterfaceStatus(outOf(r, `show interface gpon-olt_${p}`)) }));
    }, force);
}

async function profiles(oltId, { force = false } = {}) {
    const olt = await getOlt(oltId);
    return cached(`${olt.id}:profiles`, 60000, async () => {
        const cmds = ['show gpon profile tcont', 'show gpon profile traffic', 'show onu-type gpon', 'show gpon onu profile vlan'];
        const r = await show(olt, cmds);
        return {
            tcont: P.parseTcontProfiles(outOf(r, cmds[0])),
            traffic: P.parseTrafficProfiles(outOf(r, cmds[1])),
            onuTypes: P.parseOnuTypes(outOf(r, cmds[2])),
            vlanProfiles: P.parseVlanProfiles(outOf(r, cmds[3]))
        };
    }, force);
}

async function usedOnuIds(olt, pon) {
    const p = G.ponAddress(pon);
    const cmd = `show running-config interface ${p.iface}`;
    const r = await show(olt, [cmd]);
    return P.parseOltInterfaceConfig(outOf(r, cmd));
}

async function uncfg(oltId) {
    const olt = await getOlt(oltId);
    const r = await show(olt, ['show gpon onu uncfg']);
    const list = P.parseUncfg(outOf(r, 'show gpon onu uncfg'));
    const pons = [...new Set(list.map((x) => x.pon))];
    const nextByPon = {};
    const lastByPon = {};
    for (const pon of pons) {
        const cfg = await usedOnuIds(olt, pon);
        nextByPon[pon] = P.nextFreeOnuId(cfg.onus.map((o) => o.onuId));
        lastByPon[pon] = P.nextAfterLastOnuId(cfg.onus.map((o) => o.onuId));
    }
    invalidate(olt.id);
    return list.map((x) => ({ ...x, nextFreeId: nextByPon[x.pon] ?? null, nextAfterLast: lastByPon[x.pon] ?? null }));
}

async function nextFreeId(oltId, pon) {
    const olt = await getOlt(oltId);
    const cfg = await usedOnuIds(olt, pon);
    const used = cfg.onus.map((o) => o.onuId);
    return { pon: G.ponAddress(pon).pon, used, nextFreeId: P.nextFreeOnuId(used), nextAfterLast: P.nextAfterLastOnuId(used) };
}

/** Explorer dari cache SNMP (olt_onus) + data pelanggan billing. */
async function explorer(oltId, q = {}) {
    const olt = await getOlt(oltId);
    const rows = await db().dbAll(`SELECT o.onu_index, o.name, o.custom_name, o.sn, o.status, o.rx_power, o.tx_power, o.distance_m,
            o.last_updated, o.fw_version, o.olt_offline_reason, o.olt_last_offline,
            c.id AS customer_id, c.name AS customer_name, c.pppoe_username
        FROM olt_onus o
        LEFT JOIN customers c ON c.id = o.customer_id OR (o.customer_id IS NULL AND c.onu_sn IS NOT NULL AND c.onu_sn <> '' AND UPPER(c.onu_sn) = UPPER(o.sn))
        WHERE o.olt_id = ?`, [olt.id]);
    const crit = Number(q.critical ?? -27);
    let list = rows.map((r) => {
        const m = String(r.onu_index || '').match(/(\d+)\/(\d+)\/(\d+):(\d+)/);
        const rx = r.rx_power !== null && r.rx_power !== '' && !Number.isNaN(Number(r.rx_power)) ? Number(r.rx_power) : null;
        const up = /^(up|online|working)$/i.test(String(r.status || ''));
        return {
            onu: m ? `${m[1]}/${m[2]}/${m[3]}:${m[4]}` : r.onu_index,
            pon: m ? `${m[1]}/${m[2]}/${m[3]}` : null,
            slot: m ? Number(m[2]) : null,
            onuId: m ? Number(m[4]) : null,
            name: r.custom_name || r.name,
            sn: r.sn,
            status: up ? 'online' : 'offline',
            rx: up ? rx : null,
            critical: up && rx !== null && rx <= crit,
            distanceM: r.distance_m,
            offlineReason: r.olt_offline_reason,
            lastOffline: r.olt_last_offline,
            updatedAt: r.last_updated,
            customer: r.customer_id ? { id: r.customer_id, name: r.customer_name, pppoe: r.pppoe_username } : null
        };
    });
    const stats = {
        total: list.length,
        online: list.filter((x) => x.status === 'online').length,
        offline: list.filter((x) => x.status === 'offline').length,
        critical: list.filter((x) => x.critical).length,
        pons: [...new Set(list.map((x) => x.pon).filter(Boolean))].sort(ponSort)
    };
    if (q.slot) list = list.filter((x) => String(x.slot) === String(q.slot));
    if (q.pon) list = list.filter((x) => x.pon === q.pon);
    if (q.status === 'online' || q.status === 'offline') list = list.filter((x) => x.status === q.status);
    if (q.status === 'critical') list = list.filter((x) => x.critical);
    if (q.search) {
        const s = String(q.search).toLowerCase();
        list = list.filter((x) => [x.onu, x.name, x.sn, x.customer?.name, x.customer?.pppoe].some((v) => String(v || '').toLowerCase().includes(s)));
    }
    list.sort((a, b) => ponSort(a.pon, b.pon) || (a.onuId - b.onuId));
    return { stats, onus: list };
}

function ponSort(a, b) {
    const pa = String(a || '').split('/').map(Number);
    const pb = String(b || '').split('/').map(Number);
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    return 0;
}

/** Diagnostik ONU lengkap (read-only, satu sesi). */
async function onuDiagnostics(oltId, onu) {
    const olt = await getOlt(oltId);
    const o = G.onuAddress(onu);
    const cmds = [
        `show gpon onu detail-info ${o.onuIface}`,
        `show pon power attenuation ${o.onuIface}`,
        `show gpon remote-onu wan-ip ${o.onuIface}`,
        `show gpon remote-onu interface eth ${o.onuIface}`,
        `show mac gpon onu ${o.onuIface}`,
        `show gpon remote-onu equip ${o.onuIface}`,
        `show running-config interface ${o.onuIface}`,
        `show onu running config ${o.onuIface}`
    ];
    const r = await show(olt, cmds, { timeoutMs: 45000 });
    const errs = cmds.filter((c) => r.out[c]?.error).map((c) => ({ cmd: c, ...r.out[c].error }));
    return {
        onu: o.onu,
        iface: o.onuIface,
        detail: P.parseDetailInfo(outOf(r, cmds[0])),
        power: P.parseAttenuation(outOf(r, cmds[1])),
        wan: P.parseWanIp(outOf(r, cmds[2])),
        eth: P.parseRemoteEth(outOf(r, cmds[3])),
        macs: P.parseMacTable(outOf(r, cmds[4])),
        equip: P.parseRemoteEquip(outOf(r, cmds[5])),
        config: P.parseOnuConfig(outOf(r, cmds[6]), outOf(r, cmds[7])),
        errors: errs
    };
}

async function opticalPon(oltId, pon) {
    const olt = await getOlt(oltId);
    const p = G.ponAddress(pon);
    const cmds = [`show pon power olt-rx ${p.iface}`, `show pon power onu-rx ${p.iface}`, `show interface optical-module-info ${p.iface}`];
    const r = await show(olt, cmds, { timeoutMs: 240000 });
    const oltRx = P.parsePonPowerList(outOf(r, cmds[0]));
    const onuRx = P.parsePonPowerList(outOf(r, cmds[1]));
    const map = new Map();
    oltRx.forEach((x) => map.set(x.onu, { onu: x.onu, onuId: x.onuId, oltRx: x.rx, onuRx: null }));
    onuRx.forEach((x) => { const e = map.get(x.onu) || { onu: x.onu, onuId: x.onuId, oltRx: null }; e.onuRx = x.rx; map.set(x.onu, e); });
    const rows = [...map.values()].sort((a, b) => a.onuId - b.onuId);
    return { pon: p.pon, module: P.parseOpticalModule(outOf(r, cmds[2])), rows, distribution: distribution(rows.map((x) => x.onuRx)) };
}

function distribution(values) {
    const buckets = [
        { label: '> -20', min: -20, max: Infinity },
        { label: '-20 s/d -24', min: -24, max: -20 },
        { label: '-24 s/d -27', min: -27, max: -24 },
        { label: '-27 s/d -30', min: -30, max: -27 },
        { label: '< -30', min: -Infinity, max: -30 }
    ].map((b) => ({ ...b, count: 0 }));
    for (const v of values) {
        if (v === null || v === undefined) continue;
        const b = buckets.find((x) => v > x.min && v <= x.max) || buckets[buckets.length - 1];
        b.count += 1;
    }
    return buckets.map(({ label, count }) => ({ label, count }));
}

/** Distribusi redaman seluruh OLT dari cache SNMP. */
async function opticalSummary(oltId) {
    const ex = await explorer(oltId, {});
    const byPon = {};
    for (const x of ex.onus) {
        if (!x.pon) continue;
        byPon[x.pon] = byPon[x.pon] || { pon: x.pon, total: 0, online: 0, critical: 0, rx: [] };
        const e = byPon[x.pon];
        e.total += 1;
        if (x.status === 'online') e.online += 1;
        if (x.critical) e.critical += 1;
        if (x.rx !== null) e.rx.push(x.rx);
    }
    const pons = Object.values(byPon).sort((a, b) => ponSort(a.pon, b.pon)).map((e) => ({
        pon: e.pon, total: e.total, online: e.online, critical: e.critical,
        avgRx: e.rx.length ? Math.round((e.rx.reduce((s, v) => s + v, 0) / e.rx.length) * 100) / 100 : null,
        worstRx: e.rx.length ? Math.min(...e.rx) : null
    }));
    return { pons, distribution: distribution(ex.onus.map((x) => x.rx)) };
}

async function nameCandidates(oltId) {
    const ex = await explorer(oltId, {});
    return ex.onus.filter((x) => x.customer && x.customer.name).map((x) => {
        const want = String(x.customer.name).trim().replace(/\s+/g, '_').replace(/[^A-Za-z0-9_.\-]/g, '').slice(0, 48);
        return { onu: x.onu, sn: x.sn, current: x.name, target: want, customer: x.customer };
    }).filter((x) => x.target && x.target !== x.current);
}

async function deadCandidates(oltId, days = 30) {
    const olt = await getOlt(oltId);
    const d = Math.max(1, Math.min(3650, Number(days) || 30));
    const rows = await db().dbAll(`SELECT s.onu_index, s.sn, s.status, s.status_since, s.last_online_at, s.down_reason, o.name
        FROM olt_onu_state s LEFT JOIN olt_onus o ON o.olt_id = s.olt_id AND o.onu_index = s.onu_index
        WHERE s.olt_id = ? AND LOWER(s.status) <> 'up'
          AND COALESCE(s.last_online_at, s.status_since) < datetime('now', ?)
        ORDER BY COALESCE(s.last_online_at, s.status_since)`, [olt.id, `-${d} days`]);
    return rows.map((r) => ({ onu: r.onu_index, sn: r.sn, name: r.name, since: r.last_online_at || r.status_since, reason: r.down_reason }));
}

async function searchCustomers(qs) {
    const q = String(qs || '').trim().slice(0, 64);
    if (q.length < 2) return [];
    const like = `%${q}%`;
    return db().dbAll(`SELECT id, name, username, pppoe_username, onu_sn, olt_id, phone FROM customers
        WHERE name LIKE ? OR username LIKE ? OR pppoe_username LIKE ? OR onu_sn LIKE ? OR phone LIKE ? ORDER BY name LIMIT 15`, [like, like, like, like, like]);
}

/** Kredensial PPPoE pelanggan, hanya untuk mengisi wizard (tidak pernah ditulis ke log). */
async function customerSecret(id) {
    return db().dbGet('SELECT id, name, pppoe_username, pppoe_password FROM customers WHERE id = ?', [Number(id)]);
}

// ------------------------------------------------------------------ snapshots

async function snapshot(oltId, admin, note) {
    const olt = await getOlt(oltId);
    const t0 = Date.now();
    const content = G.maskSecrets(await runningConfig(olt, true));
    if (!content || content.length < 50) throw new G.ZteCliError('running-config kosong / gagal dibaca');
    const sha = crypto.createHash('sha256').update(content).digest('hex');
    await ensureSchema();
    const res = await db().dbRun(`INSERT INTO zte_config_snapshots (olt_id, created_by, note, line_count, size_bytes, sha256, content)
        VALUES (?,?,?,?,?,?,?)`, [olt.id, admin?.username || null, note ? String(note).slice(0, 200) : null, content.split('\n').length, Buffer.byteLength(content), sha, content]);
    await audit({ admin, olt, action: 'config.snapshot', target: 'running-config', commands: 'show running-config', status: 'success', durationMs: Date.now() - t0 });
    return { id: res.lastID, sha256: sha };
}

async function listSnapshots(oltId) {
    await ensureSchema();
    return db().dbAll('SELECT id, olt_id, created_at, created_by, note, line_count, size_bytes, sha256 FROM zte_config_snapshots WHERE olt_id = ? ORDER BY id DESC LIMIT 100', [Number(oltId)]);
}

async function getSnapshot(oltId, id) {
    await ensureSchema();
    const row = await db().dbGet('SELECT * FROM zte_config_snapshots WHERE olt_id = ? AND id = ?', [Number(oltId), Number(id)]);
    if (!row) throw Object.assign(new G.ZteCliError('Snapshot tidak ditemukan'), { status: 404 });
    return row;
}

async function diffSnapshots(oltId, a, b) {
    const [x, y] = await Promise.all([getSnapshot(oltId, a), getSnapshot(oltId, b)]);
    const d = P.diffLines(x.content, y.content);
    return { a: { id: x.id, created_at: x.created_at }, b: { id: y.id, created_at: y.created_at }, ...d, changes: d.changes.slice(0, 5000) };
}

async function listAudit(q = {}) {
    await ensureSchema();
    const where = [];
    const args = [];
    if (q.oltId) { where.push('olt_id = ?'); args.push(Number(q.oltId)); }
    if (q.action) { where.push('action LIKE ?'); args.push(`%${String(q.action).slice(0, 40)}%`); }
    if (q.status) { where.push('status = ?'); args.push(String(q.status).slice(0, 20)); }
    if (q.admin) { where.push('admin_username LIKE ?'); args.push(`%${String(q.admin).slice(0, 40)}%`); }
    if (q.search) { where.push('(target LIKE ? OR commands LIKE ?)'); args.push(`%${String(q.search).slice(0, 60)}%`, `%${String(q.search).slice(0, 60)}%`); }
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 100));
    return db().dbAll(`SELECT * FROM zte_cli_audit_logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ${limit}`, args);
}

// ------------------------------------------------------------------ aksi tulis

function writeEnabled() {
    try {
        const { getBooleanSetting } = require('../config/settingsManager');
        return getBooleanSetting('zte_center_write_enabled', false) || process.env.ZTE_CENTER_WRITE_ENABLED === 'true';
    } catch (_) {
        return process.env.ZTE_CENTER_WRITE_ENABLED === 'true';
    }
}

/** Registry aksi: nama → generator. `needsSource` = butuh running-config ONU sumber (clone/migrasi). */
const ACTIONS = {
    'vlan.create': { gen: S.vlanCreate },
    'vlan.delete': { gen: S.vlanDelete },
    'uplink.vlan': { gen: S.uplinkVlan },
    'pon.shutdown': { gen: (p) => S.ponShutdown({ ...p, shutdown: p.shutdown === true || p.shutdown === 'true' }) },
    'config.write': { gen: S.writeConfig },
    'profile.tcont.create': { gen: S.tcontCreate },
    'profile.traffic.create': { gen: S.trafficCreate },
    'profile.vlan.create': { gen: S.vlanProfileCreate },
    'profile.onutype.create': { gen: S.onuTypeCreate },
    'profile.delete': { gen: S.profileDelete },
    provision: { gen: S.provision },
    'onu.edit.name': { gen: S.editNameDesc },
    'onu.edit.wan': { gen: S.editWanPppoe },
    'onu.edit.vlan': { gen: S.editVlanBandwidth },
    'onu.edit.wifi': { gen: S.editWifi },
    'onu.edit.security': { gen: (p) => S.editSecurityMgmt({ ...p, enable: p.enable === true || p.enable === 'true' }) },
    'onu.edit.tr069': { gen: S.editTr069 },
    'onu.edit.lan': { gen: S.editLanVlanMode },
    'onu.reboot': { gen: S.rebootOnu },
    'onu.restore-factory': { gen: S.restoreFactory },
    'onu.deregister': { gen: S.deregister },
    'onu.swap-sn': { gen: S.swapSn },
    'onu.clone': { gen: S.cloneOnu, needsSource: true },
    'onu.migrate': { gen: (p) => S.cloneOnu({ ...p, removeSource: true }), needsSource: true },
    'batch.names': { gen: (p) => S.batchNames(p.items) },
    'batch.vlan': { gen: S.batchVlan },
    'batch.deregister': { gen: (p) => S.batchDeregister(p.items) }
};

function planHash(oltId, plan) {
    const body = JSON.stringify({ oltId: Number(oltId), steps: plan.steps });
    return crypto.createHash('sha256').update(body).digest('hex').slice(0, 32);
}

/** Token konfirmasi yang harus diketik admin untuk aksi berisiko tinggi. */
function confirmToken(plan) {
    if (plan.risk !== 'high') return null;
    const m = String(plan.target).match(/gpon-(?:onu|olt)_[\d/:]+|x?gei_[\d/]+|smartgroup\d+|vlan \d+|\d+ ONU/);
    return m ? m[0] : String(plan.target).slice(0, 24);
}

async function buildPlan(olt, action, params) {
    const def = ACTIONS[action];
    if (!def) throw Object.assign(new G.ZteCliError('Aksi tidak dikenal'), { status: 400 });
    const p = { ...(params || {}) };
    if (def.needsSource) {
        const src = G.onuAddress(p.sourceOnu);
        const c1 = `show running-config interface ${src.onuIface}`;
        const c2 = `show onu running config ${src.onuIface}`;
        const r = await show(olt, [c1, c2]);
        const cfg = P.parseOnuConfig(outOf(r, c1), '');
        const mngRaw = P.lines(outOf(r, c2)).map((l) => l.trim()).filter((l) => l && !/^(pon-onu-mng|end$|!)/.test(l));
        p.source = { ifaceLines: cfg.ifaceLines, mngLines: mngRaw };
    }
    const plan = def.gen(p);
    return { plan, hash: planHash(olt.id, plan), confirm: confirmToken(plan), script: S.renderScript(plan) };
}

async function dryRun(oltId, action, params) {
    const olt = await getOlt(oltId);
    const b = await buildPlan(olt, action, params);
    return {
        action: b.plan.action,
        target: b.plan.target,
        risk: b.plan.risk,
        summary: b.plan.summary,
        script: b.script,
        planHash: b.hash,
        confirmToken: b.confirm,
        writeEnabled: writeEnabled()
    };
}

async function execute(oltId, action, params, { admin, planHash: expected, confirmText } = {}) {
    if (!writeEnabled()) {
        throw Object.assign(new G.ZteCliError('ZTE Center dalam mode baca saja. Aktifkan setting zte_center_write_enabled untuk mengizinkan aksi tulis.'), { status: 403 });
    }
    const olt = await getOlt(oltId);
    const b = await buildPlan(olt, action, params);
    if (!expected || expected !== b.hash) {
        throw Object.assign(new G.ZteCliError('Script berubah sejak pratinjau. Buka ulang "Lihat Script CLI" lalu eksekusi.'), { status: 409 });
    }
    if (b.confirm && String(confirmText || '').trim() !== b.confirm) {
        throw Object.assign(new G.ZteCliError(`Aksi berisiko tinggi: ketik "${b.confirm}" untuk konfirmasi`), { status: 400 });
    }
    const t0 = Date.now();
    const commandsText = S.renderScript(b.plan);
    let result;
    try {
        result = await manager.run(olt, b.plan.steps);
    } catch (e) {
        await audit({ admin, olt, action: b.plan.action, target: b.plan.target, commands: commandsText, status: e.blocked ? 'blocked' : 'failed', error: e.message, output: joinOutput(e.results), secrets: b.plan.secrets, durationMs: Date.now() - t0 });
        if (e.results && e.results.length && b.plan.action !== 'config.write') await markUnsaved(olt.id, admin?.username);
        invalidate(olt.id);
        throw e;
    }
    const executedConfig = result.results.some((x) => !/^(configure terminal|end|exit|show\b|write)$/.test(x.cmd) && !/^show\s/.test(x.cmd));
    if (b.plan.action === 'config.write') {
        if (result.success) await markSaved(olt.id, admin?.username);
    } else if (executedConfig) {
        await markUnsaved(olt.id, admin?.username);
    }
    await audit({
        admin, olt, action: b.plan.action, target: b.plan.target, commands: commandsText,
        status: result.success ? 'success' : 'failed',
        output: joinOutput(result.results),
        error: result.success ? null : `${result.error.message} — ${result.error.line}`,
        secrets: b.plan.secrets, durationMs: Date.now() - t0
    });
    invalidate(olt.id);

    let post = null;
    if (result.success) post = await postAction(olt, action, params).catch((e) => ({ warning: e.message }));
    return {
        success: result.success,
        summary: b.plan.summary,
        error: result.success ? null : { message: result.error.message, line: G.maskSecrets(result.error.line, b.plan.secrets), cmd: G.maskSecrets(result.error.cmd, b.plan.secrets) },
        output: G.maskSecrets(joinOutput(result.results), b.plan.secrets),
        post
    };
}

function joinOutput(results) {
    return (results || []).filter((r) => r.output && r.output.trim()).map((r) => `> ${r.cmd}\n${r.output}`).join('\n').slice(0, 8000);
}

/** Setelah sukses: tautkan pelanggan (provision) / perbarui onu_sn (swap/clone/migrate). */
async function postAction(olt, action, params) {
    const { dbRun } = db();
    if (action === 'provision' && params.customerId) {
        const o = G.onuAddress(`${String(params.pon).replace(/^gpon-olt_/, '')}:${params.onuId}`);
        await dbRun(`UPDATE customers SET olt_id = ?, onu_sn = ?, olt_shelf = ?, olt_slot = ?, olt_pon = ?, onu_index = ? WHERE id = ?`,
            [olt.id, String(params.sn).toUpperCase(), o.shelf, o.slot, o.port, o.onu, Number(params.customerId)]);
        return { linkedCustomer: Number(params.customerId) };
    }
    if (action === 'onu.swap-sn' && params.newSn) {
        const o = G.onuAddress(params.onu);
        const r = await dbRun(`UPDATE customers SET onu_sn = ? WHERE olt_id = ? AND (onu_index = ? OR (? <> '' AND UPPER(onu_sn) = UPPER(?)))`,
            [String(params.newSn).toUpperCase(), olt.id, o.onu, params.oldSn || '', params.oldSn || '']);
        return { updatedCustomers: r.changes };
    }
    if ((action === 'onu.clone' || action === 'onu.migrate') && params.customerId) {
        const o = G.onuAddress(`${String(params.targetPon).replace(/^gpon-olt_/, '')}:${params.targetOnuId}`);
        await dbRun('UPDATE customers SET olt_id = ?, onu_sn = ?, olt_shelf = ?, olt_slot = ?, olt_pon = ?, onu_index = ? WHERE id = ?',
            [olt.id, String(params.sn).toUpperCase(), o.shelf, o.slot, o.port, o.onu, Number(params.customerId)]);
        return { linkedCustomer: Number(params.customerId) };
    }
    return null;
}

// ------------------------------------------------------------------ console

async function consoleExec(oltId, command, { admin } = {}) {
    const olt = await getOlt(oltId);
    const cmd = G.assertSafeArg(command, 'Perintah', { maxLen: 200 });
    const why = G.blockedReason(cmd);
    const t0 = Date.now();
    if (why) {
        await audit({ admin, olt, action: 'console', target: 'console', commands: cmd, status: 'blocked', error: `Diblokir: ${why}` });
        throw Object.assign(new G.ZteCliError(`Perintah diblokir: ${why}`), { status: 403 });
    }
    const readOnly = G.isReadOnlyCommand(cmd);
    if (!readOnly && !writeEnabled()) {
        await audit({ admin, olt, action: 'console', target: 'console', commands: cmd, status: 'blocked', error: 'Mode baca saja' });
        throw Object.assign(new G.ZteCliError('Console hanya menerima perintah show/ping/traceroute saat mode baca saja'), { status: 403 });
    }
    if (!readOnly && /^\s*(configure|conf\s)/i.test(cmd)) {
        throw Object.assign(new G.ZteCliError('Masuk mode konfigurasi tidak didukung di console; gunakan aksi berpratinjau di tab terkait'), { status: 400 });
    }
    try {
        const r = await manager.run(olt, [{ cmd, timeoutMs: 120000 }], { stopOnError: false });
        const x = r.results[0];
        const output = G.maskSecrets(x.output);
        if (!readOnly) await markUnsaved(olt.id, admin?.username);
        await audit({ admin, olt, action: readOnly ? 'console.show' : 'console.exec', target: 'console', commands: cmd, status: x.error ? 'failed' : 'success', output, error: x.error ? x.error.message : null, durationMs: Date.now() - t0 });
        return { output, error: x.error, empty: x.empty, hostname: r.hostname };
    } catch (e) {
        await audit({ admin, olt, action: 'console', target: 'console', commands: cmd, status: 'failed', error: e.message, durationMs: Date.now() - t0 });
        throw e;
    }
}


// ------------------------------------------------------------------ template provisioning
// Template = nilai bawaan wizard (mode, profil, VLAN, strategi ONU ID). Admin cukup pilih
// template lalu isi pelanggan. Template TIDAK menyimpan password/rahasia apa pun.

const TEMPLATE_FIELDS = ['mode', 'onuType', 'tcont', 'trafficUp', 'trafficDown', 'vlan', 'vlanProfile', 'ensureVlanProfile', 'webRemote', 'idStrategy', 'bridgeTarget', 'bridgePorts', 'dualVlan', 'dualTarget', 'namePrefix'];
const DEFAULT_TEMPLATE = {
    name: 'PPPoE VLAN 200 (standar)',
    params: { mode: 'pppoe', onuType: 'XPON', tcont: '1G', trafficUp: '1G', trafficDown: '1G', vlan: 200, vlanProfile: '200', ensureVlanProfile: false, webRemote: true, idStrategy: 'last' }
};

function cleanTemplateParams(p = {}) {
    const out = {};
    const mode = String(p.mode || 'pppoe');
    if (!['pppoe', 'bridge', 'dhcp', 'static', 'dual'].includes(mode)) throw Object.assign(new G.ZteCliError('Mode layanan tidak dikenal'), { status: 400 });
    out.mode = mode;
    for (const k of ['onuType', 'tcont', 'trafficUp', 'trafficDown', 'vlanProfile', 'bridgeTarget', 'bridgePorts', 'dualTarget', 'namePrefix']) {
        if (p[k] === undefined || p[k] === null || p[k] === '') continue;
        G.assertSafeArg(String(p[k]), k, { maxLen: 64 });
        out[k] = String(p[k]).trim();
    }
    if (p.vlan !== undefined && p.vlan !== '') out.vlan = G.vlanId(p.vlan);
    if (p.dualVlan !== undefined && p.dualVlan !== '') out.dualVlan = G.vlanId(p.dualVlan);
    out.ensureVlanProfile = p.ensureVlanProfile === true || p.ensureVlanProfile === 'true' || p.ensureVlanProfile === 'on';
    out.webRemote = p.webRemote === true || p.webRemote === 'true' || p.webRemote === 'on';
    out.idStrategy = p.idStrategy === 'gap' ? 'gap' : 'last';
    return Object.fromEntries(Object.entries(out).filter(([k]) => TEMPLATE_FIELDS.includes(k)));
}

function rowToTemplate(r) {
    let params = {};
    try { params = JSON.parse(r.params || '{}'); } catch (_) { params = {}; }
    return { id: r.id, name: r.name, oltId: r.olt_id, isDefault: !!r.is_default, params, createdBy: r.created_by, updatedAt: r.updated_at };
}

async function listTemplates(oltId) {
    await ensureSchema();
    const { dbAll, dbGet, dbRun } = db();
    const any = await dbGet('SELECT COUNT(*) AS n FROM zte_provision_templates');
    if (!any || !any.n) {
        await dbRun('INSERT INTO zte_provision_templates (name, olt_id, is_default, params, created_by) VALUES (?, NULL, 1, ?, ?)',
            [DEFAULT_TEMPLATE.name, JSON.stringify(DEFAULT_TEMPLATE.params), 'sistem']);
    }
    const rows = await dbAll('SELECT * FROM zte_provision_templates WHERE olt_id IS NULL OR olt_id = ? ORDER BY is_default DESC, name', [Number(oltId) || 0]);
    return rows.map(rowToTemplate);
}

async function saveTemplate(oltId, body = {}, admin = null) {
    await ensureSchema();
    const { dbRun, dbGet } = db();
    const name = String(body.name || '').trim();
    if (!name || name.length > 60) throw Object.assign(new G.ZteCliError('Nama template wajib (maks 60 karakter)'), { status: 400 });
    G.assertSafeArg(name, 'Nama template', { maxLen: 60 });
    const params = JSON.stringify(cleanTemplateParams(body.params || {}));
    const scope = body.allOlts === false || body.allOlts === 'false' ? Number(oltId) || null : null;
    const isDefault = body.isDefault ? 1 : 0;
    const by = admin && admin.username ? admin.username : null;
    if (isDefault) await dbRun('UPDATE zte_provision_templates SET is_default = 0');
    let id = Number(body.id) || null;
    if (id) {
        const ex = await dbGet('SELECT id FROM zte_provision_templates WHERE id = ?', [id]);
        if (!ex) throw Object.assign(new G.ZteCliError('Template tidak ditemukan'), { status: 404 });
        await dbRun("UPDATE zte_provision_templates SET name = ?, olt_id = ?, is_default = ?, params = ?, updated_at = datetime('now','localtime') WHERE id = ?", [name, scope, isDefault, params, id]);
    } else {
        id = (await dbRun('INSERT INTO zte_provision_templates (name, olt_id, is_default, params, created_by) VALUES (?, ?, ?, ?, ?)', [name, scope, isDefault, params, by])).lastID;
    }
    return rowToTemplate(await dbGet('SELECT * FROM zte_provision_templates WHERE id = ?', [id]));
}

async function deleteTemplate(id) {
    await ensureSchema();
    const { dbRun, dbGet } = db();
    const n = await dbGet('SELECT COUNT(*) AS n FROM zte_provision_templates');
    if (n && n.n <= 1) throw Object.assign(new G.ZteCliError('Minimal harus ada satu template'), { status: 400 });
    const r = await dbRun('DELETE FROM zte_provision_templates WHERE id = ?', [Number(id)]);
    if (!r.changes) throw Object.assign(new G.ZteCliError('Template tidak ditemukan'), { status: 404 });
    return { deleted: Number(id) };
}

module.exports = {
    ZteTelnetSessionManager,
    ZteTelnetSession,
    ZteCliError: G.ZteCliError,
    manager,
    guard: G,
    parsers: P,
    scripts: S,
    ACTIONS,
    ensureSchema,
    audit,
    markUnsaved,
    markSaved,
    getState,
    writeEnabled,
    planHash,
    listZteOlts,
    getOlt,
    header,
    chassis,
    uplinks,
    ponPorts,
    profiles,
    uncfg,
    nextFreeId,
    explorer,
    onuDiagnostics,
    opticalPon,
    opticalSummary,
    nameCandidates,
    deadCandidates,
    searchCustomers,
    customerSecret,
    snapshot,
    listSnapshots,
    getSnapshot,
    diffSnapshots,
    listAudit,
    dryRun,
    execute,
    consoleExec,
    startJob,
    listTemplates,
    saveTemplate,
    deleteTemplate,
    getJob,
    _cache: cache
};
