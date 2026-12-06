/**
 * NOC Alert Engine, Mass Outage Detection & Incident Management Service
 * - Deduplikasi alert & cooldown anti-spam.
 * - Integrasi WhatsApp via config/sendMessage.js existing (tanpa membuat gateway baru).
 * - Mass Outage Detection dengan anti-duplikat berbasis mass_outage_key.
 */
const billingManager = require('../../config/billing');
const { runNocMigration } = require('../../migrations/noc_schema');
const { logNocAudit } = require('./nocPermissionService');

const db = () => billingManager.db;
const dbGet = (sql, params = []) => new Promise((resolve, reject) =>
    db().get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null))));
const dbAll = (sql, params = []) => new Promise((resolve, reject) =>
    db().all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
const dbRun = (sql, params = []) => new Promise((resolve, reject) =>
    db().run(sql, params, function (err) { return err ? reject(err) : resolve(this); }));

const INCIDENT_CATEGORIES = [
    'Metro', 'Upstream', 'Core Router', 'Distribution Router', 'OLT',
    'PON', 'ONU', 'ODP', 'PPPoE', 'Backbone', 'Pelanggan', 'Lainnya'
];
const INCIDENT_PRIORITIES = ['critical', 'high', 'medium', 'low'];
const INCIDENT_STATUSES = ['open', 'acknowledged', 'investigating', 'escalated', 'resolved', 'closed'];

function safeJsonParse(raw, fallback) {
    try { return JSON.parse(raw); } catch (_) { return fallback; }
}

async function sendAlertWhatsApp(rule, alertObj) {
    if (!rule || Number(rule.notify_whatsapp) !== 1) return false;
    const recipients = safeJsonParse(rule.wa_recipients_json, []);
    if (!Array.isArray(recipients) || recipients.length === 0) return false;

    let sendMessage;
    try {
        ({ sendMessage } = require('../../config/sendMessage'));
    } catch (_) {
        return false;
    }

    const template = rule.message_template
        || '[NOC ALERT - {priority}] {title}\nKategori: {category}\nKondisi: {condition}\nWaktu: {time}';
    const text = template
        .replace(/\{priority\}/g, String(alertObj.priority || 'HIGH').toUpperCase())
        .replace(/\{title\}/g, alertObj.title || '')
        .replace(/\{category\}/g, alertObj.category || '')
        .replace(/\{condition\}/g, alertObj.trigger_condition || '')
        .replace(/\{time\}/g, new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }));

    let sent = false;
    for (const phone of recipients) {
        if (!phone) continue;
        try {
            await sendMessage(String(phone).trim(), text);
            sent = true;
        } catch (_) { /* kegagalan WA tidak boleh merusak polling/billing */ }
    }
    return sent;
}

/**
 * Trigger alert dengan deduplikasi dan cooldown.
 */
