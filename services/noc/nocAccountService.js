/**
 * NOC Account & Permission Management Service
 * Mengelola akun petugas NOC secara terpisah penuh dari User Management Administrasi.
 */
const bcrypt = require('bcrypt');
const billingManager = require('../../config/billing');
const { parsePhone, toE164 } = require('../../utils/phone');
const { runNocMigration, NOC_PERMISSION_GROUPS } = require('../../migrations/noc_schema');
const { getEffectivePermissionsForIdentity, logNocAudit } = require('./nocPermissionService');

const db = () => billingManager.db;
const dbGet = (sql, params = []) => new Promise((resolve, reject) =>
    db().get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null))));
const dbAll = (sql, params = []) => new Promise((resolve, reject) =>
    db().all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
const dbRun = (sql, params = []) => new Promise((resolve, reject) =>
    db().run(sql, params, function (err) { return err ? reject(err) : resolve(this); }));

function sanitizeAccount(row) {
    if (!row) return null;
    const isOnline = Number(row.is_active) === 1
        && row.last_active_at
        && (Date.now() - new Date(row.last_active_at + (String(row.last_active_at).endsWith('Z') ? '' : 'Z')).getTime()) <= 15 * 60 * 1000;
    return {
        id: row.id,
        username: row.username,
        name: row.name,
        email: row.email || '',
        phone_number: row.phone_number || '',
        phone_country_code: row.phone_country_code || 'ID',
        role: 'noc',
        permission_group: row.permission_group || 'noc_operator',
        permission_group_label: (NOC_PERMISSION_GROUPS[row.permission_group] && NOC_PERMISSION_GROUPS[row.permission_group].label) || 'Custom Permission',
        is_active: Number(row.is_active) === 1,
        is_two_factor_enabled: Number(row.is_two_factor_enabled) === 1,
        is_online: Boolean(isOnline),
        last_login_at: row.last_login_at || null,
        last_active_at: row.last_active_at || null,
        last_ip: row.last_ip || null,
        created_by: row.created_by || 'admin',
        created_at: row.created_at,
        updated_at: row.updated_at
    };
}

async function getSummaryStats() {
    await runNocMigration();
    const counts = await dbGet(`
        SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS active,
            SUM(CASE WHEN is_active = 0 THEN 1 ELSE 0 END) AS inactive,
            SUM(CASE WHEN is_active = 1 AND last_active_at >= datetime('now', '-15 minutes') THEN 1 ELSE 0 END) AS online_now
        FROM noc_accounts
    `);
    const lastAudit = await dbGet(
        `SELECT actor_username, action_type, created_at FROM noc_audit_logs WHERE actor_role = 'noc' ORDER BY id DESC LIMIT 1`
    );
    const lastLogin = await dbGet(
        `SELECT username, login_time FROM login_history WHERE user_type = 'noc' AND status = 'success' ORDER BY id DESC LIMIT 1`
    ).catch(() => null);

    return {
        total: (counts && counts.total) || 0,
        active: (counts && counts.active) || 0,
        inactive: (counts && counts.inactive) || 0,
        currently_online: (counts && counts.online_now) || 0,
        last_activity: lastAudit
            ? { username: lastAudit.actor_username, action: lastAudit.action_type, at: lastAudit.created_at }
            : (lastLogin ? { username: lastLogin.username, action: 'LOGIN', at: lastLogin.login_time } : null)
    };
}

async function listAccounts({ search = '', status = 'all' } = {}) {
    await runNocMigration();
    const params = [];
    let where = '1=1';
    if (status === 'active') where += ' AND is_active = 1';
    if (status === 'inactive') where += ' AND is_active = 0';
    if (search && String(search).trim()) {
        const q = `%${String(search).trim().toLowerCase()}%`;
        where += ' AND (LOWER(username) LIKE ? OR LOWER(name) LIKE ? OR LOWER(COALESCE(email,"")) LIKE ? OR LOWER(COALESCE(phone_number,"")) LIKE ?)';
        params.push(q, q, q, q);
    }
    const rows = await dbAll(`SELECT * FROM noc_accounts WHERE ${where} ORDER BY id DESC`, params);
    return rows.map(sanitizeAccount);
}

async function getAccountDetail(id) {
    await runNocMigration();
    const row = await dbGet('SELECT * FROM noc_accounts WHERE id = ?', [Number(id)]);
    if (!row) return null;
    const account = sanitizeAccount(row);

    const [effectiveSet, overrides, loginHistory, activityLogs] = await Promise.all([
        getEffectivePermissionsForIdentity({ role: 'noc', id: row.id }),
        dbAll('SELECT permission_code, allowed FROM noc_account_permissions WHERE noc_account_id = ?', [row.id]),
        dbAll(
            `SELECT status, ip_address, user_agent, message, login_time
             FROM login_history WHERE user_type = 'noc' AND LOWER(username) = LOWER(?)
             ORDER BY id DESC LIMIT 25`,
            [row.username]
        ).catch(() => []),
        dbAll(
            `SELECT action_type, device_label, reason, result_status, result_message, source_ip, created_at
             FROM noc_audit_logs WHERE actor_role = 'noc' AND LOWER(actor_username) = LOWER(?)
             ORDER BY id DESC LIMIT 30`,
            [row.username]
        ).catch(() => [])
    ]);

    const overrideMap = {};
    for (const o of overrides) overrideMap[o.permission_code] = Number(o.allowed) === 1;

    return {
        account,
        effective_permissions: Array.from(effectiveSet),
        overrides: overrideMap,
        login_history: loginHistory,
        activity_logs: activityLogs
    };
}

function normalizePhoneField(raw, countryHint = 'ID') {
    const clean = String(raw || '').trim();
    if (!clean) return { phone: '', country: 'ID' };
    const parsed = parsePhone(clean, countryHint || 'ID');
    if (!parsed.valid) {
        throw new Error('Format nomor WhatsApp tidak valid.');
    }
    return { phone: parsed.e164 || toE164(clean, countryHint), country: parsed.country || 'ID' };
}

async function createAccount(payload, actor, sourceIp = null) {
    await runNocMigration();
    const name = String(payload.name || '').trim();
    const username = String(payload.username || '').trim();
    const email = String(payload.email || '').trim();
    const password = String(payload.password || '');
    const group = payload.permission_group && (NOC_PERMISSION_GROUPS[payload.permission_group] || payload.permission_group === 'custom')
        ? payload.permission_group
        : 'noc_operator';
    const isActive = payload.is_active === false || payload.is_active === '0' || payload.status === 'inactive' ? 0 : 1;

    if (!name) throw new Error('Nama lengkap wajib diisi.');
    if (!/^[a-zA-Z0-9._-]{3,40}$/.test(username)) {
        throw new Error('Username harus 3–40 karakter (huruf, angka, titik, underscore, atau strip).');
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error('Format alamat email tidak valid.');
    }
    if (password.length < 6) {
        throw new Error('Password awal minimal 6 karakter.');
    }

    const { phone, country } = normalizePhoneField(payload.phone_number, payload.phone_country_code || 'ID');

    const [dupNoc, dupAdmin] = await Promise.all([
        dbGet('SELECT id FROM noc_accounts WHERE LOWER(username) = LOWER(?)', [username]),
        dbGet('SELECT id FROM admins WHERE LOWER(username) = LOWER(?)', [username])
    ]);
    if (dupNoc || dupAdmin) {
        const err = new Error('Username sudah terdaftar di sistem.');
        err.statusCode = 409;
        throw err;
    }

    const hash = await bcrypt.hash(password, 10);
    const ins = await dbRun(
        `INSERT INTO noc_accounts (
            username, password, name, email, phone_number, phone_country_code,
            role, permission_group, is_active, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'noc', ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        [username, hash, name, email, phone, country, group, isActive, actor.username || 'admin']
    );
    const accountId = ins.lastID;

    if (payload.permissions && typeof payload.permissions === 'object') {
        for (const [code, allowed] of Object.entries(payload.permissions)) {
            await dbRun(
                `INSERT INTO noc_account_permissions (noc_account_id, permission_code, allowed, updated_by)
                 VALUES (?, ?, ?, ?)`,
                [accountId, code, allowed ? 1 : 0, actor.username || 'admin']
            );
        }
    }

    await logNocAudit({
        actorUsername: actor.username,
        actorRole: actor.role,
        actionType: 'NOC_ACCOUNT_CREATE',
        params: { id: accountId, username, name, permission_group: group, is_active: isActive },
        resultStatus: 'success',
        sourceIp
    });

    const row = await dbGet('SELECT * FROM noc_accounts WHERE id = ?', [accountId]);
    return sanitizeAccount(row);
}

async function updateAccount(id, payload, actor, sourceIp = null) {
    await runNocMigration();
    const numId = Number(id);
    const existing = await dbGet('SELECT * FROM noc_accounts WHERE id = ?', [numId]);
    if (!existing) throw new Error('Akun NOC tidak ditemukan.');

    const name = payload.name !== undefined ? String(payload.name).trim() : existing.name;
    const username = payload.username !== undefined ? String(payload.username).trim() : existing.username;
    const email = payload.email !== undefined ? String(payload.email).trim() : (existing.email || '');
    const group = payload.permission_group && (NOC_PERMISSION_GROUPS[payload.permission_group] || payload.permission_group === 'custom')
        ? payload.permission_group
        : existing.permission_group;

    if (!name) throw new Error('Nama lengkap wajib diisi.');
    if (!/^[a-zA-Z0-9._-]{3,40}$/.test(username)) throw new Error('Format username tidak valid.');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Format email tidak valid.');

    const phoneObj = payload.phone_number !== undefined
        ? normalizePhoneField(payload.phone_number, payload.phone_country_code || existing.phone_country_code || 'ID')
        : { phone: existing.phone_number || '', country: existing.phone_country_code || 'ID' };

    const [dupNoc, dupAdmin] = await Promise.all([
        dbGet('SELECT id FROM noc_accounts WHERE LOWER(username) = LOWER(?) AND id != ?', [username, numId]),
        dbGet('SELECT id FROM admins WHERE LOWER(username) = LOWER(?)', [username])
    ]);
    if (dupNoc || dupAdmin) throw new Error('Username sudah digunakan akun lain.');

    await dbRun(
        `UPDATE noc_accounts SET
            username = ?, name = ?, email = ?, phone_number = ?, phone_country_code = ?,
            permission_group = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [username, name, email, phoneObj.phone, phoneObj.country, group, numId]
    );

    if (payload.permissions && typeof payload.permissions === 'object') {
        await dbRun('DELETE FROM noc_account_permissions WHERE noc_account_id = ?', [numId]);
        for (const [code, val] of Object.entries(payload.permissions)) {
            if (val === 'inherit' || val === null) continue;
            await dbRun(
                `INSERT INTO noc_account_permissions (noc_account_id, permission_code, allowed, updated_by)
                 VALUES (?, ?, ?, ?)`,
                [numId, code, val ? 1 : 0, actor.username || 'admin']
            );
        }
    }

    await logNocAudit({
        actorUsername: actor.username,
        actorRole: actor.role,
        actionType: 'NOC_ACCOUNT_UPDATE',
        params: { id: numId, username, permission_group: group },
        resultStatus: 'success',
        sourceIp
    });

    const updated = await dbGet('SELECT * FROM noc_accounts WHERE id = ?', [numId]);
    return sanitizeAccount(updated);
}

async function setAccountStatus(id, isActive, actor, sourceIp = null) {
    await runNocMigration();
    const numId = Number(id);
    const existing = await dbGet('SELECT * FROM noc_accounts WHERE id = ?', [numId]);
    if (!existing) throw new Error('Akun NOC tidak ditemukan.');
    const flag = isActive ? 1 : 0;
    await dbRun('UPDATE noc_accounts SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [flag, numId]);
    await logNocAudit({
        actorUsername: actor.username,
        actorRole: actor.role,
        actionType: flag ? 'NOC_ACCOUNT_ACTIVATE' : 'NOC_ACCOUNT_DEACTIVATE',
        params: { id: numId, username: existing.username },
        resultStatus: 'success',
        sourceIp
    });
    const updated = await dbGet('SELECT * FROM noc_accounts WHERE id = ?', [numId]);
    return sanitizeAccount(updated);
}

async function resetAccountPassword(id, newPassword, actor, sourceIp = null) {
    await runNocMigration();
    const numId = Number(id);
    const existing = await dbGet('SELECT id, username FROM noc_accounts WHERE id = ?', [numId]);
    if (!existing) throw new Error('Akun NOC tidak ditemukan.');
    const pwd = String(newPassword || '');
    if (pwd.length < 6) throw new Error('Password baru minimal 6 karakter.');
    const hash = await bcrypt.hash(pwd, 10);
    await dbRun('UPDATE noc_accounts SET password = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [hash, numId]);
    await logNocAudit({
        actorUsername: actor.username,
        actorRole: actor.role,
        actionType: 'NOC_ACCOUNT_RESET_PASSWORD',
        params: { id: numId, username: existing.username },
        resultStatus: 'success',
        sourceIp
    });
    return { id: numId, username: existing.username };
}

async function getPermissionsAndAdminAccessMatrix() {
    await runNocMigration();
    const [permissions, roleRows, admins, adminPerms] = await Promise.all([
        dbAll('SELECT code, category, description FROM noc_permissions ORDER BY category, code'),
        dbAll("SELECT role, permission_code, allowed FROM noc_role_permissions WHERE role = 'noc'"),
        dbAll(`SELECT id, username, COALESCE(name, username) AS name, COALESCE(role, CASE WHEN id = 1 THEN 'super_admin' ELSE 'admin' END) AS role
               FROM admins WHERE LOWER(COALESCE(role, 'admin')) != 'noc' AND COALESCE(is_active, 1) = 1 ORDER BY id ASC`),
        dbAll('SELECT admin_id, permission_code, allowed FROM noc_admin_permissions')
    ]);

    const nocRoleMap = {};
    for (const r of roleRows) nocRoleMap[r.permission_code] = Number(r.allowed) === 1;

    const adminAccessMap = {};
    for (const ap of adminPerms) {
        if (!adminAccessMap[ap.admin_id]) adminAccessMap[ap.admin_id] = {};
        adminAccessMap[ap.admin_id][ap.permission_code] = Number(ap.allowed) === 1;
    }

    return {
        permissions,
        permission_groups: NOC_PERMISSION_GROUPS,
        noc_role_defaults: nocRoleMap,
        admins: admins.filter((a) => a.role !== 'super_admin'),
        admin_noc_permissions: adminAccessMap
    };
}

async function updateNocRoleDefaults(permissionsMap, actor, sourceIp = null) {
    await runNocMigration();
    for (const [code, allowed] of Object.entries(permissionsMap || {})) {
        await dbRun(
            `INSERT INTO noc_role_permissions (role, permission_code, allowed, updated_by, updated_at)
             VALUES ('noc', ?, ?, ?, CURRENT_TIMESTAMP)
             ON CONFLICT(role, permission_code) DO UPDATE SET
                allowed = excluded.allowed, updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP`,
            [code, allowed ? 1 : 0, actor.username]
        );
    }
    await logNocAudit({
        actorUsername: actor.username,
        actorRole: actor.role,
        actionType: 'NOC_ROLE_DEFAULT_UPDATE',
        params: { updated_keys: Object.keys(permissionsMap || {}).length },
        resultStatus: 'success',
        sourceIp
    });
}

async function updateAdminExplicitNocAccess(adminId, permissionsMap, actor, sourceIp = null) {
    await runNocMigration();
    const numId = Number(adminId);
    await dbRun('DELETE FROM noc_admin_permissions WHERE admin_id = ?', [numId]);
    for (const [code, allowed] of Object.entries(permissionsMap || {})) {
        if (allowed) {
            await dbRun(
                `INSERT INTO noc_admin_permissions (admin_id, permission_code, allowed, updated_by)
                 VALUES (?, ?, 1, ?)`,
                [numId, code, actor.username]
            );
        }
    }
    await logNocAudit({
        actorUsername: actor.username,
        actorRole: actor.role,
        actionType: 'ADMIN_NOC_ACCESS_UPDATE',
        params: { admin_id: numId },
        resultStatus: 'success',
        sourceIp
    });
}

module.exports = {
    getSummaryStats,
    listAccounts,
    getAccountDetail,
    createAccount,
    updateAccount,
    setAccountStatus,
    resetAccountPassword,
    getPermissionsAndAdminAccessMatrix,
    updateNocRoleDefaults,
    updateAdminExplicitNocAccess
};
