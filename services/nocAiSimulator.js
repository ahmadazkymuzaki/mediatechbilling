/**
 * Simulator diagnosis NOC AI untuk admin. Menjalankan alur yang sama dengan bot (aiDiagnosis.diagnose, hanya
 * membaca) lalu MENAKSIR keputusan eskalasi tanpa efek samping: tidak mengirim WA, tidak membuat tiket,
 * tidak mendaftarkan pengawas, tidak menyentuh perangkat. Pratinjau balasan memakai LLM (opsional).
 */
const deps = { billing: null, diagnosis: null, escalation: null, ai: null, actions: null, config: null };
const get = (name, mod) => deps[name] || require(mod);

function reasonNotEvaluated(customer, diagnosis, cfg) {
    if (!cfg.enabled) return 'NOC AI dimatikan (master switch OFF)';
    if (String(customer.status).toLowerCase() !== 'active') return `akun berstatus ${customer.status}`;
    if ((diagnosis.kesimpulan || []).some((k) => /DIISOLIR|NONAKTIF/.test(k))) return 'akun diisolir/nonaktif';
    if (!diagnosis.dicek_langsung) return 'pesan tidak dikenali sebagai keluhan jaringan';
    return 'korelasi tidak menghasilkan data';
}

function decisionLabel({ verdict, elig, cfg, noc }) {
    if (!noc) return { kode: 'DASAR', label: 'Mode dasar: panduan bertahap seperti biasa, tiket dibuat bila langkah dasar belum menyelesaikan.' };
    if (verdict && verdict.mass && cfg.actions.suppress_mass_tickets) return { kode: 'DITAHAN_MASSAL', label: cfg.actions.auto_recovery_notify ? 'Ditahan karena gangguan massal dan dicatat sebagai pengawas pemulihan.' : 'Ditahan karena gangguan massal; tidak ada tiket individu.' };
    if (verdict && verdict.ticket_hint === 'instant' && cfg.actions.instant_los_ticket && elig.ok) return { kode: 'TIKET_INSTAN', label: 'Akan membuat tiket prioritas langsung di chat pertama (LOS terkonfirmasi, tetangga satu ODP online).' };
    if (!cfg.actions.auto_create_ticket) return { kode: 'TIKET_MATI', label: 'Pembuatan tiket otomatis dimatikan oleh admin.' };
    if (!verdict) return { kode: 'PANDU', label: 'Tidak ada indikasi gangguan jaringan: dipandu dulu, tiket hanya bila perangkat pelanggan tetap bermasalah.' };
    return { kode: 'TIKET_SETELAH_PANDU', label: 'Dipandu langkah dasar dulu; tiket dibuat bila belum pulih.' };
}

async function simulate({ customerId, message, withReply = false, now = Date.now() }) {
    const billing = get('billing', '../config/billing');
    const customer = await billing.getCustomerById(customerId);
    if (!customer) return null;
    customer.recent_invoices = [];
    const diag = get('diagnosis', './aiDiagnosis');
    const esc = get('escalation', './aiEscalation');
    const cfg = deps.config ? deps.config() : require('./nocAiConfig').get();

    const diagnosis = await diag.diagnose(customer, message, []);
    const noc = diagnosis._noc || null;
    const verdict = noc ? noc.verdict : null;
    const elig = esc.eligible({ customer: { ...customer, active_trouble_reports: [] }, diagnosis, history: [{ role: 'assistant', content: '-' }], now });
    const keputusan = { ...decisionLabel({ verdict, elig, cfg, noc }), alasan_tiket: elig.ok ? null : elig.why };

    const aksi = await get('actions', './aiNocActions').record({ customer, diagnosis, text: message, simulated: true, now });

    let reply = null, replyError = null;
    if (withReply) {
        try {
            const ctx = { id: customer.id, name: customer.name, package: customer.package_name, status: customer.status, is_online: customer.is_online ? 'Online' : 'Offline', address: customer.address, recent_invoices: [], active_trouble_reports: [] };
            const out = await get('ai', './geminiAi').generateCsResponse(ctx, message, undefined, { diagnosis, history: [] });
            const text = out && typeof out === 'object' ? (out.text || out.reply) : out;
            reply = text ? String(esc.extract(String(text)).text || text) : null;
            if (!reply && typeof diag.buildDeterministicFallbackReply === 'function') {
                reply = diag.buildDeterministicFallbackReply(ctx, diagnosis);
            }
            if (!reply) replyError = 'AI tidak memberi balasan (semua model gagal atau kunci belum diisi)';
        } catch (e) {
            if (typeof diag.buildDeterministicFallbackReply === 'function') {
                reply = diag.buildDeterministicFallbackReply(customer, diagnosis);
            }
            if (!reply) replyError = e.message;
        }
    }

    return {
        pelanggan: { id: customer.id, nama: customer.name, status: customer.status },
        noc_aktif: !!noc,
        lapis: noc ? noc.layers.map((l) => ({ n: l.n, id: l.id, label: l.label, state: l.state, catatan: l.note })) : [],
        tidak_dievaluasi: noc ? null : reasonNotEvaluated(customer, diagnosis, cfg),
        vonis: verdict ? { kode: verdict.code, lapis: verdict.layer, cakupan: verdict.scope, massal: !!verdict.mass, ringkasan: verdict.ringkasan, rekomendasi: verdict.rekomendasi, bukti: verdict.bukti } : null,
        topologi: noc ? noc.topologi : null,
        kesimpulan: diagnosis.kesimpulan || [], langkah: diagnosis.langkah || [],
        keputusan, aksi_tercatat: aksi.actions,
        balasan: reply, balasan_galat: replyError, dry_run: true
    };
}

module.exports = { deps, simulate, decisionLabel };
