/**
 * Manajemen WiFi via task resmi setParameterValues. Hanya memakai path yang TERBUKTI ada pada perangkat.
 * Password tidak pernah masuk log/audit/respons.
 */
const client = require('./acsClient');
const params = require('./acsParams');
const tasks = require('./acsTaskService');
const devices = require('./acsDeviceService');
const audit = require('./acsAuditService');

function validate({ ssid, password }) {
    if (ssid !== undefined) {
        if (typeof ssid !== 'string' || ssid.length < 1 || ssid.length > 32 || /[\u0000-\u001f]/.test(ssid)) throw new tasks.AcsError('SSID harus 1-32 karakter tanpa karakter kontrol');
    }
    if (password !== undefined) {
        if (typeof password !== 'string' || password.length < 8 || password.length > 63 || /[^\x20-\x7e]/.test(password)) throw new tasks.AcsError('Password WiFi harus 8-63 karakter ASCII');
    }
}

async function list(deviceId) { return (await devices.getTab(deviceId, 'wifi')).interfaces; }

/** change: {ssid?, password?, enabled?}. index = nomor interface WLAN/SSID. */
async function apply(req, deviceId, index, change) {
    validate(change);
    if (change.ssid === undefined && change.password === undefined && change.enabled === undefined) throw new tasks.AcsError('Tidak ada perubahan');
    // Baca ulang langsung dari NBI (bukan cache) untuk memastikan path & interface nyata
    const doc = await client.getDevice(deviceId, devices.TAB_PROJECTION.wifi);
    if (!doc) throw new tasks.AcsError('Perangkat tidak ditemukan di ACS', 404);
    const iface = params.wifiInterfaces(doc).find((i) => i.index === Number(index));
    if (!iface) throw new tasks.AcsError('Interface WiFi tidak ada pada perangkat', 404);
    const pv = [];
    if (change.ssid !== undefined) pv.push({ path: iface.paths.ssid, value: change.ssid, type: 'xsd:string' });
    if (change.enabled !== undefined) pv.push({ path: iface.paths.enable, value: Boolean(change.enabled), type: 'xsd:boolean' });
    if (change.password !== undefined) {
        if (!iface.paths.password) throw new tasks.AcsError('Perangkat tidak menyediakan parameter password WiFi untuk interface ini', 422);
        pv.push({ path: iface.paths.password, value: change.password, type: 'xsd:string' });
    }
    const res = await tasks.run(req, deviceId, 'set_parameter', { parameters: pv, _internalWifi: true }, { auditAction: 'WIFI_CHANGE' });
    await audit.log(req, 'WIFI_CHANGE_DETAIL', { deviceId, detail: { index: Number(index), band: iface.band, ssid_changed: change.ssid !== undefined, enabled: change.enabled, password_changed: change.password !== undefined } });
    return res;
}

module.exports = { list, apply, validate };
