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

module.exports = router;
