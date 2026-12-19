/**
 * Professional ISP NOC Engine for MediaTech Billing OLT Monitoring
 *
 * Menyediakan:
 * 1. Vendor Capability Abstraction (HiOSO HA7304, ZTE C300, HSGQ, Huawei, Generic)
 * 2. Konfigurasi Threshold & WhatsApp Notification Policy (settings.json: olt_noc_thresholds)
 * 3. NOC Alert Engine dengan Deduplication, State Transition (active -> acknowledged -> resolved),
 *    Auto-Resolve, Event Timeline (olt_system_events), dan Non-Blocking WhatsApp Cooldown + Recovery
 * 4. PON Health Scoring (berbasis parameter aktual yang tersedia saja — tanpa data palsu)
 * 5. ONU Offline Diagnosis + Mass Disruption Correlation (Possible Fiber Cut / Power Failure / LOS / Unknown)
 * 6. Capacity Planning & Infra/Mapping Topology Correlation (OLT -> PON -> ODP/ODC -> Area -> Pelanggan)
 */
const net = require('net');
const dbService = require('./dbService');
const settingsManager = require('../config/settingsManager');
const logger = require('../config/logger');

const DEFAULT_THRESHOLDS = {
    alarms_enabled: true,
    cpu_warning: 80,
    cpu_critical: 90,
    ram_warning: 85,
    ram_critical: 95,
    pon_offline_pct_warning: 5,
    pon_offline_pct_critical: 20,
    traffic_pct_warning: 75,
    traffic_pct_critical: 90,
    sfp_tx_warning: 5,
    sfp_tx_critical: 2,
    sfp_temp_warning: 60,
    sfp_temp_critical: 70,
    onu_rx_weak: -27,
    flapping_count_24h: 4,
    wa_enabled: false,
    wa_min_severity: 'critical', // 'warning' | 'critical'
    wa_cooldown_min: 15,
    wa_notify_recovery: true
};

const VENDOR_CAPABILITIES = {
    hioso: {
        vendor: 'HiOSO',
        defaultModel: 'HA7304',
        protocol: 'SNMP v2c + Telnet CLI',
        maxOnuPerPon: 64,
        ponCapacityMbps: 1250, // EPON 1.25 Gbps
        supports: {
            cpu: true,
            ram: true,
            uptime: true,
            chassisTemp: false,
            portStatus: true,
            ponRate: true,
            ponSfpDdm: true,
            ponRxPower: false, // hanya ONU RX & SFP TX
            onuOptical: true,
            onuLastOfftime: true,
            dyingGaspSnmp: false // hanya tersedia via Web/Trap
        }
    },
    zte: {
        vendor: 'ZTE',
        defaultModel: 'C300',
        protocol: 'SNMP v2c + Telnet CLI',
        maxOnuPerPon: 128,
        ponCapacityMbps: 2500, // GPON 2.5 Gbps
        supports: {
            cpu: true,
            ram: true,
            uptime: true,
            chassisTemp: true,
            portStatus: true,
            ponRate: true,
            ponSfpDdm: true,
            ponRxPower: false,
            onuOptical: true,
            onuLastOfftime: false,
            dyingGaspSnmp: true // lewat phase_state Telnet
        }
    },
    hsgq: {
        vendor: 'HSGQ',
        defaultModel: 'HSGQ-XE08',
        protocol: 'SNMP v2c + REST API',
        maxOnuPerPon: 64,
        ponCapacityMbps: 1250,
        supports: {
            cpu: true,
            ram: true,
            uptime: true,
            chassisTemp: false,
            portStatus: true,
            ponRate: true,
            ponSfpDdm: true,
            ponRxPower: false,
            onuOptical: true,
            onuLastOfftime: true,
            dyingGaspSnmp: true
        }
    },
    generic: {
        vendor: 'Generic',
        defaultModel: 'OLT',
        protocol: 'SNMP',
        maxOnuPerPon: 64,
        ponCapacityMbps: 1250,
        supports: {
            cpu: false,
            ram: false,
            uptime: true,
            chassisTemp: false,
            portStatus: true,
            ponRate: false,
            ponSfpDdm: false,
            ponRxPower: false,
            onuOptical: false,
            onuLastOfftime: false,
            dyingGaspSnmp: false
        }
    }
};

function getVendorCapabilities(brand, model) {
    const key = String(brand || '').trim().toLowerCase();
    const base = VENDOR_CAPABILITIES[key] || VENDOR_CAPABILITIES.generic;
    const isGpon = /gpon|c300|c320|ma56|ma58/i.test(String(model || ''));
    return {
        ...base,
        model: model || base.defaultModel,
        maxOnuPerPon: isGpon ? 128 : base.maxOnuPerPon,
        ponCapacityMbps: isGpon ? 2500 : base.ponCapacityMbps
    };
}

function getThresholds() {
    const saved = settingsManager.getSetting('olt_noc_thresholds', {}) || {};
    return {
        ...DEFAULT_THRESHOLDS,
        ...saved
    };
}

