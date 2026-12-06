/**
 * Telegram Bot Authentication Module
 * Handles user authentication and session management
 */

const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const bcrypt = require('bcrypt');

class TelegramAuth {
    constructor() {
        this.dbPath = process.env.DB_PATH || path.join(__dirname, '../data/billing.db');
        this.sessionTimeout = 24; // hours
    }

    /**
     * Get database connection
     */
    getDb() {
        return new sqlite3.Database(process.env.DB_PATH || this.dbPath);
    }

    buildPhoneVariants(raw) {
        const clean = String(raw || '').trim();
        const digits = clean.replace(/\D/g, '');
        const set = new Set([clean]);
        if (digits) {
            set.add(digits);
            if (digits.startsWith('0')) set.add('62' + digits.slice(1));
            if (digits.startsWith('62')) set.add('0' + digits.slice(2));
            if (digits.startsWith('8')) {
                set.add('0' + digits);
                set.add('62' + digits);
            }
        }
        return Array.from(set).filter(Boolean);
    }

    /**
     * Authenticate user with username and password
     * @param {string} username - Username
     * @param {string} password - Password
     * @returns {Promise<Object>} User object with role
     */
    async authenticate(username, password) {
        if (!username || !password) {
            throw new Error('Invalid credentials');
        }
        const db = this.getDb();

        return new Promise((resolve, reject) => {
            // Check admin credentials against hashed admins table first (only active admins)
            db.get(
                'SELECT * FROM admins WHERE username = ? AND COALESCE(is_active, 1) = 1 LIMIT 1',
                [username],
                async (adminErr, adminRow) => {
                    if (adminErr) {
                        db.close();
                        reject(adminErr);
                        return;
                    }

                    if (adminRow && adminRow.password && (adminRow.password.startsWith('$2b$') || adminRow.password.startsWith('$2a$'))) {
                        try {
                            const adminMatch = await bcrypt.compare(String(password), adminRow.password);
                            if (adminMatch) {
                                db.close();
                                resolve({
                                    username: adminRow.username,
                                    role: 'admin',
                                    name: adminRow.name || 'Administrator',
                                    id: adminRow.id
                                });
                                return;
                            }
                        } catch (_) {}
                    }

                    const variants = this.buildPhoneVariants(username);
                    const placeholders = variants.map(() => '?').join(', ');

                    // Check technician credentials (match phone variants or username, active only)
                    db.get(
                        `SELECT * FROM technicians WHERE (phone IN (${placeholders}) OR username = ?) AND is_active = 1 LIMIT 1`,
                        [...variants, username],
                        async (err, technician) => {
                            if (err) {
                                db.close();
                                reject(err);
                                return;
                            }

                            if (technician && technician.password && (technician.password.startsWith('$2b$') || technician.password.startsWith('$2a$'))) {
                                try {
                                    const techMatch = await bcrypt.compare(String(password), technician.password);
                                    if (techMatch) {
                                        db.close();
                                        resolve({
                                            username: technician.phone,
                                            role: 'technician',
                                            name: technician.name,
                                            id: technician.id
                                        });
                                        return;
                                    }
                                } catch (_) {}
                            }

                            // Check collector credentials (match phone variants, active only)
                            db.get(
                                `SELECT * FROM collectors WHERE phone IN (${placeholders}) AND status = ? LIMIT 1`,
                                [...variants, 'active'],
                                async (colErr, collector) => {
                                    db.close();

                                    if (colErr) {
                                        reject(colErr);
                                        return;
                                    }

                                    if (collector && collector.password && (collector.password.startsWith('$2b$') || collector.password.startsWith('$2a$'))) {
                                        try {
                                            const match = await bcrypt.compare(String(password), collector.password);
                                            if (match) {
                                                resolve({
                                                    username: collector.phone,
                                                    role: 'collector',
                                                    name: collector.name,
                                                    id: collector.id
                                                });
                                                return;
                                            }
                                        } catch (_) {}
                                    }

                                    reject(new Error('Invalid credentials'));
                                }
                            );
                        }
                    );
                }
            );
        });
    }

