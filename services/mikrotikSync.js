const billingManager = require('../config/billing');
const mikrotik = require('../config/mikrotik');
const logger = require('../config/logger');
const { dbGet, dbAll, dbRun } = require('./dbService');

const isInactive = (cust) => ['inactive', 'nonaktif'].includes(String(cust.status || '').toLowerCase());

/**
 * Scan all PPPoE secrets and compare with Billing database
 * @param {number|string} routerId - Optional router ID to scan
 */
async function scanPppoe(routerId = null) {
    try {
        let routerConfig = null;
        if (routerId && routerId !== 'all') {
            routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [routerId]);
            if (!routerConfig) throw new Error('Router tidak ditemukan');
        }

        // 1. Get all customers from Billing (Single Source of Truth) with their assigned router name
        const query = `
            SELECT c.id, c.name, c.status, c.pppoe_username, c.password, c.pppoe_profile, c.router_id, r.name as router_name 
            FROM customers c 
            LEFT JOIN routers r ON c.router_id = r.id 
            WHERE c.pppoe_username IS NOT NULL 
              AND c.status != 'deleted'
              ${routerConfig ? 'AND (c.router_id = ? OR c.router_id IS NULL)' : ''}
        `;
        const queryParams = routerConfig ? [routerConfig.id] : [];

        const customers = await new Promise((resolve, reject) => {
            billingManager.db.all(query, queryParams, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // 2. Get all secrets from MikroTik (Mode-aware in mikrotik.js)
        const mtResponse = await mikrotik.getPPPoEUsers(routerConfig); 
        const pppSecrets = Array.isArray(mtResponse) ? mtResponse : (mtResponse && mtResponse.data ? mtResponse.data : []);
        // Note: returns { id, name, password, profile, active, router_id, router_name }

        const results = {
            valid: [],
            mismatch: [],
            illegal: [],
            missing: [],
            inactive: [],
            summary: {
                totalBilling: customers.length,
                totalMikrotik: pppSecrets.length,
                valid: 0,
                mismatch: 0,
                illegal: 0,
                missing: 0,
                inactive: 0,
                inactiveOnRouter: 0
            }
        };

        const mtMap = new Map();
        pppSecrets.forEach(s => mtMap.set(s.name, s));

        const processedMtNames = new Set();

        // 3. Compare Billing to MikroTik
        customers.forEach(cust => {
            const mtSecret = mtMap.get(cust.pppoe_username);

            // Pelanggan Nonaktif tidak diaudit: wajar akunnya sudah dihapus dari router.
            // Akun router miliknya (kalau masih ada) tetap dianggap milik billing, bukan akun ilegal.
            if (isInactive(cust)) {
                if (mtSecret) processedMtNames.add(cust.pppoe_username);
                results.inactive.push({ id: cust.id, name: cust.name, pppoe_username: cust.pppoe_username, on_router: Boolean(mtSecret) });
                return;
            }

            if (mtSecret) {
                processedMtNames.add(cust.pppoe_username);
                
                // Compare password, profile, and router assignment
                const mtPwd = String(mtSecret.password || '');
                const dbPwd = String(cust.password || cust.pppoe_username || '');
                const mtProfile = String(mtSecret.profile || 'default');
                
                // --- Isolir Logic ---
                const { getSetting } = require('../config/settingsManager');
                const isolirProfile = getSetting('isolir_profile', 'isolir');
                // tahap blokir total memakai profil kedua; itu juga isolir yang sah
                const blocked = mtProfile === require('./isolirStage').blockProfile();
                const dbProfile = cust.status === 'suspended' ? (blocked ? mtProfile : isolirProfile) : String(cust.pppoe_profile || 'default');

                const isPasswordMatch = mtPwd === dbPwd;
                const isProfileMatch = mtProfile === dbProfile;
                
                // Match router if both specify it
                const isRouterMatch = !cust.router_id || !mtSecret.router_id || Number(cust.router_id) === Number(mtSecret.router_id);

                if (isPasswordMatch && isProfileMatch && isRouterMatch) {
                    results.valid.push({
                        billing: cust,
                        mikrotik: mtSecret
                    });
                } else {
                    results.mismatch.push({
                        billing: cust,
                        mikrotik: mtSecret,
                        differences: {
                            password: !isPasswordMatch,
                            profile: !isProfileMatch,
                            router: !isRouterMatch,
                            mtPwd,
                            dbPwd,
                            mtProfile,
                            dbProfile,
                            mtRouterId: mtSecret.router_id,
                            mtRouterName: mtSecret.router_name,
                            dbRouterId: cust.router_id,
                            dbRouterName: cust.router_name
                        }
                    });
                }
            } else {
                results.missing.push(cust);
            }
        });

        // Akun modem tambahan pelanggan bukan akun liar.
        (await require('./customerConnections').usernames()).forEach(name => {
            if (mtMap.has(name)) processedMtNames.add(name);
        });

        // 4. Identify Illegal/Orphaned (In MT but not in Billing)
        pppSecrets.forEach(s => {
            if (!processedMtNames.has(s.name)) {
                results.illegal.push(s);
            }
        });

        // Update summary
        results.summary.valid = results.valid.length;
        results.summary.mismatch = results.mismatch.length;
        results.summary.illegal = results.illegal.length;
        results.summary.missing = results.missing.length;
        results.summary.inactive = results.inactive.length;
        results.summary.inactiveOnRouter = results.inactive.filter((c) => c.on_router).length;

        return results;
    } catch (error) {
        logger.error(`Error in scanPppoe: ${error.message}`);
        throw error;
    }
}

/**
 * Fix mismatches (Update MikroTik to match DB)
 * @param {Array} mismatches - List of mismatches
 * @param {number|string} routerId - Optional Router ID
 */
async function fixMismatches(mismatches, routerId = null) {
    const results = { success: 0, failed: 0, errors: [] };
    
    for (const item of mismatches) {
        try {
            const itemRouterId = (item.mikrotik && item.mikrotik.router_id) || (item.billing && item.billing.router_id) || routerId;
            let itemRouterConfig = null;
            if (itemRouterId && itemRouterId !== 'all') {
                itemRouterConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [itemRouterId]);
            }

            const { getSetting } = require('../config/settingsManager');
            const isolirProfile = getSetting('isolir_profile', 'isolir');
            const targetProfile = item.billing.status === 'suspended' ? isolirProfile : (item.billing.pppoe_profile || 'default');

            await mikrotik.editPPPoEUser({
                id: item.mikrotik.id,
                username: item.billing.pppoe_username,
                // Fallback password
                password: item.billing.password || item.billing.pppoe_username,
                profile: targetProfile
            }, itemRouterConfig);
            results.success++;
        } catch (err) {
            results.failed++;
            results.errors.push({ username: item.billing.pppoe_username, error: err.message });
        }
    }
    
    return results;
}

/**
 * Create missing secrets in MikroTik
 * @param {Array} missing - List of missing customers
 * @param {number|string} routerId - Optional Router ID
 */
async function createMissing(missing, routerId = null) {
    const results = { success: 0, failed: 0, errors: [] };
    
    for (const cust of missing) {
        try {
            const itemRouterId = cust.router_id || routerId;
            let itemRouterConfig = null;
            if (itemRouterId && itemRouterId !== 'all') {
                itemRouterConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [itemRouterId]);
            }

            const { getSetting } = require('../config/settingsManager');
            const isolirProfile = getSetting('isolir_profile', 'isolir');
            const targetProfile = cust.status === 'suspended' ? isolirProfile : (cust.pppoe_profile || 'default');

            await mikrotik.addPPPoEUser({
                username: cust.pppoe_username,
                // Fallback password
                password: cust.password || cust.pppoe_username,
                profile: targetProfile,
                comment: `Sync: Auto-created for ${cust.name}`
            }, itemRouterConfig);
            results.success++;
        } catch (err) {
            results.failed++;
            results.errors.push({ username: cust.pppoe_username, error: err.message });
        }
    }
    
    return results;
}

