/**
 * Access Point (Wireless Radio) SNMP Monitoring & History Service
 * - Supports Ubiquiti airOS (PowerBeam/LiteBeam/Rocket/NanoStation via UBNT-AirMAX-MIB .41112.1.4 + Frogfoot .10002)
 *   as well as generic SNMP v1/v2c wireless devices (MikroTik Wireless, Mimosa, Cambium, etc.).
 * - Auto-detects SNMPv1 vs SNMPv2c per AP (airOS M-series requires SNMPv1).
 * - Calculates live RX/TX Mbps with 32-bit/64-bit rollover handling.
 * - Persists Max Peak (RX/TX) in `ap_snmp_peaks` and 30-day time-series (traffic + signal + CCQ) in `logs_db.ap_snmp_history`.
 */
const snmp = require('net-snmp');
const db = require('./dbService');
const apService = require('./accessPointService');
const logger = require('../config/logger');

const UBNT_RADIO_MODES = {
    1: 'Station',
    2: 'Access Point',
    3: 'AP Repeater',
    4: 'AP WDS'
};

const lastApCounters = new Map();       // apId -> { ts, ifIndex, useHc, inOctets, outOctets, rxMbps, txMbps }
const lastHistoryInsert = new Map();    // apId -> ts ms
const detectedVersionCache = new Map(); // host:port:comm -> snmp.Version1 | snmp.Version2c
let liveCache = { ts: 0, data: null };
let activePollPromise = null;
let tablesReady = false;
let historyTableRef = 'ap_snmp_history';
let lastPruneAt = 0;
let samplerTimer = null;

function cleanStr(v) {
    if (v === undefined || v === null) return '';
    const s = Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
    return s.replace(/\0/g, '').replace(/^"+|"+$/g, '').trim();
}

function bufferToMac(v) {
    if (Buffer.isBuffer(v) && v.length === 6) {
        return Array.from(v).map((b) => b.toString(16).padStart(2, '0')).join(':').toUpperCase();
    }
    const s = cleanStr(v);
    if (/^[0-9a-fA-F]{12}$/.test(s)) {
        return s.match(/.{2}/g).join(':').toUpperCase();
    }
    return s.toUpperCase();
}

function snmpCounterToBigInt(val) {
    if (val === undefined || val === null) return null;
    if (typeof val === 'bigint') return val;
    if (Buffer.isBuffer(val)) {
        let acc = 0n;
        for (const byte of val) acc = (acc << 8n) | BigInt(byte);
        return acc;
    }
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return null;
    return BigInt(Math.floor(n));
}

function formatUptime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '-';
    let s = Math.floor(sec);
    const d = Math.floor(s / 86400); s -= d * 86400;
    const h = Math.floor(s / 3600); s -= h * 3600;
    const m = Math.floor(s / 60);
    const parts = [];
    if (d) parts.push(`${d} hr`);
    if (h) parts.push(`${h} j`);
    parts.push(`${m} m`);
    return parts.join(' ');
}

