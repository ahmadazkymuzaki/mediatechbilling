/**
 * Backbone Topology & Cascade Diagnosis Service
 *
 * Memodelkan topologi fisik antar-port dari Server PC x86 / Core Router -> Switch/HTB/Radio PTP -> OLT Estafet (OLT 1 -> OLT 2 -> OLT 3),
 * memadukan:
 *   1. Live ICMP Ping + TCP/SNMP Reachability (read-only, cache singkat 12 detik)
 *   2. Status Link Fisik Port (SFP/SFP+/RJ45/PON/Wireless) dari MikroTik, SNMP OLT (HiOSO/ZTE/HSGQ), & Radio AP
 *   3. Analisis Graph Traversal (BFS dari Hulu/Root) untuk membedakan:
 *      - ROOT_CAUSE_FO_CUT         : Titik segmen putus pertama (POP tujuan pakai UPS tapi Ping Timeout / port hulu Link Down)
 *      - ROOT_CAUSE_LINK_OR_PLN    : Titik segmen putus pertama (POP tujuan tanpa UPS -> bisa FO Backbone putus atau PLN POP padam)
 *      - CASCADE_SHADOWED          : OLT/perangkat hilir yang mati karena jalur estafet di hulunya putus (efek domino)
 *      - PON_AREA_POWER_OUTAGE     : OLT masih bisa di-ping (ONLINE), tapi mayoritas ONU di PON mati daya (Dying Gasp / Matlis warga)
 *      - PON_DISTRIBUTION_FO_CUT   : OLT masih bisa di-ping (ONLINE), tapi mayoritas ONU di PON mengalami LOS optik (FO distribusi putus)
 */
const net = require('net');
const { execFile } = require('child_process');
const logger = require('../config/logger');

const deps = {
    db: null,
    pingHost: null,
    tcpCheck: null,
    fetchOltStats: null,
    fetchRouterIfaces: null,
    now: () => Date.now()
};

const getDb = () => deps.db || require('./dbService');

const NODE_TYPES = new Set(['server_x86', 'mikrotik', 'olt', 'ap', 'switch_htb', 'wan_upstream', 'ups_power']);
const MEDIA_TYPES = new Set(['fiber', 'lan', 'wireless', 'power']);

const PRESET_TEMPLATES = Object.freeze({
    x86_custom: {
        label: 'PC Server x86 (Custom NIC / Proxmox / MikroTik x86)',
        image: '/images/hardware/server-x86.jpg',
        chassisClass: 'chassis-x86',
        defaultPorts: [
            { id: 'ether1', label: 'ether1', kind: 'rj45', role: 'lan', group: 'Onboard I/O' },
            { id: 'SFP1', label: 'SFP1', kind: 'sfp', role: 'downlink', group: 'Slot 1 • Quad SFP' },
            { id: 'SFP2', label: 'SFP2', kind: 'sfp', role: 'downlink', group: 'Slot 1 • Quad SFP' },
            { id: 'SFP3', label: 'SFP3', kind: 'sfp', role: 'wan', group: 'Slot 1 • Quad SFP' },
            { id: 'SFP4', label: 'SFP4', kind: 'sfp', role: 'downlink', group: 'Slot 1 • Quad SFP' },
            { id: 'ether2', label: 'ether2', kind: 'rj45', role: 'lan', group: 'Slot 2 • Quad GE' },
            { id: 'ether3', label: 'ether3', kind: 'rj45', role: 'lan', group: 'Slot 2 • Quad GE' },
            { id: 'ether4', label: 'ether4', kind: 'rj45', role: 'wan', group: 'Slot 2 • Quad GE' },
            { id: 'ether5', label: 'ether5', kind: 'rj45', role: 'lan', group: 'Slot 2 • Quad GE' },
            { id: 'ether6', label: 'ether6', kind: 'rj45', role: 'wan', group: 'Slot 3–4 • Dual GE' },
            { id: 'ether7', label: 'ether7', kind: 'rj45', role: 'lan', group: 'Slot 3–4 • Dual GE' }
        ]
    },
    hioso_4pon: {
        label: 'OLT HiOSO HA7304 (4-PON GEPON Asli)',
        image: '/images/hardware/hioso-ha7304.png',
        chassisClass: 'chassis-hioso-4',
        defaultPorts: [
            { id: 'PON0/1', label: 'PON 1', kind: 'pon', role: 'pon', group: 'GEPON Service' },
            { id: 'PON0/2', label: 'PON 2', kind: 'pon', role: 'pon', group: 'GEPON Service' },
            { id: 'PON0/3', label: 'PON 3', kind: 'pon', role: 'pon', group: 'GEPON Service' },
            { id: 'PON0/4', label: 'PON 4', kind: 'pon', role: 'pon', group: 'GEPON Service' },
            { id: 'G1', label: 'G1 SFP', kind: 'sfp', role: 'uplink', group: 'Uplink SFP' },
            { id: 'G2', label: 'G2 SFP', kind: 'sfp', role: 'downlink', group: 'Uplink SFP' },
            { id: 'G3', label: 'G3 RJ45', kind: 'rj45', role: 'downlink', group: 'Uplink RJ45' },
            { id: 'G4', label: 'G4 RJ45', kind: 'rj45', role: 'downlink', group: 'Uplink RJ45' },
            { id: 'MGMT', label: 'MGMT', kind: 'rj45', role: 'mgmt', group: 'Control' }
        ]
    },
    hioso_2pon: {
        label: 'OLT HiOSO HA7302CST (2-PON GEPON)',
        image: '/images/hardware/hioso-ha7302cst.svg',
        chassisClass: 'chassis-hioso-2',
        defaultPorts: [
            { id: 'PON0/1', label: 'PON 1', kind: 'pon', role: 'pon', group: 'GEPON Service' },
            { id: 'PON0/2', label: 'PON 2', kind: 'pon', role: 'pon', group: 'GEPON Service' },
            { id: 'G1', label: 'G1 SFP', kind: 'sfp', role: 'uplink', group: 'Uplink SFP' },
            { id: 'G2', label: 'G2 SFP', kind: 'sfp', role: 'downlink', group: 'Uplink SFP' },
            { id: 'G3', label: 'G3 RJ45', kind: 'rj45', role: 'downlink', group: 'Uplink RJ45' },
            { id: 'G4', label: 'G4 RJ45', kind: 'rj45', role: 'downlink', group: 'Uplink RJ45' },
            { id: 'MGMT', label: 'MGMT', kind: 'rj45', role: 'mgmt', group: 'Control' }
        ]
    },
    zte_c300: {
        label: 'OLT ZTE ZXA10 C300 (Modular GPON Chassis)',
        image: '/images/hardware/zte-c300.svg',
        chassisClass: 'chassis-zte',
        defaultPorts: [
            { id: 'xgei_1/19/1', label: 'XGE1', kind: 'sfp_plus', role: 'uplink', group: 'SCXN Uplink 10G' },
            { id: 'xgei_1/19/2', label: 'XGE2', kind: 'sfp_plus', role: 'downlink', group: 'SCXN Uplink 10G' },
            { id: 'xgei_1/19/3', label: 'XGE3', kind: 'sfp_plus', role: 'downlink', group: 'SCXN Uplink 10G' },
            { id: 'xgei_1/19/4', label: 'XGE4', kind: 'sfp_plus', role: 'downlink', group: 'SCXN Uplink 10G' },
            ...Array.from({ length: 8 }, (_, i) => ({
                id: `1/2/${i + 1}`,
                label: `GPON 1/2/${i + 1}`,
                kind: 'pon',
                role: 'pon',
                group: 'GTGH Slot 1/2'
            }))
        ]
    },
    hsgq_4pon: {
        label: 'OLT HSGQ 4-PON (1U EPON/GPON)',
        image: '/images/hardware/hioso-ha7304.jpg',
        chassisClass: 'chassis-hsgq',
        defaultPorts: [
            { id: 'MGMT', label: 'MGMT', kind: 'rj45', role: 'mgmt', group: 'Control' },
            { id: 'SFP1', label: 'SFP+1', kind: 'sfp_plus', role: 'uplink', group: 'Uplink 10G' },
            { id: 'SFP2', label: 'SFP+2', kind: 'sfp_plus', role: 'downlink', group: 'Uplink 10G' },
            { id: 'GE1', label: 'GE1', kind: 'rj45', role: 'uplink', group: 'Uplink GE' },
            { id: 'GE2', label: 'GE2', kind: 'rj45', role: 'downlink', group: 'Uplink GE' },
            { id: 'PON1', label: 'PON 1', kind: 'pon', role: 'pon', group: 'PON Service' },
            { id: 'PON2', label: 'PON 2', kind: 'pon', role: 'pon', group: 'PON Service' },
            { id: 'PON3', label: 'PON 3', kind: 'pon', role: 'pon', group: 'PON Service' },
            { id: 'PON4', label: 'PON 4', kind: 'pon', role: 'pon', group: 'PON Service' }
        ]
    },
    hsgq_8pon: {
        label: 'OLT HSGQ 8-PON (1U EPON/GPON)',
        image: '/images/hardware/hioso-ha7304.jpg',
        chassisClass: 'chassis-hsgq',
        defaultPorts: [
            { id: 'SFP1', label: 'SFP+1', kind: 'sfp_plus', role: 'uplink', group: 'Uplink 10G' },
            { id: 'SFP2', label: 'SFP+2', kind: 'sfp_plus', role: 'downlink', group: 'Uplink 10G' },
            { id: 'GE1', label: 'GE1', kind: 'rj45', role: 'uplink', group: 'Uplink GE' },
            { id: 'GE2', label: 'GE2', kind: 'rj45', role: 'downlink', group: 'Uplink GE' },
            ...Array.from({ length: 8 }, (_, i) => ({
                id: `PON${i + 1}`,
                label: `PON ${i + 1}`,
                kind: 'pon',
                role: 'pon',
                group: 'PON Service'
            }))
        ]
    },
    mikrotik_1u: {
        label: 'MikroTik RouterBoard / CCR (1U Rack)',
        image: '/images/hardware/mikrotik-rb.svg',
        chassisClass: 'chassis-mikrotik',
        defaultPorts: [
            { id: 'sfp-sfpplus1', label: 'SFP+1', kind: 'sfp_plus', role: 'uplink', group: 'Optical' },
            { id: 'sfp-sfpplus2', label: 'SFP+2', kind: 'sfp_plus', role: 'downlink', group: 'Optical' },
            ...Array.from({ length: 5 }, (_, i) => ({
                id: `ether${i + 1}`,
                label: `ether${i + 1}`,
                kind: 'rj45',
                role: i === 0 ? 'uplink' : 'downlink',
                group: 'Gigabit Ethernet'
            }))
        ]
    },
    switch_htb: {
        label: 'Switch Optical / Media Converter HTB',
        image: '/images/hardware/switch-htb.svg',
        chassisClass: 'chassis-switch',
        defaultPorts: [
            { id: 'FO-A', label: 'FO-A (In)', kind: 'sfp', role: 'uplink', group: 'Fiber Port' },
            { id: 'FO-B', label: 'FO-B (Out)', kind: 'sfp', role: 'downlink', group: 'Fiber Port' },
            { id: 'FO-C', label: 'FO-C (Out)', kind: 'sfp', role: 'downlink', group: 'Fiber Port' },
            { id: 'LAN1', label: 'LAN 1', kind: 'rj45', role: 'lan', group: 'Ethernet' },
            { id: 'LAN2', label: 'LAN 2', kind: 'rj45', role: 'lan', group: 'Ethernet' }
        ]
    },
    radio_ptp: {
        label: 'Radio Wireless PTP (PowerBeam / LiteBeam)',
        image: '/images/hardware/radio-ptp.svg',
        chassisClass: 'chassis-radio',
        defaultPorts: [
            { id: 'WLAN0', label: 'WLAN AirMAX', kind: 'wireless', role: 'uplink', group: 'Wireless' },
            { id: 'LAN0', label: 'LAN PoE', kind: 'rj45', role: 'downlink', group: 'Ethernet' }
        ]
    },
    wan_metro: {
        label: 'Upstream Metro Ethernet (iForte / Core FO)',
        image: '/images/hardware/metro-ethernet.jpg',
        chassisClass: 'chassis-metro',
        defaultPorts: [
            { id: 'LINE_IN', label: 'FO LINE IN', kind: 'sfp_plus', role: 'wan', group: 'Metro Core' },
            { id: 'SFP_OUT', label: 'SFP+ OUT', kind: 'sfp_plus', role: 'downlink', group: 'Metro Core' },
            { id: 'GE1', label: 'GE1 OUT', kind: 'rj45', role: 'downlink', group: 'Ethernet' },
            { id: 'GE2', label: 'GE2 MGMT', kind: 'rj45', role: 'mgmt', group: 'Ethernet' }
        ]
    },
    wan_starlink_mini: {
        label: 'Starlink Mini (Backup Satellite WAN)',
        image: '/images/hardware/starlink-mini.jpg',
        chassisClass: 'chassis-starlink',
        defaultPorts: [
            { id: 'STARLINK_LAN', label: 'LAN OUT', kind: 'rj45', role: 'downlink', group: 'Starlink Output' }
        ]
    },
    wan_indihome: {
        label: 'Modem IndiHome / Indibiz (FiberHome ONT)',
        image: '/images/hardware/modem-indihome.jpg',
        chassisClass: 'chassis-indihome',
        defaultPorts: [
            { id: 'Eth4', label: 'Eth4 (IPTV1)', kind: 'rj45', role: 'lan', group: 'LAN Yellow' },
            { id: 'Eth3_INET', label: 'Eth3 (INET)', kind: 'rj45', role: 'downlink', group: 'LAN Yellow' },
            { id: 'Eth2', label: 'Eth2', kind: 'rj45', role: 'lan', group: 'LAN Yellow' },
            { id: 'Eth1', label: 'Eth1 (IPTV2)', kind: 'rj45', role: 'lan', group: 'LAN Yellow' }
        ]
    },
    ups_tower_black: {
        label: 'UPS Online Hitam (221V/220V Double Conversion)',
        image: '/images/hardware/ups-black.jpg',
        chassisClass: 'chassis-ups',
        defaultPorts: [
            { id: 'OUT_SERVER', label: 'AC OUT 1 (Server)', kind: 'rj45', role: 'downlink', group: 'Power Output' },
            { id: 'OUT_OLT', label: 'AC OUT 2 (OLT)', kind: 'rj45', role: 'downlink', group: 'Power Output' }
        ]
    }
});

