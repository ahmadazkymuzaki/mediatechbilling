const dbService = require('../services/dbService');
const { localDate } = require('../utils/billingPeriod');
const { invalidSetting } = require('../utils/hrisRules');

// Koneksi bersama (menghormati DB_PATH); diambil saat dipakai
const db = {
    all: (...args) => dbService.getDb().all(...args),
    get: (...args) => dbService.getDb().get(...args),
    run: (...args) => dbService.getDb().run(...args)
};

// ==== SCHEDULES ====

exports.getSchedules = (req, res) => {
    // Get all technicians for the dropdown
    db.all("SELECT id, name, phone as username FROM technicians", [], (err, technicians) => {
        if (err) return res.status(500).send("Error fetching technicians");

        // Get all schedules joined with users
        const sql = `
            SELECT s.*, t.name as technician_name 
            FROM schedules s 
            JOIN technicians t ON s.user_id = t.id 
            ORDER BY s.date DESC
        `;
        db.all(sql, [], (err, schedules) => {
            if (err) return res.status(500).send("Error fetching schedules");
            res.render('admin/hris/schedules', {
                title: 'Penjadwalan Teknisi',
                technicians: technicians || [],
                schedules: schedules || [],
                path: req.originalUrl
            });
        });
    });
};

exports.addSchedule = (req, res) => {
    const { user_id, date, shift, assigned_area } = req.body;
    if(!user_id || !date || !shift) {
        return res.status(400).send("Data tidak lengkap");
    }

    const sql = `INSERT INTO schedules (user_id, date, shift, assigned_area) VALUES (?, ?, ?, ?)`;
    db.run(sql, [user_id, date, shift, assigned_area], function(err) {
        if(err) {
            console.error("Add Schedule Error:", err);
            return res.status(500).send("Gagal menyimpan jadwal");
        }
        res.redirect('/admin/hris/schedules');
    });
};

exports.deleteSchedule = (req, res) => {
    const { id } = req.params;
    db.run("DELETE FROM schedules WHERE id = ?", [id], (err) => {
        if(err) console.error("Delete Schedule Error:", err);
        res.redirect('/admin/hris/schedules');
    });
};

// ==== PAYROLLS ====

exports.getPayrolls = async (req, res) => {
    const allowance = await dbService.dbGet("SELECT setting_value FROM hris_settings WHERE setting_key = 'base_allowance'").catch(() => null);
    db.all("SELECT id, name, phone as username, base_salary FROM technicians WHERE is_active = 1 ORDER BY name", [], (err, employees) => {
        if (err) return res.status(500).send("Error fetching employees");

        const sql = `
            SELECT p.*, t.name as employee_name, t.phone as employee_username
            FROM payrolls p 
            JOIN technicians t ON p.user_id = t.id 
            ORDER BY p.year DESC, p.month DESC
        `;
        db.all(sql, [], (err, payrolls) => {
            if (err) return res.status(500).send("Error fetching payrolls");
            res.render('admin/hris/payrolls', {
                title: 'Sistem Penggajian',
                employees: employees || [],
                payrolls: payrolls || [],
                defaultAllowance: Number(allowance?.setting_value) || 0,
                today: localDate(new Date()),
                result: String(req.query?.result || ''),
                path: req.originalUrl
            });
        });
    });
};

exports.generatePayroll = (req, res) => {
    const { user_id, month, year, allowance, deduction } = req.body;
    const back = (result) => res.redirect(`/admin/hris/payrolls?result=${result}`);
    const valid = Number(user_id) > 0 && Number.isInteger(Number(month)) && month >= 1 && month <= 12
        && Number(year) >= 2000 && Number(year) <= 2100 && Number(allowance || 0) >= 0 && Number(deduction || 0) >= 0;
    if (!valid) return back('invalid');
    
    // First, verify if payroll already exists
    db.get("SELECT id FROM payrolls WHERE user_id = ? AND month = ? AND year = ?", [user_id, month, year], (err, existing) => {
        if (existing) {
            return back('exists');
        }

        // Fetch HRIS settings (specifically late_penalty)
        db.all("SELECT setting_key, setting_value FROM hris_settings", [], (err, settings) => {
            if (err) return res.status(500).send("Gagal fetch pengaturan HRIS");
            
            const hrisConfig = {};
            settings.forEach(s => hrisConfig[s.setting_key] = s.setting_value);
            const latePenalty = parseFloat(hrisConfig.late_penalty) || 10000;

            // Fetch Base Salary
            db.get("SELECT base_salary FROM technicians WHERE id = ?", [user_id], (err, user) => {
                if (err || !user) return res.status(500).send("Gagal fetch data user");
                
                const base_salary = parseFloat(user.base_salary) || 0;
                const parsedAllowance = parseFloat(allowance) || 0;
                const parsedDeduction = parseFloat(deduction) || 0;

                // Count Attendances
                const startStr = `${year}-${String(month).padStart(2, '0')}-01`;
                const endStr = `${year}-${String(month).padStart(2, '0')}-31`;

                const sqlCount = `SELECT status, COUNT(*) as count FROM attendances WHERE user_id = ? AND date BETWEEN ? AND ? GROUP BY status`;
                db.all(sqlCount, [user_id, startStr, endStr], (err, rows) => {
                    if(err) return res.status(500).send("Gagal menghitung presensi: " + err.message);

                    let lateCount = 0;
                    rows.forEach(r => {
                        if (r.status.toLowerCase() == 'telat') lateCount += r.count;
                    });

                    const autoTelatDeduction = lateCount * latePenalty;
                    const totalDeduction = parsedDeduction + autoTelatDeduction;
                    const net_salary = base_salary + parsedAllowance - totalDeduction;
                    if (net_salary < 0) return back('negative');

                    const sqlInsert = `
                        INSERT INTO payrolls (user_id, month, year, basic_salary, allowance, deduction, net_salary, status)
                        VALUES (?, ?, ?, ?, ?, ?, ?, 'Paid')
                    `;
                    db.run(sqlInsert, [user_id, month, year, base_salary, parsedAllowance, totalDeduction, net_salary], function(err) {
                        if(err) return res.status(500).send("Gagal generate gaji: " + err.message);
                        back('ok');
                    });
                });
            });
        });
    });
};

