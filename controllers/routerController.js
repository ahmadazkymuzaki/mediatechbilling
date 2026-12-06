const { dbAll, dbGet, dbRun } = require('../services/dbService');
const RouterOS = require('node-routeros').RouterOSAPI;
const logger = require('../config/logger');
const { getSetting, parseStrictBoolean } = require('../config/settingsManager');
const { MikrotikRestClient } = require('../config/mikrotik');

/**
 * Router Controller
 * Manages MikroTik router configurations and connectivity
 */
class RouterController {
    /**
     * Get all routers
     */
    async getRouters(req, res) {
        try {
            const routers = await dbAll('SELECT * FROM routers ORDER BY name ASC');
            const { getSetting, parseStrictBoolean } = require('../config/settingsManager');
            const user_auth_mode = getSetting('user_auth_mode', 'mikrotik');

            res.render('admin/routers/index', {
                title: 'Manajemen Router MikroTik',
                routers,
                user: req.user,
                page: 'routers',
                user_auth_mode,
                success: req.query.success,
                error: req.query.error,
                failed_id: req.query.failed_id
            });
        } catch (error) {
            logger.error('Error fetching routers:', error);
            res.status(500).send('Internal Server Error');
        }
    }

    /**
     * Save global router/auth settings
     */
    async saveSettings(req, res) {
        try {
            const { user_auth_mode } = req.body;
            if (user_auth_mode && ['mikrotik', 'mikrotik_rest', 'radius'].includes(user_auth_mode)) {
                const { setSetting, clearSettingsCache } = require('../config/settingsManager');
                setSetting('user_auth_mode', user_auth_mode);
                clearSettingsCache();
                return res.json({ success: true, message: 'Mode autentikasi global berhasil diperbarui.' });
            }
            return res.status(400).json({ success: false, message: 'Mode autentikasi tidak valid.' });
        } catch (error) {
            logger.error('Error saving router settings:', error);
            res.status(500).json({ success: false, message: error.message });
        }
    }

