const db = require('./database');
const logger = require('../config/logger');
const pushService = require('./pushService');
const fcmDeviceService = require('./fcmDeviceService');

function canonicalUserRoleLabel(role) {
    const r = String(role || '').trim().toLowerCase();
    if (r === 'customer' || r === 'pelanggan') return 'Customer';
    if (r === 'admin' || r === 'super_admin' || r === 'superadmin' || r === 'owner') return 'Admin';
    if (r === 'collector' || r === 'kolektor') return 'Collector';
    if (r === 'technician' || r === 'teknisi') return 'Teknisi';
    if (r === 'agent' || r === 'agen') return 'Agent';
    if (r === 'noc') return 'NOC';
    return String(role || 'Customer');
}

function roleVariantsForInAppQuery(role) {
    const canon = canonicalUserRoleLabel(role);
    if (canon === 'Collector') return ['Collector', 'Kolektor', 'collector'];
    if (canon === 'Teknisi') return ['Teknisi', 'Technician', 'technician'];
    if (canon === 'Customer') return ['Customer', 'customer'];
    if (canon === 'Admin') return ['Admin', 'admin', 'super_admin'];
    if (canon === 'Agent') return ['Agent', 'agent'];
    return [canon];
}

class UserNotificationService {
    /**
     * Add a new notification for a specific user and dispatch multi-device FCM + Web Push.
     */
    async addNotification(userId, userRole, title, message, skipPush = false, options = {}) {
        try {
            const canonRole = canonicalUserRoleLabel(userRole);
            const sql = `INSERT INTO user_notifications (user_id, user_role, title, message, status) VALUES (?, ?, ?, ?, 'unread')`;
            const result = await new Promise((resolve, reject) => {
                db.run(sql, [userId, canonRole, title, message], function (err) {
                    if (err) {
                        logger.error('[USER-NOTIF-SERVICE] Error adding notification:', err);
                        reject(err);
                    } else {
                        resolve({ id: this.lastID });
                    }
                });
            });

            if (!skipPush) {
                // 1. Standard VAPID Web Push (skip Fcm inside pushService since we dispatch FCM right below)
                if (canonRole === 'Customer') {
                    pushService.sendPushToCustomer(
                        userId,
                        {
                            title,
                            body: message,
                            url: options.url || '/customer/notifications'
                        },
                        { skipFcm: true }
                    ).catch((err) => {
                        logger.error('[USER-NOTIF-SERVICE] Error sending web push:', err);
                    });
                }

                // 2. Centralized Multi-Device FCM Push (dispatches to ALL active phones/tablets of this user!)
                const notifType = options.notificationType || 'user_notification';
                fcmDeviceService.dispatchToUser(userId, canonRole, {
                    title,
                    body: message,
                    notificationType: notifType,
                    data: {
                        in_app_notification_id: String(result.id),
                        type: notifType,
                        url: options.url || undefined,
                        ...(options.data || {})
                    },
                    triggeredBy: options.triggeredBy || 'system'
                }).catch((fcmErr) => {
                    logger.error(`[USER-NOTIF-SERVICE] Multi-device FCM dispatch error: ${fcmErr.message}`);
                });
            }

            return result;
        } catch (error) {
            logger.error('[USER-NOTIF-SERVICE] Exception adding notification:', error);
            throw error;
        }
    }

    /**
     * Get notifications for a specific user (tolerates Collector/Kolektor & Teknisi/Technician role aliases).
     */
    async getNotifications(userId, userRole, limit = 50) {
        try {
            const roles = roleVariantsForInAppQuery(userRole);
            const placeholders = roles.map(() => '?').join(',');
            const sql = `SELECT * FROM user_notifications WHERE user_id = ? AND user_role IN (${placeholders}) ORDER BY created_at DESC LIMIT ?`;
            return new Promise((resolve, reject) => {
                db.all(sql, [userId, ...roles, limit], (err, rows) => {
                    if (err) {
                        logger.error('[USER-NOTIF-SERVICE] Error fetching notifications:', err);
                        reject(err);
                    } else {
                        resolve(rows || []);
                    }
                });
            });
        } catch (error) {
            logger.error('[USER-NOTIF-SERVICE] Exception fetching notifications:', error);
            throw error;
        }
    }

