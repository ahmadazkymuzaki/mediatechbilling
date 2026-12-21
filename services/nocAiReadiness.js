/**
 * Kesiapan data untuk NOC AI (hanya baca): seberapa banyak pelanggan yang bisa didiagnosis dari sisi OLT,
 * dan apakah polling OLT segar. Ditampilkan di halaman kontrol agar admin tahu batas akurasinya.
 */
const deps = { db: null, now: () => Date.now(), config: null };
const db = () => deps.db || require('./dbService');
const q = async (sql, p = []) => { try { return await db().dbAll(sql, p); } catch (_) { return null; } };
const norm = (v) => String(v || '').replace(/[^0-9a-z]/gi, '').toUpperCase();

async function readiness(now = deps.now()) {
    const cfg = deps.config ? deps.config() : require('./nocAiConfig').get();
    const staleMs = cfg.stale_minutes * 60000;
    const cust = (await q(`SELECT id, onu_sn, odp_id FROM customers WHERE status = 'active'`)) || [];
    const onus = (await q('SELECT customer_id, sn FROM olt_onus')) || [];
    const linkedIds = new Set(onus.filter((o) => o.customer_id).map((o) => o.customer_id));
    const bySn = new Set(onus.map((o) => norm(o.sn)).filter(Boolean));
    const linked = cust.filter((c) => linkedIds.has(c.id) || (c.onu_sn && bySn.has(norm(c.onu_sn)))).length;
    const withOdp = cust.filter((c) => String(c.odp_id || '').trim()).length;
    const olts = ((await q('SELECT o.id, o.name, p.last_success_at, p.last_error FROM olts o LEFT JOIN olt_poll_status p ON p.olt_id = o.id ORDER BY o.name')) || []).map((o) => {
        const t = o.last_success_at ? Date.parse(o.last_success_at) : NaN;
        const ageMin = Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 60000)) : null;
        const fresh = ageMin !== null && now - t <= staleMs;
        return { id: o.id, nama: o.name, menit_lalu: ageMin, status: fresh ? 'segar' : (o.last_error ? 'gagal' : 'basi'), galat: o.last_error ? String(o.last_error).slice(0, 120) : null };
    });
    const fo = (await q(`SELECT COUNT(*) AS n FROM fo_outages WHERE status <> 'resolved'`)) || [{ n: 0 }];
    const watching = (await q(`SELECT COUNT(*) AS n FROM ai_outage_watchers WHERE status = 'watching'`)) || [{ n: 0 }];
    const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
    return {
        pelanggan_aktif: cust.length, tertaut_onu: linked, tertaut_onu_pct: pct(linked, cust.length),
        punya_odp: withOdp, punya_odp_pct: pct(withOdp, cust.length),
        olt: olts, olt_segar: olts.filter((o) => o.status === 'segar').length,
        outage_fnms_aktif: fo[0].n, pengawas_aktif: watching[0].n, batas_basi_menit: cfg.stale_minutes
    };
}

module.exports = { deps, readiness };
