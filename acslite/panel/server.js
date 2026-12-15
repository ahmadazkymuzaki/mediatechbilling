/**
 * ACS Panel — manajemen ringan di atas acslite (tanpa dependensi, Node 18+).
 *   node server.js add-admin   -> buat / reset akun admin
 *   node server.js 2fa <user>  -> buat / ganti kunci 2FA
 *   node server.js             -> jalankan di http://localhost:7548/
 *   node server.js init-env    -> buat file .env berisi API key (dibaca dari WSL)
 * Butuh Node 22.13+ (SQLite bawaan). Konfigurasi dibaca dari .env di folder ini.
 * Browser hanya berbicara dengan panel ini; API key dan password perangkat tidak pernah dikirim ke browser.
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const vp = require('./vparams');
const reg = require('./registry');

const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE); // variabel yang sudah ada tidak ditimpa

const DATA = process.env.PANEL_DATA || path.join(__dirname, 'data');
const PUBLIC = path.join(__dirname, 'public');
const PORT = parseInt(process.env.PANEL_PORT, 10) || 7548;
const UPSTREAM = process.env.ACS_UPSTREAM || 'http://localhost:7547';
// Nama domain tambahan yang diakses lewat reverse proxy HTTPS (dipisah koma)
const EXTRA_HOSTS = String(process.env.PANEL_HOSTS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
const secureFlag = req => EXTRA_HOSTS.includes(req.headers.host) ? '; Secure' : '';
const IDLE_MS = 15 * 60 * 1000;
const MAX_SESSION_MS = 12 * 60 * 60 * 1000; // wajib masuk ulang walau terus aktif
const ROLES = { viewer: 1, operator: 2, admin: 3 };
const MAX_APPLY = 20;
const IGD = 'InternetGatewayDevice.';
const PORT_MAP = {
    LAN1: IGD + 'LANDevice.1.LANEthernetInterfaceConfig.1',
    LAN2: IGD + 'LANDevice.1.LANEthernetInterfaceConfig.2',
    LAN3: IGD + 'LANDevice.1.LANEthernetInterfaceConfig.3',
    LAN4: IGD + 'LANDevice.1.LANEthernetInterfaceConfig.4',
    SSID1: IGD + 'LANDevice.1.WLANConfiguration.1',
    SSID2: IGD + 'LANDevice.1.WLANConfiguration.2',
    SSID3: IGD + 'LANDevice.1.WLANConfiguration.3',
    SSID4: IGD + 'LANDevice.1.WLANConfiguration.4'
};
const portPaths = list => [...new Set(list.map(x => String(x || '').toUpperCase()))].filter(x => PORT_MAP[x]).map(x => PORT_MAP[x]);
const PON = IGD + 'WANDevice.1.X_CT-COM_EponInterfaceConfig.';
const WLAN = IGD + 'LANDevice.1.WLANConfiguration.1.';
const { SECRET } = vp;
// Parameter yang tidak boleh diubah lewat template: bisa memutus modem dari ACS atau membuka akses
const FORBIDDEN = /ManagementServer\.(URL|Username|Password|ConnectionRequest|STUN|UpgradesManaged|PeriodicInformEnable)/i;
const MASK = '••••••••';

/* ---------- penyimpanan (SQLite bawaan Node) ---------- */
fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'panel.db'));
db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, role TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, createdAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS templates (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT NOT NULL, user TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, detail TEXT NOT NULL);
`);
for (const col of ['totp TEXT', 'totp_last INTEGER NOT NULL DEFAULT 0']) {
    if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === col.split(' ')[0])) db.exec('ALTER TABLE users ADD COLUMN ' + col);
}
try { fs.chmodSync(path.join(DATA, 'panel.db'), 0o600); } catch { /* Windows */ }
const cat = reg.store(db);

function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
}
const users = () => db.prepare('SELECT * FROM users ORDER BY createdAt').all().map(r => ({ ...r }));
function saveUsers(list) {
    transaction(() => {
        db.exec('DELETE FROM users');
        const q = db.prepare('INSERT INTO users (id, username, role, salt, hash, createdAt, totp, totp_last) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        for (const u of list) q.run(u.id, u.username, u.role, u.salt, u.hash, u.createdAt, u.totp || null, u.totp_last || 0);
    });
}
const templates = () => db.prepare('SELECT data FROM templates ORDER BY rowid').all().map(r => JSON.parse(r.data));
function saveTemplates(list) {
    transaction(() => {
        db.exec('DELETE FROM templates');
        const q = db.prepare('INSERT INTO templates (id, data) VALUES (?, ?)');
        for (const t of list) q.run(t.id, JSON.stringify(t));
    });
}
// Parameter virtual: bawaan dipakai selama admin belum mengubahnya
const vparamRow = () => db.prepare("SELECT value FROM settings WHERE key = 'vparams'").get();
const vparams = () => { const r = vparamRow(); return r ? JSON.parse(r.value) : vp.DEFAULTS; };
const saveVparams = list => db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('vparams', ?)").run(JSON.stringify(list));
const resetVparams = () => db.prepare("DELETE FROM settings WHERE key = 'vparams'").run();
const insertAudit = db.prepare('INSERT INTO audit (t, user, action, target, detail) VALUES (?, ?, ?, ?, ?)');
function audit(user, action, target, detail) {
    insertAudit.run(new Date().toISOString(), user, action, target || '', detail || '');
}
const readAudit = limit => db.prepare('SELECT t, user, action, target, detail FROM audit ORDER BY id DESC LIMIT ?').all(limit).map(r => ({ ...r }));

// Pindahkan data format lama (file JSON) sekali saja; file lama diganti nama, tidak dihapus
function importJson() {
    const take = (name, empty, apply) => {
        const file = path.join(DATA, name);
        if (!fs.existsSync(file) || !empty) return;
        apply(fs.readFileSync(file, 'utf8'));
        fs.renameSync(file, file + '.imported');
        console.log('Dipindahkan ke SQLite:', name);
    };
    take('users.json', !users().length, text => saveUsers(JSON.parse(text)));
    take('templates.json', !templates().length, text => saveTemplates(JSON.parse(text)));
    take('audit.jsonl', !readAudit(1).length, text => transaction(() => {
        for (const line of text.split('\n').filter(Boolean)) {
            const a = JSON.parse(line);
            insertAudit.run(a.t, a.user, a.action, a.target || '', a.detail || '');
        }
    }));
}
importJson();

/* ---------- pengguna ---------- */
const scrypt = (pw, salt) => crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 64).toString('hex');
function newSecret(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    return { salt, hash: scrypt(password, salt) };
}
/* ---------- 2FA (TOTP, RFC 6238): wajib bila panel diakses lewat IP/domain ---------- */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const newTotp = () => Array.from(crypto.randomBytes(32), b => B32[b & 31]).join('');
function totpAt(secret, step) {
    const bits = [...secret].map(c => B32.indexOf(c).toString(2).padStart(5, '0')).join('');
    const key = Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)));
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(step));
    const mac = crypto.createHmac('sha1', key).update(msg).digest();
    return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
}
// langkah waktu yang cocok (toleransi 30 detik); kode yang sudah dipakai tidak berlaku lagi
function totpStep(u, code) {
    const now = Math.floor(Date.now() / 30000);
    return [now - 1, now, now + 1].find(s => s > (u.totp_last || 0) && crypto.timingSafeEqual(sha(code), sha(totpAt(u.totp, s)))) || 0;
}
const publicUser = u => ({ id: u.id, username: u.username, role: u.role, createdAt: u.createdAt });

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const need = (cond, message, status = 400) => { if (!cond) throw new HttpError(status, message); };
const checkUsername = n => need(/^[a-zA-Z0-9._-]{3,32}$/.test(n || ''), 'Username 3–32 karakter: huruf, angka, titik, garis.');
const checkPassword = p => need(typeof p === 'string' && p.length >= 10 && p.length <= 128, 'Password minimal 10 karakter.');

// Akun dari gerbang login lama (acslite/users.json) dipakai sebagai admin pertama
function importOldUser() {
    if (users().length) return;
    const old = path.join(__dirname, '..', 'users.json');
    if (process.env.PANEL_DATA || !fs.existsSync(old)) return;
    const u = JSON.parse(fs.readFileSync(old, 'utf8'));
    saveUsers([{ id: crypto.randomUUID(), username: u.username, role: 'admin', salt: u.salt, hash: u.hash, createdAt: new Date().toISOString() }]);
    console.log('Akun lama diimpor sebagai admin:', u.username);
}

/* ---------- acslite ---------- */
let apiKey = process.env.ACS_API_KEY || '';
function loadApiKey() {
    if (apiKey) return;
    const line = execFileSync('wsl.exe', ['-d', process.env.ACS_WSL_DISTRO || 'kali-linux', '-u', 'root', '--exec', 'grep', '^API_KEY=', '/opt/acs/.env']).toString().trim();
    apiKey = line.slice('API_KEY='.length);
}
async function acs(p, options = {}) {
    let res;
    try {
        res = await fetch(UPSTREAM + '/api' + p, { ...options, signal: AbortSignal.timeout(15000), headers: { 'X-API-Key': apiKey, ...(options.body ? { 'Content-Type': 'application/json' } : {}) } });
    } catch (e) { throw new HttpError(502, 'acslite tidak bisa dihubungi.'); }
    if (!res.ok) throw new HttpError(502, 'acslite menjawab ' + res.status + '.');
    return res;
}
const task = (sn, name, payload) => acs('/tasks?sn=' + encodeURIComponent(sn), { method: 'POST', body: JSON.stringify({ name, payload }) });
// Permintaan sambung langsung boleh ditolak modem; task tetap dijalankan pada laporan berikutnya
const kick = sn => acs('/refresh?sn=' + encodeURIComponent(sn), { method: 'POST' }).then(() => true, () => false);

const CACHE_MS = parseInt(process.env.PANEL_CACHE_MS, 10) || 15000;
let cache = { at: 0, data: [] }, inflight = null;
async function allDevices(fresh) {
    if (!fresh && Date.now() - cache.at < CACHE_MS && cache.data.length) return cache.data;
    if (!fresh && inflight) return inflight;
    const job = (async () => {
        const data = [];
        for (let page = 1; page <= 20; page++) {
            const r = await (await acs(`/devices?page=${page}&per_page=500`)).json();
            const rows = r.data || [];
            data.push(...rows);
            if (!r.meta || page >= r.meta.total_pages || !rows.length) break;
        }
        cache = { at: Date.now(), data };
        return data;
    })();
    inflight = job;
    try { return await job; } finally { if (inflight === job) inflight = null; }
}
async function findDevice(sn) {
    try {
        const res = await fetch(UPSTREAM + '/api/devices/' + encodeURIComponent(sn), { signal: AbortSignal.timeout(10000), headers: { 'X-API-Key': apiKey } });
        if (res.ok) {
            const d = await res.json();
            if (d && d.serial_number) return d;
        }
    } catch { /* fallback untuk binari lama */ }
    const d = (await allDevices(true)).find(x => x.serial_number === sn);
    need(d, 'Perangkat tidak ditemukan.', 404);
    return d;
}

const params = d => d.parameters || {};
function firstOf(d, services, field) {
    for (const s of Object.values(d[services] || {})) {
        const v = s[field] && params(d)[s[field]];
        if (v && v !== '0.0.0.0') return v;
    }
    return '';
}
const dbm = raw => raw > 0 ? Number((10 * Math.log10(raw / 10000)).toFixed(2)) : null; // CT-COM: satuan 0,1 uW
function rxOf(d) {
    const p = d.rx_power_path || '';
    if (p.includes('X_CT-COM')) { const v = dbm(parseFloat(params(d)[p])); if (v !== null) return v; }
    const n = parseFloat(d.rx_power);
    return isNaN(n) || n === 0 ? null : n;
}
const keyMemo = new WeakMap(), wanMemo = new WeakMap();
const keysOf = d => keyMemo.get(d) || keyMemo.set(d, Object.keys(params(d)).sort()).get(d);
// {wan:...} pada parameter virtual -> path nyata di perangkat ini
function virtualPath(d, wans, pth) {
    const m = pth.match(/^\{wan:(route|internet|bridge|tr069)\}(.+)$/);
    if (!m) return pth;
    const w = pickWan(wans, m[1]);
    return w ? w.id + m[2] : null;
}
/* ---------- katalog: vendor, model, registry parameter ---------- */
let contexts = new Map(), secretRules = null, snapDirty = false;
const catalogChanged = () => { contexts = new Map(); secretRules = null; snapDirty = true; };
// vendor, model, dan parameter yang berlaku untuk satu perangkat (dihitung sekali per firmware)
function contextOf(d) {
    const id = reg.identify(d), key = id.signature + '|' + id.oui;
    let c = contexts.get(key);
    if (!c) {
        const vendors = cat.vendors(), model = reg.matchModel(cat.models(), id), vendor = reg.matchVendor(vendors, id, model);
        const list = reg.effective(cat.params(), vendor.id, model && model.id);
        contexts.set(key, c = { model, vendor, params: list });
    }
    return { ...c, id };
}
// Rahasia = nama path yang jelas rahasia, atau ditandai sensitif oleh admin di registry
function secretPath(pth) {
    if (SECRET.test(pth)) return true;
    secretRules = secretRules || cat.params().filter(p => p.sensitive).flatMap(p => p.paths.map(reg.profileRegex));
    return secretRules.some(re => re.test(reg.generalize(pth)));
}
function virtualValues(d, list) {
    const p = params(d), keys = keysOf(d), wans = wanList(d), own = contextOf(d).params.filter(x => !x.builtin);
    return list.map(v => {
        // path khusus vendor/model dari registry dicoba lebih dulu
        const hit = own.find(x => x.key === v.key);
        const paths = hit ? [...hit.paths, ...v.paths].filter(x => v.secret || (!hit.sensitive && !SECRET.test(x))) : v.paths;
        const secret = v.secret || paths.some(secretPath);
        return { ...v, secret, value: vp.evaluate({ ...v, paths }, p, keys, pth => virtualPath(d, wans, pth)) };
    });
}
// Status setiap parameter registry pada satu perangkat
function features(d) {
    const p = params(d), keys = keysOf(d), wans = wanList(d), ctx = contextOf(d), profile = cat.profile(ctx.id.signature);
    return ctx.params.map(x => {
        const r = reg.evaluate(x, d, keys, pth => virtualPath(d, wans, pth), profile);
        const sensitive = x.sensitive || (!!r.path && secretPath(r.path));
        const writable = x.access === 'rw' && r.status === 'supported' && !reg.FORBIDDEN.test(r.path) && (x.builtin || !!x.testedAt);
        return {
            id: x.id, key: x.key, label: x.label, category: x.category, type: x.type, access: x.access, level: reg.levelOf(x), custom: !x.builtin,
            sensitive, writable, tested: x.builtin || !!x.testedAt, rules: x.rules, status: r.status, path: r.path,
            has: r.value !== null, value: sensitive ? null : r.value, raw: sensitive ? null : r.raw
        };
    });
}

// Path SSID/password WiFi. Sebagian modem tidak masuk ringkasan wifi_services mesin ACS,
// padahal parameternya ada (dipakai halaman perangkat), jadi dicari juga di sana.
function wifiPaths(d) {
    const w = Object.values(d.wifi_services || {}).find(x => x.ssid_path);
    if (w && w.password_path) return w;
    const list = features(d);
    const found = key => (list.find(f => f.key === key && f.writable) || {}).path || '';
    const ssidPath = w ? w.ssid_path : found('ssid');
    if (!ssidPath) return null;
    const pass = found('wlan_pass');
    // password harus milik radio yang sama dengan SSID-nya
    return { ssid_path: ssidPath, password_path: pass.startsWith(ssidPath.replace(/SSID$/, '')) ? pass : '' };
}

/* ---------- discovery ---------- */
const SETTLE_MS = parseInt(process.env.PANEL_SETTLE_MS, 10) || 30000; // beri waktu modem menjawab
const GAP_MS = process.env.PANEL_GAP_MS !== undefined ? Number(process.env.PANEL_GAP_MS) : 60000; // jeda antar permintaan per modem
const EXPIRE_MS = 30 * 60 * 1000;
const scans = new Map(), tests = new Map(), lastSent = new Map(), autoTried = new Map();
function limit(sn) {
    need(Date.now() - (lastSent.get(sn) || 0) >= GAP_MS, 'Tunggu sebentar sebelum mengirim permintaan lagi ke modem ini.', 429);
    need(scans.size + tests.size < 10, 'Terlalu banyak pemeriksaan berjalan. Coba lagi sebentar.', 429);
    lastSent.set(sn, Date.now());
}
// Saat WiFi masih tanpa password (BeaconType=None/Basic), isi password saja tidak mengaktifkan WPA2 di modem:
// ikut sertakan BeaconType=11i (dan mode PSK/AES bila parameternya ada di modem dan belum siap).
function wifiSecurityParams(d, passPath) {
    const m = String(passPath || '').match(/^(.*\.WLANConfiguration\.\d+\.)/);
    if (!m) return {};
    const base = m[1], p = params(d), beacon = base + 'BeaconType';
    if (!(beacon in p) || /^(11i|WPA|WPAand11i)$/i.test(String(p[beacon] || '').trim())) return {};
    const out = { [beacon]: '11i' };
    const auth = base + 'IEEE11iAuthenticationMode', enc = base + 'IEEE11iEncryptionModes';
    if (auth in p && !/PSK/i.test(String(p[auth] || ''))) out[auth] = 'PSKAuthentication';
    if (enc in p && (!p[enc] || /^None$/i.test(String(p[enc]).trim()))) out[enc] = 'AESEncryption';
    return out;
}
// nama WiFi (dan BeaconType bila ikut diaktifkan) dibaca balik di sesi yang sama, supaya nilai tersimpan di mesin ACS ikut yang baru
async function setWifi(sn, parameters, ssidPath) {
    await task(sn, 'SetParameterValues', { parameters });
    const names = [];
    if (ssidPath && parameters[ssidPath]) names.push(ssidPath);
    const beacon = Object.keys(parameters).find(k => /\.WLANConfiguration\.\d+\.BeaconType$/.test(k));
    if (beacon) names.push(beacon);
    if (names.length) await task(sn, 'GetParameterValues', { parameter_names: names }).catch(() => {});
}
async function sendRead(d, names) {
    // satu nama per permintaan: nama yang tidak ada di modem tidak menggagalkan yang lain
    for (const name of names) await task(d.serial_number, 'GetParameterValues', { parameter_names: [name] });
    await kick(d.serial_number);
}
async function startScan(d) {
    const sn = d.serial_number;
    need(!scans.has(sn), 'Pemeriksaan parameter untuk modem ini masih berjalan.', 409);
    limit(sn);
    const ctx = contextOf(d), list = reg.branches(ctx.id, ctx.params);
    await sendRead(d, list);
    scans.set(sn, { sentAt: Date.now(), inform: d.last_inform_time, branches: list });
    return list;
}
const answered = (job, d) => d && d.last_inform_time !== job.inform && Date.now() - job.sentAt >= SETTLE_MS;
function settle(devices) {
    for (const [sn, job] of scans) {
        const d = devices.find(x => x.serial_number === sn);
        if (!answered(job, d)) { if (Date.now() - job.sentAt > EXPIRE_MS) scans.delete(sn); continue; }
        scans.delete(sn);
        const names = Object.keys(params(d));
        const found = names.filter(k => job.branches.some(b => k.startsWith(b)));
        const signature = reg.identify(d).signature, old = cat.profile(signature);
        cat.put('profile', {
            id: signature, sn, at: new Date().toISOString(), tests: old ? old.tests : {},
            branches: Object.fromEntries(job.branches.map(b => [b, names.filter(k => k.startsWith(b)).length])),
            paths: [...new Set(found.map(reg.generalize))].slice(0, 5000)
        });
        contexts = new Map();
    }
}
// Hasil uji satu parameter pada satu perangkat sampel
function testResult(param, d) {
    const key = d.serial_number + '|' + param.id, job = tests.get(key);
    const p = params(d), wans = wanList(d), r = reg.evaluate(param, d, Object.keys(p).sort(), pth => virtualPath(d, wans, pth), null);
    const signature = reg.identify(d).signature;
    const remember = (pathList, result) => {
        const old = cat.profile(signature) || { id: signature, sn: d.serial_number, at: new Date().toISOString(), branches: {}, paths: [], tests: {} };
        cat.put('profile', { ...old, tests: { ...old.tests, ...Object.fromEntries(pathList.map(x => [x, result])) } });
    };
    if (r.status === 'supported') {
        tests.delete(key);
        remember(param.paths, 'ok');
        if (!param.builtin && !param.testedAt) { cat.put('param', { ...param, testedAt: new Date().toISOString(), testedOn: d.serial_number }); catalogChanged(); }
        return { state: 'ok', path: r.path, value: param.sensitive || secretPath(r.path) ? MASK : r.raw };
    }
    if (!job) return { state: 'none' };
    if (answered(job, d)) {
        tests.delete(key);
        remember(param.paths, 'fail');
        return { state: 'fail', reason: 'Modem melapor tetapi tidak mengirim nilainya: parameter kemungkinan tidak ada pada model/firmware ini. acslite tidak meneruskan kode kesalahan dari modem.' };
    }
    if (Date.now() - job.sentAt > EXPIRE_MS) { tests.delete(key); return { state: 'fail', reason: 'Modem tidak melapor selama 30 menit.' }; }
    const online = Date.now() - new Date(d.last_inform_time).getTime() < EXPIRE_MS;
    return { state: 'pending', reason: online ? 'Menunggu jawaban modem…' : 'Modem sedang offline; permintaan menunggu laporan berikutnya.' };
}
const scanned = signature => { const p = cat.profile(signature); return !!p && Object.keys(p.branches).length > 0; };
const autoOn = () => !!db.prepare("SELECT 1 FROM settings WHERE key = 'autodiscovery' AND value = '1'").get();
// Latar belakang: paling banyak satu modem per putaran, dan hanya untuk firmware yang belum pernah diperiksa
async function autoDiscover() {
    if (!autoOn() || scans.size) return;
    const devices = await allDevices();
    const d = devices.find(x => {
        const signature = reg.identify(x).signature;
        return Date.now() - new Date(x.last_inform_time).getTime() < EXPIRE_MS && !scanned(signature) && Date.now() - (autoTried.get(signature) || 0) > 24 * 3600 * 1000;
    });
    if (!d) return;
    autoTried.set(reg.identify(d).signature, Date.now());
    await startScan(d);
    audit('(otomatis)', 'discovery parameter', d.serial_number);
}
function thresholds(d) {
    const list = contextOf(d).params, rule = key => (list.find(p => p.key === key) || {}).rules || {};
    const rx = rule('rx_power'), temp = rule('temperature');
    const min = rx.min != null ? rx.min : -27;
    return { rxMin: min, rxMax: rx.max != null ? rx.max : -8, rxWarn: min + 2, temp: temp.max != null ? temp.max : 65 };
}
// Parameter yang gagal diuji pada firmware perangkat ini dan memang tidak terbaca
function failedParams(d) {
    const ctx = contextOf(d), profile = cat.profile(ctx.id.signature);
    const failed = profile ? Object.keys(profile.tests || {}).filter(k => profile.tests[k] === 'fail') : [];
    if (!failed.length) return [];
    const keys = keysOf(d), wans = wanList(d);
    return ctx.params.filter(p => p.paths.some(x => failed.includes(x)) && reg.evaluate(p, d, keys, pth => virtualPath(d, wans, pth), profile).status === 'error').map(p => p.label);
}
function health(d, rx, temp, online) {
    const t = thresholds(d), list = [];
    const add = (category, level, text, value) => list.push({ category, level, text, value });
    if (rx !== null && (rx < t.rxMin || rx > t.rxMax)) add('Redaman', 'bad', `Redaman di luar batas (RX ${rx} dBm)`, rx + ' dBm');
    else if (rx !== null && rx < t.rxWarn) add('Redaman', 'warn', `Redaman mendekati batas (RX ${rx} dBm)`, rx + ' dBm');
    if (temp !== null && temp >= t.temp) add('Suhu', 'warn', `Suhu tinggi (${temp} °C)`, temp + ' °C');
    const broken = failedParams(d);
    if (broken.length) add('Parameter', 'warn', 'Parameter gagal dibaca: ' + broken.join(', '), broken.join(', '));
    if (online) for (const w of wanList(d)) if (/INTERNET/i.test(w.service) && w.status && w.status !== 'Connected') add('WAN', 'bad', `WAN ${w.name || w.kind}: ${w.status}`, w.status);
    return list;
}
// modem yang melapor tiap 12 jam tidak boleh dianggap offline setelah 30 menit: tunggu dua kali jeda lapornya
const INTERVAL = IGD + 'ManagementServer.PeriodicInformInterval';
const intervalOf = d => Math.max(parseInt(params(d)[INTERVAL], 10) || 0, 0);
const offlineAfter = d => Math.max(30 * 60, 2 * intervalOf(d) + 300) * 1000;
function summary(d, columns = vparams().filter(v => v.list)) {
    const rx = rxOf(d), temp = parseFloat(d.temperature) || null;
    const seen = new Date(d.last_inform_time).getFullYear() > 2000; // belum pernah melapor = status tidak diketahui
    const online = seen && Date.now() - new Date(d.last_inform_time).getTime() < offlineAfter(d);
    // sumber PPPoE disamakan dengan kolom daftar perangkat (Kendala dan Dashboard)
    const user = virtualValues(d, vparams().filter(v => v.key === 'pppoe_user' && !v.secret))[0];
    const problems = health(d, rx, temp, online);
    return {
        v: Object.fromEntries(virtualValues(d, columns).filter(x => !x.secret).map(x => [x.key, x.value])),
        sn: d.serial_number, manufacturer: d.manufacturer || '', model: d.product_class || '',
        seen, online, lastInform: seen ? d.last_inform_time : '',
        pppoe: (user && user.value) || firstOf(d, 'wan_services', 'username_path'),
        ip: d.ip_address || firstOf(d, 'wan_services', 'ip_path'),
        ssid: firstOf(d, 'wifi_services', 'ssid_path'),
        rx, temp, problems, attention: problems.length > 0
    };
}
/* ---------- WAN ---------- */
const WAN_RE = /^(InternetGatewayDevice\.WANDevice\.\d+\.WANConnectionDevice\.\d+\.)(WAN(?:PPP|IP)Connection)\.(\d+)\.(.+)$/;
function wanList(d) {
    if (wanMemo.has(d)) return wanMemo.get(d);
    const p = params(d), map = {};
    for (const [k, v] of Object.entries(p)) {
        const m = k.match(WAN_RE);
        if (!m) continue;
        const id = m[1] + m[2] + '.' + m[3] + '.';
        (map[id] = map[id] || { id, link: m[1], kind: m[2] === 'WANPPPConnection' ? 'PPPoE' : 'IP', fields: {} }).fields[m[4]] = v;
    }
    let crHost = '';
    try { crHost = new URL(d.connection_request_url).hostname; } catch { /* belum ada */ }
    const result = Object.values(map).map(w => {
        const f = w.fields, cfg = w.link + 'X_CT-COM_WANEponLinkConfig.';
        const service = f['X_CT-COM_ServiceList'] || '';
        return {
            id: w.id, link: w.link, kind: w.kind, name: f.Name || '', type: f.ConnectionType || '', status: f.ConnectionStatus || '',
            service, username: f.Username || '', ip: f.ExternalIPAddress || '', enable: f.Enable || '', nat: f.NATEnabled || '',
            vlan: p[cfg + 'VLANIDMark'] || '', hasVlan: cfg + 'VLANIDMark' in p,
            management: /TR069/i.test(service) || (!!crHost && f.ExternalIPAddress === crHost)
        };
    }).sort((a, b) => a.id.localeCompare(b.id));
    wanMemo.set(d, result);
    return result;
}
// Apakah mengubah path ini berisiko memutus modem dari ACS? Bila tidak bisa dipastikan, anggap berisiko.
function touchesManagement(d, pth) {
    if (!/\.WANDevice\./.test(pth)) return false;
    const m = pth.match(/^(.*\.WANConnectionDevice\.\d+\.)/);
    if (!m) return false;
    const same = wanList(d).filter(w => w.link === m[1]);
    return !same.length || same.some(w => w.management);
}
// {wan:bridge}Username -> path nyata pada perangkat ini; {wanlink:bridge}... -> level WANConnectionDevice
function resolvePath(d, pth) {
    const m = pth.match(/^\{wan(link)?:(internet|route|bridge)\}(.+)$/);
    if (!m) return pth;
    const w = pickWan(wanList(d), m[2]);
    return w ? (m[1] ? w.link : w.id) + m[3] : null;
}
function pickWan(list, role) {
    const bridged = w => /bridged/i.test(w.type);
    const match = role === 'tr069' ? list.filter(w => w.management)
        : role === 'bridge' ? list.filter(bridged)
            : role === 'route' ? list.filter(w => !bridged(w) && /INTERNET/i.test(w.service))
                : list.filter(w => /INTERNET/i.test(w.service));
    return role === 'tr069' ? match[0] : match.find(x => !x.management) || match[0];
}
// Masalah yang bisa disimpulkan dari data terakhir perangkat
function issuesOf(d) {
    const s = summary(d, []);
    const list = s.online ? s.problems : [{ category: 'Koneksi', level: s.seen ? 'bad' : 'warn', text: s.seen ? 'Offline lebih dari 30 menit' : 'Belum pernah melapor', value: '' }, ...s.problems];
    return list.map(p => ({ sn: s.sn, model: s.model, pppoe: s.pppoe, lastInform: s.lastInform, ...p }));
}

// Hanya klien yang benar-benar aktif (Active=1/true); modem menyimpan lease DHCP lama dengan Active=0
function activeHosts(d) {
    const p = params(d), map = {};
    for (const [k, v] of Object.entries(p)) {
        const m = k.match(/\.Hosts\.Host\.(\d+)\.(HostName|IPAddress|MACAddress|InterfaceType|Active)$/);
        if (m) (map[m[1]] = map[m[1]] || {})[m[2]] = v == null ? '' : String(v);
    }
    const list = Object.values(map).filter(h => h.MACAddress || h.IPAddress);
    const hasActive = list.some(h => h.Active !== undefined && h.Active !== '');
    const filtered = hasActive ? list.filter(h => /^(1|true)$/i.test(h.Active || '')) : list;
    const seen = new Set();
    return filtered.filter(h => {
        const key = (h.MACAddress || h.IPAddress).toUpperCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    }).map(({ HostName, IPAddress, MACAddress, InterfaceType }) => ({
        HostName: HostName || '', IPAddress: IPAddress || '', MACAddress: MACAddress || '', InterfaceType: InterfaceType || ''
    }));
}
function detail(d) {
    const p = params(d);
    const upKey = Object.keys(p).find(k => /WANPPPConnection\.\d+\.Uptime$/.test(k));
    const wan = upKey ? upKey.replace(/Uptime$/, '') : '';
    const hosts = activeHosts(d);
    return {
        ...summary(d),
        // nilai rahasia tidak pernah ikut; hanya penanda ada/tidak
        virtual: virtualValues(d, vparams()).map(v => ({ key: v.key, label: v.label, type: v.type, secret: v.secret, has: v.value !== null, value: v.secret ? null : v.value })),
        oui: d.oui || '',
        hardware: p[IGD + 'DeviceInfo.HardwareVersion'] || '', software: p[IGD + 'DeviceInfo.SoftwareVersion'] || '',
        uptime: p[IGD + 'DeviceInfo.UpTime'] || '',
        pppStatus: wan ? p[wan + 'ConnectionStatus'] || '' : '', pppUptime: wan ? p[wan + 'Uptime'] || '' : '',
        txPower: dbm(parseFloat(p[PON + 'TXPower'])), ponStatus: p[PON + 'Status'] || '',
        channel: p[WLAN + 'Channel'] || '', standard: p[WLAN + 'Standard'] || '', clients: p[WLAN + 'TotalAssociations'] || '',
        hosts, hostCount: hosts.length,
        canWifi: Object.values(d.wifi_services || {}).some(w => w.ssid_path),
        wans: wanList(d),
        ...catalogInfo(d),
        parameters: Object.keys(p).sort().filter(k => !secretPath(k)).map(k => [k, p[k]])
    };
}

function catalogInfo(d) {
    const ctx = contextOf(d), profile = cat.profile(ctx.id.signature), job = scans.get(d.serial_number);
    return {
        vendor: { id: ctx.vendor.id, name: ctx.vendor.name },
        modelInfo: ctx.model ? { id: ctx.model.id, name: ctx.model.modelName, support: reg.SUPPORT[ctx.model.support] } : null,
        discovery: { at: profile && Object.keys(profile.branches).length ? profile.at : null, pending: !!job },
        features: features(d)
    };
}

/* ---------- statistik dashboard ---------- */
// Dihitung di latar belakang dan disimpan di memori: membuka dashboard tidak memicu pengambilan data dari ACS
const STATS_MS = process.env.PANEL_STATS_MS !== undefined ? Number(process.env.PANEL_STATS_MS) : 60000;
const SAMPLE_MS = parseInt(process.env.PANEL_SAMPLE_MS, 10) || 5 * 60 * 1000;
const STARTED = new Date().toISOString();
db.exec('CREATE TABLE IF NOT EXISTS history (t INTEGER PRIMARY KEY, total INTEGER NOT NULL, online INTEGER NOT NULL, offline INTEGER NOT NULL, unknown INTEGER NOT NULL)');
let snap = null, snapJob = null, viewedAt = 0;
let sampledAt = Number((db.prepare('SELECT MAX(t) AS t FROM history').get() || {}).t) || 0;

function aggregate(list) {
    const counts = { total: list.length, online: 0, offline: 0, unknown: 0, attention: 0 };
    const conditions = { rxCritical: 0, rxWarning: 0, tempHigh: 0, paramProblem: 0, neverReported: 0, rxReporting: 0, tempReporting: 0 };
    const vendors = {}, models = {}, rows = [];
    let lastInform = '';
    for (const d of list) {
        const s = summary(d, []), ctx = contextOf(d);
        counts[s.online ? 'online' : s.seen ? 'offline' : 'unknown']++;
        if (!s.seen) conditions.neverReported++;
        if (s.lastInform > lastInform) lastInform = s.lastInform;
        if (s.rx !== null) conditions.rxReporting++;
        if (s.temp !== null) conditions.tempReporting++;
        if (s.problems.length) counts.attention++;
        for (const p of s.problems) {
            if (p.category === 'Redaman') conditions[p.level === 'bad' ? 'rxCritical' : 'rxWarning']++;
            if (p.category === 'Suhu') conditions.tempHigh++;
            if (p.category === 'Parameter') conditions.paramProblem++;
            rows.push({ sn: s.sn, model: s.model, category: p.category, level: p.level, value: p.value, online: s.online });
        }
        const vendor = ctx.vendor.id !== 'generic' ? ctx.vendor.name : ctx.id.manufacturer || 'Tidak diketahui';
        vendors[vendor] = (vendors[vendor] || 0) + 1;
        const key = ctx.model ? ctx.model.id : vendor + '|' + ctx.id.productClass;
        const m = models[key] || (models[key] = {
            name: ctx.model ? ctx.model.modelName : ctx.id.productClass || 'Tidak diketahui', vendor, count: 0, checked: 0,
            support: ctx.model ? reg.SUPPORT[ctx.model.support] : null, level: ctx.model ? ctx.model.support : null
        });
        m.count++;
        if (scanned(ctx.id.signature)) m.checked++;
    }
    const byCount = (a, b) => b.count - a.count || a.name.localeCompare(b.name);
    return {
        counts, conditions, lastInform,
        vendors: Object.entries(vendors).map(([name, count]) => ({ name, count })).sort(byCount),
        models: Object.values(models).sort(byCount),
        attention: rows.sort((a, b) => Number(b.level === 'bad') - Number(a.level === 'bad') || Number(b.online) - Number(a.online) || a.sn.localeCompare(b.sn)).slice(0, 8),
        problemCount: rows.length
    };
}
async function buildSnapshot() {
    const started = Date.now();
    snapDirty = false;
    try {
        const list = await allDevices(true);
        const ms = Date.now() - started;
        settle(list);
        snap = { ...aggregate(list), at: Date.now(), acs: { ok: true, ms, lastOk: new Date().toISOString() } };
        const c = snap.counts;
        if (Date.now() - sampledAt >= SAMPLE_MS) { // riwayat hanya dari pengukuran nyata
            sampledAt = Date.now();
            db.prepare('INSERT OR REPLACE INTO history (t, total, online, offline, unknown) VALUES (?, ?, ?, ?, ?)').run(sampledAt, c.total, c.online, c.offline, c.unknown);
            db.prepare('DELETE FROM history WHERE t < ?').run(sampledAt - 7 * 24 * 3600 * 1000);
        }
    } catch (e) {
        if (!e.status) console.error(e);
        // angka terakhir tetap ditampilkan, ditandai tidak diperbarui
        snap = { ...(snap || aggregate([])), at: Date.now(), acs: { ok: false, message: e.status ? e.message : 'Statistik gagal dihitung.', lastOk: snap ? snap.acs.lastOk : null } };
    }
}
const refreshSnapshot = () => snapJob || (snapJob = buildSnapshot().finally(() => { snapJob = null; }));
async function snapshot(force) {
    viewedAt = Date.now();
    if (!snap || snapDirty || (force && Date.now() - snap.at >= Math.min(5000, STATS_MS))) await refreshSnapshot();
    else if (Date.now() - snap.at >= STATS_MS) refreshSnapshot(); // sajikan yang ada, perbarui di latar
    return snap;
}
const trend = () => db.prepare('SELECT t, online, offline, unknown FROM history WHERE t > ? ORDER BY t').all(Date.now() - 24 * 3600 * 1000).map(r => ({ ...r }));

/* ---------- autentikasi CWMP ---------- */
const cwmpStore = require('./cwmpauth').store(process.env.CWMP_DB || path.join(DATA, 'cwmp.db'));
const cwmpDevices = async () => (await allDevices()).map(d => ({ sn: d.serial_number, model: d.product_class, vendor: d.manufacturer }));
// pesan dari modul adalah kesalahan isian, bukan kesalahan server
const cwmpDo = async fn => { try { return await fn(); } catch (e) { if (e.status) throw e; throw new HttpError(400, e.message); } };

/* ---------- template ---------- */
const maskTemplate = t => ({ ...t, params: t.params.map(p => SECRET.test(p.path) ? { path: p.path, value: MASK } : p) });
function cleanTemplate(body, previous) {
    const name = String(body.name || '').trim();
    need(name.length >= 3 && name.length <= 60, 'Nama template 3–60 karakter.');
    need(Array.isArray(body.params) && body.params.length >= 1 && body.params.length <= 40, 'Isi 1–40 parameter.');
    const seen = new Set();
    const list = body.params.map(p => {
        const pth = String(p.path || '').trim();
        let value = String(p.value == null ? '' : p.value);
        need(/^((InternetGatewayDevice|Device)\.|\{wan(link)?:(internet|route|bridge)\})[A-Za-z0-9_.\-]{2,200}$/.test(pth) && !pth.endsWith('.'), 'Path tidak valid: ' + pth);
        need(!FORBIDDEN.test(pth), 'Parameter ini tidak boleh diubah lewat template: ' + pth);
        need(!seen.has(pth), 'Path ganda: ' + pth);
        seen.add(pth);
        if (value === MASK) { // nilai rahasia tidak diubah
            const old = previous && previous.params.find(o => o.path === pth);
            need(old, 'Isi nilai untuk ' + pth);
            value = old.value;
        }
        need(value.length <= 256, 'Nilai terlalu panjang: ' + pth);
        return { path: pth, value };
    });
    return { name, description: String(body.description || '').slice(0, 200), model: String(body.model || '').trim().slice(0, 60), params: list };
}
const expand = (value, d) => value.replace(/\{\{serial4\}\}/g, d.serial_number.slice(-4)).replace(/\{\{serial\}\}/g, d.serial_number);
async function planApply(id, serials) {
    const t = templates().find(x => x.id === id);
    need(t, 'Template tidak ditemukan.', 404);
    need(Array.isArray(serials) && serials.length >= 1 && serials.length <= MAX_APPLY, `Pilih 1–${MAX_APPLY} perangkat.`);
    const all = await allDevices(true);
    const items = [...new Set(serials)].map(sn => {
        const d = all.find(x => x.serial_number === sn);
        if (!d) return { sn, skip: 'tidak ditemukan' };
        if (t.model && !(d.product_class || '').toLowerCase().includes(t.model.toLowerCase())) return { sn, skip: 'model tidak cocok' };
        const resolved = t.params.map(p => [resolvePath(d, p.path), expand(p.value, d)]);
        if (resolved.some(r => !r[0])) return { sn, skip: 'WAN tidak ditemukan (ambil info terbaru dulu)' };
        return { sn, values: Object.fromEntries(resolved), management: resolved.some(r => touchesManagement(d, r[0])) };
    });
    return { t, items };
}

/* ---------- HTTP ---------- */
const sessions = new Map(); // token -> { uid, last }
const attempts = new Map(); // alamat atau alamat|username -> { count, until }
const HEADERS = {
    'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
};
const sendJson = (res, status, body, headers = {}) => {
    res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...headers });
    res.end(JSON.stringify(body));
};
const STATIC = { '/': ['index.html', 'text/html'], '/icons.js': ['icons.js', 'text/javascript'], '/catalog.js': ['catalog.js', 'text/javascript'], '/dashboard.js': ['dashboard.js', 'text/javascript'], '/cwmp.js': ['cwmp.js', 'text/javascript'], '/app.js': ['app.js', 'text/javascript'], '/app.css': ['app.css', 'text/css'] };

function readBody(req) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', c => { data += c; if (data.length > 65536) { reject(new HttpError(413, 'Terlalu besar.')); req.destroy(); } });
        req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new HttpError(400, 'JSON tidak valid.')); } });
        req.on('error', reject);
    });
}
const tokenOf = req => (/(?:^|;\s*)panel_session=([a-f0-9]{64})/.exec(req.headers.cookie || '') || [])[1];
function currentUser(req) {
    const token = tokenOf(req), s = token && sessions.get(token);
    if (!s || Date.now() - s.last > IDLE_MS || Date.now() - s.born > MAX_SESSION_MS) { if (token) sessions.delete(token); return null; }
    const u = users().find(x => x.id === s.uid);
    if (!u) { sessions.delete(token); return null; }
    if (req.headers['x-idle'] !== '1') s.last = Date.now(); // penyegaran otomatis tidak memperpanjang sesi
    return u;
}
const dropSessions = (uid, keep) => { for (const [k, s] of sessions) if (s.uid === uid && k !== keep) sessions.delete(k); };

const totpEnabled = () => { const r = db.prepare("SELECT value FROM settings WHERE key = 'totp_required'").get(); return !r || r.value !== '0'; };
async function login(req, res) {
    const { username = '', password = '', code = '' } = await readBody(req);
    const key = String(username).toLowerCase().slice(0, 64);
    const remote = EXTRA_HOSTS.includes(req.headers.host);
    const need2fa = remote && totpEnabled();
    const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress).slice(0, 45);
    // dikunci per alamat, supaya penyerang tidak bisa mengunci akun admin dari tempat lain
    const limits = [[ip + '|' + key, 5], [ip, 20]];
    need(limits.every(([k]) => Date.now() >= (attempts.get(k)?.until || 0)), 'Terlalu banyak percobaan. Coba lagi beberapa menit.', 429);
    const u = users().find(x => x.username.toLowerCase() === key);
    const given = Buffer.from(scrypt(String(password).slice(0, 128), u ? u.salt : '00'), 'hex'); // waktu sama walau user tidak ada
    const ok = u && crypto.timingSafeEqual(given, Buffer.from(u.hash, 'hex'));
    if (ok && need2fa && !u.totp) {
        audit(u.username, 'login ditolak', ip, 'belum ada 2FA');
        throw new HttpError(403, 'Akun ini belum punya 2FA. Di server jalankan: mtacs-admin 2fa ' + u.username);
    }
    const step = ok && need2fa ? totpStep(u, String(code).trim()) : 0;
    if (!ok || (need2fa && !step)) {
        if (attempts.size > 1000) attempts.clear();
        for (const [k, max] of limits) {
            const a = attempts.get(k) || { count: 0, until: 0 };
            if (++a.count >= max) { a.count = 0; a.until = Date.now() + 5 * 60 * 1000; }
            attempts.set(k, a);
        }
        audit(key, 'login gagal', ip);
        throw new HttpError(401, need2fa ? 'Username, password, atau kode salah.' : 'Username atau password salah.');
    }
    attempts.delete(limits[0][0]);
    if (step) db.prepare('UPDATE users SET totp_last = ? WHERE id = ?').run(step, u.id);
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { uid: u.id, last: Date.now(), born: Date.now() });
    audit(u.username, 'login', ip);
    sendJson(res, 200, publicUser(u), { 'Set-Cookie': `panel_session=${token}; HttpOnly; SameSite=Strict; Path=/${secureFlag(req)}` });
}

/* ---------- pembaruan ---------- */
// Panel hanya menaruh berkas permintaan; yang mengambil dan memasang adalah service root (update.sh)
const UPDATE_DIR = process.env.UPDATE_DIR || '';
const UPDATE_REPO = process.env.UPDATE_REPO || 'ahmadazkymuzaki/mediatech-acs';
const UPDATE_CHECK_URL = process.env.UPDATE_CHECK_URL || '';
let lastUpdateCheck = null;
const updateFile = name => { try { return fs.readFileSync(path.join(UPDATE_DIR, name), 'utf8'); } catch { return ''; } };
function updateRepo() {
    const raw = updateFile('repo').trim();
    return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw) ? raw : UPDATE_REPO;
}
function updateInfo() {
    const version = UPDATE_DIR ? updateFile('version').trim() : '';
    // dipasang dari paket (bukan git): tidak ada yang bisa diambil
    if (!version || version.startsWith('paket') || !fs.existsSync(path.join(UPDATE_DIR, 'minta'))) return { ready: false };
    let status = null;
    try { status = JSON.parse(updateFile('status.json')); } catch { /* belum pernah */ }
    const check = lastUpdateCheck && lastUpdateCheck.forVersion === version ? lastUpdateCheck : null;
    return { ready: true, version, status, check, pending: fs.existsSync(path.join(UPDATE_DIR, 'minta', 'update')), log: updateFile('log').slice(-4000) };
}
async function checkUpdate() {
    const info = updateInfo();
    need(info.ready, 'Tombol pembaruan belum aktif di server ini.', 503);
    const url = UPDATE_CHECK_URL || `https://api.github.com/repos/${updateRepo()}/commits/main`;
    let res;
    try {
        res = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'acs-lite-panel', Accept: 'application/vnd.github+json' } });
    } catch { throw new HttpError(502, 'Tidak bisa menghubungi GitHub untuk memeriksa pembaruan.'); }
    if (!res.ok) throw new HttpError(502, 'GitHub menjawab ' + res.status + ' saat memeriksa pembaruan.');
    let data;
    try { data = await res.json(); } catch { throw new HttpError(502, 'Jawaban GitHub tidak valid.'); }
    const sha = String(data.sha || '').trim();
    need(/^[a-f0-9]{7,40}$/i.test(sha), 'Versi terbaru dari GitHub tidak valid.', 502);
    const commit = data.commit || {};
    const message = String(commit.message || '').split('\n')[0].trim().slice(0, 140);
    const date = String((commit.committer && commit.committer.date) || (commit.author && commit.author.date) || '');
    const available = !sha.toLowerCase().startsWith(info.version.toLowerCase());
    lastUpdateCheck = { forVersion: info.version, latest: sha.slice(0, 7), sha, available, message, date, checkedAt: new Date().toISOString() };
    return lastUpdateCheck;
}

