/**
 * Cache permanen data modem. Identitas dan status ada di acsl_device; WiFi di acsl_wifi,
 * jaringan di acsl_net. Aturan utama: data yang sudah tersimpan tidak dikosongkan hanya karena
 * ACS Lite tidak mengirimnya, dan baris yang tidak berubah tidak ditulis ulang.
 */
const dbService = require('../dbService');
const vault = require('./vault');
const { ensureSchema } = require('./schema');

const text = (v, max = 200) => (v === null || v === undefined ? '' : String(v).slice(0, max));
const num = (v) => (v !== null && v !== '' && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null);
const flag = (v) => (v === true || v === 1 ? 1 : v === false || v === 0 ? 0 : null);

const DEVICE_COLS = ['manufacturer', 'product_class', 'vendor', 'model', 'hardware', 'software', 'online', 'seen', 'last_inform',
    'ip', 'wan_ip', 'pppoe', 'ssid', 'clients', 'rx', 'temp', 'problems'];
const NET_COLS = ['mac', 'oui', 'lan_ip', 'gateway', 'dns', 'tx', 'uptime', 'cpu', 'mem_total', 'mem_free', 'wan_status', 'hosts'];
const WIFI_COLS = ['ssid', 'enabled', 'channel', 'security', 'clients'];
// nilai ini selalu mengikuti laporan terbaru; yang lain tidak boleh tertimpa kosong
const FOLLOW = new Set(['online', 'seen', 'problems']);

function fromDevice(d) {
    const problems = (Array.isArray(d.problems) ? d.problems : []).slice(0, 10)
        .map((p) => ({ category: text(p.category), level: p.level === 'bad' ? 'bad' : 'warn', text: text(p.text) }));
    return {
        manufacturer: text(d.manufacturer), product_class: text(d.productClass), vendor: text(d.vendor), model: text(d.model), hardware: text(d.hardware),
        software: text(d.software), online: d.online ? 1 : 0, seen: d.seen ? 1 : 0, last_inform: text(d.lastInform), ip: text(d.ip), wan_ip: text(d.wanIp),
        pppoe: text(d.pppoe).trim(), ssid: text(d.ssid), clients: num(d.clients), rx: num(d.rx), temp: num(d.temp), problems: JSON.stringify(problems)
    };
}

function netOf(d) {
    const hosts = (Array.isArray(d.hosts) ? d.hosts : []).slice(0, 32).map((h) => ({
        HostName: text(h.HostName, 64), IPAddress: text(h.IPAddress, 45), MACAddress: text(h.MACAddress, 32), InterfaceType: text(h.InterfaceType, 32)
    }));
    return {
        mac: text(d.mac, 32), oui: text(d.oui, 16), lan_ip: text(d.lanIp, 45), gateway: text(d.gateway, 45), dns: text(d.dns, 100), tx: num(d.txPower),
        uptime: text(d.uptime, 20), cpu: text(d.cpu, 10), mem_total: text(d.memTotal, 20), mem_free: text(d.memFree, 20),
        wan_status: text(d.wanStatus, 30), hosts: hosts.length ? JSON.stringify(hosts) : ''
    };
}

function wifiOf(d) {
    // panel versi lama hanya mengirim satu nama WiFi
    const list = Array.isArray(d.wifi) && d.wifi.length ? d.wifi : (d.ssid ? [{ band: '2.4', ssid: d.ssid }] : []);
    const bands = new Map();
    // satu radio per band: yang aktif lebih dulu, lalu nomor instans terkecil (sisanya biasanya SSID tamu)
    for (const w of [...list].sort((a, b) => (a.enabled === false) - (b.enabled === false) || (a.index || 0) - (b.index || 0))) {
        const band = w.band === '5' ? '5' : '2.4';
        if (w.ssid && !bands.has(band)) bands.set(band, { ssid: text(w.ssid, 64), enabled: flag(w.enabled), channel: num(w.channel), security: text(w.security, 40), clients: num(w.clients) });
    }
    return bands;
}

const empty = (v) => v === '' || v === null || v === undefined;
function merge(cols, old, next) {
    const out = {};
    for (const c of cols) out[c] = old && !FOLLOW.has(c) && empty(next[c]) ? old[c] : next[c];
    return out;
}
const differs = (cols, old, next) => !old || cols.some((c) => old[c] !== next[c]);

const chunks = (list, size = 500) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));

async function upsert(tx, table, keys, cols, values) {
    const all = [...keys, ...cols];
    await tx.run(`INSERT INTO ${table} (${all.join(',')}) VALUES (${all.map(() => '?').join(',')})
        ON CONFLICT(${keys.join(',')}) DO UPDATE SET ${cols.map((c) => `${c}=excluded.${c}`).join(',')}`, all.map((c) => values[c]));
}

