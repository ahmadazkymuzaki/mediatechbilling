/**
 * Idempotent schema & backfill for Technician PSB Registration Approval Workflow.
 * Keeps `customers` table clean (no rejected rows blocking UNIQUE phone/username or inflating counts)
 * while permanently tracking PENDING_APPROVAL, APPROVED, and REJECTED submissions with Admin notes.
 */
const logger = require('../config/logger');

let schemaReadyPromise = null;

function ensureTechnicianPsbSchema(db) {
    if (schemaReadyPromise) return schemaReadyPromise;

    schemaReadyPromise = new Promise((resolve) => {
        if (!db || typeof db.serialize !== 'function') {
            return resolve(false);
        }

        db.serialize(() => {
            db.run(`
                CREATE TABLE IF NOT EXISTS technician_psb_submissions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    submission_number TEXT UNIQUE,
                    customer_id INTEGER,
                    technician_id INTEGER,
                    technician_name TEXT,
                    customer_name TEXT NOT NULL,
                    customer_phone TEXT NOT NULL,
                    customer_nik TEXT,
                    customer_username TEXT,
                    customer_email TEXT,
                    customer_address TEXT,
                    latitude TEXT,
                    longitude TEXT,
                    package_id INTEGER,
                    package_name TEXT,
                    coverage_area_id INTEGER,
                    area_name TEXT,
                    router_id INTEGER,
                    odp_id INTEGER,
                    odp_name TEXT,
                    port_number INTEGER,
                    olt_id INTEGER,
                    onu_sn TEXT,
                    onu_type TEXT,
                    pon_port TEXT,
                    onu_index INTEGER,
                    cable_type TEXT,
                    cable_length INTEGER,
                    billing_day INTEGER,
                    pppoe_username TEXT,
                    static_ip TEXT,
                    ktp_filename TEXT,
                    foto_rumah TEXT,
                    foto_modem TEXT,
                    installation_notes TEXT,
                    status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
                    rejection_reason TEXT,
                    reviewed_by TEXT,
                    reviewed_at DATETIME,
                    created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
                )
            `, (err) => {
                if (err) {
                    logger.error('[TECH-PSB] Failed creating technician_psb_submissions:', err.message);
                }
            });

            db.run(`CREATE INDEX IF NOT EXISTS idx_tech_psb_tech_id ON technician_psb_submissions(technician_id)`);
            db.run(`CREATE INDEX IF NOT EXISTS idx_tech_psb_cust_id ON technician_psb_submissions(customer_id)`);
            db.run(`CREATE INDEX IF NOT EXISTS idx_tech_psb_status ON technician_psb_submissions(status)`);

            // Backfill any existing technician registrations from customers table (idempotent)
            db.run(`
                INSERT OR IGNORE INTO technician_psb_submissions (
                    submission_number, customer_id, technician_id, technician_name,
                    customer_name, customer_phone, customer_nik, customer_username,
                    customer_email, customer_address, latitude, longitude,
                    package_id, package_name, coverage_area_id, area_name,
                    router_id, odp_id, odp_name, port_number, olt_id, onu_sn, onu_type,
                    onu_index, cable_type, cable_length, billing_day, pppoe_username,
                    static_ip, ktp_filename, foto_rumah, foto_modem, installation_notes,
                    status, reviewed_at, created_at
                )
                SELECT
                    'PSB-' || strftime('%Y%m%d', COALESCE(c.join_date, 'now')) || '-' || printf('%04d', c.id),
                    c.id,
                    c.created_by_technician_id,
                    COALESCE(t.name, 'Teknisi'),
                    c.name,
                    c.phone,
                    c.nik,
                    c.username,
                    c.email,
                    c.address,
                    CAST(c.latitude AS TEXT),
                    CAST(c.longitude AS TEXT),
                    c.package_id,
                    p.name,
                    c.coverage_area_id,
                    ca.name,
                    c.router_id,
                    c.odp_id,
                    o.name,
                    c.port_number,
                    c.olt_id,
                    c.onu_sn,
                    c.onu_type,
                    c.onu_index,
                    c.cable_type,
                    c.cable_length,
                    c.billing_day,
                    c.pppoe_username,
                    c.static_ip,
                    c.ktp_filename,
                    c.foto_rumah,
                    c.foto_modem,
                    c.cable_notes,
                    CASE
                        WHEN c.status = 'pending_approval' THEN 'PENDING_APPROVAL'
                        WHEN c.status = 'rejected' THEN 'REJECTED'
                        ELSE 'APPROVED'
                    END,
                    c.approval_date,
                    COALESCE(c.join_date, datetime('now', '+7 hours'))
                FROM customers c
                LEFT JOIN technicians t ON c.created_by_technician_id = t.id
                LEFT JOIN packages p ON c.package_id = p.id
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                LEFT JOIN odps o ON c.odp_id = o.id
                WHERE (c.created_by_technician_id IS NOT NULL OR c.registration_source = 'technician')
                  AND NOT EXISTS (
                      SELECT 1 FROM technician_psb_submissions s WHERE s.customer_id = c.id
                  )
            `, () => {
                // Sync any previously pending submissions whose customer row has already been activated
                db.run(`
                    UPDATE technician_psb_submissions
                    SET status = 'APPROVED',
                        reviewed_at = COALESCE(reviewed_at, (SELECT approval_date FROM customers c WHERE c.id = technician_psb_submissions.customer_id), datetime('now', '+7 hours'))
                    WHERE status = 'PENDING_APPROVAL'
                      AND customer_id IS NOT NULL
                      AND EXISTS (
                          SELECT 1 FROM customers c
                          WHERE c.id = technician_psb_submissions.customer_id
                            AND c.status NOT IN ('pending_approval', 'pending_verification', 'rejected')
                      )
                `, () => resolve(true));
            });
        });
    });

    return schemaReadyPromise;
}

function generateSubmissionNumber(seedId) {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const suffix = seedId
        ? String(seedId).padStart(4, '0')
        : String(Math.floor(1000 + Math.random() * 9000));
    return `PSB-${yyyy}${mm}${dd}-${suffix}`;
}

module.exports = {
    ensureTechnicianPsbSchema,
    generateSubmissionNumber
};
