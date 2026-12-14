/**
 * Katalog multi-vendor: kategori modem, model perangkat, dan registry parameter.
 * Prioritas: Model > Vendor > Global (bawaan paling bawah).
 * Dukungan parameter TIDAK diasumsikan: hanya dari data yang benar-benar dilaporkan modem.
 */
const crypto = require('crypto');
const vp = require('./vparams');

const IGD = 'InternetGatewayDevice.';
const CATEGORIES = {
    device: 'Device Information', network: 'Network Information', wan: 'WAN Configuration', lan: 'LAN Configuration',
    wifi: 'WiFi Configuration', optical: 'Optical Information', signal: 'Signal & Temperature', performance: 'Performance',
    system: 'System Control', custom: 'Custom Parameters'
};
const TYPES = ['text', 'number', 'boolean', 'dbm', 'temp', 'duration'];
const SUPPORT = { tested: 'Teruji', partial: 'Sebagian', untested: 'Belum diuji', unsupported: 'Tidak didukung' };
const GENERIC = { id: 'generic', name: 'Generic / Unknown', match: [], builtin: true };
// Tidak boleh ditulis lewat panel: bisa memutus modem dari ACS atau membuka akses
const FORBIDDEN = /ManagementServer\./i;

/* Parameter bawaan (nama standar TR-098). Bukan klaim dukungan: statusnya tetap ditentukan oleh discovery. */
const WLAN = IGD + 'LANDevice.1.WLANConfiguration.1.';
const INFO = IGD + 'DeviceInfo.';
const PON = field => ['X_CT-COM_EponInterfaceConfig', 'X_CT-COM_GponInterfaceConfig', 'X_ZTE-COM_WANPONInterfaceConfig', 'X_GponInterafceConfig']
    .map(o => IGD + 'WANDevice.*.' + o + '.' + field);
const seed = (key, label, category, paths, type = 'text', access = 'ro', rules = {}) =>
    ({ id: 'builtin:' + key, key, label, category, paths: [].concat(paths), type, access, rules, vendorId: '', modelId: '', description: '', enabled: true, sensitive: vp.SECRET.test([].concat(paths).join(' ')), builtin: true });
const SEEDS = [
    seed('manufacturer', 'Manufacturer', 'device', INFO + 'Manufacturer'),
    seed('product_class', 'Product Class', 'device', INFO + 'ProductClass'),
    seed('model_name', 'Model Name', 'device', INFO + 'ModelName'),
    seed('hardware_version', 'Hardware Version', 'device', INFO + 'HardwareVersion'),
    seed('software_version', 'Software Version', 'device', INFO + 'SoftwareVersion'),
    seed('serial_number', 'Serial Number', 'device', INFO + 'SerialNumber'),
    seed('pppoe_user', 'PPPoE Username', 'wan', '{wan:route}Username', 'text', 'rw', { maxLength: 64 }),
    seed('pppoe_ip', 'IP PPPoE', 'network', '{wan:route}ExternalIPAddress'),
    seed('pppoe_mac', 'MAC PPPoE', 'network', '{wan:route}MACAddress'),
    seed('ip_tr069', 'IP TR069', 'network', '{wan:tr069}ExternalIPAddress'),
    seed('ntp_server', 'Server NTP', 'network', IGD + 'Time.NTPServer1', 'text', 'rw', { maxLength: 64 }),
    seed('lan_ip', 'IP LAN modem', 'lan', IGD + 'LANDevice.1.LANHostConfigManagement.IPInterface.1.IPInterfaceIPAddress'),
    seed('dhcp_enable', 'DHCP Server', 'lan', IGD + 'LANDevice.1.LANHostConfigManagement.DHCPServerEnable', 'boolean', 'ro'),
    seed('host_count', 'Jumlah host LAN', 'lan', IGD + 'LANDevice.1.Hosts.HostNumberOfEntries', 'number'),
    seed('ssid', 'SSID', 'wifi', WLAN + 'SSID', 'text', 'rw', { minLength: 1, maxLength: 32 }),
    seed('wlan_pass', 'Password WiFi', 'wifi', [WLAN + 'KeyPassphrase', WLAN + 'PreSharedKey.1.KeyPassphrase', WLAN + 'PreSharedKey.1.PreSharedKey'], 'text', 'rw', { minLength: 8, maxLength: 63 }),
    seed('wifi_security', 'Keamanan WiFi', 'wifi', WLAN + 'BeaconType', 'text', 'rw', { options: ['None', 'Basic', 'WPA', '11i', 'WPAand11i'] }),
    seed('wifi_channel', 'Channel WiFi', 'wifi', WLAN + 'Channel', 'number', 'rw', { min: 1, max: 165 }),
    seed('wifi_standard', 'Standar WiFi', 'wifi', WLAN + 'Standard'),
    seed('active_devices', 'Client WiFi', 'wifi', WLAN + 'TotalAssociations', 'number'),
    seed('rx_power', 'RX Power', 'optical', PON('RXPower'), 'dbm'),
    seed('tx_power', 'TX Power', 'optical', PON('TXPower'), 'dbm'),
    seed('temperature', 'Suhu optik', 'signal', PON('TransceiverTemperature'), 'temp'),
    seed('uptime', 'Uptime modem', 'performance', INFO + 'UpTime', 'duration'),
    seed('ppp_uptime', 'Uptime PPPoE', 'performance', '{wan:route}Uptime', 'duration'),
    seed('memory_free', 'Memori bebas', 'performance', INFO + 'MemoryStatus.Free', 'number'),
    seed('cpu_usage', 'Pemakaian CPU', 'performance', INFO + 'ProcessStatus.CPUUsage', 'number')
];