function saveThresholds(input = {}) {
    const cur = getThresholds();
    const num = (v, fallback, min, max) => {
        if (v === undefined || v === null || v === '') return fallback;
        const n = Number(v);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(max, Math.max(min, n));
    };
    const bool = (v, fallback) => {
        if (v === undefined || v === null) return fallback;
        return v === true || v === 'true' || v === 1 || v === '1';
    };
    const next = {
        alarms_enabled: bool(input.alarms_enabled, cur.alarms_enabled),
        cpu_warning: num(input.cpu_warning, cur.cpu_warning, 10, 99),
        cpu_critical: num(input.cpu_critical, cur.cpu_critical, 15, 100),
        ram_warning: num(input.ram_warning, cur.ram_warning, 10, 99),
        ram_critical: num(input.ram_critical, cur.ram_critical, 15, 100),
        pon_offline_pct_warning: num(input.pon_offline_pct_warning, cur.pon_offline_pct_warning, 1, 95),
        pon_offline_pct_critical: num(input.pon_offline_pct_critical, cur.pon_offline_pct_critical, 2, 100),
        traffic_pct_warning: num(input.traffic_pct_warning, cur.traffic_pct_warning, 10, 99),
        traffic_pct_critical: num(input.traffic_pct_critical, cur.traffic_pct_critical, 15, 100),
        sfp_tx_warning: num(input.sfp_tx_warning, cur.sfp_tx_warning, -10, 15),
        sfp_tx_critical: num(input.sfp_tx_critical, cur.sfp_tx_critical, -15, 10),
        sfp_temp_warning: num(input.sfp_temp_warning, cur.sfp_temp_warning, 30, 85),
        sfp_temp_critical: num(input.sfp_temp_critical, cur.sfp_temp_critical, 40, 95),
        onu_rx_weak: num(input.onu_rx_weak, cur.onu_rx_weak, -40, -15),
        flapping_count_24h: num(input.flapping_count_24h, cur.flapping_count_24h, 2, 50),
        wa_enabled: bool(input.wa_enabled, cur.wa_enabled),
        wa_min_severity: input.wa_min_severity === 'warning' ? 'warning' : (input.wa_min_severity === 'critical' ? 'critical' : cur.wa_min_severity),
        wa_cooldown_min: num(input.wa_cooldown_min, cur.wa_cooldown_min, 1, 1440),
        wa_notify_recovery: bool(input.wa_notify_recovery, cur.wa_notify_recovery)
    };
    settingsManager.setSetting('olt_noc_thresholds', next);
    return next;
}

let tablesReady = null;
function ensureTables() {
    if (tablesReady) return tablesReady;
    tablesReady = (async () => {
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS olt_alarm_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                alarm_key TEXT NOT NULL,
                olt_id INTEGER,
                olt_name TEXT,
                ip_address TEXT,
                category TEXT NOT NULL,
                alarm_type TEXT NOT NULL,
                resource_key TEXT,
                severity TEXT NOT NULL,
                title TEXT NOT NULL,
                description TEXT NOT NULL,
                cause TEXT,
                data_source TEXT,
                status TEXT NOT NULL DEFAULT 'active',
                acknowledged_by TEXT,
                acknowledged_at TEXT,
                first_detected_at TEXT NOT NULL,
                last_detected_at TEXT NOT NULL,
                resolved_at TEXT,
                wa_notified_at TEXT
            )
        `);
        await dbService.dbRun('CREATE INDEX IF NOT EXISTS idx_olt_alarm_status ON olt_alarm_events(status, severity, first_detected_at DESC)');
        await dbService.dbRun('CREATE INDEX IF NOT EXISTS idx_olt_alarm_key_status ON olt_alarm_events(alarm_key, status)');

        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS logs_db.olt_system_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                olt_id INTEGER,
                olt_name TEXT,
                event_type TEXT NOT NULL,
                severity TEXT NOT NULL DEFAULT 'info',
                resource_key TEXT,
                description TEXT NOT NULL,
                occurred_at TEXT NOT NULL
            )
        `);
        await dbService.dbRun('CREATE INDEX IF NOT EXISTS logs_db.idx_olt_sys_events_time ON olt_system_events(occurred_at DESC)');
        await dbService.dbRun('CREATE INDEX IF NOT EXISTS logs_db.idx_olt_sys_events_olt ON olt_system_events(olt_id, occurred_at DESC)');
    })().catch((err) => {
        tablesReady = null;
        throw err;
    });
    return tablesReady;
}

/**
 * Uji konektivitas TCP ringan (port 23 / 80) untuk membedakan "SNMP Timeout" vs "Device Unreachable".
 */
function probeTcpReachable(host, port = 23, timeoutMs = 1200) {
    return new Promise((resolve) => {
        if (!host) return resolve(false);
        const sock = net.createConnection({ host, port });
        const timer = setTimeout(() => { sock.destroy(); resolve(false); }, timeoutMs);
        sock.once('connect', () => { clearTimeout(timer); sock.destroy(); resolve(true); });
        sock.once('error', () => { clearTimeout(timer); sock.destroy(); resolve(false); });
    });
}

/**
 * Hitung PON Health Score (0-100) + status ('healthy'|'warning'|'critical'|'unknown')
 * HANYA dari parameter aktual yang tersedia. Tidak pernah mengarang nilai.
 */
