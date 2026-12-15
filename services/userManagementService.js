const bcrypt = require('bcrypt');
const { dbGet, dbAll, dbRun } = require('./dbService');
const { parsePhone, toE164, generatePhoneVariants } = require('../utils/phone');
const auditService = require('./auditService');

const MANAGED_ROLES = ['admin', 'cashier', 'collector', 'technician', 'agent', 'telegram'];

const ADMIN_PERMISSION_KEYS = [
    'monitoring_view',
    'monitoring_export',
    'monitoring_verify',
    'monitoring_alerts_config'
];

class ValidationError extends Error {
    constructor(message, fieldErrors = {}, statusCode = 400) {
        super(message);
        this.name = 'ValidationError';
        this.fieldErrors = fieldErrors;
        this.statusCode = statusCode;
    }
}

function cleanStr(val) {
    return val === null || val === undefined ? '' : String(val).trim();
}

function isValidEmail(email) {
    if (!email) return true;
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function normalizeWaPhone(raw, countryHint = 'ID') {
    const rawStr = cleanStr(raw);
    if (!rawStr) return '';
    const parsed = parsePhone(rawStr, countryHint || 'ID');
    return parsed.valid ? parsed.e164 : toE164(rawStr, countryHint || 'ID');
}

function isValidWaPhone(rawOrNormalized, countryHint = 'ID') {
    const rawStr = cleanStr(rawOrNormalized);
    if (!rawStr) return false;
    return parsePhone(rawStr, countryHint || 'ID').valid;
}

function resolveCountryIso(raw, countryHint = 'ID') {
    const rawStr = cleanStr(raw);
    if (!rawStr) return String(countryHint || 'ID').toUpperCase();
    const parsed = parsePhone(rawStr, countryHint || 'ID');
    return parsed.country || String(countryHint || 'ID').toUpperCase();
}

async function checkDuplicatePhoneInTable(table, phoneCol, phoneVal, excludeId = null) {
    const variants = generatePhoneVariants(phoneVal);
    if (variants.length === 0) return null;
    const placeholders = variants.map(() => '?').join(',');
    const sql = excludeId
        ? `SELECT id FROM "${table}" WHERE "${phoneCol}" IN (${placeholders}) AND id != ? LIMIT 1`
        : `SELECT id FROM "${table}" WHERE "${phoneCol}" IN (${placeholders}) LIMIT 1`;
    return dbGet(sql, excludeId ? [...variants, excludeId] : variants);
}

function parseJsonSafe(raw, fallback = {}) {
    if (!raw) return fallback;
    if (typeof raw === 'object') return raw;
    try {
        return JSON.parse(raw) || fallback;
    } catch (_) {
        return fallback;
    }
}

function sanitizeUserForLog(user) {
    if (!user || typeof user !== 'object') return null;
    const copy = { ...user };
    delete copy.password;
    delete copy.two_factor_secret;
    delete copy.wa_otp_code;
    delete copy.push_subscription;
    delete copy.fcm_token;
    return copy;
}

function parseAreaIds(input) {
    if (!input) return [];
    let arr = input;
    if (typeof input === 'string') {
        if (input.startsWith('[')) {
            try { arr = JSON.parse(input); } catch (_) { arr = input.split(','); }
        } else {
            arr = input.split(',');
        }
    }
    if (!Array.isArray(arr)) arr = [arr];
    return Array.from(new Set(arr.map(v => parseInt(v, 10)).filter(n => Number.isInteger(n) && n > 0)));
}

async function getCoverageAreas() {
    try {
        return await dbAll(
            `SELECT id, name, code, description FROM coverage_areas ORDER BY name ASC`
        );
    } catch (err) {
        console.error('[USER-MANAGEMENT] Failed to load coverage_areas:', err.message);
        return [];
    }
}

async function getLinkableAccounts() {
    const [admins, technicians, collectors] = await Promise.all([
        dbAll(`SELECT id, username, COALESCE(name, username) AS name, phone_number AS phone FROM admins WHERE COALESCE(is_active, 1) = 1 AND LOWER(COALESCE(role, 'admin')) != 'noc' ORDER BY username ASC`).catch(() => []),
        dbAll(`SELECT id, name, phone, username FROM technicians WHERE is_active = 1 ORDER BY name ASC`).catch(() => []),
        dbAll(`SELECT id, name, phone FROM collectors WHERE status = 'active' ORDER BY name ASC`).catch(() => [])
    ]);
    return { admin: admins, technician: technicians, collector: collectors };
}

/**
 * Fetch normalized user records for all 6 operational roles (STRICTLY EXCLUDING customers).
 */
async function fetchAllNormalizedUsers() {
    const [
        admins,
        cashiers,
        collectors,
        collectorAreas,
        technicians,
        techAreas,
        agents,
        telegramUsers,
        telegramSessions
    ] = await Promise.all([
        dbAll(`
            SELECT id, username, name, phone_number, COALESCE(role, CASE WHEN id = 1 THEN 'super_admin' ELSE 'admin' END) AS admin_role,
                   COALESCE(is_active, 1) AS is_active, is_two_factor_enabled, permissions, created_at, updated_at
            FROM admins
            WHERE LOWER(COALESCE(role, 'admin')) != 'noc'
            ORDER BY id ASC
        `),
        dbAll(`
            SELECT c.id, c.name, c.username, c.phone, c.email, c.status, c.created_at, c.updated_at,
                   COUNT(p.id) AS total_payments, COALESCE(SUM(p.amount), 0) AS total_collected
            FROM cashiers c
            LEFT JOIN payments p ON p.cashier_id = c.id
            GROUP BY c.id
            ORDER BY c.id DESC
        `),
        dbAll(`
            SELECT c.id, c.name, c.phone, c.email, c.address, c.status, c.commission_rate, c.created_at, c.updated_at,
                   COUNT(cp.id) AS total_payments,
                   COALESCE(SUM(cp.commission_amount), 0) AS total_commission
            FROM collectors c
            LEFT JOIN collector_payments cp ON cp.collector_id = c.id AND cp.status = 'completed'
            GROUP BY c.id
            ORDER BY c.name ASC
        `),
        dbAll(`
            SELECT cca.collector_id, ca.id AS area_id, ca.name AS area_name
            FROM collector_coverage_areas cca
            JOIN coverage_areas ca ON ca.id = cca.coverage_area_id
            ORDER BY ca.name ASC
        `).catch(() => []),
        dbAll(`
            SELECT t.id, t.name, t.phone, t.username, t.email, t.role AS tech_role, t.notes, t.is_active,
                   t.area_coverage, t.whatsapp_group_id, t.base_salary, t.last_login, t.join_date, t.created_at, t.updated_at,
                   (SELECT COUNT(*) FROM installation_jobs ij WHERE ij.assigned_technician_id = t.id AND ij.status IN ('assigned', 'in_progress')) AS active_jobs
            FROM technicians t
            ORDER BY t.name ASC
        `),
        dbAll(`
            SELECT tca.technician_id, ca.id AS area_id, ca.name AS area_name
            FROM technician_coverage_areas tca
            JOIN coverage_areas ca ON ca.id = tca.coverage_area_id
            ORDER BY ca.name ASC
        `).catch(() => []),
        dbAll(`
            SELECT a.id, a.username, a.name, a.phone, a.email, a.address, a.status, a.commission_rate, a.created_at, a.updated_at,
                   COALESCE((SELECT ab.balance FROM agent_balances ab WHERE ab.agent_id = a.id ORDER BY ab.id DESC LIMIT 1), 0) AS balance,
                   (SELECT COUNT(*) FROM agent_transactions at WHERE at.agent_id = a.id) AS transaction_count
            FROM agents a
            ORDER BY a.name ASC
        `),
        dbAll(`
            SELECT id, telegram_user_id, username, name, linked_role, linked_user_id, linked_username, status, notes, created_at, updated_at
            FROM telegram_users
            ORDER BY id DESC
        `).catch(() => []),
        dbAll(`
            SELECT telegram_user_id, username, role, login_time, last_activity, expires_at
            FROM telegram_sessions
            WHERE datetime(expires_at) > datetime('now')
        `).catch(() => [])
    ]);

    const colAreaMap = new Map();
    for (const row of collectorAreas) {
        if (!colAreaMap.has(row.collector_id)) colAreaMap.set(row.collector_id, []);
        colAreaMap.get(row.collector_id).push({ id: row.area_id, name: row.area_name });
    }

    const techAreaMap = new Map();
    for (const row of techAreas) {
        if (!techAreaMap.has(row.technician_id)) techAreaMap.set(row.technician_id, []);
        techAreaMap.get(row.technician_id).push({ id: row.area_id, name: row.area_name });
    }

    const tgSessionMap = new Map();
    for (const s of telegramSessions) {
        tgSessionMap.set(String(s.telegram_user_id), s);
    }

    const unified = [];

    for (const a of admins) {
        const isSuper = a.admin_role === 'super_admin';
        const perms = parseJsonSafe(a.permissions, {});
        const activePermCount = ADMIN_PERMISSION_KEYS.filter(k => Boolean(perms[k])).length;
        unified.push({
            uid: `admin:${a.id}`,
            id: a.id,
            role: 'admin',
            role_badge: isSuper ? 'super_admin' : 'admin',
            role_label: isSuper ? 'Super Admin' : 'Admin',
            name: a.name || a.username,
            identifier: a.username,
            identifier_label: `@${a.username}`,
            phone: a.phone_number || '',
            email: '',
            status: Number(a.is_active) === 1 ? 'active' : 'inactive',
            area_summary: isSuper ? 'Akses Penuh Sistem' : (activePermCount > 0 ? `${activePermCount} Izin Monitoring` : 'Admin Standar'),
            meta_badge: a.is_two_factor_enabled ? '2FA Aktif' : 'Password + WA OTP',
            supports_password: true,
            created_at: a.created_at,
            updated_at: a.updated_at
        });
    }

    for (const c of cashiers) {
        unified.push({
            uid: `cashier:${c.id}`,
            id: c.id,
            role: 'cashier',
            role_badge: 'cashier',
            role_label: 'Kasir',
            name: c.name,
            identifier: c.username,
            identifier_label: `@${c.username}`,
            phone: c.phone || '',
            email: c.email || '',
            status: c.status === 'active' ? 'active' : 'inactive',
            area_summary: `${Number(c.total_payments || 0)} Transaksi Kasir`,
            meta_badge: `Rp ${Number(c.total_collected || 0).toLocaleString('id-ID')}`,
            supports_password: true,
            created_at: c.created_at,
            updated_at: c.updated_at
        });
    }

    for (const col of collectors) {
        const areas = colAreaMap.get(col.id) || [];
        unified.push({
            uid: `collector:${col.id}`,
            id: col.id,
            role: 'collector',
            role_badge: 'collector',
            role_label: 'Kolektor',
            name: col.name,
            identifier: col.phone || '-',
            identifier_label: col.phone || '-',
            phone: col.phone || '',
            email: col.email || '',
            status: col.status === 'active' ? 'active' : 'inactive',
            area_summary: areas.length > 0 ? areas.map(x => x.name).slice(0, 2).join(', ') + (areas.length > 2 ? ` +${areas.length - 2}` : '') : 'Belum ada area',
            meta_badge: `Komisi ${Number(col.commission_rate || 0)}%`,
            areas,
            total_payments: Number(col.total_payments || 0),
            supports_password: true,
            created_at: col.created_at,
            updated_at: col.updated_at
        });
    }

    for (const t of technicians) {
        const areas = techAreaMap.get(t.id) || [];
        const subRoleMap = {
            technician: 'Teknisi Jaringan',
            field_officer: 'Field Officer',
            collector: 'Teknisi & Kolektor'
        };
        const areaText = t.area_coverage === 'all'
            ? 'Semua Area Layanan'
            : (areas.length > 0
                ? areas.map(x => x.name).slice(0, 2).join(', ') + (areas.length > 2 ? ` +${areas.length - 2}` : '')
                : (t.area_coverage || 'Belum ditentukan'));
        unified.push({
            uid: `technician:${t.id}`,
            id: t.id,
            role: 'technician',
            role_badge: 'technician',
            role_label: 'Teknisi',
            name: t.name,
            identifier: t.username ? `@${t.username}` : (t.phone || '-'),
            identifier_label: t.username ? `@${t.username}` : (t.phone || '-'),
            phone: t.phone || '',
            email: t.email || '',
            status: Number(t.is_active) === 1 ? 'active' : 'inactive',
            area_summary: areaText,
            meta_badge: subRoleMap[t.tech_role] || 'Teknisi',
            areas,
            active_jobs: Number(t.active_jobs || 0),
            last_login: t.last_login,
            supports_password: true,
            created_at: t.created_at,
            updated_at: t.updated_at
        });
    }

    for (const ag of agents) {
        unified.push({
            uid: `agent:${ag.id}`,
            id: ag.id,
            role: 'agent',
            role_badge: 'agent',
            role_label: 'Agen',
            name: ag.name,
            identifier: ag.username,
            identifier_label: `@${ag.username}`,
            phone: ag.phone || '',
            email: ag.email || '',
            status: ag.status === 'suspended' ? 'suspended' : (ag.status === 'active' ? 'active' : 'inactive'),
            area_summary: ag.address ? (ag.address.length > 36 ? ag.address.slice(0, 36) + '…' : ag.address) : `Komisi ${Number(ag.commission_rate || 0)}%`,
            meta_badge: `Saldo Rp ${Number(ag.balance || 0).toLocaleString('id-ID')}`,
            balance: Number(ag.balance || 0),
            commission_rate: Number(ag.commission_rate || 0),
            supports_password: true,
            created_at: ag.created_at,
            updated_at: ag.updated_at
        });
    }

    for (const tg of telegramUsers) {
        const activeSess = tgSessionMap.get(String(tg.telegram_user_id));
        const linkedRoleNames = { admin: 'Admin', technician: 'Teknisi', collector: 'Kolektor' };
        unified.push({
            uid: `telegram:${tg.id}`,
            id: tg.id,
            role: 'telegram',
            role_badge: 'telegram',
            role_label: 'Telegram',
            name: tg.name,
            identifier: tg.telegram_user_id,
            identifier_label: tg.username ? `@${tg.username.replace(/^@/, '')} (${tg.telegram_user_id})` : `ID: ${tg.telegram_user_id}`,
            phone: '',
            email: '',
            status: tg.status === 'active' ? 'active' : 'inactive',
            area_summary: `Akses Role: ${linkedRoleNames[tg.linked_role] || tg.linked_role}${tg.linked_username ? ` (${tg.linked_username})` : ''}`,
            meta_badge: activeSess ? 'Sesi Bot Aktif' : 'Sesi Offline',
            has_active_session: Boolean(activeSess),
            supports_password: false,
            created_at: tg.created_at,
            updated_at: tg.updated_at
        });
    }

    return unified;
}

function computeStats(allUsers) {
    const byRole = {
        all: allUsers.length,
        admin: 0,
        cashier: 0,
        collector: 0,
        technician: 0,
        agent: 0,
        telegram: 0
    };
    let active = 0;
    let inactive = 0;
    let suspended = 0;

    for (const u of allUsers) {
        if (byRole[u.role] !== undefined) byRole[u.role] += 1;
        if (u.status === 'active') active += 1;
        else if (u.status === 'suspended') {
            suspended += 1;
            inactive += 1;
        } else {
            inactive += 1;
        }
    }

    return {
        total: allUsers.length,
        active,
        inactive,
        suspended,
        byRole
    };
}

async function listUsers({ role = 'all', status = 'all', search = '', page = 1, limit = 15 } = {}) {
    const allUsers = await fetchAllNormalizedUsers();
    const stats = computeStats(allUsers);

    const normalizedRole = cleanStr(role).toLowerCase() || 'all';
    const normalizedStatus = cleanStr(status).toLowerCase() || 'all';
    const q = cleanStr(search).toLowerCase();

    let filtered = allUsers;
    if (normalizedRole !== 'all' && MANAGED_ROLES.includes(normalizedRole)) {
        filtered = filtered.filter(u => u.role === normalizedRole);
    }
    if (normalizedStatus !== 'all') {
        if (normalizedStatus === 'inactive') {
            filtered = filtered.filter(u => u.status === 'inactive' || u.status === 'suspended');
        } else {
            filtered = filtered.filter(u => u.status === normalizedStatus);
        }
    }
    if (q) {
        filtered = filtered.filter(u =>
            (u.name && u.name.toLowerCase().includes(q)) ||
            (u.identifier && String(u.identifier).toLowerCase().includes(q)) ||
            (u.identifier_label && u.identifier_label.toLowerCase().includes(q)) ||
            (u.phone && u.phone.toLowerCase().includes(q)) ||
            (u.email && u.email.toLowerCase().includes(q)) ||
            (u.role_label && u.role_label.toLowerCase().includes(q)) ||
            (u.area_summary && u.area_summary.toLowerCase().includes(q))
        );
    }

    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 15, 5), 100);
    const totalFiltered = filtered.length;
    const totalPages = Math.max(1, Math.ceil(totalFiltered / safeLimit));
    const safePage = Math.min(Math.max(parseInt(page, 10) || 1, 1), totalPages);
    const offset = (safePage - 1) * safeLimit;

    return {
        users: filtered.slice(offset, offset + safeLimit),
        pagination: {
            page: safePage,
            limit: safeLimit,
            total: totalFiltered,
            totalPages
        },
        stats
    };
}