// [metode, pola, role minimum, handler]
const routes = [
    ['GET', /^\/api\/billing-token$/, 'admin', () => { const s = billingSaved(); return { set: !!s, write: !!(s && s.write), createdAt: s && s.createdAt, createdBy: s && s.createdBy, env: BILLING_TOKEN.length >= 32 }; }],
    ['POST', /^\/api\/billing-token\/write$/, 'admin', ({ body, user }) => {
        const saved = billingSaved();
        need(saved, 'Buat token dulu.', 409);
        fs.writeFileSync(BILLING_FILE, JSON.stringify({ ...saved, write: body.allow === true }), { mode: 0o600 });
        audit(user.username, body.allow === true ? 'izinkan Billing mengubah modem' : 'cabut izin Billing mengubah modem');
        return { ok: true };
    }],
    ['POST', /^\/api\/billing-token$/, 'admin', ({ user }) => {
        const token = crypto.randomBytes(32).toString('hex');
        fs.writeFileSync(BILLING_FILE, JSON.stringify({ hash: sha(token).toString('hex'), write: !!(billingSaved() || {}).write, createdAt: new Date().toISOString(), createdBy: user.username }), { mode: 0o600 });
        audit(user.username, 'buat token integrasi Billing');
        return { token }; // hanya ditampilkan sekali
    }],
    ['POST', /^\/api\/billing-token\/revoke$/, 'admin', ({ user }) => {
        fs.rmSync(BILLING_FILE, { force: true });
        audit(user.username, 'cabut token integrasi Billing');
        return { ok: true };
    }],
    ['GET', /^\/api\/settings\/security$/, 'admin', () => ({ totp: totpEnabled() })],
    ['PUT', /^\/api\/settings\/security$/, 'admin', ({ body, user }) => {
        const on = body && body.totp === true;
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('totp_required', ?)").run(on ? '1' : '0');
        audit(user.username, on ? 'aktifkan 2FA login' : 'nonaktifkan 2FA login');
        return { totp: on };
    }],
    ['GET', /^\/api\/update$/, 'admin', () => updateInfo()],
    ['POST', /^\/api\/update\/check$/, 'admin', () => checkUpdate()],
    ['GET', /^\/api\/acs-url$/, 'admin', () => acsUrlOverview()],
    ['POST', /^\/api\/acs-url\/read$/, 'admin', ({ body, user }) => readAcsUrls(user.username, body || {})],
    ['POST', /^\/api\/acs-url\/move$/, 'admin', ({ body, user }) => moveAcsUrls(body && body.serials, user.username, MOVE_PANEL_MAX)],
    ['GET', /^\/api\/cr-check$/, 'admin', () => crOverview()],
    ['POST', /^\/api\/cr-check\/scan$/, 'admin', ({ body, user }) => crStartScan(user.username, !!(body && body.autoReset))],
    ['POST', /^\/api\/cr-check\/reset$/, 'admin', ({ body, user }) => crReset(body && body.serials, user.username)],
    ['POST', /^\/api\/cr-check\/reset-all$/, 'admin', ({ user }) => crResetAll(user.username)],
    ['GET', /^\/api\/inform-interval$/, 'admin', () => intervalOverview()],
    ['POST', /^\/api\/inform-interval$/, 'admin', ({ body, user }) => setAllInformInterval(body && body.seconds, user.username, 60)],
    ['POST', /^\/api\/update$/, 'admin', ({ user }) => {
        const info = updateInfo();
        need(info.ready, 'Tombol pembaruan belum aktif di server ini.', 503);
        need(!info.pending, 'Pembaruan sudah diminta.', 409);
        lastUpdateCheck = null;
        fs.writeFileSync(path.join(UPDATE_DIR, 'minta', 'update'), '');
        audit(user.username, 'minta pembaruan', info.version);
        return { ok: true };
    }],
    ['GET', /^\/api\/cwmp$/, 'admin', () => cwmpStore.overview()],
    ['POST', /^\/api\/cwmp\/rules$/, 'admin', ({ body, user }) => cwmpDo(async () => {
        cwmpStore.setRule(body.scope, body.key, body.mode, user.username, await cwmpDevices());
        audit(user.username, 'ubah mode autentikasi', String(body.key || body.scope), String(body.mode));
        return { ok: true };
    })],
    ['POST', /^\/api\/cwmp\/rules\/delete$/, 'admin', ({ body, user }) => cwmpDo(() => {
        cwmpStore.removeRule(body.scope, body.key);
        audit(user.username, 'hapus mode autentikasi', String(body.key || body.scope));
        return { ok: true };
    })],
    ['POST', /^\/api\/cwmp\/creds$/, 'admin', ({ body, user }) => cwmpDo(async () => {
        await cwmpStore.saveCred(body.scope, body.key, body.username, body.password, 'diisi ' + user.username);
        audit(user.username, 'simpan kredensial CWMP', String(body.key || body.scope), 'username: ' + body.username);
        return { ok: true };
    })],
    ['POST', /^\/api\/cwmp\/creds\/delete$/, 'admin', ({ body, user }) => cwmpDo(async () => {
        cwmpStore.removeCred(body.scope, body.key, await cwmpDevices());
        audit(user.username, 'hapus kredensial CWMP', String(body.key || body.scope));
        return { ok: true };
    })],
    ['POST', /^\/api\/cwmp\/approve$/, 'admin', ({ body, user }) => cwmpDo(() => {
        const username = cwmpStore.approve(String(body.sn || ''), 'disetujui ' + user.username);
        audit(user.username, 'setujui kredensial CWMP', String(body.sn), 'username: ' + username);
        return { ok: true };
    })],
    ['POST', /^\/api\/cwmp\/test$/, 'admin', ({ body }) => cwmpDo(async () => ({ ok: await cwmpStore.test(body.scope, body.key, body.username, body.password) }))],
    ['GET', /^\/api\/me$/, 'viewer', ({ user }) => publicUser(user)],
    ['POST', /^\/api\/me\/password$/, 'viewer', async ({ user, body, req }) => {
        need(scrypt(String(body.current || ''), user.salt) === user.hash, 'Password lama salah.', 403);
        checkPassword(body.next);
        saveUsers(users().map(u => u.id === user.id ? { ...u, ...newSecret(body.next) } : u));
        dropSessions(user.id, tokenOf(req));
        audit(user.username, 'ganti password sendiri');
        return { ok: true };
    }],
    ['GET', /^\/api\/status$/, 'viewer', async () => {
        const x = await snapshot();
        return x.acs.ok ? { ok: true, ms: x.acs.ms, devices: x.counts.total, lastInform: x.lastInform } : { ok: false, message: x.acs.message };
    }],
    ['GET', /^\/api\/overview$/, 'viewer', async ({ query }) => {
        const x = await snapshot(query.get('fresh') === '1');
        return { ...x, trend: trend(), service: { startedAt: STARTED, autoDiscovery: autoOn(), running: scans.size + tests.size, sampleMinutes: Math.round(SAMPLE_MS / 60000) } };
    }],
    ['GET', /^\/api\/devices$/, 'viewer', async ({ query }) => {
        const q = (query.get('q') || '').toLowerCase(), status = query.get('status') || '';
        const per = Math.min(Math.max(parseInt(query.get('per'), 10) || 25, 10), 200);
        const columns = vparams().filter(v => v.list);
        let list = (await allDevices()).map(d => summary(d, columns));
        if (status === 'online') list = list.filter(d => d.online);
        if (status === 'offline') list = list.filter(d => !d.online && d.seen);
        if (status === 'unknown') list = list.filter(d => !d.seen);
        if (status === 'attention') list = list.filter(d => d.attention);
        if (q) list = list.filter(d => [d.sn, d.model, d.manufacturer, d.ssid, d.pppoe, d.ip, ...Object.values(d.v)].join(' ').toLowerCase().includes(q));
        const sort = query.get('sort') || 'lastInform', dir = query.get('dir') === 'asc' ? 1 : -1;
        const keyOf = d => sort === 'status' ? Number(d.online) : ['sn', 'model', 'lastInform'].includes(sort) ? d[sort] : d.v[sort];
        const empty = v => v === null || v === undefined || v === '';
        list.sort((a, b) => {
            const x = keyOf(a), y = keyOf(b);
            if (empty(x) || empty(y)) return empty(x) - empty(y); // kosong selalu di bawah
            return dir * (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'id', { numeric: true }));
        });
        const pages = Math.max(1, Math.ceil(list.length / per));
        const page = Math.min(Math.max(parseInt(query.get('page'), 10) || 1, 1), pages);
        return { data: list.slice((page - 1) * per, page * per), total: list.length, page, pages, columns: columns.map(v => ({ key: v.key, label: v.label, type: v.type })) };
    }],
    ['GET', /^\/api\/export$/, 'viewer', async ({ user }) => {
        const columns = vparams().filter(v => !v.secret);
        const rows = (await allDevices()).map(d => ({ s: summary(d, []), v: virtualValues(d, columns) }));
        audit(user.username, 'ekspor perangkat', '', rows.length + ' baris');
        return {
            columns: ['Serial', 'Model', 'Status', 'Terakhir lapor', ...columns.map(c => c.label)],
            rows: rows.map(({ s, v }) => [s.sn, s.model, s.online ? 'Online' : 'Offline', s.lastInform, ...v.map(x => x.value === null ? '' : x.value)])
        };
    }],
    ['GET', /^\/api\/issues$/, 'viewer', async () => {
        const list = (await allDevices()).flatMap(issuesOf);
        return list.sort((a, b) => (a.level === 'bad' ? 0 : 1) - (b.level === 'bad' ? 0 : 1) || a.sn.localeCompare(b.sn));
    }],
    ['GET', /^\/api\/vparams$/, 'viewer', async () => {
        const list = vparams(), devices = await allDevices();
        const values = [...devices].sort((a, b) => String(b.last_inform_time).localeCompare(String(a.last_inform_time))).map(d => virtualValues(d, list));
        const sample = i => { const hit = values.find(x => x[i].value !== null); return hit && !list[i].secret ? hit[i].value : null; };
        return { list: list.map((v, i) => ({ ...v, filled: values.filter(x => x[i].value !== null).length, sample: sample(i) })), devices: devices.length, custom: !!vparamRow(), types: vp.TYPES };
    }],
    ['PUT', /^\/api\/vparams$/, 'admin', ({ body, user }) => {
        let list;
        try { list = vp.clean(body.list); } catch (e) { throw new HttpError(400, e.message); }
        saveVparams(list);
        audit(user.username, 'ubah parameter virtual', '', list.length + ' parameter');
        return { ok: true };
    }],
    ['DELETE', /^\/api\/vparams$/, 'admin', ({ user }) => {
        resetVparams();
        audit(user.username, 'reset parameter virtual');
        return { ok: true };
    }],
    ['POST', /^\/api\/devices\/([^/]+)\/reveal$/, 'admin', async ({ args, body, user }) => {
        const d = await findDevice(args[0]);
        let v;
        if (body.param) {
            const x = features(d).find(y => y.id === body.param && y.sensitive && y.path);
            v = x && { label: x.label, value: params(d)[x.path] };
        } else v = virtualValues(d, vparams()).find(x => x.secret && x.key === body.key);
        need(v && v.value !== null && v.value !== undefined && v.value !== '', 'Nilai tidak tersedia pada perangkat ini.', 404);
        audit(user.username, 'lihat rahasia', d.serial_number, v.label);
        return { value: String(v.value) };
    }],
    ['GET', /^\/api\/devices\/([^/]+)$/, 'viewer', async ({ args }) => { const d = await findDevice(args[0]); settle([d]); return detail(d); }],
    ['POST', /^\/api\/devices\/([^/]+)\/info$/, 'operator', async ({ args }) => {
        const d = await findDevice(args[0]);
        // hanya cabang standar TR-098: nama yang tidak ada di modem akan menggagalkan seluruh permintaan
        const names = [IGD + 'DeviceInfo.', IGD + 'LANDevice.1.Hosts.', IGD + 'LANDevice.1.WLANConfiguration.', IGD + 'WANDevice.1.'];
        await task(d.serial_number, 'GetParameterValues', { parameter_names: names });
        return { queued: true, immediate: await kick(d.serial_number) };
    }],
    ['POST', /^\/api\/devices\/([^/]+)\/summon$/, 'operator', ({ args, user }) => summonDevice(args[0], user.username)],
    ['POST', /^\/api\/devices\/([^/]+)\/wifi$/, 'operator', async ({ args, body, user }) => {
        const d = await findDevice(args[0]);
        const w = wifiPaths(d);
        need(w, 'Modem belum melaporkan layanan WiFi.');
        const ssid = String(body.ssid || '').trim(), pass = String(body.password || '');
        need(ssid.length >= 1 && ssid.length <= 32, 'SSID 1–32 karakter.');
        need(!pass || (pass.length >= 8 && pass.length <= 63), 'Password WiFi 8–63 karakter.');
        const parameters = { [w.ssid_path]: ssid };
        if (pass && w.password_path) {
            Object.assign(parameters, wifiSecurityParams(d, w.password_path));
            parameters[w.password_path] = pass;
        }
        await setWifi(d.serial_number, parameters, w.ssid_path);
        await kick(d.serial_number);
        audit(user.username, 'ubah WiFi', d.serial_number, 'SSID: ' + ssid + (pass ? ', password diganti' : ''));
        return { queued: true };
    }],
    ['POST', /^\/api\/devices\/([^/]+)\/reboot$/, 'operator', async ({ args, body, user }) => {
        const d = await findDevice(args[0]);
        need(String(body.confirm || '').toUpperCase() === d.serial_number.slice(-4).toUpperCase(), 'Kode konfirmasi salah.');
        await task(d.serial_number, 'Reboot', {});
        await kick(d.serial_number);
        audit(user.username, 'reboot', d.serial_number);
        return { queued: true };
    }],
    ['POST', /^\/api\/devices\/([^/]+)\/wan$/, 'operator', async ({ args, body, user }) => {
        const d = await findDevice(args[0]);
        const w = wanList(d).find(x => x.id === body.id);
        need(w, 'WAN tidak ditemukan. Ambil info terbaru dulu.', 404);
        if (w.management) {
            need(user.role === 'admin', 'WAN ini dipakai TR-069; hanya admin yang boleh mengubahnya.', 403);
            need(String(body.confirm || '').toUpperCase() === d.serial_number.slice(-4).toUpperCase(), 'Ketik 4 karakter terakhir serial untuk mengubah WAN manajemen.');
        }
        const parameters = {}, changed = [];
        const set = (pth, value, label) => { parameters[pth] = value; changed.push(label); };
        if (body.username != null && body.username !== w.username) {
            need(String(body.username).length <= 64, 'Username PPPoE terlalu panjang.');
            set(w.id + 'Username', String(body.username), 'username=' + body.username);
        }
        if (body.password) {
            need(String(body.password).length <= 64, 'Password PPPoE terlalu panjang.');
            set(w.id + 'Password', String(body.password), 'password diganti');
        }
        for (const [key, name] of [['enable', 'Enable'], ['nat', 'NATEnabled']]) {
            if (body[key] === 'true' || body[key] === 'false') set(w.id + name, body[key], key + '=' + body[key]);
        }
        if (body.vlan != null && body.vlan !== '' && String(body.vlan) !== w.vlan) {
            const v = Number(body.vlan);
            need(w.hasVlan && Number.isInteger(v) && v >= 0 && v <= 4094, 'VLAN harus 0–4094.');
            const cfg = w.link + 'X_CT-COM_WANEponLinkConfig.';
            set(cfg + 'VLANIDMark', String(v), 'vlan=' + v);
            set(cfg + 'Mode', v ? '2' : '0', 'mode vlan=' + (v ? 'tag' : 'untag'));
        }
        if (Array.isArray(body.ports)) {
            const bound = portPaths(body.ports);
            set(w.id + 'X_CT-COM_LanInterface', bound.join(','), 'binding=' + (body.ports.join(',') || 'kosong'));
        }
        need(changed.length, 'Tidak ada yang diubah.');
        await task(d.serial_number, 'SetParameterValues', { parameters });
        await kick(d.serial_number);
        audit(user.username, 'ubah WAN', d.serial_number, (w.name || w.id) + ': ' + changed.join(', '));
        return { queued: true };
    }],
    ['POST', /^\/api\/devices\/([^/]+)\/wan\/add$/, 'operator', async ({ args, body, user }) => {
        const d = await findDevice(args[0]);
        need(isTr098(d), 'Tambah WAN saat ini hanya mendukung modem TR-098.');
        const mode = String(body.mode || 'pppoe').toLowerCase();
        need(['pppoe', 'dhcp', 'bridge'].includes(mode), 'Mode WAN harus pppoe, dhcp, atau bridge.');
        const service = String(body.service || 'INTERNET').toUpperCase();
        need(['INTERNET', 'OTHER', 'IPTV'].includes(service), 'Layanan WAN harus INTERNET, OTHER, atau IPTV.');
        const vlan = body.vlan === '' || body.vlan == null ? 0 : Number(body.vlan);
        need(Number.isInteger(vlan) && vlan >= 0 && vlan <= 4094, 'VLAN harus 0–4094.');
        const username = String(body.username || '').trim(), password = String(body.password || '');
        if (mode === 'pppoe') {
            need(username.length >= 1 && username.length <= 64, 'Username PPPoE 1–64 karakter.');
            need(password.length <= 64, 'Password PPPoE maksimal 64 karakter.');
        }
        const nat = body.nat !== false && body.nat !== 'false';
        const ports = Array.isArray(body.ports) ? body.ports : [];
        const bound = portPaths(ports);
        const p = params(d), keys = Object.keys(p);
        const linkObj = keys.some(k => k.includes('X_CT-COM_WANGponLinkConfig')) ? 'X_CT-COM_WANGponLinkConfig'
            : keys.some(k => k.includes('X_CT-COM_WANEponLinkConfig')) ? 'X_CT-COM_WANEponLinkConfig'
            : /GPON/i.test(String(p[IGD + 'DeviceInfo.AccessType'] || '')) ? 'X_CT-COM_WANGponLinkConfig' : 'X_CT-COM_WANEponLinkConfig';
        const connObj = mode === 'dhcp' ? 'WANIPConnection' : 'WANPPPConnection';
        const devPrefix = IGD + 'WANDevice.1.WANConnectionDevice.{i}.';
        const connPrefix = devPrefix + connObj + '.{j}.';
        const parameters = {}, types = {};
        const set = (k, v, type) => { parameters[k] = v; if (type) types[k] = type; };
        set(devPrefix + linkObj + '.Enable', true, 'xsd:boolean');
        set(devPrefix + linkObj + '.Mode', vlan > 0 ? '2' : '0', 'xsd:unsignedInt');
        set(devPrefix + linkObj + '.VLANIDMark', String(vlan), 'xsd:unsignedInt');
        set(connPrefix + 'Enable', true, 'xsd:boolean');
        set(connPrefix + 'ConnectionType', mode === 'bridge' ? 'PPPoE_Bridged' : 'IP_Routed', 'xsd:string');
        set(connPrefix + 'X_CT-COM_ServiceList', service, 'xsd:string');
        if (bound.length) set(connPrefix + 'X_CT-COM_LanInterface', bound.join(','), 'xsd:string');
        if (mode === 'pppoe') {
            set(connPrefix + 'Username', username, 'xsd:string');
            if (password) set(connPrefix + 'Password', password, 'xsd:string');
            set(connPrefix + 'NATEnabled', nat, 'xsd:boolean');
        } else if (mode === 'dhcp') {
            set(connPrefix + 'AddressingType', 'DHCP', 'xsd:string');
            set(connPrefix + 'NATEnabled', nat, 'xsd:boolean');
        }
        try {
            await task(d.serial_number, 'AddObject', {
                object_name: IGD + 'WANDevice.1.WANConnectionDevice.',
                placeholder: '{i}',
                then: [{
                    name: 'AddObject',
                    payload: {
                        object_name: devPrefix + connObj + '.',
                        placeholder: '{j}',
                        then: [
                            { name: 'SetParameterValues', payload: { parameters, types } },
                            { name: 'GetParameterValues', payload: { parameter_names: [IGD + 'WANDevice.1.'] } }
                        ]
                    }
                }]
            });
        } catch (e) {
            throw new HttpError(409, 'Tambah WAN gagal (pastikan mesin ACS memakai engine Node).');
        }
        const immediate = await kick(d.serial_number);
        audit(user.username, 'tambah WAN', d.serial_number, `${mode.toUpperCase()} ${service}${vlan ? ' VLAN ' + vlan : ' untag'}${bound.length ? ' bind=' + ports.join(',') : ''}${username ? ' user=' + username : ''}`);
        return { queued: true, immediate };
    }],
    ['GET', /^\/api\/templates$/, 'viewer', () => templates().map(maskTemplate)],
    ['POST', /^\/api\/templates$/, 'admin', ({ body, user }) => {
        const t = { id: crypto.randomUUID(), ...cleanTemplate(body), updatedAt: new Date().toISOString(), updatedBy: user.username };
        saveTemplates([...templates(), t]);
        audit(user.username, 'buat template', t.name);
        return maskTemplate(t);
    }],
    ['PUT', /^\/api\/templates\/([\w-]+)$/, 'admin', ({ args, body, user }) => {
        const old = templates().find(x => x.id === args[0]);
        need(old, 'Template tidak ditemukan.', 404);
        const t = { id: old.id, ...cleanTemplate(body, old), updatedAt: new Date().toISOString(), updatedBy: user.username };
        saveTemplates(templates().map(x => x.id === t.id ? t : x));
        audit(user.username, 'ubah template', t.name);
        return maskTemplate(t);
    }],
    ['DELETE', /^\/api\/templates\/([\w-]+)$/, 'admin', ({ args, user }) => {
        const old = templates().find(x => x.id === args[0]);
        need(old, 'Template tidak ditemukan.', 404);
        saveTemplates(templates().filter(x => x.id !== old.id));
        audit(user.username, 'hapus template', old.name);
        return { ok: true };
    }],
    ['POST', /^\/api\/templates\/([\w-]+)\/(preview|apply)$/, 'operator', async ({ args, body, user }) => {
        const { t, items } = await planApply(args[0], body.serials);
        const masked = v => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET.test(k) ? MASK : x]));
        if (args[1] === 'preview') return { name: t.name, items: items.map(i => i.skip ? i : { sn: i.sn, management: i.management, values: masked(i.values) }) };
        const results = [];
        for (const i of items) {
            if (i.skip) { results.push({ sn: i.sn, status: 'dilewati: ' + i.skip }); continue; }
            if (i.management && !(body.allowManagement === true && user.role === 'admin')) { results.push({ sn: i.sn, status: 'dilewati: mengubah WAN manajemen (TR-069)' }); continue; }
            try {
                await task(i.sn, 'SetParameterValues', { parameters: i.values });
                await kick(i.sn);
                audit(user.username, 'terapkan template', i.sn, t.name);
                results.push({ sn: i.sn, status: 'masuk antrean' });
            } catch (e) { results.push({ sn: i.sn, status: 'gagal: ' + e.message }); }
        }
        return { results };
    }],
    ['GET', /^\/api\/users$/, 'admin', () => users().map(publicUser)],
    ['POST', /^\/api\/users$/, 'admin', ({ body, user }) => {
        checkUsername(body.username); checkPassword(body.password);
        need(ROLES[body.role], 'Role tidak valid.');
        need(!users().some(u => u.username.toLowerCase() === body.username.toLowerCase()), 'Username sudah dipakai.', 409);
        const u = { id: crypto.randomUUID(), username: body.username, role: body.role, ...newSecret(body.password), createdAt: new Date().toISOString() };
        saveUsers([...users(), u]);
        audit(user.username, 'tambah pengguna', u.username, u.role);
        return publicUser(u);
    }],
    ['PUT', /^\/api\/users\/([\w-]+)$/, 'admin', ({ args, body, user, req }) => {
        const list = users(), u = list.find(x => x.id === args[0]);
        need(u, 'Pengguna tidak ditemukan.', 404);
        const role = body.role || u.role;
        need(ROLES[role], 'Role tidak valid.');
        need(!(u.role === 'admin' && role !== 'admin' && list.filter(x => x.role === 'admin').length === 1), 'Harus ada minimal satu admin.');
        if (body.password) checkPassword(body.password);
        saveUsers(list.map(x => x.id === u.id ? { ...x, role, ...(body.password ? newSecret(body.password) : {}) } : x));
        if (body.password) dropSessions(u.id, u.id === user.id ? tokenOf(req) : undefined);
        audit(user.username, 'ubah pengguna', u.username, role + (body.password ? ', password direset' : ''));
        return { ok: true };
    }],
    ['DELETE', /^\/api\/users\/([\w-]+)$/, 'admin', ({ args, user }) => {
        const list = users(), u = list.find(x => x.id === args[0]);
        need(u, 'Pengguna tidak ditemukan.', 404);
        need(u.id !== user.id, 'Tidak bisa menghapus akun sendiri.');
        saveUsers(list.filter(x => x.id !== u.id));
        dropSessions(u.id);
        audit(user.username, 'hapus pengguna', u.username);
        return { ok: true };
    }],
    ['GET', /^\/api\/audit$/, 'admin', () => readAudit(300)],

    /* ----- katalog multi-vendor ----- */
    ['GET', /^\/api\/catalog$/, 'viewer', async () => {
        const devices = await allDevices();
        settle(devices);
        const count = {}, seen = {};
        for (const d of devices) {
            const ctx = contextOf(d);
            if (ctx.model) { count[ctx.model.id] = (count[ctx.model.id] || 0) + 1; continue; }
            const g = seen[ctx.id.signature] || (seen[ctx.id.signature] = {
                manufacturer: ctx.id.manufacturer, productClass: ctx.id.productClass, hardware: ctx.id.hardware, software: ctx.id.software,
                oui: ctx.id.oui, vendorId: ctx.vendor.id, vendor: ctx.vendor.name, sample: d.serial_number, count: 0, scanned: scanned(ctx.id.signature)
            });
            g.count++;
        }
        const vendors = cat.vendors();
        return {
            vendors: vendors.map(v => ({ ...v, models: cat.models().filter(m => m.vendorId === v.id).length })),
            models: cat.models().map(m => ({ ...m, vendor: (vendors.find(v => v.id === m.vendorId) || reg.GENERIC).name, devices: count[m.id] || 0 })),
            detected: Object.values(seen).sort((a, b) => b.count - a.count),
            samples: devices.map(d => ({ sn: d.serial_number, model: d.product_class || '' })).slice(0, 200),
            categories: reg.CATEGORIES, types: reg.TYPES, support: reg.SUPPORT, autoDiscovery: autoOn()
        };
    }],
    ['GET', /^\/api\/models\/([\w-]+)\/params$/, 'viewer', async ({ args }) => {
        const m = cat.models().find(x => x.id === args[0]);
        need(m, 'Model tidak ditemukan.', 404);
        const devices = await allDevices();
        settle(devices);
        const mine = devices.filter(d => { const c = contextOf(d); return c.model && c.model.id === m.id; });
        const states = mine.map(features);
        return reg.effective(cat.params(), m.vendorId, m.id).map(p => {
            const found = states.map(list => list.find(x => x.id === p.id).status);
            const status = ['supported', 'error', 'unsupported'].find(x => found.includes(x)) || 'unknown';
            return { id: p.id, key: p.key, label: p.label, category: p.category, access: p.access, level: reg.levelOf(p), custom: !p.builtin, status, devices: found.filter(x => x === 'supported').length, total: mine.length };
        });
    }],
    ['POST', /^\/api\/vendors$/, 'admin', ({ body, user }) => saveVendor(cat.newId(), body, user)],
    ['PUT', /^\/api\/vendors\/([\w-]+)$/, 'admin', ({ args, body, user }) => {
        need(cat.vendors().some(v => v.id === args[0] && !v.builtin), 'Kategori tidak ditemukan atau bawaan.', 404);
        return saveVendor(args[0], body, user);
    }],
    ['DELETE', /^\/api\/vendors\/([\w-]+)$/, 'admin', ({ args, user }) => {
        const v = cat.vendors().find(x => x.id === args[0] && !x.builtin);
        need(v, 'Kategori tidak ditemukan atau bawaan.', 404);
        need(!cat.models().some(m => m.vendorId === v.id) && !cat.params().some(p => p.vendorId === v.id), 'Kategori masih dipakai model atau parameter.', 409);
        cat.remove('vendor', v.id); catalogChanged();
        audit(user.username, 'hapus kategori modem', v.name);
        return { ok: true };
    }],
    ['POST', /^\/api\/models$/, 'admin', ({ body, user }) => saveModel(cat.newId(), body, user)],
    ['PUT', /^\/api\/models\/([\w-]+)$/, 'admin', ({ args, body, user }) => {
        need(cat.models().some(m => m.id === args[0]), 'Model tidak ditemukan.', 404);
        return saveModel(args[0], body, user);
    }],
    ['DELETE', /^\/api\/models\/([\w-]+)$/, 'admin', ({ args, user }) => {
        const m = cat.models().find(x => x.id === args[0]);
        need(m, 'Model tidak ditemukan.', 404);
        need(!cat.params().some(p => p.modelId === m.id), 'Hapus dulu parameter khusus model ini.', 409);
        cat.remove('model', m.id); catalogChanged();
        audit(user.username, 'hapus model perangkat', m.modelName);
        return { ok: true };
    }],
    ['GET', /^\/api\/registry$/, 'viewer', ({ query }) => {
        const vendors = cat.vendors(), models = cat.models(), q = (query.get('q') || '').toLowerCase();
        let list = [...reg.SEEDS, ...cat.params()];
        for (const [key, field] of [['vendor', 'vendorId'], ['model', 'modelId'], ['category', 'category']]) if (query.get(key)) list = list.filter(p => p[field] === query.get(key));
        if (query.get('level')) list = list.filter(p => reg.levelOf(p) === query.get('level'));
        if (q) list = list.filter(p => [p.key, p.label, ...p.paths].join(' ').toLowerCase().includes(q));
        const per = 20, pages = Math.max(1, Math.ceil(list.length / per));
        const page = Math.min(Math.max(parseInt(query.get('page'), 10) || 1, 1), pages);
        return {
            total: list.length, page, pages,
            data: list.slice((page - 1) * per, page * per).map(p => ({
                ...p, level: reg.levelOf(p), vendor: p.vendorId ? (vendors.find(v => v.id === p.vendorId) || {}).name : '', model: p.modelId ? (models.find(m => m.id === p.modelId) || {}).modelName : ''
            }))
        };
    }],
    ['POST', /^\/api\/registry$/, 'admin', ({ body, user }) => saveParam(cat.newId(), body, user)],
    ['PUT', /^\/api\/registry\/([\w-]+)$/, 'admin', ({ args, body, user }) => {
        const old = cat.params().find(p => p.id === args[0]);
        need(old, 'Parameter tidak ditemukan (bawaan tidak bisa diubah; buat penyesuaian).', 404);
        return saveParam(old.id, body, user, old);
    }],
    ['DELETE', /^\/api\/registry\/([\w-]+)$/, 'admin', ({ args, user }) => {
        const p = cat.params().find(x => x.id === args[0]);
        need(p, 'Parameter tidak ditemukan.', 404);
        cat.remove('param', p.id); catalogChanged();
        audit(user.username, 'hapus parameter', p.key);
        return { ok: true };
    }],
    ['POST', /^\/api\/registry\/test$/, 'admin', async ({ body, user }) => {
        const param = [...reg.SEEDS, ...cat.params()].find(p => p.id === body.id);
        need(param, 'Parameter tidak ditemukan.', 404);
        const d = await findDevice(body.sn);
        const key = d.serial_number + '|' + param.id;
        tests.delete(key);
        const first = testResult(param, d);
        audit(user.username, 'uji parameter', d.serial_number, param.key);
        if (first.state === 'ok') return first;
        const wans = wanList(d);
        const names = param.paths.map(x => { const r = virtualPath(d, wans, x); return r && (r.includes('*') ? reg.branchOfPattern(r) : r); }).filter(Boolean);
        need(names.length, 'Path memakai {wan:…} tetapi WAN yang dimaksud belum dikenal. Tekan "Ambil info terbaru" dulu.');
        limit(d.serial_number);
        await sendRead(d, [...new Set(names)]);
        tests.set(key, { sentAt: Date.now(), inform: d.last_inform_time });
        return { state: 'pending', reason: 'Permintaan terkirim; menunggu jawaban modem…' };
    }],
    ['GET', /^\/api\/registry\/test$/, 'admin', async ({ query }) => {
        const param = [...reg.SEEDS, ...cat.params()].find(p => p.id === query.get('id'));
        need(param, 'Parameter tidak ditemukan.', 404);
        return testResult(param, await findDevice(query.get('sn')));
    }],
    ['POST', /^\/api\/devices\/([^/]+)\/discover$/, 'operator', async ({ args, user }) => {
        const d = await findDevice(args[0]);
        const list = await startScan(d);
        audit(user.username, 'discovery parameter', d.serial_number);
        return { queued: true, branches: list.length };
    }],
    ['POST', /^\/api\/devices\/([^/]+)\/param$/, 'operator', async ({ args, body, user }) => {
        const d = await findDevice(args[0]);
        const x = features(d).find(y => y.id === body.id);
        need(x, 'Parameter tidak berlaku untuk perangkat ini.', 404);
        need(x.access === 'rw', 'Parameter ini hanya bisa dibaca.', 403);
        need(x.status === 'supported', 'Parameter ini belum terbukti ada pada perangkat ini.', 409);
        need(x.tested, 'Uji parameter ini dulu di menu Parameter Perangkat.', 409);
        need(x.writable, 'Parameter ini tidak boleh ditulis dari panel.', 403);
        const value = reg.validateValue(x, body.value);
        if (touchesManagement(d, x.path)) {
            need(user.role === 'admin', 'Parameter ini bisa memutus modem dari ACS; hanya admin yang boleh mengubahnya.', 403);
            need(String(body.confirm || '').toUpperCase() === d.serial_number.slice(-4).toUpperCase(), 'Ketik 4 karakter terakhir serial untuk mengubah parameter WAN manajemen.');
        }
        const parameters = x.key === 'wlan_pass' ? { ...wifiSecurityParams(d, x.path), [x.path]: value } : { [x.path]: value };
        await task(d.serial_number, 'SetParameterValues', { parameters });
        const beacon = Object.keys(parameters).find(k => /\.WLANConfiguration\.\d+\.BeaconType$/.test(k));
        if (beacon) await task(d.serial_number, 'GetParameterValues', { parameter_names: [beacon] }).catch(() => {});
        await kick(d.serial_number);
        audit(user.username, 'ubah parameter', d.serial_number, x.label + ' (' + x.path + ')' + (x.sensitive ? ', nilai tidak dicatat' : ' = ' + value));
        return { queued: true };
    }],
    ['PUT', /^\/api\/autodiscovery$/, 'admin', ({ body, user }) => {
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('autodiscovery', ?)").run(body.on === true ? '1' : '0');
        audit(user.username, 'discovery otomatis ' + (body.on === true ? 'diaktifkan' : 'dimatikan'));
        return { ok: true };
    }]
];
function saveVendor(id, body, user) {
    const v = { id, ...reg.cleanVendor(body) };
    need(!cat.vendors().some(x => x.id !== id && x.name.toLowerCase() === v.name.toLowerCase()), 'Nama kategori sudah dipakai.', 409);
    cat.put('vendor', v); catalogChanged();
    audit(user.username, 'simpan kategori modem', v.name);
    return v;
}
function saveModel(id, body, user) {
    const m = { id, ...reg.cleanModel(body, cat.vendors()) };
    const key = x => [x.productClass, x.hardware, x.software, x.oui].join('|').toLowerCase();
    need(!cat.models().some(x => x.id !== id && key(x) === key(m)), 'Model dengan product class dan versi yang sama sudah ada.', 409);
    cat.put('model', m); catalogChanged();
    audit(user.username, 'simpan model perangkat', m.modelName);
    return m;
}
function saveParam(id, body, user, old) {
    const p = reg.cleanParam(body, cat.vendors(), cat.models());
    need(!cat.params().some(x => x.id !== id && x.key === p.key && x.vendorId === p.vendorId && x.modelId === p.modelId), 'Parameter dengan nama ini sudah ada pada tingkat yang sama.', 409);
    const unchanged = old && JSON.stringify(old.paths) === JSON.stringify(p.paths); // path berubah = harus diuji ulang
    const item = { id, ...p, testedAt: unchanged ? old.testedAt || '' : '', testedOn: unchanged ? old.testedOn || '' : '' };
    cat.put('param', item); catalogChanged();
    audit(user.username, 'simpan parameter', p.key, reg.levelOf(p) + (p.access === 'rw' ? ', baca/tulis' : ', hanya baca'));
    return item;
}

