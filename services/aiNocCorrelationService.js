/**
 * Mesin korelasi NOC 7-lapis untuk asisten AI CS. SEMUA vonis dihitung di sini secara deterministik dari data
 * monitoring yang sudah ada; LLM hanya merangkai bahasa dari hasilnya. Hanya MEMBACA tabel (tanpa SNMP walk,
 * tanpa menyentuh perangkat) dan memakai cache memori singkat untuk data global.
 *
 *   1 METRO            gangguan pusat / mode backup            (dari checkUpstreamStatus, diberikan pemanggil)
 *   2 ROUTER_AP        router cabang offline                   (noc_device_status)
 *   3 OLT_BACKBONE     >=2 OLT tak terbaca / 1 OLT tak terbaca (polling OLT)
 *   4 PON_MASS         banyak ONU 1 PON offline: fiber vs listrik
 *   5 ODP_CLUSTER      outage FNMS terkonfirmasi / 1 ODP bergejolak
 *   6 INDIVIDUAL_ONU   ONU individu (listrik, dropcore, PPPoE, redaman)
 *   7 HOME_WIFI        bandwidth penuh, WiFi padat, modem panas
 *
 * Prinsip kejujuran data: polling basi / ONU tak tertaut = "unknown", bukan "offline". Bila SEMUA OLT basi,
 * yang bermasalah adalah monitoring, bukan jaringan, jadi tidak ada vonis gangguan backbone.
 * Keluaran untuk AI hanya berisi jumlah dan kode: tidak ada IP, community, atau nama pelanggan lain.
 */
const nocConfig = require('./nocAiConfig');

const deps = { db: null, now: () => Date.now(), upstream: null, config: null, backbone: null };
const db = () => deps.db || require('./dbService');
const cfg = () => (deps.config ? deps.config() : nocConfig.get());

const LAYER_DEFS = [
    { n: 1, id: 'metro', label: 'Jaringan pusat (Metro)' },
    { n: 2, id: 'branch_router_ap', label: 'Router cabang & Radio AP' },
    { n: 3, id: 'olt_backbone', label: 'OLT & jalur backbone' },
    { n: 4, id: 'pon_mass', label: 'Port PON (gangguan massal)' },
    { n: 5, id: 'odp_cluster', label: 'ODP / splitter & outage FNMS' },
    { n: 6, id: 'individual_onu', label: 'ONU individu pelanggan' },
    { n: 7, id: 'home_wifi', label: 'WiFi, bandwidth & modem' }
];

const isUp = (s) => /^(up|online)$/i.test(String(s || '').trim());
const normSn = (s) => String(s || '').replace(/[^0-9a-z]/gi, '').toUpperCase();
const ponOf = (state, onu) => (state && state.pon_port) || ((String((onu && onu.onu_index) || '').match(/^(.+):\d+$/) || [])[1]) || '';
const num = (v) => { const n = Number(String(v == null ? '' : v).replace(',', '.')); return v === null || v === '' || v === undefined || !Number.isFinite(n) ? null : n; };

/** Buang IP, MAC, dan kata kunci kredensial dari teks yang akan dilihat LLM / pelanggan. */
function scrub(text) {
    return String(text == null ? '' : text)
        .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[ip]')
        .replace(/\b[0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}\b/gi, '[mac]')
        .replace(/(community|password|sandi|secret|token)\s*[:=]\s*\S+/gi, '$1 [disembunyikan]');
}

/* ------------------------------ snapshot global ------------------------------ */
let cache = { at: 0, key: '', value: null };
const reset = () => { cache = { at: 0, key: '', value: null }; };

async function safeAll(sql, params, warnings, label) {
    try { return await db().dbAll(sql, params || []); } catch (e) { warnings.push(`${label}: ${e.message}`); return []; }
}

