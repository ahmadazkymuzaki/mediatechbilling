const mikrotik = require('../config/mikrotik');
const { dbRun, dbAll, dbGet, dbTransaction } = require('./dbService');
const logger = require('../config/logger');

class MikrotikMirrorService {
    constructor() {
        this.isSyncing = false;
        this.syncInterval = 60 * 1000; // 1 minute default
        this.timer = null;
        this.lastFullSync = 0;
        this.pppLastCount = 0;
        this.hsLastCount = 0;
        this.FULL_SYNC_INTERVAL = 5 * 60 * 1000; // 5 minutes
    }

    /**
     * Start the background sync process
     */
    start() {
        if (this.timer) return;
        
        logger.info('🚀 Starting MikroTik Mirror Service...');
        // Initial sync
        this.sync();
        
        this.timer = setInterval(() => this.sync(), this.syncInterval);
    }

    /**
     * Stop the background sync process
     */
    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    /**
     * Smart Sync data from MikroTik to local cache
     */
    async sync() {
        if (this.isSyncing) return;
        this.isSyncing = true;

        try {
            const conn = await mikrotik.getMikrotikConnection();
            if (!conn) {
                logger.warn('[MIRROR] No MikroTik connection available for sync');
                this.isSyncing = false;
                return;
            }

            const now = Date.now();
            let forceFullSync = false;

            // 1. Check if Full Sync interval reached
            if (now - this.lastFullSync > this.FULL_SYNC_INTERVAL) {
                forceFullSync = true;
            }

            // 2. Check counts if not forcing full sync
            if (!forceFullSync) {
                try {
                    const [pppCountRes, hsCountRes] = await Promise.all([
                        conn.write('/ppp/secret/print', ['=count-only=']),
                        conn.write('/ip/hotspot/user/print', ['=count-only='])
                    ]);
                    
                    // Handle array response from node-routeros
                    const getCount = (res) => {
                        if (Array.isArray(res) && res.length > 0) {
                            return parseInt(res[0].ret || res[0]['.ret'] || res[0].count || 0);
                        }
                        return parseInt(res) || 0;
                    };

                    const pppCount = getCount(pppCountRes);
                    const hsCount = getCount(hsCountRes);

                    if (isNaN(pppCount) || isNaN(hsCount) || pppCount !== this.pppLastCount || hsCount !== this.hsLastCount) {
                        logger.info(`[MIRROR] Sync Triggered: Counts changed or NaN (PPPoE: ${this.pppLastCount}->${pppCount}, HS: ${this.hsLastCount}->${hsCount}). Forcing Full Sync.`);
                        forceFullSync = true;
                    }
                } catch (err) {
                    logger.warn(`[MIRROR] Failed to check counts, falling back to full sync: ${err.message}`);
                    forceFullSync = true;
                }
            }

            if (forceFullSync) {
                await this.fullSync(conn);
            } else {
                await this.fastSync(conn);
            }
        } catch (error) {
            logger.error(`[MIRROR] Sync Error: ${error.message}`);
        } finally {
            this.isSyncing = false;
        }
    }

