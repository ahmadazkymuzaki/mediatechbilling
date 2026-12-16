/**
 * Area-Scoped Firebase (FCM) Push Notification Service for PPPoE Disconnects
 *
 * Strictly routes PPPoE disconnect alerts ONLY to active technicians assigned to the
 * disconnected customer's `coverage_area_id` (via `technician_coverage_areas`).
 * Features:
 *  - Zero cross-area spam: technicians never receive disconnects outside their assigned areas.
 *  - Per-technician batching: multiple simultaneous disconnects in a technician's area are
 *    consolidated into 1 clean push notification (prevents outage notification storms).
 *  - Per-customer 5-minute cooldown: prevents flapping ONUs from spamming phones every minute.
 */
const logger = require('../config/logger');
const { dbAll } = require('./dbService');
const userNotificationService = require('./userNotificationService');

const CUSTOMER_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes anti-flap cooldown
const recentDisconnectPushMap = new Map(); // key: lower(pppoe_username) -> timestamp ms

function pruneCooldownMap(now) {
    if (recentDisconnectPushMap.size < 2000) return;
    for (const [k, ts] of recentDisconnectPushMap.entries()) {
        if (now - ts > CUSTOMER_COOLDOWN_MS) recentDisconnectPushMap.delete(k);
    }
}

/**
 * Resolves disconnected PPPoE usernames to customers and groups them per assigned technician.
 * Pure helper exported for unit testing as well.
 */
async function buildTechnicianDisconnectBuckets(logoutUsernames = [], { skipCooldown = false } = {}) {
    const cleanNames = Array.from(
        new Set(
            (Array.isArray(logoutUsernames) ? logoutUsernames : [])
                .map((u) => String(u || '').trim())
                .filter(Boolean)
        )
    );
    if (cleanNames.length === 0) return [];

    const now = Date.now();
    pruneCooldownMap(now);

    const eligibleLower = [];
    for (const u of cleanNames) {
        const key = u.toLowerCase();
        const lastSent = recentDisconnectPushMap.get(key);
        if (!skipCooldown && lastSent && (now - lastSent) < CUSTOMER_COOLDOWN_MS) {
            continue;
        }
        eligibleLower.push(key);
    }
    if (eligibleLower.length === 0) return [];

    // 1. Lookup customers matching disconnected PPPoE usernames with valid coverage_area_id
    const placeholders = eligibleLower.map(() => '?').join(', ');
    const customers = await dbAll(
        `SELECT c.id, c.name, c.pppoe_username, c.username, c.coverage_area_id, c.status,
                ca.name AS area_name
         FROM customers c
         LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
         WHERE c.coverage_area_id IS NOT NULL
           AND COALESCE(LOWER(c.status), 'active') NOT IN ('inactive', 'deleted', 'rejected')
           AND (LOWER(c.pppoe_username) IN (${placeholders}) OR LOWER(c.username) IN (${placeholders}))`,
        [...eligibleLower, ...eligibleLower]
    );

    if (!customers || customers.length === 0) return [];

    const areaIds = Array.from(new Set(customers.map((c) => Number(c.coverage_area_id)).filter(Boolean)));
    if (areaIds.length === 0) return [];

    // 2. Lookup ONLY active technicians explicitly assigned to those coverage_area_ids
    const areaPlaceholders = areaIds.map(() => '?').join(', ');
    const assignments = await dbAll(
        `SELECT DISTINCT tca.technician_id, tca.coverage_area_id, t.name AS technician_name
         FROM technician_coverage_areas tca
         INNER JOIN technicians t ON t.id = tca.technician_id
         WHERE COALESCE(t.is_active, 1) = 1
           AND tca.coverage_area_id IN (${areaPlaceholders})`,
        areaIds
    );

    if (!assignments || assignments.length === 0) return [];

    // Map area_id -> list of assigned technicians
    const areaToTechs = new Map();
    for (const row of assignments) {
        const aId = Number(row.coverage_area_id);
        if (!areaToTechs.has(aId)) areaToTechs.set(aId, []);
        areaToTechs.get(aId).push({
            id: Number(row.technician_id),
            name: row.technician_name || 'Teknisi'
        });
    }

    // Group disconnected customers per technician
    const techBuckets = new Map();
    for (const cust of customers) {
        const aId = Number(cust.coverage_area_id);
        const techs = areaToTechs.get(aId) || [];
        for (const tech of techs) {
            if (!techBuckets.has(tech.id)) {
                techBuckets.set(tech.id, {
                    technicianId: tech.id,
                    technicianName: tech.name,
                    customers: [],
                    areaNames: new Set()
                });
            }
            const bucket = techBuckets.get(tech.id);
            if (!bucket.customers.some((x) => x.id === cust.id)) {
                bucket.customers.push(cust);
            }
            if (cust.area_name) bucket.areaNames.add(cust.area_name);
        }
    }

    return Array.from(techBuckets.values()).map((b) => ({
        technicianId: b.technicianId,
        technicianName: b.technicianName,
        customers: b.customers,
        areaNames: Array.from(b.areaNames)
    }));
}

