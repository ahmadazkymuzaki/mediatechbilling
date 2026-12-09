/** Permission ACS berbasis role admin yang sudah ada (tanpa mengubah RBAC existing). */
const PERMS = {
    'acs.view': ['super_admin', 'admin', 'technician_manager'],
    'acs.wifi': ['super_admin', 'admin'],
    'acs.action': ['super_admin', 'admin'],          // reboot, refresh, set parameter
    'acs.link': ['super_admin', 'admin'],
    'acs.provision': ['super_admin'],
    'acs.factory_reset': ['super_admin']
};

function actorFromReq(req) {
    const s = (req && req.session) || {};
    const role = String(s.adminRole || (s.isAdmin ? (s.adminId === 1 ? 'super_admin' : 'admin') : '') || '').toLowerCase();
    return { name: s.adminUser || s.username || 'unknown', role, ip: (req && (req.ip || (req.socket && req.socket.remoteAddress))) || null };
}

function can(req, perm) {
    const s = (req && req.session) || {};
    if (!s.isAdmin || s.isNoc) return false;
    // API token tetap (Bearer billing_api_token) tidak boleh aksi sensitif
    if (s.isApiToken && perm !== 'acs.view') return false;
    const role = actorFromReq(req).role;
    return (PERMS[perm] || []).includes(role);
}

function requirePerm(perm) {
    return (req, res, next) => {
        if (can(req, perm)) return next();
        return res.status(403).json({ success: false, message: `Akses ditolak: butuh izin ${perm}` });
    };
}

module.exports = { PERMS, can, requirePerm, actorFromReq };
