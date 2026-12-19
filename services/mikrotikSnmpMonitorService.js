/**
 * MikroTik Server SNMP Monitoring & Traffic History Service
 * - Pure SNMP v2c (64-bit ifHCInOctets/ifHCOutOctets, CPU, RAM, Uptime, RouterOS version, Voltage/Temp).
 * - Monitors Metro, Backup, and physical Ethernet/SFP interfaces without RouterOS API login overhead.
 * - Persists peak rates (Max RX / Max TX) and time-series history to SQLite (30-day retention).
 */
const snmp = require('net-snmp');
const db = require('./dbService');
const logger = require('../config/logger');
const { getSetting, setSetting } = require('../config/settingsManager');
const metroMonitor = require('./metroMonitor');

const ROLES_SETTING_KEY = 'mikrotik_interface_roles';
const VALID_CATEGORIES = new Set(['metro', 'backup', 'ethernet']);

const lastRouterCounters = new Map(); // routerKey -> { ts, useHc, inMap, outMap, lastRates }
const lastHistoryInsert = new Map();  // routerId -> timestamp ms
let tablesReady = false;
let lastPruneAt = 0;
let samplerTimer = null;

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

function cleanStr(v) {
    if (v === undefined || v === null) return '';
    const s = Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
    return s.replace(/\0/g, '').replace(/^"+|"+$/g, '').trim();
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

function getInterfaceRoles() {
    const saved = getSetting(ROLES_SETTING_KEY, null);
    return (saved && typeof saved === 'object' && !Array.isArray(saved)) ? saved : {};
}

async function setInterfaceRole(routerId, interfaceName, category) {
    const cat = String(category || '').trim().toLowerCase();
    const iface = String(interfaceName || '').trim();
    const rId = Number(routerId);
    if (!iface || !Number.isFinite(rId)) {
        throw new Error('router_id dan interface_name wajib diisi.');
    }
    if (!VALID_CATEGORIES.has(cat)) {
        throw new Error('Kategori harus metro, backup, atau ethernet.');
    }
    const roles = { ...getInterfaceRoles() };
    roles[`${rId}:${iface}`] = cat;
    setSetting(ROLES_SETTING_KEY, roles);

    await ensureTables();
    await db.dbRun(
        'UPDATE mikrotik_interface_peaks SET category = ? WHERE router_id = ? AND interface_name = ?',
        [cat, rId, iface]
    ).catch(() => {});
    return { router_id: rId, interface_name: iface, category: cat };
}

function classifyInterface(name, metroCfg = {}, routerId = null, customRoles = null) {
    const raw = String(name || '').trim();
    const low = raw.toLowerCase();

    // 1. Prioritas utama: pilihan manual per-router dari Dashboard Server
    if (routerId !== null && routerId !== undefined) {
        const roles = customRoles || getInterfaceRoles();
        const manual = roles[`${Number(routerId)}:${raw}`];
        if (manual && VALID_CATEGORIES.has(manual)) return manual;
    }

    // 2. Pengaturan metro_monitor (hanya untuk router yang cocok atau bila router_id belum diset)
    const cfgRouterId = metroCfg.router_id ? Number(metroCfg.router_id) : null;
    const routerMatches = !cfgRouterId || routerId === null || Number(routerId) === cfgRouterId;
    if (routerMatches) {
        const cfgMetro = String(metroCfg.metro_interface || '').trim().toLowerCase();
        const cfgBackups = Array.isArray(metroCfg.backup_interfaces)
            ? metroCfg.backup_interfaces.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
            : [];
        if (cfgMetro && low === cfgMetro) return 'metro';
        if (cfgBackups.includes(low)) return 'backup';
    }

    // 3. Auto-detect dari nama interface
    if (/(metro|iforte|icon\+|moratel|biznet|myrep|isp[\s_-]?1|main[\s_-]?wan)/i.test(raw)) return 'metro';
    if (/(backup|starlink|indibiz|indihome|orbit|failover|isp[\s_-]?2)/i.test(raw)) return 'backup';
    return 'ethernet';
}

async function ensureTables() {
    if (tablesReady) return;
    await db.dbRun(`
        CREATE TABLE IF NOT EXISTS mikrotik_interface_peaks (
            router_id INTEGER NOT NULL,
            interface_name TEXT NOT NULL,
            category TEXT NOT NULL DEFAULT 'ethernet',
            max_rx_mbps REAL NOT NULL DEFAULT 0,
            max_rx_at DATETIME,
            max_tx_mbps REAL NOT NULL DEFAULT 0,
            max_tx_at DATETIME,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (router_id, interface_name)
        )
    `);
    await db.dbRun(`
        CREATE TABLE IF NOT EXISTS logs_db.mikrotik_traffic_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            router_id INTEGER NOT NULL,
            interface_name TEXT NOT NULL,
            category TEXT NOT NULL DEFAULT 'ethernet',
            rx_mbps REAL NOT NULL DEFAULT 0,
            tx_mbps REAL NOT NULL DEFAULT 0,
            cpu_percent REAL,
            ram_percent REAL,
            recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await db.dbRun(`
        CREATE INDEX IF NOT EXISTS logs_db.idx_mt_hist_lookup
        ON mikrotik_traffic_history (router_id, interface_name, recorded_at)
    `);
    await db.dbRun(`
        CREATE INDEX IF NOT EXISTS logs_db.idx_mt_hist_cat_time
        ON mikrotik_traffic_history (category, recorded_at)
    `);
    tablesReady = true;
}

async function getActiveRouters() {
    const rows = await db.dbAll('SELECT id, name, ip_address, api_port, description, is_active FROM routers WHERE is_active = 1 ORDER BY id ASC').catch(() => []);
    if (rows && rows.length > 0) return rows;

    const host = String(getSetting('mikrotik_host', '') || '').trim();
    if (!host) return [];
    return [{
        id: 0,
        name: 'MikroTik Utama',
        ip_address: host,
        api_port: Number(getSetting('mikrotik_port', 8728)) || 8728,
        description: 'Default router dari settings.json',
        is_active: 1
    }];
}

/**
 * Poll satu router MikroTik via SNMP v2c murni.
 */
async function pollRouterSnmp(router) {
    const started = Date.now();
    const community = router.snmp_community || getSetting('mikrotik_snmp_community', 'public') || 'public';
    const port = Number(router.snmp_port || getSetting('mikrotik_snmp_port', 161)) || 161;
    const session = snmp.createSession(router.ip_address, community, {
        port,
        version: snmp.Version2c,
        timeout: 3000,
        retries: 1
    });

    const snmpGet = (oids) => new Promise((resolve) => {
        session.get(oids, (err, vbs) => resolve(err ? null : vbs));
    });

    const snmpWalk = (baseOid, max = 512) => new Promise((resolve) => {
        const out = {};
        let count = 0;
        session.subtree(baseOid, 20, (vbs) => {
            for (const vb of vbs) {
                if (count >= max) return;
                if (!snmp.isVarbindError(vb) && vb.oid.startsWith(baseOid + '.')) {
                    out[vb.oid.slice(baseOid.length + 1)] = vb.value;
                    count++;
                }
            }
        }, () => resolve(out));
    });

    try {
        // 1. Scalar system info
        const sysVbs = await snmpGet([
            '1.3.6.1.2.1.1.1.0',            // 0: sysDescr
            '1.3.6.1.2.1.1.3.0',            // 1: sysUpTime (centiseconds)
            '1.3.6.1.2.1.1.5.0',            // 2: sysName
            '1.3.6.1.4.1.14988.1.1.4.4.0',  // 3: mtxrLicVersion (RouterOS version)
            '1.3.6.1.4.1.14988.1.1.3.8.0',  // 4: mtxrHlVoltage (dV)
            '1.3.6.1.4.1.14988.1.1.3.10.0', // 5: mtxrHlTemperature (dC)
            '1.3.6.1.4.1.14988.1.1.3.11.0'  // 6: mtxrHlProcessorTemperature (dC)
        ]);
        if (!sysVbs) {
            return {
                id: router.id,
                name: router.name,
                ip_address: router.ip_address,
                online: false,
                latency_ms: Date.now() - started,
                error: 'SNMP tidak merespons (pastikan SNMP aktif & community sesuai)',
                interfaces: []
            };
        }

        const latencyMs = Date.now() - started;
        const valAt = (i) => (sysVbs[i] && !snmp.isVarbindError(sysVbs[i]) ? sysVbs[i].value : null);
        const sysDescr = cleanStr(valAt(0)) || 'MikroTik RouterOS';
        const uptimeTicks = Number(valAt(1));
        const uptimeSec = Number.isFinite(uptimeTicks) && uptimeTicks > 0 ? Math.floor(uptimeTicks / 100) : null;
        const sysName = cleanStr(valAt(2)) || router.name;
        const rosVersion = cleanStr(valAt(3)) || null;
        const voltRaw = Number(valAt(4));
        const voltageV = Number.isFinite(voltRaw) && voltRaw > 0 && voltRaw < 1000 ? Number((voltRaw / 10).toFixed(1)) : null;
        const tempRaw = Number(valAt(6) ?? valAt(5));
        const tempC = Number.isFinite(tempRaw) && tempRaw > 0 && tempRaw < 1500 ? Number((tempRaw > 150 ? tempRaw / 10 : tempRaw).toFixed(1)) : null;

        // 2. CPU cores, RAM storage, & Interface table (ifName/ifType/ifOperStatus)
        const [cpuMap, storDescr, storUnit, storSize, storUsed, ifNameMap, ifTypeMap, ifOperMap] = await Promise.all([
            snmpWalk('1.3.6.1.2.1.25.3.3.1.2', 64),
            snmpWalk('1.3.6.1.2.1.25.2.3.1.3', 32),
            snmpWalk('1.3.6.1.2.1.25.2.3.1.4', 32),
            snmpWalk('1.3.6.1.2.1.25.2.3.1.5', 32),
            snmpWalk('1.3.6.1.2.1.25.2.3.1.6', 32),
            snmpWalk('1.3.6.1.2.1.31.1.1.1.1', 512),
            snmpWalk('1.3.6.1.2.1.2.2.1.3', 512),
            snmpWalk('1.3.6.1.2.1.2.2.1.8', 512)
        ]);

        const cpuVals = Object.values(cpuMap).map(Number).filter((n) => Number.isFinite(n) && n >= 0 && n <= 100);
        const cpuPercent = cpuVals.length > 0 ? Math.round(cpuVals.reduce((a, b) => a + b, 0) / cpuVals.length) : null;
        const cpuCores = cpuVals.length || null;

        let ramUsedMb = null;
        let ramTotalMb = null;
        let ramPercent = null;
        for (const k of Object.keys(storDescr)) {
            const d = cleanStr(storDescr[k]).toLowerCase();
            if (d.includes('main memory') || d === 'ram' || d.includes('physical memory')) {
                const unit = Number(storUnit[k]) || 1024;
                const total = Number(storSize[k]);
                const used = Number(storUsed[k]);
                if (Number.isFinite(total) && total > 0 && Number.isFinite(used) && used >= 0) {
                    ramTotalMb = Number(((total * unit) / (1024 * 1024)).toFixed(1));
                    ramUsedMb = Number(((used * unit) / (1024 * 1024)).toFixed(1));
                    ramPercent = Number(((used / total) * 100).toFixed(1));
                }
                break;
            }
        }

        // 3. Filter hanya interface fisik Ethernet/SFP (ifType === 6) atau yang dikonfigurasi di metro_monitor / customRoles
        const metroCfg = metroMonitor.config();
        const customRoles = getInterfaceRoles();
        const trackedNames = new Set(
            [metroCfg.metro_interface, ...(metroCfg.backup_interfaces || [])]
                .map((s) => String(s || '').trim().toLowerCase())
                .filter(Boolean)
        );
        for (const key of Object.keys(customRoles)) {
            if (key.startsWith(`${Number(router.id)}:`)) {
                trackedNames.add(key.slice(key.indexOf(':') + 1).toLowerCase());
            }
        }

        const targetIndices = [];
        const ifaceMeta = {};
        for (const idx of Object.keys(ifNameMap)) {
            const name = cleanStr(ifNameMap[idx]);
            if (!name || name.startsWith('<pppoe-') || name === 'lo') continue;
            const ifType = Number(ifTypeMap[idx]);
            const isExplicit = trackedNames.has(name.toLowerCase());
            // ifType 6 = ethernetCsmacd (termasuk ether & SFP di MikroTik)
            if (ifType === 6 || isExplicit) {
                targetIndices.push(idx);
                ifaceMeta[idx] = {
                    index: Number(idx),
                    name,
                    type: ifType,
                    up: Number(ifOperMap[idx]) === 1,
                    category: classifyInterface(name, metroCfg, router.id, customRoles)
                };
            }
        }

        // 4. Ambil 64-bit counter (ifHCInOctets & ifHCOutOctets) HANYA untuk interface target via batch GET
        const inMap = {};
        const outMap = {};
        let useHc = true;
        if (targetIndices.length > 0) {
            const chunkGet = async (oids) => {
                const res = {};
                for (let i = 0; i < oids.length; i += 24) {
                    const vbs = await snmpGet(oids.slice(i, i + 24));
                    if (vbs) {
                        for (const vb of vbs) {
                            if (!snmp.isVarbindError(vb)) res[vb.oid] = vb.value;
                        }
                    }
                }
                return res;
            };
            const hcOids = [];
            for (const idx of targetIndices) {
                hcOids.push(`1.3.6.1.2.1.31.1.1.1.6.${idx}`, `1.3.6.1.2.1.31.1.1.1.10.${idx}`);
            }
            const hcRes = await chunkGet(hcOids);
            for (const idx of targetIndices) {
                if (hcRes[`1.3.6.1.2.1.31.1.1.1.6.${idx}`] !== undefined) inMap[idx] = hcRes[`1.3.6.1.2.1.31.1.1.1.6.${idx}`];
                if (hcRes[`1.3.6.1.2.1.31.1.1.1.10.${idx}`] !== undefined) outMap[idx] = hcRes[`1.3.6.1.2.1.31.1.1.1.10.${idx}`];
            }
            if (Object.keys(inMap).length === 0) {
                useHc = false;
                const legacyOids = [];
                for (const idx of targetIndices) {
                    legacyOids.push(`1.3.6.1.2.1.2.2.1.10.${idx}`, `1.3.6.1.2.1.2.2.1.16.${idx}`);
                }
                const legRes = await chunkGet(legacyOids);
                for (const idx of targetIndices) {
                    if (legRes[`1.3.6.1.2.1.2.2.1.10.${idx}`] !== undefined) inMap[idx] = legRes[`1.3.6.1.2.1.2.2.1.10.${idx}`];
                    if (legRes[`1.3.6.1.2.1.2.2.1.16.${idx}`] !== undefined) outMap[idx] = legRes[`1.3.6.1.2.1.2.2.1.16.${idx}`];
                }
            }
        }

        // 5. Hitung Mbps delta (pertahankan lastRates bila counter belum berubah agar tidak berkedip ke 0)
        const sampleTime = Date.now();
        const cacheKey = `${router.id}:${router.ip_address}`;
        const prevSnap = lastRouterCounters.get(cacheKey);
        const WRAP32 = 4294967296n;

        let anyChanged = false;
        if (prevSnap) {
            for (const idx of targetIndices) {
                const cIn = snmpCounterToBigInt(inMap[idx]);
                const pIn = snmpCounterToBigInt(prevSnap.inMap[idx]);
                const cOut = snmpCounterToBigInt(outMap[idx]);
                const pOut = snmpCounterToBigInt(prevSnap.outMap[idx]);
                if ((cIn !== null && pIn !== null && cIn !== pIn) || (cOut !== null && pOut !== null && cOut !== pOut)) {
                    anyChanged = true;
                    break;
                }
            }
        }

        let rateByIdx = (prevSnap && prevSnap.lastRates) ? prevSnap.lastRates : {};
        if (!prevSnap) {
            lastRouterCounters.set(cacheKey, { ts: sampleTime, useHc, inMap, outMap, lastRates: {} });
        } else if (anyChanged) {
            const dtSec = Math.max(1, (sampleTime - prevSnap.ts) / 1000);
            const calcMbps = (curRaw, prevRaw) => {
                const cur = snmpCounterToBigInt(curRaw);
                const prev = snmpCounterToBigInt(prevRaw);
                if (cur === null || prev === null) return null;
                let diff = cur - prev;
                if (diff < 0n) diff = !useHc ? (diff + WRAP32) : 0n;
                const mbps = (Number(diff) * 8) / (dtSec * 1e6);
                return Number.isFinite(mbps) && mbps >= 0 && mbps <= 100000 ? Number(mbps.toFixed(2)) : 0;
            };
            const nextRates = {};
            for (const idx of targetIndices) {
                nextRates[idx] = {
                    rxMbps: calcMbps(inMap[idx], prevSnap.inMap[idx]),
                    txMbps: calcMbps(outMap[idx], prevSnap.outMap[idx])
                };
            }
            rateByIdx = nextRates;
            lastRouterCounters.set(cacheKey, { ts: sampleTime, useHc, inMap, outMap, lastRates: nextRates });
        }

        const catOrder = { metro: 0, backup: 1, ethernet: 2 };
        const interfaces = targetIndices
            .map((idx) => {
                const meta = ifaceMeta[idx];
                const r = rateByIdx[idx] || {};
                return {
                    ...meta,
                    rx_mbps: r.rxMbps != null ? r.rxMbps : null,
                    tx_mbps: r.txMbps != null ? r.txMbps : null
                };
            })
            .sort((a, b) => (catOrder[a.category] - catOrder[b.category]) || (a.index - b.index));

        const sumCat = (cat) => {
            const list = interfaces.filter((i) => i.category === cat);
            return {
                count: list.length,
                up: list.filter((i) => i.up).length,
                rx_mbps: Number(list.reduce((s, i) => s + (i.rx_mbps || 0), 0).toFixed(2)),
                tx_mbps: Number(list.reduce((s, i) => s + (i.tx_mbps || 0), 0).toFixed(2))
            };
        };

        return {
            id: router.id,
            name: router.name || sysName,
            sys_name: sysName,
            ip_address: router.ip_address,
            model: sysDescr,
            ros_version: rosVersion,
            online: true,
            latency_ms: latencyMs,
            uptime_seconds: uptimeSec,
            uptime_text: uptimeSec != null ? formatUptime(uptimeSec) : '-',
            cpu_percent: cpuPercent,
            cpu_cores: cpuCores,
            ram_used_mb: ramUsedMb,
            ram_total_mb: ramTotalMb,
            ram_percent: ramPercent,
            voltage_v: voltageV,
            temperature_c: tempC,
            summary: {
                metro: sumCat('metro'),
                backup: sumCat('backup'),
                ethernet: sumCat('ethernet')
            },
            interfaces
        };
    } catch (err) {
        return {
            id: router.id,
            name: router.name,
            ip_address: router.ip_address,
            online: false,
            latency_ms: Date.now() - started,
            error: err.message,
            interfaces: []
        };
    } finally {
        try { session.close(); } catch (_) {}
    }
}

/**
 * Simpan peak & sample histori ke SQLite (throttle histori min 50 detik per router).
 */
async function recordRouterSample(routerStats) {
    if (!routerStats || !routerStats.online || !Array.isArray(routerStats.interfaces)) return;
    await ensureTables();

    const routerId = Number(routerStats.id) || 0;
    const nowIso = new Date().toISOString();
    const withRates = routerStats.interfaces.filter((i) => i.rx_mbps !== null || i.tx_mbps !== null);
    if (withRates.length === 0) return;

    // 1. Update Peak per interface (always keep maximum)
    for (const iface of withRates) {
        const rx = Number(iface.rx_mbps) || 0;
        const tx = Number(iface.tx_mbps) || 0;
        await db.dbRun(`
            INSERT INTO mikrotik_interface_peaks (router_id, interface_name, category, max_rx_mbps, max_rx_at, max_tx_mbps, max_tx_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(router_id, interface_name) DO UPDATE SET
                category = excluded.category,
                max_rx_mbps = CASE WHEN excluded.max_rx_mbps > mikrotik_interface_peaks.max_rx_mbps THEN excluded.max_rx_mbps ELSE mikrotik_interface_peaks.max_rx_mbps END,
                max_rx_at = CASE WHEN excluded.max_rx_mbps > mikrotik_interface_peaks.max_rx_mbps THEN excluded.max_rx_at ELSE mikrotik_interface_peaks.max_rx_at END,
                max_tx_mbps = CASE WHEN excluded.max_tx_mbps > mikrotik_interface_peaks.max_tx_mbps THEN excluded.max_tx_mbps ELSE mikrotik_interface_peaks.max_tx_mbps END,
                max_tx_at = CASE WHEN excluded.max_tx_mbps > mikrotik_interface_peaks.max_tx_mbps THEN excluded.max_tx_at ELSE mikrotik_interface_peaks.max_tx_at END,
                updated_at = excluded.updated_at
        `, [routerId, iface.name, iface.category, rx, rx > 0 ? nowIso : null, tx, tx > 0 ? nowIso : null, nowIso]);
    }

    // 2. Insert time-series history (throttled every 50s per router)
    const nowMs = Date.now();
    const prevInsert = lastHistoryInsert.get(routerId) || 0;
    if (nowMs - prevInsert >= 50000) {
        lastHistoryInsert.set(routerId, nowMs);
        for (const iface of withRates) {
            await db.dbRun(`
                INSERT INTO mikrotik_traffic_history (router_id, interface_name, category, rx_mbps, tx_mbps, cpu_percent, ram_percent, recorded_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `, [routerId, iface.name, iface.category, Number(iface.rx_mbps) || 0, Number(iface.tx_mbps) || 0, routerStats.cpu_percent, routerStats.ram_percent, nowIso]);
        }
    }

    // 3. Retention policy: prune > 30 days once per hour
    if (nowMs - lastPruneAt > 3600000) {
        lastPruneAt = nowMs;
        await db.dbRun(`DELETE FROM mikrotik_traffic_history WHERE recorded_at < datetime('now', '-30 days')`).catch(() => {});
    }
}

async function getPeaksMap() {
    await ensureTables();
    const rows = await db.dbAll('SELECT * FROM mikrotik_interface_peaks').catch(() => []);
    const map = new Map();
    for (const r of (rows || [])) {
        map.set(`${r.router_id}:${r.interface_name}`, r);
    }
    return map;
}

async function resetPeaks(routerId = null) {
    await ensureTables();
    if (routerId !== null && routerId !== undefined && routerId !== '') {
        await db.dbRun('DELETE FROM mikrotik_interface_peaks WHERE router_id = ?', [Number(routerId)]);
    } else {
        await db.dbRun('DELETE FROM mikrotik_interface_peaks');
    }
}

/**
 * Ambil snapshot lengkap semua router aktif + attach peak max RX/TX dari DB.
 */
async function getDashboardLiveSnapshot() {
    await ensureTables();
    const routers = await getActiveRouters();
    const results = await Promise.all(routers.map((r) => pollRouterSnmp(r)));
    for (const st of results) {
        await recordRouterSample(st).catch((e) => logger.warn(`[MT-SNMP] record error: ${e.message}`));
    }
    const peaks = await getPeaksMap();
    for (const st of results) {
        for (const iface of (st.interfaces || [])) {
            const p = peaks.get(`${st.id}:${iface.name}`);
            iface.max_rx_mbps = p ? Number(p.max_rx_mbps) : (iface.rx_mbps || 0);
            iface.max_rx_at = p ? p.max_rx_at : null;
            iface.max_tx_mbps = p ? Number(p.max_tx_mbps) : (iface.tx_mbps || 0);
            iface.max_tx_at = p ? p.max_tx_at : null;
        }
    }

    const totalOnline = results.filter((r) => r.online).length;
    const sumGlobal = (cat) => ({
        rx_mbps: Number(results.reduce((s, r) => s + ((r.summary && r.summary[cat] && r.summary[cat].rx_mbps) || 0), 0).toFixed(2)),
        tx_mbps: Number(results.reduce((s, r) => s + ((r.summary && r.summary[cat] && r.summary[cat].tx_mbps) || 0), 0).toFixed(2)),
        up: results.reduce((s, r) => s + ((r.summary && r.summary[cat] && r.summary[cat].up) || 0), 0),
        count: results.reduce((s, r) => s + ((r.summary && r.summary[cat] && r.summary[cat].count) || 0), 0)
    });

    const metroState = typeof metroMonitor.getStatus === 'function' ? metroMonitor.getStatus() : null;

    return {
        timestamp: new Date().toISOString(),
        routers_online: totalOnline,
        routers_total: results.length,
        global: {
            metro: sumGlobal('metro'),
            backup: sumGlobal('backup'),
            ethernet: sumGlobal('ethernet')
        },
        metro_monitor: metroState,
        routers: results
    };
}

/**
 * Ambil histori traffic dari SQLite untuk grafik Dashboard Server.
 */
async function getTrafficHistory({ routerId = null, interfaceName = null, category = 'metro', hours = 24 } = {}) {
    await ensureTables();
    const h = Math.max(1, Math.min(720, Number(hours) || 24));
    const sinceIso = new Date(Date.now() - h * 3600 * 1000).toISOString();

    const where = ['recorded_at >= ?'];
    const params = [sinceIso];
    if (routerId !== null && routerId !== '' && routerId !== 'all') {
        where.push('router_id = ?');
        params.push(Number(routerId));
    }
    if (interfaceName && interfaceName !== 'all') {
        where.push('interface_name = ?');
        params.push(String(interfaceName));
    } else if (category && category !== 'all') {
        where.push('category = ?');
        params.push(String(category));
    }

    // Bucket interval: <=6h raw 1m, <=24h 5m, <=168h 30m, >168h 2h
    let bucketExpr = `substr(recorded_at, 1, 16)`; // per minute
    if (h > 168) {
        bucketExpr = `substr(recorded_at, 1, 13) || ':00'`; // per hour
    } else if (h > 24) {
        bucketExpr = `substr(recorded_at, 1, 14) || printf('%02d', (CAST(substr(recorded_at, 15, 2) AS INTEGER) / 15) * 15)`;
    } else if (h > 6) {
        bucketExpr = `substr(recorded_at, 1, 14) || printf('%02d', (CAST(substr(recorded_at, 15, 2) AS INTEGER) / 5) * 5)`;
    }

    // Jumlahkan antar interface dalam 1 timestamp dulu, lalu rata-rata per bucket
    const rows = await db.dbAll(`
        SELECT bucket,
               ROUND(AVG(sum_rx), 2) AS rx_mbps,
               ROUND(AVG(sum_tx), 2) AS tx_mbps,
               ROUND(MAX(sum_rx), 2) AS peak_rx_mbps,
               ROUND(MAX(sum_tx), 2) AS peak_tx_mbps
        FROM (
            SELECT ${bucketExpr} AS bucket,
                   recorded_at,
                   SUM(rx_mbps) AS sum_rx,
                   SUM(tx_mbps) AS sum_tx
            FROM mikrotik_traffic_history
            WHERE ${where.join(' AND ')}
            GROUP BY recorded_at
        )
        GROUP BY bucket
        ORDER BY bucket ASC
    `, params);

    const series = (rows || []).map((r) => ({
        time: r.bucket.endsWith('Z') ? r.bucket : `${r.bucket}:00Z`,
        rx_mbps: Number(r.rx_mbps) || 0,
        tx_mbps: Number(r.tx_mbps) || 0,
        peak_rx_mbps: Number(r.peak_rx_mbps) || 0,
        peak_tx_mbps: Number(r.peak_tx_mbps) || 0
    }));

    let maxRx = 0, maxTx = 0, sumRx = 0, sumTx = 0, peakTime = null;
    for (const pt of series) {
        sumRx += pt.rx_mbps;
        sumTx += pt.tx_mbps;
        if (pt.peak_rx_mbps >= maxRx) {
            maxRx = pt.peak_rx_mbps;
            peakTime = pt.time;
        }
        if (pt.peak_tx_mbps > maxTx) maxTx = pt.peak_tx_mbps;
    }
    const n = series.length || 1;

    return {
        hours: h,
        series,
        summary: {
            max_rx_mbps: Number(maxRx.toFixed(2)),
            avg_rx_mbps: Number((sumRx / n).toFixed(2)),
            max_tx_mbps: Number(maxTx.toFixed(2)),
            avg_tx_mbps: Number((sumTx / n).toFixed(2)),
            peak_time: peakTime,
            points: series.length
        }
    };
}

function startSampler(intervalMs = 60000) {
    if (samplerTimer) return;
    const runOnce = async () => {
        try {
            const routers = await getActiveRouters();
            for (const r of routers) {
                const st = await pollRouterSnmp(r);
                await recordRouterSample(st);
            }
        } catch (err) {
            logger.warn(`[MT-SNMP-SAMPLER] ${err.message}`);
        }
    };
    setTimeout(runOnce, 8000);
    samplerTimer = setInterval(runOnce, intervalMs);
    if (typeof samplerTimer.unref === 'function') samplerTimer.unref();
    logger.info(`[MT-SNMP-SAMPLER] Started (interval ${Math.round(intervalMs / 1000)}s)`);
}

module.exports = {
    classifyInterface,
    getInterfaceRoles,
    setInterfaceRole,
    ensureTables,
    getActiveRouters,
    pollRouterSnmp,
    recordRouterSample,
    getPeaksMap,
    resetPeaks,
    getDashboardLiveSnapshot,
    getTrafficHistory,
    startSampler
};