/**
 * Retrieve single role-specific user record WITHOUT any password hash or 2FA secret.
 */
async function getUserByRoleAndId(role, id) {
    const normRole = cleanStr(role).toLowerCase();
    const numId = parseInt(id, 10);
    if (!MANAGED_ROLES.includes(normRole) || !Number.isInteger(numId) || numId <= 0) {
        throw new ValidationError('Pengguna atau role tidak valid', {}, 404);
    }

    if (normRole === 'admin') {
        const row = await dbGet(
            `SELECT id, username, name, phone_number, COALESCE(role, CASE WHEN id = 1 THEN 'super_admin' ELSE 'admin' END) AS admin_role,
                    COALESCE(is_active, 1) AS is_active, is_two_factor_enabled, permissions, created_at, updated_at
             FROM admins WHERE id = ?`,
            [numId]
        );
        if (!row) throw new ValidationError('Akun Admin tidak ditemukan', {}, 404);
        const perms = parseJsonSafe(row.permissions, {});
        return {
            id: row.id,
            role: 'admin',
            username: row.username,
            name: row.name || '',
            phone_number: row.phone_number || '',
            admin_role: row.admin_role || 'admin',
            permissions: ADMIN_PERMISSION_KEYS.reduce((acc, k) => {
                acc[k] = Boolean(perms[k]);
                return acc;
            }, {}),
            status: Number(row.is_active) === 1 ? 'active' : 'inactive',
            is_two_factor_enabled: Boolean(row.is_two_factor_enabled),
            created_at: row.created_at,
            updated_at: row.updated_at
        };
    }

    if (normRole === 'cashier') {
        const row = await dbGet(
            `SELECT c.id, c.name, c.username, c.phone, c.email, c.status, c.created_at, c.updated_at,
                    COUNT(p.id) AS total_payments, COALESCE(SUM(p.amount), 0) AS total_collected
             FROM cashiers c
             LEFT JOIN payments p ON p.cashier_id = c.id
             WHERE c.id = ?
             GROUP BY c.id`,
            [numId]
        );
        if (!row) throw new ValidationError('Akun Kasir tidak ditemukan', {}, 404);
        return {
            id: row.id,
            role: 'cashier',
            name: row.name,
            username: row.username,
            phone: row.phone || '',
            email: row.email || '',
            status: row.status === 'active' ? 'active' : 'inactive',
            total_payments: Number(row.total_payments || 0),
            total_collected: Number(row.total_collected || 0),
            created_at: row.created_at,
            updated_at: row.updated_at
        };
    }

    if (normRole === 'collector') {
        const row = await dbGet(
            `SELECT id, name, phone, email, address, status, commission_rate, created_at, updated_at
             FROM collectors WHERE id = ?`,
            [numId]
        );
        if (!row) throw new ValidationError('Akun Kolektor tidak ditemukan', {}, 404);
        const areaRows = await dbAll(
            `SELECT cca.coverage_area_id AS id, ca.name
             FROM collector_coverage_areas cca
             JOIN coverage_areas ca ON ca.id = cca.coverage_area_id
             WHERE cca.collector_id = ?
             ORDER BY ca.name ASC`,
            [numId]
        ).catch(() => []);
        return {
            id: row.id,
            role: 'collector',
            name: row.name,
            phone: row.phone || '',
            email: row.email || '',
            address: row.address || '',
            commission_rate: Number(row.commission_rate ?? 5),
            status: row.status === 'active' ? 'active' : 'inactive',
            area_ids: areaRows.map(r => r.id),
            areas: areaRows,
            created_at: row.created_at,
            updated_at: row.updated_at
        };
    }

    if (normRole === 'technician') {
        const row = await dbGet(
            `SELECT id, name, phone, username, email, role AS tech_role, notes, is_active,
                    area_coverage, whatsapp_group_id, base_salary, last_login, join_date, created_at, updated_at
             FROM technicians WHERE id = ?`,
            [numId]
        );
        if (!row) throw new ValidationError('Akun Teknisi tidak ditemukan', {}, 404);
        const areaRows = await dbAll(
            `SELECT tca.coverage_area_id AS id, ca.name
             FROM technician_coverage_areas tca
             JOIN coverage_areas ca ON ca.id = tca.coverage_area_id
             WHERE tca.technician_id = ?
             ORDER BY ca.name ASC`,
            [numId]
        ).catch(() => []);
        return {
            id: row.id,
            role: 'technician',
            name: row.name,
            phone: row.phone || '',
            username: row.username || '',
            email: row.email || '',
            tech_role: row.tech_role || 'technician',
            notes: row.notes || '',
            area_coverage: row.area_coverage || '',
            all_areas: row.area_coverage === 'all',
            area_ids: areaRows.map(r => r.id),
            areas: areaRows,
            whatsapp_group_id: row.whatsapp_group_id || '',
            base_salary: Number(row.base_salary || 0),
            status: Number(row.is_active) === 1 ? 'active' : 'inactive',
            last_login: row.last_login,
            created_at: row.created_at,
            updated_at: row.updated_at
        };
    }

    if (normRole === 'agent') {
        const row = await dbGet(
            `SELECT a.id, a.username, a.name, a.phone, a.email, a.address, a.status, a.commission_rate, a.created_at, a.updated_at,
                    COALESCE((SELECT ab.balance FROM agent_balances ab WHERE ab.agent_id = a.id ORDER BY ab.id DESC LIMIT 1), 0) AS balance
             FROM agents a
             WHERE a.id = ?`,
            [numId]
        );
        if (!row) throw new ValidationError('Akun Agen tidak ditemukan', {}, 404);
        return {
            id: row.id,
            role: 'agent',
            name: row.name,
            username: row.username,
            phone: row.phone || '',
            email: row.email || '',
            address: row.address || '',
            commission_rate: Number(row.commission_rate ?? 5),
            status: row.status || 'active',
            balance: Number(row.balance || 0),
            created_at: row.created_at,
            updated_at: row.updated_at
        };
    }

    // telegram
    const row = await dbGet(
        `SELECT id, telegram_user_id, username, name, linked_role, linked_user_id, linked_username, status, notes, created_at, updated_at
         FROM telegram_users WHERE id = ?`,
        [numId]
    );
    if (!row) throw new ValidationError('Akun Telegram tidak ditemukan', {}, 404);
    const activeSess = await dbGet(
        `SELECT login_time, last_activity, expires_at FROM telegram_sessions WHERE CAST(telegram_user_id AS TEXT) = ? AND datetime(expires_at) > datetime('now')`,
        [String(row.telegram_user_id)]
    ).catch(() => null);
    return {
        id: row.id,
        role: 'telegram',
        telegram_user_id: row.telegram_user_id,
        username: row.username || '',
        name: row.name,
        linked_role: row.linked_role || 'admin',
        linked_user_id: row.linked_user_id || '',
        linked_username: row.linked_username || '',
        status: row.status === 'active' ? 'active' : 'inactive',
        notes: row.notes || '',
        active_session: activeSess || null,
        created_at: row.created_at,
        updated_at: row.updated_at
    };
}