/** Simpan hasil satu sinkron penuh. Mengembalikan jumlah perangkat yang datanya berubah. */
async function store(devices, now) {
    await ensureSchema();
    const byKey = (rows, f) => new Map(rows.map((r) => [f(r), r]));
    const oldDevices = byKey(await dbService.dbAll('SELECT * FROM acsl_device'), (r) => r.sn);
    const oldNet = byKey(await dbService.dbAll('SELECT * FROM acsl_net'), (r) => r.sn);
    const oldWifi = byKey(await dbService.dbAll('SELECT * FROM acsl_wifi'), (r) => r.sn + '|' + r.band);
    let changed = 0;
    await dbService.dbTransaction(async (tx) => {
        for (const d of devices) {
            const was = oldDevices.get(d.sn), device = merge(DEVICE_COLS, was, fromDevice(d));
            const net = merge(NET_COLS, oldNet.get(d.sn), netOf(d));
            let touched = false;
            if (differs(DEVICE_COLS, was, device) || was.missing) {
                await upsert(tx, 'acsl_device', ['sn'], [...DEVICE_COLS, 'missing', 'synced_at'], { ...device, sn: d.sn, missing: 0, synced_at: now });
                touched = true;
            }
            if (differs(NET_COLS, oldNet.get(d.sn), net)) {
                await upsert(tx, 'acsl_net', ['sn'], [...NET_COLS, 'updated_at'], { ...net, sn: d.sn, updated_at: now });
                touched = true;
            }
            for (const [band, radio] of wifiOf(d)) {
                const before = oldWifi.get(d.sn + '|' + band), next = merge(WIFI_COLS, before, radio);
                if (!differs(WIFI_COLS, before, next)) continue;
                await upsert(tx, 'acsl_wifi', ['sn', 'band'], [...WIFI_COLS, 'updated_at'], { ...next, sn: d.sn, band, updated_at: now });
                touched = true;
            }
            if (touched) changed++;
        }
        const seen = new Set(devices.map((d) => d.sn));
        for (const part of chunks([...seen])) await tx.run(`UPDATE acsl_device SET synced_at = ?, missing = 0 WHERE sn IN (${part.map(() => '?').join(',')})`, [now, ...part]);
        const gone = [...oldDevices.values()].filter((r) => !r.missing && !seen.has(r.sn)).map((r) => r.sn);
        for (const part of chunks(gone)) await tx.run(`UPDATE acsl_device SET missing = 1 WHERE sn IN (${part.map(() => '?').join(',')})`, part);
    });
    return changed;
}

const aad = (sn, band, customerId) => `${sn}|${band}|${customerId}`;

/**
 * Simpan password yang baru dikirim dari Billing (modem umumnya tidak mau melaporkannya kembali).
 * Terikat ke pelanggan pemilik saat itu, jadi tidak ikut terbaca bila modem dipindahkan.
 */
async function rememberPassword(sn, password) {
    await ensureSchema();
    const link = await dbService.dbGet('SELECT customer_id FROM acsl_link WHERE sn = ?', [sn]);
    const radio = await dbService.dbGet("SELECT band FROM acsl_wifi WHERE sn = ? ORDER BY band = '2.4' DESC LIMIT 1", [sn]);
    const band = radio ? radio.band : '2.4', owner = link ? link.customer_id : 0;
    const sealed = vault.seal(password, aad(sn, band, owner));
    // tanpa kunci: password lama dihapus supaya tidak menampilkan yang sudah usang
    await dbService.dbRun(`INSERT INTO acsl_wifi (sn, band, ssid, password_enc, password_customer, password_at, updated_at) VALUES (?,?,'',?,?,?,?)
        ON CONFLICT(sn, band) DO UPDATE SET password_enc=excluded.password_enc, password_customer=excluded.password_customer, password_at=excluded.password_at`,
    [sn, band, sealed, sealed ? owner : null, sealed ? new Date().toISOString() : null, new Date().toISOString()]);
    return !!sealed;
}

/** Password tersimpan untuk satu modem; hanya milik pelanggan yang diminta. */
async function passwords(sn, customerId) {
    await ensureSchema();
    const rows = await dbService.dbAll('SELECT band, ssid, password_enc, password_customer, password_at FROM acsl_wifi WHERE sn = ? AND password_enc IS NOT NULL ORDER BY band', [sn]);
    return rows.filter((r) => r.password_customer === customerId)
        .map((r) => ({ band: r.band, ssid: r.ssid, password: vault.open(r.password_enc, aad(sn, r.band, customerId)), at: r.password_at }))
        .filter((r) => r.password !== null);
}

module.exports = { store, rememberPassword, passwords };