function computePonHealth({ up, onuTotal, onuOnline, utilPct, sfp, thresholds = getThresholds() }) {
    if (up === false) {
        return { score: 0, status: 'critical', reasons: ['Port PON Link Down'] };
    }
    const reasons = [];
    let score = 100;
    let hasAnyMetric = false;

    if (onuTotal > 0) {
        hasAnyMetric = true;
        const offlinePct = ((onuTotal - onuOnline) / onuTotal) * 100;
        if (offlinePct >= thresholds.pon_offline_pct_critical) {
            score -= 45;
            reasons.push(`${offlinePct.toFixed(0)}% ONU offline (>= ${thresholds.pon_offline_pct_critical}%)`);
        } else if (offlinePct >= thresholds.pon_offline_pct_warning) {
            score -= 20;
            reasons.push(`${offlinePct.toFixed(0)}% ONU offline`);
        }
    }

    if (utilPct != null && Number.isFinite(utilPct)) {
        hasAnyMetric = true;
        if (utilPct >= thresholds.traffic_pct_critical) {
            score -= 30;
            reasons.push(`Utilisasi trafik ${utilPct.toFixed(0)}% (Critical)`);
        } else if (utilPct >= thresholds.traffic_pct_warning) {
            score -= 15;
            reasons.push(`Utilisasi trafik ${utilPct.toFixed(0)}% (Warning)`);
        }
    }

    if (sfp) {
        if (sfp.tx_dbm != null && Number.isFinite(sfp.tx_dbm)) {
            hasAnyMetric = true;
            if (sfp.tx_dbm < thresholds.sfp_tx_critical) {
                score -= 40;
                reasons.push(`SFP Tx Power rendah (${sfp.tx_dbm} dBm)`);
            } else if (sfp.tx_dbm < thresholds.sfp_tx_warning) {
                score -= 15;
                reasons.push(`SFP Tx Power mulai drop (${sfp.tx_dbm} dBm)`);
            }
        }
        if (sfp.temp_c != null && Number.isFinite(sfp.temp_c)) {
            hasAnyMetric = true;
            if (sfp.temp_c >= thresholds.sfp_temp_critical) {
                score -= 30;
                reasons.push(`SFP overheat (${sfp.temp_c}°C)`);
            } else if (sfp.temp_c >= thresholds.sfp_temp_warning) {
                score -= 10;
                reasons.push(`SFP hangat (${sfp.temp_c}°C)`);
            }
        }
    }

    if (!hasAnyMetric && up !== true) {
        return { score: null, status: 'unknown', reasons: ['Data belum tersedia'] };
    }
    score = Math.max(0, Math.min(100, Math.round(score)));
    let status = 'healthy';
    if (score < 55) status = 'critical';
    else if (score < 85) status = 'warning';
    return { score, status, reasons };
}

/**
 * Klasifikasikan kategori & estimasi penyebab ONU tanpa mengarang data.
 */
function diagnoseOnu(row, flappingCount24h = 0, thresholds = getThresholds()) {
    const isUp = ['up', 'online'].includes(String(row.status || '').toLowerCase());
    const rx = parseFloat(row.rx_power);
    const hasRx = Number.isFinite(rx) && rx < 0 && rx > -45;
    const oltReason = String(row.olt_offline_reason || '').toLowerCase();
    const stateReason = String(row.down_reason || '').toLowerCase();

    if (isUp) {
        if (flappingCount24h >= thresholds.flapping_count_24h) {
            return { category: 'flapping', estimated_cause: `Flapping (${flappingCount24h}x putus/24j)` };
        }
        if (hasRx && rx < thresholds.onu_rx_weak) {
            return { category: 'signal_weak', estimated_cause: `Redaman Lemah (${rx.toFixed(2)} dBm)` };
        }
        return { category: 'online', estimated_cause: 'Normal' };
    }

    if (stateReason === 'power_down' || oltReason.includes('dying') || oltReason.includes('power')) {
        return { category: 'dying_gasp', estimated_cause: 'Possible Power Failure (Dying Gasp)' };
    }
    if (stateReason === 'fo_cut_indicated') {
        return { category: 'los', estimated_cause: 'Possible Fiber Cut (Mass Offline PON)' };
    }
    if (stateReason === 'los' || oltReason === 'timeout' || oltReason.includes('los')) {
        return { category: 'los', estimated_cause: 'Optical Signal Loss (LOS)' };
    }
    if (flappingCount24h >= thresholds.flapping_count_24h) {
        return { category: 'flapping', estimated_cause: `Flapping (${flappingCount24h}x/24j) — Offline` };
    }
    return { category: 'unknown', estimated_cause: 'Unknown Cause' };
}

const waCooldownMap = new Map(); // alarm_key -> lastSentMs

function formatWibClock(iso) {
    try {
        return new Date(iso || Date.now()).toLocaleString('id-ID', {
            day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Jakarta'
        }).replace(/\./g, ':') + ' WIB';
    } catch (_) { return '-'; }
}

/**
 * Kirim notifikasi WhatsApp secara non-blocking dengan anti-spam cooldown.
 */
function dispatchWhatsAppAlarmAsync(alarm, { isRecovery = false, thresholds = getThresholds() } = {}) {
    if (!thresholds.wa_enabled) return;
    if (isRecovery && !thresholds.wa_notify_recovery) return;
    if (!isRecovery) {
        if (thresholds.wa_min_severity === 'critical' && alarm.severity !== 'critical') return;
        const lastMs = waCooldownMap.get(alarm.alarm_key) || 0;
        const cooldownMs = (Number(thresholds.wa_cooldown_min) || 15) * 60 * 1000;
        if (Date.now() - lastMs < cooldownMs) return;
        waCooldownMap.set(alarm.alarm_key, Date.now());
    }

    setImmediate(async () => {
        try {
            const whatsappNotifications = require('../config/whatsapp-notifications');
            const header = isRecovery
                ? `✅ *[NETWORK RECOVERY]*`
                : `${alarm.severity === 'critical' ? '🚨' : '⚠️'} *[${String(alarm.severity).toUpperCase()} NETWORK ALERT]*`;
            const text = `${header}\n\n` +
                `*Device:* ${alarm.olt_name || '-'}\n` +
                `*IP:* ${alarm.ip_address || '-'}\n` +
                (alarm.resource_key ? `*Resource:* ${alarm.resource_key}\n` : '') +
                `*Event:* ${alarm.title}\n` +
                `*Detail:* ${alarm.description}\n` +
                `*Severity:* ${String(alarm.severity).toUpperCase()}\n` +
                `*Time:* ${formatWibClock(new Date().toISOString())}\n\n` +
                `*Status:* ${isRecovery ? 'RESOLVED' : 'ACTIVE'}`;
            await whatsappNotifications.notifyAdmins(text);
        } catch (err) {
            logger.warn(`[OLT-NOC-WA] Gagal kirim alert WA (${alarm.alarm_key}): ${err.message}`);
        }
    });
}

