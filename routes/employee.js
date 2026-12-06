const express = require('express');
const router = express.Router();
const employeeController = require('../controllers/employeeController');

const { technicianAuth } = require('./technicianAuth');

// Employee Attendance Portal
router.get('/attendance', technicianAuth, employeeController.renderAttendancePage);
router.get('/history', technicianAuth, employeeController.renderAttendanceHistory);

// API Endpoints for Clock In & Out
router.post('/api/clock-in', technicianAuth, employeeController.clockIn);
router.post('/api/clock-out', technicianAuth, employeeController.clockOut);

module.exports = router;
