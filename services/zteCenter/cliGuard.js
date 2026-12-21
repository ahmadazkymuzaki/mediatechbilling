'use strict';
/**
 * ZTE Center — pengaman CLI.
 * - Validasi argumen (anti CLI injection: \r \n ; | dan karakter kontrol ditolak).
 * - Sensor rahasia (password PPPoE / WiFi / login / community) menjadi ********.
 * - Blokir perintah destruktif tingkat chassis.
 * - Deteksi error CLI ZTE dan terjemahan ke bahasa Indonesia.
 */

const MASK = '********';

class ZteCliError extends Error {
    constructor(message, extra = {}) {
        super(message);
        this.name = 'ZteCliError';
        Object.assign(this, extra);
    }
}

// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[\r\n;|\x00-\x1f\x7f]/;

/**
 * Validasi satu argumen CLI. Menolak (melempar error), bukan diam-diam membersihkan,
 * agar admin tahu persis input mana yang tidak sah.
 */
function assertSafeArg(value, label = 'input', { pattern = null, maxLen = 64, required = true } = {}) {
    if (value === undefined || value === null || String(value).trim() === '') {
        if (required) throw new ZteCliError(`${label} wajib diisi`, { field: label });
        return '';
    }
    const s = String(value);
    if (FORBIDDEN_CHARS.test(s)) {
        throw new ZteCliError(`${label} mengandung karakter terlarang (baris baru, ; | atau karakter kontrol)`, { field: label });
    }
    const t = s.trim();
    if (t.length > maxLen) throw new ZteCliError(`${label} terlalu panjang (maks ${maxLen} karakter)`, { field: label });
    if (pattern && !pattern.test(t)) throw new ZteCliError(`${label} tidak valid`, { field: label });
    return t;
}

const PATTERNS = {
    name: /^[A-Za-z0-9_.\-]+$/,               // profil, nama ONU (spasi sudah diubah jadi _)
    sn: /^[A-Za-z0-9]{8,16}$/,
    secret: /^[\x21-\x7e]+$/,                 // password: printable tanpa spasi
    ssid: /^[\x20-\x7e]+$/,
    username: /^[A-Za-z0-9_.@\-]+$/,
    vlanList: /^\d{1,4}(-\d{1,4})?(,\d{1,4}(-\d{1,4})?)*$/,
    ip: /^(\d{1,3}\.){3}\d{1,3}$/,
    url: /^https?:\/\/[A-Za-z0-9_.:\-/]+$/,
    uplink: /^(x?gei_\d+\/\d+\/\d+|smartgroup\d+)$/,
    ethPort: /^eth_0\/\d{1,2}$/,
    wifiPort: /^wifi_0\/\d{1,2}$/,
    description: /^[\x20-\x7e]+$/
};

function int(value, label, min, max) {
    const raw = assertSafeArg(value, label, { maxLen: 12 });
    if (!/^\d+$/.test(raw)) throw new ZteCliError(`${label} harus angka`, { field: label });
    const n = Number(raw);
    if (n < min || n > max) throw new ZteCliError(`${label} harus di antara ${min}–${max}`, { field: label });
    return n;
}

const vlanId = (v, label = 'VLAN') => int(v, label, 1, 4094);

function name(v, label = 'Nama', maxLen = 32) {
    // Tolak karakter terlarang SEBELUM spasi diubah jadi _ (\n tidak boleh lolos sebagai _)
    assertSafeArg(v, label, { maxLen: maxLen * 2 });
    return assertSafeArg(String(v ?? '').trim().replace(/\s+/g, '_'), label, { pattern: PATTERNS.name, maxLen });
}

function secret(v, label = 'Password', { required = true, maxLen = 64 } = {}) {
    return assertSafeArg(v, label, { pattern: PATTERNS.secret, maxLen, required });
}

/** Normalisasi & validasi daftar VLAN "100,200-210". */
function vlanList(v, label = 'Daftar VLAN') {
    const raw = assertSafeArg(String(v ?? '').replace(/\s+/g, ''), label, { pattern: PATTERNS.vlanList, maxLen: 200 });
    for (const part of raw.split(',')) {
        const [a, b] = part.split('-').map(Number);
        if (a < 1 || a > 4094 || (b !== undefined && (b < 1 || b > 4094 || b < a))) {
            throw new ZteCliError(`${label} berisi VLAN di luar 1–4094`, { field: label });
        }
    }
    return raw;
}

/** Parsing alamat port PON "1/2/1" → {shelf, slot, port}. */
function ponAddress(v, label = 'Port PON') {
    const raw = assertSafeArg(String(v ?? '').replace(/^gpon-olt_/, ''), label, { pattern: /^\d{1,2}\/\d{1,2}\/\d{1,2}$/, maxLen: 10 });
    const [shelf, slot, port] = raw.split('/').map(Number);
    return { shelf, slot, port, pon: `${shelf}/${slot}/${port}`, iface: `gpon-olt_${shelf}/${slot}/${port}` };
}

