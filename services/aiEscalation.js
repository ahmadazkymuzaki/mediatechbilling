/**
 * Eskalasi keluhan internet dari asisten AI ke tim teknis. AI hanya menandai niatnya dengan penanda
 * [[TIKET]] di akhir balasan; keputusan membuat tiket dan kalimat tindak lanjut ada di sini (pasti),
 * supaya AI tidak berjanji kunjungan yang tidak pernah tercatat dan tiket tidak dibuat sembarangan.
 * Tiket memakai sistem laporan gangguan yang sudah ada (notifikasi ke grup teknisi ikut otomatis).
 */
const logger = require('../config/logger');

const deps = {};
const MARKER = /\s*\[\[\s*TIKET\s*\]\]\s*/gi;
const COOLDOWN_MS = 6 * 60 * 60 * 1000;
const lastTicket = new Map(); // customer id -> waktu
const ACTIVE = ['open', 'in_progress'];

/** { text: balasan tanpa penanda, wants: apakah AI menandai perlu teknisi } */
function extract(reply) {
    const raw = String(reply || '');
    return { text: raw.replace(MARKER, '\n').trim(), wants: new RegExp(MARKER.source, 'i').test(raw) };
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
    if (now - (lastTicket.get(customer.id) || 0) < COOLDOWN_MS) return { ok: false, why: 'tiket baru saja dibuat' };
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
        lastTicket.set(customer.id, now);
        return { id: report.id, sentence: `Kami sudah mencatat laporan Kakak ke tim teknis (nomor ${report.id}). Tim akan menindaklanjuti dan mengabari Kakak di chat ini.` };
    } catch (error) {
        logger.error(`[AI-TIKET] ${error.message}`);
        return null;
    }
}

/** Pemrosesan balasan AI: kembalikan teks akhir untuk pelanggan. */
function finalize({ reply, customer, diagnosis, history, lastMessage }) {
    const { text, wants } = extract(reply);
    if (!wants) return { text, ticket: null };
    const check = eligible({ customer, diagnosis, history });
    if (!check.ok) {
        logger.info(`[AI-TIKET] penanda diabaikan: ${check.why}`);
        return { text, ticket: null };
    }
    const ticket = createTicket({ customer, diagnosis, lastMessage });
    return ticket ? { text: `${text}\n\n${ticket.sentence}`.trim(), ticket } : { text, ticket: null };
}

const reset = () => lastTicket.clear();

module.exports = { deps, extract, eligible, createTicket, finalize, reset };