async function handle(req, res) {
    const local = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
    // X-Real-IP diisi reverse proxy: permintaan dari luar tidak boleh mengaku localhost (yang tanpa 2FA)
    need(EXTRA_HOSTS.includes(req.headers.host) || (req.headers['x-real-ip'] === undefined && local.includes(req.headers.host)), 'Host tidak dikenal.', 421); // cegah DNS rebinding
    const origins = [...local.map(h => 'http://' + h), ...EXTRA_HOSTS.map(h => 'https://' + h)];
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && STATIC[url.pathname]) {
        const [name, type] = STATIC[url.pathname];
        res.writeHead(200, { ...HEADERS, 'Content-Type': type + '; charset=utf-8' });
        return res.end(fs.readFileSync(path.join(PUBLIC, name)));
    }
    if (url.pathname.startsWith('/api/integrations/billing/')) return billingApi(req, res, url); // tanpa cookie, jadi di luar aturan CSRF
    if (req.method !== 'GET') { // cegah CSRF
        need(req.headers['x-requested-with'] === 'panel', 'Permintaan ditolak.', 403);
        need(!req.headers.origin || origins.includes(req.headers.origin), 'Origin ditolak.', 403);
    }
    if (url.pathname === '/api/login-config' && req.method === 'GET') return sendJson(res, 200, { totp: totpEnabled() });
    if (url.pathname === '/api/login' && req.method === 'POST') return login(req, res);
    if (url.pathname === '/api/logout' && req.method === 'POST') {
        sessions.delete(tokenOf(req));
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'panel_session=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/' });
    }
    for (const [method, pattern, role, handler] of routes) {
        const m = req.method === method && url.pathname.match(pattern);
        if (!m) continue;
        const user = currentUser(req);
        need(user, 'Silakan masuk.', 401);
        need(ROLES[user.role] >= ROLES[role], 'Anda tidak punya hak untuk tindakan ini.', 403);
        const body = method === 'POST' || method === 'PUT' ? await readBody(req) : {};
        return sendJson(res, 200, await handler({ user, body, req, query: url.searchParams, args: m.slice(1).map(a => { try { return decodeURIComponent(a); } catch { throw new HttpError(400, 'URL tidak valid.'); } }) }));
    }
    throw new HttpError(404, 'Tidak ditemukan.');
}

