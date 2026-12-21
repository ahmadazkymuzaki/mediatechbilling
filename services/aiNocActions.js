/**
 * Efek samping ringan dari vonis NOC saat pelanggan mengeluh: daftarkan pengawas pemulihan (gangguan massal)
 * dan catat keputusan untuk audit admin. Hanya menulis ke tabel NOC AI sendiri; tidak membuat tiket,
 * tidak mengirim WA, tidak menyentuh perangkat.
 */
const deps = { store: null, config: null };
const store = () => deps.store || require('./nocAiStore');
const config = () => (deps.config ? deps.config() : require('./nocAiConfig').get());

async function record({ customer, diagnosis, text, now = Date.now(), simulated = false }) {
    const noc = diagnosis && diagnosis._noc;
    if (!customer || !noc || !noc.enabled) return { actions: [] };
    const cfg = config();
    const v = noc.verdict;
    const actions = [];
    if (v && v.mass) {
        if (cfg.actions.auto_recovery_notify && !simulated) {
            const w = await store().addWatcher({ customer, scope: v.scope, verdictCode: v.code, scopeKey: require('./aiNocAdminAsk').scopeKeyOf(v, noc.topologi || {}), now });
            actions.push(w.created ? 'pengawas_pemulihan' : 'pengawas_sudah_ada');
        }
        if (cfg.actions.suppress_mass_tickets) actions.push('tiket_individu_ditahan');
        if (cfg.admin_ask && cfg.admin_ask.enabled && !simulated) {
            const q = await require('./aiNocAdminAsk').onMassVerdict({ noc, now }).catch(() => ({ asked: false }));
            actions.push(q.asked ? 'tanya_admin' : (q.incidentId ? 'kasus_sudah_ada' : 'tanya_admin_gagal'));
        }
    }
    if (v && v.ticket_hint === 'instant' && cfg.actions.instant_los_ticket) actions.push('tiket_instan_diizinkan');
    await store().logDecision({ customer, complaint: text, verdict: v, actions, simulated, now });
    return { actions };
}

module.exports = { deps, record };
