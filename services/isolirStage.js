// Isolir bertahap: dilambatkan dulu (mode pengingat), lalu diblokir total bila setelah N hari belum dibayar.
// Pelanggan tahap blokir dipindah ke profil PPPoE kedua; buka isolir tetap lewat proses billing biasa.
const logger = require('../config/logger');
const { dbRun, dbGet, dbAll } = require('./dbService');
const portal = require('./isolirPortal');

const TAG = 'MTD-TAHAP';
const LIST = 'ISOLIR_BLOKIR';
const DAY = 24 * 60 * 60 * 1000;

const isolirProfile = () => require('../config/settingsManager').getSetting('isolir_profile', 'isolir');
const blockProfile = () => `${isolirProfile()}-BLOKIR`;
const fail = (message) => Object.assign(new Error(message), { status: 400 });
const toWords = (params) => Object.entries(params).map(([k, v]) => `=${k}=${v}`);

let ready = null;
function ensureSchema() {
    if (!ready) {
        ready = dbRun('CREATE TABLE IF NOT EXISTS isolir_stage (customer_id INTEGER PRIMARY KEY, since TEXT NOT NULL, blocked_at TEXT)')
            .catch((error) => { ready = null; throw error; });
    }
    return ready;
}

async function connectTo(routerId) {
    const row = await dbGet('SELECT * FROM routers WHERE id = ? AND is_active = 1', [routerId]);
    const conn = row && await require('../config/mikrotik').getMikrotikConnection(row);
    if (!conn) throw new Error('Router tidak bisa dihubungi.');
    return conn;
}

async function removeRules(conn) {
    for (const path of ['/ip/firewall/filter', '/ip/firewall/nat', '/ip/firewall/address-list']) {
        for (const row of (await conn.write(`${path}/print`)).filter((r) => String(r.comment || '').startsWith(TAG))) {
            await conn.write(`${path}/remove`, [`=.id=${row['.id']}`]);
        }
    }
}

/** Profil blokir dan aturannya. Hanya mengenai address-list ISOLIR_BLOKIR. */
async function setupRouter(conn, cfg) {
    const profiles = await conn.write('/ppp/profile/print');
    const base = profiles.find((p) => p.name === isolirProfile());
    if (!base) throw fail(`Profil "${isolirProfile()}" belum ada. Aktifkan pengingat dulu.`);
    const params = { name: blockProfile(), 'address-list': LIST };
    for (const key of ['local-address', 'remote-address', 'dns-server']) if (base[key]) params[key] = base[key];
    const old = profiles.find((p) => p.name === params.name);
    if (old) await conn.write('/ppp/profile/set', [`=.id=${old['.id']}`, ...toWords(params)]);
    else await conn.write('/ppp/profile/add', toWords({ ...params, comment: TAG }));

    await removeRules(conn);
    const allow = (await portal.existingSetup(conn)).allowList || portal.ALLOW;
    const label = (text) => ({ comment: `${TAG}: ${text}` });
    const listed = new Set((await conn.write('/ip/firewall/address-list/print')).filter((r) => r.list === allow).map((r) => r.address));
    for (const address of new Set([cfg.billingIp, portal.publicHost(), ...portal.PAYMENT_HOSTS].filter(Boolean))) {
        if (!listed.has(address)) await conn.write('/ip/firewall/address-list/add', toWords({ list: allow, address, ...label('boleh diakses') }));
    }

    const source = { chain: 'forward', 'src-address-list': LIST };
    const filter = [
        { ...source, 'dst-address-list': allow, action: 'accept', ...label('billing, pembayaran, bank') },
        { ...source, protocol: 'udp', 'dst-port': '53', action: 'accept', ...label('DNS') },
        { ...source, protocol: 'tcp', 'dst-port': '53', action: 'accept', ...label('DNS tcp') },
        { ...source, protocol: 'tcp', action: 'reject', 'reject-with': 'tcp-reset', ...label('tolak TCP lain') },
        { ...source, action: 'drop', ...label('blokir total') }
    ];
    const nat = [
        { chain: 'srcnat', 'src-address-list': LIST, 'dst-address': cfg.billingIp, action: 'accept', ...label('jangan NAT ke billing') },
        { chain: 'dstnat', 'src-address-list': LIST, protocol: 'tcp', 'dst-port': '80', 'dst-address-list': `!${allow}`, action: 'dst-nat', 'to-addresses': cfg.billingIp, 'to-ports': cfg.redirectPort, ...label('alihkan ke halaman tagihan') }
    ];
    // DNS lewat router supaya IP subdomain bank di daftar izin ikut terisi
    if ((await conn.write('/ip/dns/print'))[0]?.['allow-remote-requests'] === 'true') {
        for (const protocol of ['udp', 'tcp']) {
            nat.push({ chain: 'dstnat', 'src-address-list': LIST, protocol, 'dst-port': '53', action: 'redirect', 'to-ports': '53', ...label('DNS lewat router') });
        }
    }
    for (const [path, rules] of [['/ip/firewall/filter', filter], ['/ip/firewall/nat', nat]]) {
        const anchor = (await conn.write(`${path}/print`)).find((r) => r.dynamic !== 'true' && !String(r.comment || '').startsWith(TAG));
        for (const rule of rules) await conn.write(`${path}/add`, [...toWords(rule), ...(anchor ? [`=place-before=${anchor['.id']}`] : [])]);
    }
}

