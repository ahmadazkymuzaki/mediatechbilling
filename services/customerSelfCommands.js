/**
 * Perintah WhatsApp pelanggan untuk dirinya sendiri: status, devices, diagnostic, dll.
 * Data dari billing, MikroTik (read-only), dan cache ACSLite. Tidak mengubah apa pun dan
 * tidak pernah memuat kata sandi atau data pelanggan lain.
 */
const deps = {};

const FIRST_WORD = (text) => String(text || '').trim().toLowerCase().replace(/^[!/]/, '').split(/\s+/)[0];

// kata perintah (bukan bahasa biasa) yang wajib sampai ke handler, bukan ke AI
const GROUPS = {
    status: ['status'], devices: ['devices', 'connected'], diagnostic: ['diagnostic', 'diagnosa'],
    history: ['history', 'riwayat'], speedtest: ['speedtest', 'bandwidth'], refresh: ['refresh'],
    wifi: ['gantiwifi', 'ubahwifi', 'changewifi', 'gantissid', 'ubahssid', 'setwifi'],
    password: ['gantipass', 'ubahpass', 'changepass', 'gantisandi', 'ubahsandi', 'gantipw', 'gantipassword', 'ubahpassword']
};
const WORDS = new Map(Object.entries(GROUPS).flatMap(([kind, list]) => list.map((w) => [w, kind])));
const EXTRA = new Set(['menu', 'help', 'daftar']);

/** Jenis perintah pelanggan ('status', 'devices', ...), atau null bila pesan bahasa biasa. */
const BILL_PHRASES = new Set(['tagihan', 'cek tagihan', 'cektagihan', 'tagihan saya', 'cek tagihan saya']);
const WITH_ARGS = new Set(['wifi', 'password']); // gantiwifi NamaBaru: boleh ada argumen
const kindOf = (text) => {
    const clean = String(text || '').trim().toLowerCase().replace(/^[!/]/, '').replace(/[\s.!?]+$/g, '').replace(/\s+/g, ' ');
    if (BILL_PHRASES.has(clean)) return 'tagihan';
    const kind = WORDS.get(FIRST_WORD(text));
    // "status internet saya mati" adalah keluhan (untuk AI), bukan perintah "status"
    return kind && (WITH_ARGS.has(kind) || !clean.includes(' ')) ? kind : null;
};

/** true bila pesan adalah perintah bot sehingga tidak boleh diserahkan ke AI. */
const isCommand = (text) => !!kindOf(text) || (EXTRA.has(FIRST_WORD(text)) && !/\s/.test(String(text || '').trim().replace(/[\s.!?]+$/g, '')));

const rupiah = (n) => `Rp ${Math.round(Number(n) || 0).toLocaleString('id-ID')}`;

async function findCustomer({ senderNumber, senderLid }) {
    const billing = deps.billing || require('../config/billing');
    let customer = null;
    if (senderLid) customer = await billing.getCustomerByWhatsAppLid(senderLid);
    const number = String(senderNumber || '').replace(/\D/g, '');
    if (!customer && number) {
        customer = await billing.getCustomerByPhone(number);
        if (!customer && number.startsWith('62')) customer = await billing.getCustomerByPhone(`0${number.slice(2)}`);
    }
    return customer;
}

const NOT_FOUND = '❌ *Nomor ini belum terhubung ke akun pelanggan.*\n\nSilakan hubungi admin agar nomor WhatsApp Anda didaftarkan, lalu coba lagi.';
const STATUS = { active: 'Aktif', suspended: 'Isolir (ada tagihan belum dibayar)', inactive: 'Nonaktif' };

const payLink = (number) => (deps.quickPayLink || require('../config/message-templates').getQuickPayDirectLink)(number);

async function unpaidOf(customer) {
    const { dbAll } = deps.db || require('./dbService');
    return dbAll("SELECT invoice_number AS number, amount, due_date FROM invoices WHERE customer_id = ? AND LOWER(status) IN ('unpaid','overdue') ORDER BY due_date", [customer.id]);
}

async function statusText(customer) {
    const diagnosis = await (deps.diagnose || require('./aiDiagnosis').diagnose)(customer, 'status internet');
    const unpaid = await unpaidOf(customer);
    const mk = diagnosis?.mikrotik, md = diagnosis?.modem;
    const lines = ['📶 *STATUS LAYANAN ANDA*', '', `Nama: *${customer.name}*`, `Paket: ${customer.package_name || '-'}`,
        `Akun: ${STATUS[String(customer.status).toLowerCase()] || customer.status || '-'}`];
    lines.push('', mk?.tersedia ? (mk.online ? `🟢 Koneksi internet: *TERSAMBUNG*${mk.uptime ? ` (sudah ${mk.uptime})` : ''}` : '🔴 Koneksi internet: *TERPUTUS*') : '⚪ Koneksi internet: belum bisa dicek saat ini');
    if (md) {
        lines.push(md.online ? '🟢 Modem: terhubung ke sistem' : '🔴 Modem: tidak terhubung ke sistem');
        if (md.redaman_dbm !== null && md.redaman_dbm !== undefined) lines.push(`📡 Sinyal fiber: ${md.redaman_dbm} dBm${md.redaman_dbm <= -27 ? ' (lemah)' : ''}`);
        if (md.ssid) lines.push(`WiFi: ${md.ssid}${md.perangkat_terhubung !== null && md.perangkat_terhubung !== undefined ? ` · ${md.perangkat_terhubung} perangkat terhubung` : ''}`);
    }
    lines.push('', unpaid.length ? `💰 Tagihan belum lunas: ${unpaid.length} (${rupiah(unpaid.reduce((s, i) => s + (Number(i.amount) || 0), 0))})` : '💰 Tidak ada tagihan tertunggak');
    if (diagnosis?.kesimpulan?.length) lines.push('', ...diagnosis.kesimpulan.map((k) => `• ${k}`));
    return lines.join('\n');
}