/* ---------- API integrasi Billing (server ke server) ---------- */
// Baca selalu; ubah WiFi dan restart hanya bila admin mengizinkan token buatan panel.
// Mati kecuali BILLING_API_TOKEN (minimal 32 karakter) diisi. Tidak pernah mengirim nilai rahasia.
const BILLING_TOKEN = process.env.BILLING_API_TOKEN || '';
const sha = v => crypto.createHash('sha256').update(v).digest();
let billingWindow = { at: 0, ok: 0, bad: 0 };
// Informasi tambahan untuk cache Billing. Hanya yang dilaporkan modem; password/kunci TIDAK pernah dibaca di sini.
function billingExtra(d) {
    const p = params(d), keys = keysOf(d);
    const str = v => (v === null || v === undefined ? '' : String(v));
    const first = re => { for (const k of keys) if (re.test(k) && str(p[k]) !== '' && str(p[k]) !== '0.0.0.0' && str(p[k]) !== '00:00:00:00:00:00') return str(p[k]); return ''; };
    const radios = {};
    for (const k of keys) {
        const m = k.match(/^InternetGatewayDevice\.LANDevice\.1\.WLANConfiguration\.(\d+)\.(SSID|Enable|Channel|Standard|BeaconType|TotalAssociations)$/);
        if (m) (radios[m[1]] = radios[m[1]] || {})[m[2]] = str(p[k]);
    }
    const wifi = Object.entries(radios).filter(([, r]) => r.SSID).sort(([a], [b]) => a - b).map(([index, r]) => {
        const channel = parseInt(r.Channel, 10) || 0;
        // channel di atas 14 pasti 5 GHz; tanpa channel dipakai standar, lalu nomor instans (5 ke atas = radio kedua)
        const five = channel > 14 || (!channel && (/(^|[,/ ])(a|ac)($|[,/ ])/i.test(r.Standard || '') || Number(index) >= 5));
        return {
            index: Number(index), band: five ? '5' : '2.4', ssid: r.SSID, enabled: r.Enable === undefined || r.Enable === '' ? null : /^(1|true)$/i.test(r.Enable),
            channel: channel || null, security: r.BeaconType || '', clients: r.TotalAssociations === undefined || r.TotalAssociations === '' ? null : parseInt(r.TotalAssociations, 10) || 0
        };
    });
    const hosts = activeHosts(d);
    const txKey = keys.find(k => /(Epon|Gpon|GponInteraf|WANPON)\w*InterfaceConfig\.TXPower$/i.test(k));
    const txRaw = txKey ? parseFloat(p[txKey]) : NaN;
    const tx = isNaN(txRaw) || txRaw === 0 ? null : (txKey.includes('X_CT-COM') ? dbm(txRaw) : txRaw);
    const WANC = '\\.WAN(?:PPP|IP)Connection\\.\\d+\\.';
    return {
        deviceId: d.serial_number, oui: d.oui || '',
        mac: first(/LANEthernetInterfaceConfig\.1\.MACAddress$/) || first(new RegExp(WANC + 'MACAddress$')) || first(/WLANConfiguration\.1\.BSSID$/),
        lanIp: first(/LANHostConfigManagement\.IPInterface\.1\.IPInterfaceIPAddress$/),
        gateway: first(new RegExp(WANC + '(DefaultGateway|RemoteIPAddress)$')),
        dns: first(new RegExp(WANC + 'DNSServers$')),
        wanStatus: first(/WANPPPConnection\.\d+\.ConnectionStatus$/) || first(/WANIPConnection\.\d+\.ConnectionStatus$/),
        uptime: str(p[IGD + 'DeviceInfo.UpTime']), cpu: str(p[IGD + 'DeviceInfo.ProcessStatus.CPUUsage']),
        memTotal: str(p[IGD + 'DeviceInfo.MemoryStatus.Total']), memFree: str(p[IGD + 'DeviceInfo.MemoryStatus.Free']),
        txPower: tx, wifi, hosts: hosts.slice(0, 32)
    };
}
function billingDevice(d) {
    const s = summary(d, []), c = contextOf(d), p = params(d);
    const clients = Object.keys(p).filter(k => /WLANConfiguration\.\d+\.TotalAssociations$/.test(k));
    return {
        sn: s.sn, manufacturer: s.manufacturer, productClass: s.model,
        vendor: c.vendor.id !== 'generic' ? c.vendor.name : s.manufacturer,
        model: c.model ? c.model.modelName : s.model,
        hardware: p[IGD + 'DeviceInfo.HardwareVersion'] || '', software: p[IGD + 'DeviceInfo.SoftwareVersion'] || '',
        online: s.online, seen: s.seen, lastInform: s.lastInform,
        ip: d.ip_address || '', wanIp: firstOf(d, 'wan_services', 'ip_path') || '', pppoe: s.pppoe || '', ssid: s.ssid || p[IGD + 'LANDevice.1.WLANConfiguration.1.SSID'] || '',
        clients: clients.length ? clients.reduce((n, k) => n + (parseInt(p[k], 10) || 0), 0) : null,
        rx: s.rx, temp: s.temp, problems: s.problems, informInterval: intervalOf(d), acsUrl: String(params(d)[ACS_URL] || '').replace(/\/\/[^/@]*@/, '//'), ...billingExtra(d)
    };
}
// token dari UI disimpan sebagai hash di sebelah database akun; BILLING_API_TOKEN tetap berlaku bila diisi
const BILLING_FILE = path.join(DATA, 'billing-token.json');
const billingSaved = () => { try { return JSON.parse(fs.readFileSync(BILLING_FILE, 'utf8')); } catch { return null; } };

