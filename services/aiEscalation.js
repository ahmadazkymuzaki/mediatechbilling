/**
 * Eskalasi keluhan internet dari asisten AI ke tim teknis. AI hanya menandai niatnya dengan penanda
 * [[TIKET]] di akhir balasan; keputusan membuat tiket dan kalimat tindak lanjut ada di sini (pasti),
 * supaya AI tidak berjanji kunjungan yang tidak pernah tercatat dan tiket tidak dibuat sembarangan.
 * Tiket memakai sistem laporan gangguan yang sudah ada (notifikasi ke grup teknisi ikut otomatis).
 */
const logger = require('../config/logger');

const deps = {};
const MARKER = /\s*\[\[\s*TIKET(?:-([A-Z]+))?\s*\]\]\s*/gi;
const COOLDOWN_MS = 6 * 60 * 60 * 1000;
const lastTicket = new Map(); // "jenis:id pelanggan" -> waktu
const ACTIVE = ['open', 'in_progress'];

/** { text: balasan tanpa penanda, wants: apakah AI menandai perlu tim, kind: 'gangguan' | 'wifi' } */
function extract(reply) {
    const raw = String(reply || '');
    const m = new RegExp(MARKER.source, 'i').exec(raw);
    return { text: raw.replace(MARKER, '\n').trim(), wants: !!m, kind: m && /^wifi$/i.test(m[1] || '') ? 'wifi' : 'gangguan' };
}

/** Syarat pasti: masalah terkonfirmasi sistem, pemandu langkah sudah berjalan, dan belum ada tiket aktif. */
function eligible({ customer, diagnosis, history, now = Date.now() }) {
    if (!customer || !diagnosis) return { ok: false, why: 'tanpa diagnosis' };
    const mk = diagnosis.mikrotik;
    if (!mk || !mk.tersedia || mk.online || mk.nonaktif) return { ok: false, why: 'koneksi tidak terkonfirmasi offline' };
    if ((diagnosis.kesimpulan || []).some((k) => /DIISOLIR|NONAKTIF/.test(k))) return { ok: false, why: 'isolir/nonaktif' };
    if (diagnosis.gangguan_jaringan && diagnosis.gangguan_jaringan.aktif) return { ok: false, why: 'gangguan massal' };
    if (!(history || []).some((h) => h.role === 'assistant')) return { ok: false, why: 'langkah awal belum dipandu' };
    if ((customer.active_trouble_reports || []).some((r) => ACTIVE.includes(String(r.status).toLowerCase()))) return { ok: false, why: 'sudah ada tiket aktif' };
    if (now - (lastTicket.get(`gangguan:${customer.id}`) || 0) < COOLDOWN_MS) return { ok: false, why: 'tiket baru saja dibuat' };
    return { ok: true };
}

function describe({ customer, diagnosis, lastMessage }) {
    const lines = ['Dibuat otomatis oleh asisten AI setelah pemandu langkah dasar belum menyelesaikan masalah.'];
    if (customer.pppoe_username) lines.push(`PPPoE: ${customer.pppoe_username}`);
    for (const k of (diagnosis.kesimpulan || [])) lines.push(`Diagnosis sistem: ${k}`);
    const m = diagnosis.modem;
    if (m && (m.redaman_dbm !== undefined && m.redaman_dbm !== null)) lines.push(`Redaman optik: ${m.redaman_dbm} dBm`);
    if (lastMessage) lines.push(`Pesan terakhir pelanggan: "${String(lastMessage).replace(/\s+/g, ' ').slice(0, 300)}"`);
    return lines.join('\n');
}