const need = (cond, message) => { if (!cond) throw Object.assign(new Error(message), { status: 400 }); };
const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

function cleanVendor(body) {
    const name = text(body.name, 40);
    need(name.length >= 2, 'Nama kategori 2–40 karakter.');
    const match = (Array.isArray(body.match) ? body.match : String(body.match || '').split(',')).map(x => text(x, 40).toLowerCase()).filter(Boolean);
    need(match.length <= 10, 'Maksimal 10 kata pengenal.');
    return { name, match };
}
function cleanModel(body, vendors) {
    const m = {
        vendorId: text(body.vendorId, 60) || 'generic', productClass: text(body.productClass, 80), modelName: text(body.modelName, 80),
        hardware: text(body.hardware, 60), software: text(body.software, 60), oui: text(body.oui, 12).toUpperCase(),
        description: text(body.description, 300), support: text(body.support, 20) || 'untested'
    };
    need(vendors.some(v => v.id === m.vendorId), 'Kategori modem tidak ditemukan.');
    need(m.productClass, 'Product Class wajib diisi (sama persis dengan yang dilaporkan modem).');
    need(SUPPORT[m.support], 'Status dukungan tidak dikenal.');
    need(!m.oui || /^[0-9A-F]{6}$/.test(m.oui), 'OUI harus 6 digit heksadesimal.');
    m.modelName = m.modelName || m.productClass;
    return m;
}
function cleanRules(r = {}) {
    const rules = {};
    for (const k of ['min', 'max', 'minLength', 'maxLength']) {
        if (r[k] === '' || r[k] == null) continue;
        const n = Number(r[k]);
        need(Number.isFinite(n), 'Aturan ' + k + ' harus angka.');
        rules[k] = n;
    }
    const options = (Array.isArray(r.options) ? r.options : String(r.options || '').split(',')).map(x => text(x, 64)).filter(Boolean);
    need(options.length <= 30, 'Maksimal 30 pilihan.');
    if (options.length) rules.options = options;
    need(rules.min == null || rules.max == null || rules.min <= rules.max, 'Min tidak boleh melebihi Max.');
    need(rules.minLength == null || rules.maxLength == null || rules.minLength <= rules.maxLength, 'Panjang minimal tidak boleh melebihi maksimal.');
    return rules;
}
function cleanParam(body, vendors, models) {
    const p = {
        key: text(body.key, 30), label: text(body.label, 60), category: text(body.category, 20) || 'custom', type: text(body.type, 12) || 'text',
        access: body.access === 'rw' ? 'rw' : 'ro', modelId: text(body.modelId, 60), vendorId: text(body.vendorId, 60),
        description: text(body.description, 300), enabled: body.enabled !== false, rules: cleanRules(body.rules),
        paths: (Array.isArray(body.paths) ? body.paths : []).map(x => text(x, 220)).filter(Boolean)
    };
    need(/^[a-z][a-z0-9_]{1,29}$/.test(p.key), 'Nama parameter: huruf kecil, angka, garis bawah (2–30).');
    need(p.label, 'Nama tampilan wajib diisi.');
    need(CATEGORIES[p.category], 'Kategori parameter tidak dikenal.');
    need(TYPES.includes(p.type), 'Tipe data tidak dikenal.');
    if (p.modelId) {
        const m = models.find(x => x.id === p.modelId);
        need(m, 'Model tidak ditemukan.');
        p.vendorId = m.vendorId;
    } else need(!p.vendorId || vendors.some(v => v.id === p.vendorId), 'Kategori modem tidak ditemukan.');
    need(p.paths.length >= 1 && p.paths.length <= 8, 'Isi 1–8 path.');
    for (const x of p.paths) need(vp.PATH_RE.test(x) && !x.endsWith('.'), 'Path tidak valid: ' + x);
    // path rahasia selalu diperlakukan sensitif
    p.sensitive = !!body.sensitive || p.paths.some(x => vp.SECRET.test(x));
    need(!(p.access === 'rw' && p.paths.some(x => FORBIDDEN.test(x))), 'Parameter ManagementServer tidak boleh ditulis dari panel.');
    return p;
}
// Nilai yang akan ditulis ke modem
function validateValue(p, raw) {
    const value = String(raw == null ? '' : raw), r = p.rules || {};
    need(value.length <= 256, 'Nilai terlalu panjang.');
    if (p.type === 'boolean') need(['true', 'false', '1', '0'].includes(value), 'Nilai harus true/false.');
    else if (p.type !== 'text') {
        const n = Number(value);
        need(value.trim() !== '' && Number.isFinite(n), 'Nilai harus angka.');
        need(r.min == null || n >= r.min, 'Nilai minimal ' + r.min + '.');
        need(r.max == null || n <= r.max, 'Nilai maksimal ' + r.max + '.');
    }
    need(r.minLength == null || value.length >= r.minLength, 'Minimal ' + r.minLength + ' karakter.');
    need(r.maxLength == null || value.length <= r.maxLength, 'Maksimal ' + r.maxLength + ' karakter.');
    need(!r.options || r.options.includes(value), 'Pilihan yang diizinkan: ' + (r.options || []).join(', '));
    return value;
}

