const express = require('express');
const router = express.Router();
const hrisController = require('../controllers/hrisController');

// ==== 1. SCHEDULES ====
router.get('/schedules', hrisController.getSchedules);
router.post('/schedules', hrisController.addSchedule);
router.post('/schedules/delete/:id', hrisController.deleteSchedule);

// ==== 2. PAYROLLS ====
router.get('/payrolls', hrisController.getPayrolls);
router.post('/payrolls/generate', hrisController.generatePayroll);
router.post('/payrolls/delete/:id', hrisController.deletePayroll);
router.get('/payrolls/slip/:id', hrisController.printSlip);

// ==== 3. SETTINGS ====
router.get('/settings', hrisController.getSettings);
router.post('/settings', hrisController.updateSettings);

// ==== 4. ATTENDANCES ====
router.get('/attendances', hrisController.getAttendances);
router.post('/attendances/delete/:id', hrisController.deleteAttendance);
router.get('/attendances/photo/:file', (req, res) => require('../utils/attendancePhoto').send(res, req.params.file));

// ==== 5. DATA WAJAH TEKNISI ====
const face = require('../services/faceVerifyService');
const dbService = require('../services/dbService');

router.get('/faces', async (req, res) => {
    try {
        await face.ensureSchema();
        const technicians = await dbService.dbAll(`SELECT t.id, t.name, t.role, f.updated_at, f.enrolled_by FROM technicians t
            LEFT JOIN employee_faces f ON f.technician_id = t.id WHERE t.is_active = 1 ORDER BY t.name`);
        res.render('admin/hris/faces', { title: 'Data Wajah Teknisi', technicians, page: 'hris_attendances', path: req.originalUrl });
    } catch (error) {
        require('../config/logger').error(`[FACE] daftar: ${error.message}`);
        res.status(500).send('Gagal memuat data wajah');
    }
});

router.post('/faces/:id', async (req, res) => {
    try {
        const technician = await dbService.dbGet('SELECT id FROM technicians WHERE id = ? AND is_active = 1', [Number(req.params.id) || 0]);
        if (!technician) return res.status(404).json({ success: false, message: 'Teknisi tidak ditemukan.' });
        if (req.body.consent !== true) return res.status(400).json({ success: false, message: 'Persetujuan teknisi wajib dicentang.' });
        await face.enroll(technician.id, req.body.photos, req.session?.adminUser || 'admin');
        res.json({ success: true, message: 'Wajah berhasil didaftarkan.' });
    } catch (error) {
        if (!error.status) require('../config/logger').error(`[FACE] daftar wajah: ${error.message}`);
        res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Gagal mendaftarkan wajah.' });
    }
});

router.post('/faces/:id/delete', async (req, res) => {
    try {
        await face.remove(Number(req.params.id) || 0);
        res.json({ success: true });
    } catch (error) {
        require('../config/logger').error(`[FACE] hapus: ${error.message}`);
        res.status(500).json({ success: false, message: 'Gagal menghapus data wajah.' });
    }
});

module.exports = router;