    /**
     * Add a new router
     */
    async addRouter(req, res) {
        try {
            const { name, ip_address, api_port, username, password, description, is_active, auth_mode } = req.body;
            
            await dbRun(
                `INSERT INTO routers (name, ip_address, api_port, username, password, description, is_active, auth_mode) 
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [name, ip_address, api_port || 8728, username, password, description, parseStrictBoolean(is_active, false) ? 1 : 0, auth_mode || 'mikrotik']
            );

            res.redirect('/admin/routers?success=' + encodeURIComponent('Router berhasil ditambahkan'));
        } catch (error) {
            logger.error('Error adding router:', error);
            res.redirect('/admin/routers?error=' + encodeURIComponent('Gagal menambah router: ' + error.message));
        }
    }

    /**
     * Edit an existing router
     */
    async editRouter(req, res) {
        try {
            const { id } = req.params;
            const { name, ip_address, api_port, username, password, description, is_active, auth_mode } = req.body;

            await dbRun(
                `UPDATE routers SET 
                    name = ?, 
                    ip_address = ?, 
                    api_port = ?, 
                    username = ?, 
                    password = ?, 
                    description = ?, 
                    is_active = ?,
                    auth_mode = ?,
                    updated_at = CURRENT_TIMESTAMP
                 WHERE id = ?`,
                [name, ip_address, api_port, username, password, description, parseStrictBoolean(is_active, false) ? 1 : 0, auth_mode || 'mikrotik', id]
            );

            res.redirect('/admin/routers?success=' + encodeURIComponent('Router berhasil diperbarui'));
        } catch (error) {
            logger.error('Error editing router:', error);
            res.redirect('/admin/routers?error=' + encodeURIComponent('Gagal memperbarui router: ' + error.message));
        }
    }

    /**
     * Delete a router
     */
    async deleteRouter(req, res) {
        try {
            const { id } = req.params;
            const force = req.query.force === 'true' || req.body.force === 'true';

            if (!force) {
                // Check if any customers are using this router
                const customerCount = await dbGet('SELECT COUNT(*) as count FROM customers WHERE router_id = ?', [id]);
                if (customerCount.count > 0) {
                    return res.redirect(`/admin/routers?error=${encodeURIComponent(`Gagal menghapus: Masih ada ${customerCount.count} pelanggan yang terhubung ke router ini.`)}&failed_id=${id}`);
                }

                // Check if any packages are using this router
                const packageCount = await dbGet('SELECT COUNT(*) as count FROM packages WHERE router_id = ?', [id]);
                if (packageCount.count > 0) {
                    return res.redirect(`/admin/routers?error=${encodeURIComponent(`Gagal menghapus: Masih ada ${packageCount.count} paket layanan yang terhubung ke router ini.`)}&failed_id=${id}`);
                }
            } else {
                // Handle dependencies manually for older DB schemas without ON DELETE SET NULL
                logger.info(`Force deleting router ID ${id}. Nullifying dependencies...`);
                await dbRun('UPDATE customers SET router_id = NULL WHERE router_id = ?', [id]);
                await dbRun('UPDATE packages SET router_id = NULL WHERE router_id = ?', [id]);
            }

            await dbRun('DELETE FROM routers WHERE id = ?', [id]);
            res.redirect('/admin/routers?success=' + encodeURIComponent('Router berhasil dihapus' + (force ? ' beserta pelepasan data terkait' : '')));
        } catch (error) {
            logger.error('Error deleting router:', error);
            let msg = error.message;
            if (msg.includes('FOREIGN KEY constraint failed')) {
                msg = 'Gagal menghapus router karena masih ada data lain (seperti pelanggan atau paket) yang bergantung pada router ini. Gunakan fitur "Hapus Paksa" jika Anda yakin.';
            }
            res.redirect(`/admin/routers?error=${encodeURIComponent('Gagal menghapus router: ' + msg)}&failed_id=${req.params.id}`);
        }
    }

    /**
     * Test connection to a router
     */
    async testConnection(req, res) {
        let conn;
        try {
            const { host, port, user, password, auth_mode } = req.body;
            const mode = auth_mode || getSetting('user_auth_mode', 'mikrotik');
            const targetPort = parseInt(port);

            // Jika port yang dimasukkan adalah port HTTP/HTTPS standar, atau jika user_auth_mode diset ke REST API
            if (mode === 'mikrotik_rest' || targetPort === 80 || targetPort === 443 || targetPort === 8080 || targetPort === 8443) {
                logger.info(`Testing router connection via REST API to ${host}:${targetPort}`);
                const restClient = new MikrotikRestClient({
                    host,
                    port: targetPort,
                    user,
                    password,
                    timeout: 10000
                });
                await restClient.connect();
                return res.json({ success: true, message: 'Koneksi Berhasil! (REST API)' });
            }

            logger.info(`Testing router connection via API Binary to ${host}:${targetPort || 8728}`);
            conn = new RouterOS({
                host,
                port: targetPort || 8728,
                user,
                password,
                timeout: 10 // Increased to 10 seconds for better stability
            });

            await conn.connect();
            await conn.write('/system/identity/print');
            await conn.close();

            res.json({ success: true, message: 'Koneksi Berhasil!' });
        } catch (error) {
            if (conn) {
                try { await conn.close(); } catch (_) {}
            }
            logger.error('Router test connection failed:', error);
            res.json({ success: false, message: 'Koneksi Gagal: ' + error.message });
        }
    }

    /**
     * Check router status by ID
     */
    async checkRouterStatus(req, res) {
        let conn;
        try {
            const { id } = req.params;
            const routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [id]);
            if (!routerConfig) {
                return res.status(404).json({ success: false, message: 'Router tidak ditemukan' });
            }

            const host = routerConfig.ip_address;
            const port = parseInt(routerConfig.api_port);
            const user = routerConfig.username;
            const password = routerConfig.password;
            const mode = routerConfig.auth_mode || 'mikrotik';

            if (mode === 'mikrotik_rest' || port === 80 || port === 443 || port === 8080 || port === 8443) {
                logger.info(`Testing status check via REST API to ${host}:${port}`);
                const restClient = new MikrotikRestClient({
                    host,
                    port,
                    user,
                    password,
                    timeout: 5000
                });
                await restClient.connect();
                return res.json({ success: true, message: 'Koneksi REST API Berhasil' });
            }

            conn = new RouterOS({
                host,
                port: port || 8728,
                user,
                password,
                timeout: 5
            });

            await conn.connect();
            await conn.write('/system/identity/print');
            await conn.close();

            res.json({ success: true, message: 'Koneksi API Binary Berhasil' });
        } catch (error) {
            if (conn) {
                try { await conn.close(); } catch (_) {}
            }
            logger.error(`Router status check failed for ID ${req.params.id}:`, error);
            res.json({ success: false, message: error.message });
        }
    }
}

module.exports = new RouterController();
