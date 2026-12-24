/**
 * Pesan teks dari nomor yang tidak ada di database (komplain atau konfirmasi pembayaran dari nomor lain).
 * Pesan diteruskan ke grup staf yang sesuai supaya tidak hilang, pengirim dibalas dengan templat tetap
 * (tanpa AI, jadi tetap jalan saat AI limit). Nomor TIDAK diikat ke akun pelanggan dan tidak ada data
 * pelanggan yang dibuka: pencocokan identitas dilakukan staf.
 */
const GROUP_RE = /^\d{5,}(-\d+)?@g\.us$/;
const WINDOW_MS = 30 * 60 * 1000;
const MAX_PER_WINDOW = 5;

const deps = {};
const seen = new Map(); // sender -> { start, count, kinds:Set }

const PAYMENT = /\b(bayar|dibayar|pembayaran|transfer|tf|lunas|bukti|konfirmasi|struk|resi)\b/i;
// kata masalah saja; kata netral (internet, wifi, paket) tidak dihitung supaya pertanyaan harga/pasang baru tidak ikut diteruskan
const COMPLAINT = /(gangguan|komplain|keluhan|complain|rusak|lemot|lemah|lelet|putus|mati|\bdown\b|\blos\b|merah|error|tidak bisa|ga bisa|gak bisa|nggak bisa|tidak konek|ga konek|gak konek|belum bisa)/i;

/** ['payment','complaint'] untuk yang cocok; kosong bila bukan keduanya. */
function classify(text) {
    const t = String(text || '');
    const kinds = [];
    if (PAYMENT.test(t)) kinds.push('payment');
    if (COMPLAINT.test(t)) kinds.push('complaint');
    return kinds;
}

const jidOf = (number) => {
    let d = String(number || '').replace(/\D/g, '');
    if (d.startsWith('0')) d = `62${d.slice(1)}`;
    return d.length >= 8 ? `${d}@s.whatsapp.net` : null;
};

function destinations(kind, get) {
    const admins = (Array.isArray(get('admins', [])) ? get('admins', []) : []).map(jidOf).filter(Boolean);
    const key = kind === 'payment' ? 'payment_proof_group_id' : 'technician_group_id';
    const group = String(get(key, '') || '').trim();
    // grup bila diatur; bila belum, ke nomor admin supaya pesan tidak hilang
    return GROUP_RE.test(group) ? [group] : admins;
}

const KIND_LABEL = { payment: 'KONFIRMASI PEMBAYARAN', complaint: 'KELUHAN / GANGGUAN' };
const REPLY = {
    complaint: 'Terima kasih, laporan Kakak sudah kami teruskan ke tim teknisi. Karena nomor WA ini belum terdaftar di sistem kami, boleh bantu infokan *nama pemilik WiFi* dan *alamat/desa pemasangan* ya Kak agar langsung kami cocokkan dan tindak lanjuti.',
    payment: 'Terima kasih, pesan Kakak sudah kami teruskan ke tim keuangan. Karena nomor WA ini belum terdaftar di sistem kami, boleh kirimkan foto bukti pembayaran beserta *nama pemilik WiFi* dan *alamat rumah* (atau nomor invoice bila ada) agar segera kami cocokkan.'
};

const clip = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 500);

/**
 * @returns {Promise<null | {reply: string|null, notices: {jid: string, text: string}[]}>}
 * null = bukan urusan layanan ini (lanjut ke alur biasa). reply null = diam (sudah diteruskan / dibatasi).
 */
async function handle({ text, senderNumber, senderLid, remoteJid, now = Date.now() }) {
    if (!text || String(remoteJid || '').endsWith('@g.us')) return null;
    const customer = await (deps.findCustomer || require('./customerSelfCommands').findCustomer)({ senderNumber, senderLid });
    if (customer) return null;

    const key = senderNumber || senderLid || remoteJid;
    const get = deps.getSetting || require('../config/settingsManager').getSetting;
    let entry = seen.get(key);
    if (entry && now - entry.start > WINDOW_MS) entry = null;
    const kinds = classify(text);

    if (!entry) {
        if (!kinds.length) return null; // pertanyaan umum: tetap dijawab alur biasa
        entry = { start: now, count: 0, kinds: new Set(kinds) };
        seen.set(key, entry);
    }
    // sudah di tangan staf: pesan lanjutan ikut diteruskan, bot tidak menjawab lagi
    const first = entry.count === 0;
    if (entry.count >= MAX_PER_WINDOW) return { reply: null, notices: [] };
    entry.count += 1;
    kinds.forEach((k) => entry.kinds.add(k));

    const sender = senderNumber ? `+${String(senderNumber).replace(/^\+/, '')}` : (senderLid || '-');
    const targets = new Map();
    for (const kind of entry.kinds) {
        const label = KIND_LABEL[kind];
        const body = [`🆕 *${first ? 'PESAN DARI NOMOR TIDAK TERDAFTAR' : 'PESAN LANJUTAN (TIDAK TERDAFTAR)'}* — ${label}`, '', `Pengirim: ${sender}${senderNumber ? ` (wa.me/${String(senderNumber).replace(/\D/g, '')})` : ''}`, `Pesan: "${clip(text)}"`];
        if (first) body.push('', 'Mohon hubungi pengirim dan verifikasi identitasnya. Bila benar pelanggan, hubungkan nomornya lewat perintah *reg*.');
        for (const jid of destinations(kind, get)) {
            if (!targets.has(jid)) targets.set(jid, body.join('\n')); // satu pesan per tujuan, tanpa dobel
        }
    }
    const notices = [...targets].map(([jid, msg]) => ({ jid, text: msg }));
    // tidak ada tujuan (grup dan nomor admin kosong): jangan berjanji meneruskan, serahkan ke alur biasa
    if (!notices.length) { if (first) seen.delete(key); return null; }
    const kind = entry.kinds.has('complaint') ? 'complaint' : 'payment';
    return { reply: first ? REPLY[kind] : null, notices };
}

const reset = () => seen.clear();

module.exports = { deps, classify, handle, reset, GROUP_RE };
