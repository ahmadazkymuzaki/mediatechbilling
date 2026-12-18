const express = require('express');
const router = express.Router();
const oltService = require('../services/oltService');
const zteService = require('../services/zteService');
const hiosoSnmpService = require('../services/hiosoSnmpService');
const { createProxyMiddleware } = require('http-proxy-middleware');
const { adminAuth } = require('./adminAuth');
const logger = require('../config/logger');

const { getSetting, getBooleanSetting, parseStrictBoolean, setSetting, clearSettingsCache } = require('../config/settingsManager');

// GET all OLTs - Render View
router.get('/olt', async (req, res) => {
    try {
        const olts = await oltService.getAllOlts();
        const syncEnabled = getBooleanSetting('olt.sync_enabled', true);
        res.render('admin/network/olt/index', {
            title: 'Manajemen OLT',
            olts,
            syncEnabled,
            page: 'olt_management'
        });
    } catch (error) {
        logger.error('[OLT] Error fetching OLTs:', error);
        res.status(500).send('Terjadi kesalahan pada server');
    }
});

// GET Dedicated OLT Monitoring Dashboard (Live SNMP Stats & PON Traffic Rate)
router.get('/olt/dashboard', async (req, res) => {
    try {
        res.render('admin/network/olt/dashboard', {
            title: 'Dashboard OLT',
            page: 'olt_dashboard'
        });
    } catch (error) {
        logger.error('[OLT] Error rendering OLT dashboard:', error);
        res.status(500).send('Terjadi kesalahan pada server');
    }
});

// GET OLT Detail (ONU List) - Render View
router.get('/olt/view/:id', async (req, res) => {
    try {
        const oltId = req.params.id;
        const olt = await oltService.getOltById(oltId);
        if (!olt) return res.status(404).send('OLT not found');

        const tablePorts = await oltService.getUniquePortsByOlt(oltId);
        const portAliases = await oltService.getPortAliases(oltId);
        const stats = await oltService.getOltStats(oltId);

        res.render('admin/network/olt/detail', {
            title: `Detail ONU - ${olt.name}`,
            olt,
            cachedOnus: [], // Gunakan array kosong karena data akan di-load via AJAX
            tablePorts,
            portAliases,
            stats,
            page: 'olt_management'
        });
    } catch (error) {
        logger.error('[OLT] Error fetching OLT detail:', error);
        res.status(500).send('Terjadi kesalahan pada server');
    }
});

