/**
 * ZteC300Adapter — Adapter khusus OLT ZTE C300
 *
 * Hasil Audit Lingkungan Project:
 *  - Integrasi existing (`services/zteService.js`) mengakses ZTE C300 melalui Telnet CLI
 *    (`executeTelnet`, `fetchAllOnus`, `fetchOnuDetails`, `rebootOnu`) serta tabel `olts` & `olt_onus`.
 *  - Tidak pernah mengarang nilai optical power atau status online jika OLT tidak dapat dihubungi.
 */
const zteService = require('../../zteService');
const oltService = require('../../oltService');
const billingManager = require('../../../config/billing');
const net = require('net');

// Telnet CLI di adapter ini khusus ZTE. Brand lain (Hioso, HSGQ, dst.) tidak boleh di-login atau diberi perintah ZTE.
function isZteOlt(oltRecord) {
    const brand = String((oltRecord && oltRecord.brand) || '').trim();
    return !brand || /zte/i.test(brand);
}

// Data ONU brand non-ZTE diisi oleh sync OLT (tiap 10 menit); lebih tua dari ini dianggap basi
const CACHE_FRESH_MS = 30 * 60 * 1000;

// Buka lalu tutup port web tanpa mengirim request/login (ping tidak dipakai: bisa dijawab perangkat perantara)
function probeTcp(host, port, ms = 4000) {
    return new Promise((resolve) => {
        const started = Date.now();
        const socket = new net.Socket();
        const done = (alive) => { socket.destroy(); resolve({ alive, latency_ms: alive ? Date.now() - started : null }); };
        socket.setTimeout(ms, () => done(false));
        socket.once('error', () => done(false));
        socket.connect(port, host, () => done(true));
    });
}

/** OLT non-ZTE: cukup cek keterjangkauan; jumlah ONU diambil dari hasil sync terakhir. */
async function pollNonZteOlt(oltRecord) {
    const probe = await probeTcp(oltRecord.ip_address, Number(oltRecord.web_port) || 80);
    let cached = [];
    try {
        cached = await oltService.getOnuCache(oltRecord.id) || [];
    } catch (_) {}

    // last_updated dari SQLite CURRENT_TIMESTAMP (UTC)
    const newest = cached.reduce((max, o) => Math.max(max, Date.parse(`${String(o.last_updated || '').replace(' ', 'T')}Z`) || 0), 0);
    const fresh = probe.alive && Date.now() - newest <= CACHE_FRESH_MS;
    const online = cached.filter((o) => ['up', 'online'].includes(String(o.status || '').toLowerCase())).length;

    return {
        status: probe.alive ? 'online' : 'offline',
        identity: oltRecord.name || oltRecord.ip_address,
        version: oltRecord.brand,
        uptime: null,
        latency_ms: probe.latency_ms,
        onu_total: cached.length || null,
        onu_online: fresh ? online : null, // Data basi tidak diklaim sebagai kondisi sekarang
        onu_offline: fresh ? cached.length - online : null,
        details: {
            access_method: 'tcp_web_port_and_olt_sync_cache',
            onu_data_updated_at: newest ? new Date(newest).toISOString() : null,
            note: fresh ? null : 'Data ONU dari sync OLT belum terbarui.'
        },
        error: probe.alive ? null : 'Port web OLT tidak merespons.'
    };
}

const ALLOWLIST_OLT_COMMANDS = {
    refresh_onus: { permission: 'noc.olt.onu.view', risk: 'low', requiresApproval: false },
    reboot_onu: { permission: 'noc.olt.command.execute', risk: 'high', requiresApproval: true }
};

function withTimeout(promise, ms = 8000, label = 'ZTE C300 timeout') {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(label)), ms))
    ]);
}