function round2(n) {
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function snmpGet(session, oids) {
    return new Promise((resolve, reject) => {
        session.get(oids, (err, vbs) => {
            if (err) return reject(err);
            const map = {};
            for (const vb of vbs || []) {
                if (!snmp.isVarbindError(vb)) map[vb.oid] = vb.value;
            }
            resolve(map);
        });
    });
}

function snmpSubtree(session, rootOid, maxRepetitions = 20) {
    return new Promise((resolve) => {
        const rows = [];
        session.subtree(
            rootOid,
            maxRepetitions,
            (vbs) => {
                for (const vb of vbs || []) {
                    if (!snmp.isVarbindError(vb)) {
                        rows.push({ oid: vb.oid, value: vb.value });
                    }
                }
            },
            () => resolve(rows)
        );
    });
}

async function ensureTables() {
    if (tablesReady) return;
    await db.dbRun(`
        CREATE TABLE IF NOT EXISTS ap_snmp_peaks (
            ap_id INTEGER PRIMARY KEY,
            max_rx_mbps REAL NOT NULL DEFAULT 0,
            max_rx_at DATETIME,
            max_tx_mbps REAL NOT NULL DEFAULT 0,
            max_tx_at DATETIME,
            worst_signal_dbm REAL,
            worst_signal_at DATETIME,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);

    let targetSchema = '';
    try {
        const dbs = await db.dbAll('PRAGMA database_list');
        if (Array.isArray(dbs) && dbs.some((d) => d.name === 'logs_db')) {
            targetSchema = 'logs_db.';
        }
    } catch (_) {}

    historyTableRef = `${targetSchema}ap_snmp_history`;

    await db.dbRun(`
        CREATE TABLE IF NOT EXISTS ${historyTableRef} (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ap_id INTEGER NOT NULL,
            rx_mbps REAL NOT NULL DEFAULT 0,
            tx_mbps REAL NOT NULL DEFAULT 0,
            signal_dbm REAL,
            noise_dbm REAL,
            ccq_pct REAL,
            sta_count INTEGER DEFAULT 0,
            cpu_pct REAL,
            ram_pct REAL,
            latency_ms INTEGER,
            online INTEGER NOT NULL DEFAULT 1,
            recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await db.dbRun(`
        CREATE INDEX IF NOT EXISTS ${targetSchema}idx_ap_snmp_history_ap_time
        ON ap_snmp_history (ap_id, recorded_at)
    `);
    tablesReady = true;
}

function resolveVersionCandidates(ap) {
    const pref = String(ap.snmp_version || 'auto').trim().toLowerCase();
    if (pref === 'v1' || pref === '1') return [snmp.Version1];
    if (pref === 'v2c' || pref === '2c' || pref === '2') return [snmp.Version2c];

    const cacheKey = `${ap.ip_address}:${ap.snmp_port || 161}:${ap.snmp_community || 'public'}`;
    if (detectedVersionCache.has(cacheKey)) {
        const cached = detectedVersionCache.get(cacheKey);
        return [cached, cached === snmp.Version1 ? snmp.Version2c : snmp.Version1];
    }

    const brand = String(ap.brand || '').toLowerCase();
    if (brand.includes('ubnt') || brand.includes('ubiquiti')) {
        return [snmp.Version1, snmp.Version2c];
    }
    return [snmp.Version2c, snmp.Version1];
}

async function openSnmpAndReadSystem(ap) {
    const host = String(ap.ip_address || '').trim();
    const port = Number(ap.snmp_port) || 161;
    const community = String(ap.snmp_community || 'public').trim() || 'public';
    const candidates = resolveVersionCandidates(ap);
    const cacheKey = `${host}:${port}:${community}`;
    const sysOids = [
        '1.3.6.1.2.1.1.1.0', // sysDescr
        '1.3.6.1.2.1.1.2.0', // sysObjectID
        '1.3.6.1.2.1.1.3.0', // sysUpTime
        '1.3.6.1.2.1.1.5.0', // sysName
        '1.3.6.1.2.1.1.6.0'  // sysLocation
    ];

    let lastErr = null;
    for (const version of candidates) {
        const session = snmp.createSession(host, community, {
            port,
            retries: 1,
            timeout: 2000,
            version
        });
        const t0 = Date.now();
        try {
            const sysMap = await snmpGet(session, sysOids);
            const latencyMs = Math.max(1, Date.now() - t0);
            detectedVersionCache.set(cacheKey, version);
            return { session, version, sysMap, latencyMs };
        } catch (err) {
            lastErr = err;
            try { session.close(); } catch (_) {}
        }
    }
    throw lastErr || new Error('SNMP request timed out');
}

function parseUbntRadio(rows) {
    const out = {};
    for (const { oid, value } of rows) {
        const parts = oid.split('.');
        const col = Number(parts[parts.length - 2]);
        if (col === 1) out.ifIndex = Number(value);
        else if (col === 2) out.modeCode = Number(value);
        else if (col === 4) out.frequency_mhz = Number(value);
        else if (col === 6) out.tx_power_dbm = Number(value);
        else if (col === 7) out.distance_m = Number(value);
        else if (col === 9) out.antenna = cleanStr(value);
    }
    if (out.modeCode) out.mode = UBNT_RADIO_MODES[out.modeCode] || `Mode ${out.modeCode}`;
    return out;
}

function parseUbntWlStat(rows) {
    const out = {};
    for (const { oid, value } of rows) {
        const parts = oid.split('.');
        const col = Number(parts[parts.length - 2]);
        if (col === 2) out.ssid = cleanStr(value);
        else if (col === 4) out.ap_mac = bufferToMac(value);
        else if (col === 5) out.signal_dbm = Number(value);
        else if (col === 6) out.rssi = Number(value);
        else if (col === 7) out.ccq_pct = Number(value);
        else if (col === 8) out.noise_dbm = Number(value);
        else if (col === 9) out.tx_rate_mbps = round2(Number(value) / 1e6);
        else if (col === 10) out.rx_rate_mbps = round2(Number(value) / 1e6);
        else if (col === 11) out.security = cleanStr(value);
        else if (col === 14) out.channel_width_mhz = Number(value);
        else if (col === 15) out.sta_count = Number(value);
    }
    return out;
}

function parseUbntAirMax(rows) {
    const out = {};
    for (const { oid, value } of rows) {
        const parts = oid.split('.');
        const col = Number(parts[parts.length - 2]);
        if (col === 2) out.enabled = Number(value) === 1;
        else if (col === 3) out.quality_pct = Number(value);
        else if (col === 4) out.capacity_pct = Number(value);
    }
    return out;
}

function parseUbntStations(rows) {
    // OID format: 1.3.6.1.4.1.41112.1.4.7.1.<col>.<radioIdx>.<mac6bytes>
    const byKey = new Map();
    const prefix = '1.3.6.1.4.1.41112.1.4.7.1.';
    for (const { oid, value } of rows) {
        if (!oid.startsWith(prefix)) continue;
        const rest = oid.slice(prefix.length).split('.');
        const col = Number(rest[0]);
        const key = rest.slice(1).join('.');
        if (!byKey.has(key)) byKey.set(key, {});
        const st = byKey.get(key);
        if (col === 1) st.mac = bufferToMac(value);
        else if (col === 2) st.name = cleanStr(value);
        else if (col === 3) st.signal_dbm = Number(value);
        else if (col === 4) st.noise_dbm = Number(value);
        else if (col === 5) st.distance_m = Number(value);
        else if (col === 6) st.ccq_pct = Number(value);
        else if (col === 8) st.airmax_quality = Number(value);
        else if (col === 9) st.airmax_capacity = Number(value);
        else if (col === 10) st.last_ip = cleanStr(value);
        else if (col === 11) st.tx_rate_mbps = round2(Number(value) / 1e6);
        else if (col === 12) st.rx_rate_mbps = round2(Number(value) / 1e6);
        else if (col === 13) st.tx_bytes = snmpCounterToBigInt(value)?.toString() || null;
        else if (col === 14) st.rx_bytes = snmpCounterToBigInt(value)?.toString() || null;
        else if (col === 15) {
            const sec = Math.floor(Number(value) / 100);
            st.conn_seconds = sec;
            st.conn_time = formatUptime(sec);
        }
    }
    return Array.from(byKey.values());
}

function parseMikrotikAp(rows) {
    // 1.3.6.1.4.1.14988.1.1.1.3.1.<col>.<ifIndex>
    const out = {};
    for (const { oid, value } of rows) {
        const parts = oid.split('.');
        const ifIdx = Number(parts[parts.length - 1]);
        const col = Number(parts[parts.length - 2]);
        if (!out.ifIndex && Number.isFinite(ifIdx)) out.ifIndex = ifIdx;
        if (col === 2) out.tx_rate_mbps = round2(Number(value) / 1e6);
        else if (col === 3) out.rx_rate_mbps = round2(Number(value) / 1e6);
        else if (col === 4) out.ssid = cleanStr(value);
        else if (col === 6) out.sta_count = Number(value);
        else if (col === 7) out.frequency_mhz = Number(value);
        else if (col === 8) out.band = cleanStr(value);
        else if (col === 9) out.noise_dbm = Number(value);
        else if (col === 10) out.ccq_pct = Number(value);
    }
    return out;
}

function parseMikrotikStat(rows) {
    // 1.3.6.1.4.1.14988.1.1.1.1.1.<col>.<ifIndex>
    const out = {};
    for (const { oid, value } of rows) {
        const parts = oid.split('.');
        const ifIdx = Number(parts[parts.length - 1]);
        const col = Number(parts[parts.length - 2]);
        if (!out.ifIndex && Number.isFinite(ifIdx)) out.ifIndex = ifIdx;
        if (col === 2) out.tx_rate_mbps = round2(Number(value) / 1e6);
        else if (col === 3) out.rx_rate_mbps = round2(Number(value) / 1e6);
        else if (col === 4) out.signal_dbm = Number(value);
        else if (col === 5) out.ssid = cleanStr(value);
        else if (col === 7) out.frequency_mhz = Number(value);
        else if (col === 8) out.band = cleanStr(value);
    }
    return out;
}

function parseMikrotikRtab(rows) {
    // 1.3.6.1.4.1.14988.1.1.1.2.1.<col>.<mac6>.<ifIndex>
    const byKey = new Map();
    const prefix = '1.3.6.1.4.1.14988.1.1.1.2.1.';
    for (const { oid, value } of rows) {
        if (!oid.startsWith(prefix)) continue;
        const rest = oid.slice(prefix.length).split('.');
        const col = Number(rest[0]);
        const key = rest.slice(1).join('.');
        if (!byKey.has(key)) {
            const macOctets = rest.slice(1, 7).map((n) => Number(n).toString(16).padStart(2, '0')).join(':').toUpperCase();
            byKey.set(key, { mac: rest.length >= 7 ? macOctets : '' });
        }
        const st = byKey.get(key);
        if (col === 1) st.mac = bufferToMac(value);
        else if (col === 3) st.signal_dbm = Number(value);
        else if (col === 4) st.tx_bytes = snmpCounterToBigInt(value)?.toString() || null;
        else if (col === 5) st.rx_bytes = snmpCounterToBigInt(value)?.toString() || null;
        else if (col === 8) st.tx_rate_mbps = round2(Number(value) / 1e6);
        else if (col === 9) st.rx_rate_mbps = round2(Number(value) / 1e6);
        else if (col === 12) {
            const sec = Math.floor(Number(value) / 100);
            st.conn_seconds = sec;
            st.conn_time = formatUptime(sec);
        } else if (col === 18) st.name = cleanStr(value);
    }
    return Array.from(byKey.values());
}

async function pollSingleAp(ap) {
    const apId = Number(ap.id);
    const base = {
        id: apId,
        name: ap.name,
        brand: ap.brand || 'UBNT',
        model: ap.model || '',
        ip_address: ap.ip_address,
        web_port: Number(ap.web_port) || 80,
        snmp_community: ap.snmp_community || 'public',
        snmp_port: Number(ap.snmp_port) || 161,
        snmp_version: ap.snmp_version || 'auto',
        description: ap.description || '',
        online: false,
        latency_ms: null,
        snmp_protocol: null,
        sys_name: null,
        sys_location: null,
        uptime_seconds: null,
        uptime_text: '-',
        cpu_pct: null,
        ram_pct: null,
        ram_used_mb: null,
        ram_total_mb: null,
        wireless: {
            ssid: null,
            mode: null,
            frequency_mhz: null,
            channel_width_mhz: null,
            tx_power_dbm: null,
            distance_m: null,
            antenna: null,
            security: null,
            signal_dbm: null,
            noise_dbm: null,
            rssi: null,
            ccq_pct: null,
            tx_rate_mbps: null,
            rx_rate_mbps: null,
            sta_count: 0,
            airmax_enabled: null,
            airmax_quality: null,
            airmax_capacity: null
        },
        stations: [],
        traffic: {
            interface_name: null,
            rx_mbps: 0,
            tx_mbps: 0,
            max_rx_mbps: 0,
            max_tx_mbps: 0,
            max_rx_at: null,
            max_tx_at: null
        },
        error: null
    };

    let session = null;
    try {
        const opened = await openSnmpAndReadSystem(ap);
        session = opened.session;
        const { version, sysMap, latencyMs } = opened;

        base.online = true;
        base.latency_ms = latencyMs;
        base.snmp_protocol = version === snmp.Version1 ? 'SNMPv1' : 'SNMPv2c';
        base.sys_name = cleanStr(sysMap['1.3.6.1.2.1.1.5.0']) || ap.name;
        base.sys_location = cleanStr(sysMap['1.3.6.1.2.1.1.6.0']) || null;
        const sysObjId = cleanStr(sysMap['1.3.6.1.2.1.1.2.0']);
        const uptimeTicks = Number(sysMap['1.3.6.1.2.1.1.3.0']);
        if (Number.isFinite(uptimeTicks) && uptimeTicks >= 0) {
            base.uptime_seconds = Math.floor(uptimeTicks / 100);
            base.uptime_text = formatUptime(base.uptime_seconds);
        }

        const isUbnt = sysObjId.startsWith('1.3.6.1.4.1.41112')
            || String(ap.brand || '').toLowerCase().includes('ubnt')
            || String(ap.brand || '').toLowerCase().includes('ubiquiti');
        const isMikrotik = sysObjId.startsWith('1.3.6.1.4.1.14988')
            || String(ap.brand || '').toLowerCase().includes('mikrotik');

        // 1. Wireless metrics (UBNT AirMAX MIB or MikroTik Wireless MIB)
        let primaryIfIndex = null;
        if (isUbnt) {
            const [radioRows, wlRows, airMaxRows, staRows] = await Promise.all([
                snmpSubtree(session, '1.3.6.1.4.1.41112.1.4.1'),
                snmpSubtree(session, '1.3.6.1.4.1.41112.1.4.5'),
                snmpSubtree(session, '1.3.6.1.4.1.41112.1.4.6'),
                snmpSubtree(session, '1.3.6.1.4.1.41112.1.4.7')
            ]);
            const radio = parseUbntRadio(radioRows);
            const wl = parseUbntWlStat(wlRows);
            const am = parseUbntAirMax(airMaxRows);
            const stations = parseUbntStations(staRows);

            primaryIfIndex = radio.ifIndex || null;
            base.wireless = {
                ssid: wl.ssid || null,
                mode: radio.mode || null,
                frequency_mhz: radio.frequency_mhz ?? null,
                channel_width_mhz: wl.channel_width_mhz ?? null,
                tx_power_dbm: radio.tx_power_dbm ?? null,
                distance_m: radio.distance_m ?? (stations[0]?.distance_m ?? null),
                antenna: radio.antenna || null,
                security: wl.security || null,
                signal_dbm: Number.isFinite(wl.signal_dbm) ? wl.signal_dbm : (stations[0]?.signal_dbm ?? null),
                noise_dbm: Number.isFinite(wl.noise_dbm) ? wl.noise_dbm : (stations[0]?.noise_dbm ?? null),
                rssi: Number.isFinite(wl.rssi) ? wl.rssi : null,
                ccq_pct: Number.isFinite(wl.ccq_pct) ? wl.ccq_pct : (stations[0]?.ccq_pct ?? null),
                tx_rate_mbps: wl.tx_rate_mbps ?? (stations[0]?.tx_rate_mbps ?? null),
                rx_rate_mbps: wl.rx_rate_mbps ?? (stations[0]?.rx_rate_mbps ?? null),
                sta_count: Number.isFinite(wl.sta_count) ? wl.sta_count : stations.length,
                airmax_enabled: am.enabled ?? null,
                airmax_quality: Number.isFinite(am.quality_pct) ? am.quality_pct : null,
                airmax_capacity: Number.isFinite(am.capacity_pct) ? am.capacity_pct : null
            };
            base.stations = stations;
        } else if (isMikrotik) {
            const [apRows, statRows, rtabRows] = await Promise.all([
                snmpSubtree(session, '1.3.6.1.4.1.14988.1.1.1.3'),
                snmpSubtree(session, '1.3.6.1.4.1.14988.1.1.1.1'),
                snmpSubtree(session, '1.3.6.1.4.1.14988.1.1.1.2')
            ]);
            const mtAp = parseMikrotikAp(apRows);
            const mtStat = parseMikrotikStat(statRows);
            const stations = parseMikrotikRtab(rtabRows);
            const isApMode = Boolean(mtAp.ssid || mtAp.frequency_mhz);

            primaryIfIndex = mtAp.ifIndex || mtStat.ifIndex || null;
            const signals = stations.map((s) => s.signal_dbm).filter((v) => Number.isFinite(v));
            const avgSig = signals.length ? Math.round(signals.reduce((a, b) => a + b, 0) / signals.length) : null;

            base.wireless = {
                ssid: mtAp.ssid || mtStat.ssid || null,
                mode: isApMode ? 'AP Bridge' : (mtStat.ssid ? 'Station' : null),
                frequency_mhz: mtAp.frequency_mhz ?? mtStat.frequency_mhz ?? null,
                channel_width_mhz: null,
                tx_power_dbm: null,
                distance_m: null,
                antenna: mtAp.band || mtStat.band || null,
                security: null,
                signal_dbm: Number.isFinite(mtStat.signal_dbm) ? mtStat.signal_dbm : avgSig,
                noise_dbm: Number.isFinite(mtAp.noise_dbm) ? mtAp.noise_dbm : null,
                rssi: null,
                ccq_pct: Number.isFinite(mtAp.ccq_pct) ? mtAp.ccq_pct : null,
                tx_rate_mbps: mtAp.tx_rate_mbps ?? mtStat.tx_rate_mbps ?? (stations[0]?.tx_rate_mbps ?? null),
                rx_rate_mbps: mtAp.rx_rate_mbps ?? mtStat.rx_rate_mbps ?? (stations[0]?.rx_rate_mbps ?? null),
                sta_count: Number.isFinite(mtAp.sta_count) ? mtAp.sta_count : stations.length,
                airmax_enabled: null,
                airmax_quality: null,
                airmax_capacity: null
            };
            base.stations = stations;
        }

        // 2. CPU & RAM (Frogfoot MIB for airOS, fallback HOST-RESOURCES for MikroTik/Generic)
        if (isUbnt) {
            try {
                const frogMap = await snmpGet(session, [
                    '1.3.6.1.4.1.10002.1.1.1.1.1.0', // memTotal KB
                    '1.3.6.1.4.1.10002.1.1.1.1.2.0', // memFree KB
                    '1.3.6.1.4.1.10002.1.1.1.1.3.0', // memBuffer KB
                    '1.3.6.1.4.1.10002.1.1.1.4.2.1.3.1' // load 1m (percentage-like)
                ]);
                const memTotal = Number(frogMap['1.3.6.1.4.1.10002.1.1.1.1.1.0']);
                const memFree = Number(frogMap['1.3.6.1.4.1.10002.1.1.1.1.2.0']);
                const memBuf = Number(frogMap['1.3.6.1.4.1.10002.1.1.1.1.3.0']) || 0;
                if (Number.isFinite(memTotal) && memTotal > 0 && Number.isFinite(memFree)) {
                    const usedKb = Math.max(0, memTotal - memFree - memBuf);
                    base.ram_total_mb = round2(memTotal / 1024);
                    base.ram_used_mb = round2(usedKb / 1024);
                    base.ram_pct = round2((usedKb / memTotal) * 100);
                }
                const load1 = Number(frogMap['1.3.6.1.4.1.10002.1.1.1.4.2.1.3.1']);
                if (Number.isFinite(load1) && load1 >= 0) {
                    base.cpu_pct = Math.min(100, Math.round(load1));
                }
            } catch (_) {}
        }

        if (base.cpu_pct === null || base.ram_pct === null) {
            try {
                const [cpuRows, storDescrRows, storUnitRows, storSizeRows, storUsedRows] = await Promise.all([
                    snmpSubtree(session, '1.3.6.1.2.1.25.3.3.1.2'),
                    snmpSubtree(session, '1.3.6.1.2.1.25.2.3.1.3'),
                    snmpSubtree(session, '1.3.6.1.2.1.25.2.3.1.4'),
                    snmpSubtree(session, '1.3.6.1.2.1.25.2.3.1.5'),
                    snmpSubtree(session, '1.3.6.1.2.1.25.2.3.1.6')
                ]);
                if (base.cpu_pct === null && cpuRows.length) {
                    const loads = cpuRows.map((r) => Number(r.value)).filter((v) => Number.isFinite(v));
                    if (loads.length) {
                        base.cpu_pct = Math.round(loads.reduce((a, b) => a + b, 0) / loads.length);
                    }
                }
                if (base.ram_pct === null && storDescrRows.length) {
                    const ramRow = storDescrRows.find((r) => /main\s*memory|ram|physical\s*memory/i.test(cleanStr(r.value)));
                    if (ramRow) {
                        const idx = ramRow.oid.split('.').pop();
                        const unit = Number(storUnitRows.find((r) => r.oid.endsWith(`.${idx}`))?.value) || 1024;
                        const size = Number(storSizeRows.find((r) => r.oid.endsWith(`.${idx}`))?.value);
                        const used = Number(storUsedRows.find((r) => r.oid.endsWith(`.${idx}`))?.value);
                        if (Number.isFinite(size) && size > 0 && Number.isFinite(used)) {
                            base.ram_total_mb = round2((size * unit) / (1024 * 1024));
                            base.ram_used_mb = round2((used * unit) / (1024 * 1024));
                            base.ram_pct = round2((used / size) * 100);
                        }
                    }
                }
            } catch (_) {}
        }

        // 3. Interface traffic counters (prefer wireless ath0/wlan, fallback eth0)
        const ifDescrRows = await snmpSubtree(session, '1.3.6.1.2.1.2.2.1.2');
        const ifList = ifDescrRows.map((r) => ({
            index: Number(r.oid.split('.').pop()),
            name: cleanStr(r.value)
        })).filter((i) => Number.isFinite(i.index) && i.name && i.name.toLowerCase() !== 'lo');

        let chosenIf = ifList.find((i) => i.index === primaryIfIndex)
            || ifList.find((i) => /^(ath0|wlan\d*|wifi\d*)$/i.test(i.name))
            || ifList.find((i) => /^(eth0|ether1|br0)$/i.test(i.name))
            || ifList[0];

        if (chosenIf) {
            base.traffic.interface_name = chosenIf.name;
            const useHc = version === snmp.Version2c;
            let inVal = null;
            let outVal = null;
            let usedHc = false;

            if (useHc) {
                try {
                    const hcMap = await snmpGet(session, [
                        `1.3.6.1.2.1.31.1.1.1.6.${chosenIf.index}`,
                        `1.3.6.1.2.1.31.1.1.1.10.${chosenIf.index}`
                    ]);
                    inVal = snmpCounterToBigInt(hcMap[`1.3.6.1.2.1.31.1.1.1.6.${chosenIf.index}`]);
                    outVal = snmpCounterToBigInt(hcMap[`1.3.6.1.2.1.31.1.1.1.10.${chosenIf.index}`]);
                    if (inVal !== null && outVal !== null) usedHc = true;
                } catch (_) {}
            }
            if (!usedHc) {
                const c32Map = await snmpGet(session, [
                    `1.3.6.1.2.1.2.2.1.10.${chosenIf.index}`,
                    `1.3.6.1.2.1.2.2.1.16.${chosenIf.index}`
                ]);
                inVal = snmpCounterToBigInt(c32Map[`1.3.6.1.2.1.2.2.1.10.${chosenIf.index}`]);
                outVal = snmpCounterToBigInt(c32Map[`1.3.6.1.2.1.2.2.1.16.${chosenIf.index}`]);
            }

            const now = Date.now();
            const prev = lastApCounters.get(apId);
            if (inVal !== null && outVal !== null) {
                if (prev && prev.ifIndex === chosenIf.index && prev.useHc === usedHc && now > prev.ts) {
                    const dtSec = (now - prev.ts) / 1000;
                    const unchanged = inVal === prev.inOctets && outVal === prev.outOctets;
                    if (unchanged && dtSec < 30) {
                        // airOS snmpd caches IF-MIB counters for ~10-15s; preserve last rate & baseline ts
                        base.traffic.rx_mbps = prev.rxMbps || 0;
                        base.traffic.tx_mbps = prev.txMbps || 0;
                    } else if (dtSec >= 1 && dtSec <= 600) {
                        const mod = usedHc ? (1n << 64n) : (1n << 32n);
                        const dIn = inVal >= prev.inOctets ? (inVal - prev.inOctets) : (mod - prev.inOctets + inVal);
                        const dOut = outVal >= prev.outOctets ? (outVal - prev.outOctets) : (mod - prev.outOctets + outVal);
                        const rxMbps = round2((Number(dIn) * 8) / (dtSec * 1e6));
                        const txMbps = round2((Number(dOut) * 8) / (dtSec * 1e6));
                        if (rxMbps >= 0 && rxMbps <= 10000) base.traffic.rx_mbps = rxMbps;
                        if (txMbps >= 0 && txMbps <= 10000) base.traffic.tx_mbps = txMbps;
                        lastApCounters.set(apId, {
                            ts: now,
                            ifIndex: chosenIf.index,
                            useHc: usedHc,
                            inOctets: inVal,
                            outOctets: outVal,
                            rxMbps: base.traffic.rx_mbps,
                            txMbps: base.traffic.tx_mbps
                        });
                    } else {
                        lastApCounters.set(apId, {
                            ts: now,
                            ifIndex: chosenIf.index,
                            useHc: usedHc,
                            inOctets: inVal,
                            outOctets: outVal,
                            rxMbps: prev.rxMbps || 0,
                            txMbps: prev.txMbps || 0
                        });
                        base.traffic.rx_mbps = prev.rxMbps || 0;
                        base.traffic.tx_mbps = prev.txMbps || 0;
                    }
                } else {
                    lastApCounters.set(apId, {
                        ts: now,
                        ifIndex: chosenIf.index,
                        useHc: usedHc,
                        inOctets: inVal,
                        outOctets: outVal,
                        rxMbps: 0,
                        txMbps: 0
                    });
                }
            }
        }
    } catch (err) {
        base.online = false;
        base.error = err.message || 'SNMP unreachable';
    } finally {
        if (session) {
            try { session.close(); } catch (_) {}
        }
    }

    return base;
}

async function persistSample(apData) {
    await ensureTables();
    const apId = apData.id;
    const nowIso = new Date().toISOString();

    // Update peaks
    let peak = await db.dbGet('SELECT * FROM ap_snmp_peaks WHERE ap_id = ?', [apId]);
    if (!peak) {
        await db.dbRun(
            `INSERT INTO ap_snmp_peaks (ap_id, max_rx_mbps, max_rx_at, max_tx_mbps, max_tx_at, worst_signal_dbm, worst_signal_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                apId,
                apData.traffic.rx_mbps || 0,
                apData.traffic.rx_mbps > 0 ? nowIso : null,
                apData.traffic.tx_mbps || 0,
                apData.traffic.tx_mbps > 0 ? nowIso : null,
                apData.wireless.signal_dbm,
                apData.wireless.signal_dbm !== null ? nowIso : null,
                nowIso
            ]
        );
        peak = {
            max_rx_mbps: apData.traffic.rx_mbps || 0,
            max_rx_at: apData.traffic.rx_mbps > 0 ? nowIso : null,
            max_tx_mbps: apData.traffic.tx_mbps || 0,
            max_tx_at: apData.traffic.tx_mbps > 0 ? nowIso : null
        };
    } else if (apData.online) {
        let changed = false;
        let maxRx = Number(peak.max_rx_mbps) || 0;
        let maxRxAt = peak.max_rx_at;
        let maxTx = Number(peak.max_tx_mbps) || 0;
        let maxTxAt = peak.max_tx_at;
        let worstSig = peak.worst_signal_dbm;
        let worstSigAt = peak.worst_signal_at;

        if ((apData.traffic.rx_mbps || 0) > maxRx) {
            maxRx = apData.traffic.rx_mbps;
            maxRxAt = nowIso;
            changed = true;
        }
        if ((apData.traffic.tx_mbps || 0) > maxTx) {
            maxTx = apData.traffic.tx_mbps;
            maxTxAt = nowIso;
            changed = true;
        }
        if (apData.wireless.signal_dbm !== null && (worstSig === null || apData.wireless.signal_dbm < worstSig)) {
            worstSig = apData.wireless.signal_dbm;
            worstSigAt = nowIso;
            changed = true;
        }
        if (changed) {
            await db.dbRun(
                `UPDATE ap_snmp_peaks
                 SET max_rx_mbps = ?, max_rx_at = ?, max_tx_mbps = ?, max_tx_at = ?,
                     worst_signal_dbm = ?, worst_signal_at = ?, updated_at = ?
                 WHERE ap_id = ?`,
                [maxRx, maxRxAt, maxTx, maxTxAt, worstSig, worstSigAt, nowIso, apId]
            );
            peak = { max_rx_mbps: maxRx, max_rx_at: maxRxAt, max_tx_mbps: maxTx, max_tx_at: maxTxAt };
        }
    }

    apData.traffic.max_rx_mbps = round2(Number(peak.max_rx_mbps) || 0);
    apData.traffic.max_rx_at = peak.max_rx_at || null;
    apData.traffic.max_tx_mbps = round2(Number(peak.max_tx_mbps) || 0);
    apData.traffic.max_tx_at = peak.max_tx_at || null;

    // Throttled history insert (max 1 row/min per AP)
    const nowMs = Date.now();
    const lastIns = lastHistoryInsert.get(apId) || 0;
    if (nowMs - lastIns >= 55000) {
        lastHistoryInsert.set(apId, nowMs);
        await db.dbRun(
            `INSERT INTO ${historyTableRef}
             (ap_id, rx_mbps, tx_mbps, signal_dbm, noise_dbm, ccq_pct, sta_count, cpu_pct, ram_pct, latency_ms, online, recorded_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                apId,
                apData.traffic.rx_mbps || 0,
                apData.traffic.tx_mbps || 0,
                apData.wireless.signal_dbm,
                apData.wireless.noise_dbm,
                apData.wireless.ccq_pct,
                apData.wireless.sta_count || 0,
                apData.cpu_pct,
                apData.ram_pct,
                apData.latency_ms,
                apData.online ? 1 : 0,
                nowIso
            ]
        ).catch((e) => logger.warn(`[AP-SNMP] history insert skipped: ${e.message}`));
    }

    // Periodic 30-day retention cleanup
    if (nowMs - lastPruneAt > 6 * 3600 * 1000) {
        lastPruneAt = nowMs;
        db.dbRun(`DELETE FROM ${historyTableRef} WHERE recorded_at < datetime('now', '-30 days')`).catch(() => {});
    }
}

async function pollAllAps({ force = false } = {}) {
    const now = Date.now();
    if (!force && liveCache.data && now - liveCache.ts < 4500) {
        return liveCache.data;
    }
    if (activePollPromise) return activePollPromise;

    activePollPromise = (async () => {
        await ensureTables();
        const aps = await apService.getAllAPs();
        const results = [];
        const concurrency = 6;

        for (let i = 0; i < aps.length; i += concurrency) {
            const chunk = aps.slice(i, i + concurrency);
            const polled = await Promise.all(chunk.map(async (ap) => {
                const item = await pollSingleAp(ap);
                await persistSample(item);
                return item;
            }));
            results.push(...polled);
        }

        const onlineAps = results.filter((a) => a.online);
        const signals = onlineAps.map((a) => a.wireless.signal_dbm).filter((v) => Number.isFinite(v));
        const ccqs = onlineAps.map((a) => a.wireless.ccq_pct).filter((v) => Number.isFinite(v));

        const summary = {
            total_aps: results.length,
            online_aps: onlineAps.length,
            offline_aps: results.length - onlineAps.length,
            total_stations: onlineAps.reduce((s, a) => s + (Number(a.wireless.sta_count) || 0), 0),
            total_rx_mbps: round2(onlineAps.reduce((s, a) => s + (Number(a.traffic.rx_mbps) || 0), 0)),
            total_tx_mbps: round2(onlineAps.reduce((s, a) => s + (Number(a.traffic.tx_mbps) || 0), 0)),
            avg_signal_dbm: signals.length ? round2(signals.reduce((s, v) => s + v, 0) / signals.length) : null,
            avg_ccq_pct: ccqs.length ? round2(ccqs.reduce((s, v) => s + v, 0) / ccqs.length) : null
        };

        const payload = {
            summary,
            aps: results,
            polled_at: new Date().toISOString()
        };
        liveCache = { ts: Date.now(), data: payload };
        return payload;
    })();

    try {
        return await activePollPromise;
    } finally {
        activePollPromise = null;
    }
}

async function getHistory({ apId = null, range = '24h' } = {}) {
    await ensureTables();
    const rangeHoursMap = { '1h': 1, '6h': 6, '12h': 12, '24h': 24, '7d': 168, '30d': 720 };
    const hours = rangeHoursMap[String(range || '24h').toLowerCase()] || 24;
    const cutoff = new Date(Date.now() - hours * 3600 * 1000).toISOString();

    const params = [cutoff];
    let where = 'WHERE recorded_at >= ?';
    if (apId && Number.isFinite(Number(apId))) {
        where += ' AND ap_id = ?';
        params.push(Number(apId));
    }

    const rows = await db.dbAll(
        `SELECT ap_id, rx_mbps, tx_mbps, signal_dbm, noise_dbm, ccq_pct, sta_count, latency_ms, online, recorded_at
         FROM ${historyTableRef}
         ${where}
         ORDER BY recorded_at ASC`,
        params
    );

    // Aggregate per minute bucket when viewing all APs, or downsample to <= 180 points for smooth charting
    const bucketSec = hours <= 1 ? 60 : hours <= 6 ? 180 : hours <= 24 ? 600 : hours <= 168 ? 3600 : 14400;
    const buckets = new Map();

    for (const r of rows || []) {
        const tsMs = Date.parse(r.recorded_at);
        if (!Number.isFinite(tsMs)) continue;
        const bKey = Math.floor(tsMs / (bucketSec * 1000)) * (bucketSec * 1000);
        if (!buckets.has(bKey)) {
            buckets.set(bKey, {
                ts: new Date(bKey).toISOString(),
                rxSum: 0, txSum: 0, count: 0,
                sigSum: 0, sigCount: 0,
                ccqSum: 0, ccqCount: 0
            });
        }
        const b = buckets.get(bKey);
        b.rxSum += Number(r.rx_mbps) || 0;
        b.txSum += Number(r.tx_mbps) || 0;
        b.count += 1;
        if (r.signal_dbm !== null && r.signal_dbm !== undefined) {
            b.sigSum += Number(r.signal_dbm);
            b.sigCount += 1;
        }
        if (r.ccq_pct !== null && r.ccq_pct !== undefined) {
            b.ccqSum += Number(r.ccq_pct);
            b.ccqCount += 1;
        }
    }

    const points = Array.from(buckets.values()).map((b) => ({
        recorded_at: b.ts,
        rx_mbps: round2(b.rxSum / b.count),
        tx_mbps: round2(b.txSum / b.count),
        signal_dbm: b.sigCount ? round2(b.sigSum / b.sigCount) : null,
        ccq_pct: b.ccqCount ? round2(b.ccqSum / b.ccqCount) : null
    }));

    let maxRx = 0, maxTx = 0, sumRx = 0, sumTx = 0, peakTime = null;
    let sigSum = 0, sigCnt = 0, minSig = null, ccqSum = 0, ccqCnt = 0;
    for (const p of points) {
        sumRx += p.rx_mbps;
        sumTx += p.tx_mbps;
        if (p.rx_mbps > maxRx) { maxRx = p.rx_mbps; peakTime = p.recorded_at; }
        if (p.tx_mbps > maxTx) { maxTx = p.tx_mbps; }
        if (p.signal_dbm !== null) {
            sigSum += p.signal_dbm;
            sigCnt += 1;
            if (minSig === null || p.signal_dbm < minSig) minSig = p.signal_dbm;
        }
        if (p.ccq_pct !== null) {
            ccqSum += p.ccq_pct;
            ccqCnt += 1;
        }
    }

    return {
        range,
        ap_id: apId ? Number(apId) : null,
        points,
        stats: {
            max_rx_mbps: round2(maxRx),
            avg_rx_mbps: points.length ? round2(sumRx / points.length) : 0,
            max_tx_mbps: round2(maxTx),
            avg_tx_mbps: points.length ? round2(sumTx / points.length) : 0,
            avg_signal_dbm: sigCnt ? round2(sigSum / sigCnt) : null,
            min_signal_dbm: minSig !== null ? round2(minSig) : null,
            avg_ccq_pct: ccqCnt ? round2(ccqSum / ccqCnt) : null,
            peak_time: peakTime
        }
    };
}

async function resetPeaks(apId = null) {
    await ensureTables();
    if (apId && Number.isFinite(Number(apId))) {
        await db.dbRun('DELETE FROM ap_snmp_peaks WHERE ap_id = ?', [Number(apId)]);
    } else {
        await db.dbRun('DELETE FROM ap_snmp_peaks');
    }
    liveCache = { ts: 0, data: null };
    return { reset: true };
}

function startSampler(intervalMs = 60000) {
    if (samplerTimer) return;
    const ms = Math.max(30000, Number(intervalMs) || 60000);
    // Initial sample after 12s so boot stays fast
    setTimeout(() => {
        pollAllAps({ force: true }).catch((e) => logger.warn(`[AP-SNMP] initial sample: ${e.message}`));
    }, 12000).unref();
    samplerTimer = setInterval(() => {
        pollAllAps({ force: true }).catch((e) => logger.warn(`[AP-SNMP] background sample: ${e.message}`));
    }, ms);
    if (typeof samplerTimer.unref === 'function') samplerTimer.unref();
    logger.info(`[AP-SNMP] Background sampler aktif (interval ${Math.round(ms / 1000)} detik)`);
}

function stopSampler() {
    if (samplerTimer) {
        clearInterval(samplerTimer);
        samplerTimer = null;
    }
}

module.exports = {
    pollSingleAp,
    pollAllAps,
    getHistory,
    resetPeaks,
    startSampler,
    stopSampler,
    ensureTables
};
