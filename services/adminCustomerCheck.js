/**
 * Perintah admin lewat WhatsApp: "cek <nama | nomor HP | username | PPPoE>".
 * Menggabungkan data billing, sesi PPPoE di MikroTik, modem dari ACSLite, dan diagnosis.
 * HANYA membaca. Tidak menampilkan kata sandi apa pun.
 */
const deps = {};

const STATUS = { active: 'Aktif', suspended: 'Isolir', inactive: 'Nonaktif' };
const rupiah = (n) => `Rp ${Math.round(Number(n) || 0).toLocaleString('id-ID')}`;
const dateId = (value) => {
    const d = new Date(String(value || '').replace(' ', 'T'));
    return Number.isNaN(d.getTime()) ? '-' : d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' });
};

/** "6281234" dan "081234" dicari keduanya. */
function variants(term) {
    const clean = String(term || '').trim();
    const digits = clean.replace(/\D/g, '');
    const out = [clean];
    if (digits.length >= 8 && digits === clean.replace(/[\s+-]/g, '')) {
        if (digits.startsWith('62')) out.push(`0${digits.slice(2)}`);
        else if (digits.startsWith('0')) out.push(`62${digits.slice(1)}`);
    }
    return [...new Set(out.filter(Boolean))];
}

async function findCustomers(term) {
    const billing = (deps.billing || require('../config/billing'));
    const seen = new Map();
    // "cek 123" -> pelanggan dengan ID 123 lebih dulu
    if (/^\d{1,7}$/.test(String(term).trim())) {
        const byId = await (deps.db || require('./dbService')).dbGet('SELECT id, name, phone, username, pppoe_username, status FROM customers WHERE id = ?', [Number(term)]);
        if (byId) seen.set(byId.id, byId);
    }
    for (const t of variants(term)) {
        for (const row of await billing.searchCustomers(t)) if (!seen.has(row.id)) seen.set(row.id, row);
    }
    return [...seen.values()];
}

async function loadCustomer(id) {
    const { dbGet, dbAll } = deps.db || require('./dbService');
    const customer = await dbGet(`SELECT c.*, p.name AS package_name, ca.name AS area_name FROM customers c
        LEFT JOIN packages p ON p.id = c.package_id LEFT JOIN coverage_areas ca ON ca.id = c.coverage_area_id WHERE c.id = ?`, [id]);
    if (!customer) return null;
    customer.recent_invoices = await dbAll('SELECT invoice_number AS number, amount, status, due_date FROM invoices WHERE customer_id = ? ORDER BY id DESC LIMIT 6', [id]);
    return customer;
}

function formatList(matches, term) {
    const shown = matches.slice(0, 8).map((c, i) => `${i + 1}. *${c.name}* — ${c.pppoe_username || c.username || '-'} (${STATUS[String(c.status).toLowerCase()] || c.status}) · ID ${c.id}`);
    return `🔍 *${matches.length} pelanggan cocok dengan "${term}"*\n\n${shown.join('\n')}${matches.length > 8 ? `\n…dan ${matches.length - 8} lainnya` : ''}\n\nKetik *cek [ID]* atau nama/username yang lebih lengkap untuk detail.`;
}

