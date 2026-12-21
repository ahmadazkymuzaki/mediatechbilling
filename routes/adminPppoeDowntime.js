const express = require('express');
const router = express.Router();
const logger = require('../config/logger');
const { adminAuth } = require('./adminAuth');
const downtime = require('../services/pppoeDowntime');

const validPeriod = (p) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(p || ''));
const periodOf = (req) => (validPeriod(req.query.period) ? String(req.query.period) : downtime.currentPeriod());
const fmtDur = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return d ? `${d}h ${h}j ${m}m` : (h ? `${h}j ${m}m` : `${m}m`);
};

router.get('/network/pppoe-downtime', adminAuth, (req, res) => {
    res.render('admin/network/pppoe-downtime', { title: 'Rekap Downtime PPPoE', page: 'pppoe_downtime', currentPeriod: downtime.currentPeriod() });
});

router.get('/api/pppoe-downtime', adminAuth, async (req, res) => {
    try {
        const data = await downtime.report(periodOf(req));
        res.json({ success: true, ...data, runtime: downtime.runtime });
    } catch (error) {
        logger.error(`[PPPOE-DOWNTIME] rekap: ${error.message}`);
        res.status(500).json({ success: false, message: 'Gagal memuat rekap downtime' });
    }
});

router.get('/api/pppoe-downtime/detail', adminAuth, async (req, res) => {
    const username = String(req.query.username || '').trim();
    if (!username || username.length > 120) return res.status(400).json({ success: false, message: 'Username tidak valid' });
    try {
        res.json({ success: true, rows: await downtime.detail(username, periodOf(req)) });
    } catch (error) {
        logger.error(`[PPPOE-DOWNTIME] detail: ${error.message}`);
        res.status(500).json({ success: false, message: 'Gagal memuat rincian' });
    }
});

router.get('/api/pppoe-downtime/alert-settings', adminAuth, (req, res) => {
    const a = require('../services/pppoeAlertService');
    res.json({ success: true, config: a.config(), bounds: a.BOUNDS });
});

router.post('/api/pppoe-downtime/alert-settings', adminAuth, (req, res) => {
    try {
        const patch = req.body && typeof req.body.patch === 'object' && req.body.patch && !Array.isArray(req.body.patch) ? req.body.patch : null;
        if (!patch || !Object.keys(patch).length) return res.status(400).json({ success: false, message: 'Tidak ada perubahan untuk disimpan' });
        const r = require('../services/pppoeAlertService').save(patch);
        if (!r.ok) return res.status(400).json({ success: false, message: r.errors.join('; ') });
        res.json({ success: true, config: r.config });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Gagal menyimpan pengaturan' });
    }
});

router.post('/api/pppoe-downtime/run', adminAuth, async (req, res) => {
    try {
        const result = await downtime.tick();
        res.json({ success: Boolean(result), result, runtime: downtime.runtime });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Gagal menjalankan pemeriksaan' });
    }
});

router.get('/api/pppoe-downtime/export', adminAuth, async (req, res) => {
    try {
        const period = periodOf(req);
        const data = await downtime.report(period);
        const ExcelJS = require('exceljs');
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet(`Downtime ${period}`);
        ws.columns = [
            { header: 'Pelanggan', key: 'name', width: 28 }, { header: 'Username PPPoE', key: 'username', width: 26 },
            { header: 'Jumlah Putus', key: 'outages', width: 14 }, { header: 'Total Putus', key: 'total', width: 16 },
            { header: 'Total Putus (menit)', key: 'minutes', width: 18 }, { header: 'Putus Terlama', key: 'longest', width: 16 },
            { header: 'Isolir', key: 'isolir', width: 14 }, { header: 'Uptime (%)', key: 'uptime', width: 12 }
        ];
        // sel teks dipaksa string agar rumus tidak dijalankan Excel (=, +, -, @ di awal)
        const safe = (v) => { const s = String(v == null ? '' : v); return /^[=+\-@]/.test(s) ? `'${s}` : s; };
        for (const r of data.rows) {
            ws.addRow({ name: safe(r.name), username: safe(r.username), outages: r.outages, total: fmtDur(r.down_seconds),
                minutes: Math.round(r.down_seconds / 60), longest: fmtDur(r.longest_seconds), isolir: fmtDur(r.isolir_seconds), uptime: r.uptime_pct });
        }
        ws.getRow(1).font = { bold: true };
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="rekap-downtime-${period}.xlsx"`);
        await wb.xlsx.write(res);
        res.end();
    } catch (error) {
        logger.error(`[PPPOE-DOWNTIME] ekspor: ${error.message}`);
        if (!res.headersSent) res.status(500).json({ success: false, message: 'Gagal mengekspor' });
    }
});

module.exports = router;