async function triggerAlert({
    dedupKey,
    rule = null,
    category = 'Lainnya',
    priority = 'medium',
    deviceId = null,
    targetId = null,
    areaId = null,
    title,
    triggerCondition = ''
}) {
    await runNocMigration();
    const cleanKey = String(dedupKey || `${category}:${deviceId || targetId || areaId || title}`);
    const cooldownSec = (rule && Number(rule.cooldown_sec)) || 900;

    // 1. Cek apakah sudah ada alert aktif (open/acknowledged) untuk dedupKey ini
    const active = await dbGet(
        `SELECT * FROM noc_alerts WHERE dedup_key = ? AND status IN ('open', 'acknowledged') ORDER BY id DESC LIMIT 1`,
        [cleanKey]
    );
    if (active) {
        return { created: false, deduplicated: true, alert: active };
    }

    // 2. Cek cooldown sejak alert terakhir dengan dedupKey ini
    const recent = await dbGet(
        `SELECT * FROM noc_alerts WHERE dedup_key = ? AND (strftime('%s','now') - strftime('%s', triggered_at)) < ? ORDER BY id DESC LIMIT 1`,
        [cleanKey, cooldownSec]
    );
    if (recent) {
        return { created: false, cooldown: true, alert: recent };
    }

    const history = [{ status: 'open', at: new Date().toISOString(), by: 'alert_engine', note: triggerCondition }];
    const ins = await dbRun(
        `INSERT INTO noc_alerts (
            dedup_key, rule_id, category, priority, device_id, target_id, area_id,
            title, trigger_condition, status, history_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
        [
            cleanKey,
            rule ? rule.id : null,
            category,
            INCIDENT_PRIORITIES.includes(priority) ? priority : 'medium',
            deviceId,
            targetId,
            areaId,
            title,
            triggerCondition,
            JSON.stringify(history)
        ]
    );

    const createdAlert = await dbGet('SELECT * FROM noc_alerts WHERE id = ?', [ins.lastID]);
    const waSent = await sendAlertWhatsApp(rule, createdAlert);
    if (waSent) {
        await dbRun('UPDATE noc_alerts SET wa_notified_at = CURRENT_TIMESTAMP WHERE id = ?', [createdAlert.id]);
    }
    return { created: true, waSent, alert: createdAlert };
}

async function resolveAlertsByDedupKey(dedupKey, resolvedBy = 'alert_engine', note = 'Kondisi kembali normal') {
    await runNocMigration();
    const openList = await dbAll(
        `SELECT * FROM noc_alerts WHERE dedup_key = ? AND status IN ('open', 'acknowledged')`,
        [dedupKey]
    );
    for (const a of openList) {
        const hist = safeJsonParse(a.history_json, []);
        hist.push({ status: 'resolved', at: new Date().toISOString(), by: resolvedBy, note });
        await dbRun(
            `UPDATE noc_alerts SET status = 'resolved', resolved_by = ?, resolved_at = CURRENT_TIMESTAMP, history_json = ? WHERE id = ?`,
            [resolvedBy, JSON.stringify(hist), a.id]
        );
    }
    return openList.length;
}

async function updateAlertStatus(alertId, status, actor, note = '') {
    await runNocMigration();
    const a = await dbGet('SELECT * FROM noc_alerts WHERE id = ?', [alertId]);
    if (!a) throw new Error('Alert tidak ditemukan.');
    if (!['open', 'acknowledged', 'resolved'].includes(status)) throw new Error('Status alert tidak valid.');

    const hist = safeJsonParse(a.history_json, []);
    hist.push({ status, at: new Date().toISOString(), by: actor.username, note });
    if (status === 'acknowledged') {
        await dbRun(
            `UPDATE noc_alerts SET status = 'acknowledged', acknowledged_by = ?, acknowledged_at = CURRENT_TIMESTAMP, history_json = ? WHERE id = ?`,
            [actor.username, JSON.stringify(hist), alertId]
        );
    } else if (status === 'resolved') {
        await dbRun(
            `UPDATE noc_alerts SET status = 'resolved', resolved_by = ?, resolved_at = CURRENT_TIMESTAMP, history_json = ? WHERE id = ?`,
            [actor.username, JSON.stringify(hist), alertId]
        );
    } else {
        await dbRun('UPDATE noc_alerts SET status = ?, history_json = ? WHERE id = ?', [status, JSON.stringify(hist), alertId]);
    }
    return dbGet('SELECT * FROM noc_alerts WHERE id = ?', [alertId]);
}

/* ------------------------------------------------------------------ */
/* Incident Management                                                 */
/* ------------------------------------------------------------------ */
async function generateIncidentNumber() {
    const now = new Date();
    const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const prefix = `INC-${ymd}-`;
    const row = await dbGet(
        `SELECT COUNT(*) AS cnt FROM noc_incidents WHERE incident_number LIKE ?`,
        [`${prefix}%`]
    );
    const seq = String(((row && row.cnt) || 0) + 1).padStart(4, '0');
    return `${prefix}${seq}`;
}

async function createIncident(payload, actor, sourceIp = null) {
    await runNocMigration();
    const title = String(payload.title || '').trim();
    if (!title) throw new Error('Judul gangguan wajib diisi.');
    const category = INCIDENT_CATEGORIES.includes(payload.category) ? payload.category : 'Lainnya';
    const priority = INCIDENT_PRIORITIES.includes(String(payload.priority || '').toLowerCase())
        ? String(payload.priority).toLowerCase()
        : 'medium';

    // Anti-duplikat untuk mass outage incident
    if (payload.mass_outage_key) {
        const existing = await dbGet(
            `SELECT * FROM noc_incidents WHERE mass_outage_key = ? AND status NOT IN ('resolved', 'closed') LIMIT 1`,
            [payload.mass_outage_key]
        );
        if (existing) {
            if (payload.affected_customers_count && payload.affected_customers_count > existing.affected_customers_count) {
                await dbRun(
                    'UPDATE noc_incidents SET affected_customers_count = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
                    [payload.affected_customers_count, existing.id]
                );
            }
            return { created: false, deduplicated: true, incident: existing };
        }
    }

    const incNumber = await generateIncidentNumber();
    const deviceIds = Array.isArray(payload.device_ids) ? payload.device_ids.map(Number).filter(Boolean) : [];
    const customerIds = Array.isArray(payload.customer_ids) ? payload.customer_ids.map(Number).filter(Boolean) : [];
    const affectedCount = Number(payload.affected_customers_count) || customerIds.length || 0;

    const ins = await dbRun(
        `INSERT INTO noc_incidents (
            incident_number, title, category, priority, status, area_id, location,
            affected_customers_count, is_mass_outage, mass_outage_key, assigned_to,
            assigned_technician_id, created_by, chronology, troubleshooting_steps, inspection_result
         ) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            incNumber,
            title,
            category,
            priority,
            payload.area_id || null,
            payload.location || '',
            affectedCount,
            payload.is_mass_outage ? 1 : 0,
            payload.mass_outage_key || null,
            payload.assigned_to || null,
            payload.assigned_technician_id || null,
            actor.username || 'system',
            payload.chronology || '',
            payload.troubleshooting_steps || '',
            payload.inspection_result || ''
        ]
    );
    const incidentId = ins.lastID;

    for (const did of deviceIds) {
        await dbRun('INSERT OR IGNORE INTO noc_incident_devices (incident_id, device_id) VALUES (?, ?)', [incidentId, did]);
    }
    for (const cid of customerIds) {
        await dbRun('INSERT OR IGNORE INTO noc_incident_customers (incident_id, customer_id) VALUES (?, ?)', [incidentId, cid]);
    }
    if (payload.alert_id) {
        await dbRun('UPDATE noc_alerts SET incident_id = ? WHERE id = ?', [incidentId, payload.alert_id]);
    }

    await dbRun(
        `INSERT INTO noc_incident_comments (incident_id, author_username, author_role, action_type, body)
         VALUES (?, ?, ?, 'status_change', ?)`,
        [incidentId, actor.username || 'system', actor.role || 'system', `Tiket incident ${incNumber} dibuat dengan prioritas ${priority.toUpperCase()}.`]
    );

    await logNocAudit({
        actorUsername: actor.username,
        actorRole: actor.role,
        actionType: 'INCIDENT_CREATE',
        params: { incident_number: incNumber, category, priority, affectedCount },
        reason: title,
        resultStatus: 'success',
        sourceIp
    });

    const incident = await dbGet('SELECT * FROM noc_incidents WHERE id = ?', [incidentId]);
    return { created: true, incident };
}

