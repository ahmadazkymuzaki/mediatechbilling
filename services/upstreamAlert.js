/**
 * Pengumuman gangguan upstream. Billing membaca rute default yang aktif di MikroTik; bila tidak lagi lewat
 * gateway utama (mis. iForte down dan trafik pindah ke Starlink), HTTP port 80 pelanggan dialihkan SEKALI per
 * beberapa menit ke halaman pengumuman. Tidak mengubah rute atau jalur internet sama sekali.
 * Semua aturan di router ditandai komentar MTD-GANGGUAN dan hanya mengenai address-list sumber pelanggan.
 */
const http = require('http');
const logger = require('../config/logger');
const settingsManager = require('../config/settingsManager');

const TAG = 'MTD-GANGGUAN';
const SEEN = 'MTD-SUDAH-INFO';
const KEY = 'upstream_alert';
const fail = (message) => Object.assign(new Error(message), { status: 400 });
const toWords = (params) => Object.entries(params).map(([k, v]) => `=${k}=${v}`);
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const isIp = (value) => { const m = IPV4.exec(String(value || '')); return !!m && m.slice(1).every((n) => Number(n) <= 255); };

const DEFAULTS = {
    routerId: '', mode: 'off', forced: false,
    primaryGateway: '', sourceList: 'IP LOKAL', billingIp: '', announcePort: '8857',
    repeatMinutes: '30', failThreshold: '3', recoverThreshold: '2',
    title: 'Gangguan pada jaringan utama',
    textBackup: 'Jaringan utama kami sedang terganggu di sisi penyedia. Internet Anda tetap berjalan lewat jalur cadangan, namun kecepatan bisa lebih rendah dari biasanya. Tim kami sedang menangani.',
    textDown: 'Saat ini terjadi gangguan pada jaringan penyedia kami sehingga internet belum dapat digunakan. Tim kami sedang menangani dan akan memulihkan secepatnya.',
    active: false, reason: null, since: null
};

const config = () => ({ ...DEFAULTS, ...(settingsManager.getSetting(KEY, {}) || {}) });
const save = (cfg) => settingsManager.setSetting(KEY, cfg);

function validate(input = {}) {
    const text = (key, max) => String(input[key] ?? '').trim().slice(0, max);
    const number = (key, min, max, label) => {
        const value = text(key, 6);
        if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) throw fail(`${label} harus angka ${min}-${max}.`);
        return value;
    };
    const out = {
        routerId: text('routerId', 20), mode: input.mode === 'auto' ? 'auto' : 'off',
        primaryGateway: text('primaryGateway', 45).split('%')[0], sourceList: text('sourceList', 40), billingIp: text('billingIp', 45),
        title: text('title', 80), textBackup: text('textBackup', 400), textDown: text('textDown', 400)
    };
    if (out.mode === 'auto' || out.routerId) {
        if (!out.routerId) throw fail('Pilih router terlebih dahulu.');
        if (!isIp(out.primaryGateway)) throw fail('Gateway utama harus alamat IP, mis. 223.25.110.133.');
        if (!isIp(out.billingIp)) throw fail('IP server billing tidak valid.');
        if (!/^[\w .-]{1,40}$/.test(out.sourceList)) throw fail('Nama daftar alamat pelanggan tidak valid.');
    }
    out.announcePort = number('announcePort', 1024, 65535, 'Port pengumuman');
    out.repeatMinutes = number('repeatMinutes', 5, 240, 'Interval pengumuman (menit)');
    out.failThreshold = number('failThreshold', 2, 10, 'Jumlah cek gagal');
    out.recoverThreshold = number('recoverThreshold', 1, 10, 'Jumlah cek pulih');
    if (!out.title || !out.textBackup || !out.textDown) throw fail('Judul dan kedua teks pengumuman wajib diisi.');
    const portal = require('./isolirPortal').config();
    if (out.announcePort === String(portal.appPort) || out.announcePort === String(portal.redirectPort)) throw fail('Port pengumuman harus berbeda dari port aplikasi dan port pengalih isolir.');
    return out;
}

