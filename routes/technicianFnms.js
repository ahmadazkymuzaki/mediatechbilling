/**
 * FNMS Phase I — Technician Field Mode & Infrastructure QR Scan Routes.
 */
const express = require('express');
const router = express.Router();
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { technicianAuth } = require('./technicianAuth');
const { getSetting } = require('../config/settingsManager');
const fnmsCable = require('../services/fnmsCableService');
const fnmsSplice = require('../services/fnmsSpliceService');
const fnmsOutage = require('../services/fnmsOutageService');

const DB_PATH = path.join(__dirname, '../data/billing.db');

function withDb(fn) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READWRITE, (err) => {
            if (err) return reject(err);
            Promise.resolve()
                .then(() => fnmsOutage.ensureTables(db, DB_PATH))
                .then(() => fn(db))
                .then(
                    (val) => db.close(() => resolve(val)),
                    (e) => db.close(() => reject(e))
                );
        });
    });
}

router.get('/field', technicianAuth, async (req, res) => {
    try {
        const cables = await withDb((db) => fnmsCable.listCables(db));
        res.render('technician/network/fnms-field', {
            title: 'Field Mode FNMS',
            appSettings: req.appSettings || { company_header: getSetting('company_header', 'MediaTech Billing') },
            technician: req.technician || (req.session && req.session.technician) || {},
            cables
        });
    } catch (error) {
        res.status(500).send('Gagal memuat Field Mode: ' + error.message);
    }
});

router.get('/scan/:type/:id', technicianAuth, async (req, res) => {
    const type = String(req.params.type || '').toLowerCase();
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).send('ID infrastruktur tidak valid');
    try {
        const item = await withDb((db) => {
            const getOne = (sql) => new Promise((ok) => db.get(sql, [id], (e, r) => ok(r || null)));
            if (type === 'cable') return getOne(`SELECT id, cable_code as code, name, category, fiber_count, status, total_length_m FROM fo_cables WHERE id = ?`);
            if (type === 'closure') return getOne(`SELECT id, code, name, closure_type, status, latitude, longitude, address FROM fo_closures WHERE id = ?`);
            if (type === 'splitter') return getOne(`SELECT id, code, name, ratio, total_ports, used_ports, status, latitude, longitude FROM fo_splitters WHERE id = ?`);
            if (type === 'odp' || type === 'odc') return getOne(`SELECT id, code, name, type, capacity, used_ports, status, latitude, longitude, address FROM odps WHERE id = ?`);
            if (type === 'pole') return getOne(`SELECT id, pole_code as code, pole_code as name, pole_type, status, latitude, longitude FROM poles WHERE id = ?`);
            return null;
        });
        if (!item) return res.status(404).send('Objek infrastruktur tidak ditemukan');
        res.json({ success: true, type, data: item });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/quick-action', technicianAuth, async (req, res) => {
    try {
        const body = req.body || {};
        const action = String(body.action || '');
        const techName = (req.technician && req.technician.name) || 'teknisi';
        const result = await withDb(async (db) => {
            if (action === 'add_closure') {
                return fnmsSplice.createClosure(db, body);
            }
            if (action === 'add_cable') {
                return fnmsCable.createCable(db, body, techName);
            }
            if (action === 'report_outage') {
                return fnmsOutage.createOutage(db, body, techName);
            }
            throw new Error('Aksi field mode tidak dikenal');
        });
        res.status(201).json({ success: true, data: result });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

module.exports = router;