/* ---------- identitas perangkat ---------- */
function identify(d) {
    const p = d.parameters || {};
    const root = p[IGD + 'DeviceInfo.SoftwareVersion'] !== undefined || !Object.keys(p).some(k => k.startsWith('Device.')) ? IGD : 'Device.';
    const get = name => p[root + 'DeviceInfo.' + name] || '';
    const id = {
        root, manufacturer: d.manufacturer || get('Manufacturer'), productClass: d.product_class || get('ProductClass'),
        hardware: get('HardwareVersion'), software: get('SoftwareVersion'), oui: String(d.oui || '').toUpperCase()
    };
    id.signature = [id.manufacturer, id.productClass, id.hardware, id.software].join('|');
    return id;
}
// Model yang paling spesifik menang
function matchModel(models, id) {
    const score = m => (m.hardware ? 2 : 0) + (m.software ? 4 : 0) + (m.oui ? 1 : 0);
    return models.filter(m => same(m.productClass, id.productClass)
        && (!m.hardware || same(m.hardware, id.hardware)) && (!m.software || same(m.software, id.software)) && (!m.oui || same(m.oui, id.oui)))
        .sort((a, b) => score(b) - score(a))[0] || null;
}
function matchVendor(vendors, id, model) {
    if (model) return vendors.find(v => v.id === model.vendorId) || GENERIC;
    return vendors.find(v => v.match.some(m => id.manufacturer.toLowerCase().includes(m) || id.oui.toLowerCase() === m)) || GENERIC;
}
// Parameter yang berlaku untuk vendor + model: tingkat lebih spesifik menimpa, tidak sebaliknya
function effective(custom, vendorId, modelId) {
    const map = new Map();
    const layers = [SEEDS, custom.filter(p => !p.modelId && !p.vendorId), custom.filter(p => !p.modelId && p.vendorId && p.vendorId === vendorId), custom.filter(p => p.modelId && p.modelId === modelId)];
    for (const layer of layers) for (const p of layer) map.set(p.key, p);
    return [...map.values()].filter(p => p.enabled);
}
const levelOf = p => p.modelId ? 'model' : p.vendorId ? 'vendor' : 'global';

