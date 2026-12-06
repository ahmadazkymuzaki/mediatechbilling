const dbService = require('./dbService');
const logger = require('../config/logger');
const auditService = require('./auditService');

const ROLE_DISPLAY_MAP = {
    admin: 'Admin',
    collector: 'Collector',
    cashier: 'Cashier',
    technician: 'Technician',
    customer: 'Customer',
    agent: 'Agent',
    telegram: 'Telegram'
};

class AuthHistoryService {
    /**
     * Log a login attempt
     * @param {Object} data - Login attempt data
     * @param {string} data.user_id - Unique ID of the user (username or ID)
     * @param {string} data.user_type - Type of user (admin, customer, collector, technician, agent, cashier, telegram)
     * @param {string} data.username - Display name/username
     * @param {string} data.ip_address - Client IP address
     * @param {string} data.user_agent - Client User Agent
     * @param {string} data.status - success or failed
     * @param {string} data.message - Optional message (e.g. error details)
     */
    async logLogin(data) {
        try {
            const { user_id, user_type, username, ip_address, user_agent, status, message, req, requestId } = data;
            const cleanIp = String(ip_address || 'unknown').replace('::ffff:', '');
            const sql = `INSERT INTO login_history (user_id, user_type, username, ip_address, user_agent, status, message, created_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now', '+7 hours'))`;
            await dbService.dbRun(sql, [
                user_id || null,
                user_type,
                username || null,
                cleanIp,
                user_agent || 'unknown',
                status,
                message || null
            ]);

            const roleName = ROLE_DISPLAY_MAP[String(user_type || '').toLowerCase()] || 'Customer';
            const isSuccess = String(status || '').toLowerCase() === 'success';
            const isBlocked = String(status || '').toLowerCase() === 'blocked';
            const action = isSuccess ? 'LOGIN_SUCCESS' : 'LOGIN_FAILED';
            const severity = isSuccess ? 'INFO' : isBlocked ? 'ERROR' : 'WARNING';

            await auditService.logActivity({
                req,
                requestId,
                actorType: 'human',
                actorRole: roleName,
                actorId: user_id != null ? String(user_id) : (username ? String(username) : null),
                actorName: username != null ? String(username) : (user_id != null ? String(user_id) : roleName),
                action,
                module: 'AUTH',
                resourceType: 'SESSION',
                resourceId: username ? String(username) : (user_id ? String(user_id) : null),
                description: message || `${roleName} ${isSuccess ? 'berhasil login' : 'gagal login'}`,
                ipAddress: cleanIp !== 'unknown' ? cleanIp : undefined,
                userAgent: user_agent !== 'unknown' ? user_agent : undefined,
                status: isSuccess ? 'SUCCESS' : (isBlocked ? 'BLOCKED' : 'FAILED'),
                severity,
                isSecurityEvent: !isSuccess
            });

            if (!isSuccess) {
                await auditService.logSecurityIncident({
                    req,
                    requestId,
                    eventType: isBlocked ? 'LOGIN_BLOCKED' : 'LOGIN_FAILED',
                    severity: isBlocked ? 'HIGH' : 'WARNING',
                    riskScore: isBlocked ? 80 : 45,
                    actorType: 'human',
                    actorRole: roleName,
                    actorId: user_id != null ? String(user_id) : null,
                    actorName: username || user_id || roleName,
                    ipAddress: cleanIp !== 'unknown' ? cleanIp : undefined,
                    userAgent: user_agent !== 'unknown' ? user_agent : undefined,
                    targetResource: `portal:${String(user_type || '').toLowerCase()}`,
                    description: message || `Percobaan login gagal pada portal ${roleName}`,
                    status: isBlocked ? 'BLOCKED' : 'FAILED',
                    skipActivityMirror: true
                });
            }
        } catch (error) {
            logger.error(`[AUTH_HISTORY] Failed to log login attempt: ${error.message}`);
        }
    }

    /**
     * Get login history with filters
     * @param {Object} filters - Filter options
     */
    async getLoginHistory(filters = {}) {
        let sql = `SELECT * FROM login_history WHERE 1=1`;
        const params = [];

        if (filters.user_type) {
            sql += ` AND user_type = ?`;
            params.push(filters.user_type);
        }
        if (filters.status) {
            sql += ` AND status = ?`;
            params.push(filters.status);
        }
        if (filters.q) {
            sql += ` AND (username LIKE ? OR user_id LIKE ? OR ip_address LIKE ? OR message LIKE ?)`;
            const search = `%${filters.q}%`;
            params.push(search, search, search, search);
        }
        if (filters.start_date) {
            sql += ` AND date(created_at) >= date(?)`;
            params.push(filters.start_date);
        }
        if (filters.end_date) {
            sql += ` AND date(created_at) <= date(?)`;
            params.push(filters.end_date);
        }

        sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
        params.push(parseInt(filters.limit) || 100);
        params.push(parseInt(filters.offset) || 0);

        return await dbService.dbAll(sql, params);
    }

    /**
     * Count total history items (for pagination)
     */
    async countHistory(filters = {}) {
        let sql = `SELECT COUNT(*) as total FROM login_history WHERE 1=1`;
        const params = [];

        if (filters.user_type) {
            sql += ` AND user_type = ?`;
            params.push(filters.user_type);
        }
        if (filters.status) {
            sql += ` AND status = ?`;
            params.push(filters.status);
        }
        if (filters.q) {
            sql += ` AND (username LIKE ? OR user_id LIKE ?)`;
            params.push(`%${filters.q}%`, `%${filters.q}%`);
        }

        const result = await dbService.dbGet(sql, params);
        return result ? result.total : 0;
    }

    /**
     * Cleanup old logs
     * @param {number} days - Days to keep logs
     */
    async cleanupHistory(days = 30) {
        try {
            const sql = `DELETE FROM login_history WHERE created_at < date('now', '-' || ? || ' days')`;
            const result = await dbService.dbRun(sql, [days]);
            return result.changes;
        } catch (error) {
            logger.error(`[AUTH_HISTORY] Cleanup failed: ${error.message}`);
            return 0;
        }
    }
}

module.exports = new AuthHistoryService();