/**
 * Evaluasi alarm dari snapshot OLT + PON + ONU saat ini:
 * - Deduplication berdasarkan `alarm_key`
 * - Auto-resolve saat kondisi kembali normal
 * - Catat event transisi ke `olt_system_events` (bukan tiap polling!)
 */
async function evaluateAlarms(oltList, ponRowsByOlt = {}, thresholds = getThresholds()) {
    await ensureTables();
    if (!thresholds.alarms_enabled) return { raised: 0, resolved: 0 };

    const nowIso = new Date().toISOString();
    const desired = new Map(); // alarm_key -> alarm spec

    for (const olt of oltList) {
        const oltId = Number(olt.id);
        // 1. OLT Connectivity / SNMP Timeout
        if (!olt.online) {
            const isSnmpOnly = olt.connection_status === 'snmp_timeout';
            const alarmType = isSnmpOnly ? 'snmp_timeout' : 'olt_unreachable';
            const key = `olt:${oltId}:connectivity`;
            desired.set(key, {
                alarm_key: key,
                olt_id: oltId,
                olt_name: olt.name,
                ip_address: olt.ip_address,
                category: 'olt',
                alarm_type: alarmType,
                resource_key: olt.ip_address,
                severity: isSnmpOnly ? 'warning' : 'critical',
                title: isSnmpOnly ? 'SNMP Timeout (Device Reachable)' : 'OLT Unreachable',
                description: isSnmpOnly
                    ? `SNMP pada ${olt.name} (${olt.ip_address}) tidak merespons, namun port TCP perangkat masih terjangkau.`
                    : `Perangkat ${olt.name} (${olt.ip_address}) tidak dapat dijangkau via SNMP maupun TCP.`,
                cause: olt.error || 'Timeout koneksi perangkat',
                data_source: 'SNMP/TCP Probe'
            });
            continue; // jangan raise alarm CPU/RAM/PON palsu saat OLT unreachable
        }

        // 2. High CPU
        if (olt.cpu_percent != null && olt.cpu_percent >= thresholds.cpu_warning) {
            const crit = olt.cpu_percent >= thresholds.cpu_critical;
            const key = `olt:${oltId}:high_cpu`;
            desired.set(key, {
                alarm_key: key,
                olt_id: oltId,
                olt_name: olt.name,
                ip_address: olt.ip_address,
                category: 'olt',
                alarm_type: 'high_cpu',
                resource_key: 'CPU',
                severity: crit ? 'critical' : 'warning',
                title: `High CPU Usage (${olt.cpu_percent}%)`,
                description: `Penggunaan CPU ${olt.name} mencapai ${olt.cpu_percent}% (batas ${crit ? thresholds.cpu_critical : thresholds.cpu_warning}%).`,
                cause: 'Beban prosesor OLT tinggi',
                data_source: 'SNMP HOST-RESOURCES'
            });
        }

        // 3. High RAM
        if (olt.ram_percent != null && olt.ram_percent >= thresholds.ram_warning) {
            const crit = olt.ram_percent >= thresholds.ram_critical;
            const key = `olt:${oltId}:high_ram`;
            desired.set(key, {
                alarm_key: key,
                olt_id: oltId,
                olt_name: olt.name,
                ip_address: olt.ip_address,
                category: 'olt',
                alarm_type: 'high_ram',
                resource_key: 'RAM',
                severity: crit ? 'critical' : 'warning',
                title: `High RAM Usage (${olt.ram_percent}%)`,
                description: `Memori ${olt.name} terpakai ${olt.ram_percent}% (${olt.ram_used_mb || '-'} / ${olt.ram_total_mb || '-'} MB).`,
                cause: 'Penggunaan memori DRAM tinggi',
                data_source: 'SNMP HOST-RESOURCES'
            });
        }

        // 4. PON Alarms
        const pons = ponRowsByOlt[oltId] || [];
        for (const pon of pons) {
            if (pon.up === false && pon.onu_total > 0) {
                const key = `pon:${oltId}:${pon.pon_id}:down`;
                desired.set(key, {
                    alarm_key: key,
                    olt_id: oltId,
                    olt_name: olt.name,
                    ip_address: olt.ip_address,
                    category: 'pon',
                    alarm_type: 'pon_down',
                    resource_key: `PON ${pon.pon_id}`,
                    severity: 'critical',
                    title: `PON ${pon.pon_id} Link Down`,
                    description: `Port PON ${pon.pon_id} pada ${olt.name} berstatus DOWN (${pon.onu_total} ONU terdaftar).`,
                    cause: 'Port PON mati / modul SFP lepas / gangguan jalur utama',
                    data_source: 'SNMP IF-MIB'
                });
            }

            if (pon.util_pct != null && pon.util_pct >= thresholds.traffic_pct_warning) {
                const crit = pon.util_pct >= thresholds.traffic_pct_critical;
                const key = `pon:${oltId}:${pon.pon_id}:high_traffic`;
                desired.set(key, {
                    alarm_key: key,
                    olt_id: oltId,
                    olt_name: olt.name,
                    ip_address: olt.ip_address,
                    category: 'pon',
                    alarm_type: 'pon_traffic_high',
                    resource_key: `PON ${pon.pon_id}`,
                    severity: crit ? 'critical' : 'warning',
                    title: `PON ${pon.pon_id} Traffic High (${pon.util_pct.toFixed(0)}%)`,
                    description: `Downstream PON ${pon.pon_id} mencapai ${pon.downstream_mbps} Mbps (${pon.util_pct.toFixed(1)}% kapasitas).`,
                    cause: 'Beban trafik mendekati batas kapasitas PON',
                    data_source: 'SNMP IF-MIB 64-bit'
                });
            }

            if (pon.sfp) {
                if (pon.sfp.tx_dbm != null && pon.sfp.tx_dbm < thresholds.sfp_tx_warning) {
                    const crit = pon.sfp.tx_dbm < thresholds.sfp_tx_critical;
                    const key = `pon:${oltId}:${pon.pon_id}:sfp_tx`;
                    desired.set(key, {
                        alarm_key: key,
                        olt_id: oltId,
                        olt_name: olt.name,
                        ip_address: olt.ip_address,
                        category: 'pon',
                        alarm_type: 'pon_optical_warning',
                        resource_key: `PON ${pon.pon_id} SFP`,
                        severity: crit ? 'critical' : 'warning',
                        title: `SFP Tx Power Drop (${pon.sfp.tx_dbm} dBm)`,
                        description: `Modul SFP PON ${pon.pon_id} di ${olt.name} melaporkan Tx ${pon.sfp.tx_dbm} dBm (suhu ${pon.sfp.temp_c ?? '-'}°C).`,
                        cause: 'Laser modul SFP melemah / perlu pengecekan fisik SFP',
                        data_source: 'SNMP PON SFP DDM'
                    });
                }
                if (pon.sfp.temp_c != null && pon.sfp.temp_c >= thresholds.sfp_temp_warning) {
                    const crit = pon.sfp.temp_c >= thresholds.sfp_temp_critical;
                    const key = `pon:${oltId}:${pon.pon_id}:sfp_temp`;
                    desired.set(key, {
                        alarm_key: key,
                        olt_id: oltId,
                        olt_name: olt.name,
                        ip_address: olt.ip_address,
                        category: 'pon',
                        alarm_type: 'high_temperature',
                        resource_key: `PON ${pon.pon_id} SFP`,
                        severity: crit ? 'critical' : 'warning',
                        title: `SFP Temperature High (${pon.sfp.temp_c}°C)`,
                        description: `Suhu modul SFP PON ${pon.pon_id} di ${olt.name} mencapai ${pon.sfp.temp_c}°C.`,
                        cause: 'Pendinginan / sirkulasi udara rak OLT kurang optimal',
                        data_source: 'SNMP PON SFP DDM'
                    });
                }
            }

            if (pon.onu_total >= 3 && pon.offline_pct >= thresholds.pon_offline_pct_warning) {
                const crit = pon.offline_pct >= thresholds.pon_offline_pct_critical;
                const key = `pon:${oltId}:${pon.pon_id}:mass_offline`;
                desired.set(key, {
                    alarm_key: key,
                    olt_id: oltId,
                    olt_name: olt.name,
                    ip_address: olt.ip_address,
                    category: 'pon',
                    alarm_type: 'pon_abnormal_offline',
                    resource_key: `PON ${pon.pon_id}`,
                    severity: crit ? 'critical' : 'warning',
                    title: crit ? `Possible Mass Disruption — PON ${pon.pon_id}` : `ONU Offline Meningkat — PON ${pon.pon_id}`,
                    description: `${pon.onu_offline} dari ${pon.onu_total} ONU (${pon.offline_pct.toFixed(0)}%) pada PON ${pon.pon_id} berstatus offline.`,
                    cause: pon.dying_gasp_count > pon.onu_offline / 2 ? 'Possible Power Failure (mayoritas Dying Gasp)' : 'Possible Fiber Cut / Optical Signal Loss',
                    data_source: 'SNMP + ONU State Correlation'
                });
            }
        }
    }

    // Bandingkan dengan alarm aktif/acknowledged yang ada di DB
    const openRows = await dbService.dbAll("SELECT * FROM olt_alarm_events WHERE status IN ('active', 'acknowledged')");
    const openByKey = new Map(openRows.map((r) => [r.alarm_key, r]));

    let raised = 0;
    let resolved = 0;
    const toNotifyNew = [];
    const toNotifyResolved = [];

    await dbService.dbTransaction(async (db) => {
        for (const [key, spec] of desired.entries()) {
            const existing = openByKey.get(key);
            if (!existing) {
                await db.run(`
                    INSERT INTO olt_alarm_events
                        (alarm_key, olt_id, olt_name, ip_address, category, alarm_type, resource_key, severity, title, description, cause, data_source, status, first_detected_at, last_detected_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
                `, [
                    spec.alarm_key, spec.olt_id, spec.olt_name, spec.ip_address, spec.category,
                    spec.alarm_type, spec.resource_key, spec.severity, spec.title, spec.description,
                    spec.cause, spec.data_source, nowIso, nowIso
                ]);
                await db.run(`
                    INSERT INTO olt_system_events (olt_id, olt_name, event_type, severity, resource_key, description, occurred_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                `, [spec.olt_id, spec.olt_name, spec.alarm_type, spec.severity, spec.resource_key, `${spec.title} — ${spec.description}`, nowIso]);
                raised++;
                toNotifyNew.push(spec);
            } else {
                await db.run(`
                    UPDATE olt_alarm_events
                    SET severity = ?, title = ?, description = ?, cause = ?, last_detected_at = ?
                    WHERE id = ?
                `, [spec.severity, spec.title, spec.description, spec.cause, nowIso, existing.id]);
            }
        }

        // Auto-resolve alarm yang kondisinya sudah kembali normal
        for (const row of openRows) {
            if (!desired.has(row.alarm_key)) {
                await db.run("UPDATE olt_alarm_events SET status = 'resolved', resolved_at = ? WHERE id = ?", [nowIso, row.id]);
                await db.run(`
                    INSERT INTO olt_system_events (olt_id, olt_name, event_type, severity, resource_key, description, occurred_at)
                    VALUES (?, ?, ?, 'info', ?, ?, ?)
                `, [row.olt_id, row.olt_name, `${row.alarm_type}_resolved`, row.resource_key, `Pulih: ${row.title}`, nowIso]);
                resolved++;
                toNotifyResolved.push(row);
            }
        }
    });

    for (const a of toNotifyNew) dispatchWhatsAppAlarmAsync(a, { isRecovery: false, thresholds });
    for (const a of toNotifyResolved) dispatchWhatsAppAlarmAsync(a, { isRecovery: true, thresholds });

    return { raised, resolved };
}