function parsePonHierarchy(onus = []) {
    const boardsMap = new Map();
    const ponMap = new Map();

    for (const onu of onus) {
        const idx = String(onu.onu_index || onu.interface || '');
        // Format ZTE C300: gpon-onu_1/2/3:4 -> rack=1, slot=2, pon=3, onuId=4
        const m = idx.match(/(\d+)\/(\d+)\/(\d+):(\d+)/);
        const rack = m ? m[1] : '1';
        const slot = m ? m[2] : '0';
        const pon = m ? m[3] : '0';
        const onuId = m ? Number(m[4]) : null;
        const boardKey = `${rack}/${slot}`;
        const ponKey = `${rack}/${slot}/${pon}`;

        const st = String(onu.status || '').toLowerCase();
        const isOnline = st === 'working' || st === 'online' || st === 'up';

        if (!boardsMap.has(boardKey)) {
            boardsMap.set(boardKey, { board: boardKey, rack, slot, pon_count: 0, onu_total: 0, onu_online: 0, onu_offline: 0 });
        }
        const b = boardsMap.get(boardKey);
        b.onu_total += 1;
        if (isOnline) b.onu_online += 1;
        else b.onu_offline += 1;

        if (!ponMap.has(ponKey)) {
            ponMap.set(ponKey, {
                pon_port: ponKey,
                board: boardKey,
                status: 'unknown',
                onu_total: 0,
                onu_online: 0,
                onu_offline: 0,
                avg_rx_power: null,
                _rxValues: []
            });
            b.pon_count += 1;
        }
        const p = ponMap.get(ponKey);
        p.onu_total += 1;
        if (isOnline) p.onu_online += 1;
        else p.onu_offline += 1;
        const rx = Number(onu.rx_power);
        if (Number.isFinite(rx) && rx !== 0) {
            p._rxValues.push(rx);
        }
        onu._parsed = { board: boardKey, pon_port: ponKey, onu_id: onuId, online: isOnline };
    }

    const pons = Array.from(ponMap.values()).map((p) => {
        const avgRx = p._rxValues.length > 0
            ? Math.round((p._rxValues.reduce((a, b) => a + b, 0) / p._rxValues.length) * 100) / 100
            : null;
        return {
            pon_port: p.pon_port,
            board: p.board,
            status: p.onu_online > 0 ? 'up' : (p.onu_total > 0 ? 'down' : 'unknown'),
            onu_total: p.onu_total,
            onu_online: p.onu_online,
            onu_offline: p.onu_offline,
            avg_rx_power: avgRx
        };
    });

    return {
        boards: Array.from(boardsMap.values()),
        pons
    };
}

async function pollOlt(oltRecord) {
    if (!oltRecord || !oltRecord.ip_address) {
        return {
            status: 'not_configured',
            error: 'IP OLT ZTE C300 belum dikonfigurasi.'
        };
    }

    if (!isZteOlt(oltRecord)) {
        return pollNonZteOlt(oltRecord);
    }

    const started = Date.now();
    try {
        // Ambil data ONU aktual melalui adapter Telnet ZTE C300 existing
        const liveOnus = await withTimeout(
            zteService.fetchAllOnus(oltRecord),
            9000,
            `Koneksi Telnet ZTE C300 (${oltRecord.ip_address}) timeout`
        );

        const latencyMs = Date.now() - started;
        const onus = Array.isArray(liveOnus) ? liveOnus : [];
        if (onus.length > 0) {
            try { await oltService.saveOnuCache(oltRecord.id, onus); } catch (_) { /* non-fatal */ }
        }

        const hierarchy = parsePonHierarchy(onus);
        const onuTotal = onus.length;
        const onuOnline = onus.filter((o) => o._parsed && o._parsed.online).length;
        const onuOffline = onuTotal - onuOnline;

        return {
            status: onuTotal > 0 && onuOnline === 0 ? 'degraded' : 'online',
            identity: oltRecord.name || oltRecord.ip_address,
            version: oltRecord.brand || 'ZTE C300',
            uptime: null, // Diisi jika CLI show system-group tersedia
            latency_ms: latencyMs,
            onu_total: onuTotal,
            onu_online: onuOnline,
            onu_offline: onuOffline,
            details: {
                access_method: 'telnet_cli',
                boards: hierarchy.boards,
                pons: hierarchy.pons,
                snmp_configured: Boolean(oltRecord.snmp_community)
            },
            error: null
        };
    } catch (err) {
        // OLT tidak dapat dihubungi — tetap laporkan status offline secara jujur, tidak mengarang online!
        let cachedOnus = [];
        try {
            cachedOnus = await oltService.getOnuCache(oltRecord.id) || [];
        } catch (_) {}
        const hierarchy = parsePonHierarchy(cachedOnus);
        return {
            status: 'offline',
            identity: oltRecord.name || oltRecord.ip_address,
            version: oltRecord.brand || 'ZTE C300',
            latency_ms: null,
            onu_total: cachedOnus.length || null,
            onu_online: null, // Tidak mengklaim ONU online saat OLT offline
            onu_offline: null,
            details: {
                access_method: 'telnet_cli',
                cached_boards: hierarchy.boards,
                cached_pons: hierarchy.pons,
                snmp_configured: Boolean(oltRecord.snmp_community),
                note: 'OLT tidak dapat diakses saat polling terakhir; data optical/online tidak disimulasikan.'
            },
            error: err.message || 'Gagal terhubung ke OLT ZTE C300.'
        };
    }
}

