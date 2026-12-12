/**
 * Perintah WhatsApp "offline": daftar akun PPPoE yang sedang offline, dibaca LANGSUNG dari MikroTik
 * (tanpa cache) lalu disandingkan dengan nama pelanggan. Hanya membaca (print). Penyaringan hak akses
 * (admin / teknisi terdaftar) dilakukan pemanggil di config/whatsapp.js.
 */
const logger = require('../config/logger');

const deps = {};
const MAX_ROWS = 60;
const CHUNK = 3000;
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

const isCommand = (text) => /^[!/]?offline(\s|$)/i.test(String(text || '').trim());
const filterOf = (text) => String(text || '').trim().replace(/^[!/]?offline/i, '').trim().toLowerCase();
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

/** "jan/02/2026 12:00:00" (format RouterOS) -> Date; null bila tidak terbaca. */
function parseLogout(value) {
    const m = String(value || '').match(/^([a-z]{3})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/i);
    if (!m || !(m[1].toLowerCase() in MONTHS)) return null;
    return new Date(+m[3], MONTHS[m[1].toLowerCase()], +m[2], +m[4], +m[5], +m[6]);
}

function ago(date, now) {
    const min = Math.max(0, Math.round((now - date) / 60000));
    if (min < 1) return 'baru saja';
    if (min < 60) return `${min} menit`;
    if (min < 1440) return `${Math.floor(min / 60)} jam ${min % 60} mnt`;
    return `${Math.floor(min / 1440)} hari ${Math.floor((min % 1440) / 60)} jam`;
}

async function loadRouters() {
    const { dbAll } = require('./dbService');
    return dbAll('SELECT id, name FROM routers WHERE is_active = 1 ORDER BY id');
}

async function loadCustomers() {
    const { dbAll } = require('./dbService');
    const rows = await dbAll(`SELECT c.pppoe_username AS u, c.name, c.status, o.name AS odp FROM customers c
        LEFT JOIN odps o ON o.id = c.odp_id WHERE c.pppoe_username IS NOT NULL AND c.pppoe_username <> ''`);
    return new Map(rows.map((r) => [String(r.u).toLowerCase(), r]));
}

/** Baca langsung dari tiap router aktif. Router yang gagal dicatat, tidak menggagalkan yang lain. */
async function readRouters() {
    const getConn = deps.getConnection || require('../config/mikrotik').getMikrotikConnection;
    const routers = await (deps.loadRouters || loadRouters)();
    const targets = routers.length ? routers : [null];
    const offline = [], failed = [];
    let secrets = 0, active = 0, disabled = 0;
    for (const router of targets) {
        const label = router ? router.name : 'MikroTik';
        try {
            const conn = await withTimeout(getConn(router), 15000);
            if (!conn) throw new Error('tidak terhubung');
            const secretRows = await withTimeout(conn.write('/ppp/secret/print', ['=.proplist=name,disabled,comment,last-logged-out']), 20000);
            const activeRows = await withTimeout(conn.write('/ppp/active/print', ['=.proplist=name']), 20000);
            const online = new Set(activeRows.map((r) => String(r.name).toLowerCase()));
            for (const s of secretRows) {
                secrets += 1;
                if (online.has(String(s.name).toLowerCase())) { active += 1; continue; }
                if (s.disabled === 'true') { disabled += 1; continue; }
                offline.push({ name: s.name, comment: s.comment || '', lastLogout: s['last-logged-out'] || '', router: label });
            }
        } catch (error) {
            logger.warn(`[OFFLINE-CMD] router ${label}: ${error.message}`);
            failed.push(label);
        }
    }
    return { offline, failed, secrets, active, disabled, multiRouter: targets.length > 1 };
}

function build(data, customers, filter, now) {
    const rows = data.offline.map((r) => {
        const c = customers.get(String(r.name).toLowerCase());
        return { ...r, customer: c ? c.name : '', odp: c && c.odp ? c.odp : '', at: parseLogout(r.lastLogout) };
    }).filter((r) => !filter || [r.name, r.customer, r.odp, r.comment, r.router].some((v) => String(v || '').toLowerCase().includes(filter)));
    // yang paling baru putus di atas; tanpa catatan waktu di bawah
    rows.sort((a, b) => (b.at ? b.at.getTime() : -1) - (a.at ? a.at.getTime() : -1));

    const clock = now.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit' }).replace(':', '.');
    const head = [`📴 *PPPoE OFFLINE* (langsung dari MikroTik, ${clock} WIB)`];
    if (filter) head.push(`Filter: _${filter}_`);
    head.push(`Offline: *${rows.length}*${filter ? ` dari ${data.offline.length}` : ''} · Online: ${data.active} · Total akun: ${data.secrets}${data.disabled ? ` · Nonaktif/isolir: ${data.disabled}` : ''}`);
    if (data.failed.length) head.push(`⚠️ Router tidak terjangkau: ${data.failed.join(', ')} (datanya tidak ikut)`);

    const lines = rows.slice(0, MAX_ROWS).map((r, i) => {
        const who = r.customer ? `${r.name} (${r.customer})` : r.name;
        const extra = [r.odp, data.multiRouter ? r.router : '', r.at ? `putus ${ago(r.at, now)} lalu` : (r.lastLogout ? `putus ${r.lastLogout}` : '')].filter(Boolean).join(' · ');
        return `${i + 1}. ${who}${extra ? `\n    ${extra}` : ''}`;
    });
    if (!rows.length) lines.push(filter ? 'Tidak ada akun offline yang cocok dengan filter.' : '✅ Semua akun PPPoE sedang online.');
    if (rows.length > MAX_ROWS) lines.push(`... dan ${rows.length - MAX_ROWS} akun lainnya. Persempit dengan _offline nama/ODP_.`);
    return [...head, '', ...lines].join('\n');
}

/** Pecah pesan panjang pada batas baris. */
function split(text) {
    const parts = [];
    let cur = '';
    for (const line of text.split('\n')) {
        if (cur && (cur + '\n' + line).length > CHUNK) { parts.push(cur); cur = line; } else cur = cur ? cur + '\n' + line : line;
    }
    if (cur) parts.push(cur);
    return parts;
}

/** Hasil: array pesan siap kirim. */
async function reply(text, now = new Date()) {
    const { getSetting } = require('../config/settingsManager');
    if (!deps.skipAuthModeCheck && getSetting('user_auth_mode', 'mikrotik') === 'radius') {
        return ['ℹ️ Autentikasi memakai RADIUS, daftar offline tidak dibaca dari MikroTik.'];
    }
    const filter = filterOf(text);
    const data = await readRouters();
    if (data.failed.length && !data.secrets) return ['❌ Tidak dapat membaca data dari MikroTik. Router tidak terjangkau: ' + data.failed.join(', ')];
    const customers = await (deps.loadCustomers || loadCustomers)().catch(() => new Map());
    return split(build(data, customers, filter, now));
}

module.exports = { deps, isCommand, filterOf, parseLogout, build, split, reply };