async function tagihanText(customer) {
    const unpaid = await unpaidOf(customer);
    const get = deps.getSetting || require('../config/settingsManager').getSetting;
    const lines = ['💰 *TAGIHAN ANDA*', ''];
    if (!unpaid.length) lines.push('Tidak ada tagihan tertunggak. Terima kasih! 🙏');
    else {
        lines.push(...unpaid.slice(0, 6).map((i) => `• ${i.number} — ${rupiah(i.amount)} (jatuh tempo ${String(i.due_date || '-').slice(0, 10)})\n  Bayar online: ${payLink(i.number)}`));
        lines.push('', `Total: *${rupiah(unpaid.reduce((s, i) => s + (Number(i.amount) || 0), 0))}*`);
        const bank = get('payment_bank_name', ''), rek = get('payment_account_number', ''), an = get('payment_account_holder', '');
        if (bank && rek) lines.push('', `Pembayaran: ${bank} ${rek}${an ? ` a.n. ${an}` : ''}`, 'Kirim bukti transfer ke sini setelah membayar.');
    }
    return lines.join('\n');
}

async function devicesText(customer) {
    const { dbGet } = deps.db || require('./dbService');
    const info = (await (deps.loadModemInfo || require('./customerModemInfo').loadModemInfo)([customer])).get(customer.id);
    if (!info) return '📱 *PERANGKAT TERHUBUNG*\n\nModem Anda belum terhubung ke sistem, sehingga daftar perangkat belum bisa ditampilkan. Hubungi teknisi bila perlu.';
    const net = await dbGet('SELECT hosts FROM acsl_net WHERE sn = ?', [info.sn]).catch(() => null);
    let hosts = [];
    try { hosts = JSON.parse((net && net.hosts) || '[]'); } catch (_) { /* cache rusak */ }
    const rows = hosts.slice(0, 15).map((h, i) => `${i + 1}. ${h.HostName || 'Perangkat'} — ${h.IPAddress || '-'} (${h.InterfaceType === '802.11' ? 'WiFi' : 'Kabel'})`);
    const total = info.clients ?? hosts.length;
    return `📱 *PERANGKAT TERHUBUNG* (${total})\n\n${rows.length ? rows.join('\n') : 'Daftar perangkat belum tersedia.'}${hosts.length > 15 ? `\n…dan ${hosts.length - 15} lainnya` : ''}\n\n_Data dari modem, diperbarui berkala._`;
}

async function diagnosticText(customer) {
    const d = await (deps.diagnose || require('./aiDiagnosis').diagnose)(customer, 'cek internet');
    const lines = ['🩺 *DIAGNOSA JARINGAN*', ''];
    lines.push(...(d?.kesimpulan?.length ? d.kesimpulan.map((k) => `• ${k}`) : ['• Belum ada temuan masalah dari sisi kami.']));
    if (d?.langkah?.length) lines.push('', '*Yang bisa dicoba:*', ...d.langkah.slice(0, 3).map((l, i) => `${i + 1}. ${l}`));
    lines.push('', 'Masalah berlanjut? Ceritakan keluhan Anda di sini atau hubungi teknisi.');
    return lines.join('\n');
}

function guide(kind) {
    const base = String((deps.getSetting || require('../config/settingsManager').getSetting)('app_base_url', '') || '').replace(/\/$/, '');
    const portal = base ? `\nPortal pelanggan: ${base}/customer/login` : '';
    if (kind === 'wifi' || kind === 'password') return `🔐 *GANTI WIFI*\n\nUntuk keamanan, nama dan password WiFi diubah lewat portal pelanggan (dengan kode verifikasi WhatsApp) atau oleh teknisi kami.${portal}`;
    if (kind === 'history') return '🕘 Riwayat koneksi belum tersedia lewat WhatsApp. Ketik *status* untuk kondisi saat ini, atau hubungi teknisi.';
    if (kind === 'speedtest') return '⚡ Uji kecepatan belum tersedia lewat WhatsApp. Silakan tes di speedtest.net, lalu kirim hasilnya ke sini bila internet terasa lambat.';
    return '🔄 Data modem diperbarui otomatis oleh sistem. Ketik *status* untuk melihat kondisi terbaru Anda.';
}

/** @returns {Promise<string|null>} teks balasan, atau null bila bukan perintah pelanggan */
async function reply(text, sender) {
    const kind = kindOf(text);
    if (!kind) return null;
    if (['wifi', 'password', 'history', 'speedtest'].includes(kind)) return guide(kind);
    const customer = await findCustomer(sender || {});
    if (!customer) return NOT_FOUND;
    if (kind === 'status') return statusText(customer);
    if (kind === 'refresh') return `${guide('refresh')}\n\n${await statusText(customer)}`;
    if (kind === 'tagihan') return tagihanText(customer);
    if (kind === 'devices') return devicesText(customer);
    return diagnosticText(customer);
}

module.exports = { deps, kindOf, isCommand, reply, findCustomer };