    /**
     * Complete synchronization of all user data
     */
    async fullSync(conn) {
        const start = Date.now();
        logger.info('[MIRROR] Starting FULL Sync (fetching all secrets and sessions)...');

        const [secrets, activeRaw, hotspotUsers, hotspotActiveRaw] = await Promise.all([
            conn.write('/ppp/secret/print', ['=.proplist=.id,name,password,profile,comment']),
            conn.write('/ppp/active/print', ['=.proplist=name,address,uptime']),
            conn.write('/ip/hotspot/user/print', ['=.proplist=.id,name,password,profile,comment']),
            conn.write('/ip/hotspot/active/print', ['=.proplist=user,uptime,bytes-in,bytes-out'])
        ]);
        const fetchDuration = Date.now() - start;

        const activeMap = new Map();
        activeRaw.forEach(a => activeMap.set(a.name, a));

        const hotspotActiveMap = new Map();
        hotspotActiveRaw.forEach(a => hotspotActiveMap.set(a.user, a));

        const dbStart = Date.now();
        await dbTransaction(async ({ run }) => {
            // Clear and Update PPPoE
            await run('DELETE FROM mikrotik_users_cache');
            const pppChunkSize = 100;
            for (let i = 0; i < secrets.length; i += pppChunkSize) {
                const chunk = secrets.slice(i, i + pppChunkSize);
                const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)').join(',');
                const params = [];
                chunk.forEach(s => {
                    const active = activeMap.get(s.name);
                    params.push(s.name, s.password || '', s.profile || 'default', s.comment || '', active ? 1 : 0, active ? active.uptime : null, null, active ? active.address : null);
                });
                await run(`INSERT INTO mikrotik_users_cache (name, password, profile, comment, active, uptime, last_logged_out, remote_address, updated_at) VALUES ${placeholders}`, params);
            }

            // Clear and Update Hotspot
            await run('DELETE FROM hotspot_users_cache');
            const hsChunkSize = 100;
            for (let i = 0; i < hotspotUsers.length; i += hsChunkSize) {
                const chunk = hotspotUsers.slice(i, i + hsChunkSize);
                const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)').join(',');
                const params = [];
                chunk.forEach(u => {
                    const active = hotspotActiveMap.get(u.name);
                    params.push(u.name, u.password || '', u.profile || 'default', u.comment || '', active ? 1 : 0, active ? active.uptime : null, active ? (active['bytes-in'] || '0') : '0', active ? (active['bytes-out'] || '0') : '0');
                });
                await run(`INSERT INTO hotspot_users_cache (name, password, profile, comment, active, uptime, bytes_in, bytes_out, updated_at) VALUES ${placeholders}`, params);
            }
        });

        this.lastFullSync = Date.now();
        this.pppLastCount = secrets.length;
        this.hsLastCount = hotspotUsers.length;

        logger.info(`[MIRROR] FULL Sync complete: Total=${Date.now() - start}ms (Fetch=${fetchDuration}ms, DB=${Date.now() - dbStart}ms). PPPoE=${secrets.length}, Hotspot=${hotspotUsers.length}`);
    }

    /**
     * Fast synchronization of session status only
     */
    async fastSync(conn) {
        const start = Date.now();
        logger.info('[MIRROR] Starting FAST Sync (session status only)...');

        const [pppActive, hsActive] = await Promise.all([
            conn.write('/ppp/active/print', ['=.proplist=name,address,uptime']),
            conn.write('/ip/hotspot/active/print', ['=.proplist=user,uptime,bytes-in,bytes-out'])
        ]);
        const fetchDuration = Date.now() - start;

        const dbStart = Date.now();
        await dbTransaction(async ({ run }) => {
            // 1. Reset all active statuses
            await run('UPDATE mikrotik_users_cache SET active = 0, uptime = NULL, remote_address = NULL');
            await run('UPDATE hotspot_users_cache SET active = 0, uptime = NULL, bytes_in = "0", bytes_out = "0"');

            // 2. Batch update active PPPoE sessions
            for (const active of pppActive) {
                await run('UPDATE mikrotik_users_cache SET active = 1, uptime = ?, remote_address = ?, updated_at = CURRENT_TIMESTAMP WHERE name = ?', [active.uptime, active.address, active.name]);
            }

            // 3. Batch update active Hotspot sessions
            for (const active of hsActive) {
                await run('UPDATE hotspot_users_cache SET active = 1, uptime = ?, bytes_in = ?, bytes_out = ?, updated_at = CURRENT_TIMESTAMP WHERE name = ?', [active.uptime, active['bytes-in'] || '0', active['bytes-out'] || '0', active.user]);
            }
        });

        logger.info(`[MIRROR] FAST Sync complete: Total=${Date.now() - start}ms (Fetch=${fetchDuration}ms, DB=${Date.now() - dbStart}ms). Active: PPPoE=${pppActive.length}, Hotspot=${hsActive.length}`);
    }

    /**
     * Get paginated PPPoE users from local cache
     */
    async getPaginatedUsers({ start = 0, length = 10, search = '', draw = 0 }) {
        try {
            let sql = 'SELECT * FROM mikrotik_users_cache';
            const params = [];

            if (search) {
                sql += ' WHERE name LIKE ? OR comment LIKE ? OR profile LIKE ?';
                const searchParam = `%${search}%`;
                params.push(searchParam, searchParam, searchParam);
            }

            // Get TOTAL count (regardless of search)
            const absoluteCountRes = await dbGet(`SELECT COUNT(*) as count FROM mikrotik_users_cache`);
            const recordsTotal = absoluteCountRes.count;

            // Get FILTERED count
            const filteredCountSql = search ? `SELECT COUNT(*) as count FROM mikrotik_users_cache WHERE name LIKE ? OR comment LIKE ? OR profile LIKE ?` : `SELECT COUNT(*) as count FROM mikrotik_users_cache`;
            const filteredParams = search ? [`%${search}%`, `%${search}%`, `%${search}%`] : [];
            const filteredCountRes = await dbGet(filteredCountSql, filteredParams);
            const recordsFiltered = filteredCountRes.count;

            // Get paginated data
            sql += ' ORDER BY active DESC, name ASC LIMIT ? OFFSET ?';
            params.push(parseInt(length), parseInt(start));

            const rows = await dbAll(sql, params);

            return {
                draw: parseInt(draw),
                recordsTotal: recordsTotal,
                recordsFiltered: recordsFiltered,
                data: rows.map(r => ({
                    id: r.name,
                    name: r.name,
                    password: r.password,
                    profile: r.profile,
                    comment: r.comment,
                    active: r.active === 1,
                    uptime: r.uptime,
                    address: r.remote_address
                }))
            };
        } catch (error) {
            logger.error(`[MIRROR] PPPoE Pagination Error: ${error.message}`);
            return { draw: 0, recordsTotal: 0, recordsFiltered: 0, data: [] };
        }
    }

    /**
     * Get paginated Hotspot users from local cache
     */
    async getPaginatedHotspotUsers({ start = 0, length = 10, search = '', draw = 0 }) {
        try {
            let sql = 'SELECT * FROM hotspot_users_cache';
            const params = [];

            if (search) {
                sql += ' WHERE name LIKE ? OR comment LIKE ? OR profile LIKE ?';
                const searchParam = `%${search}%`;
                params.push(searchParam, searchParam, searchParam);
            }

            // Get TOTAL count (regardless of search)
            const absoluteCountRes = await dbGet(`SELECT COUNT(*) as count FROM hotspot_users_cache`);
            const recordsTotal = absoluteCountRes.count;

            // Get FILTERED count
            const filteredCountSql = search ? `SELECT COUNT(*) as count FROM hotspot_users_cache WHERE name LIKE ? OR comment LIKE ? OR profile LIKE ?` : `SELECT COUNT(*) as count FROM hotspot_users_cache`;
            const filteredParams = search ? [`%${search}%`, `%${search}%`, `%${search}%`] : [];
            const filteredCountRes = await dbGet(filteredCountSql, filteredParams);
            const recordsFiltered = filteredCountRes.count;

            // Get paginated data
            sql += ' ORDER BY active DESC, name ASC LIMIT ? OFFSET ?';
            params.push(parseInt(length), parseInt(start));

            const rows = await dbAll(sql, params);

            return {
                draw: parseInt(draw),
                recordsTotal: recordsTotal,
                recordsFiltered: recordsFiltered,
                data: rows.map(r => ({
                    id: r.name,
                    name: r.name,
                    password: r.password,
                    profile: r.profile,
                    comment: r.comment,
                    active: r.active === 1,
                    uptime: r.uptime,
                    bytes_in: r.bytes_in,
                    bytes_out: r.bytes_out
                }))
            };
        } catch (error) {
            logger.error(`[MIRROR] Hotspot Pagination Error: ${error.message}`);
            return { draw: 0, recordsTotal: 0, recordsFiltered: 0, data: [] };
        }
    }
}

module.exports = new MikrotikMirrorService();