// Summon: hanya memanggil modem (Connection Request), tidak membuat tugas atau mengubah konfigurasi
const summoned = new Map(); // serial -> waktu panggilan terakhir
const CR_USER = IGD + 'ManagementServer.ConnectionRequestUsername';
const CR_PASS = IGD + 'ManagementServer.ConnectionRequestPassword';
const crScan = { running: false, total: 0, done: 0, autoReset: false, autoQueued: 0, startedAt: '', finishedAt: '', results: new Map(), resetAt: new Map() };
async function queueCrReset(sn, doKick) {
    await task(sn, 'SetParameterValues', { parameters: { [CR_USER]: '', [CR_PASS]: '' } });
    await task(sn, 'GetParameterValues', { parameter_names: [CR_USER] }).catch(() => {});
    if (doKick) await kick(sn);
    crScan.resetAt.set(sn, new Date().toISOString());
}
async function probeSummon(sn, timeoutMs = 15000) {
    const start = Date.now();
    let answered = false, rejected = false;
    try {
        const r = await fetch(UPSTREAM + '/api/refresh?sn=' + encodeURIComponent(sn), { method: 'POST', signal: AbortSignal.timeout(timeoutMs), headers: { 'X-API-Key': apiKey } });
        answered = r.ok;
        // 401 berarti ada yang menjawab di alamat modem, hanya kredensial panggilannya tidak cocok
        rejected = !r.ok && /\b401\b|Kredensial Connection Request/i.test(await r.text());
    } catch { /* tidak menjawab */ }
    const ms = Date.now() - start;
    const status = answered ? 'ok' : rejected ? 'rejected' : 'timeout';
    crScan.results.set(sn, { status, ms, at: new Date().toISOString() });
    return { answered, rejected, ms, status };
}
async function summonDevice(sn, actor) {
    const d = await findDevice(sn);
    need(Date.now() - (summoned.get(d.serial_number) || 0) >= Math.min(GAP_MS, 10000), 'Tunggu beberapa detik sebelum memanggil modem ini lagi.', 429);
    summoned.set(d.serial_number, Date.now());
    const r = await probeSummon(d.serial_number, 15000);
    if (actor) audit(actor, 'summon', d.serial_number, (r.answered ? 'menjawab' : r.rejected ? 'ditolak (401)' : 'tidak menjawab') + ' (' + (r.ms / 1000).toFixed(1) + ' dtk)');
    return { answered: r.answered, rejected: r.rejected, ms: r.ms };
}
async function crOverview() {
    const all = await allDevices(true);
    const counts = { total: all.length, ok: 0, rejected: 0, timeout: 0, untested: 0 };
    const order = { rejected: 0, timeout: 1, untested: 2, ok: 3 };
    const devices = all.map(d => {
        const s = summary(d, []), r = crScan.results.get(s.sn);
        const status = r ? r.status : 'untested';
        counts[status]++;
        const resetAt = crScan.resetAt.get(s.sn) || '';
        return {
            sn: s.sn, model: s.model, pppoe: s.pppoe || '', ip: d.ip_address || '', online: s.online,
            status, ms: r ? r.ms : null, at: r ? r.at : '', resetAt, canReset: isTr098(d)
        };
    }).sort((a, b) => (order[a.status] - order[b.status]) || (Number(b.online) - Number(a.online)) || a.sn.localeCompare(b.sn));
    return { running: crScan.running, total: crScan.total, done: crScan.done, autoReset: crScan.autoReset, autoQueued: crScan.autoQueued, startedAt: crScan.startedAt, finishedAt: crScan.finishedAt, maxBatch: MAX_APPLY, counts, devices };
}
async function crStartScan(actor, autoReset = false) {
    need(!crScan.running, 'Pemeriksaan Connection Request masih berjalan.', 409);
    const list = (await allDevices(true)).filter(d => summary(d, []).online);
    need(list.length, 'Tidak ada modem online untuk diperiksa.', 409);
    crScan.running = true; crScan.total = list.length; crScan.done = 0; crScan.autoReset = !!autoReset; crScan.autoQueued = 0; crScan.startedAt = new Date().toISOString(); crScan.finishedAt = '';
    audit(actor, autoReset ? 'cek & auto-reset Connection Request' : 'cek Connection Request', '-', list.length + ' modem online');
    (async () => {
        try {
            for (let i = 0; i < list.length; i += 10) {
                await Promise.all(list.slice(i, i + 10).map(async d => {
                    const r = await probeSummon(d.serial_number, 6000);
                    if (autoReset && r.rejected && isTr098(d) && !crScan.resetAt.has(d.serial_number)) {
                        try { await queueCrReset(d.serial_number, false); crScan.autoQueued++; } catch { /* lanjut */ }
                    }
                    crScan.done++;
                }));
            }
        } finally {
            crScan.running = false;
            crScan.finishedAt = new Date().toISOString();
            if (autoReset && crScan.autoQueued) audit(actor, 'auto-reset Connection Request selesai', '-', 'antre ' + crScan.autoQueued);
        }
    })();
    return { started: true, total: list.length, autoReset: !!autoReset };
}
async function crReset(rawSerials, actor) {
    const serials = Array.isArray(rawSerials) ? [...new Set(rawSerials.map(String))] : [];
    need(serials.length >= 1 && serials.length <= MAX_APPLY, `Pilih 1–${MAX_APPLY} modem.`);
    const list = await allDevices(), results = [];
    for (const sn of serials) {
        const d = list.find(x => x.serial_number === sn);
        if (!d || !isTr098(d)) { results.push({ sn, status: 'skipped' }); continue; }
        try {
            await queueCrReset(sn, true);
            audit(actor, 'reset Connection Request', sn, 'kosongkan username/password CR');
            results.push({ sn, status: 'queued' });
        } catch { results.push({ sn, status: 'failed' }); }
    }
    return { results };
}
async function crResetAll(actor) {
    const all = await allDevices(true);
    const list = all.filter(d => isTr098(d) && (crScan.results.get(d.serial_number) || {}).status === 'rejected' && !crScan.resetAt.has(d.serial_number));
    let queued = 0, failed = 0;
    for (let i = 0; i < list.length; i += 10) {
        await Promise.all(list.slice(i, i + 10).map(async d => {
            try { await queueCrReset(d.serial_number, false); queued++; } catch { failed++; }
        }));
    }
    if (queued || failed) audit(actor, 'reset semua Connection Request 401', '-', 'antre ' + queued + ', gagal ' + failed);
    return { queued, failed, total: list.length };
}
async function billingSummon(res, sn) {
    const r = await summonDevice(sn);
    return sendJson(res, 200, { answered: r.answered, rejected: r.rejected });
}

