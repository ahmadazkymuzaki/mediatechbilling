const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const geolib = require('geolib');

// Connect to the DB manually or use central billing module. Since billing.js exports a bunch of complex stuff, we can just connect here for HRIS:
const dbPath = path.join(__dirname, '../data/billing.db');
const db = new sqlite3.Database(dbPath);

// Helper to fetch dynamic office settings
function getHrisSettings(callback) {
    db.all("SELECT setting_key, setting_value FROM hris_settings WHERE setting_key IN ('office_latitude', 'office_longitude', 'max_attendance_radius')", [], (err, rows) => {
        const settings = {
            office_latitude: -6.1753924,
            office_longitude: 106.8271528,
            max_attendance_radius: 100
        };
        if (rows && !err) {
            rows.forEach(r => {
                if(r.setting_value) settings[r.setting_key] = parseFloat(r.setting_value) || settings[r.setting_key];
            });
        }
        callback(settings);
    });
}
exports.renderAttendancePage = (req, res) => {
    // Access technician ID authenticated via technicianAuth
    let user_id = req.technician ? req.technician.id : 1; 
    let user_name = req.technician ? req.technician.name : 'Teknisi';
    
    const dateStr = new Date().toISOString().slice(0, 10);

    // Check if already clocked in/out today
    db.get("SELECT * FROM attendances WHERE user_id = ? AND date = ?", [user_id, dateStr], (err, attendance) => {
        if (attendance && attendance.clock_out) {
            // Already clocked out for today, go to history
            return res.redirect('/employee/history');
        }

        getHrisSettings((settings) => {
            res.render('employee/attendance', { 
                officeLat: settings.office_latitude,
                officeLng: settings.office_longitude,
                maxDistance: settings.max_attendance_radius,
                userId: user_id,
                userName: user_name,
                attendance: attendance // null if not clocked in, object if clocked in but not out
            });
        });
    });
};

exports.renderAttendanceHistory = (req, res) => {
    let user_id = req.technician ? req.technician.id : 1;
    let user_name = req.technician ? req.technician.name : 'Teknisi';

    const sql = `SELECT * FROM attendances WHERE user_id = ? ORDER BY date DESC, clock_in DESC LIMIT 30`;
    db.all(sql, [user_id], (err, history) => {
        res.render('employee/history', {
            title: 'Riwayat Absensi',
            history: history || [],
            userName: user_name,
            technician: req.technician
        });
    });
};

exports.clockIn = (req, res) => {
    const { user_id, base64Photo, lat, lng } = req.body;
    
    if (!user_id || !base64Photo || !lat || !lng) {
        return res.status(400).json({ success: false, message: 'Data presensi tidak lengkap' });
    }

    const dateStr = new Date().toISOString().slice(0, 10);
    
    // Check if already clocked in today
    db.get("SELECT id FROM attendances WHERE user_id = ? AND date = ?", [user_id, dateStr], (err, existing) => {
        if (existing) {
            return res.status(400).json({ success: false, message: 'Anda sudah melakukan Clock In hari ini.' });
        }

    getHrisSettings((settings) => {
        const officeLocation = { latitude: settings.office_latitude, longitude: settings.office_longitude };
        const maxDistance = settings.max_attendance_radius;

        // Check Distance via Geolib
        const distance = geolib.getDistance(
            { latitude: parseFloat(lat), longitude: parseFloat(lng) },
            officeLocation
        );

        let status = 'Hadir';
        if (distance > maxDistance) {
            return res.status(403).json({ 
                success: false, 
                message: `Gagal Clock In: Anda berada ${distance} meter dari kantor (max ${maxDistance}m).`
            });
        }

        // Convert Base64 to Buffer and save
    const matches = base64Photo.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    if (!matches || matches.length !== 3) {
        return res.status(400).json({ success: false, message: 'Format foto tidak valid' });
    }

    const imageBuffer = Buffer.from(matches[2], 'base64');
    const uploadDir = path.join(__dirname, '../public/uploads/attendances');
    
    // Ensure dir exists
    if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
    }

    const filename = `clock_in_${user_id}_${Date.now()}.jpg`;
    const filePath = path.join(uploadDir, filename);

    fs.writeFile(filePath, imageBuffer, (err) => {
        if (err) {
            console.error('Save photo error:', err);
            return res.status(500).json({ success: false, message: 'Gagal menyimpan foto' });
        }

        const dateStr = new Date().toISOString().slice(0, 10);
        const clockInTime = new Date().toISOString();

        const sql = `INSERT INTO attendances (user_id, date, clock_in, photo_in, lat_in, lng_in, status)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`;
        
        db.run(sql, [user_id, dateStr, clockInTime, filename, lat, lng, status], function(err) {
            if (err) {
                console.error('DB Insert error:', err);
                return res.status(500).json({ success: false, message: 'Gagal mencatat presensi' });
            }
            res.json({ success: true, message: 'Berhasil Clock In', distance: distance });
        });
    });
        }); // end getHrisSettings
    }); // end db.get
};

exports.clockOut = (req, res) => {
    // For clock out, we usually just update the exiting attendance record of that day
    const { user_id, lat, lng } = req.body;

    getHrisSettings((settings) => {
        const officeLocation = { latitude: settings.office_latitude, longitude: settings.office_longitude };
        const maxDistance = settings.max_attendance_radius;

        const distance = geolib.getDistance(
            { latitude: parseFloat(lat), longitude: parseFloat(lng) },
            officeLocation
        );

        if (distance > maxDistance) {
            return res.status(403).json({ 
                success: false, 
                message: `Gagal Clock Out: Anda berada ${distance} meter dari kantor (max ${maxDistance}m).`
            });
        }

        const dateStr = new Date().toISOString().slice(0, 10);
    const clockOutTime = new Date().toISOString();

    const sql = `UPDATE attendances SET clock_out = ? WHERE user_id = ? AND date = ? AND clock_out IS NULL`;
    
    db.run(sql, [clockOutTime, user_id, dateStr], function(err) {
        if (err) {
            return res.status(500).json({ success: false, message: 'Gagal update presensi' });
        }
        if (this.changes === 0) {
            return res.status(400).json({ success: false, message: 'Belum Clock In hari ini atau sudah Clock Out' });
        }
        res.json({ success: true, message: 'Berhasil Clock Out', distance: distance });
    });
    }); // end getHrisSettings
};