/**
 * Dispatches area-scoped Firebase (FCM) + in-app notifications to assigned technicians
 * for a batch of newly disconnected PPPoE usernames.
 */
async function notifyAssignedTechniciansOnDisconnect(logoutUsernames = []) {
    try {
        const buckets = await buildTechnicianDisconnectBuckets(logoutUsernames);
        if (buckets.length === 0) {
            return { notifiedTechnicians: 0, matchedCustomers: 0 };
        }

        const now = Date.now();
        const notifiedCustomerKeys = new Set();
        let notifiedTechnicians = 0;

        for (const bucket of buckets) {
            const count = bucket.customers.length;
            const areaLabel = bucket.areaNames.slice(0, 2).join(', ') + (bucket.areaNames.length > 2 ? ` +${bucket.areaNames.length - 2}` : '');

            let title;
            let body;
            if (count === 1) {
                const c = bucket.customers[0];
                const custName = String(c.name || c.pppoe_username || 'Pelanggan').toUpperCase();
                title = areaLabel ? `PPPoE Terputus — ${areaLabel}` : 'PPPoE Pelanggan Terputus';
                body = `${custName} (${c.pppoe_username || c.username || '-'}) baru saja offline.`;
            } else {
                const previewNames = bucket.customers.slice(0, 3).map((c) => String(c.name || c.pppoe_username).toUpperCase()).join(', ');
                const extra = count > 3 ? ` dan ${count - 3} lainnya` : '';
                title = areaLabel ? `${count} PPPoE Terputus — ${areaLabel}` : `${count} PPPoE Pelanggan Terputus`;
                body = `${previewNames}${extra} baru saja offline di wilayah tugas Anda.`;
            }

            try {
                await userNotificationService.addNotification(
                    bucket.technicianId,
                    'Teknisi',
                    title,
                    body,
                    false,
                    {
                        notificationType: 'pppoe_disconnect',
                        url: '/technician/monitoring',
                        triggeredBy: 'pppoe_monitor',
                        data: {
                            event: 'pppoe_disconnect',
                            disconnect_count: String(count),
                            areas: areaLabel || ''
                        }
                    }
                );
                notifiedTechnicians++;
                for (const c of bucket.customers) {
                    const key = String(c.pppoe_username || c.username || '').trim().toLowerCase();
                    if (key) {
                        recentDisconnectPushMap.set(key, now);
                        notifiedCustomerKeys.add(key);
                    }
                }
            } catch (pushErr) {
                logger.warn(`[PPPoE-FCM] Gagal kirim push ke teknisi #${bucket.technicianId}: ${pushErr.message}`);
            }
        }

        if (notifiedTechnicians > 0) {
            logger.info(`[PPPoE-FCM] Push disconnect terkirim ke ${notifiedTechnicians} teknisi (sesuai wilayah tugas) untuk ${notifiedCustomerKeys.size} pelanggan offline.`);
        }

        return { notifiedTechnicians, matchedCustomers: notifiedCustomerKeys.size };
    } catch (err) {
        logger.error(`[PPPoE-FCM] Error dispatching area-scoped disconnect push: ${err.message}`);
        return { notifiedTechnicians: 0, matchedCustomers: 0, error: err.message };
    }
}

module.exports = {
    buildTechnicianDisconnectBuckets,
    notifyAssignedTechniciansOnDisconnect
};