// Pemindahan URL ACS ke alamat lokal server ini. Billing tidak bisa menentukan alamatnya: token yang bocor
// tidak boleh bisa mengalihkan modem ke server lain.
const ACS_URL = IGD + 'ManagementServer.URL';
const MOVE_MAX = 10;
const MOVE_PANEL_MAX = 20;
function lanUrl() {
    if (process.env.ACS_LAN_URL) return process.env.ACS_LAN_URL;
    const ip = Object.values(require('os').networkInterfaces()).flat()
        .find(a => a && a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address));
    need(ip, 'Alamat jaringan lokal server ACS tidak ditemukan. Isi ACS_LAN_URL.', 409);
    return 'http://' + ip.address + ':7547/';
}
const isTr098 = d => Object.keys(params(d)).some(k => k.startsWith(IGD));
const cleanAcsUrl = raw => String(raw || '').trim().replace(/\/\/[^/@]*@/, '//');
const PRIVATE_IPV4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.)/;
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
function classifyAcsUrl(raw, target) {
    const clean = cleanAcsUrl(raw);
    if (!clean) return 'unknown';
    let u, t;
    try { u = new URL(clean); } catch { return 'unknown'; }
    try { t = new URL(target); } catch { t = null; }
    if (t && u.host.toLowerCase() === t.host.toLowerCase()) return 'target';
    const host = u.hostname.toLowerCase();
    if (IPV4_RE.test(host)) return PRIVATE_IPV4.test(host) ? 'local_other' : 'public_ip';
    return 'domain';
}
async function acsUrlOverview() {
    let target = '';
    try { target = lanUrl(); } catch { /* belum terdeteksi */ }
    const all = await allDevices(true);
    const counts = { total: all.length, public_ip: 0, domain: 0, local_other: 0, target: 0, unknown: 0 };
    const order = { public_ip: 0, local_other: 1, domain: 2, unknown: 3, target: 4 };
    const devices = all.map(d => {
        const s = summary(d, []), url = cleanAcsUrl(params(d)[ACS_URL]);
        const kind = classifyAcsUrl(url, target);
        counts[kind]++;
        return {
            sn: s.sn, model: s.model, pppoe: s.pppoe || '', ip: d.ip_address || '',
            online: s.online, seen: s.seen, url, kind,
            movable: !!target && (kind === 'public_ip' || kind === 'local_other')
        };
    }).sort((a, b) => (order[a.kind] - order[b.kind]) || (Number(b.online) - Number(a.online)) || a.sn.localeCompare(b.sn));
    return { target, maxBatch: MOVE_PANEL_MAX, counts, devices };
}
async function readAcsUrls(actor, opts = {}) {
    const all = await allDevices(true);
    if (opts.sn) {
        const d = all.find(x => x.serial_number === String(opts.sn));
        need(d, 'Perangkat tidak ditemukan.', 404);
        await task(d.serial_number, 'GetParameterValues', { parameter_names: [ACS_URL] });
        const immediate = await kick(d.serial_number);
        audit(actor, 'baca URL ACS', d.serial_number, immediate ? 'dipanggil' : 'menunggu lapor');
        return { queued: 1, immediate };
    }
    const list = all.filter(d => isTr098(d) && (!opts.onlyUnknown || !cleanAcsUrl(params(d)[ACS_URL])));
    let queued = 0;
    for (let i = 0; i < list.length; i += 10) {
        await Promise.all(list.slice(i, i + 10).map(d => task(d.serial_number, 'GetParameterValues', { parameter_names: [ACS_URL] }).then(() => { queued++; }, () => {})));
    }
    audit(actor, 'baca URL ACS semua modem', '-', 'antre ' + queued);
    return { queued };
}
async function moveAcsUrls(rawSerials, actor, max = MOVE_MAX) {
    const serials = Array.isArray(rawSerials) ? [...new Set(rawSerials.map(String))] : [];
    need(serials.length >= 1 && serials.length <= max, `Pilih 1–${max} modem.`);
    const url = lanUrl(), results = [];
    const list = await allDevices();
    for (const sn of serials) {
        const d = list.find(x => x.serial_number === sn);
        const from = d ? cleanAcsUrl(params(d)[ACS_URL]) : '';
        const kind = classifyAcsUrl(from, url);
        // URL harus sudah diketahui dan bukan domain (domain dilindungi, tidak diubah ke IP lokal)
        if (!d || !from || kind === 'target' || kind === 'domain') {
            results.push({ sn, status: 'skipped', reason: kind === 'domain' ? 'domain' : kind === 'target' ? 'sudah lokal' : 'belum diketahui' });
            continue;
        }
        try {
            await task(sn, 'SetParameterValues', { parameters: { [ACS_URL]: url } });
            await task(sn, 'GetParameterValues', { parameter_names: [ACS_URL] }).catch(() => {});
            const immediate = await kick(sn);
            audit(actor, 'pindahkan URL ACS', sn, from + ' -> ' + url + (immediate ? ' (dipanggil)' : ''));
            results.push({ sn, status: 'queued', immediate });
        } catch { results.push({ sn, status: 'failed' }); }
    }
    return { url, results };
}
async function billingAcsRead(res) { return sendJson(res, 200, await readAcsUrls('(billing)', {})); }
async function billingAcsMove(req, res) {
    const body = await readBody(req);
    return sendJson(res, 200, await moveAcsUrls(body.serials, '(billing)'));
}