/**
 * Disable illegal secrets in MikroTik
 * @param {Array} illegal - List of illegal secrets
 * @param {number|string} routerId - Optional Router ID
 */
async function disableIllegal(illegal, routerId = null) {
    const results = { success: 0, failed: 0, errors: [] };
    
    // Pengaman: daftar dari browser bisa sudah usang, modem tambahan tidak boleh dimatikan.
    const extra = new Set((await require('./customerConnections').usernames()).map(n => n.toLowerCase()));

    for (const item of illegal) {
        if (extra.has(String(item.name || '').toLowerCase())) continue;
        try {
            const itemRouterId = item.router_id || routerId;
            let itemRouterConfig = null;
            if (itemRouterId && itemRouterId !== 'all') {
                itemRouterConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [itemRouterId]);
            }

            const conn = await mikrotik.getMikrotikConnection(itemRouterConfig);
            if (!conn) throw new Error('Koneksi ke MikroTik gagal');

            // Gunakan disable agar tidak langsung dihapus
            await conn.write('/ppp/secret/set', [
                '=.id=' + item.id,
                '=disabled=yes',
                '=comment=Sync: Illegal Account Detected'
            ]);
            results.success++;
        } catch (err) {
            results.failed++;
            results.errors.push({ username: item.name, error: err.message });
        }
    }
    
    return results;
}