async function updateIncident(incidentId, updates, actor, sourceIp = null) {
    await runNocMigration();
    const existing = await dbGet('SELECT * FROM noc_incidents WHERE id = ?', [incidentId]);
    if (!existing) throw new Error('Incident tidak ditemukan.');

    const nextTitle = updates.title !== undefined && String(updates.title).trim() ? String(updates.title).trim() : existing.title;
    const nextCat = updates.category && INCIDENT_CATEGORIES.includes(updates.category) ? updates.category : existing.category;
    const nextStatus = updates.status && INCIDENT_STATUSES.includes(updates.status) ? updates.status : existing.status;
    const nextPriority = updates.priority && INCIDENT_PRIORITIES.includes(updates.priority) ? updates.priority : existing.priority;
    const nextAffected = updates.affected_customers_count !== undefined ? Number(updates.affected_customers_count) || 0 : existing.affected_customers_count;

    const ackAt = (nextStatus === 'acknowledged' && !existing.acknowledged_at) ? new Date().toISOString() : existing.acknowledged_at;
    const resAt = (nextStatus === 'resolved' && !existing.resolved_at) ? new Date().toISOString() : existing.resolved_at;
    const clsAt = (nextStatus === 'closed' && !existing.closed_at) ? new Date().toISOString() : existing.closed_at;

    await dbRun(
        `UPDATE noc_incidents SET
            title = ?, category = ?, status = ?, priority = ?, location = ?,
            affected_customers_count = ?, assigned_to = ?, assigned_technician_id = ?,
            chronology = ?, troubleshooting_steps = ?, inspection_result = ?,
            acknowledged_at = ?, resolved_at = ?, closed_at = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [
            nextTitle,
            nextCat,
            nextStatus,
            nextPriority,
            updates.location !== undefined ? updates.location : existing.location,
            nextAffected,
            updates.assigned_to !== undefined ? updates.assigned_to : existing.assigned_to,
            updates.assigned_technician_id !== undefined ? (updates.assigned_technician_id || null) : existing.assigned_technician_id,
            updates.chronology !== undefined ? updates.chronology : existing.chronology,
            updates.troubleshooting_steps !== undefined ? updates.troubleshooting_steps : existing.troubleshooting_steps,
            updates.inspection_result !== undefined ? updates.inspection_result : existing.inspection_result,
            ackAt,
            resAt,
            clsAt,
            incidentId
        ]
    );

    if (nextStatus !== existing.status || updates.comment) {
        const note = updates.comment || `Status diperbarui dari ${existing.status} ke ${nextStatus}`;
        const actionType = nextStatus === 'escalated' ? 'escalation' : (actor.role === 'technician' ? 'field_report' : 'status_change');
        await dbRun(
            `INSERT INTO noc_incident_comments (incident_id, author_username, author_role, action_type, body)
             VALUES (?, ?, ?, ?, ?)`,
            [incidentId, actor.username, actor.role, actionType, note]
        );
    }

    await logNocAudit({
        actorUsername: actor.username,
        actorRole: actor.role,
        actionType: 'INCIDENT_UPDATE',
        params: { incident_number: existing.incident_number, from: existing.status, to: nextStatus },
        reason: updates.comment || 'Update incident',
        resultStatus: 'success',
        sourceIp
    });

    return getIncidentDetail(incidentId);
}

async function addIncidentComment(incidentId, body, actor, actionType = 'comment') {
    await runNocMigration();
    const existing = await dbGet('SELECT id FROM noc_incidents WHERE id = ?', [incidentId]);
    if (!existing) throw new Error('Incident tidak ditemukan.');
    const clean = String(body || '').trim();
    if (!clean) throw new Error('Isi komentar tidak boleh kosong.');
    await dbRun(
        `INSERT INTO noc_incident_comments (incident_id, author_username, author_role, action_type, body)
         VALUES (?, ?, ?, ?, ?)`,
        [incidentId, actor.username, actor.role, actionType, clean]
    );
    await dbRun('UPDATE noc_incidents SET updated_at = CURRENT_TIMESTAMP WHERE id = ?', [incidentId]);
    return dbAll('SELECT * FROM noc_incident_comments WHERE incident_id = ? ORDER BY created_at ASC', [incidentId]);
}

async function getIncidentDetail(incidentId) {
    await runNocMigration();
    const incident = await dbGet(
        `SELECT i.*, ca.name AS area_name, t.name AS technician_name
         FROM noc_incidents i
         LEFT JOIN coverage_areas ca ON ca.id = i.area_id
         LEFT JOIN technicians t ON t.id = i.assigned_technician_id
         WHERE i.id = ?`,
        [incidentId]
    );
    if (!incident) return null;
    const [comments, devices, customers] = await Promise.all([
        dbAll('SELECT * FROM noc_incident_comments WHERE incident_id = ? ORDER BY created_at ASC', [incidentId]),
        dbAll(
            `SELECT d.id, d.name, d.device_type, d.host, s.status
             FROM noc_incident_devices idv
             INNER JOIN noc_devices d ON d.id = idv.device_id
             LEFT JOIN noc_device_status s ON s.device_id = d.id
             WHERE idv.incident_id = ?`,
            [incidentId]
        ),
        dbAll(
            `SELECT c.id, c.name, c.pppoe_username, c.status, c.is_online
             FROM noc_incident_customers ic
             INNER JOIN customers c ON c.id = ic.customer_id
             WHERE ic.incident_id = ?`,
            [incidentId]
        )
    ]);
    return { ...incident, comments, devices, customers };
}

/* ------------------------------------------------------------------ */
/* Mass Outage Detection (Anti-Duplikat & Evidence-Based)              */
/* ------------------------------------------------------------------ */
async function evaluateMassOutage() {
    await runNocMigration();
    const rule = await dbGet("SELECT * FROM noc_alert_rules WHERE metric = 'mass_outage' AND is_active = 1 LIMIT 1");
    const threshold = (rule && Number(rule.threshold)) || 15;

    // Hanya pelanggan aktif yang terdeteksi offline secara aktual (is_online = 0)
    const groups = await dbAll(
        `SELECT
            c.coverage_area_id AS area_id,
            COALESCE(ca.name, 'Area Tanpa Label') AS area_name,
            COUNT(*) AS offline_count
         FROM customers c
         LEFT JOIN coverage_areas ca ON ca.id = c.coverage_area_id
         WHERE c.status = 'active' AND c.is_online = 0 AND c.coverage_area_id IS NOT NULL
         GROUP BY c.coverage_area_id`
    );

    const detected = [];
    for (const g of groups) {
        const massKey = `mass_outage:area:${g.area_id}`;
        if (g.offline_count >= threshold) {
            const affectedRows = await dbAll(
                `SELECT id FROM customers WHERE status = 'active' AND is_online = 0 AND coverage_area_id = ? LIMIT 500`,
                [g.area_id]
            );
            const customerIds = affectedRows.map((r) => r.id);

            const alertRes = await triggerAlert({
                dedupKey: massKey,
                rule,
                category: 'Backbone',
                priority: 'critical',
                areaId: g.area_id,
                title: `Indikasi Gangguan Massal — Area ${g.area_name} (${g.offline_count} pelanggan offline)`,
                triggerCondition: `Terdeteksi ${g.offline_count} pelanggan aktif offline di area ${g.area_name} (threshold >= ${threshold}). Perlu pemeriksaan perangkat induk oleh NOC.`
            });

            detected.push({
                area_id: g.area_id,
                area_name: g.area_name,
                offline_count: g.offline_count,
                customer_ids: customerIds,
                mass_outage_key: massKey,
                alert_created: alertRes.created
            });
        } else {
            // Pulih di bawah threshold -> tutup alert aktif untuk area ini
            await resolveAlertsByDedupKey(massKey, 'mass_outage_engine', `Jumlah pelanggan offline turun ke ${g.offline_count} (di bawah threshold ${threshold}).`);
        }
    }
    return { threshold, detected };
}

module.exports = {
    INCIDENT_CATEGORIES,
    INCIDENT_PRIORITIES,
    INCIDENT_STATUSES,
    triggerAlert,
    resolveAlertsByDedupKey,
    updateAlertStatus,
    createIncident,
    updateIncident,
    addIncidentComment,
    getIncidentDetail,
    evaluateMassOutage
};
