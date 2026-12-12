/**
 * Izin GIS. Bawaan mengikuti peran admin, bisa ditimpa per admin (gis_permission_overrides).
 * Disimpan di database GIS sehingga tidak mengubah skema/data billing.
 */
const PERMISSIONS = ['gis.view', 'gis.export', 'gis.import', 'gis.sync', 'gis.conflict.resolve', 'gis.token.manage', 'gis.permissions.manage'];

const ROLE_DEFAULTS = {
    super_admin: PERMISSIONS,
    admin: ['gis.view', 'gis.export', 'gis.import', 'gis.sync', 'gis.conflict.resolve'],
    api: ['gis.view', 'gis.export']      // token API billing: hanya baca & ekspor
};

function identityOf(session) {
    if (!session) return null;
    if (session.isApiToken) return { subject: 'API-User', role: 'api' };
    if (session.isAdmin && String(session.adminRole || '').toLowerCase() !== 'noc') {
        const role = String(session.adminRole || 'admin').toLowerCase();
        return { subject: String(session.adminUser || session.adminId || ''), role: ROLE_DEFAULTS[role] ? role : 'admin' };
    }
    return null;
}

async function effective(repo, identity) {
    if (!identity) return new Set();
    const set = new Set(ROLE_DEFAULTS[identity.role] || []);
    const rows = await repo.g.all('SELECT permission, allowed FROM gis_permission_overrides WHERE subject = ?', [identity.subject]);
    rows.forEach((r) => { if (!PERMISSIONS.includes(r.permission)) return; if (r.allowed) set.add(r.permission); else set.delete(r.permission); });
    // super_admin selalu bisa mengelola izin (mencegah mengunci diri sendiri)
    if (identity.role === 'super_admin') set.add('gis.permissions.manage');
    return set;
}

async function can(repo, session, permission, assumeRole = null) {
    const identity = identityOf(session) || (assumeRole ? { subject: 'test', role: assumeRole } : null);
    return (await effective(repo, identity)).has(permission);
}

async function setOverride(repo, { subject, permission, allowed, actor }) {
    if (!PERMISSIONS.includes(permission)) throw Object.assign(new Error('Izin tidak dikenal'), { status: 400 });
    if (!subject || !/^[\w.@-]{1,80}$/.test(subject)) throw Object.assign(new Error('Subjek tidak valid'), { status: 400 });
    if (allowed === null) await repo.g.run('DELETE FROM gis_permission_overrides WHERE subject = ? AND permission = ?', [subject, permission]);
    else await repo.g.run(`INSERT INTO gis_permission_overrides(subject, permission, allowed, updated_by) VALUES (?,?,?,?)
        ON CONFLICT(subject, permission) DO UPDATE SET allowed = excluded.allowed, updated_by = excluded.updated_by, updated_at = datetime('now')`, [subject, permission, allowed ? 1 : 0, actor || null]);
    await repo.audit({ actor, action: 'permission.changed', details: { subject, permission, allowed } });
}

module.exports = { PERMISSIONS, ROLE_DEFAULTS, identityOf, effective, can, setOverride };
