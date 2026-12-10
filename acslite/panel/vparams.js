/**
 * Parameter virtual: satu nama seragam untuk parameter yang path-nya berbeda tiap merek modem.
 * Tidak menjalankan skrip; hanya daftar path kandidat + cara membaca nilainya.
 *   *                      = nomor instance apa pun
 *   {wan:route|internet|bridge|tr069}Field  = field pada WAN yang sesuai di perangkat itu
 */
const TYPES = ['text', 'dbm', 'temp', 'duration', 'sum'];
const SECRET = /pass|psk|preshared|secret|parameterkey|wepkey|cardkey/i;

const IGD = 'InternetGatewayDevice.';
const WLAN = IGD + 'LANDevice.1.WLANConfiguration.';
const PON = field => ['X_CT-COM_EponInterfaceConfig', 'X_CT-COM_GponInterfaceConfig', 'X_ZTE-COM_WANPONInterfaceConfig', 'X_GponInterafceConfig']
    .map(o => IGD + 'WANDevice.*.' + o + '.' + field);
const ZTE_USER = IGD + 'UserInterface.X_ZTE-COM_WebUserInfo.';
const HW_USER = IGD + 'UserInterface.X_HW_WebUserInfo.';

const def = (key, label, paths, extra = {}) => ({ key, label, paths, type: 'text', secret: false, list: false, ...extra });
const DEFAULTS = [
    def('pppoe_user', 'PPPoE', ['{wan:route}Username', '{wan:internet}Username'], { list: true }),
    def('ip_tr069', 'IP TR069', ['{wan:tr069}ExternalIPAddress'], { list: true }),
    def('ssid', 'SSID', [WLAN + '1.SSID'], { list: true }),
    def('active_devices', 'Client WiFi', [WLAN + '*.TotalAssociations'], { type: 'sum', list: true }),
    def('rx_power', 'RX Power', PON('RXPower'), { type: 'dbm', list: true }),
    def('temperature', 'Suhu', PON('TransceiverTemperature'), { type: 'temp', list: true }),
    def('tx_power', 'TX Power', PON('TXPower'), { type: 'dbm' }),
    def('pon_mode', 'Mode PON', [IGD + 'DeviceInfo.AccessType', IGD + 'WANDevice.1.WANCommonInterfaceConfig.WANAccessType']),
    def('pon_mac', 'MAC PON', PON('MACAddress')),
    def('serial', 'Serial', [IGD + 'DeviceInfo.SerialNumber']),
    def('uptime', 'Uptime modem', [IGD + 'DeviceInfo.UpTime'], { type: 'duration' }),
    def('ppp_uptime', 'Uptime PPPoE', ['{wan:route}Uptime'], { type: 'duration' }),
    def('pppoe_ip', 'IP PPPoE', ['{wan:route}ExternalIPAddress']),
    def('pppoe_mac', 'MAC PPPoE', ['{wan:route}MACAddress']),
    def('pppoe_pass', 'Password PPPoE', ['{wan:route}Password'], { secret: true }),
    def('wlan_pass', 'Password WiFi', [WLAN + '1.KeyPassphrase', WLAN + '1.PreSharedKey.1.KeyPassphrase', WLAN + '1.PreSharedKey.1.PreSharedKey'], { secret: true }),
    def('super_user', 'Username superadmin', [ZTE_USER + 'AdminName', HW_USER + '2.UserName']),
    def('super_pass', 'Password superadmin', [IGD + 'DeviceInfo.X_CT-COM_TeleComAccount.Password', ZTE_USER + 'AdminPassword', HW_USER + '2.Password'], { secret: true }),
    def('user_user', 'Username user', [ZTE_USER + 'UserName', HW_USER + '1.UserName']),
    def('user_pass', 'Password user', [ZTE_USER + 'UserPassword', HW_USER + '1.Password'], { secret: true })
];

const PATH_RE = /^((InternetGatewayDevice|Device)\.|\{wan:(route|internet|bridge|tr069)\})[A-Za-z0-9_.\-*]{1,200}$/;

// Validasi daftar kiriman admin; melempar Error berisi pesan yang bisa ditampilkan
function clean(list) {
    const need = (c, m) => { if (!c) throw new Error(m); };
    need(Array.isArray(list) && list.length >= 1 && list.length <= 40, 'Isi 1–40 parameter virtual.');
    const seen = new Set();
    const result = list.map(v => {
        const key = String(v.key || '').trim(), label = String(v.label || '').trim();
        need(/^[a-z][a-z0-9_]{1,29}$/.test(key), 'Kunci hanya huruf kecil, angka, garis bawah: ' + key);
        need(!seen.has(key), 'Kunci ganda: ' + key);
        seen.add(key);
        need(label.length >= 1 && label.length <= 40, 'Label 1–40 karakter: ' + key);
        const paths = (Array.isArray(v.paths) ? v.paths : []).map(p => String(p).trim()).filter(Boolean);
        need(paths.length >= 1 && paths.length <= 8, 'Isi 1–8 path: ' + label);
        paths.forEach(p => need(PATH_RE.test(p) && !p.endsWith('.'), 'Path tidak valid: ' + p));
        need(TYPES.includes(v.type), 'Tipe tidak dikenal: ' + label);
        // path yang menunjuk nilai rahasia selalu diperlakukan rahasia
        const secret = !!v.secret || paths.some(p => SECRET.test(p));
        return { key, label, paths, type: v.type, secret, list: !secret && !!v.list };
    });
    need(result.filter(v => v.list).length <= 8, 'Maksimal 8 kolom di daftar perangkat.');
    return result;
}

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const filled = v => v != null && v !== '' && v !== '0.0.0.0' && v !== '00:00:00:00:00:00';
function matches(params, keys, pattern) {
    if (!pattern.includes('*')) return pattern in params ? [pattern] : [];
    const re = new RegExp('^' + pattern.split('*').map(escape).join('\\d+') + '$');
    return keys.filter(k => re.test(k));
}

function convert(type, raw) {
    const n = Number(raw);
    if (type === 'dbm') { // positif = satuan CT-COM 0,1 uW; negatif = sudah dBm
        if (!Number.isFinite(n) || n === 0) return null;
        return Number((n > 0 ? 10 * Math.log10(n / 10000) : n).toFixed(2));
    }
    if (type === 'temp') return Number.isFinite(n) ? Math.round(n > 200 ? n / 256 : n) : null;
    if (type === 'duration') return Number.isFinite(n) ? n : null;
    return String(raw);
}

// resolve(path) menerjemahkan {wan:...} menjadi path nyata (atau null)
function evaluate(v, params, keys, resolve) {
    for (const candidate of v.paths) {
        const pattern = resolve(candidate);
        if (!pattern) continue;
        const found = matches(params, keys, pattern).filter(k => filled(params[k]));
        if (!found.length) continue;
        if (v.type === 'sum') return found.reduce((total, k) => total + (Number(params[k]) || 0), 0);
        const value = convert(v.type, params[found[0]]);
        if (value !== null) return value;
    }
    return null;
}

module.exports = { DEFAULTS, TYPES, SECRET, PATH_RE, clean, evaluate, matches, convert };