async function acknowledgeAlarm(alarmId, actor = 'admin') {
    await ensureTables();
    const nowIso = new Date().toISOString();
    await dbService.dbRun(
        "UPDATE olt_alarm_events SET status = 'acknowledged', acknowledged_by = ?, acknowledged_at = ? WHERE id = ? AND status = 'active'",
        [actor, nowIso, alarmId]
    );
    return true;
}

async function listAlarms({ status = 'open', severity = '', oltId = '', category = '', search = '', limit = 100 } = {}) {
    await ensureTables();
    const conds = [];
    const params = [];

    if (status === 'open') conds.push("status IN ('active', 'acknowledged')");
    else if (status && status !== 'all') { conds.push('status = ?'); params.push(status); }

    if (severity) { conds.push('severity = ?'); params.push(severity); }
    if (oltId && /^\d+$/.test(String(oltId))) { conds.push('olt_id = ?'); params.push(Number(oltId)); }
    if (category) { conds.push('category = ?'); params.push(category); }
    if (search) {
        const q = `%${String(search).trim()}%`;
        conds.push('(title LIKE ? OR description LIKE ? OR olt_name LIKE ? OR resource_key LIKE ? OR ip_address LIKE ?)');
        params.push(q, q, q, q, q);
    }

    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const rows = await dbService.dbAll(
        `SELECT * FROM olt_alarm_events ${where} ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END, CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, last_detected_at DESC LIMIT ?`,
        [...params, Math.min(250, Number(limit) || 100)]
    );
    return rows;
}