/** Rute default aktif di tabel main -> normal | backup | down. Hanya membaca. */
async function detect(conn, cfg) {
    const routes = (await conn.write('/ip/route/print')).filter((r) => r['dst-address'] === '0.0.0.0/0'
        && r.active === 'true' && (r['routing-table'] || 'main') === 'main' && r.disabled !== 'true');
    if (!routes.length) return { state: 'down', gateway: '' };
    const gateways = routes.map((r) => String(r['immediate-gw'] || r.gateway || ''));
    const primary = gateways.some((g) => g.split('%')[0] === cfg.primaryGateway);
    return { state: primary ? 'normal' : 'backup', gateway: gateways.join(', ') };
}

async function removeRules(conn) {
    let removed = 0;
    for (const path of ['/ip/firewall/nat', '/ip/firewall/address-list']) {
        for (const row of (await conn.write(`${path}/print`)).filter((r) => String(r.comment || '').startsWith(TAG))) {
            await conn.write(`${path}/remove`, [`=.id=${row['.id']}`]);
            removed += 1;
        }
    }
    return removed;
}

async function applyRules(conn, cfg) {
    const lists = new Set((await conn.write('/ip/firewall/address-list/print')).map((r) => r.list));
    if (!lists.has(cfg.sourceList)) throw fail(`Daftar alamat "${cfg.sourceList}" tidak ada di router. Isi dengan daftar yang berisi IP pelanggan.`);
    await removeRules(conn);
    const label = (text) => ({ comment: `${TAG}: ${text}` });
    const nat = await conn.write('/ip/firewall/nat/print');
    // jangan NAT ke billing: harus di depan masquerade umum
    const anchor = nat.find((r) => r.chain === 'srcnat' && r.dynamic !== 'true' && !String(r.comment || '').startsWith(TAG));
    await conn.write('/ip/firewall/nat/add', [
        ...toWords({ chain: 'srcnat', 'src-address-list': cfg.sourceList, 'dst-address': cfg.billingIp, action: 'accept', ...label('jangan NAT ke billing') }),
        ...(anchor ? [`=place-before=${anchor['.id']}`] : [])
    ]);
    // aturan dstnat ditaruh paling akhir supaya aturan isolir yang lebih dulu tetap menang
    await conn.write('/ip/firewall/nat/add', toWords({ chain: 'dstnat', 'src-address-list': SEEN, protocol: 'tcp', 'dst-port': '80', action: 'accept', ...label('sudah diberi tahu, lewati') }));
    await conn.write('/ip/firewall/nat/add', toWords({
        chain: 'dstnat', 'src-address-list': cfg.sourceList, protocol: 'tcp', 'dst-port': '80', 'dst-address': `!${cfg.billingIp}`,
        action: 'dst-nat', 'to-addresses': cfg.billingIp, 'to-ports': cfg.announcePort, ...label('alihkan ke halaman pengumuman')
    }));
}

// ---- pengalih HTTP khusus pengumuman ----
let server = null;
const seen = new Map(); // ip -> waktu terakhir dicatat, supaya router tidak dibanjiri perintah

const clientIp = (req) => String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
const pageUrl = (cfg) => `http://${cfg.billingIp}:${require('./isolirPortal').config().appPort}/pengumuman-gangguan`;

const deps = {};
async function connectTo(routerId) {
    const row = await require('./dbService').dbGet('SELECT * FROM routers WHERE id = ? AND is_active = 1', [routerId]);
    const conn = row && await require('../config/mikrotik').getMikrotikConnection(row);
    if (!conn) throw new Error('Router tidak bisa dihubungi.');
    return conn;
}