// GET Single OLT ONU List - Server-side AJAX
router.get('/olt/api/view/:oltId', async (req, res) => {
    try {
        const oltId = req.params.oltId;
        const draw = parseInt(req.query.draw) || 1;
        const start = parseInt(req.query.start) || 0;
        const length = parseInt(req.query.length) || 25;
        
        let search = '';
        if (req.query.customSearch) {
            search = req.query.customSearch;
        } else if (req.query.search) {
            if (typeof req.query.search === 'object') {
                search = req.query.search.value || '';
            } else if (typeof req.query.search === 'string') {
                search = req.query.search;
            }
        }
        if (!search && req.query['search[value]']) {
            search = req.query['search[value]'];
        }
        
        // Custom column-specific filters
        const ponFilter = req.query.ponFilter || '';
        const snFilter = req.query.snFilter || '';
        const nameFilter = req.query.nameFilter || '';
        const customerFilter = req.query.customerFilter || '';
        const statusFilter = req.query.statusFilter || '';
        const rxFilter = req.query.rxFilter || '';
        const reasonFilter = req.query.reasonFilter || '';

        // Detect sorting column
        let orderColumn = '';
        let orderDir = 'ASC';
        let colIndex = null;
        let dirVal = 'ASC';

        if (req.query.order) {
            if (Array.isArray(req.query.order) && req.query.order[0]) {
                colIndex = parseInt(req.query.order[0].column);
                dirVal = req.query.order[0].dir;
            } else if (typeof req.query.order === 'object') {
                const firstKey = Object.keys(req.query.order)[0];
                if (firstKey !== undefined && req.query.order[firstKey]) {
                    colIndex = parseInt(req.query.order[firstKey].column);
                    dirVal = req.query.order[firstKey].dir;
                }
            }
        }
        
        if ((colIndex === null || isNaN(colIndex)) && req.query['order[0][column]'] !== undefined) {
            colIndex = parseInt(req.query['order[0][column]']);
            dirVal = req.query['order[0][dir]'];
        }

        if (colIndex !== null && !isNaN(colIndex)) {
            const cols = ['onu_index', 'sn', 'name', 'customer', 'status', 'rx_power'];
            orderColumn = cols[colIndex] || '';
            orderDir = (dirVal && String(dirVal).toUpperCase() === 'DESC') ? 'DESC' : 'ASC';
        }

        const dbService = require('../services/dbService');
        const [recordsTotal, recordsFiltered, onus, onlineCount] = await Promise.all([
            oltService.countAllOnusByOlt(oltId),
            oltService.countFilteredOnusByOlt(oltId, { search, ponFilter, snFilter, nameFilter, customerFilter, statusFilter, rxFilter, reasonFilter }),
            oltService.getOnusByOltPaginated(oltId, { start, length, search, ponFilter, snFilter, nameFilter, customerFilter, statusFilter, rxFilter, reasonFilter, orderColumn, orderDir }),
            dbService.dbGet("SELECT COUNT(*) as count FROM olt_onus WHERE olt_id = ? AND LOWER(status) IN ('up', 'online')", [oltId]).then(r => r.count || 0)
        ]);

        res.json({
            draw,
            recordsTotal,
            recordsFiltered,
            data: onus,
            onlineCount
        });
    } catch (error) {
        logger.error(`[OLT] API Error fetching OLT ${req.params.oltId} ONU list:`, error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET OLT Embedded (Iframe View) - Render View
router.get('/olt/embedded/:id', async (req, res) => {
    try {
        const olt = await oltService.getOltById(req.params.id);
        if (!olt) return res.status(404).send('OLT not found');

        res.render('admin/network/olt/embedded', {
            title: `Web Management - ${olt.name}`,
            olt,
            page: 'olt_management'
        });
    } catch (error) {
        logger.error('[OLT] Error loading embedded OLT view:', error);
        res.status(500).send('Terjadi kesalahan pada server');
    }
});

// GET Global ONU List - Searchable (Render View)
router.get('/olt/all-onus', async (req, res) => {
    try {
        const dbService = require('../services/dbService');
        const totalOnus = await oltService.countAllOnusGlobal();
        const onlineCount = await dbService.dbGet("SELECT COUNT(*) as count FROM olt_onus WHERE LOWER(status) IN ('up', 'online')").then(r => r.count || 0);
        const badSignalCount = await dbService.dbGet("SELECT COUNT(*) as count FROM olt_onus WHERE CAST(rx_power AS REAL) < -27 AND rx_power != 'N/A'").then(r => r.count || 0);
        const offlineCount = totalOnus - onlineCount;

        res.render('admin/network/olt/all-onus', {
            title: 'Daftar Semua ONU',
            allOnus: [], // Fallback array kosong, data akan di-load via AJAX
            stats: {
                total: totalOnus,
                online: onlineCount,
                offline: offlineCount,
                badSignal: badSignalCount
            },
            page: 'olt_all_onus'
        });
    } catch (error) {
        logger.error('[OLT] Error fetching global ONU list:', error);
        res.status(500).send('Terjadi kesalahan pada server');
    }
});

// GET Global ONU List - Server-side AJAX
router.get('/olt/api/all-onus', async (req, res) => {
    try {
        const draw = parseInt(req.query.draw) || 1;
        const start = parseInt(req.query.start) || 0;
        const length = parseInt(req.query.length) || 25;
        // Express 5 memakai parser query 'simple': kunci DataTables tetap datar (search[value], order[0][column])
        const search = String(req.query['search[value]'] || '');
        
        // Filter tambahan custom
        const statusFilter = req.query.statusFilter || '';
        const signalFilter = req.query.signalFilter || '';
        const reasonFilter = req.query.reasonFilter || '';

        // Deteksi kolom sorting
        let orderColumn = '';
        let orderDir = 'ASC';
        if (req.query['order[0][column]'] !== undefined) {
            const cols = ['customer_name', 'sn', 'status', 'rx_power', 'onu_index'];
            orderColumn = cols[parseInt(req.query['order[0][column]'])] || '';
            orderDir = String(req.query['order[0][dir]'] || 'ASC');
        }

        const [recordsTotal, recordsFiltered, onus] = await Promise.all([
            oltService.countAllOnusGlobal(),
            oltService.countFilteredOnusGlobal({ search, statusFilter, signalFilter, reasonFilter }),
            oltService.getOnusGlobalPaginated({ start, length, search, statusFilter, signalFilter, reasonFilter, orderColumn, orderDir })
        ]);

        res.json({
            draw,
            recordsTotal,
            recordsFiltered,
            data: onus
        });
    } catch (error) {
        logger.error('[OLT] API Error fetching global ONU list:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET: Riwayat event ONU/PON (offline, online, indikasi FO cut) — read-only
router.get('/olt/api/events', async (req, res) => {
    try {
        await require('../services/oltOnuStateService').ensureTables();
        const dbService = require('../services/dbService');
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 200);
        const offset = Math.max(parseInt(req.query.offset) || 0, 0);
        const where = [];
        const params = [];
        if (req.query.olt_id) { where.push('e.olt_id = ?'); params.push(parseInt(req.query.olt_id)); }
        const allowedTypes = ['onu_offline', 'onu_online'];
        if (req.query.type && allowedTypes.includes(req.query.type)) { where.push('e.event_type = ?'); params.push(req.query.type); }
        const allowedReasons = ['power_down', 'los', 'fo_cut_indicated', 'unknown'];
        if (req.query.reason && allowedReasons.includes(req.query.reason)) { where.push('e.reason = ?'); params.push(req.query.reason); }
        const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
        const rows = await dbService.dbAll(`
            SELECT e.*, lt.name AS olt_name, c.name AS customer_name, c.username AS customer_username
            FROM olt_onu_events e
            LEFT JOIN olts lt ON lt.id = e.olt_id
            LEFT JOIN customers c ON c.id = e.customer_id
            ${whereSql}
            ORDER BY e.occurred_at DESC, e.id DESC
            LIMIT ? OFFSET ?`, [...params, limit, offset]);
        const total = await dbService.dbGet(`SELECT COUNT(*) AS n FROM olt_onu_events e ${whereSql}`, params);
        res.json({ success: true, data: rows, total: total ? total.n : 0 });
    } catch (error) {
        logger.error('[OLT] API Error fetching ONU events:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET: Ringkasan per PON port + status polling OLT (read-only)
router.get('/olt/api/pon-status/:oltId', async (req, res) => {
    try {
        await require('../services/oltOnuStateService').ensureTables();
        const dbService = require('../services/dbService');
        const oltId = parseInt(req.params.oltId);
        if (!oltId) return res.status(400).json({ success: false, message: 'OLT tidak valid' });
        const ports = await dbService.dbAll(`
            SELECT COALESCE(s.pon_port, 'N/A') AS pon_port,
                   COUNT(*) AS total,
                   SUM(CASE WHEN LOWER(o.status) IN ('up','online') THEN 1 ELSE 0 END) AS online,
                   SUM(CASE WHEN LOWER(o.status) NOT IN ('up','online') THEN 1 ELSE 0 END) AS offline,
                   SUM(CASE WHEN LOWER(o.status) NOT IN ('up','online') AND s.down_reason = 'los' THEN 1 ELSE 0 END) AS los,
                   SUM(CASE WHEN LOWER(o.status) NOT IN ('up','online') AND s.down_reason = 'power_down' THEN 1 ELSE 0 END) AS power_down,
                   SUM(CASE WHEN LOWER(o.status) NOT IN ('up','online') AND s.down_reason = 'fo_cut_indicated' THEN 1 ELSE 0 END) AS fo_cut_indicated,
                   MAX(s.last_disconnect_at) AS last_event_at
            FROM olt_onus o
            LEFT JOIN olt_onu_state s ON s.olt_id = o.olt_id AND s.onu_index = o.onu_index
            WHERE o.olt_id = ?
            GROUP BY COALESCE(s.pon_port, 'N/A')
            ORDER BY pon_port`, [oltId]);
        const incidents = await dbService.dbAll('SELECT * FROM olt_pon_events WHERE olt_id = ? AND resolved_at IS NULL', [oltId]);
        const incMap = {};
        incidents.forEach(i => { incMap[i.pon_port] = i; });
        const data = ports.map(p => ({ ...p, incident: incMap[p.pon_port] || null }));
        const poll = await dbService.dbGet('SELECT * FROM olt_poll_status WHERE olt_id = ?', [oltId]);
        res.json({ success: true, data, poll: poll || null, incidents });
    } catch (error) {
        logger.error('[OLT] API Error fetching PON status:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// API Routes
router.get('/olt/api', async (req, res) => {
    try {
        const olts = await oltService.getAllOlts();
        const sanitized = (olts || []).map(o => {
            const copy = { ...o };
            if (copy.password) copy.password = '********';
            if (copy.snmp_community) copy.snmp_community = '********';
            return copy;
        });
        res.json({ success: true, data: sanitized });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Gagal memuat daftar OLT' });
    }
});

router.post('/olt/api', async (req, res) => {
    try {
        const olt = await oltService.createOlt(req.body);
        res.json({ success: true, data: olt });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.put('/olt/api/:id', async (req, res) => {
    try {
        const olt = await oltService.updateOlt(req.params.id, req.body);
        res.json({ success: true, data: olt });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.delete('/olt/api/:id', async (req, res) => {
    try {
        await oltService.deleteOlt(req.params.id);
        res.json({ success: true, message: 'OLT deleted successfully' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST Toggle OLT Auto-Sync setting
router.post('/olt/api/settings/sync-toggle', async (req, res) => {
    try {
        const { enabled } = req.body;
        const nextEnabled = parseStrictBoolean(enabled, undefined);
        if (typeof nextEnabled !== 'boolean') {
            return res.status(400).json({ success: false, message: 'Status enabled harus berupa boolean valid' });
        }
        
        const isSuccess = setSetting('olt.sync_enabled', nextEnabled);
        clearSettingsCache();
        if (isSuccess) {
            res.json({ success: true, enabled: nextEnabled, message: `Sinkronisasi otomatis berhasil ${nextEnabled ? 'diaktifkan' : 'dinonaktifkan'}` });
        } else {
            res.status(500).json({ success: false, message: 'Gagal memperbarui pengaturan' });
        }
    } catch (error) {
        logger.error('[OLT-SETTING] Error toggling OLT sync:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// --- HIOSO SPECIFIC API ---

// Cache singkat server-side (4 detik) agar multi-tab dashboard tidak memukul SNMP OLT bersamaan
let nocStatsCache = { ts: 0, payload: null };

// Live SNMP System Statistics + Full NOC Snapshot for all registered OLTs
router.get('/olt/api/system-stats', async (req, res) => {
    try {
        const force = req.query.force === '1';
        if (!force && nocStatsCache.payload && (Date.now() - nocStatsCache.ts) < 4000) {
            return res.json({ ...nocStatsCache.payload, cached: true });
        }

        const dbService = require('../services/dbService');
        const oltNocService = require('../services/oltNocService');
        const oltTrafficStatsService = require('../services/oltTrafficStatsService');
        const thresholds = oltNocService.getThresholds();
        const olts = await oltService.getAllOlts();

        const onuCounts = await dbService.dbAll(`
            SELECT olt_id,
                   COUNT(*) AS total,
                   SUM(CASE WHEN LOWER(status) IN ('up', 'online') THEN 1 ELSE 0 END) AS online,
                   SUM(CASE WHEN CAST(rx_power AS REAL) < ? AND rx_power != 'N/A' THEN 1 ELSE 0 END) AS bad_signal
            FROM olt_onus
            GROUP BY olt_id
        `, [thresholds.onu_rx_weak]);
        const countByOlt = new Map(onuCounts.map(r => [Number(r.olt_id), r]));

        const results = await Promise.all(olts.map(async (olt) => {
            const stats = await hiosoSnmpService.fetchOltSystemStats(olt);
            const cnt = countByOlt.get(Number(olt.id)) || { total: 0, online: 0, bad_signal: 0 };
            const capabilities = oltNocService.getVendorCapabilities(olt.brand, stats.model);
            let connectionStatus = 'online';
            if (!stats.online) {
                const tcpOk = await oltNocService.probeTcpReachable(olt.ip_address, 23, 1200)
                    || await oltNocService.probeTcpReachable(olt.ip_address, olt.web_port || 80, 1200);
                connectionStatus = tcpOk ? 'snmp_timeout' : 'unreachable';
            } else if (stats.cpu_percent == null || stats.ram_percent == null) {
                connectionStatus = 'partial_monitoring';
            }
            return {
                id: olt.id,
                name: olt.name,
                ip_address: olt.ip_address,
                brand: olt.brand,
                connection_status: connectionStatus,
                capabilities,
                onu_total: Number(cnt.total || 0),
                onu_online: Number(cnt.online || 0),
                onu_offline: Math.max(0, Number(cnt.total || 0) - Number(cnt.online || 0)),
                onu_bad_signal: Number(cnt.bad_signal || 0),
                ...stats
            };
        }));

        try {
            await oltTrafficStatsService.recordBatch(results);
        } catch (recErr) {
            logger.debug(`[OLT-STATS] recordBatch skipped: ${recErr.message}`);
        }

        const [peaks, analysis] = await Promise.all([
            oltTrafficStatsService.getPeaksSnapshot().catch(() => ({ today: null, global: { today: null, allTime: null }, byOlt: {} })),
            oltNocService.buildNocAnalysis(results, thresholds)
        ]);

        // Evaluasi NOC Alarm Engine (dedup + auto-resolve + WA non-blocking)
        try {
            await oltNocService.evaluateAlarms(results, analysis.ponRowsByOlt, thresholds);
        } catch (alarmErr) {
            logger.warn(`[OLT-NOC] evaluateAlarms error: ${alarmErr.message}`);
        }

        const openAlarms = await oltNocService.listAlarms({ status: 'open', limit: 100 }).catch(() => []);
        const criticalOltIds = new Set(openAlarms.filter(a => a.severity === 'critical' && a.olt_id).map(a => Number(a.olt_id)));

        const enriched = results.map((o) => {
            const oltPeaks = peaks.byOlt[Number(o.id)] || { today: {}, allTime: {} };
            const pollInfo = analysis.pollByOlt.get(Number(o.id)) || null;
            return {
                ...o,
                peaks_today: oltPeaks.today,
                peaks_all_time: oltPeaks.allTime,
                pon_health: analysis.ponRowsByOlt[Number(o.id)] || [],
                last_onu_poll_at: pollInfo ? pollInfo.last_poll_at : null,
                last_onu_poll_error: pollInfo ? pollInfo.last_error : null,
                has_critical_alarm: criticalOltIds.has(Number(o.id))
            };
        });

        const payload = {
            success: true,
            fetched_at: new Date().toISOString(),
            peaks_date: peaks.today,
            global_peaks: peaks.global,
            overview: {
                ...analysis.counts,
                total_pon_active: analysis.totalPonActive,
                active_alarms: openAlarms.length,
                critical_alarms: openAlarms.filter(a => a.severity === 'critical').length,
                critical_olts: criticalOltIds.size
            },
            alarms: openAlarms,
            mass_disruptions: analysis.massDisruptions,
            diagnosis: analysis.diagnosisRows,
            topology: analysis.topologyOdps,
            capacity: analysis.capacity,
            thresholds,
            data: enriched
        };

        nocStatsCache = { ts: Date.now(), payload };
        res.json(payload);
    } catch (error) {
        logger.error('[OLT-STATS] Error fetching OLT system stats:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// OLT Traffic History & Daily Peak Summary (1h / 6h / 12h / 24h / 7d / 30d)
router.get('/olt/api/traffic-history', async (req, res) => {
    try {
        const oltTrafficStatsService = require('../services/oltTrafficStatsService');
        const oltId = req.query.olt_id || 'all';
        const allowed = ['1h', '6h', '12h', '24h', '7d', '30d'];
        const range = allowed.includes(req.query.range) ? req.query.range : '24h';
        const data = await oltTrafficStatsService.getTrafficHistory({ oltId, range });
        res.json({ success: true, olt_id: oltId, range, ...data });
    } catch (error) {
        logger.error('[OLT-STATS] Error fetching traffic history:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// NOC Alarms List & Acknowledge
router.get('/olt/api/noc/alarms', async (req, res) => {
    try {
        const oltNocService = require('../services/oltNocService');
        const rows = await oltNocService.listAlarms({
            status: req.query.status || 'open',
            severity: req.query.severity || '',
            oltId: req.query.olt_id || '',
            category: req.query.category || '',
            search: req.query.search || '',
            limit: req.query.limit || 100
        });
        res.json({ success: true, data: rows });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/olt/api/noc/alarms/:id/ack', async (req, res) => {
    try {
        const oltNocService = require('../services/oltNocService');
        const actor = (req.session && (req.session.adminUsername || req.session.username)) || 'admin';
        await oltNocService.acknowledgeAlarm(req.params.id, actor);
        nocStatsCache.ts = 0; // segarkan cache segera
        res.json({ success: true, message: 'Alarm berhasil di-acknowledge' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// NOC System Event Timeline (+ CSV export)
router.get('/olt/api/noc/events', async (req, res) => {
    try {
        const oltNocService = require('../services/oltNocService');
        const isCsv = String(req.query.format || '').toLowerCase() === 'csv';
        const result = await oltNocService.listEvents({
            oltId: req.query.olt_id || '',
            eventType: req.query.event_type || '',
            severity: req.query.severity || '',
            search: req.query.search || '',
            dateFrom: req.query.date_from || '',
            dateTo: req.query.date_to || '',
            page: isCsv ? 1 : (req.query.page || 1),
            limit: isCsv ? 200 : (req.query.limit || 50)
        });
        if (isCsv) {
            const escCsv = (v) => {
                const s = String(v == null ? '' : v).replace(/^[=+\-@]/, "'$&");
                return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
            };
            const header = 'Timestamp,OLT,EventType,Severity,Resource,Description\n';
            const body = result.data.map(r => [r.occurred_at, r.olt_name, r.event_type, r.severity, r.resource_key, r.description].map(escCsv).join(',')).join('\n');
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', 'attachment; filename="olt-noc-events.csv"');
            return res.send(header + body);
        }
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// NOC Thresholds & WhatsApp Alert Policy
router.get('/olt/api/noc/thresholds', (req, res) => {
    try {
        const oltNocService = require('../services/oltNocService');
        res.json({ success: true, data: oltNocService.getThresholds() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/olt/api/noc/thresholds', (req, res) => {
    try {
        const oltNocService = require('../services/oltNocService');
        const saved = oltNocService.saveThresholds(req.body || {});
        nocStatsCache.ts = 0;
        res.json({ success: true, message: 'Pengaturan threshold NOC berhasil disimpan', data: saved });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Sync All Hioso OLTs
router.post('/olt/api/sync-all', async (req, res) => {
    try {
        const olts = await oltService.getAllOlts();
        const hiosoOlts = olts.filter(o => o.brand && o.brand.toLowerCase() === 'hioso');
        
        if (hiosoOlts.length === 0) {
            return res.json({ success: true, message: 'Tidak ada OLT Hioso yang terdaftar' });
        }

        let totalSynced = 0;
        let errors = [];

        // Jalankan paralel agar semua OLT selesai dalam ~35 detik (tidak kena timeout Nginx)
        const results = await Promise.allSettled(hiosoOlts.map(async (olt) => {
            logger.info(`[HIOSO] Bulk Sync: Starting for ${olt.name}`);
            const onus = await hiosoSnmpService.fetchAllOnus(olt);
            await oltService.saveOnuCache(olt.id, onus);
            try { await oltService.autoMapCustomers(olt.id); } catch (_) {}
            return { name: olt.name, count: onus.length };
        }));

        results.forEach((r, idx) => {
            if (r.status === 'fulfilled') {
                totalSynced += r.value.count;
            } else {
                const olt = hiosoOlts[idx];
                logger.error(`[HIOSO] Bulk Sync failed for ${olt.name}: ${r.reason?.message || r.reason}`);
                errors.push(`${olt.name}: ${r.reason?.message || r.reason}`);
            }
        });

        res.json({ 
            success: true, 
            message: `Selesai sinkronisasi ${hiosoOlts.length} OLT. Total ${totalSynced} ONU diperbarui.`,
            errors: errors.length > 0 ? errors : null
        });
    } catch (error) {
        logger.error(`[HIOSO] Global sync failed:`, error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Sync OLT Data (SNMP for Hioso/HSGQ, Telnet for ZTE)
router.post('/olt/api/sync/:id', async (req, res) => {
    try {
        const olt = await oltService.getOltById(req.params.id);
        if (!olt) return res.status(404).json({ success: false, message: 'OLT not found' });

        const brand = olt.brand ? olt.brand.toLowerCase() : '';
        let onus = [];

        if (req.query.source === 'web') {
            // Atas permintaan admin saja: waktu/alasan putus dan ONU ID > 64 hanya ada di web OLT
            if (brand !== 'hioso') return res.status(400).json({ success: false, message: 'Ambil dari Web hanya untuk OLT Hioso' });
            onus = await hiosoSnmpService.fetchOnusViaWeb(olt);
        } else if (brand === 'hioso' || brand === 'hsgq' || brand === 'huawei' || brand === 'zte') {
            logger.info(`[SNMP-SYNC] Starting SNMP/Auto sync for OLT ${olt.name} (${olt.ip_address})`);
            onus = await hiosoSnmpService.fetchAllOnus(olt);
        } else {
            return res.status(400).json({ success: false, message: 'Sync only supported for Hioso/HSGQ/Huawei/ZTE OLT' });
        }
        
        await oltService.saveOnuCache(olt.id, onus);
        let mappedCount = 0;
        try { mappedCount = await oltService.autoMapCustomers(olt.id); } catch (_) {}
        
        res.json({ 
            success: true, 
            message: mappedCount > 0
                ? `Berhasil sinkronisasi ${onus.length} ONU (${mappedCount} otomatis dipetakan ke pelanggan)`
                : `Berhasil sinkronisasi ${onus.length} ONU`,
            count: onus.length,
            mappedCount
        });
    } catch (error) {
        logger.error(`[OLT-SYNC] Sync failed for OLT ${req.params.id}:`, error);
        res.status(500).json({ success: false, message: `Gagal Sync: ${error.message}` });
    }
});

// Reboot ONU via Web API
router.post('/olt/api/reboot-onu', async (req, res) => {
    try {
        const { oltId, onuId, onuIndex } = req.body;
        const olt = await oltService.getOltById(oltId);
        if (!olt) return res.status(404).json({ success: false, message: 'OLT not found' });

        let result = { success: false, message: 'Failed to reboot' };
        if (olt.brand && olt.brand.toLowerCase() === 'zte') {
            const zteService = require('../services/zteService');
            result = await zteService.rebootOnu(olt, onuIndex);
        } else if (olt.brand && olt.brand.toLowerCase() === 'hioso' && onuIndex) {
            const hiosoTelnetService = require('../services/hiosoTelnetService');
            const telnetRes = await hiosoTelnetService.rebootOnu(olt, onuIndex);
            if (telnetRes.success) {
                result = { success: true, message: telnetRes.message };
            } else {
                const success = await hiosoSnmpService.rebootOnu(olt, onuId, onuIndex);
                result = {
                    success,
                    message: success
                        ? `Perintah reboot ONU ${onuIndex} berhasil dikirim`
                        : `Gagal mengirim perintah reboot (${telnetRes.error || 'Telnet/SNMP gagal'})`
                };
            }
        } else {
            const success = await hiosoSnmpService.rebootOnu(olt, onuId, onuIndex);
            result = { success, message: success ? 'Perintah reboot berhasil dikirim' : 'Gagal mengirim perintah reboot' };
        }

        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Delete ONU via Web API (Deregister from ZTE OLT and remove from cache)
router.post('/olt/api/delete-onu', async (req, res) => {
    try {
        const { oltId, onuIndex } = req.body;
        const olt = await oltService.getOltById(oltId);
        if (!olt) return res.status(404).json({ success: false, message: 'OLT not found' });

        let result = { success: false, message: 'Delete only supported for ZTE OLT' };
        if (olt.brand && olt.brand.toLowerCase() === 'zte') {
            const zteService = require('../services/zteService');
            result = await zteService.deleteOnu(olt, onuIndex);
            
            // If successfully deleted from physical OLT, delete it from local SQLite database cache
            if (result.success) {
                const dbService = require('../services/dbService');
                await dbService.dbRun('DELETE FROM olt_onus WHERE olt_id = ? AND onu_index = ?', [oltId, onuIndex]);
            }
        }

        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Update Manual ONU Data (Custom Name / Customer Mapping / Hardware Sync)
router.post('/olt/api/onu/update-manual', async (req, res) => {
    try {
        const { oltId, onuIndex, custom_name, customer_id, pushToOlt, vlan, pppoe_user, pppoe_pass } = req.body;
        
        // 1. Update SQLite database (cache & customer mapping)
        await oltService.updateOnuManualData(oltId, onuIndex, { 
            custom_name, 
            customer_id, 
            pppoe_user, 
            pppoe_pass 
        });
        
        // 2. If pushToOlt is true, push changes directly to OLT via Telnet CLI
        if (pushToOlt) {
            const olt = await oltService.getOltById(oltId);
            if (olt && olt.brand && olt.brand.toLowerCase() === 'zte') {
                const hwResult = await zteService.updateOnuHardware(olt, {
                    onu_index: onuIndex,
                    name: custom_name,
                    pppoe_user,
                    pppoe_pass,
                    vlan
                });
                
                if (!hwResult.success) {
                    return res.json({ 
                        success: true, 
                        message: 'Data database berhasil disimpan, namun gagal sinkronisasi ke OLT: ' + hwResult.raw 
                    });
                }
            } else if (olt && olt.brand && olt.brand.toLowerCase() === 'hioso') {
                const hiosoTelnetService = require('../services/hiosoTelnetService');
                let targetName = (custom_name || '').trim();
                if (!targetName && customer_id) {
                    const cust = await require('../services/dbService').dbGet('SELECT name FROM customers WHERE id = ?', [customer_id]);
                    if (cust && cust.name) targetName = cust.name;
                }
                if (!targetName) {
                    return res.json({
                        success: true,
                        message: 'Data database berhasil disimpan, namun nama ONU kosong sehingga tidak dikirim ke OLT.'
                    });
                }
                const pushRes = await hiosoTelnetService.pushOnuNames(olt, [{ index: onuIndex, name: targetName }], { saveConfig: true });
                if (!pushRes.success || pushRes.pushed === 0) {
                    return res.json({
                        success: true,
                        message: 'Data database berhasil disimpan, namun gagal push nama ke OLT HiOSO: ' + (pushRes.error || 'ONU tidak merespons')
                    });
                }
                const pushedName = pushRes.pushedItems[0]?.name || targetName;
                await require('../services/dbService').dbRun(
                    'UPDATE olt_onus SET name = ? WHERE olt_id = ? AND onu_index = ?',
                    [pushedName, oltId, onuIndex]
                );
                return res.json({
                    success: true,
                    message: `Data disimpan & nama "${pushedName}" berhasil di-push ke OLT HiOSO${pushRes.saved ? ' (write tersimpan)' : ''}.`
                });
            } else if (pushToOlt) {
                return res.json({ 
                    success: true, 
                    message: 'Data database berhasil disimpan. Sinkronisasi hardware hanya didukung untuk OLT ZTE & HiOSO saat ini.' 
                });
            }
        }
        
        res.json({ success: true, message: 'Data ONU berhasil diperbarui' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Search customers for mapping dropdown
router.get('/olt/api/customers/search', async (req, res) => {
    try {
        const query = req.query.q || '';
        const sql = `
            SELECT id, name, username, pppoe_username 
            FROM customers 
            WHERE name LIKE ? OR username LIKE ? OR pppoe_username LIKE ? OR onu_sn LIKE ?
            LIMIT 10
        `;
        const searchTerm = `%${query}%`;
        const customers = await require('../services/dbService').dbAll(sql, [searchTerm, searchTerm, searchTerm, searchTerm]);
        res.json({ success: true, data: customers });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET single customer details for ONU editing modal
router.get('/olt/api/customers/:id', async (req, res) => {
    try {
        const sql = 'SELECT id, name, username, pppoe_username, pppoe_password FROM customers WHERE id = ?';
        const customer = await require('../services/dbService').dbGet(sql, [req.params.id]);
        res.json({ success: true, data: customer });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Auto-map & Sync OLT ONU data into Customers table
router.post('/olt/api/olt/:id/sync-customers', async (req, res) => {
    try {
        const mappedCount = await oltService.autoMapCustomers(req.params.id);
        const syncedCustomers = await oltService.syncMappedOnusToCustomers(req.params.id);
        res.json({
            success: true,
            mappedCount,
            syncedCustomers,
            message: `Berhasil sinkron ${syncedCustomers} pelanggan ke database pelanggan${mappedCount > 0 ? ` (${mappedCount} ONU baru dipetakan)` : ''}.`
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Bulk Push Mapped Customer Names to HiOSO OLT via Telnet CLI
router.post('/olt/api/push-names/:id', async (req, res) => {
    try {
        const oltId = req.params.id;
        const olt = await oltService.getOltById(oltId);
        if (!olt) return res.status(404).json({ success: false, message: 'OLT tidak ditemukan' });
        if (!olt.brand || olt.brand.toLowerCase() !== 'hioso') {
            return res.status(400).json({ success: false, message: 'Push nama massal via Telnet hanya untuk OLT HiOSO' });
        }

        const dbService = require('../services/dbService');
        const hiosoTelnetService = require('../services/hiosoTelnetService');
        const force = req.query.force === '1' || (req.body && req.body.force === true);

        const rows = await dbService.dbAll(`
            SELECT o.onu_index, o.name AS olt_name, o.custom_name, c.name AS customer_name
            FROM olt_onus o
            JOIN customers c ON c.id = o.customer_id
            WHERE o.olt_id = ?
              AND o.customer_id IS NOT NULL
              AND (o.stale_since IS NULL OR o.stale_since = '')
        `, [oltId]);

        const toPush = [];
        let skipped = 0;
        for (const r of rows) {
            const desired = hiosoTelnetService.sanitizeHiosoOnuName(r.custom_name || r.customer_name);
            if (!desired) { skipped++; continue; }
            const current = String(r.olt_name || '').trim();
            if (!force && current && current.toLowerCase() === desired.toLowerCase()) {
                skipped++;
                continue;
            }
            toPush.push({ index: r.onu_index, name: desired });
        }

        if (toPush.length === 0) {
            return res.json({
                success: true,
                pushed: 0,
                failed: 0,
                skipped,
                saved: false,
                message: rows.length === 0
                    ? 'Belum ada ONU yang terpetakan ke pelanggan. Klik Sync Data terlebih dahulu.'
                    : `Semua ${skipped} nama ONU yang terpetakan sudah sama dengan nama di OLT.`
            });
        }

        const pushRes = await hiosoTelnetService.pushOnuNames(olt, toPush, { saveConfig: true });
        if (pushRes.pushedItems && pushRes.pushedItems.length > 0) {
            await dbService.dbTransaction(async (db) => {
                for (const item of pushRes.pushedItems) {
                    await db.run(
                        'UPDATE olt_onus SET name = ? WHERE olt_id = ? AND onu_index = ?',
                        [item.name, oltId, item.index]
                    );
                }
            });
        }

        if (!pushRes.success && pushRes.pushed === 0) {
            return res.status(500).json({
                success: false,
                message: `Gagal push nama ke OLT: ${pushRes.error || 'Telnet gagal'}`
            });
        }

        res.json({
            success: true,
            pushed: pushRes.pushed,
            failed: pushRes.failed,
            skipped,
            saved: pushRes.saved,
            message: `Berhasil push ${pushRes.pushed} nama ONU ke OLT via Telnet${pushRes.saved ? ' (tersimpan permanen)' : ''}${pushRes.failed ? `, ${pushRes.failed} gagal` : ''}${skipped ? `, ${skipped} sudah sesuai` : ''}.`
        });
    } catch (error) {
        logger.error(`[OLT-PUSH-NAMES] Error for OLT ${req.params.id}: ${error.message}`);
        res.status(500).json({ success: false, message: `Gagal push nama: ${error.message}` });
    }
});

// GET Unconfigured ONUs Discovery Page
router.get('/unconfigured', async (req, res) => {
    try {
        const olts = await oltService.getAllOlts();
        const zteOlts = olts.filter(o => o.brand && o.brand.toLowerCase() === 'zte');
        const allOnus = await Promise.all(zteOlts.map(olt => zteService.findUnconfiguredOnus(olt)));
        const flattenedOnus = allOnus.flat();

        // Calculate next free ONU ID for each unconfigured ONU
        const dbService = require('../services/dbService');
        for (const onu of flattenedOnus) {
            const portPath = `${onu.shelf}/${onu.slot}/${onu.port}`; // e.g. 1/2/11
            
            const registeredOnus = await dbService.dbAll(
                `SELECT onu_index FROM olt_onus WHERE olt_id = ? AND onu_index LIKE ?`,
                [onu.olt_id, `%${portPath}%`]
            );
            
            const usedIds = [];
            const escapedPortPath = portPath.replace(/\//g, '\\/');
            const regex = new RegExp(`^(?:gpon-onu_)?${escapedPortPath}:(\\d+)$`);
            
            for (const o of registeredOnus) {
                const match = o.onu_index.match(regex);
                if (match) {
                    usedIds.push(parseInt(match[1]));
                }
            }
            
            let freeOnuId = 1;
            if (usedIds.length > 0) {
                freeOnuId = Math.max(...usedIds) + 1;
            }
            
            onu.free_onu_id = freeOnuId;
            onu.port_path = portPath;
        }

        res.render('admin/network/unconfigured', {
            title: 'Penemuan Modem',
            onus: flattenedOnus,
            page: 'modem_discovery',
            isTechnician: req.technician ? true : false
        });
    } catch (error) {
        logger.error('[OLT] Error discovery unconfigured ONUs:', error);
        res.render('admin/network/unconfigured', {
            title: 'Penemuan Modem',
            onus: [],
            page: 'modem_discovery',
            error: 'Gagal melakukan scan OLT',
            isTechnician: req.technician ? true : false
        });
    }
});

// --- SIMPLE REVERTED PROXY (Manual Login) ---

router.use('/olt/remote/:id', async (req, res, next) => {
    try {
        const olt = await oltService.getOltById(req.params.id);
        if (!olt) return res.status(404).send('OLT not found');

        const host = String(olt.ip_address || '').trim().toLowerCase();
        const port = parseInt(olt.web_port, 10) || 80;
        if (
            !host ||
            /[\r\n\s@\/?#]/.test(host) ||
            host === 'localhost' ||
            host === '::1' ||
            host === '0.0.0.0' ||
            host.startsWith('127.') ||
            host.startsWith('169.254.') ||
            port < 1 || port > 65535
        ) {
            return res.status(403).send('Invalid or forbidden OLT host');
        }

        const target = `http://${host}:${port}`;
        
        const proxy = createProxyMiddleware({
            target: target,
            changeOrigin: true,
            pathRewrite: (path) => {
                // Merubah path dari /admin/network/olt/remote/4 menjadi /
                return path.replace(/^\/admin\/network\/olt\/remote\/[^\/]+/, '') || '/';
            },
            onError: (err, req, res) => {
                logger.error('[OLT PROXY] Proxy Error:', err);
                res.status(502).send('Error connecting to OLT via proxy');
            }
        });

        return proxy(req, res, next);
    } catch (error) {
        logger.error('[OLT PROXY] Router Error:', error);
        res.status(500).send('Internal Server Error in OLT Proxy');
    }
});

// Register/Update ONU from external system (e.g. ZTE Manager)
router.post('/olt/api/external/register-onu', async (req, res) => {
    try {
        const { oltId, sn, onu_index, name, status, customer_id, tx_power, rx_power } = req.body;
        
        if (!oltId || !sn) {
            return res.status(400).json({ success: false, message: 'oltId and sn are required' });
        }

        const result = await oltService.registerExternalOnu(oltId, {
            sn, onu_index, name, status, customer_id, tx_power, rx_power
        });

        res.json(result);
    } catch (error) {
        logger.error('[OLT API] Error in external register-onu:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Get ZTE ONU Details (default: SNMP instan, mode='telnet' untuk CLI lengkap)
router.post('/olt/api/onu/details', async (req, res) => {
    try {
        const { oltId, onuIndex, mode } = req.body;
        const olt = await oltService.getOltById(oltId);
        if (!olt) return res.status(404).json({ success: false, message: 'OLT not found' });

        if (olt.brand && olt.brand.toLowerCase() === 'zte') {
            const detailMode = mode === 'telnet' ? 'telnet' : 'snmp';
            const result = await zteService.fetchOnuDetails(olt, onuIndex, { mode: detailMode });
            res.json(result);
        } else {
            res.status(400).json({ success: false, message: 'Detail only supported for ZTE OLT' });
        }
    } catch (error) {
        logger.error(`[ZTE-DETAILS] Failed to fetch details for OLT ${req.body.oltId}:`, error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Provision/Register GPON ONU on ZTE OLT (No Customer linkage)
router.post('/olt/api/provision-onu', async (req, res) => {
    try {
        const { 
            oltId, 
            portPath, 
            onuId, 
            sn, 
            name, 
            vlan, 
            onuType = 'XPON', 
            tcontProfile = '1G', 
            trafficLimit = 'default', 
            pppoeUser, 
            pppoePass 
        } = req.body;
        
        if (!oltId || !portPath || !onuId || !sn || !name) {
            return res.status(400).json({ success: false, message: 'Missing required parameters' });
        }

        const olt = await oltService.getOltById(oltId);
        if (!olt) return res.status(404).json({ success: false, message: 'OLT not found' });

        if (!olt.brand || olt.brand.toLowerCase() !== 'zte') {
            return res.status(400).json({ success: false, message: 'Provisioning only supported for ZTE OLT' });
        }

        logger.info(`[PROVISION] Starting OLT ZTE Provisioning for ONU SN: ${sn} at portPath ${portPath} with ONU ID ${onuId}`);
        const result = await zteService.registerOnuHardware(olt, {
            portPath, 
            onuId, 
            sn, 
            name, 
            vlan: parseInt(vlan) || 200, 
            onuType, 
            tcontProfile, 
            trafficLimit, 
            pppoeUser, 
            pppoePass
        });

        if (result.success) {
            // Save newly registered ONU to local SQLite cache so it appears in the network detail ONU list instantly!
            const dbService = require('../services/dbService');
            const finalOnuIndex = `gpon-onu_${portPath}:${onuId}`;

            // Check if already cached in DB
            const existing = await dbService.dbGet(
                'SELECT id FROM olt_onus WHERE olt_id = ? AND sn = ?',
                [oltId, sn]
            );

            if (existing) {
                await dbService.dbRun(
                    'UPDATE olt_onus SET onu_index = ?, name = ?, status = ?, customer_id = NULL WHERE id = ?',
                    [finalOnuIndex, name, 'online', existing.id]
                );
            } else {
                await dbService.dbRun(
                    'INSERT INTO olt_onus (olt_id, onu_index, onu_id, name, sn, status, customer_id, tx_power, rx_power) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)',
                    [oltId, finalOnuIndex, onuId, name, sn, 'online', 'N/A', 'N/A']
                );
            }
        }

        res.json(result);
    } catch (error) {
        logger.error('[OLT API] Error provisioning ONU:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Save Port Alias
router.post('/olt/api/ports/alias', async (req, res) => {
    try {
        const { oltId, portIndex, alias } = req.body;
        if (!oltId || !portIndex) {
            return res.status(400).json({ success: false, message: 'OLT ID dan Port Index diperlukan' });
        }
        await oltService.savePortAlias(oltId, portIndex, alias);
        res.json({ success: true, message: 'Alias port berhasil disimpan' });
    } catch (error) {
        logger.error('[OLT] Error saving port alias:', error);
        res.status(500).json({ success: false, message: 'Gagal menyimpan alias port' });
    }
});

// POST Generate Token for Technician Modem Registration (Admin only)
router.post('/olt/api/generate-token', async (req, res) => {
    try {
        if (req.technician) {
            return res.status(403).json({ success: false, message: 'Hanya admin yang dapat generate token' });
        }

        const crypto = require('crypto');
        const token = crypto.randomBytes(3).toString('hex').toUpperCase();
        
        const dbService = require('../services/dbService');
        await dbService.dbRun(
            `INSERT INTO provisioning_tokens (token, expires_at) VALUES (?, datetime('now', '+8 hours'))`,
            [token]
        );

        res.json({ success: true, token });
    } catch (error) {
        logger.error('[TOKEN] Error generating provisioning token:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
