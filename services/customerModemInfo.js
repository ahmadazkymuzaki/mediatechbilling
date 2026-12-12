// Data modem pelanggan dari ACSLite (read-only) untuk dipakai export, plus normalisasi MAC/SN untuk import.
const { dbAll } = require('./dbService');

// Kolom tambahan di export Excel (urutannya ditambahkan di belakang kolom lama).
const ACS_COLUMNS = [
    { header: 'Merk Modem (ACS)', key: 'merk', width: 18 },
    { header: 'Model Modem (ACS)', key: 'model', width: 20 },
    { header: 'Firmware (ACS)', key: 'firmware', width: 20 },
    { header: 'SSID (ACS)', key: 'ssid', width: 20 },
    { header: 'Redaman (dBm)', key: 'rx', width: 14 },
    { header: 'Terakhir Online (ACS)', key: 'lastInform', width: 22 }
];

// "aabb.ccdd.eeff", "AA-BB-..." atau "aabbccddeeff" -> "AA:BB:CC:DD:EE:FF". Selain itu null.
function normalizeMac(value) {
    const raw = String(value ?? '').trim();
    if (/[^0-9a-fA-F:.\-\s]/.test(raw)) return null;
    const hex = raw.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    return hex.length === 12 ? hex.match(/.{2}/g).join(':') : null;
}

const normalizeSn = (value) => String(value ?? '').replace(/\s+/g, '').toUpperCase();

const text = (v) => (v === null || v === undefined ? '' : String(v).trim());

async function rows(sql) {
    try {
        return await dbAll(sql);
    } catch (_) {
        return []; // tabel ACSLite belum ada di instalasi ini
    }
}

// Mengembalikan Map<customer.id, {sn, mac, merk, model, firmware, ssid, rx, lastInform}>.
// Pencocokan: tautan ACS (acsl_link) -> SN di billing -> username PPPoE.
async function loadModemInfo(customers) {
    const base = ' FROM acsl_device d LEFT JOIN acsl_net n ON n.sn = d.sn';
    // kolom tambahan dicoba dulu; skema lama tanpa kolom itu jatuh ke query dasar (export tidak boleh rusak)
    let devices = await rows('SELECT d.sn, d.manufacturer, d.model, d.software, d.ssid, d.rx, d.last_inform, d.pppoe, d.online, d.wan_ip, d.clients, d.temp, d.missing, d.synced_at, n.mac, n.uptime' + base);
    if (!devices.length) devices = await rows('SELECT d.sn, d.manufacturer, d.model, d.software, d.ssid, d.rx, d.last_inform, d.pppoe, n.mac' + base);
    const links = await rows('SELECT sn, customer_id FROM acsl_link');
    const result = new Map();
    if (!devices.length) return result;

    const bySn = new Map();
    const byPppoe = new Map();
    devices.forEach((d) => {
        bySn.set(normalizeSn(d.sn), d);
        const user = text(d.pppoe).toLowerCase();
        if (user && !byPppoe.has(user)) byPppoe.set(user, d);
    });
    const byLink = new Map();
    links.forEach((l) => {
        const device = bySn.get(normalizeSn(l.sn));
        if (device && !byLink.has(String(l.customer_id))) byLink.set(String(l.customer_id), device);
    });

    (customers || []).forEach((c) => {
        const device = byLink.get(String(c.id))
            || (c.onu_sn && bySn.get(normalizeSn(c.onu_sn)))
            || (c.pppoe_username && byPppoe.get(text(c.pppoe_username).toLowerCase()));
        if (!device) return;
        result.set(c.id, {
            sn: text(device.sn),
            mac: normalizeMac(device.mac) || '',
            merk: text(device.manufacturer),
            model: text(device.model),
            firmware: text(device.software),
            ssid: text(device.ssid),
            rx: device.rx === null || device.rx === undefined ? '' : device.rx,
            lastInform: text(device.last_inform),
            // tambahan untuk cek pelanggan oleh admin (kolom export di atas tidak berubah)
            online: !!device.online, wanIp: text(device.wan_ip), clients: device.clients ?? null,
            temp: device.temp ?? null, uptime: text(device.uptime), missing: !!device.missing, syncedAt: text(device.synced_at)
        });
    });
    return result;
}

module.exports = { ACS_COLUMNS, loadModemInfo, normalizeMac, normalizeSn };