/** @returns {{id: string, sentence: string} | null} */
function createTicket({ customer, diagnosis, lastMessage, now = Date.now() }) {
    const trouble = deps.troubleReport || require('../config/troubleReport');
    try {
        // pemeriksaan ulang ke data tiket (bukan hanya data di percakapan)
        const existing = (trouble.getTroubleReportsByPhone ? trouble.getTroubleReportsByPhone(customer.phone) : []) || [];
        if (existing.some((r) => ACTIVE.includes(String(r.status).toLowerCase()))) return null;
        const report = trouble.createTroubleReport({
            name: customer.name,
            phone: customer.phone,
            location: customer.address || 'N/A',
            category: 'Internet Mati (AI)',
            description: describe({ customer, diagnosis, lastMessage }),
            priority: 'medium'
        });
        if (!report || !report.id) return null;
        lastTicket.set(`gangguan:${customer.id}`, now);
        return { id: report.id, sentence: `Kami sudah mencatat laporan Kakak ke tim teknis (nomor ${report.id}). Tim akan menindaklanjuti dan mengabari Kakak di chat ini.` };
    } catch (error) {
        logger.error(`[AI-TIKET] ${error.message}`);
        return null;
    }
}

const WIFI_CATEGORY = 'Ganti WiFi';

/**
 * Permintaan ganti nama/password WiFi yang tidak bisa lewat portal. Isi pesan pelanggan SENGAJA tidak ikut
 * ke tiket karena bisa memuat password.
 */
function createWifiTicket({ customer, now = Date.now() }) {
    const trouble = deps.troubleReport || require('../config/troubleReport');
    try {
        const existing = (trouble.getTroubleReportsByPhone ? trouble.getTroubleReportsByPhone(customer.phone) : []) || [];
        if (existing.some((r) => r.category === WIFI_CATEGORY && ACTIVE.includes(String(r.status).toLowerCase()))) return null;
        if (now - (lastTicket.get(`wifi:${customer.id}`) || 0) < COOLDOWN_MS) return null;
        const report = trouble.createTroubleReport({
            name: customer.name,
            phone: customer.phone,
            location: customer.address || 'N/A',
            category: WIFI_CATEGORY,
            description: `Pelanggan meminta ganti nama/password WiFi dan belum bisa lewat portal. Dibuat otomatis oleh asisten AI. Hubungi pelanggan untuk mengonfirmasi nama dan password baru (jangan lewat log chat).${customer.pppoe_username ? `\nPPPoE: ${customer.pppoe_username}` : ''}`,
            priority: 'low'
        });
        if (!report || !report.id) return null;
        lastTicket.set(`wifi:${customer.id}`, now);
        return { id: report.id, sentence: `Permintaan ganti WiFi Kakak sudah kami catat ke tim (nomor ${report.id}) dan akan kami proses. Kami kabari di chat ini ya.` };
    } catch (error) {
        logger.error(`[AI-TIKET-WIFI] ${error.message}`);
        return null;
    }
}

/** Pemrosesan balasan AI: kembalikan teks akhir untuk pelanggan. */
function finalize({ reply, customer, diagnosis, history, lastMessage, portalWifi = false }) {
    const { text, wants, kind } = extract(reply);
    if (!wants) return { text, ticket: null };
    if (kind === 'wifi') {
        // portal aktif: panduan portal harus sudah diberikan dulu (ada balasan bot di riwayat)
        if (!customer || (portalWifi && !(history || []).some((h) => h.role === 'assistant'))) {
            logger.info('[AI-TIKET-WIFI] penanda diabaikan: panduan portal belum diberikan / pelanggan tidak dikenal');
            return { text, ticket: null };
        }
        const wifi = createWifiTicket({ customer });
        return wifi ? { text: `${text}\n\n${wifi.sentence}`.trim(), ticket: wifi } : { text, ticket: null };
    }
    const check = eligible({ customer, diagnosis, history });
    if (!check.ok) {
        logger.info(`[AI-TIKET] penanda diabaikan: ${check.why}`);
        return { text, ticket: null };
    }
    const ticket = createTicket({ customer, diagnosis, lastMessage });
    return ticket ? { text: `${text}\n\n${ticket.sentence}`.trim(), ticket } : { text, ticket: null };
}

const reset = () => lastTicket.clear();

module.exports = { deps, extract, eligible, createTicket, createWifiTicket, finalize, reset };
