const db = require('./database');
const logger = require('../config/logger');

class AdminNotificationService {
    /**
     * Add a new notification for admins
     * @param {string} type - Type of notification (payment, registration, collector_request, trouble_report)
     * @param {string} title - Short title
     * @param {string} message - Descriptive message
     * @param {number} agentId - Optional agent/collector ID related to this notification
     */
    async addNotification(type, title, message, agentId = null) {
        try {
            if (type && typeof type === 'object') {
                const payload = type;
                type = payload.type || 'system';
                title = payload.title || '';
                message = payload.message || payload.body || '';
                agentId = payload.agentId !== undefined ? payload.agentId : null;
            }
            type = String(type || 'system');
            title = String(title || '').trim() || 'Notifikasi Sistem';
            message = String(message || '').trim();

            const sql = `INSERT INTO admin_notifications (type, title, message, agent_id, status) VALUES (?, ?, ?, ?, 'unread')`;
            const result = await new Promise((resolve, reject) => {
                db.run(sql, [type, title, message, agentId], function(err) {
                    if (err) {
                        logger.error('[NOTIF-SERVICE] Error adding notification:', err);
                        reject(err);
                    } else {
                        resolve({ id: this.lastID });
                    }
                });
            });

            // --- SEND MULTI-DEVICE FCM & WEB PUSH TO ALL ACTIVE ADMIN DEVICES ---
            try {
                const fcmDeviceService = require('./fcmDeviceService');
                const pushService = require('./pushService');
                fcmDeviceService.dispatchToRole('admin', {
                    title,
                    body: message,
                    notificationType: `admin_${type || 'operational'}`,
                    data: {
                        admin_notification_id: String(result.id),
                        category: String(type || 'operational'),
                        url: '/admin/notifications'
                    },
                    triggeredBy: 'adminNotificationService'
                }).catch((err) => {
                    logger.error('[NOTIF-SERVICE] Admin multi-device FCM dispatch error:', err.message);
                });
                pushService.notifyAdmins({ title, body: message, url: '/admin/notifications' }, { skipFcm: true }).catch(() => {});
            } catch (notifErr) {
                logger.error('[NOTIF-SERVICE] FCM Dispatch error:', notifErr);
            }

            return result;
        } catch (error) {
            logger.error('[NOTIF-SERVICE] Exception adding notification:', error);
            throw error;
        }
    }

    /**
     * Get unread notifications
     * @param {number} limit - Max number of notifications to fetch
     */
    async getUnreadNotifications(limit = 10) {
        try {
            const sql = `SELECT * FROM admin_notifications WHERE status = 'unread' ORDER BY created_at DESC LIMIT ?`;
            return new Promise((resolve, reject) => {
                db.all(sql, [limit], (err, rows) => {
                    if (err) {
                        logger.error('[NOTIF-SERVICE] Error fetching notifications:', err);
                        reject(err);
                    } else {
                        resolve(rows || []);
                    }
                });
            });
        } catch (error) {
            logger.error('[NOTIF-SERVICE] Exception fetching notifications:', error);
            throw error;
        }
    }

    /**
     * Get all notifications (read and unread)
     * @param {number} limit - Max number of notifications to fetch
     */
    async getAllNotifications(limit = 100) {
        try {
            const sql = `SELECT * FROM admin_notifications ORDER BY created_at DESC LIMIT ?`;
            return new Promise((resolve, reject) => {
                db.all(sql, [limit], (err, rows) => {
                    if (err) {
                        logger.error('[NOTIF-SERVICE] Error fetching all notifications:', err);
                        reject(err);
                    } else {
                        resolve(rows || []);
                    }
                });
            });
        } catch (error) {
            logger.error('[NOTIF-SERVICE] Exception fetching all notifications:', error);
            throw error;
        }
    }

    /**
     * Mark a notification as read
     * @param {number} id - Notification ID
     */
    async markAsRead(id) {
        try {
            const sql = `UPDATE admin_notifications SET status = 'read' WHERE id = ?`;
            return new Promise((resolve, reject) => {
                db.run(sql, [id], function(err) {
                    if (err) {
                        logger.error('[NOTIF-SERVICE] Error marking notification as read:', err);
                        reject(err);
                    } else {
                        resolve({ success: true });
                    }
                });
            });
        } catch (error) {
            logger.error('[NOTIF-SERVICE] Exception marking notification as read:', error);
            throw error;
        }
    }

    /**
     * Mark all notifications as read
     */
    async markAllAsRead() {
        try {
            const sql = `UPDATE admin_notifications SET status = 'read' WHERE status = 'unread'`;
            return new Promise((resolve, reject) => {
                db.run(sql, [], function(err) {
                    if (err) {
                        logger.error('[NOTIF-SERVICE] Error marking all notifications as read:', err);
                        reject(err);
                    } else {
                        resolve({ success: true, count: this.changes });
                    }
                });
            });
        } catch (error) {
            logger.error('[NOTIF-SERVICE] Exception marking all notifications as read:', error);
            throw error;
        }
    }
}

module.exports = new AdminNotificationService();
