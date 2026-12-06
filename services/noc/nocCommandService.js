/**
 * NOC Device Command Queue & High-Risk Approval Workflow Service
 * - Hanya mengizinkan perintah dalam allowlist adapter (tidak ada arbitrary CLI/shell).
 * - Wajib menyertakan alasan tindakan.
 * - Rate limit per user + pencegahan perintah duplikat yang sedang berjalan.
 * - Tindakan berisiko tinggi (enable/disable interface, reboot ONU OLT) WAJIB approval Admin/Super Admin.
 * - Semua aktivitas dicatat di noc_device_commands dan noc_audit_logs tanpa secret.
 */
const billingManager = require('../../config/billing');
const { runNocMigration } = require('../../migrations/noc_schema');
const { hasPermission, logNocAudit } = require('./nocPermissionService');
const { redactSafeParams } = require('./nocCryptoService');
const mikrotikAdapter = require('./adapters/mikrotikAdapter');
const zteC300Adapter = require('./adapters/zteC300Adapter');
const genieAcsAdapter = require('./adapters/genieAcsAdapter');

const db = () => billingManager.db;
const dbGet = (sql, params = []) => new Promise((resolve, reject) =>
    db().get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null))));
const dbAll = (sql, params = []) => new Promise((resolve, reject) =>
    db().all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
const dbRun = (sql, params = []) => new Promise((resolve, reject) =>
    db().run(sql, params, function (err) { return err ? reject(err) : resolve(this); }));

// In-memory rate limit: maks 10 tindakan perangkat per menit per user
const userRateBuckets = new Map();
function checkCommandRateLimit(username) {
    const now = Date.now();
    const key = String(username || 'anon');
    const arr = (userRateBuckets.get(key) || []).filter((ts) => now - ts < 60000);
    if (arr.length >= 10) {
        throw new Error('Batas frekuensi tindakan perangkat tercapai (maks 10 tindakan/menit). Tunggu sebentar.');
    }
    arr.push(now);
    userRateBuckets.set(key, arr);
}

function getCommandPolicy(deviceType, commandKey) {
    if (deviceType === 'mikrotik') return mikrotikAdapter.ALLOWLIST_COMMANDS[commandKey] || null;
    if (deviceType === 'olt_zte_c300') return zteC300Adapter.ALLOWLIST_OLT_COMMANDS[commandKey] || null;
    if (deviceType === 'genieacs') return genieAcsAdapter.ALLOWLIST_GENIEACS_TASKS[commandKey] || null;
    return null;
}

async function executeQueuedCommand(commandId) {
    const cmd = await dbGet('SELECT * FROM noc_device_commands WHERE id = ?', [commandId]);
    if (!cmd) throw new Error('Perintah tidak ditemukan.');
    if (cmd.requires_approval && cmd.approval_status !== 'approved') {
        throw new Error('Perintah berisiko tinggi ini belum disetujui Admin/Super Admin.');
    }

    await dbRun("UPDATE noc_device_commands SET status = 'running' WHERE id = ?", [commandId]);
    const params = (() => { try { return JSON.parse(cmd.params_json || '{}'); } catch (_) { return {}; } })();

    try {
        let execResult;
        if (cmd.device_type === 'mikrotik') {
            const dev = await dbGet('SELECT * FROM noc_devices WHERE id = ?', [cmd.device_id]);
            if (!dev || !dev.external_ref_id) throw new Error('Router MikroTik target tidak valid.');
            const routerRow = await dbGet('SELECT * FROM routers WHERE id = ?', [dev.external_ref_id]);
            if (!routerRow) throw new Error('Konfigurasi router tidak ditemukan.');
            execResult = await mikrotikAdapter.executeAllowlistedCommand(routerRow, cmd.command_key, params);
        } else if (cmd.device_type === 'olt_zte_c300') {
            const dev = await dbGet('SELECT * FROM noc_devices WHERE id = ?', [cmd.device_id]);
            if (!dev || !dev.external_ref_id) throw new Error('OLT ZTE C300 target tidak valid.');
            const oltRow = await dbGet('SELECT * FROM olts WHERE id = ?', [dev.external_ref_id]);
            if (!oltRow) throw new Error('Konfigurasi OLT tidak ditemukan.');
            execResult = await zteC300Adapter.executeAllowlistedOltCommand(oltRow, cmd.command_key, params);
        } else if (cmd.device_type === 'genieacs') {
            execResult = await genieAcsAdapter.executeAllowlistedTask(cmd.target_ref, cmd.command_key, params);
        } else {
            throw new Error(`Tipe perangkat "${cmd.device_type}" tidak mendukung eksekusi perintah.`);
        }

        await dbRun(
            `UPDATE noc_device_commands SET status = 'succeeded', result_summary = ?, result_json = ?, executed_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [execResult.summary || 'Berhasil', JSON.stringify(redactSafeParams(execResult.data || {})), commandId]
        );
        await logNocAudit({
            actorUsername: cmd.requested_by,
            actorRole: cmd.requested_role,
            deviceId: cmd.device_id,
            deviceLabel: cmd.target_ref || `${cmd.device_type}#${cmd.device_id}`,
            actionType: `CMD:${cmd.device_type}:${cmd.command_key}`,
            params,
            reason: cmd.reason,
            resultStatus: 'success',
            resultMessage: execResult.summary || 'Berhasil'
        });
        return dbGet('SELECT * FROM noc_device_commands WHERE id = ?', [commandId]);
    } catch (err) {
        await dbRun(
            `UPDATE noc_device_commands SET status = 'failed', result_summary = ?, executed_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [err.message || 'Eksekusi gagal', commandId]
        );
        await logNocAudit({
            actorUsername: cmd.requested_by,
            actorRole: cmd.requested_role,
            deviceId: cmd.device_id,
            deviceLabel: cmd.target_ref || `${cmd.device_type}#${cmd.device_id}`,
            actionType: `CMD:${cmd.device_type}:${cmd.command_key}`,
            params,
            reason: cmd.reason,
            resultStatus: 'failed',
            resultMessage: err.message
        });
        return dbGet('SELECT * FROM noc_device_commands WHERE id = ?', [commandId]);
    }
}

