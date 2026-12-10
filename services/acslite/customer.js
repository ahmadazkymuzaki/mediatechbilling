/**
 * Ganti WiFi dan restart modem dari portal pelanggan.
 * Pelanggan hanya bisa menyentuh perangkat yang tertaut ke akunnya, dan setiap tindakan
 * memakai kode yang dikirim ke WhatsApp nomor terdaftar (login portal bisa tanpa OTP).
 */
const crypto = require('crypto');
const dbService = require('../dbService');
const client = require('./client');
const audit = require('./audit');
const { ensureSchema } = require('./schema');
const { getConfig } = require('./config');

const CODE_MS = 5 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const ACTION_GAP_MS = 60 * 1000;
const MAX_PER_HOUR = 5;

const codes = new Map(); // id pelanggan -> { hash, expires, attempts, sentAt }
const recent = new Map(); // id pelanggan -> waktu tindakan dalam satu jam terakhir
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();

function ready() {
    const c = getConfig();
    return c.ready && c.customerControl;
}

async function devicesFor(customerId) {
    await ensureSchema();
    return dbService.dbAll(`SELECT d.sn, d.model, d.vendor, d.online, d.ssid FROM acsl_link l
        JOIN acsl_device d ON d.sn = l.sn WHERE l.customer_id = ? AND d.missing = 0 ORDER BY d.sn`, [customerId]);
}

/**
 * Isi kartu "Informasi Perangkat Modem" di portal. Data langsung dari ACS Lite; bila tidak
 * terjangkau dipakai data sinkron terakhir tanpa mengaku online. null = tidak ada yang tertaut.
 */
async function portalData(customerId) {
    if (!getConfig().ready) return null;
    await ensureSchema();
    const cached = await dbService.dbGet(`SELECT d.* FROM acsl_link l JOIN acsl_device d ON d.sn = l.sn
        WHERE l.customer_id = ? AND d.missing = 0 ORDER BY d.online DESC, d.sn`, [customerId]);
    if (!cached) return null;
    let live = null;
    try { live = await client.device(cached.sn); } catch (_) { /* pakai cache */ }
    const d = live || { ...cached, wanIp: cached.wan_ip, lastInform: cached.last_inform, online: false };
    const text = (v) => (v === null || v === undefined || v === '' ? '-' : String(v));
    const users = (d.hosts || []).map((h) => ({ hostname: h.HostName || '', ip: h.IPAddress || '', mac: h.MACAddress || '', iface: h.InterfaceType === '802.11' ? 'WiFi' : h.InterfaceType === 'Ethernet' ? 'LAN' : h.InterfaceType || '' }));
    return {
        deviceFound: true,
        online: !!d.online,
        serialNumber: cached.sn,
        model: text(d.model || cached.model),
        softwareVersion: text(d.software),
        uptime: text(d.uptime),
        ssid: text(d.ssid),
        rxPower: text(d.rx),
        pppoeIP: text(d.wanIp),
        lastInform: d.lastInform ? new Date(d.lastInform).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) : '-',
        totalAssociations: text(d.clients === null || d.clients === undefined ? users.length : d.clients),
        connectedUsers: users,
        message: live ? '' : 'Server perangkat sedang tidak terjangkau. Menampilkan data terakhir.'
    };
}

/** send(kode) mengirim ke nomor terdaftar; mengembalikan false bila gagal. */
async function requestCode(customer, send) {
    if (!ready()) throw fail('Pengaturan modem dari portal tidak tersedia.', 503);
    if (!(await devicesFor(customer.id)).length) throw fail('Modem Anda belum terdaftar. Hubungi admin.', 404);
    const old = codes.get(customer.id);
    if (old && Date.now() - old.sentAt < RESEND_MS) throw fail('Kode baru saja dikirim. Tunggu satu menit.', 429);
    const code = String(crypto.randomInt(100000, 1000000));
    codes.set(customer.id, { hash: sha(code), expires: Date.now() + CODE_MS, attempts: 0, sentAt: Date.now() });
    let sent = false;
    try { sent = (await send(code)) !== false; } catch (_) { /* gateway mati */ }
    if (!sent) {
        codes.delete(customer.id);
        throw fail('Kode tidak bisa dikirim ke WhatsApp. Coba lagi atau hubungi admin.', 503);
    }
}

function useCode(customerId, code) {
    const entry = codes.get(customerId);
    if (!entry || Date.now() > entry.expires) throw fail('Minta kode WhatsApp terlebih dahulu.', 403);
    if (!crypto.timingSafeEqual(entry.hash, sha(String(code || '').trim()))) {
        if (++entry.attempts >= 5) codes.delete(customerId);
        throw fail('Kode salah.', 403);
    }
    codes.delete(customerId); // sekali pakai
}

function validate(action, input) {
    if (action === 'reboot') return {};
    const ssid = String(input.ssid || '').trim(), password = String(input.password || '');
    if (!ssid && !password) throw fail('Isi nama WiFi atau password baru.');
    if (ssid.length > 32 || /[\u0000-\u001f]/.test(ssid)) throw fail('Nama WiFi maksimal 32 karakter.');
    if (password && !/^[\x20-\x7e]{8,63}$/.test(password)) throw fail('Password WiFi 8–63 karakter tanpa huruf khusus.');
    return { ssid, password };
}

async function control(req, customer, action, input = {}) {
    if (action !== 'wifi' && action !== 'reboot') throw fail('Tindakan tidak dikenal.', 404);
    if (!ready()) throw fail('Pengaturan modem dari portal tidak tersedia.', 503);
    const devices = await devicesFor(customer.id);
    // serial dari browser hanya dipakai untuk memilih di antara milik pelanggan ini
    const device = input.sn ? devices.find((d) => d.sn === input.sn) : devices.length === 1 && devices[0];
    if (!device) throw fail('Modem tidak ditemukan.', 404);
    const payload = validate(action, input);

    const times = (recent.get(customer.id) || []).filter((t) => Date.now() - t < 3600 * 1000);
    if (times.length && Date.now() - times[times.length - 1] < ACTION_GAP_MS) throw fail('Tunggu satu menit sebelum mencoba lagi.', 429);
    if (times.length >= MAX_PER_HOUR) throw fail('Terlalu sering. Coba lagi dalam satu jam.', 429);
    useCode(customer.id, input.code);

    const actor = { session: { username: 'pelanggan:' + customer.id }, ip: req && req.ip };
    const name = action === 'wifi' ? 'ACSLITE_CUSTOMER_WIFI' : 'ACSLITE_CUSTOMER_REBOOT';
    // password sengaja tidak ikut dicatat
    const detail = action === 'wifi' ? { ssid: payload.ssid || null, passwordChanged: !!payload.password } : null;
    recent.set(customer.id, [...times, Date.now()]);
    try {
        const r = await client.action(device.sn, action, payload, crypto.randomUUID());
        await audit.log(actor, name, { deviceId: device.sn, customerId: customer.id, detail });
        return { immediate: !!(r && r.immediate) };
    } catch (e) {
        await audit.log(actor, name, { deviceId: device.sn, customerId: customer.id, detail, result: 'gagal' });
        throw e;
    }
}

const reset = () => { codes.clear(); recent.clear(); };

module.exports = { ready, devicesFor, portalData, requestCode, control, reset, validate };
