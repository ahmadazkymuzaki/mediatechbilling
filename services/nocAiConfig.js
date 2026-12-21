/**
 * Pengaturan NOC AI (kunci `noc_ai.*` di settings lewat settingsManager). Satu-satunya tempat nilai bawaan,
 * rentang yang sah, dan validasi. Tidak menyimpan secret.
 *
 * Catatan nilai bawaan: aksi yang MENULIS ke perangkat (auto_reconcile_isolir, allow_remote_onu_reboot)
 * bawaannya OFF dan baru boleh dinyalakan setelah tahap penulisan-ke-perangkat disetujui.
 */
const deps = { store: null };

const LAYERS = ['metro', 'branch_router_ap', 'olt_backbone', 'pon_mass', 'odp_cluster', 'individual_onu', 'home_wifi'];
const ACTIONS = ['billing_quickpay', 'auto_reconcile_isolir', 'package_mutation', 'wifi_portal_guide', 'auto_create_ticket',
    'instant_los_ticket', 'suppress_mass_tickets', 'auto_recovery_notify', 'allow_remote_onu_reboot'];

// Belum dibangun: tidak boleh dinyalakan sampai tahapnya selesai dan disetujui (UI menampilkannya terkunci).
const NOT_YET = new Set(['noc_ai.actions.auto_reconcile_isolir', 'noc_ai.actions.allow_remote_onu_reboot', 'noc_ai.actions.package_mutation']);

const SPEC = { 'noc_ai.enabled': { type: 'bool', def: true } };
for (const l of LAYERS) SPEC[`noc_ai.layers.${l}`] = { type: 'bool', def: true };
for (const a of ACTIONS) SPEC[`noc_ai.actions.${a}`] = { type: 'bool', def: !['auto_reconcile_isolir', 'allow_remote_onu_reboot', 'package_mutation'].includes(a) };
Object.assign(SPEC, {
    'noc_ai.thresholds.pon_min_onus': { type: 'int', def: 3, min: 2, max: 64 },
    'noc_ai.thresholds.pon_min_pct': { type: 'int', def: 35, min: 5, max: 100 },
    'noc_ai.thresholds.odp_min_customers': { type: 'int', def: 2, min: 2, max: 32 },
    'noc_ai.thresholds.odp_min_pct': { type: 'int', def: 60, min: 10, max: 100 },
    'noc_ai.thresholds.rx_critical': { type: 'num', def: -27, min: -40, max: -15 },
    'noc_ai.thresholds.rx_warn': { type: 'num', def: -25, min: -40, max: -10 },
    'noc_ai.thresholds.flap_24h': { type: 'int', def: 4, min: 2, max: 50 },
    'noc_ai.thresholds.bandwidth_pct': { type: 'int', def: 75, min: 30, max: 100 },
    'noc_ai.thresholds.wifi_clients': { type: 'int', def: 12, min: 3, max: 64 },
    'noc_ai.thresholds.modem_temp': { type: 'int', def: 70, min: 40, max: 110 },
    'noc_ai.stale_minutes': { type: 'int', def: 15, min: 3, max: 240 },
    'noc_ai.cache_seconds': { type: 'int', def: 20, min: 5, max: 120 },
    'noc_ai.actions.recovery_stable_minutes': { type: 'int', def: 3, min: 1, max: 60 },
    'noc_ai.actions.onu_reboot_cooldown_hours': { type: 'int', def: 6, min: 1, max: 72 },
    'noc_ai.admin_ask.enabled': { type: 'bool', def: false },
    'noc_ai.admin_ask.reminder_minutes': { type: 'int', def: 10, min: 1, max: 120 },
    'noc_ai.admin_ask.cooldown_minutes': { type: 'int', def: 60, min: 5, max: 720 }
});

const sm = () => require('../config/settingsManager');
const store = () => deps.store || { get: (k, d) => sm().getSetting(k, d), set: (k, v) => sm().setSetting(k, v) };

function coerce(spec, raw) {
    if (spec.type === 'bool') {
        if (typeof raw === 'boolean') return raw;
        const s = String(raw).trim().toLowerCase();
        if (['true', '1', 'on', 'ya'].includes(s)) return true;
        if (['false', '0', 'off', 'tidak'].includes(s)) return false;
        return undefined;
    }
    if (raw === '' || raw === null || typeof raw === 'boolean') return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n) || (spec.type === 'int' && !Number.isInteger(n))) return undefined;
    return n;
}

function valueOf(key) {
    const spec = SPEC[key];
    const raw = store().get(key, undefined);
    if (raw === undefined || raw === null || raw === '') return spec.def;
    const v = coerce(spec, raw);
    if (v === undefined || (NOT_YET.has(key) && v === true)) return spec.def;
    if (spec.type !== 'bool' && (v < spec.min || v > spec.max)) return spec.def;
    return v;
}

/** Konfigurasi efektif (nilai tersimpan, atau bawaan bila kosong/tidak sah). */
function get() {
    const out = { enabled: valueOf('noc_ai.enabled'), layers: {}, actions: {}, thresholds: {}, admin_ask: {} };
    for (const key of Object.keys(SPEC)) {
        const p = key.split('.');
        if (p.length === 2) { if (p[1] !== 'enabled') out[p[1]] = valueOf(key); } else out[p[1]][p[2]] = valueOf(key);
    }
    return out;
}

/** patch: { 'noc_ai.layers.metro': false, ... }. Menolak kunci asing, tipe salah, dan nilai di luar rentang. */
function validate(patch) {
    const errors = [], clean = {};
    for (const [key, raw] of Object.entries(patch || {})) {
        const spec = SPEC[key];
        if (!spec) { errors.push(`Kunci tidak dikenal: ${key}`); continue; }
        const v = coerce(spec, raw);
        if (v === undefined) { errors.push(`${key}: nilai tidak valid`); continue; }
        if (spec.type !== 'bool' && (v < spec.min || v > spec.max)) { errors.push(`${key}: harus antara ${spec.min} dan ${spec.max}`); continue; }
        if (NOT_YET.has(key) && v === true) { errors.push(`${key}: fitur ini belum tersedia`); continue; }
        clean[key] = v;
    }
    const merged = { ...Object.fromEntries(Object.keys(SPEC).map((k) => [k, valueOf(k)])), ...clean };
    if (merged['noc_ai.thresholds.rx_critical'] >= merged['noc_ai.thresholds.rx_warn']) errors.push('rx_critical harus lebih kecil (lebih negatif) dari rx_warn');
    return { ok: errors.length === 0, errors, clean };
}

function save(patch) {
    const res = validate(patch);
    if (!res.ok) return res;
    for (const [k, v] of Object.entries(res.clean)) store().set(k, v);
    return { ...res, config: get() };
}

module.exports = { deps, SPEC, LAYERS, ACTIONS, NOT_YET, get, validate, save };