let schemaPromise = null;
const probeCache = new Map(); // key -> { at, value }
let evalCache = { at: 0, value: null };
const PROBE_TTL_MS = 12 * 1000;
const EVAL_CACHE_TTL_MS = 10 * 1000;

function resetCaches() {
    probeCache.clear();
    evalCache = { at: 0, value: null };
}

function resetSchemaPromise() {
    schemaPromise = null;
}

async function ensureSchema() {
    if (schemaPromise) return schemaPromise;
    const db = getDb();
    schemaPromise = (async () => {
        await db.dbRun(`CREATE TABLE IF NOT EXISTS backbone_nodes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            node_type TEXT NOT NULL DEFAULT 'olt',
            visual_preset TEXT NOT NULL DEFAULT 'hioso_4pon',
            ref_table TEXT,
            ref_id INTEGER,
            host_override TEXT DEFAULT '',
            probe_port INTEGER,
            is_root INTEGER NOT NULL DEFAULT 0,
            has_ups INTEGER NOT NULL DEFAULT 0,
            pos_x INTEGER NOT NULL DEFAULT 120,
            pos_y INTEGER NOT NULL DEFAULT 140,
            ports_layout_json TEXT NOT NULL DEFAULT '[]',
            notes TEXT DEFAULT '',
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.dbRun(`CREATE TABLE IF NOT EXISTS backbone_links (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            from_node_id INTEGER NOT NULL,
            from_port TEXT NOT NULL,
            to_node_id INTEGER NOT NULL,
            to_port TEXT NOT NULL,
            media_type TEXT NOT NULL DEFAULT 'fiber',
            label TEXT DEFAULT '',
            distance_km REAL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.dbRun(`CREATE INDEX IF NOT EXISTS idx_backbone_nodes_ref ON backbone_nodes(ref_table, ref_id)`);
        await db.dbRun(`CREATE INDEX IF NOT EXISTS idx_backbone_links_from ON backbone_links(from_node_id)`);
        await db.dbRun(`CREATE INDEX IF NOT EXISTS idx_backbone_links_to ON backbone_links(to_node_id)`);
    })().catch((err) => {
        schemaPromise = null;
        throw err;
    });
    return schemaPromise;
}

function sanitizePortList(rawPorts, fallbackPreset = 'hioso_4pon') {
    let arr = rawPorts;
    if (typeof rawPorts === 'string') {
        try { arr = JSON.parse(rawPorts); } catch (_) { arr = null; }
    }
    if (!Array.isArray(arr) || !arr.length) {
        const tpl = PRESET_TEMPLATES[fallbackPreset] || PRESET_TEMPLATES.hioso_4pon;
        return tpl.defaultPorts.map((p) => ({ ...p }));
    }
    const validKinds = new Set(['sfp', 'sfp_plus', 'rj45', 'pon', 'wireless', 'mgmt']);
    const validRoles = new Set(['wan', 'uplink', 'downlink', 'pon', 'lan', 'mgmt']);
    const seenIds = new Set();
    const out = [];
    for (const item of arr.slice(0, 64)) {
        if (!item || typeof item !== 'object') continue;
        const id = String(item.id || item.name || item.label || '').trim().slice(0, 48);
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        const kind = validKinds.has(item.kind) ? item.kind : (/sfp\+|xge/i.test(id) ? 'sfp_plus' : (/sfp/i.test(id) ? 'sfp' : (/pon/i.test(id) ? 'pon' : 'rj45')));
        const role = validRoles.has(item.role) ? item.role : (kind === 'pon' ? 'pon' : 'downlink');
        out.push({
            id,
            label: String(item.label || id).trim().slice(0, 32),
            kind,
            role,
            group: String(item.group || '').trim().slice(0, 32)
        });
    }
    return out.length ? out : (PRESET_TEMPLATES[fallbackPreset] || PRESET_TEMPLATES.hioso_4pon).defaultPorts.map((p) => ({ ...p }));
}

function parseNodeRow(row) {
    if (!row) return null;
    const preset = PRESET_TEMPLATES[row.visual_preset] ? row.visual_preset : 'hioso_4pon';
    return {
        id: Number(row.id),
        name: String(row.name || ''),
        node_type: NODE_TYPES.has(row.node_type) ? row.node_type : 'olt',
        visual_preset: preset,
        preset_meta: {
            label: PRESET_TEMPLATES[preset].label,
            image: PRESET_TEMPLATES[preset].image,
            chassisClass: PRESET_TEMPLATES[preset].chassisClass
        },
        ref_table: row.ref_table || null,
        ref_id: row.ref_id != null ? Number(row.ref_id) : null,
        host_override: String(row.host_override || '').trim(),
        probe_port: row.probe_port != null ? Number(row.probe_port) : null,
        is_root: Boolean(Number(row.is_root)),
        has_ups: Boolean(Number(row.has_ups)),
        pos_x: Number.isFinite(Number(row.pos_x)) ? Number(row.pos_x) : 120,
        pos_y: Number.isFinite(Number(row.pos_y)) ? Number(row.pos_y) : 140,
        ports: sanitizePortList(row.ports_layout_json, preset),
        notes: String(row.notes || '')
    };
}

/* ------------------------ Live Ping & Port Probes ------------------------ */
function defaultPingHost(host, timeoutMs = 1300) {
    const cleanHost = String(host || '').trim().split(':')[0];
    if (!cleanHost || !/^[a-zA-Z0-9._-]+$/.test(cleanHost)) {
        return Promise.resolve({ alive: false, latency_ms: null });
    }
    return new Promise((resolve) => {
        const isWin = process.platform === 'win32';
        const args = isWin
            ? ['-n', '1', '-w', String(Math.max(500, timeoutMs)), cleanHost]
            : ['-c', '1', '-W', String(Math.max(1, Math.ceil(timeoutMs / 1000))), cleanHost];
        const started = Date.now();
        execFile('ping', args, { timeout: timeoutMs + 500 }, (err, stdout = '') => {
            const text = String(stdout || '');
            const hasTtl = /\bttl[=\s:]\d+/i.test(text);
            if (!err && (hasTtl || /bytes from|reply from/i.test(text))) {
                const m = text.match(/time[=<]\s*(\d+(?:\.\d+)?)\s*ms/i);
                const rtt = m ? Math.max(1, Math.round(Number(m[1]))) : Math.max(1, Date.now() - started);
                return resolve({ alive: true, latency_ms: rtt });
            }
            return resolve({ alive: false, latency_ms: null });
        });
    });
}

function defaultTcpCheck(host, port, timeoutMs = 1300) {
    const cleanHost = String(host || '').trim().split(':')[0];
    const p = Number(port);
    if (!cleanHost || !Number.isInteger(p) || p <= 0 || p > 65535) {
        return Promise.resolve({ alive: false, latency_ms: null });
    }
    return new Promise((resolve) => {
        const started = Date.now();
        const sock = new net.Socket();
        let done = false;
        const finish = (alive) => {
            if (done) return;
            done = true;
            try { sock.destroy(); } catch (_) {}
            resolve({ alive, latency_ms: alive ? Math.max(1, Date.now() - started) : null });
        };
        sock.setTimeout(timeoutMs);
        sock.once('connect', () => finish(true));
        sock.once('timeout', () => finish(false));
        sock.once('error', () => finish(false));
        try {
            sock.connect(p, cleanHost);
        } catch (_) {
            finish(false);
        }
    });
}

async function cachedProbe(key, ttlMs, fn) {
    const now = deps.now();
    const hit = probeCache.get(key);
    if (hit && now - hit.at < ttlMs) return hit.value;
    const value = await fn();
    probeCache.set(key, { at: now, value });
    return value;
}

async function probeHostReachability(host, tcpPorts = []) {
    const cleanHost = String(host || '').trim().split(':')[0];
    if (!cleanHost) return { reachable: false, method: 'none', latency_ms: null };
    return cachedProbe(`reach:${cleanHost}:${tcpPorts.join(',')}`, PROBE_TTL_MS, async () => {
        const pingFn = deps.pingHost || defaultPingHost;
        const pingRes = await pingFn(cleanHost, 1200).catch(() => ({ alive: false, latency_ms: null }));
        if (pingRes && pingRes.alive) {
            return { reachable: true, ping_alive: true, method: 'icmp_ping', latency_ms: pingRes.latency_ms };
        }
        const tcpFn = deps.tcpCheck || defaultTcpCheck;
        for (const port of tcpPorts.filter((n) => Number.isInteger(Number(n)) && Number(n) > 0)) {
            const tcpRes = await tcpFn(cleanHost, Number(port), 1200).catch(() => ({ alive: false }));
            if (tcpRes && tcpRes.alive) {
                return { reachable: true, ping_alive: false, method: `tcp_${port}`, latency_ms: tcpRes.latency_ms };
            }
        }
        return { reachable: false, ping_alive: false, method: 'timeout', latency_ms: null };
    });
}

async function defaultFetchOltStats(oltRow) {
    try {
        const hioso = require('./hiosoSnmpService');
        return await Promise.race([
            hioso.fetchOltSystemStats(oltRow),
            new Promise((resolve) => setTimeout(() => resolve({ online: false, error: 'snmp_timeout' }), 2400))
        ]);
    } catch (e) {
        return { online: false, error: e.message };
    }
}

async function defaultFetchRouterIfaces(routerRow) {
    try {
        const { getMikrotikConnection } = require('../config/mikrotik');
        const conn = await Promise.race([
            getMikrotikConnection(routerRow),
            new Promise((resolve) => setTimeout(() => resolve(null), 2200))
        ]);
        if (!conn) return null;
        const raw = await Promise.race([
            conn.write('/interface/print'),
            new Promise((resolve) => setTimeout(() => resolve(null), 2200))
        ]);
        if (!Array.isArray(raw)) return null;
        return raw
            .filter((i) => i && i.name && !String(i.name).startsWith('<pppoe-'))
            .map((i) => ({
                name: String(i.name),
                type: String(i.type || ''),
                up: i.running === 'true' && i.disabled !== 'true',
                disabled: i.disabled === 'true',
                comment: String(i.comment || '')
            }));
    } catch (_) {
        return null;
    }
}

/* --------------------- Port Name Matching Helpers --------------------- */
function normPortKey(name) {
    return String(name || '').trim().toLowerCase().replace(/\s+/g, '');
}

function findMatchingLivePort(portDef, livePorts = []) {
    if (!Array.isArray(livePorts) || !livePorts.length) return null;
    const wantedId = normPortKey(portDef.id);
    const wantedLabel = normPortKey(portDef.label);

    for (const lp of livePorts) {
        const k = normPortKey(lp.name);
        if (k === wantedId || k === wantedLabel) return lp;
    }
    // Pencocokan PON fleksibel: PON0/1 <-> pon1 <-> PON 1 <-> gpon_1/2/1 <-> 1/2/1
    const ponMatch = wantedId.match(/(?:pon0?\/|^1\/2\/|^pon)(\d+)$/i);
    if (ponMatch && portDef.kind === 'pon') {
        const num = ponMatch[1];
        for (const lp of livePorts) {
            const lk = normPortKey(lp.name);
            if (lk === `pon0/${num}` || lk === `pon${num}` || lk === `gpon_1/2/${num}` || lk === `1/2/${num}`) {
                return lp;
            }
        }
    }
    // Prefix match untuk interface MikroTik (mis. SFP4 cocok dengan SFP4_OUT OLT KETANGGUNG)
    for (const lp of livePorts) {
        const lk = normPortKey(lp.name);
        if (wantedId.length >= 3 && (lk.startsWith(`${wantedId}_`) || lk.startsWith(`${wantedId}-`) || wantedId.startsWith(`${lk}_`))) {
            return lp;
        }
    }
    return null;
}

function mapPonIndexNumber(ponPortStr) {
    const s = String(ponPortStr || '').trim();
    const mZte = s.match(/(\d+\/\d+\/\d+)/);
    if (mZte) return mZte[1];
    const mNum = s.match(/(\d+)\s*$/);
    return mNum ? mNum[1] : s;
}

/* --------------------- CRUD & Port Discovery --------------------- */
async function listConfig() {
    await ensureSchema();
    const db = getDb();
    const [nodeRows, linkRows, routers, olts, aps] = await Promise.all([
        db.dbAll('SELECT * FROM backbone_nodes ORDER BY is_root DESC, id ASC'),
        db.dbAll('SELECT * FROM backbone_links ORDER BY id ASC'),
        db.dbAll('SELECT id, name, ip_address, api_port, is_active FROM routers WHERE is_active = 1 ORDER BY id ASC').catch(() => []),
        db.dbAll('SELECT id, name, brand, ip_address, web_port, snmp_port FROM olts ORDER BY id ASC').catch(() => []),
        db.dbAll('SELECT id, name, brand, model, ip_address, is_active FROM access_points WHERE is_active = 1 ORDER BY id ASC').catch(() => [])
    ]);
    return {
        nodes: (nodeRows || []).map(parseNodeRow),
        links: (linkRows || []).map((l) => ({
            id: Number(l.id),
            from_node_id: Number(l.from_node_id),
            from_port: String(l.from_port || ''),
            to_node_id: Number(l.to_node_id),
            to_port: String(l.to_port || ''),
            media_type: MEDIA_TYPES.has(l.media_type) ? l.media_type : 'fiber',
            label: String(l.label || ''),
            distance_km: l.distance_km != null ? Number(l.distance_km) : null
        })),
        presets: Object.fromEntries(Object.entries(PRESET_TEMPLATES).map(([k, v]) => [k, {
            label: v.label,
            image: v.image,
            chassisClass: v.chassisClass,
            defaultPorts: v.defaultPorts
        }])),
        inventory: { routers, olts, aps }
    };
}

async function importPortsFromRouter(routerId) {
    const db = getDb();
    const router = routerId
        ? await db.dbGet('SELECT * FROM routers WHERE id = ?', [Number(routerId)])
        : await db.dbGet('SELECT * FROM routers WHERE is_active = 1 ORDER BY id ASC LIMIT 1');
    if (!router) throw new Error('Router MikroTik tidak ditemukan');

    let ifaces = await (deps.fetchRouterIfaces || defaultFetchRouterIfaces)(router);
    // Fallback ke cache noc_device_status bila API sedang sibuk
    if (!ifaces || !ifaces.length) {
        const st = await db.dbGet(
            `SELECT s.details_json FROM noc_devices d JOIN noc_device_status s ON s.device_id = d.id
             WHERE d.external_ref_table = 'routers' AND d.external_ref_id = ? LIMIT 1`,
            [router.id]
        ).catch(() => null);
        if (st && st.details_json) {
            try {
                const parsed = JSON.parse(st.details_json);
                if (Array.isArray(parsed.ip_addresses)) {
                    const names = Array.from(new Set(parsed.ip_addresses.map((x) => String(x.interface || '').trim()).filter((n) => n && !n.startsWith('*'))));
                    ifaces = names.map((name) => ({ name, type: /sfp/i.test(name) ? 'sfp' : 'ether', up: true }));
                }
            } catch (_) {}
        }
    }
    if (!ifaces || !ifaces.length) {
        return PRESET_TEMPLATES.x86_custom.defaultPorts.map((p) => ({ ...p }));
    }

    const physical = ifaces.filter((i) => !/^(vlan|bridge|wg|wireguard|l2tp|pptp|sstp|ovpn|eoip|gre|veth|lo)/i.test(i.name) && !/^(vlan|bridge|wg|l2tp|ovpn)/i.test(i.type));
    const chosen = (physical.length ? physical : ifaces).slice(0, 24);
    return chosen.map((iface) => {
        const n = iface.name;
        const isSfpPlus = /sfp\+|sfpplus|10g|xge/i.test(n);
        const isSfp = !isSfpPlus && /sfp/i.test(n);
        const isWan = /metro|iforte|indibiz|starlink|mini|wan|isp|input/i.test(n);
        const shortLabel = n.length > 18 ? n.slice(0, 18) : n;
        return {
            id: n,
            label: shortLabel,
            kind: isSfpPlus ? 'sfp_plus' : (isSfp ? 'sfp' : 'rj45'),
            role: isWan ? 'wan' : (/olt|out/i.test(n) ? 'downlink' : 'lan'),
            group: isSfpPlus || isSfp ? 'Optical SFP Bay' : 'Ethernet NIC Bay'
        };
    });
}

async function saveNode(payload = {}) {
    await ensureSchema();
    const db = getDb();
    const name = String(payload.name || '').trim().slice(0, 80);
    if (!name) throw new Error('Nama perangkat wajib diisi');
    const nodeType = NODE_TYPES.has(payload.node_type) ? payload.node_type : 'olt';
    const preset = PRESET_TEMPLATES[payload.visual_preset] ? payload.visual_preset : (nodeType === 'server_x86' ? 'x86_custom' : 'hioso_4pon');
    const refTable = ['routers', 'olts', 'access_points'].includes(payload.ref_table) ? payload.ref_table : null;
    const refId = refTable && Number.isInteger(Number(payload.ref_id)) && Number(payload.ref_id) > 0 ? Number(payload.ref_id) : null;
    const hostOverride = String(payload.host_override || '').trim().slice(0, 80);
    const probePort = Number.isInteger(Number(payload.probe_port)) && Number(payload.probe_port) > 0 ? Number(payload.probe_port) : null;
    const isRoot = payload.is_root === true || payload.is_root === 1 || payload.is_root === '1' ? 1 : 0;
    const hasUps = payload.has_ups === true || payload.has_ups === 1 || payload.has_ups === '1' ? 1 : 0;
    const posX = Number.isFinite(Number(payload.pos_x)) ? Math.round(Number(payload.pos_x)) : 140;
    const posY = Number.isFinite(Number(payload.pos_y)) ? Math.round(Number(payload.pos_y)) : 160;
    const ports = sanitizePortList(payload.ports, preset);
    const notes = String(payload.notes || '').trim().slice(0, 300);

    if (payload.id) {
        const id = Number(payload.id);
        await db.dbRun(
            `UPDATE backbone_nodes
             SET name=?, node_type=?, visual_preset=?, ref_table=?, ref_id=?, host_override=?, probe_port=?,
                 is_root=?, has_ups=?, pos_x=?, pos_y=?, ports_layout_json=?, notes=?, updated_at=CURRENT_TIMESTAMP
             WHERE id=?`,
            [name, nodeType, preset, refTable, refId, hostOverride, probePort, isRoot, hasUps, posX, posY, JSON.stringify(ports), notes, id]
        );
        resetCaches();
        return parseNodeRow(await db.dbGet('SELECT * FROM backbone_nodes WHERE id = ?', [id]));
    }

    const res = await db.dbRun(
        `INSERT INTO backbone_nodes
         (name, node_type, visual_preset, ref_table, ref_id, host_override, probe_port, is_root, has_ups, pos_x, pos_y, ports_layout_json, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [name, nodeType, preset, refTable, refId, hostOverride, probePort, isRoot, hasUps, posX, posY, JSON.stringify(ports), notes]
    );
    resetCaches();
    return parseNodeRow(await db.dbGet('SELECT * FROM backbone_nodes WHERE id = ?', [res.lastID]));
}

async function updateNodePositions(positions = []) {
    await ensureSchema();
    const db = getDb();
    for (const item of (Array.isArray(positions) ? positions : [])) {
        if (!item || !Number.isInteger(Number(item.id))) continue;
        const x = Number.isFinite(Number(item.pos_x)) ? Math.round(Number(item.pos_x)) : 100;
        const y = Number.isFinite(Number(item.pos_y)) ? Math.round(Number(item.pos_y)) : 100;
        await db.dbRun('UPDATE backbone_nodes SET pos_x = ?, pos_y = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [x, y, Number(item.id)]);
    }
    resetCaches();
    return true;
}

async function deleteNode(nodeId) {
    await ensureSchema();
    const db = getDb();
    const id = Number(nodeId);
    await db.dbRun('DELETE FROM backbone_links WHERE from_node_id = ? OR to_node_id = ?', [id, id]);
    await db.dbRun('DELETE FROM backbone_nodes WHERE id = ?', [id]);
    resetCaches();
    return true;
}

async function saveLink(payload = {}) {
    await ensureSchema();
    const db = getDb();
    const fromNodeId = Number(payload.from_node_id);
    const toNodeId = Number(payload.to_node_id);
    const fromPort = String(payload.from_port || '').trim().slice(0, 48);
    const toPort = String(payload.to_port || '').trim().slice(0, 48);
    if (!Number.isInteger(fromNodeId) || !Number.isInteger(toNodeId) || fromNodeId <= 0 || toNodeId <= 0) {
        throw new Error('Perangkat asal dan tujuan wajib dipilih');
    }
    if (fromNodeId === toNodeId) {
        throw new Error('Tidak dapat menghubungkan kabel ke perangkat yang sama');
    }
    if (!fromPort || !toPort) {
        throw new Error('Port asal (hulu) dan port tujuan (hilir) wajib dipilih');
    }
    const [nFrom, nTo] = await Promise.all([
        db.dbGet('SELECT id FROM backbone_nodes WHERE id = ?', [fromNodeId]),
        db.dbGet('SELECT id FROM backbone_nodes WHERE id = ?', [toNodeId])
    ]);
    if (!nFrom || !nTo) throw new Error('Perangkat tidak ditemukan di kanvas topologi');

    const mediaType = MEDIA_TYPES.has(payload.media_type) ? payload.media_type : 'fiber';
    const label = String(payload.label || '').trim().slice(0, 80);
    const dist = payload.distance_km !== '' && payload.distance_km != null && Number.isFinite(Number(payload.distance_km))
        ? Number(payload.distance_km)
        : null;

    if (payload.id) {
        const id = Number(payload.id);
        await db.dbRun(
            `UPDATE backbone_links SET from_node_id=?, from_port=?, to_node_id=?, to_port=?, media_type=?, label=?, distance_km=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`,
            [fromNodeId, fromPort, toNodeId, toPort, mediaType, label, dist, id]
        );
        resetCaches();
        return db.dbGet('SELECT * FROM backbone_links WHERE id = ?', [id]);
    }

    const existing = await db.dbGet(
        `SELECT id FROM backbone_links WHERE from_node_id=? AND from_port=? AND to_node_id=? AND to_port=?`,
        [fromNodeId, fromPort, toNodeId, toPort]
    );
    if (existing) {
        await db.dbRun(
            `UPDATE backbone_links SET media_type=?, label=?, distance_km=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`,
            [mediaType, label, dist, existing.id]
        );
        resetCaches();
        return db.dbGet('SELECT * FROM backbone_links WHERE id = ?', [existing.id]);
    }

    const res = await db.dbRun(
        `INSERT INTO backbone_links (from_node_id, from_port, to_node_id, to_port, media_type, label, distance_km)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [fromNodeId, fromPort, toNodeId, toPort, mediaType, label, dist]
    );
    resetCaches();
    return db.dbGet('SELECT * FROM backbone_links WHERE id = ?', [res.lastID]);
}

async function deleteLink(linkId) {
    await ensureSchema();
    await getDb().dbRun('DELETE FROM backbone_links WHERE id = ?', [Number(linkId)]);
    resetCaches();
    return true;
}

async function autoSeedFromInventory() {
    await ensureSchema();
    const db = getDb();
    const existingNodes = await db.dbAll('SELECT id, ref_table, ref_id FROM backbone_nodes');
    const existingKeys = new Set(existingNodes.filter((n) => n.ref_table && n.ref_id).map((n) => `${n.ref_table}:${n.ref_id}`));

    const [routers, olts, aps] = await Promise.all([
        db.dbAll('SELECT * FROM routers WHERE is_active = 1 ORDER BY id ASC').catch(() => []),
        db.dbAll('SELECT * FROM olts ORDER BY id ASC').catch(() => []),
        db.dbAll('SELECT * FROM access_points WHERE is_active = 1 ORDER BY id ASC').catch(() => [])
    ]);

    let added = 0;
    let hasRoot = existingNodes.length > 0 && (await db.dbGet('SELECT id FROM backbone_nodes WHERE is_root = 1 LIMIT 1'));

    for (let i = 0; i < routers.length; i++) {
        const r = routers[i];
        if (existingKeys.has(`routers:${r.id}`)) continue;
        const isFirstCore = !hasRoot && i === 0;
        const ports = await importPortsFromRouter(r.id).catch(() => PRESET_TEMPLATES.x86_custom.defaultPorts);
        await saveNode({
            name: isFirstCore ? `${r.name} (PC Server x86)` : r.name,
            node_type: isFirstCore ? 'server_x86' : 'mikrotik',
            visual_preset: isFirstCore ? 'x86_custom' : 'mikrotik_1u',
            ref_table: 'routers',
            ref_id: r.id,
            is_root: isFirstCore ? 1 : 0,
            has_ups: 1,
            pos_x: 80,
            pos_y: 140 + i * 260,
            ports
        });
        if (isFirstCore) hasRoot = true;
        added += 1;
    }

    for (let i = 0; i < olts.length; i++) {
        const o = olts[i];
        if (existingKeys.has(`olts:${o.id}`)) continue;
        const brand = String(o.brand || '').toLowerCase();
        const nm = String(o.name || '').toLowerCase();
        let preset = 'hioso_4pon';
        if (brand.includes('zte')) preset = 'zte_c300';
        else if (brand.includes('hsgq')) preset = 'hsgq_4pon';
        else if (nm.includes('maos') || nm.includes('7302')) preset = 'hioso_2pon';

        const col = Math.floor(i / 3);
        const row = i % 3;
        await saveNode({
            name: o.name,
            node_type: 'olt',
            visual_preset: preset,
            ref_table: 'olts',
            ref_id: o.id,
            is_root: 0,
            has_ups: nm.includes('pusat') ? 1 : 0,
            pos_x: 560 + col * 480,
            pos_y: 60 + row * 280
        });
        added += 1;
    }

    for (let i = 0; i < aps.length; i++) {
        const ap = aps[i];
        if (existingKeys.has(`access_points:${ap.id}`)) continue;
        await saveNode({
            name: ap.name,
            node_type: 'ap',
            visual_preset: 'radio_ptp',
            ref_table: 'access_points',
            ref_id: ap.id,
            is_root: 0,
            has_ups: 0,
            pos_x: 560 + i * 320,
            pos_y: 920
        });
        added += 1;
    }

    resetCaches();
    return { added };
}

/* --------------------- Core Cascade & Diagnosis Engine --------------------- */
/**
 * Pure graph analysis function (deterministik & mudah diuji unit-test).
 *
 * @param {object} input
 * @param {Array}  input.nodes      daftar node (sudah berisi telemetry: { reachable, ping_alive, latency_ms, livePorts, ponStats })
 * @param {Array}  input.links      daftar link ({ id, from_node_id, from_port, to_node_id, to_port, media_type, label })
 * @param {object} [input.thresholds] { pon_min_onus: 3, pon_min_pct: 35 }
 */
function analyzeCascadeGraph({ nodes = [], links = [], thresholds = {} }) {
    const minOnus = Number(thresholds.pon_min_onus) || 3;
    const minPct = Number(thresholds.pon_min_pct) || 35;

    const nodeMap = new Map();
    for (const rawNode of nodes) {
        const livePorts = rawNode.telemetry?.livePorts || [];
        const ponStatsMap = rawNode.telemetry?.ponStats || {};
        const enrichedPorts = (rawNode.ports || []).map((p) => {
            const lp = findMatchingLivePort(p, livePorts);
            const pKey = mapPonIndexNumber(p.id);
            const ps = p.kind === 'pon' ? (ponStatsMap[pKey] || ponStatsMap[p.id] || null) : null;
            let status = 'unknown';
            if (rawNode.telemetry && rawNode.telemetry.reachable === false) {
                status = 'node_down';
            } else if (p.kind === 'pon' && ps && ps.total > 0) {
                if (ps.down >= minOnus && (ps.down / ps.total) * 100 >= minPct) {
                    const isPower = ps.power / ps.down > 0.5;
                    status = isPower ? 'pon_power_outage' : 'pon_fiber_cut';
                } else if (ps.online > 0) {
                    status = 'up';
                } else {
                    status = lp ? (lp.up ? 'up' : 'down') : 'idle';
                }
            } else if (lp) {
                status = lp.disabled ? 'disabled' : (lp.up ? 'up' : 'down');
            } else if (rawNode.telemetry && rawNode.telemetry.reachable === true) {
                status = 'idle';
            }
            return {
                ...p,
                status,
                live_name: lp ? lp.name : null,
                upstream_mbps: lp && lp.upstream_mbps != null ? lp.upstream_mbps : null,
                downstream_mbps: lp && lp.downstream_mbps != null ? lp.downstream_mbps : null,
                sfp: lp && lp.sfp ? lp.sfp : null,
                onu_stats: ps || null
            };
        });

        // Evaluasi isu PON lokal bila OLT itu sendiri ONLINE (bisa di-ping!)
        const ponIssues = [];
        if (rawNode.telemetry?.reachable === true && rawNode.node_type === 'olt') {
            for (const ep of enrichedPorts) {
                if (ep.kind !== 'pon' || !ep.onu_stats) continue;
                const ps = ep.onu_stats;
                if (ps.total > 0 && ps.down >= minOnus && (ps.down / ps.total) * 100 >= minPct) {
                    const isPower = ps.power / ps.down > 0.5;
                    ponIssues.push({
                        port_id: ep.id,
                        port_label: ep.label,
                        code: isPower ? 'PON_AREA_POWER_OUTAGE' : 'PON_DISTRIBUTION_FO_CUT',
                        onu_total: ps.total,
                        onu_offline: ps.down,
                        power_down: ps.power,
                        los: ps.los,
                        summary: isPower
                            ? `OLT ${rawNode.name} tetap ONLINE (Ping OK), namun ${ps.down}/${ps.total} ONU di ${ep.label} mati daya (Dying Gasp) -> Indikasi Mati Listrik PLN area pelanggan.`
                            : `OLT ${rawNode.name} tetap ONLINE (Ping OK), namun ${ps.down}/${ps.total} ONU di ${ep.label} kehilangan sinyal optik (LOS) -> Indikasi FO Distribusi ${ep.label} bermasalah/putus.`
                    });
                }
            }
        }

        nodeMap.set(rawNode.id, {
            ...rawNode,
            ports: enrichedPorts,
            pon_issues: ponIssues,
            diagnosis: {
                state: rawNode.telemetry?.reachable === true
                    ? (ponIssues.length ? 'pon_degraded' : 'online')
                    : (rawNode.telemetry?.reachable === false ? 'offline_unclassified' : 'unknown'),
                code: 'OK',
                is_root_cause: false,
                is_cascade_shadowed: false,
                root_cause_node_id: null,
                root_cause_node_name: null,
                root_cause_link_id: null,
                upstream_chain: [],
                summary: ''
            }
        });
    }

    const outEdges = new Map();
    const inDegree = new Map();
    for (const id of nodeMap.keys()) {
        outEdges.set(id, []);
        inDegree.set(id, 0);
    }

    const linkMap = new Map();
    for (const l of links) {
        if (!nodeMap.has(l.from_node_id) || !nodeMap.has(l.to_node_id)) continue;
        const enrichedLink = {
            ...l,
            state: 'unknown', // 'up' | 'breakpoint_fo_cut' | 'breakpoint_link_or_pln' | 'cascade_down' | 'degraded'
            diagnosis_code: 'OK',
            diagnosis_summary: '',
            traffic_mbps: null
        };
        linkMap.set(l.id, enrichedLink);
        outEdges.get(l.from_node_id).push(enrichedLink);
        inDegree.set(l.to_node_id, (inDegree.get(l.to_node_id) || 0) + 1);
    }

    // Tentukan root nodes: yang ditandai is_root=1 lebih dulu, lalu semua yang inDegree === 0
    const roots = [];
    for (const n of nodeMap.values()) {
        if (n.is_root) roots.push(n.id);
    }
    for (const [id, deg] of inDegree.entries()) {
        if (deg === 0 && !roots.includes(id)) roots.push(id);
    }
    if (!roots.length && nodeMap.size) {
        roots.push(nodeMap.keys().next().value);
    }

    const visited = new Set();
    const incidents = [];

    // BFS dari hulu ke hilir: meneruskan konteks { faultNodeId, faultNodeName, faultLinkId, chain }
    const queue = [];
    for (const rid of roots) {
        const rNode = nodeMap.get(rid);
        if (!rNode) continue;
        visited.add(rid);
        let rootFault = null;
        if (rNode.telemetry?.reachable === false) {
            rNode.diagnosis = {
                state: 'root_cause_down',
                code: rNode.has_ups ? 'CORE_NODE_DOWN_WITH_UPS' : 'CORE_NODE_DOWN',
                is_root_cause: true,
                is_cascade_shadowed: false,
                root_cause_node_id: rNode.id,
                root_cause_node_name: rNode.name,
                root_cause_link_id: null,
                upstream_chain: [rNode.name],
                summary: `Perangkat Hulu Utama (${rNode.name}) tidak merespons Ping/API.`
            };
            rootFault = { faultNodeId: rNode.id, faultNodeName: rNode.name, faultLinkId: null };
            incidents.push({
                severity: 'critical',
                type: 'CORE_NODE_DOWN',
                root_node_id: rNode.id,
                root_node_name: rNode.name,
                link_id: null,
                affected_downstream: [],
                summary: rNode.diagnosis.summary
            });
        } else if (rNode.telemetry?.reachable === true) {
            rNode.diagnosis.summary = rNode.pon_issues.length
                ? rNode.pon_issues.map((x) => x.summary).join(' ')
                : `${rNode.name} aktif normal (${rNode.telemetry.latency_ms != null ? `${rNode.telemetry.latency_ms} ms` : 'ONLINE'}).`;
            if (rNode.pon_issues.length) {
                rNode.diagnosis.code = rNode.pon_issues[0].code;
                for (const pi of rNode.pon_issues) {
                    incidents.push({
                        severity: pi.code === 'PON_DISTRIBUTION_FO_CUT' ? 'critical' : 'warning',
                        type: pi.code,
                        root_node_id: rNode.id,
                        root_node_name: rNode.name,
                        port_id: pi.port_id,
                        link_id: null,
                        affected_downstream: [],
                        summary: pi.summary
                    });
                }
            }
        }
        queue.push({ nodeId: rid, upstreamFault: rootFault, chain: [rNode.name] });
    }

    while (queue.length) {
        const { nodeId, upstreamFault, chain } = queue.shift();
        const fromNode = nodeMap.get(nodeId);
        const edges = outEdges.get(nodeId) || [];

        for (const edge of edges) {
            const toNode = nodeMap.get(edge.to_node_id);
            if (!toNode) continue;

            const fromPortObj = fromNode.ports.find((p) => normPortKey(p.id) === normPortKey(edge.from_port) || normPortKey(p.label) === normPortKey(edge.from_port));
            const toPortObj = toNode.ports.find((p) => normPortKey(p.id) === normPortKey(edge.to_port) || normPortKey(p.label) === normPortKey(edge.to_port));
            if (fromPortObj && (fromPortObj.downstream_mbps != null || fromPortObj.upstream_mbps != null)) {
                edge.traffic_mbps = Number(((fromPortObj.downstream_mbps || 0) + (fromPortObj.upstream_mbps || 0)).toFixed(2));
            } else if (toPortObj && (toPortObj.downstream_mbps != null || toPortObj.upstream_mbps != null)) {
                edge.traffic_mbps = Number(((toPortObj.downstream_mbps || 0) + (toPortObj.upstream_mbps || 0)).toFixed(2));
            }

            const nextChain = [...chain, toNode.name];
            let nextFault = upstreamFault;

            if (toNode.telemetry?.reachable === true) {
                if (fromNode.telemetry?.reachable === false) {
                    // Contoh nyata: Upstream Metro DOWN, tapi Server x86 tetap ONLINE lewat Backup Starlink/IndiHome!
                    edge.state = 'breakpoint_fo_cut';
                    edge.diagnosis_code = 'UPSTREAM_INPUT_DOWN';
                    edge.diagnosis_summary = `Jalur masuk dari ${fromNode.name} [${edge.from_port}] ➔ ${toNode.name} [${edge.to_port}] sedang DOWN, namun ${toNode.name} tetap aktif (failover/jalur lain).`;
                } else {
                    const portDownWarning = fromPortObj && fromPortObj.status === 'down';
                    edge.state = portDownWarning ? 'degraded' : 'up';
                    edge.diagnosis_code = 'LINK_UP';
                    edge.diagnosis_summary = `Jalur ${fromNode.name} [${edge.from_port}] ➔ ${toNode.name} [${edge.to_port}] terhubung normal.`;
                }

                toNode.diagnosis.state = toNode.pon_issues.length ? 'pon_degraded' : 'online';
                toNode.diagnosis.code = toNode.pon_issues.length ? toNode.pon_issues[0].code : 'OK';
                toNode.diagnosis.upstream_chain = nextChain;
                toNode.diagnosis.summary = toNode.pon_issues.length
                    ? toNode.pon_issues.map((x) => x.summary).join(' ')
                    : `${toNode.name} ONLINE (Ping ${toNode.telemetry.latency_ms != null ? `${toNode.telemetry.latency_ms} ms` : 'OK'}).`;

                if (!visited.has(toNode.id)) {
                    for (const pi of toNode.pon_issues) {
                        incidents.push({
                            severity: pi.code === 'PON_DISTRIBUTION_FO_CUT' ? 'critical' : 'warning',
                            type: pi.code,
                            root_node_id: toNode.id,
                            root_node_name: toNode.name,
                            port_id: pi.port_id,
                            link_id: null,
                            affected_downstream: [],
                            summary: pi.summary
                        });
                    }
                }
                nextFault = null; // jalur fisik terbukti hidup sampai titik ini
            } else if (toNode.telemetry?.reachable === false) {
                if (upstreamFault) {
                    // EFEK DOMINO ESTAFET: hulu sudah mati duluan!
                    edge.state = 'cascade_down';
                    edge.diagnosis_code = 'CASCADE_SHADOWED';
                    edge.diagnosis_summary = `Terdampak putusnya jalur hulu di ${upstreamFault.faultNodeName}.`;

                    toNode.diagnosis = {
                        state: 'cascade_shadowed',
                        code: 'BACKBONE_CASCADE_SHADOWED',
                        is_root_cause: false,
                        is_cascade_shadowed: true,
                        root_cause_node_id: upstreamFault.faultNodeId,
                        root_cause_node_name: upstreamFault.faultNodeName,
                        root_cause_link_id: upstreamFault.faultLinkId,
                        upstream_chain: nextChain,
                        summary: `${toNode.name} ikut tidak terjangkau (estafet) karena jalur hulu menuju ${upstreamFault.faultNodeName} terputus.`
                    };
                    const parentInc = incidents.find((inc) => inc.root_node_id === upstreamFault.faultNodeId && inc.link_id === upstreamFault.faultLinkId);
                    if (parentInc && !parentInc.affected_downstream.includes(toNode.name)) {
                        parentInc.affected_downstream.push(toNode.name);
                    }
                } else {
                    // TITIK PUTUS PERTAMA (fromNode ONLINE -> toNode TIMEOUT)!
                    const fromPortPhysicallyDown = Boolean(fromPortObj && fromPortObj.status === 'down');
                    const isLikelyFoCut = toNode.has_ups || (fromPortPhysicallyDown && edge.media_type === 'fiber' && toNode.has_ups);
                    const breakCode = toNode.has_ups ? 'BACKBONE_FO_CUT' : 'BACKBONE_LINK_OR_POP_POWER';
                    edge.state = toNode.has_ups ? 'breakpoint_fo_cut' : 'breakpoint_link_or_pln';
                    edge.diagnosis_code = breakCode;

                    const portHint = fromPortPhysicallyDown
                        ? ` (port hulu ${edge.from_port} di ${fromNode.name} terdeteksi LINK DOWN)`
                        : '';
                    const causeDetail = isLikelyFoCut
                        ? `Indikasi kuat kabel ${edge.media_type.toUpperCase()} Backbone segmen ${fromNode.name} [${edge.from_port}] ➔ ${toNode.name} [${edge.to_port}] TERPUTUS${portHint}, karena POP ${toNode.name} memiliki backup UPS namun Ping Timeout.`
                        : `Segmen ${fromNode.name} [${edge.from_port}] ➔ ${toNode.name} [${edge.to_port}] TERPUTUS (Ping Timeout)${portHint} — kemungkinan kabel backbone putus ATAU listrik PLN di POP ${toNode.name} padam (tanpa UPS).`;

                    edge.diagnosis_summary = causeDetail;
                    toNode.diagnosis = {
                        state: 'root_cause_down',
                        code: breakCode,
                        is_root_cause: true,
                        is_cascade_shadowed: false,
                        root_cause_node_id: toNode.id,
                        root_cause_node_name: toNode.name,
                        root_cause_link_id: edge.id,
                        upstream_chain: nextChain,
                        summary: causeDetail
                    };
                    nextFault = {
                        faultNodeId: toNode.id,
                        faultNodeName: toNode.name,
                        faultLinkId: edge.id
                    };
                    incidents.push({
                        severity: 'critical',
                        type: breakCode,
                        from_node_name: fromNode.name,
                        from_port: edge.from_port,
                        root_node_id: toNode.id,
                        root_node_name: toNode.name,
                        to_port: edge.to_port,
                        link_id: edge.id,
                        from_port_down: fromPortPhysicallyDown,
                        affected_downstream: [],
                        summary: causeDetail
                    });
                }
            }

            if (!visited.has(toNode.id)) {
                visited.add(toNode.id);
                queue.push({ nodeId: toNode.id, upstreamFault: nextFault, chain: nextChain });
            }
        }
    }

    // Node yatim (belum ditarik kabel sama sekali di kanvas)
    for (const n of nodeMap.values()) {
        if (visited.has(n.id)) continue;
        if (n.telemetry?.reachable === false) {
            n.diagnosis = {
                state: 'root_cause_down',
                code: n.has_ups ? 'STANDALONE_NODE_FO_CUT' : 'STANDALONE_NODE_DOWN',
                is_root_cause: true,
                is_cascade_shadowed: false,
                root_cause_node_id: n.id,
                root_cause_node_name: n.name,
                root_cause_link_id: null,
                upstream_chain: [n.name],
                summary: `${n.name} tidak merespons Ping (${n.has_ups ? 'POP ber-UPS: indikasi jalur uplink putus' : 'kemungkinan jalur putus atau listrik POP padam'}).`
            };
            incidents.push({
                severity: 'critical',
                type: n.diagnosis.code,
                root_node_id: n.id,
                root_node_name: n.name,
                link_id: null,
                affected_downstream: [],
                summary: n.diagnosis.summary
            });
        } else if (n.telemetry?.reachable === true) {
            n.diagnosis.summary = n.pon_issues.length
                ? n.pon_issues.map((x) => x.summary).join(' ')
                : `${n.name} ONLINE (belum dihubungkan kabel pada peta backbone).`;
        }
    }

    return {
        nodes: Array.from(nodeMap.values()),
        links: Array.from(linkMap.values()),
        incidents,
        summary: {
            total_nodes: nodeMap.size,
            online_nodes: Array.from(nodeMap.values()).filter((n) => n.telemetry?.reachable === true).length,
            root_cause_down: Array.from(nodeMap.values()).filter((n) => n.diagnosis.is_root_cause).length,
            cascade_shadowed: Array.from(nodeMap.values()).filter((n) => n.diagnosis.is_cascade_shadowed).length,
            pon_issues: Array.from(nodeMap.values()).reduce((acc, n) => acc + n.pon_issues.length, 0)
        }
    };
}

/* --------------------- Live Evaluation Wrapper --------------------- */
async function collectNodeTelemetry(node, lookups) {
    const { routersById, oltsById, apsById, ponStatsByOlt, nocStatusByRef } = lookups;

    if (node.ref_table === 'routers' && node.ref_id && routersById.has(node.ref_id)) {
        const r = routersById.get(node.ref_id);
        const host = node.host_override || r.ip_address;
        const [reach, liveIfaces] = await Promise.all([
            probeHostReachability(host, [r.api_port || 8728, 80]),
            cachedProbe(`rtr_if:${r.id}`, PROBE_TTL_MS, () => (deps.fetchRouterIfaces || defaultFetchRouterIfaces)(r))
        ]);
        const nocSt = nocStatusByRef.get(`routers:${r.id}`);
        const reachable = Boolean(reach.reachable || (liveIfaces && liveIfaces.length));
        return {
            host,
            reachable,
            ping_alive: Boolean(reach.ping_alive),
            latency_ms: reach.latency_ms ?? (nocSt ? nocSt.latency_ms : null),
            cpu_percent: nocSt ? nocSt.cpu_load : null,
            ram_percent: nocSt ? nocSt.memory_usage : null,
            uptime: nocSt ? nocSt.uptime : null,
            livePorts: liveIfaces || [],
            ponStats: {}
        };
    }

    if (node.ref_table === 'olts' && node.ref_id && oltsById.has(node.ref_id)) {
        const o = oltsById.get(node.ref_id);
        const host = node.host_override || o.ip_address;
        const [reach, snmpStats] = await Promise.all([
            probeHostReachability(host, [o.web_port || 80, 23]),
            cachedProbe(`olt_snmp:${o.id}`, 15 * 1000, () => (deps.fetchOltStats || defaultFetchOltStats)(o))
        ]);
        const reachable = Boolean(reach.reachable || (snmpStats && snmpStats.online));
        return {
            host,
            reachable,
            ping_alive: Boolean(reach.ping_alive),
            latency_ms: reach.latency_ms ?? (snmpStats && snmpStats.online ? snmpStats.latency_ms : null),
            cpu_percent: snmpStats && snmpStats.online ? snmpStats.cpu_percent : null,
            ram_percent: snmpStats && snmpStats.online ? snmpStats.ram_percent : null,
            temperature_c: snmpStats && snmpStats.online ? snmpStats.temperature_c : null,
            uptime: snmpStats && snmpStats.online ? snmpStats.uptime_text : null,
            livePorts: (snmpStats && Array.isArray(snmpStats.ports)) ? snmpStats.ports : [],
            ponStats: ponStatsByOlt.get(o.id) || {}
        };
    }

    if (node.ref_table === 'access_points' && node.ref_id && apsById.has(node.ref_id)) {
        const ap = apsById.get(node.ref_id);
        const host = node.host_override || ap.ip_address;
        const reach = await probeHostReachability(host, [80, 443]);
        const reachable = Boolean(reach.reachable || ap.last_status === 'online');
        return {
            host,
            reachable,
            ping_alive: Boolean(reach.ping_alive),
            latency_ms: reach.latency_ms,
            cpu_percent: ap.cpu_percent ?? null,
            ram_percent: ap.ram_percent ?? null,
            livePorts: [
                { name: 'WLAN0', up: reachable, upstream_mbps: ap.rx_mbps ?? null, downstream_mbps: ap.tx_mbps ?? null },
                { name: 'LAN0', up: reachable }
            ],
            ponStats: {}
        };
    }

    // Upstream WAN (Metro / Starlink Mini / Modem IndiHome) — integrasi otomatis dengan metroMonitor & Ping Gateway opsional
    if (node.node_type === 'wan_upstream' || /^wan_/.test(node.visual_preset || '')) {
        let mm = null;
        try { mm = require('./metroMonitor').getState(); } catch (_) {}
        if (node.host_override) {
            const reach = await probeHostReachability(node.host_override, node.probe_port ? [node.probe_port] : [80, 443]);
            return {
                host: node.host_override,
                reachable: Boolean(reach.reachable),
                ping_alive: Boolean(reach.ping_alive),
                latency_ms: reach.latency_ms,
                livePorts: (node.ports || []).map((p) => ({ name: p.id, up: Boolean(reach.reachable) })),
                ponStats: {}
            };
        }
        if (node.visual_preset === 'wan_metro') {
            const metroDown = Boolean(mm && mm.enabled && mm.checkedAt && (mm.state === 'backup' || mm.state === 'down'));
            return {
                host: (mm && mm.jalur_utama) || 'Jalur Utama Metro',
                reachable: !metroDown,
                ping_alive: !metroDown,
                latency_ms: null,
                livePorts: (node.ports || []).map((p) => ({ name: p.id, up: !metroDown })),
                ponStats: {}
            };
        }
        // Starlink Mini / Modem IndiHome tanpa IP override: aktif/standby selama tidak semua jalur down
        const totalDown = Boolean(mm && mm.enabled && mm.checkedAt && mm.state === 'down');
        const labelHost = node.visual_preset === 'wan_starlink_mini' ? 'Backup Starlink Mini' : 'Backup IndiHome/Indibiz';
        return {
            host: labelHost,
            reachable: !totalDown,
            ping_alive: !totalDown,
            latency_ms: null,
            livePorts: (node.ports || []).map((p) => ({ name: p.id, up: !totalDown })),
            ponStats: {}
        };
    }

    // UPS Power Unit (tanpa IP SNMP = aktif menyuplai 220Vac; bila diisi IP SNMP card maka di-ping)
    if (node.node_type === 'ups_power' || node.visual_preset === 'ups_tower_black') {
        if (node.host_override) {
            const reach = await probeHostReachability(node.host_override, node.probe_port ? [node.probe_port] : [80, 161]);
            return {
                host: node.host_override,
                reachable: Boolean(reach.reachable),
                ping_alive: Boolean(reach.ping_alive),
                latency_ms: reach.latency_ms,
                livePorts: (node.ports || []).map((p) => ({ name: p.id, up: Boolean(reach.reachable) })),
                ponStats: {}
            };
        }
        return {
            host: '221V In • 220V Out (Pure Sinewave)',
            reachable: true,
            ping_alive: true,
            latency_ms: null,
            livePorts: (node.ports || []).map((p) => ({ name: p.id, up: true })),
            ponStats: {}
        };
    }

    // Custom / Switch / HTB / Standalone host
    if (node.host_override) {
        const reach = await probeHostReachability(node.host_override, node.probe_port ? [node.probe_port] : [80]);
        return {
            host: node.host_override,
            reachable: Boolean(reach.reachable),
            ping_alive: Boolean(reach.ping_alive),
            latency_ms: reach.latency_ms,
            livePorts: [],
            ponStats: {}
        };
    }

    // Perangkat pasif tanpa IP (mis. Media Converter HTB un-managed): dianggap meneruskan status hulu
    return {
        host: '',
        reachable: null,
        ping_alive: null,
        latency_ms: null,
        passive: true,
        livePorts: [],
        ponStats: {}
    };
}

async function evaluateLiveTopology({ force = false } = {}) {
    await ensureSchema();
    const now = deps.now();
    if (!force && evalCache.value && now - evalCache.at < EVAL_CACHE_TTL_MS) {
        return evalCache.value;
    }
    if (force) probeCache.clear();

    const db = getDb();
    const [nodeRows, linkRows, routers, olts, aps, onus, states, nocStRows] = await Promise.all([
        db.dbAll('SELECT * FROM backbone_nodes ORDER BY is_root DESC, id ASC'),
        db.dbAll('SELECT * FROM backbone_links ORDER BY id ASC'),
        db.dbAll('SELECT * FROM routers WHERE is_active = 1').catch(() => []),
        db.dbAll('SELECT * FROM olts').catch(() => []),
        db.dbAll('SELECT * FROM access_points WHERE is_active = 1').catch(() => []),
        db.dbAll('SELECT olt_id, onu_index, status FROM olt_onus').catch(() => []),
        db.dbAll('SELECT olt_id, onu_index, pon_port, down_reason FROM olt_onu_state').catch(() => []),
        db.dbAll(`SELECT d.external_ref_table AS tbl, d.external_ref_id AS ref_id, s.latency_ms, s.cpu_load, s.memory_usage, s.uptime
                  FROM noc_devices d JOIN noc_device_status s ON s.device_id = d.id WHERE d.is_active = 1`).catch(() => [])
    ]);

    const parsedNodes = (nodeRows || []).map(parseNodeRow);
    if (!parsedNodes.length) {
        const emptyResult = { evaluated_at: new Date(now).toISOString(), nodes: [], links: [], incidents: [], summary: { total_nodes: 0, online_nodes: 0, root_cause_down: 0, cascade_shadowed: 0, pon_issues: 0 } };
        evalCache = { at: now, value: emptyResult };
        return emptyResult;
    }

    const stateMap = new Map(states.map((s) => [`${s.olt_id}|${s.onu_index}`, s]));
    const ponStatsByOlt = new Map();
    for (const o of onus) {
        const st = stateMap.get(`${o.olt_id}|${o.onu_index}`);
        const rawPon = (st && st.pon_port) || ((String(o.onu_index || '').match(/^(.+):\d+$/) || [])[1]) || '';
        const pKey = mapPonIndexNumber(rawPon);
        if (!pKey) continue;
        if (!ponStatsByOlt.has(o.olt_id)) ponStatsByOlt.set(o.olt_id, {});
        const bucket = ponStatsByOlt.get(o.olt_id);
        const ps = bucket[pKey] || (bucket[pKey] = { total: 0, online: 0, down: 0, power: 0, los: 0 });
        ps.total += 1;
        if (/^(up|online)$/i.test(String(o.status || '').trim())) {
            ps.online += 1;
        } else {
            ps.down += 1;
            if (st && st.down_reason === 'power_down') ps.power += 1;
            else if (st && st.down_reason === 'los') ps.los += 1;
        }
    }

    const lookups = {
        routersById: new Map(routers.map((r) => [Number(r.id), r])),
        oltsById: new Map(olts.map((o) => [Number(o.id), o])),
        apsById: new Map(aps.map((a) => [Number(a.id), a])),
        ponStatsByOlt,
        nocStatusByRef: new Map(nocStRows.map((s) => [`${s.tbl}:${s.ref_id}`, s]))
    };

    let thresholds = {};
    try { thresholds = require('./nocAiConfig').get().thresholds || {}; } catch (_) {}

    const nodesWithTelemetry = await Promise.all(
        parsedNodes.map(async (node) => ({
            ...node,
            telemetry: await collectNodeTelemetry(node, lookups).catch((err) => {
                logger.warn(`[BACKBONE] Gagal probe ${node.name}: ${err.message}`);
                return { host: '', reachable: null, livePorts: [], ponStats: {} };
            })
        }))
    );

    const parsedLinks = (linkRows || []).map((l) => ({
        id: Number(l.id),
        from_node_id: Number(l.from_node_id),
        from_port: String(l.from_port || ''),
        to_node_id: Number(l.to_node_id),
        to_port: String(l.to_port || ''),
        media_type: MEDIA_TYPES.has(l.media_type) ? l.media_type : 'fiber',
        label: String(l.label || ''),
        distance_km: l.distance_km != null ? Number(l.distance_km) : null
    }));

    const analyzed = analyzeCascadeGraph({
        nodes: nodesWithTelemetry,
        links: parsedLinks,
        thresholds
    });

    const finalOut = {
        evaluated_at: new Date(now).toISOString(),
        ...analyzed
    };
    evalCache = { at: now, value: finalOut };
    return finalOut;
}

/**
 * Helper cepat untuk NOC AI (aiNocCorrelationService Lapis 2 & Lapis 3):
 * Mencari diagnosis perangkat OLT atau Router pelanggan berdasarkan peta Topologi Backbone Estafet.
 */
async function findDeviceVerdictForNocAi({ oltId = null, routerId = null } = {}) {
    try {
        const topo = await evaluateLiveTopology({ force: false });
        if (!topo || !topo.nodes || !topo.nodes.length) return null;

        if (oltId != null) {
            const oltNode = topo.nodes.find((n) => n.ref_table === 'olts' && Number(n.ref_id) === Number(oltId));
            if (oltNode && (oltNode.diagnosis.is_root_cause || oltNode.diagnosis.is_cascade_shadowed)) {
                return {
                    node: oltNode,
                    is_cascade: oltNode.diagnosis.is_cascade_shadowed,
                    code: oltNode.diagnosis.code,
                    root_cause_node_name: oltNode.diagnosis.root_cause_node_name || oltNode.name,
                    upstream_chain: oltNode.diagnosis.upstream_chain || [],
                    internal_summary: oltNode.diagnosis.summary
                };
            }
        }

        if (routerId != null) {
            const rtrNode = topo.nodes.find((n) => n.ref_table === 'routers' && Number(n.ref_id) === Number(routerId));
            if (rtrNode && !rtrNode.is_root && (rtrNode.diagnosis.is_root_cause || rtrNode.diagnosis.is_cascade_shadowed)) {
                return {
                    node: rtrNode,
                    is_cascade: rtrNode.diagnosis.is_cascade_shadowed,
                    code: rtrNode.diagnosis.code,
                    root_cause_node_name: rtrNode.diagnosis.root_cause_node_name || rtrNode.name,
                    upstream_chain: rtrNode.diagnosis.upstream_chain || [],
                    internal_summary: rtrNode.diagnosis.summary
                };
            }
        }
        return null;
    } catch (_) {
        return null;
    }
}

module.exports = {
    deps,
    PRESET_TEMPLATES,
    ensureSchema,
    resetCaches,
    resetSchemaPromise,
    sanitizePortList,
    listConfig,
    importPortsFromRouter,
    saveNode,
    updateNodePositions,
    deleteNode,
    saveLink,
    deleteLink,
    autoSeedFromInventory,
    analyzeCascadeGraph,
    evaluateLiveTopology,
    findDeviceVerdictForNocAi
};