function validatePasswordPair(password, confirmPassword, minLen, fieldErrors) {
    if (!password) {
        fieldErrors.password = 'Password wajib diisi';
        return;
    }
    if (String(password).length < minLen) {
        fieldErrors.password = `Password minimal ${minLen} karakter`;
        return;
    }
    if (confirmPassword !== undefined && String(password) !== String(confirmPassword)) {
        fieldErrors.confirm_password = 'Konfirmasi password tidak cocok';
    }
}

/**
 * CREATE USER (per role)
 */
async function createUser(role, payload, req) {
    const normRole = cleanStr(role).toLowerCase();
    if (!MANAGED_ROLES.includes(normRole)) {
        throw new ValidationError('Role pengguna tidak dikenali');
    }

    const fieldErrors = {};

    if (normRole === 'admin') {
        const username = cleanStr(payload.username);
        const name = cleanStr(payload.name);
        const phone = payload.phone_number ? normalizeWaPhone(payload.phone_number) : '';
        const adminRole = payload.admin_role === 'super_admin' ? 'super_admin' : 'admin';
        const isActive = payload.status === 'inactive' ? 0 : 1;

        if (!username) fieldErrors.username = 'Username wajib diisi';
        else if (!/^[a-zA-Z0-9._-]{3,50}$/.test(username)) fieldErrors.username = 'Username 3-50 karakter (huruf, angka, titik, garis bawah, strip)';
        if (phone && !isValidWaPhone(phone)) fieldErrors.phone_number = 'Format nomor WhatsApp tidak valid (contoh: 081234567890)';
        validatePasswordPair(payload.password, payload.confirm_password, 8, fieldErrors);

        if (!fieldErrors.username) {
            const dup = await dbGet('SELECT id FROM admins WHERE LOWER(username) = LOWER(?)', [username]);
            const dupNoc = await dbGet('SELECT id FROM noc_accounts WHERE LOWER(username) = LOWER(?)', [username]).catch(() => null);
            if (dup || dupNoc) fieldErrors.username = 'Username sudah digunakan';
        }
        if (Object.keys(fieldErrors).length > 0) throw new ValidationError('Periksa kembali data Admin yang diisi', fieldErrors);

        const rawPerms = payload.permissions && typeof payload.permissions === 'object' ? payload.permissions : {};
        const perms = {};
        for (const k of ADMIN_PERMISSION_KEYS) {
            perms[k] = adminRole === 'super_admin' ? true : Boolean(rawPerms[k] === true || rawPerms[k] === 'true' || rawPerms[k] === '1');
        }

        const hashed = await bcrypt.hash(String(payload.password), 10);
        const res = await dbRun(
            `INSERT INTO admins (username, name, password, phone_number, role, is_active, permissions, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now', '+7 hours'), datetime('now', '+7 hours'))`,
            [username, name || null, hashed, phone || null, adminRole, isActive, JSON.stringify(perms)]
        );
        const created = await getUserByRoleAndId('admin', res.lastID);
        await auditService.logAdminAction(req, 'CREATE', 'USER_MANAGEMENT', `ADMIN:${created.id}`, `Menambahkan akun Admin baru (${created.username})`, {
            afterData: sanitizeUserForLog(created)
        });
        return created;
    }

    if (normRole === 'cashier') {
        const name = cleanStr(payload.name);
        const username = cleanStr(payload.username);
        const phone = payload.phone ? normalizeWaPhone(payload.phone) : '';
        const email = cleanStr(payload.email);
        const status = payload.status === 'inactive' ? 'inactive' : 'active';

        if (!name) fieldErrors.name = 'Nama lengkap kasir wajib diisi';
        if (!username) fieldErrors.username = 'Username kasir wajib diisi';
        else if (!/^[a-zA-Z0-9._-]{3,50}$/.test(username)) fieldErrors.username = 'Username 3-50 karakter tanpa spasi';
        if (phone && !isValidWaPhone(phone)) fieldErrors.phone = 'Format nomor WhatsApp tidak valid';
        if (!isValidEmail(email)) fieldErrors.email = 'Format email tidak valid';
        validatePasswordPair(payload.password, payload.confirm_password, 6, fieldErrors);

        if (!fieldErrors.username) {
            const dup = await dbGet('SELECT id FROM cashiers WHERE LOWER(username) = LOWER(?)', [username]);
            if (dup) fieldErrors.username = 'Username Kasir sudah digunakan';
        }
        if (Object.keys(fieldErrors).length > 0) throw new ValidationError('Periksa kembali data Kasir yang diisi', fieldErrors);

        const hashed = await bcrypt.hash(String(payload.password), 10);
        const res = await dbRun(
            `INSERT INTO cashiers (name, username, password, phone, email, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, datetime('now', '+7 hours'), datetime('now', '+7 hours'))`,
            [name, username, hashed, phone || null, email || null, status]
        );
        const created = await getUserByRoleAndId('cashier', res.lastID);
        await auditService.logAdminAction(req, 'CREATE', 'USER_MANAGEMENT', `CASHIER:${created.id}`, `Menambahkan akun Kasir baru (${created.username})`, {
            afterData: sanitizeUserForLog(created)
        });
        return created;
    }

    if (normRole === 'collector') {
        const name = cleanStr(payload.name);
        const phone = normalizeWaPhone(payload.phone);
        const email = cleanStr(payload.email);
        const address = cleanStr(payload.address);
        const commissionRate = payload.commission_rate === '' || payload.commission_rate === undefined ? 5 : Number(payload.commission_rate);
        const status = payload.status === 'inactive' ? 'inactive' : 'active';
        const areaIds = parseAreaIds(payload.area_ids);

        if (!name) fieldErrors.name = 'Nama kolektor wajib diisi';
        if (!phone) fieldErrors.phone = 'Nomor WhatsApp wajib diisi (digunakan untuk login Kolektor)';
        else if (!isValidWaPhone(phone)) fieldErrors.phone = 'Format nomor WhatsApp tidak valid (contoh: 081234567890)';
        if (!isValidEmail(email)) fieldErrors.email = 'Format email tidak valid';
        if (Number.isNaN(commissionRate) || commissionRate < 0 || commissionRate > 100) fieldErrors.commission_rate = 'Komisi harus bernilai 0 - 100%';
        validatePasswordPair(payload.password, payload.confirm_password, 6, fieldErrors);

        if (!fieldErrors.phone) {
            const dup = await checkDuplicatePhoneInTable('collectors', 'phone', phone);
            if (dup) fieldErrors.phone = 'Nomor WhatsApp sudah terdaftar pada Kolektor lain';
        }
        if (Object.keys(fieldErrors).length > 0) throw new ValidationError('Periksa kembali data Kolektor yang diisi', fieldErrors);

        const hashed = await bcrypt.hash(String(payload.password), 10);
        const res = await dbRun(
            `INSERT INTO collectors (name, phone, email, address, status, commission_rate, password, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now', '+7 hours'), datetime('now', '+7 hours'))`,
            [name, phone, email || null, address || null, status, commissionRate, hashed]
        );
        for (const areaId of areaIds) {
            await dbRun(
                `INSERT OR IGNORE INTO collector_coverage_areas (collector_id, coverage_area_id) VALUES (?, ?)`,
                [res.lastID, areaId]
            );
        }
        const created = await getUserByRoleAndId('collector', res.lastID);
        await auditService.logAdminAction(req, 'CREATE', 'USER_MANAGEMENT', `COLLECTOR:${created.id}`, `Menambahkan akun Kolektor baru (${created.name})`, {
            afterData: sanitizeUserForLog(created)
        });
        return created;
    }

    if (normRole === 'technician') {
        const name = cleanStr(payload.name);
        const phone = normalizeWaPhone(payload.phone);
        const username = cleanStr(payload.username);
        const email = cleanStr(payload.email);
        const techRole = ['technician', 'field_officer', 'collector'].includes(payload.tech_role) ? payload.tech_role : 'technician';
        const notes = cleanStr(payload.notes);
        const whatsappGroupId = cleanStr(payload.whatsapp_group_id);
        const baseSalary = payload.base_salary === '' || payload.base_salary === undefined ? 0 : Number(payload.base_salary);
        const isActive = payload.status === 'inactive' ? 0 : 1;
        const allAreas = payload.all_areas === true || payload.all_areas === 'true' || payload.all_areas === '1';
        const areaIds = parseAreaIds(payload.area_ids);

        if (!name) fieldErrors.name = 'Nama teknisi wajib diisi';
        if (!phone) fieldErrors.phone = 'Nomor WhatsApp wajib diisi';
        else if (!isValidWaPhone(phone)) fieldErrors.phone = 'Format nomor WhatsApp tidak valid';
        if (username && !/^[a-zA-Z0-9._-]{3,50}$/.test(username)) fieldErrors.username = 'Username 3-50 karakter tanpa spasi';
        if (!isValidEmail(email)) fieldErrors.email = 'Format email tidak valid';
        if (Number.isNaN(baseSalary) || baseSalary < 0) fieldErrors.base_salary = 'Gaji pokok tidak boleh negatif';
        validatePasswordPair(payload.password, payload.confirm_password, 6, fieldErrors);

        if (!fieldErrors.phone) {
            const dupPhone = await checkDuplicatePhoneInTable('technicians', 'phone', phone);
            if (dupPhone) fieldErrors.phone = 'Nomor WhatsApp sudah terdaftar pada Teknisi lain';
        }
        if (username && !fieldErrors.username) {
            const dupUser = await dbGet('SELECT id FROM technicians WHERE LOWER(username) = LOWER(?)', [username]);
            if (dupUser) fieldErrors.username = 'Username Teknisi sudah digunakan';
        }
        if (Object.keys(fieldErrors).length > 0) throw new ValidationError('Periksa kembali data Teknisi yang diisi', fieldErrors);

        let areaCoverageStr = allAreas ? 'all' : '';
        if (!allAreas && areaIds.length > 0) {
            const placeholders = areaIds.map(() => '?').join(',');
            const rows = await dbAll(`SELECT name FROM coverage_areas WHERE id IN (${placeholders}) ORDER BY name ASC`, areaIds);
            areaCoverageStr = rows.map(r => r.name).join(', ');
        }

        const hashed = await bcrypt.hash(String(payload.password), 10);
        const res = await dbRun(
            `INSERT INTO technicians (name, phone, username, password, role, email, notes, is_active, area_coverage, whatsapp_group_id, base_salary, join_date, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', '+7 hours'), datetime('now', '+7 hours'), datetime('now', '+7 hours'))`,
            [name, phone, username || null, hashed, techRole, email || null, notes || null, isActive, areaCoverageStr || null, whatsappGroupId || null, baseSalary]
        );
        if (!allAreas) {
            for (const areaId of areaIds) {
                await dbRun(
                    `INSERT OR IGNORE INTO technician_coverage_areas (technician_id, coverage_area_id) VALUES (?, ?)`,
                    [res.lastID, areaId]
                );
            }
        }
        const created = await getUserByRoleAndId('technician', res.lastID);
        await auditService.logAdminAction(req, 'CREATE', 'USER_MANAGEMENT', `TECHNICIAN:${created.id}`, `Menambahkan akun Teknisi baru (${created.name})`, {
            afterData: sanitizeUserForLog(created)
        });
        return created;
    }

    if (normRole === 'agent') {
        const name = cleanStr(payload.name);
        const username = cleanStr(payload.username);
        const phone = normalizeWaPhone(payload.phone);
        const email = cleanStr(payload.email);
        const address = cleanStr(payload.address);
        const commissionRate = payload.commission_rate === '' || payload.commission_rate === undefined ? 5 : Number(payload.commission_rate);
        const initialBalance = payload.initial_balance === '' || payload.initial_balance === undefined ? 0 : Number(payload.initial_balance);
        const status = ['active', 'inactive', 'suspended'].includes(payload.status) ? payload.status : 'active';

        if (!name) fieldErrors.name = 'Nama agen wajib diisi';
        if (!username) fieldErrors.username = 'Username agen wajib diisi';
        else if (!/^[a-zA-Z0-9._-]{3,50}$/.test(username)) fieldErrors.username = 'Username 3-50 karakter tanpa spasi';
        if (!phone) fieldErrors.phone = 'Nomor WhatsApp agen wajib diisi';
        else if (!isValidWaPhone(phone)) fieldErrors.phone = 'Format nomor WhatsApp tidak valid';
        if (!isValidEmail(email)) fieldErrors.email = 'Format email tidak valid';
        if (Number.isNaN(commissionRate) || commissionRate < 0 || commissionRate > 100) fieldErrors.commission_rate = 'Komisi harus bernilai 0 - 100%';
        if (Number.isNaN(initialBalance) || initialBalance < 0) fieldErrors.initial_balance = 'Saldo awal tidak boleh negatif';
        validatePasswordPair(payload.password, payload.confirm_password, 6, fieldErrors);

        if (!fieldErrors.username) {
            const dupU = await dbGet('SELECT id FROM agents WHERE LOWER(username) = LOWER(?)', [username]);
            if (dupU) fieldErrors.username = 'Username Agen sudah digunakan';
        }
        if (!fieldErrors.phone) {
            const dupP = await checkDuplicatePhoneInTable('agents', 'phone', phone);
            if (dupP) fieldErrors.phone = 'Nomor WhatsApp sudah terdaftar pada Agen lain';
        }
        if (Object.keys(fieldErrors).length > 0) throw new ValidationError('Periksa kembali data Agen yang diisi', fieldErrors);

        const hashed = await bcrypt.hash(String(payload.password), 10);
        const res = await dbRun(
            `INSERT INTO agents (username, name, phone, email, password, address, status, commission_rate, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now', '+7 hours'), datetime('now', '+7 hours'))`,
            [username, name, phone, email || null, hashed, address || null, status, commissionRate]
        );
        await dbRun(
            `INSERT OR IGNORE INTO agent_balances (agent_id, balance, last_updated) VALUES (?, ?, datetime('now', '+7 hours'))`,
            [res.lastID, initialBalance]
        );
        if (initialBalance > 0) {
            await dbRun(
                `INSERT INTO agent_transactions (agent_id, transaction_type, amount, description, status, created_at)
                 VALUES (?, 'deposit', ?, 'Saldo awal pembukaan akun Agen', 'completed', datetime('now', '+7 hours'))`,
                [res.lastID, initialBalance]
            );
        }
        const created = await getUserByRoleAndId('agent', res.lastID);
        await auditService.logAdminAction(req, 'CREATE', 'USER_MANAGEMENT', `AGENT:${created.id}`, `Menambahkan akun Agen baru (${created.username})`, {
            afterData: sanitizeUserForLog(created)
        });
        return created;
    }

    // telegram
    const tgId = cleanStr(payload.telegram_user_id);
    const name = cleanStr(payload.name);
    const username = cleanStr(payload.username).replace(/^@/, '');
    const linkedRole = ['admin', 'technician', 'collector'].includes(payload.linked_role) ? payload.linked_role : 'admin';
    const linkedUserId = payload.linked_user_id ? parseInt(payload.linked_user_id, 10) : null;
    let linkedUsername = cleanStr(payload.linked_username);
    const status = payload.status === 'inactive' ? 'inactive' : 'active';
    const notes = cleanStr(payload.notes);

    if (!tgId) fieldErrors.telegram_user_id = 'Telegram User ID wajib diisi';
    else if (!/^-?[0-9]{5,20}$/.test(tgId)) fieldErrors.telegram_user_id = 'Telegram User ID harus berupa angka (5-20 digit)';
    if (!name) fieldErrors.name = 'Nama pengguna Telegram wajib diisi';

    if (!fieldErrors.telegram_user_id) {
        const dup = await dbGet('SELECT id FROM telegram_users WHERE telegram_user_id = ?', [tgId]);
        if (dup) fieldErrors.telegram_user_id = 'Telegram User ID sudah terdaftar';
    }
    if (Object.keys(fieldErrors).length > 0) throw new ValidationError('Periksa kembali data akun Telegram', fieldErrors);

    if (linkedUserId && !linkedUsername) {
        linkedUsername = await resolveLinkedIdentifier(linkedRole, linkedUserId);
    }

    const res = await dbRun(
        `INSERT INTO telegram_users (telegram_user_id, username, name, linked_role, linked_user_id, linked_username, status, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now', '+7 hours'), datetime('now', '+7 hours'))`,
        [tgId, username || null, name, linkedRole, linkedUserId || null, linkedUsername || null, status, notes || null]
    );
    const created = await getUserByRoleAndId('telegram', res.lastID);
    await auditService.logAdminAction(req, 'CREATE', 'USER_MANAGEMENT', `TELEGRAM:${created.id}`, `Menambahkan akun Telegram baru (${created.telegram_user_id})`, {
        afterData: sanitizeUserForLog(created)
    });
    return created;
}