async function listEvents({ oltId = '', eventType = '', severity = '', search = '', dateFrom = '', dateTo = '', page = 1, limit = 50 } = {}) {
    await ensureTables();
    const conds = [];
    const params = [];

    if (oltId && /^\d+$/.test(String(oltId))) { conds.push('olt_id = ?'); params.push(Number(oltId)); }
    if (eventType) { conds.push('event_type = ?'); params.push(eventType); }
    if (severity) { conds.push('severity = ?'); params.push(severity); }
    if (dateFrom) { conds.push('occurred_at >= ?'); params.push(`${dateFrom}T00:00:00.000Z`); }
    if (dateTo) { conds.push('occurred_at <= ?'); params.push(`${dateTo}T23:59:59.999Z`); }
    if (search) {
        const q = `%${String(search).trim()}%`;
        conds.push('(description LIKE ? OR olt_name LIKE ? OR resource_key LIKE ? OR event_type LIKE ?)');
        params.push(q, q, q, q);
    }

    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const pageNum = Math.max(1, Number(page) || 1);
    const lim = Math.min(200, Math.max(10, Number(limit) || 50));
    const offset = (pageNum - 1) * lim;

    const [totalRow, rows] = await Promise.all([
        dbService.dbGet(`SELECT COUNT(*) AS n FROM olt_system_events ${where}`, params),
        dbService.dbAll(`SELECT * FROM olt_system_events ${where} ORDER BY occurred_at DESC LIMIT ? OFFSET ?`, [...params, lim, offset])
    ]);

    return { total: Number(totalRow?.n || 0), page: pageNum, limit: lim, data: rows };
}

/**
 * Bangun analisis Diagnosis ONU, Gangguan Massal per PON, Capacity Planning, dan Topology Impact
 * langsung dari tabel existing (olt_onus, olt_onu_state, olt_onu_events, customers, odps, cable_routes, coverage_areas).
 */
