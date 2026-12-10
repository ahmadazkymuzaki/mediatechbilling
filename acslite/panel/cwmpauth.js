/**
 * Autentikasi CWMP (ONU -> ACS), dipakai gerbang (cwmp-gate.js) dan panel.
 * Mode per perangkat > model > vendor > bawaan:
 *   terbuka : tidak meminta autentikasi (bawaan; perilaku lama)
 *   amati   : meminta Basic untuk melihat apa yang dikirim ONU; perangkat tetap diterima
 *   wajib   : hanya kredensial terverifikasi
 * Password tidak pernah disimpan polos dan tidak pernah dicatat. Database terpisah dari akun panel.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const SCOPES = ['device', 'model', 'vendor', 'default'];
const MODES = ['terbuka', 'amati', 'wajib'];
const REALM = 'Basic realm="ACS Lite", charset="UTF-8"';
const HOUR = 3600 * 1000;

const norm = v => String(v == null ? '' : v).trim().toLowerCase();
const keysFor = d => [['device', norm(d.sn)], ['model', norm(d.model)], ['vendor', norm(d.vendor)], ['default', '']].filter(([s, k]) => k || s === 'default');
const scrypt = (password, salt) => new Promise((ok, fail) => crypto.scrypt(password, salt, 32, (e, k) => e ? fail(e) : ok(k)));

function parseBasic(header) {
    const m = /^Basic\s+([A-Za-z0-9+/=]{1,600})\s*$/i.exec(header || '');
    if (!m) return null;
    const text = Buffer.from(m[1], 'base64').toString('utf8'), i = text.indexOf(':');
    if (i < 0) return null;
    return { username: text.slice(0, i).slice(0, 128), password: text.slice(i + 1).slice(0, 256) };
}

// Identitas perangkat dari pesan Inform. ambiguous = bisa dibaca beda oleh pihak lain (ditolak bila ada mode wajib)
function parseInform(body) {
    const informs = body.match(/<(?:[\w.-]+:)?Inform[\s/>]/g);
    if (!informs) return null;
    const tag = name => {
        const all = [...body.matchAll(new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^<>]*)?>([^<]*)</`, 'g'))];
        const opened = (body.match(new RegExp(`<(?:[\\w.-]+:)?${name}[\\s/>]`, 'g')) || []).length;
        return { value: all.length ? all[0][1].trim() : '', clean: opened <= 1 };
    };
    const sn = tag('SerialNumber'), model = tag('ProductClass'), vendor = tag('Manufacturer'), oui = tag('OUI');
    const ambiguous = informs.length !== 1 || body.includes('<!') || ![sn, model, vendor].every(x => x.clean) || /[&\u0000-\u001f]/.test(sn.value) || !sn.value || sn.value.length > 100;
    return { sn: sn.value.slice(0, 100), model: model.value.slice(0, 100), vendor: vendor.value.slice(0, 100), oui: oui.value.slice(0, 12), ambiguous };
}

function store(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS rules (scope TEXT NOT NULL, key TEXT NOT NULL, mode TEXT NOT NULL, label TEXT, updated_by TEXT, updated_at TEXT, PRIMARY KEY (scope, key));
        CREATE TABLE IF NOT EXISTS creds (scope TEXT NOT NULL, key TEXT NOT NULL, username TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, label TEXT, source TEXT, updated_at TEXT, PRIMARY KEY (scope, key));
        CREATE TABLE IF NOT EXISTS seen (sn TEXT PRIMARY KEY, vendor TEXT, model TEXT, auth TEXT NOT NULL, username TEXT, result TEXT NOT NULL, at TEXT NOT NULL, asked_at INTEGER, candidate_salt TEXT, candidate_hash TEXT);
        CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, sn TEXT, model TEXT, ip TEXT, mode TEXT, result TEXT NOT NULL, username TEXT);
        CREATE INDEX IF NOT EXISTS idx_events_sn ON events(sn, id);
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    `);
    const now = () => new Date().toISOString();
    const rows = (sql, ...p) => db.prepare(sql).all(...p).map(r => ({ ...r }));
    const row = (sql, ...p) => { const r = db.prepare(sql).get(...p); return r ? { ...r } : null; };
    const run = (sql, ...p) => db.prepare(sql).run(...p);
    const failures = new Map(), verified = new Map();

    const first = (table, d) => { for (const [scope, key] of keysFor(d)) { const r = row(`SELECT * FROM ${table} WHERE scope = ? AND key = ?`, scope, key); if (r) return r; } return null; };
    const modeFor = d => (first('rules', d) || { mode: 'terbuka' }).mode;
    const credFor = d => first('creds', d);
    const active = () => !!row("SELECT 1 AS x FROM rules WHERE mode <> 'terbuka' LIMIT 1");
    const enforced = () => !!row("SELECT 1 AS x FROM rules WHERE mode = 'wajib' LIMIT 1");

    async function matches(cred, given) {
        if (!cred || !given || given.username !== cred.username) return false;
        const memo = crypto.createHash('sha256').update(cred.salt + cred.hash + '\0' + given.password).digest('hex');
        if (verified.get(memo) > Date.now()) return true; // ratusan Inform tidak perlu menghitung scrypt berulang
        const ok = crypto.timingSafeEqual(await scrypt(given.password, cred.salt), Buffer.from(cred.hash, 'hex'));
        if (ok) { if (verified.size > 5000) verified.clear(); verified.set(memo, Date.now() + HOUR); }
        return ok;
    }

    function log(d, ip, mode, result, username) {
        const since = new Date(Date.now() - HOUR).toISOString();
        // kejadian yang sama dalam satu jam cukup sekali
        if (row('SELECT 1 AS x FROM events WHERE sn = ? AND result = ? AND IFNULL(username, \'\') = ? AND at > ? LIMIT 1', d.sn, result, username || '', since)) return;
        run('INSERT INTO events (at, sn, model, ip, mode, result, username) VALUES (?, ?, ?, ?, ?, ?, ?)', now(), d.sn, d.model, ip, mode, result, username || null);
        run('DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - 5000');
    }

    function note(d, auth, username, result, extra = {}) {
        run(`INSERT INTO seen (sn, vendor, model, auth, username, result, at, asked_at, candidate_salt, candidate_hash) VALUES (?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(sn) DO UPDATE SET vendor = excluded.vendor, model = excluded.model, auth = excluded.auth, username = excluded.username, result = excluded.result, at = excluded.at,
             asked_at = COALESCE(excluded.asked_at, seen.asked_at), candidate_salt = COALESCE(excluded.candidate_salt, seen.candidate_salt), candidate_hash = COALESCE(excluded.candidate_hash, seen.candidate_hash)`,
        d.sn, d.vendor, d.model, auth, username || null, result, now(), extra.askedAt || null, extra.salt || null, extra.hash || null);
    }

    const blocked = key => { const f = failures.get(key); return !!f && f.until > Date.now() && f.count >= 10; };
    function fail(key) {
        const f = failures.get(key);
        if (!f || f.until <= Date.now()) { if (failures.size > 5000) failures.clear(); failures.set(key, { count: 1, until: Date.now() + 10 * 60 * 1000 }); } else f.count++;
    }

    /** Keputusan untuk satu Inform. { ok } atau { ok: false, status } */
    async function decide(d, header, ip) {
        const mode = modeFor(d);
        if (mode === 'terbuka') return { ok: true, mode };
        const given = parseBasic(header);
        const kind = given ? 'basic' : header ? header.split(' ')[0].slice(0, 20).toLowerCase() : 'none';

        if (mode === 'amati') {
            const old = row('SELECT * FROM seen WHERE sn = ?', d.sn);
            if (given) {
                const cred = credFor(d);
                const result = !cred ? 'diamati' : await matches(cred, given) ? 'cocok' : 'tidak cocok';
                const same = old && old.candidate_hash && old.username === given.username && crypto.timingSafeEqual(await scrypt(given.password, old.candidate_salt), Buffer.from(old.candidate_hash, 'hex'));
                const salt = same ? null : crypto.randomBytes(16).toString('hex');
                note(d, kind, given.username, result, salt ? { salt, hash: (await scrypt(given.password, salt)).toString('hex') } : {});
                log(d, ip, mode, result, given.username);
                return { ok: true, mode };
            }
            // sudah pernah diminta dan tidak mengirim apa pun: jangan diganggu lagi selama sehari
            if (header || (old && old.asked_at && Date.now() - old.asked_at < 24 * HOUR)) {
                note(d, kind, null, 'tanpa kredensial');
                log(d, ip, mode, 'tanpa kredensial');
                return { ok: true, mode };
            }
            note(d, kind, null, 'diminta', { askedAt: Date.now() });
            return { ok: false, mode, status: 401 };
        }

        if (blocked('sn:' + norm(d.sn)) || blocked('ip:' + ip)) { log(d, ip, mode, 'diblokir sementara', given && given.username); return { ok: false, mode, status: 429 }; }
        if (!header) return { ok: false, mode, status: 401 }; // tantangan pertama, belum dihitung gagal
        const ok = !!given && await matches(credFor(d), given);
        note(d, kind, given && given.username, ok ? 'berhasil' : 'gagal');
        log(d, ip, mode, ok ? 'berhasil' : 'gagal', given && given.username);
        if (!ok) { fail('sn:' + norm(d.sn)); fail('ip:' + ip); return { ok: false, mode, status: 401 }; }
        return { ok: true, mode };
    }

    function checkScope(scope, key) {
        if (!SCOPES.includes(scope)) throw new Error('Cakupan tidak dikenal.');
        const k = scope === 'default' ? '' : norm(key);
        if (scope !== 'default' && (!k || k.length > 100)) throw new Error('Isi serial, model, atau vendor.');
        return k;
    }
    async function saveCred(scope, key, username, password, source) {
        const k = checkScope(scope, key);
        username = String(username || '');
        password = String(password || '');
        if (!username || username.length > 128 || username.includes(':')) throw new Error('Username 1–128 karakter tanpa titik dua.');
        if (!password || password.length > 256) throw new Error('Password 1–256 karakter.');
        const salt = crypto.randomBytes(16).toString('hex');
        run('INSERT OR REPLACE INTO creds (scope, key, username, salt, hash, label, source, updated_at) VALUES (?,?,?,?,?,?,?,?)',
            scope, k, username, salt, (await scrypt(password, salt)).toString('hex'), String(key || '').trim(), source, now());
    }
    // Menyetujui kredensial yang dikirim ONU saat mode Amati: yang disimpan hanya hash-nya
    function approve(sn, source) {
        const s = row('SELECT * FROM seen WHERE sn = ?', sn);
        if (!s || !s.candidate_hash || !s.username) throw new Error('Perangkat ini belum mengirim kredensial.');
        run('INSERT OR REPLACE INTO creds (scope, key, username, salt, hash, label, source, updated_at) VALUES (?,?,?,?,?,?,?,?)',
            'device', norm(sn), s.username, s.candidate_salt, s.candidate_hash, s.sn, source, now());
        return s.username;
    }
    async function test(scope, key, username, password) {
        const cred = row('SELECT * FROM creds WHERE scope = ? AND key = ?', scope, checkScope(scope, key));
        if (!cred) throw new Error('Belum ada kredensial pada cakupan itu.');
        return matches(cred, { username: String(username || ''), password: String(password || '') });
    }
    /** devices: [{sn, model, vendor}] yang diketahui. "wajib" ditolak bila ada yang akan terkunci. */
    function setRule(scope, key, mode, user, devices = []) {
        const k = checkScope(scope, key);
        if (!MODES.includes(mode)) throw new Error('Mode tidak dikenal.');
        if (mode === 'wajib' && !row('SELECT 1 AS x FROM creds WHERE scope = ? AND key = ?', scope, k)) {
            const hit = devices.filter(d => scope === 'default' || keysFor(d).some(([s, v]) => s === scope && v === k));
            const without = hit.filter(d => !credFor(d));
            if (!hit.length || without.length) throw new Error(hit.length ? `${without.length} perangkat dalam cakupan ini belum punya kredensial terverifikasi.` : 'Belum ada kredensial terverifikasi pada cakupan ini.');
        }
        run('INSERT OR REPLACE INTO rules (scope, key, mode, label, updated_by, updated_at) VALUES (?,?,?,?,?,?)', scope, k, mode, String(key || '').trim(), user, now());
    }
    function removeRule(scope, key) { run('DELETE FROM rules WHERE scope = ? AND key = ?', scope, checkScope(scope, key)); }
    function removeCred(scope, key, devices = []) {
        const k = checkScope(scope, key);
        const old = row('SELECT * FROM creds WHERE scope = ? AND key = ?', scope, k);
        if (!old) throw new Error('Kredensial tidak ditemukan.');
        run('DELETE FROM creds WHERE scope = ? AND key = ?', scope, k);
        // jangan sampai perangkat "wajib" kehilangan satu-satunya kredensial
        const locked = devices.filter(d => modeFor(d) === 'wajib' && !credFor(d)).length;
        if (locked || (scope === 'default' && row("SELECT 1 AS x FROM rules WHERE scope = 'default' AND mode = 'wajib'"))) {
            run('INSERT INTO creds (scope, key, username, salt, hash, label, source, updated_at) VALUES (?,?,?,?,?,?,?,?)', old.scope, old.key, old.username, old.salt, old.hash, old.label, old.source, old.updated_at);
            throw new Error('Masih dipakai mode "wajib". Ubah modenya dulu.');
        }
    }

    const overview = () => ({
        rules: rows('SELECT scope, key, label, mode, updated_by, updated_at FROM rules ORDER BY scope, key'),
        creds: rows('SELECT scope, key, label, username, source, updated_at FROM creds ORDER BY scope, key'),
        seen: rows('SELECT sn, vendor, model, auth, username, result, at, candidate_hash IS NOT NULL AS candidate FROM seen ORDER BY at DESC LIMIT 500'),
        events: rows('SELECT at, sn, model, ip, mode, result, username FROM events ORDER BY id DESC LIMIT 100'),
        gateAt: (row("SELECT value FROM meta WHERE key = 'gate'") || {}).value || null
    });
    const heartbeat = () => run("INSERT OR REPLACE INTO meta (key, value) VALUES ('gate', ?)", now());

    return { active, enforced, modeFor, decide, saveCred, approve, test, setRule, removeRule, removeCred, overview, heartbeat, close: () => db.close() };
}

module.exports = { store, parseInform, parseBasic, REALM, MODES, SCOPES };