async function resolveLinkedIdentifier(linkedRole, linkedUserId) {
    if (!linkedUserId) return '';
    if (linkedRole === 'admin') {
        const r = await dbGet('SELECT username FROM admins WHERE id = ?', [linkedUserId]);
        return r ? r.username : '';
    }
    if (linkedRole === 'technician') {
        const r = await dbGet('SELECT COALESCE(username, phone) AS ident FROM technicians WHERE id = ?', [linkedUserId]);
        return r ? r.ident : '';
    }
    if (linkedRole === 'collector') {
        const r = await dbGet('SELECT phone FROM collectors WHERE id = ?', [linkedUserId]);
        return r ? r.phone : '';
    }
    return '';
}

/**
 * UPDATE USER (NEVER edits password — password changes go through resetPassword!)
 */
async function updateUser(role, id, payload, req) {
    const normRole = cleanStr(role).toLowerCase();
    const numId = parseInt(id, 10);
    const before = await getUserByRoleAndId(normRole, numId);
    const fieldErrors = {};
    const currentAdminId = req?.session?.adminId ? Number(req.session.adminId) : null;

    if (normRole === 'admin') {
        const username = cleanStr(payload.username);
        const name = cleanStr(payload.name);
        const phone = payload.phone_number ? normalizeWaPhone(payload.phone_number) : '';
        const adminRole = payload.admin_role === 'super_admin' ? 'super_admin' : 'admin';
        const isActive = payload.status === 'inactive' ? 0 : 1;

        if (!username) fieldErrors.username = 'Username wajib diisi';
        else if (!/^[a-zA-Z0-9._-]{3,50}$/.test(username)) fieldErrors.username = 'Username 3-50 karakter (huruf, angka, titik, garis bawah, strip)';
        if (phone && !isValidWaPhone(phone)) fieldErrors.phone_number = 'Format nomor WhatsApp tidak valid';

        if (!fieldErrors.username) {
            const dup = await dbGet('SELECT id FROM admins WHERE LOWER(username) = LOWER(?) AND id != ?', [username, numId]);
            if (dup) fieldErrors.username = 'Username Admin sudah digunakan akun lain';
        }
        if (isActive === 0 && currentAdminId && currentAdminId === numId) {
            fieldErrors.status = 'Anda tidak dapat menonaktifkan akun Admin Anda sendiri';
        }
        if (before.admin_role === 'super_admin' && (adminRole !== 'super_admin' || isActive === 0)) {
            const otherSupers = await dbGet(
                `SELECT COUNT(*) AS cnt FROM admins WHERE COALESCE(role, CASE WHEN id = 1 THEN 'super_admin' ELSE 'admin' END) = 'super_admin' AND COALESCE(is_active, 1) = 1 AND id != ?`,
                [numId]
            );
            if (!otherSupers || Number(otherSupers.cnt) === 0) {
                fieldErrors.admin_role = 'Sistem wajib memiliki minimal 1 Super Admin yang aktif';
            }
        }
        if (Object.keys(fieldErrors).length > 0) throw new ValidationError('Periksa kembali perubahan data Admin', fieldErrors);

        const rawPerms = payload.permissions && typeof payload.permissions === 'object' ? payload.permissions : before.permissions;
        const perms = {};
        for (const k of ADMIN_PERMISSION_KEYS) {
            perms[k] = adminRole === 'super_admin' ? true : Boolean(rawPerms[k] === true || rawPerms[k] === 'true' || rawPerms[k] === '1');
        }

        await dbRun(
            `UPDATE admins SET username = ?, name = ?, phone_number = ?, role = ?, is_active = ?, permissions = ?, updated_at = datetime('now', '+7 hours')
             WHERE id = ?`,
            [username, name || null, phone || null, adminRole, isActive, JSON.stringify(perms), numId]
        );
        const after = await getUserByRoleAndId('admin', numId);
        const roleOrPermChanged = before.admin_role !== after.admin_role || JSON.stringify(before.permissions) !== JSON.stringify(after.permissions);
        await auditService.logAdminAction(
            req,
            roleOrPermChanged ? 'PERMISSION_CHANGE' : 'UPDATE',
            'USER_MANAGEMENT',
            `ADMIN:${numId}`,
            `Memperbarui akun Admin (${after.username})`,
            { beforeData: sanitizeUserForLog(before), afterData: sanitizeUserForLog(after) }
        );
        return after;
    }

    if (normRole === 'cashier') {
        const name = cleanStr(payload.name);
        const username = cleanStr(payload.username);
        const phone = payload.phone ? normalizeWaPhone(payload.phone) : '';
        const email = cleanStr(payload.email);
        const status = payload.status === 'inactive' ? 'inactive' : 'active';

        if (!name) fieldErrors.name = 'Nama lengkap kasir wajib diisi';
        if (!username) fieldErrors.username = 'Username kasir wajib diisi';
        else if (!/^[a-zA-Z0-9._-]{3,50}$/.test(username)) fieldErrors.username = 'Username 3-50 karakter tanpa spasi';
        if (phone && !isValidWaPhone(phone)) fieldErrors.phone = 'Format nomor WhatsApp tidak valid';
        if (!isValidEmail(email)) fieldErrors.email = 'Format email tidak valid';

        if (!fieldErrors.username) {
            const dup = await dbGet('SELECT id FROM cashiers WHERE LOWER(username) = LOWER(?) AND id != ?', [username, numId]);
            if (dup) fieldErrors.username = 'Username Kasir sudah digunakan akun lain';
        }
        if (Object.keys(fieldErrors).length > 0) throw new ValidationError('Periksa kembali perubahan data Kasir', fieldErrors);

        await dbRun(
            `UPDATE cashiers SET name = ?, username = ?, phone = ?, email = ?, status = ?, updated_at = datetime('now', '+7 hours') WHERE id = ?`,
            [name, username, phone || null, email || null, status, numId]
        );
        const after = await getUserByRoleAndId('cashier', numId);
        await auditService.logAdminAction(req, 'UPDATE', 'USER_MANAGEMENT', `CASHIER:${numId}`, `Memperbarui akun Kasir (${after.username})`, {
            beforeData: sanitizeUserForLog(before),
            afterData: sanitizeUserForLog(after)
        });
        return after;
    }

    if (normRole === 'collector') {
        const name = cleanStr(payload.name);
        const phone = normalizeWaPhone(payload.phone);
        const email = cleanStr(payload.email);
        const address = cleanStr(payload.address);
        const commissionRate = payload.commission_rate === '' || payload.commission_rate === undefined ? before.commission_rate : Number(payload.commission_rate);
        const status = payload.status === 'inactive' ? 'inactive' : 'active';
        const areaIds = parseAreaIds(payload.area_ids);

        if (!name) fieldErrors.name = 'Nama kolektor wajib diisi';
        if (!phone) fieldErrors.phone = 'Nomor WhatsApp wajib diisi';
        else if (!isValidWaPhone(phone)) fieldErrors.phone = 'Format nomor WhatsApp tidak valid';
        if (!isValidEmail(email)) fieldErrors.email = 'Format email tidak valid';
        if (Number.isNaN(commissionRate) || commissionRate < 0 || commissionRate > 100) fieldErrors.commission_rate = 'Komisi harus bernilai 0 - 100%';

        if (!fieldErrors.phone) {
            const dup = await checkDuplicatePhoneInTable('collectors', 'phone', phone, numId);
            if (dup) fieldErrors.phone = 'Nomor WhatsApp sudah terdaftar pada Kolektor lain';
        }
        if (Object.keys(fieldErrors).length > 0) throw new ValidationError('Periksa kembali perubahan data Kolektor', fieldErrors);

        await dbRun(
            `UPDATE collectors SET name = ?, phone = ?, email = ?, address = ?, status = ?, commission_rate = ?, updated_at = datetime('now', '+7 hours')
             WHERE id = ?`,
            [name, phone, email || null, address || null, status, commissionRate, numId]
        );
        await dbRun('DELETE FROM collector_coverage_areas WHERE collector_id = ?', [numId]);
        for (const areaId of areaIds) {
            await dbRun('INSERT OR IGNORE INTO collector_coverage_areas (collector_id, coverage_area_id) VALUES (?, ?)', [numId, areaId]);
        }
        const after = await getUserByRoleAndId('collector', numId);
        await auditService.logAdminAction(req, 'UPDATE', 'USER_MANAGEMENT', `COLLECTOR:${numId}`, `Memperbarui akun Kolektor (${after.name})`, {
            beforeData: sanitizeUserForLog(before),
            afterData: sanitizeUserForLog(after)
        });
        return after;
    }

    if (normRole === 'technician') {
        const name = cleanStr(payload.name);
        const phone = normalizeWaPhone(payload.phone);
        const username = cleanStr(payload.username);
        const email = cleanStr(payload.email);
        const techRole = ['technician', 'field_officer', 'collector'].includes(payload.tech_role) ? payload.tech_role : before.tech_role;
        const notes = cleanStr(payload.notes);
        const whatsappGroupId = cleanStr(payload.whatsapp_group_id);
        const baseSalary = payload.base_salary === '' || payload.base_salary === undefined ? before.base_salary : Number(payload.base_salary);
        const isActive = payload.status === 'inactive' ? 0 : 1;
        const allAreas = payload.all_areas === true || payload.all_areas === 'true' || payload.all_areas === '1';
        const areaIds = parseAreaIds(payload.area_ids);

        if (!name) fieldErrors.name = 'Nama teknisi wajib diisi';
        if (!phone) fieldErrors.phone = 'Nomor WhatsApp wajib diisi';
        else if (!isValidWaPhone(phone)) fieldErrors.phone = 'Format nomor WhatsApp tidak valid';
        if (username && !/^[a-zA-Z0-9._-]{3,50}$/.test(username)) fieldErrors.username = 'Username 3-50 karakter tanpa spasi';
        if (!isValidEmail(email)) fieldErrors.email = 'Format email tidak valid';
        if (Number.isNaN(baseSalary) || baseSalary < 0) fieldErrors.base_salary = 'Gaji pokok tidak boleh negatif';

        if (!fieldErrors.phone) {
            const dupPhone = await checkDuplicatePhoneInTable('technicians', 'phone', phone, numId);
            if (dupPhone) fieldErrors.phone = 'Nomor WhatsApp sudah terdaftar pada Teknisi lain';
        }
        if (username && !fieldErrors.username) {
            const dupUser = await dbGet('SELECT id FROM technicians WHERE LOWER(username) = LOWER(?) AND id != ?', [username, numId]);
            if (dupUser) fieldErrors.username = 'Username Teknisi sudah digunakan akun lain';
        }
        if (Object.keys(fieldErrors).length > 0) throw new ValidationError('Periksa kembali perubahan data Teknisi', fieldErrors);

        let areaCoverageStr = allAreas ? 'all' : '';
        if (!allAreas && areaIds.length > 0) {
            const placeholders = areaIds.map(() => '?').join(',');
            const rows = await dbAll(`SELECT name FROM coverage_areas WHERE id IN (${placeholders}) ORDER BY name ASC`, areaIds);
            areaCoverageStr = rows.map(r => r.name).join(', ');
        }

        await dbRun(
            `UPDATE technicians
             SET name = ?, phone = ?, username = ?, role = ?, email = ?, notes = ?, is_active = ?, area_coverage = ?, whatsapp_group_id = ?, base_salary = ?, updated_at = datetime('now', '+7 hours')
             WHERE id = ?`,
            [name, phone, username || null, techRole, email || null, notes || null, isActive, areaCoverageStr || null, whatsappGroupId || null, baseSalary, numId]
        );
        await dbRun('DELETE FROM technician_coverage_areas WHERE technician_id = ?', [numId]);
        if (!allAreas) {
            for (const areaId of areaIds) {
                await dbRun('INSERT OR IGNORE INTO technician_coverage_areas (technician_id, coverage_area_id) VALUES (?, ?)', [numId, areaId]);
            }
        }
        if (isActive === 0) {
            await dbRun('UPDATE technician_sessions SET is_active = 0 WHERE technician_id = ?', [numId]).catch(() => {});
        }
        const after = await getUserByRoleAndId('technician', numId);
        await auditService.logAdminAction(req, 'UPDATE', 'USER_MANAGEMENT', `TECHNICIAN:${numId}`, `Memperbarui akun Teknisi (${after.name})`, {
            beforeData: sanitizeUserForLog(before),
            afterData: sanitizeUserForLog(after)
        });
        return after;
    }

    if (normRole === 'agent') {
        const name = cleanStr(payload.name);
        const username = cleanStr(payload.username);
        const phone = normalizeWaPhone(payload.phone);
        const email = cleanStr(payload.email);
        const address = cleanStr(payload.address);
        const commissionRate = payload.commission_rate === '' || payload.commission_rate === undefined ? before.commission_rate : Number(payload.commission_rate);
        const status = ['active', 'inactive', 'suspended'].includes(payload.status) ? payload.status : before.status;

        if (!name) fieldErrors.name = 'Nama agen wajib diisi';
        if (!username) fieldErrors.username = 'Username agen wajib diisi';
        else if (!/^[a-zA-Z0-9._-]{3,50}$/.test(username)) fieldErrors.username = 'Username 3-50 karakter tanpa spasi';
        if (!phone) fieldErrors.phone = 'Nomor WhatsApp agen wajib diisi';
        else if (!isValidWaPhone(phone)) fieldErrors.phone = 'Format nomor WhatsApp tidak valid';
        if (!isValidEmail(email)) fieldErrors.email = 'Format email tidak valid';
        if (Number.isNaN(commissionRate) || commissionRate < 0 || commissionRate > 100) fieldErrors.commission_rate = 'Komisi harus bernilai 0 - 100%';

        if (!fieldErrors.username) {
            const dupU = await dbGet('SELECT id FROM agents WHERE LOWER(username) = LOWER(?) AND id != ?', [username, numId]);
            if (dupU) fieldErrors.username = 'Username Agen sudah digunakan akun lain';
        }
        if (!fieldErrors.phone) {
            const dupP = await checkDuplicatePhoneInTable('agents', 'phone', phone, numId);
            if (dupP) fieldErrors.phone = 'Nomor WhatsApp sudah terdaftar pada Agen lain';
        }
        if (Object.keys(fieldErrors).length > 0) throw new ValidationError('Periksa kembali perubahan data Agen', fieldErrors);

        await dbRun(
            `UPDATE agents SET username = ?, name = ?, phone = ?, email = ?, address = ?, commission_rate = ?, status = ?, updated_at = datetime('now', '+7 hours')
             WHERE id = ?`,
            [username, name, phone, email || null, address || null, commissionRate, status, numId]
        );
        const after = await getUserByRoleAndId('agent', numId);
        await auditService.logAdminAction(req, 'UPDATE', 'USER_MANAGEMENT', `AGENT:${numId}`, `Memperbarui akun Agen (${after.username})`, {
            beforeData: sanitizeUserForLog(before),
            afterData: sanitizeUserForLog(after)
        });
        return after;
    }

    // telegram
    const tgId = cleanStr(payload.telegram_user_id);
    const name = cleanStr(payload.name);
    const username = cleanStr(payload.username).replace(/^@/, '');
    const linkedRole = ['admin', 'technician', 'collector'].includes(payload.linked_role) ? payload.linked_role : before.linked_role;
    const linkedUserId = payload.linked_user_id ? parseInt(payload.linked_user_id, 10) : null;
    let linkedUsername = cleanStr(payload.linked_username);
    const status = payload.status === 'inactive' ? 'inactive' : 'active';
    const notes = cleanStr(payload.notes);

    if (!tgId) fieldErrors.telegram_user_id = 'Telegram User ID wajib diisi';
    else if (!/^-?[0-9]{5,20}$/.test(tgId)) fieldErrors.telegram_user_id = 'Telegram User ID harus berupa angka (5-20 digit)';
    if (!name) fieldErrors.name = 'Nama pengguna Telegram wajib diisi';

    if (!fieldErrors.telegram_user_id) {
        const dup = await dbGet('SELECT id FROM telegram_users WHERE telegram_user_id = ? AND id != ?', [tgId, numId]);
        if (dup) fieldErrors.telegram_user_id = 'Telegram User ID sudah terdaftar pada akun lain';
    }
    if (Object.keys(fieldErrors).length > 0) throw new ValidationError('Periksa kembali perubahan akun Telegram', fieldErrors);

    if (linkedUserId && !linkedUsername) {
        linkedUsername = await resolveLinkedIdentifier(linkedRole, linkedUserId);
    }

    await dbRun(
        `UPDATE telegram_users
         SET telegram_user_id = ?, username = ?, name = ?, linked_role = ?, linked_user_id = ?, linked_username = ?, status = ?, notes = ?, updated_at = datetime('now', '+7 hours')
         WHERE id = ?`,
        [tgId, username || null, name, linkedRole, linkedUserId || null, linkedUsername || null, status, notes || null, numId]
    );
    if (status === 'inactive') {
        await dbRun('DELETE FROM telegram_sessions WHERE CAST(telegram_user_id AS TEXT) = ?', [tgId]).catch(() => {});
    }
    const after = await getUserByRoleAndId('telegram', numId);
    await auditService.logAdminAction(req, 'UPDATE', 'USER_MANAGEMENT', `TELEGRAM:${numId}`, `Memperbarui akun Telegram (${after.telegram_user_id})`, {
        beforeData: sanitizeUserForLog(before),
        afterData: sanitizeUserForLog(after)
    });
    return after;
}