async function requestDeviceCommand({ session, actor, deviceId = null, deviceType, targetRef = '', commandKey, params = {}, reason = '', sourceIp = null }) {
    await runNocMigration();
    const policy = getCommandPolicy(deviceType, commandKey);
    if (!policy) {
        throw new Error(`Perintah "${commandKey}" pada "${deviceType}" tidak diizinkan (di luar allowlist).`);
    }

    const allowed = await hasPermission(session, policy.permission);
    if (!allowed) {
        await logNocAudit({
            actorUsername: actor.username,
            actorRole: actor.role,
            deviceId,
            deviceLabel: targetRef || `${deviceType}#${deviceId}`,
            actionType: `CMD_DENIED:${deviceType}:${commandKey}`,
            params,
            reason,
            resultStatus: 'denied',
            resultMessage: `Missing permission ${policy.permission}`,
            sourceIp
        });
        const err = new Error(`Anda tidak memiliki izin (${policy.permission}) untuk tindakan ini.`);
        err.statusCode = 403;
        throw err;
    }

    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 3) {
        throw new Error('Alasan tindakan wajib diisi (minimal 3 karakter).');
    }

    checkCommandRateLimit(actor.username);

    // Pencegahan perintah ganda yang sedang berjalan / pending approval untuk target yang sama
    const duplicate = await dbGet(
        `SELECT id FROM noc_device_commands
         WHERE device_type = ? AND COALESCE(device_id, 0) = COALESCE(?, 0)
           AND COALESCE(target_ref, '') = ? AND command_key = ?
           AND status IN ('pending_approval', 'queued', 'running')
         LIMIT 1`,
        [deviceType, deviceId, String(targetRef || ''), commandKey]
    );
    if (duplicate) {
        throw new Error('Perintah serupa untuk target ini sedang dalam antrean atau menunggu persetujuan.');
    }

    const isPrivilegedApprover = actor.role === 'super_admin' || actor.role === 'admin';
    const needsApproval = Boolean(policy.requiresApproval && !isPrivilegedApprover);

    const ins = await dbRun(
        `INSERT INTO noc_device_commands (
            device_id, device_type, target_ref, command_key, params_json,
            risk_level, requires_approval, approval_status, reason, status,
            requested_by, requested_role
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            deviceId || null,
            deviceType,
            String(targetRef || ''),
            commandKey,
            JSON.stringify(redactSafeParams(params || {})),
            policy.risk,
            needsApproval ? 1 : 0,
            needsApproval ? 'pending' : 'not_required',
            cleanReason,
            needsApproval ? 'pending_approval' : 'queued',
            actor.username,
            actor.role
        ]
    );

    if (needsApproval) {
        await logNocAudit({
            actorUsername: actor.username,
            actorRole: actor.role,
            deviceId,
            deviceLabel: targetRef || `${deviceType}#${deviceId}`,
            actionType: `CMD_PENDING_APPROVAL:${deviceType}:${commandKey}`,
            params,
            reason: cleanReason,
            resultStatus: 'pending_approval',
            resultMessage: 'Menunggu persetujuan Admin/Super Admin',
            sourceIp
        });
        return dbGet('SELECT * FROM noc_device_commands WHERE id = ?', [ins.lastID]);
    }

    return executeQueuedCommand(ins.lastID);
}