async function loadSnapshot(now, c) {
    const warnings = [];
    const [olts, onus, states, custs, routes, odps, fo, devices] = [
        await safeAll('SELECT o.id, o.name, p.last_success_at, p.last_error FROM olts o LEFT JOIN olt_poll_status p ON p.olt_id = o.id', [], warnings, 'olts'),
        await safeAll('SELECT olt_id, onu_index, sn, status, rx_power, distance_m, customer_id FROM olt_onus', [], warnings, 'olt_onus'),
        await safeAll('SELECT olt_id, onu_index, pon_port, status, down_reason, last_valid_rx, rx_before_disconnect FROM olt_onu_state', [], warnings, 'olt_onu_state'),
        await safeAll(`SELECT id, onu_sn, odp_id FROM customers WHERE (odp_id IS NOT NULL AND odp_id <> '') OR (onu_sn IS NOT NULL AND onu_sn <> '')`, [], warnings, 'customers'),
        await safeAll('SELECT customer_id, odp_id FROM cable_routes WHERE odp_id IS NOT NULL', [], warnings, 'cable_routes'),
        await safeAll('SELECT id, code, name FROM odps', [], warnings, 'odps'),
        await safeAll(`SELECT i.entity_id AS customer_id, o.id AS outage_id, o.outage_type FROM fo_outage_impacts i JOIN fo_outages o ON o.id = i.outage_id
                       WHERE o.status <> 'resolved' AND UPPER(i.entity_type) = 'CUSTOMER'`, [], warnings, 'fo_outages'),
        await safeAll(`SELECT d.external_ref_table AS tbl, d.external_ref_id AS ref_id, d.device_type, s.status, s.last_checked_at
                       FROM noc_devices d LEFT JOIN noc_device_status s ON s.device_id = d.id WHERE d.is_active = 1`, [], warnings, 'noc_devices')
    ];
    const staleMs = c.stale_minutes * 60000;

    const oltInfo = new Map();
    for (const o of olts) {
        const t = o.last_success_at ? Date.parse(o.last_success_at) : NaN;
        const fresh = Number.isFinite(t) && now - t <= staleMs;
        oltInfo.set(o.id, { id: o.id, name: o.name || `OLT ${o.id}`, fresh, failing: !!o.last_error && !fresh });
    }
    const freshCount = [...oltInfo.values()].filter((o) => o.fresh).length;
    const unreachable = [...oltInfo.values()].filter((o) => o.failing).map((o) => o.id);

    const stateByKey = new Map(states.map((s) => [`${s.olt_id}|${s.onu_index}`, s]));
    const onuByCustomer = new Map(), onuBySn = new Map();
    const ponStats = new Map();
    const onuList = [];
    for (const o of onus) {
        const st = stateByKey.get(`${o.olt_id}|${o.onu_index}`) || null;
        const rec = { ...o, state: st, up: isUp(o.status), pon: ponOf(st, o) };
        onuList.push(rec);
        if (o.customer_id) onuByCustomer.set(o.customer_id, rec);
        if (o.sn) onuBySn.set(normSn(o.sn), rec);
        const k = `${o.olt_id}|${rec.pon}`;
        const ps = ponStats.get(k) || { total: 0, down: 0, power: 0, los: 0 };
        ps.total += 1;
        if (!rec.up) { ps.down += 1; const r = st && st.down_reason; if (r === 'power_down') ps.power += 1; else if (r === 'los') ps.los += 1; }
        ponStats.set(k, ps);
    }

    const routeOdp = new Map(routes.map((r) => [r.customer_id, String(r.odp_id)]));
    const odpMembers = new Map(); // odp_id -> [{customerId, onu}]
    for (const cu of custs) {
        const odp = String(cu.odp_id || '').trim() || routeOdp.get(cu.id) || '';
        const onu = onuByCustomer.get(cu.id) || (cu.onu_sn ? onuBySn.get(normSn(cu.onu_sn)) : null) || null;
        cu._odp = odp; cu._onu = onu;
        if (odp && onu) { const a = odpMembers.get(odp) || []; a.push({ customerId: cu.id, onu }); odpMembers.set(odp, a); }
    }
    for (const [cid, odp] of routeOdp) {            // pelanggan yang hanya punya jalur kabel
        if (custs.some((x) => x.id === cid)) continue;
        const onu = onuByCustomer.get(cid); if (!onu) continue;
        const a = odpMembers.get(odp) || []; a.push({ customerId: cid, onu }); odpMembers.set(odp, a);
    }

    const foByCustomer = new Map(fo.map((f) => [Number(f.customer_id), f]));
    const deviceDown = new Map();
    for (const d of devices) {
        const t = d.last_checked_at ? Date.parse(d.last_checked_at) : NaN;
        if (d.status === 'offline' && Number.isFinite(t) && now - t <= staleMs) deviceDown.set(`${d.tbl}|${d.ref_id}`, d);
    }

    return {
        at: now, warnings, oltInfo, freshCount, unreachable, onuByCustomer, onuBySn, ponStats, custById: new Map(custs.map((x) => [x.id, x])),
        odpMembers, odpName: new Map(odps.map((o) => [String(o.id), o.code || o.name || `ODP ${o.id}`])), foByCustomer, deviceDown
    };
}