/**
 * SEPARATE PASSWORD RESET FLOW (never displays old password; hashes with bcrypt cost 10).
 */
async function resetPassword(role, id, { new_password, confirm_password }, req) {
    const normRole = cleanStr(role).toLowerCase();
    const numId = parseInt(id, 10);
    if (normRole === 'telegram') {
        throw new ValidationError('Akun Telegram menggunakan autentikasi Bot Session, bukan password langsung');
    }
    const user = await getUserByRoleAndId(normRole, numId);
    const minLen = normRole === 'admin' ? 8 : 6;
    const fieldErrors = {};
    validatePasswordPair(new_password, confirm_password, minLen, fieldErrors);
    if (fieldErrors.password) {
        fieldErrors.new_password = fieldErrors.password;
        delete fieldErrors.password;
    }
    if (Object.keys(fieldErrors).length > 0) {
        throw new ValidationError('Password baru belum memenuhi ketentuan keamanan', fieldErrors);
    }

    const hashed = await bcrypt.hash(String(new_password), 10);
    const tableMap = {
        admin: 'admins',
        cashier: 'cashiers',
        collector: 'collectors',
        technician: 'technicians',
        agent: 'agents'
    };
    const table = tableMap[normRole];
    await dbRun(
        `UPDATE ${table} SET password = ?, updated_at = datetime('now', '+7 hours') WHERE id = ?`,
        [hashed, numId]
    );

    if (normRole === 'technician') {
        await dbRun('UPDATE technician_sessions SET is_active = 0 WHERE technician_id = ?', [numId]).catch(() => {});
    }

    await auditService.logAdminAction(
        req,
        'PASSWORD_RESET',
        'USER_MANAGEMENT',
        `${normRole.toUpperCase()}:${numId}`,
        `Mereset password untuk akun ${normRole} (${user.username || user.name})`,
        { afterData: { id: numId, role: normRole, passwordReset: true } }
    );

    return { id: numId, role: normRole };
}

