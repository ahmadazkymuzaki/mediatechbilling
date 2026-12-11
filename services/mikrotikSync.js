const billingManager = require('../config/billing');
const mikrotik = require('../config/mikrotik');
const logger = require('../config/logger');
const { dbGet } = require('./dbService');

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
            summary: {
                totalBilling: customers.length,
                totalMikrotik: pppSecrets.length,
                valid: 0,
                mismatch: 0,
                illegal: 0,
                missing: 0
            }
        };

        const mtMap = new Map();
        pppSecrets.forEach(s => mtMap.set(s.name, s));

        const processedMtNames = new Set();

        // 3. Compare Billing to MikroTik
        customers.forEach(cust => {
            const mtSecret = mtMap.get(cust.pppoe_username);
            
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

module.exports = {
    scanPppoe,
    fixMismatches,
    createMissing,
    disableIllegal
};