/**
 * Salin password PPPoE dari router ke billing. Router dianggap benar karena modem pelanggan
 * login dengan password yang ada di router. Hanya kolom customers.pppoe_password yang diubah;
 * router tidak disentuh. Hasil tidak pernah memuat nilai password.
 * @param {number|string} routerId - ID router, atau 'all'/kosong untuk semua router aktif
 * @param {{apply?: boolean}} options - apply=false hanya pratinjau
 */
async function syncPasswordsFromRouter(routerId = null, { apply = false } = {}) {
    let routerConfig = null;
    if (routerId && routerId !== 'all') {
        routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [routerId]);
        if (!routerConfig) throw new Error('Router tidak ditemukan');
    }

    const customers = await dbAll(`
        SELECT id, name, pppoe_username, pppoe_password, router_id
        FROM customers
        WHERE pppoe_username IS NOT NULL AND TRIM(pppoe_username) <> '' AND status != 'deleted'
        ${routerConfig ? 'AND (router_id = ? OR router_id IS NULL)' : ''}
        ORDER BY id`, routerConfig ? [routerConfig.id] : []);

    const mtResponse = await mikrotik.getPPPoEUsers(routerConfig);
    if (mtResponse && !Array.isArray(mtResponse) && mtResponse.success === false) {
        throw new Error(mtResponse.message || 'Gagal membaca secret PPPoE dari router');
    }
    const secrets = Array.isArray(mtResponse) ? mtResponse : ((mtResponse && mtResponse.data) || []);
    const byName = new Map();
    for (const s of secrets) {
        if (!s || !s.name) continue;
        if (!byName.has(s.name)) byName.set(s.name, []);
        byName.get(s.name).push(s);
    }

    const summary = { totalBilling: customers.length, totalRouter: secrets.length, sudahSama: 0, perluDiperbarui: 0, diperbarui: 0, gagal: 0, tidakAdaDiRouter: 0, passwordTidakTerbaca: 0, ganda: 0 };
    const before = { kosong: 0, default123456: 0, lainnya: 0 };
    const items = [];
    const errors = [];

    for (const c of customers) {
        let found = byName.get(c.pppoe_username) || [];
        if (found.length > 1 && c.router_id) found = found.filter(s => String(s.router_id) === String(c.router_id));
        if (found.length === 0) { summary.tidakAdaDiRouter++; continue; }
        if (found.length > 1) { summary.ganda++; continue; }

        const routerPwd = found[0].password;
        // User API tanpa hak "sensitive" tidak menerima password: jangan timpa billing dengan nilai kosong
        if (typeof routerPwd !== 'string' || routerPwd === '') { summary.passwordTidakTerbaca++; continue; }

        const billingPwd = c.pppoe_password == null ? '' : String(c.pppoe_password);
        if (billingPwd === routerPwd) { summary.sudahSama++; continue; }

        const was = billingPwd === '' ? 'kosong' : (billingPwd === '123456' ? 'default123456' : 'lainnya');
        before[was]++;
        summary.perluDiperbarui++;
        const item = {
            id: c.id,
            name: c.name,
            pppoe_username: c.pppoe_username,
            router_name: found[0].router_name || '',
            billing_was: was,
            router_is_username: routerPwd === c.pppoe_username,
            updated: false
        };

        if (apply) {
            try {
                // Hanya ubah bila data billing belum berubah sejak dibaca
                const r = await dbRun(
                    "UPDATE customers SET pppoe_password = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND COALESCE(pppoe_password, '') = ?",
                    [routerPwd, c.id, billingPwd]
                );
                if (r.changes === 1) {
                    summary.diperbarui++;
                    item.updated = true;
                } else {
                    summary.gagal++;
                    errors.push({ username: c.pppoe_username, error: 'Data pelanggan berubah saat proses, dilewati' });
                }
            } catch (err) {
                summary.gagal++;
                errors.push({ username: c.pppoe_username, error: err.message });
            }
        }
        items.push(item);
    }

    return { applied: Boolean(apply), summary, before, items, errors };
}

module.exports = {
    scanPppoe,
    fixMismatches,
    createMissing,
    disableIllegal,
    syncPasswordsFromRouter
};