/* ---------- dukungan ---------- */
const generalize = path => path.replace(/\.\d+(?=\.|$)/g, '.*');
// pola registry (boleh * atau {wan:..}) -> regex atas path yang sudah digeneralisasi
function profileRegex(pattern) {
    const wan = pattern.match(/^\{wan:[a-z0-9]+\}(.+)$/);
    const esc = s => generalize(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(wan ? '^' + esc(IGD + 'WANDevice.1.WANConnectionDevice.1.') + 'WAN(PPP|IP)Connection\\.\\*\\.' + esc(wan[1]) + '$' : '^' + esc(pattern) + '$');
}
const branchOfPattern = pattern => pattern.startsWith('{wan') ? IGD + 'WANDevice.' : pattern.split('*')[0].replace(/[^.]*$/, '');

/**
 * Status satu parameter pada satu perangkat.
 * resolve(path) menerjemahkan {wan:..}; profile = hasil discovery untuk signature perangkat ini.
 */
function evaluate(param, d, keys, resolve, profile) {
    const values = d.parameters || {};
    for (const candidate of param.paths) {
        const pattern = resolve(candidate);
        if (!pattern) continue;
        const found = vp.matches(values, keys, pattern);
        if (!found.length) continue;
        const path = found.find(k => values[k] !== '' && values[k] != null) || found[0];
        const raw = values[path];
        return { status: 'supported', path, raw, value: raw === '' || raw == null ? null : ['dbm', 'temp', 'duration'].includes(param.type) ? vp.convert(param.type, raw) : String(raw) };
    }
    const none = status => ({ status, path: null, raw: null, value: null });
    if (!profile) return none('unknown');
    if (param.paths.some(p => profile.tests && profile.tests[p] === 'fail')) return none('error');
    // "tidak didukung" hanya bila cabangnya benar-benar sudah dijawab modem
    const answered = param.paths.some(p => {
        const full = p.startsWith('{wan') ? IGD + 'WANDevice.*.' : generalize(p);
        return Object.entries(profile.branches || {}).some(([b, n]) => n > 0 && full.startsWith(generalize(b)));
    });
    if (!answered) return none('unknown');
    // perangkat lain dengan firmware sama mungkin punya, hanya belum terbaca di perangkat ini
    if (profile.sn !== d.serial_number && param.paths.some(p => { const re = profileRegex(p); return profile.paths.some(x => re.test(x)); })) return none('unknown');
    return none('unsupported');
}
// Cabang yang diminta saat discovery. Satu cabang = satu permintaan: nama yang tidak ada tidak menggagalkan yang lain.
function branches(id, params) {
    const base = id.root === IGD
        ? ['DeviceInfo.', 'LANDevice.1.WLANConfiguration.', 'LANDevice.1.Hosts.', 'LANDevice.1.LANHostConfigManagement.', 'WANDevice.1.', 'Time.']
        : ['DeviceInfo.', 'WiFi.', 'Hosts.', 'IP.', 'Optical.', 'Time.'];
    const list = base.map(b => id.root + b);
    for (const p of params) for (const path of p.paths) {
        const b = branchOfPattern(path);
        if (list.length < 12 && b.startsWith(id.root) && b !== id.root && !list.some(x => b.startsWith(x))) list.push(b);
    }
    return list;
}

/* ---------- penyimpanan ---------- */
function store(db) {
    db.exec('CREATE TABLE IF NOT EXISTS catalog (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (kind, id))');
    const cache = {};
    const list = kind => cache[kind] || (cache[kind] = db.prepare('SELECT data FROM catalog WHERE kind = ? ORDER BY rowid').all(kind).map(r => JSON.parse(r.data)));
    const put = (kind, item) => {
        db.prepare('INSERT INTO catalog (kind, id, data) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data').run(kind, item.id, JSON.stringify(item));
        delete cache[kind];
        return item;
    };
    const remove = (kind, id) => { db.prepare('DELETE FROM catalog WHERE kind = ? AND id = ?').run(kind, id); delete cache[kind]; };
    return {
        list, put, remove,
        newId: () => crypto.randomUUID(),
        vendors: () => [GENERIC, ...list('vendor')],
        models: () => list('model'),
        params: () => list('param'),
        profile: signature => list('profile').find(x => x.id === signature) || null
    };
}

module.exports = {
    CATEGORIES, TYPES, SUPPORT, GENERIC, SEEDS, FORBIDDEN, store, cleanVendor, cleanModel, cleanParam, validateValue,
    identify, matchModel, matchVendor, effective, levelOf, generalize, evaluate, branches, branchOfPattern, profileRegex
};
