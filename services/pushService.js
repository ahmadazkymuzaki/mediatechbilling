const webpush = require('web-push');
const db = require('./database');
const { getBooleanSetting, parseStrictBoolean } = require('../config/settingsManager');

// Configuration is already done in pushController, but we can repeat it here for safety or move to a config file
// Re-configuring for pushService
let vapidConfigured = false;
if (
    process.env.VAPID_PUBLIC_KEY &&
    process.env.VAPID_PRIVATE_KEY &&
    !String(process.env.VAPID_PUBLIC_KEY).startsWith('your_')
) {
    try {
        webpush.setVapidDetails(
            'mailto:admin@sibango.net',
            process.env.VAPID_PUBLIC_KEY,
            process.env.VAPID_PRIVATE_KEY
        );
        vapidConfigured = true;
    } catch (_) {}
}

/**
 * Sends a push notification based on customer preferences and settings.
 * Reads from `web_settings` DB table first (source of truth), falling back to settingsManager.
 */
async function sendConditionalPush(customerId, eventType, message) {
    try {
        const colMap = {
            new_invoice: 'push_on_new_invoice',
            payment_success: 'push_on_payment_success',
            ticket_update: 'push_on_ticket_update'
        };
        const col = colMap[eventType];
        if (!col) return false;

        const row = await new Promise((resolve) => {
            db.get(`SELECT ${col} FROM web_settings LIMIT 1`, (err, r) => resolve(!err && r ? r : null));
        });

        const isEnabled = (row && row[col] !== null && row[col] !== undefined)
            ? parseStrictBoolean(row[col], true)
            : getBooleanSetting(col, true);

        if (!isEnabled) {
            console.log(`Push notification for ${eventType} is disabled globally.`);
            return false;
        }

        return await sendPushToCustomer(customerId, message);
    } catch (error) {
        console.error('Error in sendConditionalPush:', error);
        return false;
    }
}

/**
 * Generic function to send push to a specific customer regardless of event-specific toggles
 * (Used for direct user notifications)
 */
async function sendPushToCustomer(customerId, message, options = {}) {
    if (!options.skipFcm) {
        try {
            const fcmDeviceService = require('./fcmDeviceService');
            fcmDeviceService.dispatchToUser(customerId, 'customer', {
                title: message.title,
                body: message.body,
                notificationType: message.type || 'customer_push',
                data: { url: message.url || '/customer/dashboard', ...(message.data || {}) }
            }).catch(() => {});
        } catch (_) {}
    }
    if (!vapidConfigured) return false;
    return new Promise((resolve) => {
        // Get customer push subscription
        db.get("SELECT push_subscription FROM customers WHERE id = ?", [customerId], (err, customer) => {
            if (err || !customer || !customer.push_subscription) {
                // No subscription, resolve silently
                return resolve(false);
            }

            try {
                const subscription = JSON.parse(customer.push_subscription);
                const payload = JSON.stringify({
                    title: message.title,
                    body: message.body,
                    icon: message.icon || '/img/logo.png',
                    badge: message.badge || '/img/logo.png',
                    data: {
                        url: message.url || '/customer/dashboard',
                        ...message.data
                    }
                });

                webpush.sendNotification(subscription, payload)
                    .then(() => {
                        console.log(`Push notification sent to customer ${customerId}`);
                        resolve(true);
                    })
                    .catch(error => {
                        console.error(`Error sending push to customer ${customerId}:`, error.message);
                        // If subscription is no longer valid, clear it
                        if (error.statusCode === 410 || error.statusCode === 404) {
                            db.run("UPDATE customers SET push_subscription = NULL WHERE id = ?", [customerId]);
                        }
                        resolve(false);
                    });
            } catch (e) {
                console.error('Error parsing subscription or sending:', e);
                resolve(false);
            }
        });
    });
}

/**
 * Sends a push notification to all admins who have a subscription.
 */
async function notifyAdmins(message, options = {}) {
    if (!options.skipFcm) {
        try {
            const fcmDeviceService = require('./fcmDeviceService');
            fcmDeviceService.dispatchToRole('admin', {
                title: message.title,
                body: message.body,
                notificationType: 'admin_push',
                data: { url: message.url || '/admin/dashboard' }
            }).catch(() => {});
        } catch (_) {}
    }
    if (!vapidConfigured) return false;
    return new Promise((resolve) => {
        db.all("SELECT push_subscription FROM admins WHERE push_subscription IS NOT NULL", [], (err, admins) => {
            if (err || !admins || admins.length === 0) return resolve(false);

            const payload = JSON.stringify({
                title: message.title,
                body: message.body,
                icon: message.icon || '/img/logo.png',
                data: { url: message.url || '/admin/dashboard' }
            });

            const promises = admins.map(admin => {
                try {
                    const sub = JSON.parse(admin.push_subscription);
                    return webpush.sendNotification(sub, payload).catch(() => null);
                } catch (e) { return Promise.resolve(null); }
            });

            Promise.all(promises).then(() => resolve(true));
        });
    });
}

module.exports = {
    sendConditionalPush,
    sendPushToCustomer,
    notifyAdmins
};

