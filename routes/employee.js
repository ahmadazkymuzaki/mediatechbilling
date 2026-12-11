const express = require('express');
const router = express.Router();
const employeeController = require('../controllers/employeeController');

const { technicianAuth } = require('./technicianAuth');
const { createRateLimiter } = require('../middleware/security');

const clockLimit = createRateLimiter({ windowMs: 60 * 1000, max: 30, keyPrefix: 'attendance', message: 'Terlalu banyak percobaan. Coba sesaat lagi.' });

// Employee Attendance Portal
router.get('/attendance', technicianAuth, employeeController.renderAttendancePage);
router.get('/history', technicianAuth, employeeController.renderAttendanceHistory);

// API Endpoints for Clock In & Out
router.post('/api/face-challenge', technicianAuth, clockLimit, employeeController.challenge);
router.post('/api/clock-in', technicianAuth, clockLimit, employeeController.clockIn);
router.post('/api/clock-out', technicianAuth, clockLimit, employeeController.clockOut);
router.get('/photo/:file', technicianAuth, employeeController.photo);

module.exports = router;