async function decideApproval(commandId, decision, note, actor, sourceIp = null) {
    await runNocMigration();
    const cmd = await dbGet('SELECT * FROM noc_device_commands WHERE id = ?', [commandId]);
    if (!cmd) throw new Error('Permintaan perintah tidak ditemukan.');
    if (cmd.approval_status !== 'pending') {
        throw new Error('Permintaan ini tidak dalam status menunggu persetujuan.');
    }

    if (decision === 'reject') {
        await dbRun(
            `UPDATE noc_device_commands SET approval_status = 'rejected', status = 'rejected', approved_by = ?, approved_at = CURRENT_TIMESTAMP, approval_note = ? WHERE id = ?`,
            [actor.username, String(note || ''), commandId]
        );
        await logNocAudit({
            actorUsername: actor.username,
            actorRole: actor.role,
            deviceId: cmd.device_id,
            actionType: `CMD_REJECTED:${cmd.device_type}:${cmd.command_key}`,
            params: { commandId },
            reason: note || 'Ditolak Admin',
            resultStatus: 'denied',
            sourceIp
        });
        return dbGet('SELECT * FROM noc_device_commands WHERE id = ?', [commandId]);
    }

    await dbRun(
        `UPDATE noc_device_commands SET approval_status = 'approved', status = 'queued', approved_by = ?, approved_at = CURRENT_TIMESTAMP, approval_note = ? WHERE id = ?`,
        [actor.username, String(note || ''), commandId]
    );
    return executeQueuedCommand(commandId);
}

async function listCommands({ status = '', limit = 50 } = {}) {
    await runNocMigration();
    const params = [];
    let where = '1=1';
    if (status) {
        where = 'c.status = ?';
        params.push(status);
    }
    params.push(Math.min(Number(limit) || 50, 200));
    return dbAll(
        `SELECT c.*, d.name AS device_name, d.host AS device_host
         FROM noc_device_commands c
         LEFT JOIN noc_devices d ON d.id = c.device_id
         WHERE ${where}
         ORDER BY c.id DESC
         LIMIT ?`,
        params
    );
}

module.exports = {
    requestDeviceCommand,
    decideApproval,
    listCommands
};