async function getOltHierarchyWithCustomers(oltId) {
    const olt = await oltService.getOltById(oltId);
    if (!olt) return null;

    const cachedOnus = (await oltService.getOnuCache(oltId)) || [];
    const customers = await new Promise((resolve) =>
        billingManager.db.all(
            'SELECT id, name, username, phone, status, onu_sn, onu_index, pppoe_username, olt_id FROM customers WHERE olt_id = ? OR (onu_sn IS NOT NULL AND onu_sn != "")',
            [oltId],
            (err, rows) => resolve(rows || [])
        )
    );

    const custBySn = new Map();
    const custByIndex = new Map();
    for (const c of customers) {
        if (c.onu_sn) custBySn.set(String(c.onu_sn).trim().toUpperCase(), c);
        if (c.onu_index) custByIndex.set(String(c.onu_index).trim(), c);
    }

    const enrichedOnus = cachedOnus.map((o) => {
        const sn = String(o.sn || o.serial_number || '').trim().toUpperCase();
        const idx = String(o.onu_index || '').trim();
        const matchedCust = (sn && custBySn.get(sn)) || (idx && custByIndex.get(idx)) || null;
        const m = idx.match(/(\d+)\/(\d+)\/(\d+):(\d+)/);
        return {
            onu_index: idx,
            board: m ? `${m[1]}/${m[2]}` : '-',
            pon_port: m ? `${m[1]}/${m[2]}/${m[3]}` : '-',
            onu_id: m ? Number(m[4]) : null,
            serial_number: sn || '-',
            status: o.status || 'unknown',
            rx_power: o.rx_power !== undefined && o.rx_power !== null ? o.rx_power : null,
            tx_power: o.tx_power !== undefined && o.tx_power !== null ? o.tx_power : null,
            last_seen: o.updated_at || null,
            customer: matchedCust ? {
                id: matchedCust.id,
                name: matchedCust.name,
                username: matchedCust.username,
                pppoe_username: matchedCust.pppoe_username,
                status: matchedCust.status
            } : null
        };
    });

    const hierarchy = parsePonHierarchy(cachedOnus);
    return {
        olt: {
            id: olt.id,
            name: olt.name,
            ip_address: olt.ip_address,
            brand: olt.brand || 'ZTE C300',
            description: olt.description || '',
            snmp_port: olt.snmp_port || 161,
            snmp_configured: Boolean(olt.snmp_community)
        },
        boards: hierarchy.boards,
        pons: hierarchy.pons,
        onus: enrichedOnus
    };
}

async function executeAllowlistedOltCommand(oltRecord, commandKey, params = {}) {
    if (!ALLOWLIST_OLT_COMMANDS[commandKey]) {
        throw new Error(`Perintah OLT "${commandKey}" tidak ada dalam allowlist.`);
    }
    if (commandKey === 'refresh_onus') {
        const res = await pollOlt(oltRecord);
        return { summary: `Refresh OLT ${oltRecord.name}: status ${res.status}`, data: res };
    }
    if (commandKey === 'reboot_onu') {
        const onuIndex = String(params.onu_index || '').trim();
        if (!/^[a-zA-Z0-9_\-\/:.]{3,64}$/.test(onuIndex)) {
            throw new Error('Format onu_index tidak valid.');
        }
        if (!isZteOlt(oltRecord)) {
            throw new Error(`Reboot lewat NOC hanya didukung untuk OLT ZTE, bukan ${oltRecord.brand}.`);
        }
        const out = await withTimeout(zteService.rebootOnu(oltRecord, onuIndex), 10000, 'Timeout reboot ONU di OLT');
        return { summary: `Perintah reboot ONU ${onuIndex} dikirim ke OLT`, data: out };
    }
    throw new Error('Perintah OLT tidak didukung.');
}

module.exports = {
    ALLOWLIST_OLT_COMMANDS,
    pollOlt,
    getOltHierarchyWithCustomers,
    executeAllowlistedOltCommand
};
