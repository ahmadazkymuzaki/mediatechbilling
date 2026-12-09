const path = require('path');
const { getClientIp } = require('../utils/ipSecurityUtils');
const db = require('../services/database');
const auditService = require('../services/auditService');

const STAFF_ONLY_PREFIXES = [
    '/uploads/expenses', '/public/uploads/expenses',
    '/uploads/remittances', '/public/uploads/remittances',
    '/uploads/gold_assets', '/public/uploads/gold_assets',
    '/uploads/ktp_temp', '/public/uploads/ktp_temp'
];

/**
 * Middleware restricted access to sensitive upload folders.
 * Staff (Admin/Collector/Technician) can view operational folders;
 * Customers may only view files belonging to their own account/invoices.
 */
function protectSensitiveFiles(req, res, next) {
    const filePath = (req.originalUrl || req.url || '').split('?')[0];
    const lowerPath = filePath.toLowerCase();

    // 1. Admin session
    if (req.session && req.session.isAdmin) {
        return next();
    }

    // 2. Technician session
    if (req.session && req.session.technicianSessionId) {
        return next();
    }

    // 3. Collector session (allow payment/receipt/remittance/customer folders, block expenses/gold_assets)
    if (req.session && req.session.collectorToken) {
        if (!lowerPath.includes('/expenses') && !lowerPath.includes('/gold_assets')) {
            return next();
        }
        auditService.logSecurityIncident({
            req,
            eventType: 'UNAUTHORIZED_ACCESS',
            severity: 'HIGH',
            riskScore: 80,
            actorRole: 'Collector',
            targetResource: filePath,
            description: `Collector attempted unauthorized access to restricted upload folder: ${filePath}`,
            status: 'BLOCKED'
        }).catch(() => {});
        return res.status(403).send('Akses ditolak');
    }

    // 4. Customer session: strict ownership check & block staff-only folders
    if (req.session && (req.session.phone || req.session.customer_username)) {
        if (STAFF_ONLY_PREFIXES.some(p => lowerPath.startsWith(p))) {
            auditService.logSecurityIncident({
                req,
                eventType: 'IDOR_ATTEMPT',
                severity: 'HIGH',
                riskScore: 85,
                actorRole: 'Customer',
                targetResource: filePath,
                description: `Customer attempted access to staff-only upload path: ${filePath}`,
                status: 'BLOCKED'
            }).catch(() => {});
            return res.status(403).send('Akses ditolak');
        }

        const requestedFile = path.basename(filePath);
        if (!requestedFile || requestedFile === '.' || requestedFile === '..') {
            return res.status(403).send('Akses ditolak');
        }

        const phone = req.session.phone || '';
        const username = req.session.customer_username || '';

        db.get(
            `SELECT c.id FROM customers c
             LEFT JOIN invoices i ON i.customer_id = c.id
             WHERE (c.phone = ? OR c.username = ?)
               AND (
                   c.ktp_photo = ? OR c.ktp_photo LIKE ? OR
                   c.photo = ? OR c.photo LIKE ? OR
                   i.payment_proof = ? OR i.payment_proof LIKE ?
               )
             LIMIT 1`,
            [
                phone, username,
                requestedFile, `%/${requestedFile}`,
                requestedFile, `%/${requestedFile}`,
                requestedFile, `%/${requestedFile}`
            ],
            (err, row) => {
                if (!err && row) {
                    return next();
                }
                console.warn(`[SECURITY] IDOR blocked on sensitive file: ${filePath} for customer ${phone || username}`);
                auditService.logSecurityIncident({
                    req,
                    eventType: 'IDOR_ATTEMPT',
                    severity: 'HIGH',
                    riskScore: 85,
                    actorRole: 'Customer',
                    targetResource: filePath,
                    description: `Blocked IDOR file access attempt to ${filePath}`,
                    status: 'BLOCKED'
                }).catch(() => {});
                return res.status(403).send('Akses ditolak: File bukan milik Anda.');
            }
        );
        return;
    }

    // Log unauthorized access attempt
    console.warn(`[SECURITY] Unauthorized access attempt to sensitive file: ${filePath} from IP: ${getClientIp(req)}`);
    auditService.logSecurityIncident({
        req,
        eventType: 'UNAUTHORIZED_ACCESS',
        severity: 'WARNING',
        riskScore: 60,
        targetResource: filePath,
        description: `Unauthenticated access attempt to private upload ${filePath}`,
        status: 'BLOCKED'
    }).catch(() => {});

    return res.status(403).send(`
        <div style="font-family: sans-serif; text-align: center; padding: 50px;">
            <h1 style="color: #d32f2f;">Akses Ditolak</h1>
            <p>Maaf, folder atau file ini bersifat privat dan memerlukan login untuk mengaksesnya.</p>
            <hr style="width: 50px; border: 1px solid #eee;">
            <p style="color: #666; font-size: 0.9em;">MediaTech Digital Security System</p>
        </div>
    `);
}

module.exports = { protectSensitiveFiles };