/** Pindahkan akun PPPoE antar profil lalu putuskan sesinya. Akun di profil lain tidak disentuh. */
async function moveSecrets(conn, names, from, to) {
    if (!names.length) return [];
    const secrets = new Map((await conn.write('/ppp/secret/print')).map((s) => [s.name, s]));
    const moved = [];
    for (const name of names) {
        const secret = secrets.get(name);
        if (!secret || secret.profile !== from) continue;
        await conn.write('/ppp/secret/set', [`=.id=${secret['.id']}`, `=profile=${to}`]);
        moved.push(name);
    }
    if (moved.length) {
        for (const session of (await conn.write('/ppp/active/print')).filter((a) => moved.includes(a.name))) {
            await conn.write('/ppp/active/remove', [`=.id=${session['.id']}`]);
        }
    }
    return moved;
}

async function usernamesOf(customer) {
    const extra = await require('./customerConnections').list(customer.id).catch(() => []);
    return [customer.pppoe_username, ...extra.map((r) => r.pppoe_username)].filter(Boolean);
}

/** Dijalankan berkala: catat yang baru diisolir, blokir yang sudah lewat batas. */
async function run({ now = Date.now(), connect = connectTo, cfg = portal.config() } = {}) {
    if (!cfg.stage) return { moved: 0 };
    await ensureSchema();
    await dbRun("DELETE FROM isolir_stage WHERE customer_id NOT IN (SELECT id FROM customers WHERE status = 'suspended')");
    await dbRun("INSERT OR IGNORE INTO isolir_stage (customer_id, since) SELECT id, ? FROM customers WHERE status = 'suspended'", [new Date(now).toISOString()]);
    const limit = new Date(now - Number(cfg.stage.days) * DAY).toISOString();
    const due = await dbAll(`SELECT c.id, c.pppoe_username FROM isolir_stage s JOIN customers c ON c.id = s.customer_id
        WHERE s.since <= ? AND (c.router_id IS NULL OR c.router_id = ?)`, [limit, cfg.routerId]);
    if (!due.length) return { moved: 0 };

    const owners = new Map();
    for (const customer of due) for (const name of await usernamesOf(customer)) owners.set(name, customer.id);
    const moved = await moveSecrets(await connect(cfg.routerId), [...owners.keys()], isolirProfile(), blockProfile());
    for (const id of new Set(moved.map((name) => owners.get(name)))) {
        await dbRun('UPDATE isolir_stage SET blocked_at = ? WHERE customer_id = ?', [new Date(now).toISOString(), id]);
    }
    if (moved.length) logger.info(`[ISOLIR] diblokir total setelah ${cfg.stage.days} hari: ${moved.join(', ')}`);
    return { moved: moved.length };
}

async function enable(conn, cfg, days) {
    if (!cfg.reminder) throw fail('Aktifkan mode pengingat dulu: itu tahap pertamanya.');
    if (!/^\d{1,2}$/.test(String(days)) || Number(days) < 1 || Number(days) > 60) throw fail('Jumlah hari 1 sampai 60.');
    await setupRouter(conn, cfg);
    await ensureSchema();
    portal.save({ ...cfg, stageDays: String(days), stage: { days: Number(days) } });
}

/** Matikan: yang sudah diblokir kembali ke profil isolir biasa, aturan tahap dihapus. */
async function disable(conn, cfg = portal.config()) {
    await ensureSchema();
    const blocked = (await conn.write('/ppp/secret/print')).filter((s) => s.profile === blockProfile()).map((s) => s.name);
    const moved = await moveSecrets(conn, blocked, blockProfile(), isolirProfile());
    await removeRules(conn);
    await dbRun('DELETE FROM isolir_stage');
    portal.save({ ...cfg, stage: null });
    return moved.length;
}

async function clear(customerId) {
    await ensureSchema();
    await dbRun('DELETE FROM isolir_stage WHERE customer_id = ?', [customerId]);
}

/** Untuk halaman isolir: sudah diblokir, atau kapan akan diblokir. */
async function status(customerId, cfg = portal.config()) {
    if (!cfg.stage || !customerId) return null;
    await ensureSchema();
    const row = await dbGet('SELECT * FROM isolir_stage WHERE customer_id = ?', [customerId]);
    if (!row) return null;
    return { blocked: !!row.blocked_at, blockAt: Date.parse(row.since) + Number(cfg.stage.days) * DAY };
}

let job = null;
function start() {
    if (job) return;
    const tick = () => run().catch((error) => logger.error(`[ISOLIR] tahap blokir gagal: ${error.message}`));
    job = require('node-cron').schedule('*/30 * * * *', tick);
    setTimeout(tick, 60 * 1000).unref();
}

module.exports = { setupRouter, run, enable, disable, clear, status, start, blockProfile, LIST, TAG };