function formatCard(customer, diagnosis) {
    const status = STATUS[String(customer.status).toLowerCase()] || customer.status || '-';
    const lines = [`👤 *${customer.name}* (ID ${customer.id})`];
    lines.push(`Status akun: *${status}* · Paket: ${customer.package_name || '-'}`);
    lines.push(`PPPoE: ${customer.pppoe_username || '-'} · Area: ${customer.area_name || '-'}`);
    if (customer.phone) lines.push(`HP: ${customer.phone}`);

    const mk = diagnosis?.mikrotik;
    lines.push('', '🌐 *KONEKSI*');
    if (mk?.tersedia) {
        lines.push(mk.online ? `🟢 ONLINE${mk.uptime ? ` · uptime ${mk.uptime}` : ''}${mk.ip ? ` · IP ${mk.ip}` : ''}` : '🔴 OFFLINE');
        if (mk.router) lines.push(`Router: ${mk.router}${mk.profil ? ` · profil ${mk.profil}` : ''}`);
    } else {
        lines.push(`Tidak dapat dicek (${mk?.alasan || 'data tidak tersedia'})`);
    }

    const md = diagnosis?.modem;
    lines.push('', '📡 *MODEM (ACSLite)*');
    if (md) {
        const age = Date.parse(String(md.data_acs_diperbarui || '').replace(' ', 'T') + 'Z');
        const stale = Number.isFinite(age) && Date.now() - age > 30 * 60 * 1000;
        lines.push(md.hilang_dari_acs ? '⚪ Tidak terdeteksi lagi di ACS' : (md.online ? '🟢 Online di ACS' : '🔴 Offline di ACS') + (stale ? ' (data tersimpan, belum terbaru)' : ''));
        if (md.merk || md.model) lines.push([md.merk, md.model].filter(Boolean).join(' ') + (md.firmware ? ` · FW ${md.firmware}` : ''));
        if (md.sn) lines.push(`SN: ${md.sn}${md.mac ? ` · MAC ${md.mac}` : ''}`);
        if (md.ip_wan) lines.push(`IP WAN: ${md.ip_wan}${md.uptime ? ` · uptime modem ${md.uptime}` : ''}`);
        if (md.redaman_dbm !== null && md.redaman_dbm !== undefined) lines.push(`Redaman: ${md.redaman_dbm} dBm${md.redaman_dbm <= -27 ? ' ⚠️ terlalu lemah' : ''}`);
        if (md.suhu_c !== null && md.suhu_c !== undefined) lines.push(`Suhu: ${md.suhu_c}°C`);
        if (md.ssid) lines.push(`SSID: ${md.ssid}${md.perangkat_terhubung !== null && md.perangkat_terhubung !== undefined ? ` · ${md.perangkat_terhubung} perangkat terhubung` : ''}`);
        if (md.terakhir_online_acs) lines.push(`Terakhir lapor ACS: ${md.terakhir_online_acs}`);
    } else {
        lines.push(`Belum tertaut ke perangkat ACS${customer.onu_sn ? ` (SN di billing: ${customer.onu_sn})` : ''}. Tautkan di menu Integrasi ACS.`);
    }

    const invoices = customer.recent_invoices || [];
    const unpaid = invoices.filter((i) => ['unpaid', 'overdue'].includes(String(i.status).toLowerCase()));
    lines.push('', '💰 *TAGIHAN*');
    lines.push(unpaid.length ? `Belum lunas: ${unpaid.length} (${rupiah(unpaid.reduce((s, i) => s + (Number(i.amount) || 0), 0))})` : 'Tidak ada tunggakan');
    for (const inv of invoices.slice(0, 3)) lines.push(`• ${inv.number} — ${rupiah(inv.amount)} — ${String(inv.status).toLowerCase() === 'paid' ? 'Lunas' : 'Belum lunas'} (jatuh tempo ${dateId(inv.due_date)})`);

    if (diagnosis?.kesimpulan?.length) {
        lines.push('', '🩺 *DIAGNOSIS*', ...diagnosis.kesimpulan.map((k) => `• ${k}`));
        if (diagnosis.langkah?.length) lines.push('', '*Saran:*', ...diagnosis.langkah.slice(0, 3).map((l, i) => `${i + 1}. ${l}`));
    }
    return lines.join('\n');
}

/** @returns {Promise<string>} teks balasan siap kirim */
async function check(term) {
    const query = String(term || '').trim();
    if (!query) return '❌ *FORMAT SALAH*\n\nKetik: *cek [nama / nomor HP / username / ID]*\nContoh: cek budi · cek 081234567890';
    const matches = await findCustomers(query);
    if (!matches.length) return `🔍 Pelanggan "${query}" tidak ditemukan.`;
    // ID persis ("cek 123") dipilih langsung bila ada
    const exact = /^\d{1,7}$/.test(query) ? matches.find((m) => String(m.id) === query) : null;
    const pick = exact || (matches.length === 1 ? matches[0] : null);
    if (!pick) return formatList(matches, query);
    const customer = await loadCustomer(pick.id);
    if (!customer) return `🔍 Pelanggan "${query}" tidak ditemukan.`;
    const diagnosis = await (deps.diagnose || require('./aiDiagnosis').diagnose)(customer, 'cek internet');
    return formatCard(customer, diagnosis);
}

module.exports = { deps, check, formatCard, formatList, variants };
