const geolib = require('geolib');
const dbService = require('../services/dbService');
const face = require('../services/faceVerifyService');
const attendancePhoto = require('../utils/attendancePhoto');
const { localDate } = require('../utils/billingPeriod');
const { lateMinutes, isOvernight } = require('../utils/hrisRules');
const logger = require('../config/logger');

// Helper to fetch dynamic office settings
async function getHrisSettings() {
    const settings = {
        office_latitude: -6.1753924,
        office_longitude: 106.8271528,
        max_attendance_radius: 100
    };
    const rows = await dbService.dbAll("SELECT setting_key, setting_value FROM hris_settings WHERE setting_key IN ('office_latitude', 'office_longitude', 'max_attendance_radius')").catch(() => []);
    rows.forEach(r => {
        if (r.setting_value) settings[r.setting_key] = parseFloat(r.setting_value) || settings[r.setting_key];
    });
    return settings;
}

const todayAttendance = (userId) => dbService.dbGet('SELECT * FROM attendances WHERE user_id = ? AND date = ?', [userId, localDate(new Date())]);

// Absensi yang sedang berjalan: milik hari ini, atau shift malam kemarin yang belum ditutup
async function currentAttendance(userId) {
    const today = await todayAttendance(userId);
    if (today) return today;
    const open = await dbService.dbGet('SELECT * FROM attendances WHERE user_id = ? AND clock_out IS NULL ORDER BY clock_in DESC LIMIT 1', [userId]);
    return isOvernight(open, new Date()) ? open : undefined;
}

const todaySchedule = (userId) => dbService.dbGet('SELECT shift, assigned_area FROM schedules WHERE user_id = ? AND date = ? ORDER BY id DESC LIMIT 1', [userId, localDate(new Date())]).catch(() => undefined);

async function lateToday(userId, now) {
    const rows = await dbService.dbAll("SELECT setting_key, setting_value FROM hris_settings WHERE setting_key IN ('work_start_time', 'late_tolerance_minutes')").catch(() => []);
    const value = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
    const schedule = await todaySchedule(userId);
    return lateMinutes(now, { workStart: value.work_start_time, tolerance: value.late_tolerance_minutes, shift: schedule?.shift });
}

exports.renderAttendancePage = async (req, res) => {
    try {
        // Identitas selalu dari sesi teknisi yang login
        const attendance = await currentAttendance(req.technician.id);
        if (attendance && attendance.clock_out) return res.redirect('/employee/history');
        const settings = await getHrisSettings();
        res.render('employee/attendance', {
            officeLat: settings.office_latitude,
            officeLng: settings.office_longitude,
            maxDistance: settings.max_attendance_radius,
            userName: req.technician.name,
            technician: req.technician,
            faceEnrolled: !!(await face.descriptorsOf(req.technician.id)),
            schedule: await todaySchedule(req.technician.id),
            attendance: attendance // undefined if not clocked in
        });
    } catch (error) {
        logger.error(`[ABSENSI] halaman: ${error.message}`);
        res.status(500).send('Gagal membuka halaman absensi');
    }
};

exports.renderAttendanceHistory = async (req, res) => {
    const history = await dbService.dbAll('SELECT * FROM attendances WHERE user_id = ? ORDER BY date DESC, clock_in DESC LIMIT 30', [req.technician.id]).catch(() => []);
    res.render('employee/history', {
        title: 'Riwayat Absensi',
        history,
        userName: req.technician.name,
        technician: req.technician
    });
};

exports.challenge = async (req, res) => {
    const enrolled = !!(await face.descriptorsOf(req.technician.id));
    res.json({ success: true, enrolled, challenge: enrolled ? face.createChallenge(req.technician.id) : null });
};

// Jarak ke kantor; null bila koordinat tidak valid
async function checkDistance(lat, lng) {
    const point = { latitude: parseFloat(lat), longitude: parseFloat(lng) };
    if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) return null;
    const settings = await getHrisSettings();
    const distance = geolib.getDistance(point, { latitude: settings.office_latitude, longitude: settings.office_longitude });
    return { distance, max: settings.max_attendance_radius };
}

function sendError(res, error, fallback) {
    if (!error.status) logger.error(`[ABSENSI] ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : fallback });
}

async function recordFace(attendanceId, type, score) {
    if (score === null) return;
    await dbService.dbRun('INSERT INTO attendance_face_checks (attendance_id, type, distance) VALUES (?, ?, ?)', [attendanceId, type, score]);
}

exports.clockIn = async (req, res) => {
    try {
        const userId = req.technician.id; // jangan percaya ID dari browser
        const { base64Photo, turnPhoto, challengeId, lat, lng } = req.body;
        const location = await checkDistance(lat, lng);
        if (!base64Photo || !location) return res.status(400).json({ success: false, message: 'Data presensi tidak lengkap' });
        if (await todayAttendance(userId)) return res.status(400).json({ success: false, message: 'Anda sudah melakukan Clock In hari ini.' });
        if (location.distance > location.max) {
            return res.status(403).json({ success: false, message: `Gagal Clock In: Anda berada ${location.distance} meter dari kantor (max ${location.max}m).` });
        }

        const matches = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(base64Photo));
        if (!matches) return res.status(400).json({ success: false, message: 'Format foto tidak valid' });
        const score = await face.verify(userId, { photo: base64Photo, turnPhoto, challengeId });

        const filename = await attendancePhoto.save(userId, Buffer.from(matches[1], 'base64'));
        const now = new Date();
        const date = localDate(now);
        const late = await lateToday(userId, now);
        const inserted = await dbService.dbRun(`INSERT INTO attendances (user_id, date, clock_in, photo_in, lat_in, lng_in, status)
            SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM attendances WHERE user_id = ? AND date = ?)`,
            [userId, date, now.toISOString(), filename, lat, lng, late ? 'Telat' : 'Hadir', userId, date]);
        if (!inserted.changes) return res.status(400).json({ success: false, message: 'Anda sudah melakukan Clock In hari ini.' });
        await recordFace(inserted.lastID ?? inserted.id, 'in', score);
        res.json({ success: true, message: late ? `Berhasil Clock In (terlambat ${late} menit)` : 'Berhasil Clock In', distance: location.distance, faceVerified: score !== null });
    } catch (error) {
        sendError(res, error, 'Gagal mencatat presensi');
    }
};

exports.clockOut = async (req, res) => {
    try {
        const userId = req.technician.id;
        const { base64Photo, turnPhoto, challengeId, lat, lng } = req.body;
        const location = await checkDistance(lat, lng);
        if (!location) return res.status(400).json({ success: false, message: 'Data presensi tidak lengkap' });
        if (location.distance > location.max) {
            return res.status(403).json({ success: false, message: `Gagal Clock Out: Anda berada ${location.distance} meter dari kantor (max ${location.max}m).` });
        }
        const attendance = await currentAttendance(userId);
        if (!attendance || attendance.clock_out) return res.status(400).json({ success: false, message: 'Belum Clock In hari ini atau sudah Clock Out' });
        const score = await face.verify(userId, { photo: base64Photo, turnPhoto, challengeId });
        await dbService.dbRun('UPDATE attendances SET clock_out = ? WHERE id = ? AND clock_out IS NULL', [new Date().toISOString(), attendance.id]);
        await recordFace(attendance.id, 'out', score);
        res.json({ success: true, message: 'Berhasil Clock Out', distance: location.distance, faceVerified: score !== null });
    } catch (error) {
        sendError(res, error, 'Gagal update presensi');
    }
};

exports.photo = (req, res) => attendancePhoto.send(res, req.params.file, req.technician.id);