/**
 * ACTIVATE / DEACTIVATE / SUSPEND STATUS TOGGLE
 */
async function setUserStatus(role, id, targetStatus, req) {
    const normRole = cleanStr(role).toLowerCase();
    const numId = parseInt(id, 10);
    const before = await getUserByRoleAndId(normRole, numId);
    const currentAdminId = req?.session?.adminId ? Number(req.session.adminId) : null;

    const normalizedTarget = ['active', 'inactive', 'suspended'].includes(targetStatus)
        ? targetStatus
        : (before.status === 'active' ? 'inactive' : 'active');

    if (normRole === 'admin') {
        const isActive = normalizedTarget === 'active' ? 1 : 0;
        if (isActive === 0 && currentAdminId && currentAdminId === numId) {
            throw new ValidationError('Anda tidak dapat menonaktifkan akun Admin yang sedang digunakan login');
        }
        if (isActive === 0) {
            const activeAdmins = await dbGet('SELECT COUNT(*) AS cnt FROM admins WHERE COALESCE(is_active, 1) = 1 AND id != ?', [numId]);
            if (!activeAdmins || Number(activeAdmins.cnt) === 0) {
                throw new ValidationError('Tidak dapat menonaktifkan satu-satunya Admin aktif di sistem');
            }
            if (before.admin_role === 'super_admin') {
                const otherSupers = await dbGet(
                    `SELECT COUNT(*) AS cnt FROM admins WHERE COALESCE(role, CASE WHEN id = 1 THEN 'super_admin' ELSE 'admin' END) = 'super_admin' AND COALESCE(is_active, 1) = 1 AND id != ?`,
                    [numId]
                );
                if (!otherSupers || Number(otherSupers.cnt) === 0) {
                    throw new ValidationError('Tidak dapat menonaktifkan satu-satunya Super Admin aktif');
                }
            }
        }
        await dbRun(`UPDATE admins SET is_active = ?, updated_at = datetime('now', '+7 hours') WHERE id = ?`, [isActive, numId]);
    } else if (normRole === 'cashier') {
        const st = normalizedTarget === 'active' ? 'active' : 'inactive';
        await dbRun(`UPDATE cashiers SET status = ?, updated_at = datetime('now', '+7 hours') WHERE id = ?`, [st, numId]);
    } else if (normRole === 'collector') {
        const st = normalizedTarget === 'active' ? 'active' : 'inactive';
        await dbRun(`UPDATE collectors SET status = ?, updated_at = datetime('now', '+7 hours') WHERE id = ?`, [st, numId]);
    } else if (normRole === 'technician') {
        const isActive = normalizedTarget === 'active' ? 1 : 0;
        await dbRun(`UPDATE technicians SET is_active = ?, updated_at = datetime('now', '+7 hours') WHERE id = ?`, [isActive, numId]);
        if (isActive === 0) {
            await dbRun('UPDATE technician_sessions SET is_active = 0 WHERE technician_id = ?', [numId]).catch(() => {});
        }
    } else if (normRole === 'agent') {
        const st = ['active', 'inactive', 'suspended'].includes(normalizedTarget) ? normalizedTarget : 'inactive';
        await dbRun(`UPDATE agents SET status = ?, updated_at = datetime('now', '+7 hours') WHERE id = ?`, [st, numId]);
    } else if (normRole === 'telegram') {
        const st = normalizedTarget === 'active' ? 'active' : 'inactive';
        await dbRun(`UPDATE telegram_users SET status = ?, updated_at = datetime('now', '+7 hours') WHERE id = ?`, [st, numId]);
        if (st === 'inactive') {
            await dbRun('DELETE FROM telegram_sessions WHERE CAST(telegram_user_id AS TEXT) = ?', [String(before.telegram_user_id)]).catch(() => {});
        }
    }

    const after = await getUserByRoleAndId(normRole, numId);
    await auditService.logAdminAction(
        req,
        after.status === 'active' ? 'ACTIVATE_USER' : 'DEACTIVATE_USER',
        'USER_MANAGEMENT',
        `${normRole.toUpperCase()}:${numId}`,
        `Mengubah status akun ${normRole} (${after.username || after.name}) menjadi ${after.status}`,
        { beforeData: { status: before.status }, afterData: { status: after.status } }
    );
    return after;
}