async function buildNocAnalysis(oltStatsList, thresholds = getThresholds()) {
    await ensureTables();
    const since24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

    const [onuRows, flapRows, pollRows] = await Promise.all([
        dbService.dbAll(`
            SELECT o.olt_id, o.onu_index, o.name, o.custom_name, o.sn, o.mac, o.status, o.rx_power, o.tx_power,
                   o.olt_last_online, o.olt_last_offline, o.olt_offline_reason, o.offline_count, o.customer_id,
                   st.down_reason, st.down_evidence, st.status_since, st.last_disconnect_at, st.last_valid_rx, st.pon_port,
                   c.name AS customer_name, c.pppoe_username, c.odp_id AS cust_odp_id,
                   COALESCE(odp_c.id, odp_cr.id) AS odp_id,
                   COALESCE(odp_c.name, odp_cr.name) AS odp_name,
                   COALESCE(odp_c.code, odp_cr.code) AS odp_code,
                   COALESCE(ca_c.name, ca_cr.name) AS area_name
            FROM olt_onus o
            LEFT JOIN olt_onu_state st ON st.olt_id = o.olt_id AND st.onu_index = o.onu_index
            LEFT JOIN customers c ON c.id = o.customer_id
            LEFT JOIN odps odp_c ON odp_c.id = c.odp_id
            LEFT JOIN cable_routes cr ON cr.customer_id = c.id
            LEFT JOIN odps odp_cr ON odp_cr.id = cr.odp_id
            LEFT JOIN coverage_areas ca_c ON ca_c.id = odp_c.coverage_area_id
            LEFT JOIN coverage_areas ca_cr ON ca_cr.id = odp_cr.coverage_area_id
            GROUP BY o.olt_id, o.onu_index
        `),
        dbService.dbAll(
            "SELECT olt_id, onu_index, COUNT(*) AS cnt FROM olt_onu_events WHERE event_type = 'onu_offline' AND occurred_at >= ? GROUP BY olt_id, onu_index",
            [since24h]
        ).catch(() => []),
        dbService.dbAll('SELECT * FROM olt_poll_status').catch(() => [])
    ]);

    const flapMap = new Map(flapRows.map((r) => [`${r.olt_id}:${r.onu_index}`, Number(r.cnt || 0)]));
    const pollByOlt = new Map(pollRows.map((r) => [Number(r.olt_id), r]));
    const oltNameById = new Map(oltStatsList.map((o) => [Number(o.id), o.name]));

    const counts = {
        total: 0, online: 0, offline: 0, los: 0, dying_gasp: 0, signal_weak: 0, flapping: 0, unknown: 0
    };
    const ponAgg = new Map(); // `${olt_id}:${ponId}` -> stats
    const topologyByOdp = new Map(); // odp_id -> stats
    const diagnosisRows = [];

    for (const r of onuRows) {
        counts.total++;
        const ponId = r.pon_port || (String(r.onu_index || '').includes(':') ? String(r.onu_index).split(':')[0] : '-');
        const flapCnt = flapMap.get(`${r.olt_id}:${r.onu_index}`) || 0;
        const diag = diagnoseOnu(r, flapCnt, thresholds);
        const isUp = ['up', 'online'].includes(String(r.status || '').toLowerCase());

        if (isUp) counts.online++;
        else counts.offline++;
        if (diag.category === 'los') counts.los++;
        else if (diag.category === 'dying_gasp') counts.dying_gasp++;
        else if (diag.category === 'signal_weak') counts.signal_weak++;
        else if (diag.category === 'flapping') counts.flapping++;
        else if (diag.category === 'unknown') counts.unknown++;

        const ponKey = `${r.olt_id}:${ponId}`;
        if (!ponAgg.has(ponKey)) {
            ponAgg.set(ponKey, {
                olt_id: Number(r.olt_id),
                olt_name: oltNameById.get(Number(r.olt_id)) || `OLT #${r.olt_id}`,
                pon_id: ponId,
                onu_total: 0, onu_online: 0, onu_offline: 0,
                los_count: 0, dying_gasp_count: 0, weak_count: 0,
                rx_sum: 0, rx_cnt: 0,
                odps: new Map(),
                areas: new Set(),
                offline_customers: [],
                first_offline_at: null
            });
        }
        const pa = ponAgg.get(ponKey);
        pa.onu_total++;
        if (isUp) pa.onu_online++;
        else {
            pa.onu_offline++;
            if (diag.category === 'los') pa.los_count++;
            if (diag.category === 'dying_gasp') pa.dying_gasp_count++;
            if (r.customer_name) pa.offline_customers.push(r.customer_name);
            const offAt = r.last_disconnect_at || r.status_since;
            if (offAt && (!pa.first_offline_at || offAt < pa.first_offline_at)) pa.first_offline_at = offAt;
        }
        if (diag.category === 'signal_weak') pa.weak_count++;
        const rxNum = parseFloat(r.rx_power);
        if (isUp && Number.isFinite(rxNum) && rxNum < 0 && rxNum > -45) {
            pa.rx_sum += rxNum;
            pa.rx_cnt++;
        }

        if (r.odp_id) {
            const oKey = Number(r.odp_id);
            if (!pa.odps.has(oKey)) pa.odps.set(oKey, { id: oKey, name: r.odp_name || r.odp_code, total: 0, offline: 0 });
            const po = pa.odps.get(oKey);
            po.total++;
            if (!isUp) po.offline++;

            if (!topologyByOdp.has(oKey)) {
                topologyByOdp.set(oKey, {
                    odp_id: oKey,
                    odp_name: r.odp_name || r.odp_code,
                    area_name: r.area_name || '-',
                    olt_name: oltNameById.get(Number(r.olt_id)) || `OLT #${r.olt_id}`,
                    pon_id: ponId,
                    total_onu: 0,
                    online_onu: 0,
                    offline_onu: 0,
                    affected_customers: []
                });
            }
            const to = topologyByOdp.get(oKey);
            to.total_onu++;
            if (isUp) to.online_onu++;
            else {
                to.offline_onu++;
                if (r.customer_name) to.affected_customers.push(r.customer_name);
            }
        }
        if (r.area_name) pa.areas.add(r.area_name);

        // Masukkan ONU bermasalah (offline, weak, flapping) ke tabel diagnosis
        if (!isUp || diag.category === 'signal_weak' || diag.category === 'flapping') {
            diagnosisRows.push({
                olt_id: Number(r.olt_id),
                olt_name: oltNameById.get(Number(r.olt_id)) || `OLT #${r.olt_id}`,
                onu_index: r.onu_index,
                pon_id: ponId,
                onu_name: r.custom_name || (r.name && r.name !== 'Unknown' ? r.name : null) || r.customer_name || 'Belum diberi nama',
                customer_name: r.customer_name || null,
                pppoe_username: r.pppoe_username || null,
                sn: r.sn || r.mac || '-',
                status: isUp ? 'Online' : 'Offline',
                category: diag.category,
                estimated_cause: diag.estimated_cause,
                last_online: r.olt_last_online || null,
                last_offline: r.olt_last_offline || r.last_disconnect_at || null,
                last_rx: Number.isFinite(rxNum) ? rxNum.toFixed(2) : (r.last_valid_rx != null ? Number(r.last_valid_rx).toFixed(2) : null),
                last_change: r.status_since || r.last_disconnect_at || null,
                odp_name: r.odp_name || null,
                area_name: r.area_name || null,
                flap_24h: flapCnt
            });
        }
    }

    // Gabungkan PON Health per OLT dengan live port SNMP + Capacity Planning
    const ponRowsByOlt = {};
    const massDisruptions = [];
    const capacityPons = [];
    let totalPonActive = 0;

    for (const olt of oltStatsList) {
        const oltId = Number(olt.id);
        const cap = getVendorCapabilities(olt.brand, olt.model);
        const livePorts = Array.isArray(olt.ports) ? olt.ports.filter((p) => p.kind === 'pon') : [];
        const ponList = [];

        for (const p of livePorts) {
            const ponId = p.name.replace(/^Pon-Nni/i, '0/').replace(/^gpon_/i, '');
            if (p.up) totalPonActive++;
            const pa = ponAgg.get(`${oltId}:${ponId}`);
            const onuTotal = pa ? pa.onu_total : 0;
            const onuOnline = pa ? pa.onu_online : 0;
            const onuOffline = pa ? pa.onu_offline : 0;
            const onlinePct = onuTotal > 0 ? Number(((onuOnline / onuTotal) * 100).toFixed(1)) : null;
            const offlinePct = onuTotal > 0 ? Number(((onuOffline / onuTotal) * 100).toFixed(1)) : 0;
            const utilPct = p.downstream_mbps != null ? Number(((p.downstream_mbps / cap.ponCapacityMbps) * 100).toFixed(1)) : null;
            const portUtilPct = Number(((onuTotal / cap.maxOnuPerPon) * 100).toFixed(1));

            const health = computePonHealth({ up: p.up, onuTotal, onuOnline, utilPct, sfp: p.sfp, thresholds });

            const row = {
                olt_id: oltId,
                olt_name: olt.name,
                pon_id: ponId,
                port_name: p.name,
                up: p.up,
                onu_total: onuTotal,
                onu_online: onuOnline,
                onu_offline: onuOffline,
                online_pct: onlinePct,
                offline_pct: offlinePct,
                los_count: pa ? pa.los_count : 0,
                dying_gasp_count: pa ? pa.dying_gasp_count : 0,
                weak_count: pa ? pa.weak_count : 0,
                avg_onu_rx: pa && pa.rx_cnt > 0 ? Number((pa.rx_sum / pa.rx_cnt).toFixed(2)) : null,
                upstream_mbps: p.upstream_mbps,
                downstream_mbps: p.downstream_mbps,
                util_pct: utilPct,
                max_onu_capacity: cap.maxOnuPerPon,
                port_util_pct: portUtilPct,
                pon_capacity_mbps: cap.ponCapacityMbps,
                sfp: p.sfp || null,
                health_score: health.score,
                health_status: health.status,
                health_reasons: health.reasons,
                odps: pa ? [...pa.odps.values()] : [],
                areas: pa ? [...pa.areas] : []
            };
            ponList.push(row);
            capacityPons.push(row);

            // Deteksi gangguan massal per PON (korelasi data aktual, tanpa klaim pasti)
            if (onuTotal >= 3 && onuOffline >= 3 && offlinePct >= thresholds.pon_offline_pct_critical) {
                const isPower = (pa && pa.dying_gasp_count > onuOffline / 2);
                massDisruptions.push({
                    olt_id: oltId,
                    olt_name: olt.name,
                    pon_id: ponId,
                    title: isPower ? `Possible Power Failure — PON ${ponId}` : `Possible Mass Fiber Disruption — PON ${ponId}`,
                    indication: isPower ? 'Possible Power Failure' : 'Possible Fiber Cut',
                    affected_onus: onuOffline,
                    total_onus: onuTotal,
                    affected_pct: offlinePct,
                    first_detected_at: pa ? pa.first_offline_at : null,
                    odps: pa ? [...pa.odps.values()].filter(o => o.offline > 0) : [],
                    areas: pa ? [...pa.areas] : [],
                    affected_customers: pa ? pa.offline_customers.slice(0, 10) : []
                });
            }
        }
        ponRowsByOlt[oltId] = ponList;
    }

    // Sort diagnosis: offline/los dulu, lalu dying_gasp, flapping, weak
    const catOrder = { los: 0, unknown: 1, dying_gasp: 2, flapping: 3, signal_weak: 4 };
    diagnosisRows.sort((a, b) => (catOrder[a.category] ?? 9) - (catOrder[b.category] ?? 9));

    // Topology overview: prioritaskan ODP yang punya gangguan
    const topologyOdps = [...topologyByOdp.values()]
        .sort((a, b) => b.offline_onu - a.offline_onu || b.total_onu - a.total_onu);

    // Capacity planning summary
    const nearCapacityPons = capacityPons
        .filter((p) => p.port_util_pct >= 75 || (p.util_pct != null && p.util_pct >= thresholds.traffic_pct_warning))
        .sort((a, b) => Math.max(b.port_util_pct, b.util_pct || 0) - Math.max(a.port_util_pct, a.util_pct || 0));

    return {
        counts,
        totalPonActive,
        ponRowsByOlt,
        massDisruptions,
        diagnosisRows: diagnosisRows.slice(0, 150),
        topologyOdps: topologyOdps.slice(0, 60),
        capacity: {
            total_pon: capacityPons.length,
            total_onu_registered: counts.total,
            total_onu_online: counts.online,
            near_capacity_pons: nearCapacityPons,
            pons: capacityPons
        },
        pollByOlt
    };
}

module.exports = {
    DEFAULT_THRESHOLDS,
    getVendorCapabilities,
    getThresholds,
    saveThresholds,
    ensureTables,
    probeTcpReachable,
    computePonHealth,
    diagnoseOnu,
    evaluateAlarms,
    acknowledgeAlarm,
    listAlarms,
    listEvents,
    buildNocAnalysis
};