exports.deletePayroll = (req, res) => {
    const { id } = req.params;
    db.run("DELETE FROM payrolls WHERE id = ?", [id], (err) => {
        if(err) {
            console.error("Delete Payroll Error:", err);
            return res.status(500).send("Gagal menghapus data gaji");
        }
        res.redirect('/admin/hris/payrolls');
    });
};

exports.printSlip = (req, res) => {
    const { id } = req.params;
    
    // Fetch detailed payroll info
    const sql = `
        SELECT p.*, t.name, t.role, t.phone as username 
        FROM payrolls p 
        JOIN technicians t ON p.user_id = t.id 
        WHERE p.id = ?
    `;
    db.get(sql, [id], (err, slip) => {
        if(err || !slip) return res.status(404).send("Slip gaji tidak ditemukan");

        // Define indonesian months
        const months = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
        slip.monthName = months[slip.month - 1];

        res.render('admin/hris/payroll-slip', {
            title: `Slip Gaji - ${slip.name}`,
            slip: slip,
            layout: false // It's a print view! No need for heavy sidebar layouts
        });
    });
};

// ==== ATTENDANCES ====

exports.getAttendances = async (req, res) => {
    try {
        const month = /^\d{4}-(0[1-9]|1[0-2])$|^all$/.test(req.query?.month || '') ? req.query.month : localDate(new Date()).slice(0, 7);
        const where = month === 'all' ? '' : 'WHERE substr(a.date, 1, 7) = ?';
        const attendances = await dbService.dbAll(`SELECT a.*, COALESCE(t.name, 'Unknown') as employee_name
            FROM attendances a LEFT JOIN technicians t ON a.user_id = t.id ${where}
            ORDER BY a.date DESC, a.clock_in DESC`, month === 'all' ? [] : [month]);
        const recap = new Map();
        for (const row of attendances) {
            const item = recap.get(row.user_id) || { name: row.employee_name, total: 0, late: 0, open: 0 };
            item.total += 1;
            if (String(row.status).toLowerCase() === 'telat') item.late += 1;
            if (!row.clock_out) item.open += 1;
            recap.set(row.user_id, item);
        }
        res.render('admin/hris/attendances', {
            title: 'Data Absensi Harian',
            attendances,
            recap: [...recap.values()].sort((x, y) => x.name.localeCompare(y.name)),
            month,
            page: 'hris_attendances',
            path: req.originalUrl
        });
    } catch (err) {
        require('../config/logger').error(`[HRIS] absensi: ${err.message}`);
        res.status(500).send('Gagal memuat data absensi');
    }
};

// ==== SETTINGS ====

exports.getSettings = async (req, res) => {
    try {
        // Isi nilai bawaan yang belum ada; nilai yang sudah disimpan tidak ditimpa
        await dbService.dbRun(`INSERT OR IGNORE INTO hris_settings (setting_key, setting_value, description) VALUES
            ('office_latitude', '-6.1753924', 'Latitude Titik Pusat Kantor (Presensi)'),
            ('office_longitude', '106.8271528', 'Longitude Titik Pusat Kantor (Presensi)'),
            ('max_attendance_radius', '100', 'Radius Maksimal Presensi (Meter)'),
            ('work_start_time', '', 'Jam masuk kantor (kosong = keterlambatan tidak dinilai)'),
            ('late_tolerance_minutes', '15', 'Toleransi keterlambatan (menit)')`);
        res.render('admin/hris/settings', {
            title: 'Konfigurasi HRIS',
            settings: await dbService.dbAll('SELECT * FROM hris_settings'),
            saved: req.query?.saved === '1',
            invalid: String(req.query?.invalid || ''),
            path: req.originalUrl
        });
    } catch (err) {
        require('../config/logger').error(`[HRIS] pengaturan: ${err.message}`);
        res.status(500).send('Gagal ambil data pengaturan');
    }
};

exports.updateSettings = async (req, res) => {
    const { settings } = req.body; // { key: value }
    if (!settings) return res.redirect('/admin/hris/settings');
    const invalid = invalidSetting(settings);
    if (invalid) return res.redirect(`/admin/hris/settings?invalid=${encodeURIComponent(invalid)}`);
    try {
        for (const [key, value] of Object.entries(settings)) {
            await dbService.dbRun('UPDATE hris_settings SET setting_value = ? WHERE setting_key = ?', [String(value).trim(), key]);
        }
        res.redirect('/admin/hris/settings?saved=1');
    } catch (err) {
        require('../config/logger').error(`[HRIS] simpan pengaturan: ${err.message}`);
        res.status(500).send('Gagal menyimpan pengaturan');
    }
};

exports.deleteAttendance = (req, res) => {
    const { id } = req.params;
    db.run("DELETE FROM attendances WHERE id = ?", [id], (err) => {
        if(err) {
            console.error("Delete Attendance Error:", err);
            return res.status(500).send("Gagal menghapus data presensi");
        }
        res.redirect('/admin/hris/attendances');
    });
};