/** Catat IP pelanggan di router agar tidak dialihkan lagi selama interval. */
async function markSeen(cfg, ip) {
    const last = seen.get(ip);
    if (!isIp(ip) || (last && Date.now() - last < 60 * 1000)) return;
    seen.set(ip, Date.now());
    if (seen.size > 5000) seen.clear();
    try {
        await (await deps.connectTo(cfg.routerId)).write('/ip/firewall/address-list/add', toWords({ list: SEEN, address: ip, timeout: `${cfg.repeatMinutes}m`, comment: `${TAG}: sudah diberi tahu` }));
    } catch (error) {
        logger.warn(`[GANGGUAN] gagal mencatat ${ip}: ${error.message}`);
    }
}

async function stopRedirect() {
    if (!server) return;
    const old = server;
    server = null;
    old.closeAllConnections();
    await new Promise((resolve) => old.close(resolve));
}

async function startRedirect(cfg = config()) {
    await stopRedirect();
    if (!cfg.active) return null;
    const next = http.createServer((req, res) => {
        markSeen(cfg, clientIp(req));
        res.writeHead(302, { Location: pageUrl(cfg), 'Cache-Control': 'no-store' });
        res.end();
    });
    return new Promise((resolve) => {
        next.once('error', (error) => { logger.error(`[GANGGUAN] port ${cfg.announcePort} gagal dibuka: ${error.message}`); resolve(null); });
        next.listen(Number(cfg.announcePort), () => { server = next; logger.info(`[GANGGUAN] pengalih aktif di port ${cfg.announcePort}`); resolve(next); });
    });
}

// ---- nyalakan / matikan ----
async function activate(conn, reason) {
    const cfg = config();
    await applyRules(conn, cfg);
    const next = { ...cfg, active: true, reason, since: new Date().toISOString() };
    save(next);
    const listening = !!(await startRedirect(next));
    if (!listening) {
        await removeRules(conn);
        save({ ...next, active: false, reason: null, since: null });
        throw fail(`Port ${cfg.announcePort} gagal dibuka di server billing. Ganti portnya atau buka di firewall server.`);
    }
    logger.warn(`[GANGGUAN] pengumuman DINYALAKAN (${reason})`);
    return next;
}

async function deactivate(conn) {
    const cfg = config();
    const removed = conn ? await removeRules(conn) : 0;
    save({ ...cfg, active: false, reason: null, since: null, forced: false });
    await stopRedirect();
    logger.warn(`[GANGGUAN] pengumuman DIMATIKAN (${removed} aturan dihapus)`);
    return removed;
}

// ---- pemantau ----
const runtime = { bad: 0, ok: 0, state: 'unknown', gateway: '', checkedAt: null, error: null };
let busy = false;

async function tick() {
    const cfg = config();
    if (busy || cfg.mode !== 'auto' || cfg.forced || !cfg.routerId) return;
    busy = true;
    try {
        const conn = await deps.connectTo(cfg.routerId);
        const result = await detect(conn, cfg);
        Object.assign(runtime, { state: result.state, gateway: result.gateway, checkedAt: Date.now(), error: null });
        if (result.state === 'normal') { runtime.ok += 1; runtime.bad = 0; } else { runtime.bad += 1; runtime.ok = 0; }
        if (!cfg.active && runtime.bad >= Number(cfg.failThreshold)) await activate(conn, result.state);
        else if (cfg.active && runtime.ok >= Number(cfg.recoverThreshold)) await deactivate(conn);
    } catch (error) {
        // router tidak terjangkau bukan bukti gangguan upstream: jangan ubah status
        runtime.error = error.message;
        logger.warn(`[GANGGUAN] pemantauan gagal: ${error.message}`);
    } finally {
        busy = false;
    }
}

let timer = null;
function start() {
    if (timer) return;
    const cfg = config();
    if (cfg.active) startRedirect(cfg).catch((error) => logger.error(`[GANGGUAN] ${error.message}`));
    timer = setInterval(() => tick().catch(() => {}), 30 * 1000);
    timer.unref();
}

const status = () => ({ ...runtime, config: config() });

deps.connectTo = connectTo;

module.exports = { deps, TAG, SEEN, DEFAULTS, config, save, validate, detect, applyRules, removeRules, activate, deactivate, startRedirect, stopRedirect, tick, start, status, connectTo, runtime };
