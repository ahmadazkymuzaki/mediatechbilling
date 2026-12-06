const sqlite3 = require('sqlite3').verbose();
const db = new sqlite3.Database('./data/billing.db');
const logger = require('../config/logger');

class ChatService {
    /**
     * Save a new chat message
     * @param {number} customerId 
     * @param {string} message 
     * @param {string} sender 'customer' or 'technician'
     */
    async saveMessage(customerId, message, sender) {
        return new Promise((resolve, reject) => {
            db.run(
                "INSERT INTO live_chats (customer_id, message, sender) VALUES (?, ?, ?)",
                [customerId, message, sender],
                function(err) {
                    if (err) {
                        logger.error('Error saving chat message:', err);
                        reject(err);
                    } else {
                        resolve({ id: this.lastID, customer_id: customerId, message, sender, created_at: new Date() });
                    }
                }
            );
        });
    }

    /**
     * Get chat history for a customer
     * @param {number} customerId 
     * @param {number} limit 
     */
    async getChatHistory(customerId, limit = 50) {
        return new Promise((resolve, reject) => {
            db.all(
                "SELECT * FROM live_chats WHERE customer_id = ? ORDER BY created_at ASC LIMIT ?",
                [customerId, limit],
                (err, rows) => {
                    if (err) {
                        logger.error('Error fetching chat history:', err);
                        reject(err);
                    } else {
                        resolve(rows);
                    }
                }
            );
        });
    }

    /**
     * Check for unread technician messages for a customer
     * @param {number} customerId 
     * @param {number} lastChatId 
     */
    async getNewMessages(customerId, lastChatId) {
        return new Promise((resolve, reject) => {
            db.all(
                "SELECT * FROM live_chats WHERE customer_id = ? AND id > ? AND sender = 'technician' ORDER BY created_at ASC",
                [customerId, lastChatId],
                (err, rows) => {
                    if (err) {
                        logger.error('Error fetching new messages:', err);
                        reject(err);
                    } else {
                        resolve(rows);
                    }
                }
            );
        });
    }

    /**
     * Get unread messages for admin/tech view (for future use)
     */
    async getUnreadCount() {
        return new Promise((resolve, reject) => {
            db.get(
                "SELECT COUNT(*) as count FROM live_chats WHERE is_read = 0 AND sender = 'customer'",
                (err, row) => {
                    if (err) reject(err);
                    else resolve(row.count);
                }
            );
        });
    }
}

module.exports = new ChatService();