// perubahan massal jeda lapor berkala (PeriodicInformInterval), tidak ada parameter lain
let intervalRunning = false;
async function intervalOverview() {
    const all = await allDevices(true);
    const map = new Map();
    let unknown = 0;
    for (const d of all) {
        const s = intervalOf(d);
        if (!s) unknown++;
        else map.set(s, (map.get(s) || 0) + 1);
    }
    const buckets = [...map.entries()].sort((a, b) => a[0] - b[0]).map(([seconds, count]) => ({ seconds, count }));
    return { total: all.length, unknown, buckets };
}
async function setAllInformInterval(rawSeconds, actor, minSec = 300) {
    const seconds = Number(rawSeconds);
    need(Number.isInteger(seconds) && seconds >= minSec && seconds <= 86400, `Jeda lapor ${minSec}–86400 detik.`);
    need(!intervalRunning, 'Perubahan jeda lapor sebelumnya masih berjalan.', 409);
    intervalRunning = true;
    try {
        const all = await allDevices(true);
        // hanya modem TR-098 yang nilainya belum sama
        const list = all.filter(d => Object.keys(params(d)).some(k => k.startsWith(IGD)) && intervalOf(d) !== seconds);
        let queued = 0, failed = 0;
        for (let i = 0; i < list.length; i += 10) {
            await Promise.all(list.slice(i, i + 10).map(async d => {
                try {
                    // tanpa memanggil modem: diterapkan saat laporan berikutnya
                    await task(d.serial_number, 'SetParameterValues', { parameters: { [INTERVAL]: String(seconds) } });
                    await task(d.serial_number, 'GetParameterValues', { parameter_names: [INTERVAL] }).catch(() => {});
                    queued++;
                } catch { failed++; }
            }));
        }
        audit(actor, 'ubah jeda lapor semua modem', '-', seconds + ' dtk, antre ' + queued + ', gagal ' + failed);
        return { queued, failed, skipped: all.length - list.length };
    } finally { intervalRunning = false; }
}
async function billingInterval(req, res) {
    const body = await readBody(req);
    return sendJson(res, 200, await setAllInformInterval(body.seconds, '(billing)', 300));
}