async function snapshot(now, c) {
    const key = JSON.stringify([c.stale_minutes]);
    if (cache.value && cache.key === key && now - cache.at < c.cache_seconds * 1000) return cache.value;
    const value = await loadSnapshot(now, c);
    cache = { at: now, key, value };
    return value;
}

async function flaps24h(olt_id, onu_index, now) {
    try {
        const r = await db().dbGet(`SELECT COUNT(*) AS n FROM logs_db.olt_onu_events WHERE olt_id = ? AND onu_index = ? AND event_type = 'onu_offline' AND occurred_at >= ?`,
            [olt_id, onu_index, new Date(now - 24 * 3600 * 1000).toISOString()]);
        return r ? Number(r.n) || 0 : 0;
    } catch (_) { return 0; }
}

/* --------------------------------- korelasi --------------------------------- */
const pkgMbps = (text) => { const m = String(text || '').match(/(\d+(?:[.,]\d+)?)\s*mbps/i); return m ? Number(m[1].replace(',', '.')) : null; };

/**
 * @param {object} p  customer {id, onu_sn, odp_id, package_name?}, mikrotik (hasil pppoeStatus), modem (hasil modemData), upstream
 * @returns {{enabled, layers, verdict, topologi, fakta_aman}}  verdict = null bila semua lapis normal.
 */
