'use strict';
/**
 * Pencocokan ONU ZTE ↔ pelanggan billing (murni, tanpa I/O — mudah diuji).
 *
 * Sumber kunci:
 *  - MAC per ONU dari tabel MAC OLT (`show mac gpon olt gpon-olt_x`): modem yang dial PPPoE
 *    dari web UI-nya sendiri tetap terlihat MAC WAN-nya di VLAN layanan.
 *  - Kandidat MAC pelanggan: caller-id sesi PPPoE MikroTik/RADIUS (paling kuat), MAC di billing,
 *    MAC WAN dari ACS Lite.
 *  - Cadangan: kemiripan nama ONU dengan nama / username PPPoE pelanggan (nama hasil migrasi acak).
 */

/** Normalisasi MAC apa pun (aa:bb.., aabb.ccdd.eeff, AABBCC...) → 12 hex huruf kecil, atau null. */
function mac12(value) {
    const hex = String(value || '').toLowerCase().replace(/[^0-9a-f]/g, '');
    if (hex.length !== 12 || /^0+$/.test(hex) || /^f+$/.test(hex)) return null;
    return hex;
}

function prettyMac(m) {
    const h = mac12(m);
    return h ? h.match(/.{2}/g).join(':').toUpperCase() : null;
}

/** Huruf & angka saja, huruf kecil — untuk perbandingan nama. Awalan nomor area ("8-") dibuang. */
function normName(v) {
    return String(v || '').toLowerCase().replace(/^\s*\d+\s*-\s*/, '').replace(/[^a-z0-9]/g, '');
}

const SOURCE_LABEL = {
    pppoe: 'caller-id PPPoE',
    customer_mac: 'MAC di data pelanggan',
    acs: 'MAC WAN ACS Lite'
};
const SOURCE_RANK = { pppoe: 3, acs: 2, customer_mac: 1 };

/**
 * @param {object} p
 * @param {Array<{onu,name,sn,status,customerId}>} p.onus   ONU di OLT (customerId = tautan yang sudah ada)
 * @param {Object<string,string[]>} p.macsByOnu              onu → daftar MAC (format bebas)
 * @param {Array<{mac,customerId,source}>} p.candidates      kandidat MAC pelanggan
 * @param {Array<{id,name,pppoe}>} p.customers               semua pelanggan
 * @param {number} [p.nearDelta=4]                           selisih MAC (OUI sama) untuk usulan "mungkin"
 * @returns {Array} per ONU: { onu, macs, linked, suggestion:{customerId, confidence, source, detail}|null, conflict }
 */
function matchMappings({ onus, macsByOnu = {}, candidates = [], customers = [], nearDelta = 4 }) {
    const custById = new Map(customers.map((c) => [Number(c.id), c]));
    const exact = new Map();
    const byOui = new Map();
    for (const c of candidates) {
        const h = mac12(c.mac);
        const id = Number(c.customerId);
        if (!h || !custById.has(id)) continue;
        const prev = exact.get(h);
        if (!prev || (SOURCE_RANK[c.source] || 0) > (SOURCE_RANK[prev.source] || 0)) exact.set(h, { customerId: id, source: c.source, mac: h });
        const oui = h.slice(0, 6);
        if (!byOui.has(oui)) byOui.set(oui, []);
        byOui.get(oui).push({ customerId: id, source: c.source, mac: h, val: BigInt(`0x${h}`) });
    }

    // Indeks nama pelanggan (nama & username PPPoE, minimal 5 karakter agar tidak salah cocok)
    const nameKeys = [];
    for (const c of customers) {
        for (const k of [normName(c.name), normName(c.pppoe)]) if (k.length >= 5) nameKeys.push({ key: k, customerId: Number(c.id) });
    }

    const linkedCustomers = new Set(onus.filter((o) => o.customerId).map((o) => Number(o.customerId)));
    const rows = onus.map((o) => {
        const macs = [...new Set((macsByOnu[o.onu] || []).map(mac12).filter(Boolean))];
        const row = { onu: o.onu, name: o.name, sn: o.sn, status: o.status, macs: macs.map(prettyMac), linked: o.customerId ? Number(o.customerId) : null, suggestion: null, conflict: null };
        if (row.linked) return row;

        // 1) MAC persis
        for (const h of macs) {
            const hit = exact.get(h);
            if (hit) {
                row.suggestion = { customerId: hit.customerId, confidence: 'pasti', source: hit.source, detail: `${SOURCE_LABEL[hit.source] || hit.source} ${prettyMac(h)}` };
                break;
            }
        }
        // 2) MAC berdekatan (OUI sama, selisih kecil — WAN/LAN modem yang sama)
        if (!row.suggestion) {
            let best = null;
            for (const h of macs) {
                const v = BigInt(`0x${h}`);
                for (const c of byOui.get(h.slice(0, 6)) || []) {
                    const d = v > c.val ? v - c.val : c.val - v;
                    if (d > 0n && d <= BigInt(nearDelta) && (!best || d < best.d)) best = { ...c, d, onuMac: h };
                }
            }
            if (best) row.suggestion = { customerId: best.customerId, confidence: 'mungkin', source: best.source, detail: `${SOURCE_LABEL[best.source] || best.source} ${prettyMac(best.mac)} (selisih ${best.d} dari ${prettyMac(best.onuMac)})` };
        }
        // 3) Nama ONU mengandung nama / PPPoE pelanggan — hanya bila tepat satu pelanggan cocok
        if (!row.suggestion) {
            const on = normName(o.name);
            if (on.length >= 5) {
                const hits = [...new Set(nameKeys.filter((k) => on.includes(k.key) || (on.length >= 8 && k.key.includes(on))).map((k) => k.customerId))];
                if (hits.length === 1) row.suggestion = { customerId: hits[0], confidence: 'nama', source: 'name', detail: `nama ONU "${o.name}"` };
            }
        }
        return row;
    });

    // Konflik: satu pelanggan diusulkan ke beberapa ONU, atau sudah tertaut ke ONU lain
    const count = new Map();
    rows.forEach((r) => { if (r.suggestion) count.set(r.suggestion.customerId, (count.get(r.suggestion.customerId) || 0) + 1); });
    rows.forEach((r) => {
        if (!r.suggestion) return;
        const id = r.suggestion.customerId;
        if (linkedCustomers.has(id)) r.conflict = 'Pelanggan ini sudah tertaut ke ONU lain di OLT ini';
        else if (count.get(id) > 1) r.conflict = `Pelanggan yang sama diusulkan untuk ${count.get(id)} ONU`;
    });
    rows.forEach((r) => {
        const c = r.suggestion && custById.get(r.suggestion.customerId);
        if (c) r.suggestion.customer = { id: Number(c.id), name: c.name, pppoe: c.pppoe || null };
        const l = r.linked && custById.get(r.linked);
        if (l) r.linkedCustomer = { id: Number(l.id), name: l.name, pppoe: l.pppoe || null };
    });
    return rows;
}

module.exports = { mac12, prettyMac, normName, matchMappings, SOURCE_LABEL };