/** Parsing ONU "1/2/1:5" atau "gpon-onu_1/2/1:5". */
function onuAddress(v, label = 'ONU') {
    const raw = assertSafeArg(String(v ?? '').replace(/^gpon-onu_/, ''), label, { pattern: /^\d{1,2}\/\d{1,2}\/\d{1,2}:\d{1,3}$/, maxLen: 14 });
    const [pon, id] = raw.split(':');
    const onuId = Number(id);
    if (onuId < 1 || onuId > 128) throw new ZteCliError(`${label}: ONU ID harus 1–128`, { field: label });
    const p = ponAddress(pon, label);
    return { ...p, onuId, onu: `${p.pon}:${onuId}`, onuIface: `gpon-onu_${p.pon}:${onuId}` };
}

// ---------------------------------------------------------------- sensor rahasia

const SECRET_KEYWORDS = '(password|passwd|key|wpa-key|community|secret)';
const SECRET_INLINE = new RegExp(`(\\b${SECRET_KEYWORDS}[ \\t]+)(\\S+)`, 'gi');
const SECRET_FIELD = /^([ \t]*(?:Password|Passwd|Pre-shared key|Key|WPA key)[ \t]*:[ \t]*)(\S.*)$/gim;

/**
 * Sensor seluruh rahasia di teks perintah / output.
 * `extraSecrets` = nilai rahasia yang diketahui (mis. password yang baru diketik admin).
 */
function maskSecrets(text, extraSecrets = []) {
    if (text === undefined || text === null) return text;
    let out = String(text);
    for (const s of extraSecrets) {
        if (s && String(s).length >= 3) out = out.split(String(s)).join(MASK);
    }
    out = out.replace(SECRET_INLINE, (m, pre, _kw, val) => (val === MASK ? m : `${pre}${MASK}`));
    out = out.replace(SECRET_FIELD, (m, pre) => `${pre}${MASK}`);
    return out;
}

// ---------------------------------------------------------------- blokir perintah

const BLOCKED = [
    { re: /^\s*reload\b/i, why: 'reload (restart OLT)' },
    { re: /^\s*erase\b/i, why: 'erase' },
    { re: /^\s*format\b/i, why: 'format' },
    { re: /^\s*delete\s+(flash|\/)/i, why: 'delete flash' },
    { re: /^\s*no\s+interface\s+gpon-olt/i, why: 'no interface gpon-olt' },
    { re: /^\s*(system-reset|reboot\s+(system|olt|all))\b/i, why: 'restart sistem' },
    { re: /^\s*(copy|tftp|ftp)\b.*\b(startrun|flash)/i, why: 'menimpa file konfigurasi flash' }
];

/** Kembalikan alasan blokir, atau null bila aman dari daftar blokir. */
function blockedReason(cmd) {
    const c = String(cmd || '');
    const hit = BLOCKED.find((b) => b.re.test(c));
    return hit ? hit.why : null;
}

/** Console terjaga: mode baca hanya mengizinkan show/ping/traceroute. */
function isReadOnlyCommand(cmd) {
    return /^\s*(show|ping|traceroute)\s+\S/i.test(String(cmd || ''));
}

// ---------------------------------------------------------------- deteksi error CLI

const INFO_CODES = [/No related information/i, /Not any group exists/i, /No matching/i, /There is no/i];

const ERROR_RULES = [
    { re: /Invalid input detected/i, msg: 'Perintah atau parameter tidak dikenali OLT' },
    { re: /Incomplete command/i, msg: 'Perintah belum lengkap' },
    { re: /Ambiguous command/i, msg: 'Perintah ambigu, tulis lebih lengkap' },
    { re: /Profile does not exist|profile.*not exist/i, msg: 'Profil yang dirujuk belum ada di OLT' },
    { re: /does not exist|not exist/i, msg: 'Objek yang dirujuk tidak ada di OLT' },
    { re: /already exist|has existed|is existed|existed/i, msg: 'Objek sudah ada di OLT' },
    { re: /SN.*(conflict|registered|exist)/i, msg: 'SN sudah terdaftar di ONU lain' },
    { re: /OMCI|not online|offline/i, msg: 'ONU belum siap OMCI / sedang offline' },
    { re: /in use|being used|is used/i, msg: 'Objek sedang dipakai, tidak bisa diubah/dihapus' },
    { re: /%Error/i, msg: 'OLT menolak perintah' },
    { re: /%Code/i, msg: 'OLT mengembalikan kode error' }
];

/**
 * Periksa output satu perintah. Return null bila aman,
 * atau {message, line, info} — `info:true` berarti hanya "tidak ada data", bukan kegagalan.
 */
function detectCliError(output) {
    const lines = String(output || '').split(/\r?\n/);
    for (const raw of lines) {
        const line = raw.trim();
        if (!/^%(Error|Code)|Invalid input detected|Profile does not exist/i.test(line)) continue;
        if (INFO_CODES.some((r) => r.test(line))) return { info: true, message: 'Tidak ada data', line };
        const rule = ERROR_RULES.find((r) => r.re.test(line));
        return { info: false, message: rule ? rule.msg : 'OLT menolak perintah', line };
    }
    return null;
}

module.exports = {
    MASK,
    ZteCliError,
    PATTERNS,
    assertSafeArg,
    int,
    vlanId,
    name,
    secret,
    vlanList,
    ponAddress,
    onuAddress,
    maskSecrets,
    blockedReason,
    isReadOnlyCommand,
    detectCliError
};