async function correlate({ customer, mikrotik = null, modem = null, upstream = null, now = deps.now() } = {}) {
    const c = cfg();
    const layers = LAYER_DEFS.map((d) => ({ ...d, state: 'skipped', note: '' }));
    const out = { enabled: !!c.enabled, layers, verdict: null, topologi: null, fakta_aman: {}, warnings: [] };
    const setL = (n, state, note = '') => { layers[n - 1].state = state; layers[n - 1].note = note; };
    if (!c.enabled) { layers.forEach((l) => { l.note = 'NOC AI dimatikan'; }); return out; }

    let snap = null;
    const needSnap = c.layers.branch_router_ap || c.layers.olt_backbone || c.layers.pon_mass || c.layers.odp_cluster || c.layers.individual_onu;
    if (needSnap) { try { snap = await snapshot(now, c.thresholds ? { ...c.thresholds, stale_minutes: c.stale_minutes, cache_seconds: c.cache_seconds } : c); } catch (e) { out.warnings.push(e.message); } }
    if (snap) out.warnings.push(...snap.warnings);

    const stop = (layer, v) => {
        out.verdict = { layer, mass: layer <= 5, ticket_hint: 'none', rekomendasi: '', bukti: {}, ...v };
        for (let i = layer; i < layers.length; i += 1) if (layers[i].state === 'skipped' && !layers[i].note) layers[i].note = 'tidak dievaluasi (sudah ada vonis)';
        return out;
    };
    const off = (n, key) => { if (!c.layers[key]) { setL(n, 'skipped', 'dimatikan di pengaturan'); return true; } return false; };
    const T = c.thresholds;

    // identitas jaringan pelanggan (dipakai lapis 2-6)
    let onu = null, oltName = '', pon = '', odpId = '', odpLabel = '';
    if (snap && customer) {
        const rec = snap.custById.get(customer.id);
        onu = snap.onuByCustomer.get(customer.id) || (customer.onu_sn ? snap.onuBySn.get(normSn(customer.onu_sn)) : null) || (rec && rec._onu) || null;
        odpId = String(customer.odp_id || '').trim() || (rec && rec._odp) || '';
        if (onu) { const oi = snap.oltInfo.get(onu.olt_id); oltName = oi ? oi.name : `OLT ${onu.olt_id}`; pon = onu.pon; }
        if (odpId) odpLabel = snap.odpName.get(odpId) || '';
    }
    out.topologi = { olt: oltName || null, pon: pon || null, odp: odpLabel || null, onu_index: onu ? onu.onu_index : null, onu_tertaut: !!onu,
        rx_dbm: onu ? (num(onu.rx_power) ?? null) : null, rx_sebelum_putus_dbm: onu && onu.state ? num(onu.state.rx_before_disconnect) : null,
        jarak_m: onu ? (num(onu.distance_m) ?? null) : null, putus_24j: null, tetangga_online: null, tetangga_total: null };
    if (onu && snap) {
        out.topologi.putus_24j = await flaps24h(onu.olt_id, onu.onu_index, now);
        const nb = (odpId ? (snap.odpMembers.get(odpId) || []) : []).filter((m) => m.customerId !== customer.id);
        if (nb.length) { out.topologi.tetangga_total = nb.length; out.topologi.tetangga_online = nb.filter((m) => m.onu.up).length; }
    }

    // ---- Lapis 1
    if (!off(1, 'metro')) {
        const up = upstream || (deps.upstream ? await deps.upstream(customer).catch(() => null) : null);
        if (up && up.aktif && up.jenis === 'down') { setL(1, 'detected', 'Metro dan jalur cadangan down'); return stop(1, { code: 'METRO_DOWN', scope: 'metro', ringkasan: 'Gangguan dari pusat: jaringan utama dan jalur cadangan sedang bermasalah sehingga internet belum dapat digunakan. Tim sedang menangani.', rekomendasi: 'Dilarang menyuruh cabut-colok/restart modem; tahan tiket individu.' }); }
        if (up && up.aktif && up.jenis === 'intermittent') { setL(1, 'detected', 'Metro utama baru saja putus-nyambung (intermittent)'); return stop(1, { code: 'METRO_INTERMITTENT', scope: 'metro', ringkasan: 'Gangguan putus-nyambung (intermittent) dari jalur utama pusat yang sempat beralih ke jalur cadangan dan saat ini sedang dalam proses stabilisasi oleh tim.', rekomendasi: 'Dilarang menyuruh cabut-colok/restart modem; tahan tiket individu.' }); }
        if (up && up.aktif) { setL(1, 'detected', 'Metro utama bermasalah, memakai backup'); return stop(1, { code: 'METRO_BACKUP_MODE', scope: 'metro', ringkasan: 'Gangguan dari pusat pada jaringan utama; layanan dialihkan ke jalur cadangan (backup) sehingga kecepatan dapat melambat atau terasa kurang stabil.', rekomendasi: 'Dilarang menyuruh cabut-colok/restart modem; tahan tiket individu.' }); }
        setL(1, 'ok');
    }

    // ---- Lapis 2
    const queryBackbone = async (params) => {
        if (deps.backbone) return deps.backbone(params);
        if (deps.db) return null; // mode unit-test database memori terisolasi
        try { return await require('./backboneTopologyService').findDeviceVerdictForNocAi(params); } catch (_) { return null; }
    };

    if (!off(2, 'branch_router_ap')) {
        const rid = customer && customer.router_id;
        const bbRouter = rid ? await queryBackbone({ routerId: rid }) : null;
        if (bbRouter) {
            out.topologi.sumber_putus_hulu = bbRouter.root_cause_node_name || null;
            out.topologi.jalur_backbone = (bbRouter.upstream_chain || []).join(' -> ') || null;
            setL(2, 'detected', bbRouter.is_cascade ? `router cabang terdampak putus estafet di hulu (${bbRouter.root_cause_node_name})` : 'router cabang offline (ping timeout)');
            return stop(2, { code: 'BRANCH_ROUTER_DOWN', scope: 'cabang', ringkasan: 'Gangguan pada router cabang / jalur penghubung utama di area Anda; beberapa pelanggan di area yang sama ikut terdampak. Tim sedang menangani.', rekomendasi: 'Tahan tiket individu; daftarkan pengawas pemulihan.' });
        }
        const d = snap && rid ? snap.deviceDown.get(`routers|${rid}`) : null;
        if (d) { setL(2, 'detected', 'router cabang offline'); return stop(2, { code: 'BRANCH_ROUTER_DOWN', scope: 'cabang', ringkasan: 'Gangguan pada router cabang di area Anda; beberapa pelanggan di area yang sama ikut terdampak. Tim sedang menangani.', rekomendasi: 'Tahan tiket individu; daftarkan pengawas pemulihan.' }); }
        setL(2, rid ? 'ok' : 'unknown', rid ? '' : 'router pelanggan tidak tercatat; Radio AP belum dapat dipetakan');
    }

    // ---- Lapis 3
    if (!off(3, 'olt_backbone')) {
        const bbOlt = onu ? await queryBackbone({ oltId: onu.olt_id }) : null;
        if (bbOlt) {
            out.topologi.sumber_putus_hulu = bbOlt.root_cause_node_name || null;
            out.topologi.jalur_backbone = (bbOlt.upstream_chain || []).join(' -> ') || null;
            if (bbOlt.is_cascade) {
                setL(3, 'detected', `OLT pelanggan terdampak estafet dari titik putus hulu (${bbOlt.root_cause_node_name})`);
                return stop(3, {
                    code: 'BACKBONE_CASCADE_OUTAGE',
                    scope: 'olt',
                    ringkasan: 'Indikasi gangguan pada jalur utama (backbone) yang menyuplai beberapa perangkat area secara berantai. Tim teknis sedang menangani di titik sumber jalur.',
                    rekomendasi: 'Tahan tiket individu; daftarkan pengawas pemulihan.',
                    bukti: { terdampak_estafet: true }
                });
            }
            const isFoCut = bbOlt.code === 'BACKBONE_FO_CUT' || bbOlt.code === 'STANDALONE_NODE_FO_CUT';
            setL(3, 'detected', isFoCut ? 'OLT ping timeout (POP ber-UPS -> indikasi kuat FO backbone putus)' : 'OLT ping timeout (indikasi jalur backbone putus atau listrik POP padam)');
            return stop(3, {
                code: isFoCut ? 'BACKBONE_FO_CUT_OUTAGE' : 'SINGLE_OLT_OUTAGE',
                scope: 'olt',
                ringkasan: isFoCut
                    ? 'Indikasi gangguan jalur kabel utama (backbone) menuju perangkat area Anda. Tim teknis sedang menangani.'
                    : 'Indikasi gangguan koneksi jalur utama atau suplai daya perangkat pusat yang melayani area Anda. Tim sedang menangani.',
                rekomendasi: 'Tahan tiket individu; daftarkan pengawas pemulihan.'
            });
        }
        if (!snap || !snap.oltInfo.size) setL(3, 'unknown', 'data OLT tidak tersedia');
        else if (snap.freshCount === 0) setL(3, 'unknown', 'polling OLT basi di semua OLT: monitoring tidak tersedia, bukan vonis gangguan');
        else {
            const down = snap.unreachable;
            if (down.length >= 2) { setL(3, 'detected', `${down.length} OLT tidak terbaca bersamaan`); out.fakta_aman.olt_tidak_terbaca = down.length; return stop(3, { code: 'MULTI_OLT_BACKBONE_OUTAGE', scope: 'olt', ringkasan: 'Indikasi gangguan jalur utama (backbone) yang memengaruhi beberapa area sekaligus. Tim sedang menangani.', rekomendasi: 'Tahan tiket individu; daftarkan pengawas pemulihan.', bukti: { olt_tidak_terbaca: down.length } }); }
            if (onu && down.includes(onu.olt_id)) { setL(3, 'detected', 'OLT pelanggan tidak terbaca'); return stop(3, { code: 'SINGLE_OLT_OUTAGE', scope: 'olt', ringkasan: 'Indikasi gangguan pada perangkat pusat yang melayani area Anda. Tim sedang menangani.', rekomendasi: 'Tahan tiket individu; daftarkan pengawas pemulihan.' }); }
            setL(3, onu ? 'ok' : 'unknown', onu ? '' : 'ONU pelanggan belum tertaut ke OLT');
        }
    }

    // ---- Lapis 4
    const onuDown = !!(onu && !onu.up);
    const ps = onu && snap ? snap.ponStats.get(`${onu.olt_id}|${pon}`) : null;
    if (!off(4, 'pon_mass')) {
        if (!onu) setL(4, 'unknown', 'ONU pelanggan belum tertaut');
        else if (snap.oltInfo.get(onu.olt_id) && !snap.oltInfo.get(onu.olt_id).fresh) setL(4, 'unknown', 'polling OLT basi');
        else if (onuDown && ps && ps.down >= T.pon_min_onus && (ps.down / ps.total) * 100 >= T.pon_min_pct) {
            const power = ps.power / ps.down > 0.5;
            setL(4, 'detected', power ? 'mayoritas ONU PON mati listrik' : 'mayoritas ONU PON offline bukan karena listrik');
            return stop(4, power
                ? { code: 'PON_AREA_POWER_OUTAGE', scope: 'pon', ringkasan: 'Indikasi pemadaman listrik di area Anda: banyak perangkat di jalur yang sama mati bersamaan karena kehilangan daya.', rekomendasi: 'Pelanggan cukup menunggu listrik normal; tidak ada tiket individu.', bukti: { onu_offline: ps.down, onu_total: ps.total, mati_listrik: ps.power } }
                : { code: 'PON_MASS_FIBER_DISRUPTION', scope: 'pon', ringkasan: 'Indikasi gangguan jalur jaringan fiber di area Anda: banyak pelanggan di jalur yang sama kehilangan sinyal optik. Tim sedang menangani.', rekomendasi: 'Tahan tiket individu; daftarkan pengawas pemulihan.', bukti: { onu_offline: ps.down, onu_total: ps.total } });
        } else setL(4, 'ok');
    }

    // ---- Lapis 5
    if (!off(5, 'odp_cluster')) {
        const fo = snap && customer ? snap.foByCustomer.get(Number(customer.id)) : null;
        if (fo) { setL(5, 'detected', 'outage FNMS aktif mencakup pelanggan'); return stop(5, { code: 'CONFIRMED_FNMS_OUTAGE', scope: 'odp', ringkasan: 'Gangguan jaringan di area Anda sudah tercatat oleh tim jaringan dan sedang ditangani.', rekomendasi: 'Tahan tiket individu; daftarkan pengawas pemulihan.', bukti: { outage_id: fo.outage_id } }); }
        const members = snap && odpId ? (snap.odpMembers.get(odpId) || []) : [];
        if (!onu || !odpId) setL(5, 'unknown', !onu ? 'ONU pelanggan belum tertaut' : 'ODP pelanggan tidak tercatat');
        else if (members.length >= 2) {
            const off_ = members.filter((m) => !m.onu.up).length;
            const ponHealthy = !(ps && ps.down >= T.pon_min_onus && (ps.down / ps.total) * 100 >= T.pon_min_pct);
            if (onuDown && ponHealthy && off_ >= T.odp_min_customers && (off_ / members.length) * 100 >= T.odp_min_pct) {
                setL(5, 'detected', 'banyak pelanggan 1 ODP offline');
                return stop(5, { code: 'ODP_CLUSTER_DISRUPTION', scope: 'odp', ringkasan: 'Indikasi gangguan pada titik distribusi di sekitar Anda; beberapa pelanggan terdekat ikut terdampak. Tim sedang menangani.', rekomendasi: 'Tahan tiket individu; daftarkan pengawas pemulihan.', bukti: { pelanggan_offline: off_, pelanggan_terpantau: members.length } });
            }
            setL(5, 'ok');
        } else setL(5, 'ok', 'ODP hanya punya 1 pelanggan terpantau');
    }

    // ---- Lapis 6
    let individualOk = false;
    if (!off(6, 'individual_onu')) {
        if (!onu) setL(6, 'unknown', 'ONU pelanggan belum tertaut ke OLT, tidak bisa diperiksa dari sisi OLT');
        else if (snap.oltInfo.get(onu.olt_id) && !snap.oltInfo.get(onu.olt_id).fresh) setL(6, 'unknown', 'polling OLT basi');
        else {
            const st = onu.state || {};
            const members = odpId ? (snap.odpMembers.get(odpId) || []) : [];
            const neighbors = members.filter((m) => m.customerId !== customer.id);
            const neighborsUp = neighbors.length > 0 && neighbors.every((m) => m.onu.up);
            const rx = num(onu.rx_power) ?? num(modem && modem.redaman_dbm);
            if (onuDown) {
                const reason = st.down_reason;
                const rxBefore = num(st.rx_before_disconnect);
                const bukti = { rx_sebelum_putus_dbm: rxBefore, tetangga_online: neighbors.filter((m) => m.onu.up).length, tetangga_total: neighbors.length };
                if (reason === 'power_down') { setL(6, 'detected', 'ONU mati daya (Dying Gasp)'); return stop(6, { code: 'INDIVIDUAL_POWER_DOWN', scope: 'individual', ringkasan: 'Modem Anda terdeteksi mati daya: periksa adaptor dan kabel listrik modem.', rekomendasi: 'Pandu cek adaptor/stopkontak; tiket hanya bila modem tetap mati.', ticket_hint: 'none', bukti }); }
                if (reason === 'los' || (reason !== 'power_down' && neighborsUp)) {
                    setL(6, 'detected', reason === 'los' ? 'ONU kehilangan sinyal optik (LOS)' : 'ONU offline, tetangga satu ODP online');
                    return stop(6, { code: 'INDIVIDUAL_DROPCORE_LOS', scope: 'individual', ringkasan: 'Indikasi kehilangan sinyal optik pada sambungan ke rumah Anda (jalur di sekitar tetap normal).', rekomendasi: 'Perlu pengecekan teknisi pada kabel ke rumah.', ticket_hint: (reason === 'los' && neighborsUp) ? 'instant' : 'individual', bukti });
                }
                setL(6, 'detected', 'ONU offline, penyebab belum pasti');
                return stop(6, { code: 'ONU_OFFLINE_UNKNOWN_CAUSE', scope: 'individual', ringkasan: 'Modem Anda terpantau offline di sisi pusat, penyebabnya belum dapat dipastikan.', rekomendasi: 'Pandu langkah dasar; buat tiket bila belum pulih.', ticket_hint: 'individual', bukti });
            }
            // ONU online
            const flaps = out.topologi.putus_24j || 0;
            const bukti = { rx_dbm: rx, putus_24j: flaps };
            if ((rx !== null && rx <= T.rx_critical) || flaps >= T.flap_24h) {
                setL(6, 'detected', 'sinyal optik buruk / sering putus-nyambung');
                return stop(6, { code: 'OPTICAL_SIGNAL_DEGRADED', scope: 'individual', ringkasan: 'Sinyal optik ke rumah Anda kurang baik atau sering terputus sesaat.', rekomendasi: 'Perlu pengecekan teknisi pada konektor dan kabel.', ticket_hint: 'individual', bukti });
            }
            const pppoeDown = mikrotik && mikrotik.tersedia && !mikrotik.online && !mikrotik.nonaktif;
            if (pppoeDown) {
                setL(6, 'detected', 'ONU online tetapi PPPoE offline');
                return stop(6, { code: 'ONU_UP_PPPOE_DOWN', scope: 'individual', ringkasan: 'Jalur fiber ke rumah Anda dalam kondisi baik, tetapi sesi internet pada modem belum tersambung.', rekomendasi: 'Fokus ke modem/WAN/router tambahan; bukan masalah kabel fiber.', ticket_hint: 'none', bukti });
            }
            if (rx !== null && rx <= T.rx_warn) out.fakta_aman.rx_waspada_dbm = rx;
            individualOk = true;
            setL(6, 'ok', rx !== null && rx <= T.rx_warn ? 'redaman waspada' : '');
        }
    }

    // ---- Lapis 7 (hanya bila 1-6 tidak menemukan apa pun dan PPPoE online)
    if (!off(7, 'home_wifi')) {
        if (!(mikrotik && mikrotik.tersedia && mikrotik.online)) setL(7, 'skipped', 'dievaluasi hanya saat PPPoE online');
        else {
            const mbps = pkgMbps(customer && (customer.package_name || customer.package)) || pkgMbps(mikrotik.profil);
            const dl = mikrotik.traffic && Number(mikrotik.traffic.download_mbps);
            if (mbps && Number.isFinite(dl) && dl >= mbps * T.bandwidth_pct / 100) { setL(7, 'detected', 'bandwidth paket terpakai penuh'); return stop(7, { code: 'BANDWIDTH_SATURATED', scope: 'home', ringkasan: 'Bandwidth paket sedang terpakai hampir penuh, wajar bila terasa lambat.', rekomendasi: 'Sarankan cek perangkat yang sedang download/streaming.', bukti: { pakai_mbps: dl, paket_mbps: mbps } }); }
            const clients = modem && Number(modem.perangkat_terhubung);
            if (Number.isFinite(clients) && clients >= T.wifi_clients) { setL(7, 'detected', 'banyak perangkat terhubung ke WiFi'); return stop(7, { code: 'WIFI_CROWDED', scope: 'home', ringkasan: 'Cukup banyak perangkat sedang terhubung ke WiFi sehingga bisa terasa melambat.', rekomendasi: 'Sarankan putuskan perangkat yang tidak dipakai; dekatkan ke modem.', bukti: { perangkat: clients } }); }
            const temp = modem && Number(modem.suhu_c);
            if (Number.isFinite(temp) && temp >= T.modem_temp) { setL(7, 'detected', 'suhu modem tinggi'); return stop(7, { code: 'MODEM_OVERHEAT', scope: 'home', ringkasan: 'Modem terpantau cukup panas; pastikan ventilasinya baik.', rekomendasi: 'Sarankan modem dipindah ke tempat berventilasi dan direstart.', bukti: { suhu_c: temp } }); }
            setL(7, 'ok');
        }
    }
    if (individualOk) out.fakta_aman.onu_sehat = true;
    return out;
}

/** Fakta untuk LLM: hanya kode, jumlah, dan teks yang sudah di-scrub. Tanpa topologi internal. */
function forAi(result) {
    if (!result || !result.verdict) return { noc: null };
    const v = result.verdict;
    return { noc: { kode: v.code, cakupan: v.scope, gangguan_massal: !!v.mass, ringkasan: scrub(v.ringkasan), rekomendasi: scrub(v.rekomendasi), bukti: v.bukti || {} } };
}

module.exports = { deps, LAYER_DEFS, correlate, forAi, scrub, reset, snapshot };