    async markAsRead(id, userId = null, userRole = null) {
        if (!userId) {
            return { success: false, changes: 0 };
        }
        try {
            let sql = `UPDATE user_notifications SET status = 'read', updated_at = (datetime('now', '+7 hours')) WHERE id = ? AND user_id = ?`;
            const params = [id, userId];

            if (userRole) {
                const roles = roleVariantsForInAppQuery(userRole);
                sql += ` AND user_role IN (${roles.map(() => '?').join(',')})`;
                params.push(...roles);
            }

            return new Promise((resolve, reject) => {
                db.run(sql, params, function (err) {
                    if (err) {
                        logger.error('[USER-NOTIF-SERVICE] Error marking notification as read:', err);
                        reject(err);
                    } else {
                        resolve({ success: this.changes > 0, changes: this.changes });
                    }
                });
            });
        } catch (error) {
            logger.error('[USER-NOTIF-SERVICE] Exception marking notification as read:', error);
            throw error;
        }
    }

    async markAllAsRead(userId, userRole) {
        try {
            const roles = roleVariantsForInAppQuery(userRole);
            const sql = `UPDATE user_notifications SET status = 'read', updated_at = (datetime('now', '+7 hours')) WHERE user_id = ? AND user_role IN (${roles.map(() => '?').join(',')}) AND status = 'unread'`;
            return new Promise((resolve, reject) => {
                db.run(sql, [userId, ...roles], function (err) {
                    if (err) {
                        logger.error('[USER-NOTIF-SERVICE] Error marking all notifications as read:', err);
                        reject(err);
                    } else {
                        resolve({ success: true, count: this.changes });
                    }
                });
            });
        } catch (error) {
            logger.error('[USER-NOTIF-SERVICE] Exception marking all notifications as read:', error);
            throw error;
        }
    }

    async countUnread(userId, userRole) {
        try {
            const roles = roleVariantsForInAppQuery(userRole);
            const sql = `SELECT COUNT(*) as count FROM user_notifications WHERE user_id = ? AND user_role IN (${roles.map(() => '?').join(',')}) AND status = 'unread'`;
            return new Promise((resolve, reject) => {
                db.get(sql, [userId, ...roles], (err, row) => {
                    if (err) {
                        logger.error('[USER-NOTIF-SERVICE] Error counting unread:', err);
                        reject(err);
                    } else {
                        resolve(row ? row.count : 0);
                    }
                });
            });
        } catch (error) {
            logger.error('[USER-NOTIF-SERVICE] Exception counting unread:', error);
            throw error;
        }
    }

    /**
     * Send a system notification using a template from push_templates.
     */
    async sendSystemNotification(userId, userRole, templateId, variables = {}) {
        try {
            const template = await new Promise((resolve, reject) => {
                db.get('SELECT title, body, is_active FROM push_templates WHERE id = ?', [templateId], (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });

            if (!template) {
                logger.warn(`[USER-NOTIF-SERVICE] Template ${templateId} not found, skipping.`);
                return;
            }

            if (template.is_active === 0) {
                logger.info(`[USER-NOTIF-SERVICE] Template ${templateId} is disabled, skipping.`);
                return;
            }

            let title = template.title;
            let message = template.body;

            Object.keys(variables).forEach((key) => {
                const regex = new RegExp(`\\{${key}\\}`, 'g');
                title = title.replace(regex, variables[key]);
                message = message.replace(regex, variables[key]);
            });

            const canonRole = canonicalUserRoleLabel(userRole);
            if (userId) {
                return this.addNotification(userId, canonRole, title, message, false, {
                    notificationType: templateId
                });
            } else if (userRole) {
                let targetTable = 'customers';
                if (canonRole === 'Admin') targetTable = 'admins';
                else if (canonRole === 'Teknisi') targetTable = 'technicians';
                else if (canonRole === 'Collector') targetTable = 'collectors';
                else if (canonRole === 'Agent') targetTable = 'agents';

                db.all(`SELECT id FROM ${targetTable}`, [], (err, rows) => {
                    if (err) return logger.error('[USER-NOTIF-SERVICE] Role query error:', err);
                    (rows || []).forEach((row) => {
                        this.addNotification(row.id, canonRole, title, message, false, {
                            notificationType: templateId
                        }).catch(() => {});
                    });
                });
            }
        } catch (error) {
            logger.error('[USER-NOTIF-SERVICE] Error sending system notification:', error);
        }
    }
}

module.exports = new UserNotificationService();
