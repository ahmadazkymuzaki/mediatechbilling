const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.join(__dirname, '../data/billing.db');
const db = new sqlite3.Database(dbPath);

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

exports.getPayrolls = (req, res) => {
    db.all("SELECT id, name, phone as username FROM technicians", [], (err, employees) => {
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
                path: req.originalUrl
            });
        });
    });
};

exports.generatePayroll = (req, res) => {
    const { user_id, month, year, allowance, deduction } = req.body;
    
    // First, verify if payroll already exists
    db.get("SELECT id FROM payrolls WHERE user_id = ? AND month = ? AND year = ?", [user_id, month, year], (err, existing) => {
        if (existing) {
            return res.status(400).send("Gaji untuk bulan ini sudah digenerate!");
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

                    const sqlInsert = `
                        INSERT INTO payrolls (user_id, month, year, basic_salary, allowance, deduction, net_salary, status)
                        VALUES (?, ?, ?, ?, ?, ?, ?, 'Paid')
                    `;
                    db.run(sqlInsert, [user_id, month, year, base_salary, parsedAllowance, totalDeduction, net_salary], function(err) {
                        if(err) return res.status(500).send("Gagal generate gaji: " + err.message);
                        res.redirect('/admin/hris/payrolls');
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

exports.getAttendances = (req, res) => {
    const sql = `
        SELECT a.*, COALESCE(t.name, 'Unknown') as employee_name
        FROM attendances a
        LEFT JOIN technicians t ON a.user_id = t.id
        ORDER BY a.date DESC, a.clock_in DESC
    `;
    
    db.all(sql, [], (err, attendances) => {
        if (err) return res.status(500).send("Error fetching attendances: " + err.message);
        res.render('admin/hris/attendances', {
            title: 'Data Absensi Harian',
            attendances: attendances || [],
            page: 'hris_attendances',
            path: req.originalUrl
        });
    });
};

// ==== SETTINGS ====

exports.getSettings = (req, res) => {
    // Seed missing defaults for attendance configuration
    const seedSql = `
    INSERT OR IGNORE INTO hris_settings (setting_key, setting_value, description) VALUES 
    ('office_latitude', '-6.1753924', 'Latitude Titik Pusat Kantor (Presensi)'),
    ('office_longitude', '106.8271528', 'Longitude Titik Pusat Kantor (Presensi)'),
    ('max_attendance_radius', '100', 'Radius Maksimal Presensi (Meter)');
    `;
    
    db.run(seedSql, (err) => {
        if (err) console.error("Error seeding HRIS settings:", err);
        
        db.all("SELECT * FROM hris_settings", [], (err, settings) => {
            if (err) return res.status(500).send("Gagal ambil data pengaturan");
            
            res.render('admin/hris/settings', {
                title: 'Konfigurasi HRIS',
                settings: settings || [],
                path: req.originalUrl
            });
        });
    });
};

exports.updateSettings = (req, res) => {
    const { settings } = req.body; // Expecting an object { key: value }
    
    if(!settings) return res.redirect('/admin/hris/settings');

    const keys = Object.keys(settings);
    let completed = 0;
    
    keys.forEach(key => {
        db.run("UPDATE hris_settings SET setting_value = ? WHERE setting_key = ?", [settings[key], key], (err) => {
            completed++;
            if(completed === keys.length) {
                res.redirect('/admin/hris/settings');
            }
        });
    });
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
