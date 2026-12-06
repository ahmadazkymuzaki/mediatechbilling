/**
 * NOC Explicit Role & Granular Permission Service
 *
 * Aturan ketat pemisahan role:
 *  - Role `noc` berasal dari tabel `noc_accounts` (session `isNoc = true`, BUKAN `isAdmin`).
 *  - Role `super_admin` memiliki akses penuh seluruh permission.
 *  - Role `admin` (Admin Billing biasa) TIDAK otomatis mendapatkan permission NOC kecuali
 *    diberikan secara eksplisit di `noc_admin_permissions` atau `noc_role_permissions`.
 *  - Akun NOC yang dinonaktifkan (`is_active = 0`) langsung kehilangan seluruh akses.
 */
const billingManager = require('../../config/billing');
const { runNocMigration, NOC_PERMISSION_GROUPS } = require('../../migrations/noc_schema');
const { redactSafeParams } = require('./nocCryptoService');

const db = () => billingManager.db;
const dbGet = (sql, params = []) => new Promise((resolve, reject) =>
    db().get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null))));
const dbAll = (sql, params = []) => new Promise((resolve, reject) =>
    db().all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
const dbRun = (sql, params = []) => new Promise((resolve, reject) =>
    db().run(sql, params, function (err) { return err ? reject(err) : resolve(this); }));

function resolveExplicitIdentity(session) {
    if (!session) {
        return { role: 'guest', accountType: null, id: null, username: 'anonymous', canAccessAdmin: false };
    }
    // 1. Explicit NOC session (TERPISAH dari isAdmin!)
    if (session.isNoc && session.nocId) {
        return {
            role: 'noc',
            accountType: 'noc',
            id: Number(session.nocId),
            username: session.nocUser || 'noc',
            name: session.nocName || session.nocUser || 'NOC',
            canAccessAdmin: false
        };
    }
    // 2. Super Admin / Admin session
    if (session.isAdmin) {
        const rawRole = String(session.adminRole || (session.adminId === 1 ? 'super_admin' : 'admin')).toLowerCase();
        // Jangan pernah memperlakukan session isAdmin sebagai noc; jika ada session lama role='noc', paksa ke noc tanpa admin access
        if (rawRole === 'noc') {
            return {
                role: 'noc',
                accountType: 'noc',
                id: session.nocId || null,
                username: session.nocUser || session.adminUser || 'noc',
                canAccessAdmin: false
            };
        }
        const role = (rawRole === 'super_admin' || rawRole === 'superadmin') ? 'super_admin' : 'admin';
        return {
            role,
            accountType: 'admin',
            id: session.adminId || null,
            username: session.adminUser || role,
            name: session.adminUser || role,
            canAccessAdmin: true
        };
    }
    // 3. Technician session
    if (session.isTechnician || session.technicianId) {
        return {
            role: 'technician',
            accountType: 'technician',
            id: session.technicianId || null,
            username: session.technicianName || session.username || 'technician',
            name: session.technicianName || 'Teknisi',
            canAccessAdmin: false
        };
    }
    return { role: 'guest', accountType: null, id: null, username: 'anonymous', canAccessAdmin: false };
}

async function getEffectivePermissionsForIdentity(identity) {
    await runNocMigration();
    if (!identity || identity.role === 'guest') return new Set();

    const allPerms = await dbAll('SELECT code FROM noc_permissions');
    if (identity.role === 'super_admin') {
        return new Set(allPerms.map((p) => p.code));
    }

    if (identity.role === 'noc') {
        if (!identity.id) return new Set();
        const acct = await dbGet('SELECT id, permission_group, is_active FROM noc_accounts WHERE id = ?', [identity.id]);
        if (!acct || Number(acct.is_active) !== 1) {
            return new Set();
        }

        const set = new Set();
        if (acct.permission_group && NOC_PERMISSION_GROUPS[acct.permission_group]) {
            for (const c of NOC_PERMISSION_GROUPS[acct.permission_group].permissions) set.add(c);
        } else {
            const roleRows = await dbAll("SELECT permission_code, allowed FROM noc_role_permissions WHERE role = 'noc'");
            for (const r of roleRows) {
                if (Number(r.allowed) === 1) set.add(r.permission_code);
            }
        }

        const overrides = await dbAll(
            'SELECT permission_code, allowed FROM noc_account_permissions WHERE noc_account_id = ?',
            [acct.id]
        );
        for (const o of overrides) {
            if (Number(o.allowed) === 1) set.add(o.permission_code);
            else set.delete(o.permission_code);
        }
        return set;
    }

    if (identity.role === 'admin') {
        // Admin biasa HANYA mendapatkan permission NOC yang secara eksplisit diaktifkan
        const set = new Set();
        const roleRows = await dbAll("SELECT permission_code, allowed FROM noc_role_permissions WHERE role = 'admin'");
        for (const r of roleRows) {
            if (Number(r.allowed) === 1) set.add(r.permission_code);
        }
        if (identity.id) {
            const adminOverrides = await dbAll(
                'SELECT permission_code, allowed FROM noc_admin_permissions WHERE admin_id = ?',
                [identity.id]
            );
            for (const o of adminOverrides) {
                if (Number(o.allowed) === 1) set.add(o.permission_code);
                else set.delete(o.permission_code);
            }
        }
        return set;
    }

    if (identity.role === 'technician') {
        const roleRows = await dbAll("SELECT permission_code, allowed FROM noc_role_permissions WHERE role = 'technician'");
        return new Set(roleRows.filter((r) => Number(r.allowed) === 1).map((r) => r.permission_code));
    }

    return new Set();
}

async function hasPermission(session, permissionCode) {
    const identity = resolveExplicitIdentity(session);
    if (identity.role === 'guest') return false;
    if (identity.role === 'super_admin') return true;
    const perms = await getEffectivePermissionsForIdentity(identity);
    return perms.has(permissionCode);
}

async function logNocAudit({
    actorUsername = 'system',
    actorRole = 'system',
    deviceId = null,
    deviceLabel = null,
    actionType,
    params = {},
    reason = '',
    resultStatus = 'success',
    resultMessage = '',
    sourceIp = null
}) {
    await runNocMigration();
    const safeParams = JSON.stringify(redactSafeParams(params || {}));
    await dbRun(
        `INSERT INTO noc_audit_logs (
            actor_username, actor_role, device_id, device_label, action_type,
            safe_params_json, reason, result_status, result_message, source_ip
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            String(actorUsername || 'system'),
            String(actorRole || 'system'),
            deviceId || null,
            deviceLabel || null,
            String(actionType || 'unknown'),
            safeParams,
            String(reason || ''),
            String(resultStatus || 'success'),
            String(resultMessage || '').slice(0, 1000),
            sourceIp || null
        ]
    );
}

module.exports = {
    resolveExplicitIdentity,
    getEffectivePermissionsForIdentity,
    hasPermission,
    logNocAudit
};