    /**
     * Create or update session
     * @param {number} telegramUserId - Telegram user ID
     * @param {Object} user - User object from authentication
     * @returns {Promise<Object>} Session object
     */
    async createSession(telegramUserId, user) {
        const db = this.getDb();
        const tgIdStr = String(telegramUserId);
        const expiresAt = new Date(Date.now() + this.sessionTimeout * 60 * 60 * 1000);

        return new Promise((resolve, reject) => {
            db.get('SELECT status FROM telegram_users WHERE telegram_user_id = ? LIMIT 1', [tgIdStr], (tgErr, tgRow) => {
                if (!tgErr && tgRow && tgRow.status === 'inactive') {
                    db.close();
                    return reject(new Error('Akun Telegram dinonaktifkan oleh administrator'));
                }

                // Auto-register/sync in telegram_users if table exists
                db.run(
                    `INSERT INTO telegram_users (telegram_user_id, username, name, linked_role, linked_user_id, linked_username, status, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, 'active', datetime('now', '+7 hours'))
                     ON CONFLICT(telegram_user_id) DO UPDATE SET
                        linked_role = excluded.linked_role,
                        linked_user_id = COALESCE(excluded.linked_user_id, telegram_users.linked_user_id),
                        linked_username = excluded.linked_username,
                        updated_at = datetime('now', '+7 hours')`,
                    [tgIdStr, user.username || null, user.name || user.username || `Telegram #${tgIdStr}`, user.role || 'admin', user.id || null, user.username || null],
                    () => {
                        db.run(
                            `INSERT OR REPLACE INTO telegram_sessions 
                            (telegram_user_id, username, role, login_time, last_activity, expires_at) 
                            VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?)`,
                            [telegramUserId, user.username, user.role, expiresAt.toISOString()],
                            function (err) {
                                db.close();
                                if (err) {
                                    reject(err);
                                } else {
                                    resolve({
                                        id: this.lastID,
                                        telegram_user_id: telegramUserId,
                                        username: user.username,
                                        role: user.role,
                                        expires_at: expiresAt
                                    });
                                }
                            }
                        );
                    }
                );
            });
        });
    }

    /**
     * Get active session
     * @param {number} telegramUserId - Telegram user ID
     * @returns {Promise<Object|null>} Session object or null
     */
    async getSession(telegramUserId) {
        const db = this.getDb();
        const tgIdStr = String(telegramUserId);

        return new Promise((resolve, reject) => {
            db.get(
                `SELECT ts.*, tu.status AS managed_status
                 FROM telegram_sessions ts
                 LEFT JOIN telegram_users tu ON CAST(tu.telegram_user_id AS TEXT) = CAST(ts.telegram_user_id AS TEXT)
                 WHERE ts.telegram_user_id = ?
                 AND datetime(ts.expires_at) > datetime('now')`,
                [telegramUserId],
                (err, row) => {
                    if (err) {
                        db.close();
                        reject(err);
                        return;
                    }

                    if (row && row.managed_status === 'inactive') {
                        db.run('DELETE FROM telegram_sessions WHERE telegram_user_id = ?', [tgIdStr], () => {
                            db.close();
                            resolve(null);
                        });
                        return;
                    }

                    if (row) {
                        // Update last activity
                        db.run(
                            'UPDATE telegram_sessions SET last_activity = CURRENT_TIMESTAMP WHERE id = ?',
                            [row.id],
                            (updateErr) => {
                                db.close();
                                if (updateErr) {
                                    console.error('Failed to update last activity:', updateErr);
                                }
                                resolve(row);
                            }
                        );
                    } else {
                        db.close();
                        resolve(null);
                    }
                }
            );
        });
    }

    /**
     * Delete session (logout)
     * @param {number} telegramUserId - Telegram user ID
     * @returns {Promise<boolean>} Success status
     */
    async deleteSession(telegramUserId) {
        const db = this.getDb();

        return new Promise((resolve, reject) => {
            db.run(
                'DELETE FROM telegram_sessions WHERE telegram_user_id = ?',
                [telegramUserId],
                function (err) {
                    db.close();
                    if (err) {
                        reject(err);
                    } else {
                        resolve(this.changes > 0);
                    }
                }
            );
        });
    }

    /**
     * Cleanup expired sessions
     * @returns {Promise<number>} Number of deleted sessions
     */
    async cleanupExpiredSessions() {
        const db = this.getDb();

        return new Promise((resolve, reject) => {
            db.run(
                "DELETE FROM telegram_sessions WHERE datetime(expires_at) <= datetime('now')",
                function (err) {
                    db.close();
                    if (err) {
                        reject(err);
                    } else {
                        resolve(this.changes);
                    }
                }
            );
        });
    }

    /**
     * Check if user has required role
     * @param {Object} session - Session object
     * @param {Array<string>} allowedRoles - Array of allowed roles
     * @returns {boolean} Has permission
     */
    hasPermission(session, allowedRoles = ['admin', 'technician']) {
        if (!session) return false;
        return allowedRoles.includes(session.role);
    }

    /**
     * Check if user is admin
     * @param {Object} session - Session object
     * @returns {boolean} Is admin
     */
    isAdmin(session) {
        return session && session.role === 'admin';
    }

    /**
     * Check if user is technician
     * @param {Object} session - Session object
     * @returns {boolean} Is technician
     */
    isTechnician(session) {
        return session && session.role === 'technician';
    }

    /**
     * Check if user is collector
     * @param {Object} session - Session object
     * @returns {boolean} Is collector
     */
    isCollector(session) {
        return session && session.role === 'collector';
    }
}

module.exports = new TelegramAuth();