const billingDone = new Map(); // Idempotency-Key -> { at, route }
const billingWrote = new Map(); // serial -> waktu perintah terakhir

async function billingWrite(req, res, route, sn, action) {
    const key = String(req.headers['idempotency-key'] || '');
    need(/^[A-Za-z0-9-]{16,64}$/.test(key), 'Idempotency-Key wajib diisi.');
    for (const [k, v] of billingDone) if (Date.now() - v.at > 10 * 60 * 1000) billingDone.delete(k);
    const done = billingDone.get(key);
    if (done) {
        need(done.route === route, 'Idempotency-Key sudah dipakai untuk permintaan lain.', 409);
        return sendJson(res, 200, { queued: true, repeated: true });
    }
    const body = await readBody(req);
    const d = await findDevice(sn);
    const parameters = {};
    let detail = '', ssidPath = '';
    if (action === 'wifi') {
        const w = wifiPaths(d);
        need(w, 'Modem belum melaporkan layanan WiFi. Tekan "Ambil info terbaru" di panel ACS.', 409);
        const ssid = String(body.ssid || '').trim(), pass = String(body.password || '');
        need(ssid || pass, 'Isi nama WiFi atau password baru.');
        need(ssid.length <= 32 && !/[\u0000-\u001f]/.test(ssid), 'Nama WiFi 1–32 karakter.');
        need(!pass || /^[\x20-\x7e]{8,63}$/.test(pass), 'Password WiFi 8–63 karakter.');
        need(!pass || w.password_path, 'Password modem ini tidak bisa diganti dari jarak jauh.', 409);
        ssidPath = w.ssid_path;
        if (ssid) parameters[ssidPath] = ssid;
        if (pass) {
            Object.assign(parameters, wifiSecurityParams(d, w.password_path));
            parameters[w.password_path] = pass;
        }
        detail = [ssid ? 'SSID: ' + ssid : '', pass ? 'password diganti' : ''].filter(Boolean).join(', ');
    }
    need(Date.now() - (billingWrote.get(d.serial_number) || 0) >= GAP_MS, 'Tunggu sebentar sebelum mengirim permintaan lagi ke modem ini.', 429);
    billingWrote.set(d.serial_number, Date.now());
    billingDone.set(key, { at: Date.now(), route });
    try {
        await (action === 'wifi' ? setWifi(d.serial_number, parameters, ssidPath) : task(d.serial_number, 'Reboot', {}));
    } catch (e) {
        billingDone.delete(key);
        billingWrote.delete(d.serial_number);
        throw e;
    }
    const kickedAt = Date.now();
    const immediate = await kick(d.serial_number);
    // untuk melacak jeda: gagal dipanggil berarti modem baru mengambil perintah saat laporan berkala berikutnya
    const called = 'modem dipanggil: ' + (immediate ? 'ya' : 'tidak') + ' (' + ((Date.now() - kickedAt) / 1000).toFixed(1) + ' dtk)';
    audit('(billing)', action === 'wifi' ? 'ubah WiFi' : 'reboot', d.serial_number, [detail, called].filter(Boolean).join(', '));
    return sendJson(res, 200, { queued: true, immediate });
}

async function billingApi(req, res, url) {
    const saved = billingSaved();
    need(BILLING_TOKEN.length >= 32 || saved, 'Tidak ditemukan.', 404);
    if (Date.now() - billingWindow.at >= 60000) billingWindow = { at: Date.now(), ok: 0, bad: 0 };
    need(billingWindow.bad < 20, 'Terlalu banyak percobaan.', 429);
    const given = (/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1] || '';
    const byEnv = BILLING_TOKEN.length >= 32 && crypto.timingSafeEqual(sha(given), sha(BILLING_TOKEN));
    const byUi = !!saved && crypto.timingSafeEqual(sha(given), Buffer.from(saved.hash, 'hex'));
    if (!byEnv && !byUi) {
        if (!billingWindow.bad++) audit('(billing)', 'token integrasi ditolak');
        throw new HttpError(401, 'Token tidak valid.');
    }
    need(++billingWindow.ok <= 240, 'Terlalu banyak permintaan.', 429);
    const route = url.pathname.slice('/api/integrations/billing'.length);
    const mayWrite = !!(byUi && saved.write);
    const act = req.method === 'POST' && route.match(/^\/devices\/([^/]+)\/(wifi|reboot)$/);
    if (act) {
        need(mayWrite, 'Billing belum diizinkan mengubah modem. Aktifkan di panel ACS: Integrasi Billing.', 403);
        let target;
        try { target = decodeURIComponent(act[1]); } catch { throw new HttpError(400, 'URL tidak valid.'); }
        return billingWrite(req, res, route, target, act[2]);
    }
    if (req.method === 'POST' && route === '/inform-interval') {
        need(mayWrite, 'Billing belum diizinkan mengubah modem. Aktifkan di panel ACS: Integrasi Billing.', 403);
        return billingInterval(req, res);
    }
    if (route === '/acs-url' && req.method === 'GET') return sendJson(res, 200, { url: lanUrl() });
    if (route === '/acs-url/read' || route === '/acs-url/move') {
        need(req.method === 'POST', 'Metode tidak didukung.', 405);
        need(mayWrite, 'Billing belum diizinkan mengubah modem. Aktifkan di panel ACS: Integrasi Billing.', 403);
        return route === '/acs-url/read' ? billingAcsRead(res) : billingAcsMove(req, res);
    }
    const call = req.method === 'POST' && route.match(/^\/devices\/([^/]+)\/summon$/);
    if (call) {
        let target;
        try { target = decodeURIComponent(call[1]); } catch { throw new HttpError(400, 'URL tidak valid.'); }
        return billingSummon(res, target);
    }
    need(req.method === 'GET', 'Metode tidak didukung.', 405);
    if (route === '/health') {
        const x = await snapshot();
        return sendJson(res, 200, { ok: true, service: 'acs-lite-panel', write: mayWrite, acs: x.acs, devices: x.counts.total, time: new Date().toISOString() });
    }
    if (route === '/devices') {
        const per = Math.min(Math.max(parseInt(url.searchParams.get('per'), 10) || 200, 1), 500);
        const list = [...await allDevices()].sort((a, b) => String(a.serial_number).localeCompare(String(b.serial_number)));
        const pages = Math.max(1, Math.ceil(list.length / per));
        const page = Math.max(parseInt(url.searchParams.get('page'), 10) || 1, 1);
        return sendJson(res, 200, { data: list.slice((page - 1) * per, page * per).map(billingDevice), total: list.length, page, pages });
    }
    const m = route.match(/^\/devices\/([^/]+)$/);
    need(m, 'Tidak ditemukan.', 404);
    let sn;
    try { sn = decodeURIComponent(m[1]); } catch { throw new HttpError(400, 'URL tidak valid.'); }
    const d = (await allDevices()).find(x => x.serial_number === sn);
    need(d, 'Perangkat tidak ditemukan.', 404);
    // detail: WAN dan parameter yang terbaca; yang sensitif tidak ikut
    return sendJson(res, 200, {
        ...billingDevice(d),
        uptime: params(d)[IGD + 'DeviceInfo.UpTime'] || '',
        hosts: detail(d).hosts.map(({ HostName, IPAddress, MACAddress, InterfaceType }) => ({ HostName, IPAddress, MACAddress, InterfaceType })),
        wans: wanList(d).map(({ name, kind, service, type, status, vlan, ip }) => ({ name, kind, service, type, status, vlan, ip })),
        parameters: features(d).filter(f => !f.sensitive && f.has && f.status === 'supported').map(({ label, category, value }) => ({ label, category, value }))
    });
}

async function addAdmin() {
    const ask = (q, hidden) => new Promise(resolve => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
        let muted = false;
        rl._writeToOutput = s => { if (!muted) process.stdout.write(s); };
        rl.question(q, a => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a); });
        muted = !!hidden;
    });
    const username = (await ask('Username admin: ')).trim();
    const password = await ask('Password (min. 10 karakter): ', true);
    const again = await ask('Ulangi password: ', true);
    try {
        checkUsername(username); checkPassword(password); need(password === again, 'Password tidak sama.');
    } catch (e) { console.error(e.message); process.exit(1); }
    const list = users(), old = list.find(u => u.username.toLowerCase() === username.toLowerCase());
    const u = { id: old ? old.id : crypto.randomUUID(), username, role: 'admin', ...newSecret(password), createdAt: old ? old.createdAt : new Date().toISOString(), totp: (old && old.totp) || newTotp(), totp_last: 0 };
    saveUsers([...list.filter(x => x.id !== u.id), u]);
    audit('(konsol)', 'buat/reset admin', username);
    console.log('Tersimpan.');
    showTotp(u);
}

const showTotp = u => console.log(`\nKunci 2FA akun "${u.username}" (dipakai bila panel dibuka lewat IP/domain):\n\n    ${u.totp.match(/.{4}/g).join(' ')}\n\nGoogle Authenticator > + > Masukkan kunci penyiapan > jenis "Berdasarkan waktu". Jangan dibagikan.`);

function resetTotp(name) {
    const list = users(), u = list.find(x => x.username.toLowerCase() === String(name || '').toLowerCase());
    if (!u) { console.error('Pengguna tidak ditemukan. Pakai: node server.js 2fa <username>'); process.exit(1); }
    Object.assign(u, { totp: newTotp(), totp_last: 0 });
    saveUsers(list);
    audit('(konsol)', 'buat/reset 2FA', u.username);
    showTotp(u);
}

function initEnv() {
    if (fs.existsSync(ENV_FILE)) { console.error('.env sudah ada; tidak ditimpa.'); process.exit(1); }
    loadApiKey();
    fs.writeFileSync(ENV_FILE, `PANEL_PORT=${PORT}\nACS_UPSTREAM=${UPSTREAM}\nACS_API_KEY=${apiKey}\n`, { mode: 0o600 });
    console.log('Dibuat:', ENV_FILE);
}

if (process.argv[2] === 'add-admin') addAdmin();
else if (process.argv[2] === '2fa') resetTotp(process.argv[3]);
else if (process.argv[2] === 'init-env') initEnv();
else {
    importOldUser();
    if (!users().length) { console.error('Belum ada pengguna. Jalankan: node server.js add-admin'); process.exit(1); }
    loadApiKey();
    http.createServer((req, res) => handle(req, res).catch(e => {
        if (!e.status) console.error(e);
        if (!res.headersSent) sendJson(res, e.status || 500, { error: e.status ? e.message : 'Kesalahan server.' });
    })).listen(PORT, '127.0.0.1', () => console.log(`ACS Panel: http://localhost:${PORT}/`));
    const quiet = e => { if (!e.status) console.error(e); };
    setInterval(() => { if (scans.size) allDevices().then(settle).catch(quiet); }, 15000).unref();
    setInterval(() => autoDiscover().catch(quiet), 60000).unref();
    refreshSnapshot();
    setInterval(() => {
        const watched = Date.now() - viewedAt < 10 * 60 * 1000 && Date.now() - (snap ? snap.at : 0) >= STATS_MS;
        if (watched || Date.now() - sampledAt >= SAMPLE_MS) refreshSnapshot();
    }, 30000).unref();
}