/**
 * REVOKE TELEGRAM BOT SESSION
 */
async function revokeTelegramSession(id, req) {
    const user = await getUserByRoleAndId('telegram', id);
    await dbRun('DELETE FROM telegram_sessions WHERE CAST(telegram_user_id AS TEXT) = ?', [String(user.telegram_user_id)]);
    await auditService.logAdminAction(
        req,
        'REVOKE_SESSION',
        'USER_MANAGEMENT',
        `TELEGRAM:${user.id}`,
        `Memutus sesi aktif bot Telegram untuk ${user.name} (${user.telegram_user_id})`
    );
    return { revoked: true };
}

/**
 * DELETE USER WITH FINANCIAL / AUDIT INTEGRITY GUARDS
 */
async function deleteUser(role, id, req, { force = false } = {}) {
    const normRole = cleanStr(role).toLowerCase();
    const numId = parseInt(id, 10);
    const before = await getUserByRoleAndId(normRole, numId);
    const currentAdminId = req?.session?.adminId ? Number(req.session.adminId) : null;
    const forceDelete = Boolean(force);

    if (normRole === 'admin') {
        if (currentAdminId && currentAdminId === numId) {
            throw new ValidationError('Anda tidak dapat menghapus akun Admin yang sedang digunakan login');
        }
        const totalAdmins = await dbGet('SELECT COUNT(*) AS cnt FROM admins WHERE COALESCE(is_active, 1) = 1 AND id != ?', [numId]);
        if (!totalAdmins || Number(totalAdmins.cnt) === 0) {
            throw new ValidationError('Tidak dapat menghapus satu-satunya Admin aktif di sistem');
        }
        if (before.admin_role === 'super_admin') {
            const otherSupers = await dbGet(
                `SELECT COUNT(*) AS cnt FROM admins WHERE COALESCE(role, CASE WHEN id = 1 THEN 'super_admin' ELSE 'admin' END) = 'super_admin' AND COALESCE(is_active, 1) = 1 AND id != ?`,
                [numId]
            );
            if (!otherSupers || Number(otherSupers.cnt) === 0) {
                throw new ValidationError('Tidak dapat menghapus satu-satunya Super Admin aktif');
            }
        }
        await dbRun('DELETE FROM admins WHERE id = ?', [numId]);
    } else if (normRole === 'cashier') {
        const payCnt = await dbGet('SELECT COUNT(*) AS cnt FROM payments WHERE cashier_id = ?', [numId]);
        if (payCnt && Number(payCnt.cnt) > 0) {
            throw new ValidationError(
                `Kasir ini memiliki ${payCnt.cnt} riwayat transaksi pembayaran. Gunakan fitur Nonaktifkan agar histori kasir tetap terjaga.`
            );
        }
        await dbRun('DELETE FROM cashiers WHERE id = ?', [numId]);
    } else if (normRole === 'collector') {
        const [cp, cr, cpr] = await Promise.all([
            dbGet('SELECT COUNT(*) AS cnt FROM collector_payments WHERE collector_id = ?', [numId]).catch(() => ({ cnt: 0 })),
            dbGet('SELECT COUNT(*) AS cnt FROM collector_remittances WHERE collector_id = ?', [numId]).catch(() => ({ cnt: 0 })),
            dbGet('SELECT COUNT(*) AS cnt FROM collector_payment_requests WHERE collector_id = ?', [numId]).catch(() => ({ cnt: 0 }))
        ]);
        const totalHistory = Number(cp?.cnt || 0) + Number(cr?.cnt || 0) + Number(cpr?.cnt || 0);
        if (totalHistory > 0) {
            throw new ValidationError(
                `Kolektor ini memiliki ${totalHistory} riwayat penagihan/setoran. Gunakan fitur Nonaktifkan agar audit keuangan tetap utuh.`
            );
        }
        await dbRun('DELETE FROM collector_coverage_areas WHERE collector_id = ?', [numId]);
        await dbRun('DELETE FROM collectors WHERE id = ?', [numId]);
    } else if (normRole === 'technician') {
        const activeJobs = await dbGet(
            `SELECT COUNT(*) AS cnt FROM installation_jobs WHERE assigned_technician_id = ? AND status IN ('assigned', 'in_progress')`,
            [numId]
        ).catch(() => ({ cnt: 0 }));
        if (Number(activeJobs?.cnt || 0) > 0) {
            throw new ValidationError(
                `Teknisi masih memiliki ${activeJobs.cnt} pekerjaan instalasi aktif. Alihkan tugas terlebih dahulu sebelum menghapus.`
            );
        }
        const [pastJobs, attCnt, payCnt] = await Promise.all([
            dbGet('SELECT COUNT(*) AS cnt FROM installation_jobs WHERE assigned_technician_id = ?', [numId]).catch(() => ({ cnt: 0 })),
            dbGet('SELECT COUNT(*) AS cnt FROM attendances WHERE technician_id = ?', [numId]).catch(() => ({ cnt: 0 })),
            dbGet('SELECT COUNT(*) AS cnt FROM payrolls WHERE technician_id = ?', [numId]).catch(() => ({ cnt: 0 }))
        ]);
        const historyCnt = Number(pastJobs?.cnt || 0) + Number(attCnt?.cnt || 0) + Number(payCnt?.cnt || 0);
        if (historyCnt > 0) {
            throw new ValidationError(
                `Teknisi memiliki ${historyCnt} riwayat instalasi/absensi/payroll. Gunakan fitur Nonaktifkan agar histori operasional tidak hilang.`
            );
        }
        await dbRun('DELETE FROM technician_coverage_areas WHERE technician_id = ?', [numId]).catch(() => {});
        await dbRun('DELETE FROM technician_sessions WHERE technician_id = ?', [numId]).catch(() => {});
        await dbRun('DELETE FROM technicians WHERE id = ?', [numId]);
    } else if (normRole === 'agent') {
        const [txCnt, vsCnt, mpCnt] = await Promise.all([
            dbGet('SELECT COUNT(*) AS cnt FROM agent_transactions WHERE agent_id = ?', [numId]).catch(() => ({ cnt: 0 })),
            dbGet('SELECT COUNT(*) AS cnt FROM agent_voucher_sales WHERE agent_id = ?', [numId]).catch(() => ({ cnt: 0 })),
            dbGet('SELECT COUNT(*) AS cnt FROM agent_monthly_payments WHERE agent_id = ?', [numId]).catch(() => ({ cnt: 0 }))
        ]);
        const ledgerCount = Number(txCnt?.cnt || 0) + Number(vsCnt?.cnt || 0) + Number(mpCnt?.cnt || 0);
        const bal = Number(before.balance || 0);
        if ((ledgerCount > 0 || bal > 0) && !forceDelete) {
            const parts = [];
            if (bal > 0) parts.push(`saldo Rp ${bal.toLocaleString('id-ID')}`);
            if (ledgerCount > 0) parts.push(`${ledgerCount} mutasi transaksi`);
            const err = new ValidationError(
                `Agen ini masih memiliki ${parts.join(' dan ')}. Anda dapat menggunakan Nonaktifkan/Suspend, atau konfirmasi Hapus Paksa jika yakin ingin menghapus permanen.`
            );
            err.canForceDelete = true;
            throw err;
        }
        if (forceDelete) {
            await dbRun('DELETE FROM agent_transactions WHERE agent_id = ?', [numId]).catch(() => {});
            await dbRun('DELETE FROM agent_voucher_sales WHERE agent_id = ?', [numId]).catch(() => {});
            await dbRun('DELETE FROM agent_monthly_payments WHERE agent_id = ?', [numId]).catch(() => {});
        }
        await dbRun('DELETE FROM agent_balance_requests WHERE agent_id = ?', [numId]).catch(() => {});
        await dbRun('DELETE FROM agent_notifications WHERE agent_id = ?', [numId]).catch(() => {});
        await dbRun('DELETE FROM agent_balances WHERE agent_id = ?', [numId]).catch(() => {});
        await dbRun('DELETE FROM agents WHERE id = ?', [numId]);
    } else if (normRole === 'telegram') {
        await dbRun('DELETE FROM telegram_sessions WHERE CAST(telegram_user_id AS TEXT) = ?', [String(before.telegram_user_id)]).catch(() => {});
        await dbRun('DELETE FROM telegram_users WHERE id = ?', [numId]);
    }

    await auditService.logAdminAction(
        req,
        'DELETE',
        'USER_MANAGEMENT',
        `${normRole.toUpperCase()}:${numId}`,
        `Menghapus${forceDelete ? ' paksa' : ''} akun ${normRole} (${before.username || before.name})`,
        { beforeData: sanitizeUserForLog(before), forceDeleted: forceDelete }
    );
    return { deleted: true };
}

module.exports = {
    MANAGED_ROLES,
    ADMIN_PERMISSION_KEYS,
    ValidationError,
    getCoverageAreas,
    getLinkableAccounts,
    listUsers,
    getUserByRoleAndId,
    createUser,
    updateUser,
    resetPassword,
    setUserStatus,
    revokeTelegramSession,
    deleteUser
};
