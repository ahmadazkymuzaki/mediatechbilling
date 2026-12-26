// Modul untuk koneksi dan operasi Mikrotik
const { RouterOSAPI } = require('node-routeros');
const logger = require('./logger');
const { getSetting } = require('./settingsManager');
const { dbAll, dbGet } = require('../services/dbService');
const mysql = require('mysql2/promise');
const fs = require('fs');
const path = require('path');
const cacheManager = require('./cacheManager');
const axios = require('axios');
const http = require('http');
const https = require('https');
const EventEmitter = require('events');
const auditService = require('../services/auditService');

let sock = null;
let mikrotikConnection = null;
let connectingPromise = null;
let monitorInterval = null;
let lastFailedConnect = 0; // Timestamp of last failed connection attempt
const CONNECT_COOLDOWN = 10000; // 10 seconds cooldown
const routerConnections = new Map(); // Cache for multiple router connections
const routerConnectingPromises = new Map(); // Cache for pending connection promises
const lastAliveCheck = new Map(); // Timestamp terakhir health check per router
const ALIVE_CHECK_INTERVAL = 30000; // Min interval antar health check (30 detik)

/**
 * Validasi apakah koneksi MikroTik masih hidup dengan mengirim command ringan.
 * Menggunakan cache interval agar tidak terlalu sering mengirim probe.
 * @param {object} conn - Objek koneksi RouterOSAPI
 * @param {string|number|null} routerId - ID router ('default' untuk router utama)
 * @returns {Promise<boolean>} - true jika koneksi masih hidup
 */
async function isConnectionAlive(conn, routerId = 'default') {
    if (!conn) return false;
    // Stateless RouterOS v7 REST client (HTTP keep-alive pool) has no zombie TCP socket to probe
    if (conn.isRestClient) return true;

    // Rate-limit health check: jangan probe lebih dari sekali per ALIVE_CHECK_INTERVAL
    const cacheKey = `alive:${routerId}`;
    const lastCheck = lastAliveCheck.get(cacheKey);
    if (lastCheck && (Date.now() - lastCheck) < ALIVE_CHECK_INTERVAL) {
        return true; // Dianggap masih hidup berdasarkan probe terakhir
    }

    try {
        // Gunakan command paling ringan sebagai health probe (6s timeout for 2000+ user routers)
        await Promise.race([
            conn.write('/system/identity/print'),
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Health check timeout')), 6000)
            )
        ]);
        lastAliveCheck.set(cacheKey, Date.now());
        return true;
    } catch (err) {
        logger.warn(`[MikroTik] Health check gagal untuk router '${routerId}': ${err.message}. Koneksi akan di-reset.`);
        lastAliveCheck.delete(cacheKey);
        // Invalidate koneksi yang bermasalah
        if (routerId === 'default') {
            mikrotikConnection = null;
        } else {
            routerConnections.delete(routerId);
        }
        return false;
    }
}

// Fungsi untuk set instance sock
function setSock(sockInstance) {
    sock = sockInstance;
}

// Fungsi untuk koneksi ke Mikrotik
async function connectToMikrotik(routerConfig = null) {
    try {
        // Dapatkan konfigurasi Mikrotik
        const host = routerConfig ? routerConfig.ip_address : getSetting('mikrotik_host', '192.168.8.1');
        const port = routerConfig ? parseInt(routerConfig.api_port) : parseInt(getSetting('mikrotik_port', '8728'));
        const user = routerConfig ? routerConfig.username : getSetting('mikrotik_user', 'admin');
        const password = routerConfig ? routerConfig.password : getSetting('mikrotik_password', 'admin');
        const routerName = routerConfig ? routerConfig.name : 'Default';

        if (!host || !user || !password) {
            logger.error(`Mikrotik configuration for ${routerName} is incomplete`);
            return null;
        }

        // Buat koneksi ke Mikrotik
        const mode = routerConfig ? (routerConfig.auth_mode || 'mikrotik') : getSetting('user_auth_mode', 'mikrotik');
        let conn;
        if (mode === 'mikrotik_rest') {
            conn = new MikrotikRestClient({
                host,
                port,
                user,
                password,
                timeout: 12000,
                bulkTimeout: 25000
            });
        } else {
            conn = new RouterOSAPI({
                host,
                port,
                user,
                password,
                keepalive: true,
                timeout: 15000 // 15s timeout for 2000+ user routers
            });
        }

        // Tangkap error secara asinkron agar Node.js tidak crash (Unhandled 'error' event)
        conn.on('error', (err) => {
            logger.error(`Mikrotik Connection Error (${routerName}) asynchronously: ${err.message}`);
            auditService.logSystemEvent({
                service: 'MIKROTIK_API',
                category: 'NETWORK',
                event: 'MIKROTIK_ASYNC_ERROR',
                severity: 'ERROR',
                errorCode: err?.code || 'MIKROTIK_ERR',
                status: 'FAILED',
                message: `MikroTik connection error (${routerName}): ${err.message}`,
                stackTrace: err,
                metadata: { routerName, host, port }
            }).catch(() => {});
            // If connection fails, force restart on next request
            if (!routerConfig) {
                mikrotikConnection = null;
            } else {
                routerConnections.delete(routerConfig.id);
            }
        });

        // Connect ke Mikrotik
        const connectStartedAt = Date.now();
        let connectTimer;
        try {
            await Promise.race([
                conn.connect(),
                new Promise((_, reject) => {
                    connectTimer = setTimeout(() => reject(new Error('MikroTik connect timeout (12s)')), 12000);
                })
            ]);
        } catch (connErr) {
            try { if (typeof conn.close === 'function') conn.close().catch(() => {}); } catch (_) {}
            throw connErr;
        } finally {
            clearTimeout(connectTimer);
        }
        logger.info(`Connected to Mikrotik at ${host}:${port}`);
        auditService.logSystemEvent({
            service: 'MIKROTIK_API',
            category: 'NETWORK',
            event: 'MIKROTIK_CONNECTED',
            severity: 'INFO',
            status: 'OK',
            durationMs: Date.now() - connectStartedAt,
            message: `Terhubung ke router MikroTik ${routerName || host} (${host}:${port})`
        }).catch(() => {});

        // Queue/Mutex Mechanism for stateful RouterOSAPI (port 8728) to prevent RosException: UNKNOWNREPLY (!empty).
        // RouterOS v7 REST API (`isRestClient`) is stateless HTTP keep-alive and supports concurrent requests without blocking!
        if (!conn.isRestClient) {
            const originalWrite = conn.write;
            let commandQueue = Promise.resolve();
            const capturedRouterId = routerConfig ? routerConfig.id : null;
            
            conn.write = function (...args) {
                const commandName = args[0];
                const result = commandQueue.then(async () => {
                    await new Promise(resolve => setTimeout(resolve, 15));
                    try {
                        logger.debug(`MikroTik EXEC: ${commandName}`);
                        const response = await originalWrite.apply(conn, args);
                        logger.debug(`MikroTik DONE: ${commandName}`);
                        return response;
                    } catch (err) {
                        logger.warn(`MikroTik command "${commandName}" gagal: ${err.message}. Koneksi router '${capturedRouterId || 'default'}' akan di-reset.`);
                        if (capturedRouterId) {
                            routerConnections.delete(capturedRouterId);
                            lastAliveCheck.delete(`alive:${capturedRouterId}`);
                        } else {
                            mikrotikConnection = null;
                            lastAliveCheck.delete('alive:default');
                        }
                        throw err;
                    }
                });
                commandQueue = result.catch(() => { });
                return result;
            };
        }

        // Set global connection
        if (!routerConfig) {
            mikrotikConnection = conn;
        } else {
            routerConnections.set(routerConfig.id, conn);
        }

        return conn;
    } catch (error) {
        logger.error(`Error connecting to Mikrotik ${routerConfig ? routerConfig.name : 'Default'}: ${error.message}`);
        auditService.logSystemEvent({
            service: 'MIKROTIK_API',
            category: 'NETWORK',
            event: /timeout/i.test(String(error.message)) ? 'MIKROTIK_TIMEOUT' : 'MIKROTIK_CONNECT_FAILED',
            severity: 'ERROR',
            errorCode: error?.code || 'MIKROTIK_CONN_ERR',
            status: /timeout/i.test(String(error.message)) ? 'TIMEOUT' : 'FAILED',
            message: `Gagal koneksi MikroTik ${routerConfig ? routerConfig.name : 'Default'}: ${error.message}`,
            stackTrace: error
        }).catch(() => {});
        if (!routerConfig) mikrotikConnection = null;
        else routerConnections.delete(routerConfig.id);
        return null;
    }
}

// Fungsi untuk mendapatkan koneksi Mikrotik
async function getMikrotikConnection(routerConfig = null) {
    // 1. Multi-Router Logic
    if (routerConfig && routerConfig.id) {
        if (routerConnections.has(routerConfig.id)) {
            const existingConn = routerConnections.get(routerConfig.id);
            // Layer 1b Fix: Validasi koneksi sebelum return — cegah zombie connection
            if (await isConnectionAlive(existingConn, routerConfig.id)) {
                return existingConn;
            }
            // Koneksi zombie — hapus dan lanjut reconnect di bawah
            logger.warn(`[MikroTik] Koneksi zombie terdeteksi untuk router '${routerConfig.name}', melakukan reconnect...`);
            routerConnections.delete(routerConfig.id);
        }

        // Handle concurrent connection requests for the same router
        if (routerConnectingPromises.has(routerConfig.id)) {
            return await routerConnectingPromises.get(routerConfig.id);
        }

        const promise = connectToMikrotik(routerConfig);
        routerConnectingPromises.set(routerConfig.id, promise);
        
        try {
            const conn = await promise;
            return conn;
        } finally {
            routerConnectingPromises.delete(routerConfig.id);
        }
    }

    // 2. Legacy/Default Router Logic
    if (mikrotikConnection) {
        // Layer 1b Fix: Validasi koneksi default sebelum return — cegah zombie connection
        if (await isConnectionAlive(mikrotikConnection, 'default')) {
            return mikrotikConnection;
        }
        // Koneksi zombie — null-kan dan lanjut reconnect
        logger.warn('[MikroTik] Koneksi zombie terdeteksi untuk router default, melakukan reconnect...');
        mikrotikConnection = null;
    }

    // Check cooldown to prevent hammering an offline/slow API
    const now = Date.now();
    if (lastFailedConnect > 0 && (now - lastFailedConnect) < CONNECT_COOLDOWN) {
        logger.debug(`Mikrotik Connection is in cooldown (${Math.round((CONNECT_COOLDOWN - (now - lastFailedConnect)) / 1000)}s left)`);
        return null;
    }
    
    // If already connecting, wait for that promise
    if (connectingPromise) {
        return await connectingPromise;
    }
    
    // Create a new connecting promise
    connectingPromise = connectToMikrotik();
    try {
        const conn = await connectingPromise;
        if (!conn) {
            lastFailedConnect = Date.now();
        } else {
            lastFailedConnect = 0; // Reset on success
        }
        return conn;
    } catch (err) {
        lastFailedConnect = Date.now();
        throw err;
    } finally {
        connectingPromise = null;
    }
}

// ============================================================
// MIKROTIK REST API CLIENT (RouterOS v7+)
// ============================================================

function parseRosArgs(path, args = []) {
    let method = 'GET';
    const body = {};
    const params = new URLSearchParams();
    const query = [];
    let countOnly = false;

    // Standardize path (remove leading slash if present)
    let cleanPath = path.startsWith('/') ? path.slice(1) : path;
    
    // Deteksi command action di bagian akhir path (print, add, set, remove, dll)
    let action = '';
    const parts = cleanPath.split('/');
    if (parts.length > 0) {
        const lastPart = parts[parts.length - 1];
        if (['print', 'add', 'set', 'remove', 'enable', 'disable'].includes(lastPart)) {
            action = lastPart;
            parts.pop();
        }
    }
    cleanPath = parts.join('/');

    let idValue = null;
    for (const arg of args) {
        if (typeof arg !== 'string') continue;
        
        if (arg.startsWith('?')) {
            // Filter query, e.g. "?name=john"
            query.push(arg.slice(1));
        } else if (arg.startsWith('=.proplist=')) {
            // Proplist, e.g. "=.proplist=.id,name"
            const props = arg.slice(11).split(',');
            params.append('.proplist', props.join(','));
        } else if (arg === '=count-only=') {
            countOnly = true;
        } else if (arg.startsWith('=')) {
            // Parameter, e.g. "=name=john" or "=.id=*1"
            const index = arg.indexOf('=', 1);
            if (index !== -1) {
                const key = arg.slice(1, index);
                const val = arg.slice(index + 1);
                if (key === '.id' || key === 'id') {
                    idValue = val;
                } else {
                    body[key] = val;
                }
            } else {
                const key = arg.slice(1);
                body[key] = '';
            }
        }
    }

    let restPath = '/rest/' + cleanPath;

    // Tentukan HTTP Method berdasarkan aksi
    if (action === 'print' || action === '') {
        method = 'GET';
        if (query.length > 0) {
            for (const q of query) {
                if (q.includes('=')) {
                    const [k, v] = q.split('=');
                    params.append(k, v);
                } else {
                    // Jika query filter tanpa '=', e.g. "?active"
                    params.append(q, '');
                }
            }
        }
    } else if (action === 'add') {
        method = 'PUT';
    } else if (action === 'set') {
        method = 'PATCH';
        if (idValue) {
            restPath += '/' + idValue;
        }
    } else if (action === 'remove') {
        method = 'DELETE';
        if (idValue) {
            restPath += '/' + idValue;
        }
    } else {
        // Default fallback untuk action lain (seperti reboot, ping)
        method = 'POST';
    }

    // Append query params ke path jika method-nya GET
    const queryString = params.toString();
    if (queryString && method === 'GET') {
        restPath += '?' + queryString;
    }

    return {
        method,
        path: restPath,
        body: (method === 'GET' || method === 'DELETE') ? undefined : body,
        countOnly
    };
}

class MikrotikRestClient extends EventEmitter {
    constructor({ host, port, user, password, timeout = 12000, bulkTimeout = 25000 }) {
        super();
        this.isRestClient = true;
        this.host = host;
        this.port = port || 443;
        this.user = user;
        this.password = password;
        this.timeout = timeout;
        this.bulkTimeout = bulkTimeout;
        
        // Determine protocol based on port: https only for standard SSL ports, http for others
        const isHttps = this.port === 443 || this.port === 8443 || this.port === 4433;
        this.protocol = isHttps ? 'https' : 'http';
        
        // Persistent HTTP/HTTPS keep-alive pool avoids repeated TCP/TLS handshakes under 2000+ user load
        const auth = Buffer.from(`${this.user}:${this.password}`).toString('base64');
        this.client = axios.create({
            baseURL: `${this.protocol}://${this.host}:${this.port}`,
            timeout: this.timeout,
            headers: {
                'Authorization': `Basic ${auth}`,
                'Content-Type': 'application/json'
            },
            httpAgent: new http.Agent({
                keepAlive: true,
                maxSockets: 12,
                keepAliveMsecs: 30000
            }),
            httpsAgent: new https.Agent({
                keepAlive: true,
                maxSockets: 12,
                keepAliveMsecs: 30000,
                rejectUnauthorized: false // Ignore self-signed cert warnings
            })
        });
    }

    async connect() {
        // Simple ping / system resource check to verify connection
        try {
            await this.write('/system/identity/print');
            return true;
        } catch (err) {
            throw new Error(`REST API connection test failed: ${err.message}`);
        }
    }

    _resolveRequestTimeout(path, args = []) {
        const p = String(path || '').toLowerCase();
        const hasSpecificFilter = Array.isArray(args) && args.some(a => typeof a === 'string' && a.startsWith('?'));
        if (p.endsWith('/print') && !hasSpecificFilter && (p.includes('/ppp/') || p.includes('/hotspot/') || p.includes('/queue/') || p.includes('/ip/arp'))) {
            return this.bulkTimeout;
        }
        return this.timeout;
    }

    _isTransientNetError(err) {
        if (!err || err.response) return false;
        const code = String(err.code || '').toUpperCase();
        const msg = String(err.message || '').toLowerCase();
        return ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'EAI_AGAIN'].includes(code)
            || msg.includes('timeout')
            || msg.includes('socket hang up');
    }

    async write(path, args = []) {
        const parsed = parseRosArgs(path, args);
        const reqTimeout = this._resolveRequestTimeout(path, args);
        const isReadOnly = String(path || '').toLowerCase().endsWith('/print');
        const maxAttempts = isReadOnly ? 3 : 1;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                logger.debug(`[MikroTik REST] ${parsed.method} ${parsed.path} (timeout=${reqTimeout}ms, try=${attempt}) | Body: ${JSON.stringify(parsed.body)}`);
                const response = await this.client.request({
                    method: parsed.method,
                    url: parsed.path,
                    data: parsed.body,
                    timeout: reqTimeout
                });
                
                let data = response.data;
                
                // Format response to match RouterOSAPI format (always array of objects for prints/queries)
                if (parsed.countOnly) {
                    const len = Array.isArray(data) ? data.length : (data ? 1 : 0);
                    return [{ ret: String(len), count: String(len) }];
                }

                if (!data) {
                    return [];
                }

                if (Array.isArray(data)) {
                    return data;
                }

                // If it's a single object (e.g. returned from set or add), wrap it in an array
                return [data];
            } catch (err) {
                // Self-healing fallback: Check if this is an SSL protocol error (EPROTO / packet length too long) and we are using HTTPS
                const isSslError = err.code === 'EPROTO' || (err.message && (
                    err.message.includes('EPROTO') || 
                    err.message.includes('packet length too long') || 
                    err.message.includes('WRONG_VERSION_NUMBER') ||
                    err.message.includes('SSL routines')
                ));
                
                if (this.protocol === 'https' && isSslError) {
                    logger.warn(`[MikroTik REST] SSL protocol error detected on ${this.host}:${this.port}. Retrying connection using HTTP...`);
                    this.protocol = 'http';
                    this.client.defaults.baseURL = `http://${this.host}:${this.port}`;
                    
                    try {
                        logger.debug(`[MikroTik REST Retry] ${parsed.method} ${parsed.path} | Body: ${JSON.stringify(parsed.body)}`);
                        const response = await this.client.request({
                            method: parsed.method,
                            url: parsed.path,
                            data: parsed.body,
                            timeout: reqTimeout
                        });
                        
                        let data = response.data;
                        if (parsed.countOnly) {
                            const len = Array.isArray(data) ? data.length : (data ? 1 : 0);
                            return [{ ret: String(len), count: String(len) }];
                        }
                        if (!data) return [];
                        if (Array.isArray(data)) return data;
                        return [data];
                    } catch (retryErr) {
                        err = retryErr; // If retry also fails, throw retry error
                    }
                }

                if (attempt < maxAttempts && this._isTransientNetError(err)) {
                    const backoffMs = attempt * 700;
                    logger.warn(`[MikroTik REST] Transient error on "${path}" (try ${attempt}/${maxAttempts}): ${err.message}. Retrying in ${backoffMs}ms...`);
                    await new Promise(r => setTimeout(r, backoffMs));
                    continue;
                }

                let errorMsg = err.message;
                if (err.response && err.response.data) {
                    const detail = typeof err.response.data === 'object' ? JSON.stringify(err.response.data) : err.response.data;
                    errorMsg = `HTTP ${err.response.status}: ${detail}`;
                }
                logger.error(`[MikroTik REST] Command "${path}" failed: ${errorMsg}`);
                throw new Error(errorMsg);
            }
        }
    }
}

// ============================================================
// RADIUS — MySQL Connection Pool (lebih stabil dari createConnection)
// Pool di-reuse antar request, tidak perlu buka-tutup koneksi tiap operasi
// ============================================================
let radiusPool = null;

/**
 * Dapatkan RADIUS connection pool (lazy init).
 * Pool dibuat sekali, di-reuse selama aplikasi berjalan.
 * @returns {import('mysql2/promise').Pool}
 */
function getRadiusPool() {
    if (radiusPool) return radiusPool;
    const host = getSetting('radius_host', 'localhost');
    const user = getSetting('radius_user', 'radius');
    const password = getSetting('radius_password', 'radius');
    const database = getSetting('radius_database', 'radius');
    const port = parseInt(getSetting('radius_port', '3306'));

    radiusPool = mysql.createPool({
        host, user, password, database, port,
        connectionLimit: 10,      // max 10 koneksi paralel ke DB RADIUS
        waitForConnections: true,
        queueLimit: 0,            // antrian unlimited
        enableKeepAlive: true,    // cegah idle timeout
        keepAliveInitialDelay: 0
    });

    logger.info(`[RADIUS] Connection pool initialized → ${host}:${port}/${database}`);
    return radiusPool;
}

/**
 * Invalidate pool (dipanggil ketika setting RADIUS berubah).
 */
function resetRadiusPool() {
    if (radiusPool) {
        radiusPool.end().catch(() => {});
        radiusPool = null;
        logger.info('[RADIUS] Connection pool di-reset karena config berubah');
    }
}

// Legacy wrapper — dipakai oleh fungsi-fungsi lama yang belum di-update
async function getRadiusConnection() {
    return getRadiusPool();
}

// ============================================================
// RADIUS — Operasi CRUD User PPPoE
// ============================================================

/**
 * Ambil semua user PPPoE dari RADIUS (radcheck).
 * @returns {Array} [{name, password}]
 */
async function getPPPoEUsersRadius() {
    const pool = getRadiusPool();
    const [rows] = await pool.execute(
        "SELECT username, value as password FROM radcheck WHERE attribute='Cleartext-Password'"
    );
    return rows.map(row => ({ name: row.username, password: row.password }));
}

/**
 * Tambah user PPPoE baru ke RADIUS.
 * Menyimpan: password di radcheck, grup di radusergroup.
 * @param {object} param0 - {username, password, profile, comment}
 */
async function addPPPoEUserRadius({ username, password, profile = 'default', comment = '' }) {
    const pool = getRadiusPool();
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();

        // 1. Hapus entry lama jika ada (upsert)
        await conn.execute("DELETE FROM radcheck WHERE username = ? AND attribute = 'Cleartext-Password'", [username]);
        await conn.execute("DELETE FROM radusergroup WHERE username = ?", [username]);

        // 2. Insert password
        await conn.execute(
            "INSERT INTO radcheck (username, attribute, op, value) VALUES (?, 'Cleartext-Password', ':=', ?)",
            [username, password]
        );

        // 3. Insert group/profile
        if (profile && profile !== '') {
            await conn.execute(
                "INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, 1)",
                [username, profile]
            );
        }

        await conn.commit();
        logger.info(`[RADIUS] User ditambahkan: ${username} (profile: ${profile})`);
        return { success: true };
    } catch (err) {
        await conn.rollback();
        logger.error(`[RADIUS] Gagal tambah user ${username}: ${err.message}`);
        throw err;
    } finally {
        conn.release();
    }
}

/**
 * Edit user PPPoE di RADIUS (update password dan/atau profile).
 * @param {object} param0 - {username, password, profile}
 */
async function editPPPoEUserRadius({ username, password, profile }) {
    const pool = getRadiusPool();
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();

        // Update password jika diberikan
        if (password !== undefined && password !== null && password !== '') {
            const [existing] = await conn.execute(
                "SELECT id FROM radcheck WHERE username = ? AND attribute = 'Cleartext-Password'",
                [username]
            );
            if (existing.length > 0) {
                await conn.execute(
                    "UPDATE radcheck SET value = ? WHERE username = ? AND attribute = 'Cleartext-Password'",
                    [password, username]
                );
            } else {
                await conn.execute(
                    "INSERT INTO radcheck (username, attribute, op, value) VALUES (?, 'Cleartext-Password', ':=', ?)",
                    [username, password]
                );
            }
        }

        // Update group/profile jika diberikan
        if (profile !== undefined && profile !== null && profile !== '') {
            const [existingGroup] = await conn.execute(
                "SELECT id FROM radusergroup WHERE username = ?",
                [username]
            );
            if (existingGroup.length > 0) {
                await conn.execute(
                    "UPDATE radusergroup SET groupname = ? WHERE username = ?",
                    [profile, username]
                );
            } else {
                await conn.execute(
                    "INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, 1)",
                    [username, profile]
                );
            }
        }

        await conn.commit();
        logger.info(`[RADIUS] User diperbarui: ${username}`);
        return { success: true };
    } catch (err) {
        await conn.rollback();
        logger.error(`[RADIUS] Gagal edit user ${username}: ${err.message}`);
        throw err;
    } finally {
        conn.release();
    }
}

/**
 * Hapus user PPPoE dari RADIUS (semua tabel terkait).
 * @param {string} username
 */
async function deletePPPoEUserRadius(username) {
    const pool = getRadiusPool();
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        await conn.execute("DELETE FROM radcheck WHERE username = ?", [username]);
        await conn.execute("DELETE FROM radreply WHERE username = ?", [username]);
        await conn.execute("DELETE FROM radusergroup WHERE username = ?", [username]);
        await conn.commit();
        logger.info(`[RADIUS] User dihapus: ${username}`);
        return { success: true };
    } catch (err) {
        await conn.rollback();
        logger.error(`[RADIUS] Gagal hapus user ${username}: ${err.message}`);
        throw err;
    } finally {
        conn.release();
    }
}

/**
 * Ganti profile/group PPPoE di RADIUS.
 * @param {string} username
 * @param {string} profile - nama group/profile baru
 */
async function setPPPoEProfileRadius(username, profile) {
    const pool = getRadiusPool();
    const [existing] = await pool.execute(
        "SELECT id FROM radusergroup WHERE username = ?", [username]
    );
    if (existing.length > 0) {
        await pool.execute(
            "UPDATE radusergroup SET groupname = ? WHERE username = ?", [profile, username]
        );
    } else {
        await pool.execute(
            "INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, 1)", [username, profile]
        );
    }
    logger.info(`[RADIUS] Profile user ${username} diubah ke: ${profile}`);
    return { success: true };
}

/**
 * Isolir atau aktifkan kembali user PPPoE di RADIUS.
 * Isolir = tambah 'Auth-Type := Reject' di radcheck
 * Aktifkan = hapus entry Reject tersebut
 * @param {string} username
 * @param {boolean} disabled - true = isolir, false = aktifkan
 */
async function setPPPoESecretDisabledRadius(username, disabled) {
    const pool = getRadiusPool();
    if (disabled) {
        // Cek apakah sudah ada entry reject
        const [existing] = await pool.execute(
            "SELECT id FROM radcheck WHERE username = ? AND attribute = 'Auth-Type'", [username]
        );
        if (existing.length === 0) {
            await pool.execute(
                "INSERT INTO radcheck (username, attribute, op, value) VALUES (?, 'Auth-Type', ':=', 'Reject')",
                [username]
            );
        }
        logger.info(`[RADIUS] User di-isolir: ${username}`);
    } else {
        // Hapus entry reject
        await pool.execute(
            "DELETE FROM radcheck WHERE username = ? AND attribute = 'Auth-Type'", [username]
        );
        logger.info(`[RADIUS] User diaktifkan: ${username}`);
    }
    return { success: true };
}

/**
 * Ambil data user PPPoE tertentu dari RADIUS berdasarkan username.
 * @param {string} username
 * @returns {object|null}
 */
async function getPPPoEUserByUsernameRadius(username) {
    const pool = getRadiusPool();
    const [rows] = await pool.execute(
        `SELECT rc.username as name, rc.value as password, rug.groupname as profile,
                (SELECT COUNT(*) FROM radcheck rc2 WHERE rc2.username = rc.username AND rc2.attribute = 'Auth-Type' AND rc2.value = 'Reject') as is_disabled
         FROM radcheck rc
         LEFT JOIN radusergroup rug ON rc.username = rug.username
         WHERE rc.username = ? AND rc.attribute = 'Cleartext-Password'`,
        [username]
    );
    if (!rows || rows.length === 0) return null;
    const row = rows[0];
    return {
        name: row.name,
        password: row.password,
        profile: row.profile || 'default',
        disabled: row.is_disabled > 0 ? 'yes' : 'no'
    };
}

/**
 * Ambil sesi PPPoE aktif dari RADIUS accounting (radacct).
 * @returns {object} {success, message, data}
 */
async function getActivePPPoEConnectionsRadius() {
    try {
        const pool = getRadiusPool();
        const [rows] = await pool.execute(
            `SELECT username as name, nasipaddress as address, 
                    acctstarttime, acctsessiontime as uptime,
                    framedipaddress, callingstationid as \`caller-id\`
             FROM radacct
             WHERE acctstoptime IS NULL
             ORDER BY acctstarttime DESC`
        );
        return {
            success: true,
            message: `Ditemukan ${rows.length} sesi PPPoE aktif (RADIUS)`,
            data: rows.map(r => ({
                name: r.name,
                address: r.framedipaddress || r.address || '-',
                uptime: r.uptime ? `${Math.floor(r.uptime / 3600)}h ${Math.floor((r.uptime % 3600) / 60)}m` : '-',
                'caller-id': r['caller-id'] || '-'
            }))
        };
    } catch (err) {
        logger.error(`[RADIUS] Gagal ambil sesi aktif: ${err.message}`);
        return { success: false, message: err.message, data: [] };
    }
}

/**
 * Test koneksi RADIUS — dipakai oleh endpoint /api/mikrotik/test-radius
 * @returns {object} {success, message}
 */
async function testRadiusConnection() {
    try {
        resetRadiusPool(); // Reset pool agar pakai config terbaru
        const pool = getRadiusPool();
        const [rows] = await pool.execute('SELECT COUNT(*) as total FROM radcheck');
        const total = rows[0].total;
        logger.info(`[RADIUS] Test koneksi berhasil. Total entries radcheck: ${total}`);
        return { success: true, message: `Koneksi RADIUS berhasil. Total entri radcheck: ${total}` };
    } catch (err) {
        logger.error(`[RADIUS] Test koneksi gagal: ${err.message}`);
        return { success: false, message: `Koneksi RADIUS gagal: ${err.message}` };
    }
}

// Wrapper: Pilih mode autentikasi dari settings
async function getPPPoEUsers(routerConfig = null) {
    const mode = routerConfig ? (routerConfig.auth_mode || 'mikrotik') : getSetting('user_auth_mode', 'mikrotik');
    if (mode === 'radius') {
        return await getPPPoEUsersRadius();
    } else {
        // Multi-router support
        try {
            const activeRouters = routerConfig ? [routerConfig] : await dbAll('SELECT * FROM routers WHERE is_active = 1');
            const allSecrets = [];
            const activeConnections = await getActivePPPoEConnections(routerConfig);
            const activeNames = new Set((activeConnections && activeConnections.success && Array.isArray(activeConnections.data)) 
                ? activeConnections.data.map(c => c.name) 
                : []);

            // Alamat IP sesi PPPoE aktif (name -> address)
            const activeAddresses = new Map((activeConnections && activeConnections.success && Array.isArray(activeConnections.data))
                ? activeConnections.data.filter(c => c.name && c.address).map(c => [c.name, c.address])
                : []);

            for (const router of activeRouters) {
                try {
                    const conn = await getMikrotikConnection(router);
                    if (!conn) continue;

                    const proplist = ['.id', 'name', 'password', 'profile', 'comment'];
                    const secrets = await conn.write('/ppp/secret/print', ['=.proplist=' + proplist.join(',')]);
                    
                    if (secrets && Array.isArray(secrets)) {
                        allSecrets.push(...secrets.map(s => ({
                            id: s['.id'],
                            name: s.name,
                            password: s.password,
                            profile: s.profile,
                            router_name: router.name,
                            router_id: router.id,
                            active: activeNames.has(s.name),
                            address: activeAddresses.get(s.name) || ''
                        })));
                    }
                } catch (err) {
                    logger.error(`Error fetching secrets from router ${router.name}: ${err.message}`);
                }
            }
            return {
                success: true,
                data: allSecrets
            };
        } catch (dbErr) {
            logger.error(`Error fetching active routers: ${dbErr.message}`);
            return { success: false, message: dbErr.message, data: [] };
        }
    }
}

// Fungsi untuk mendapatkan data user PPPoE berdasarkan username — mode-aware
async function getPPPoEUserByUsername(username, routerConfig = null) {
    const mode = routerConfig ? (routerConfig.auth_mode || 'mikrotik') : getSetting('user_auth_mode', 'mikrotik');
    if (mode === 'radius') {
        try {
            return await getPPPoEUserByUsernameRadius(username);
        } catch (err) {
            logger.error(`[RADIUS] getPPPoEUserByUsername gagal: ${err.message}`);
            return null;
        }
    }
    // Mode MikroTik API (default)
    try {
        // Multi-router support
        const activeRouters = routerConfig ? [routerConfig] : await dbAll('SELECT * FROM routers WHERE is_active = 1');
        
        for (const router of activeRouters) {
            try {
                const conn = await getMikrotikConnection(router);
                if (!conn) continue;

                const response = await conn.write('/ppp/secret/print', ['?name=' + username]);
                if (response && response.length > 0) {
                    return { ...response[0], router_name: router.name, router_id: router.id };
                }
            } catch (err) {
                logger.error(`Error searching PPPoE user in router ${router.name}: ${err.message}`);
            }
        }
        return null;
    } catch (error) {
        logger.error(`Error getting PPPoE user by username: ${error.message}`);
        return null;
    }
}

// Fungsi untuk edit user PPPoE (berdasarkan id) — mode-aware
async function editPPPoEUser({ id, username, password, profile }, routerConfig = null) {
    const mode = routerConfig ? (routerConfig.auth_mode || 'mikrotik') : getSetting('user_auth_mode', 'mikrotik');
    if (mode === 'radius') {
        // Mode RADIUS: update langsung ke MySQL, tidak perlu koneksi ke router
        try {
            await editPPPoEUserRadius({ username, password, profile });
            return { success: true };
        } catch (err) {
            logger.error(`[RADIUS] editPPPoEUser gagal: ${err.message}`);
            throw err;
        }
    }
    // Mode MikroTik API (default)
    return await withMikrotikRetry(async () => {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) throw new Error('Koneksi ke Mikrotik gagal');
        await conn.write('/ppp/secret/set', [
            '=.id=' + id,
            '=name=' + username,
            '=password=' + password,
            '=profile=' + profile
        ]);
        
        // Clear related caches
        cacheManager.del('mikrotik:pppoe:secrets:basic');
        cacheManager.del('mikrotik:pppoe:inactive');

        return { success: true };
    }, routerConfig).catch(error => {
        logger.error(`Error editing PPPoE user: ${error.message}`);
        throw error;
    });
}

// Fungsi untuk hapus user PPPoE (berdasarkan id) — mode-aware
async function deletePPPoEUser(id, routerConfig = null) {
    const mode = routerConfig ? (routerConfig.auth_mode || 'mikrotik') : getSetting('user_auth_mode', 'mikrotik');
    if (mode === 'radius') {
        // id bisa berupa username jika dari RADIUS (tidak ada .id numerik)
        const username = typeof id === 'string' && !id.startsWith('*') ? id : null;
        if (username) {
            try {
                await deletePPPoEUserRadius(username);
                return { success: true };
            } catch (err) {
                logger.error(`[RADIUS] deletePPPoEUser gagal: ${err.message}`);
                throw err;
            }
        }
        // Jika id tidak valid untuk RADIUS, fallthrough ke API
        logger.warn('[RADIUS] deletePPPoEUser dipanggil dengan id numerik saat mode=radius, coba fallback ke API.');
    }
    // Mode MikroTik API (default)
    return await withMikrotikRetry(async () => {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) throw new Error('Koneksi ke Mikrotik gagal');
        await conn.write('/ppp/secret/remove', ['=.id=' + id]);
        
        // Clear related caches
        cacheManager.del('mikrotik:pppoe:secrets:basic');
        cacheManager.del('mikrotik:pppoe:count:secrets');
        cacheManager.del('mikrotik:pppoe:inactive');

        return { success: true };
    }, routerConfig).catch(error => {
        logger.error(`Error deleting PPPoE user: ${error.message}`);
        throw error;
    });
}

/**
 * Fungsi untuk mengaktifkan/menonaktifkan (enable/disable) secret PPPoE
 * @param {string} username - Nama user/secret PPPoE
 * @param {boolean} disabled - True untuk disable (nonaktif), False untuk enable (aktif)
 * @param {object} routerConfig - Konfigurasi router opsional
 */
async function setPPPoESecretDisabled(username, disabled, routerConfig = null) {
    const mode = routerConfig ? (routerConfig.auth_mode || 'mikrotik') : getSetting('user_auth_mode', 'mikrotik');
    if (mode === 'radius') {
        // Mode RADIUS: isolir via Auth-Type := Reject
        try {
            const result = await setPPPoESecretDisabledRadius(username, disabled);
            // Jika user sedang online dan di-isolir, kick session via API (best-effort)
            if (disabled) {
                kickPPPoEUser(username, routerConfig).catch(() => {});
            }
            return result;
        } catch (err) {
            logger.error(`[RADIUS] setPPPoESecretDisabled gagal: ${err.message}`);
            throw err;
        }
    }
    // Mode MikroTik API (default)
    return await withMikrotikRetry(async () => {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) throw new Error('Koneksi ke Mikrotik gagal');

        // Cari .id secret berdasarkan name terlebih dahulu
        const secrets = await conn.write('/ppp/secret/print', [
            `?name=${username}`
        ]);

        if (!secrets || secrets.length === 0) {
            throw new Error(`Secret PPPoE with name '${username}' not found`);
        }

        const secretId = secrets[0]['.id'];
        
        // Set status disabled
        await conn.write('/ppp/secret/set', [
            `=.id=${secretId}`,
            `=disabled=${disabled ? 'yes' : 'no'}`
        ]);

        logger.info(`Mikrotik: PPPoE secret '${username}' set to disabled=${disabled}`);
        
        // Clear related caches
        cacheManager.del('mikrotik:pppoe:secrets:basic');
        cacheManager.del('mikrotik:pppoe:inactive');

        return { success: true };
    }, routerConfig).catch(error => {
        logger.error(`Error setPPPoESecretDisabled for ${username}: ${error.message}`);
        throw error;
    });
}

// Fungsi untuk mendapatkan daftar koneksi PPPoE aktif — mode-aware
async function getActivePPPoEConnections(routerConfig = null, options = {}) {
    const bypassCache = Boolean(options && options.bypassCache);
    const mode = routerConfig ? (routerConfig.auth_mode || 'mikrotik') : getSetting('user_auth_mode', 'mikrotik');
    if (mode === 'radius') {
        // Mode RADIUS: ambil dari radacct (tanpa konek ke router)
        const cacheKey = 'radius:pppoe:active_connections';
        if (!bypassCache) {
            const cachedData = cacheManager.get(cacheKey);
            if (cachedData) return cachedData;
        }
        const result = await getActivePPPoEConnectionsRadius();
        if (result.success) cacheManager.set(cacheKey, result, 30 * 1000);
        return result;
    }

    // Mode MikroTik API (default)
    try {
        const cacheKey = 'mikrotik:pppoe:active_connections' + (routerConfig ? `:${routerConfig.id}` : '');
        if (!bypassCache) {
            const cachedData = cacheManager.get(cacheKey);
            if (cachedData) return cachedData;
        }

        // Multi-router support
        const activeRouters = routerConfig ? [routerConfig] : await dbAll('SELECT * FROM routers WHERE is_active = 1');
        const allConnections = [];
        const unreachable = [];
        const unreachableRouterIds = [];
        const reachableRouterIds = [];

        for (const router of activeRouters) {
            try {
                const conn = await getMikrotikConnection(router);
                if (!conn) {
                    unreachable.push(router.name);
                    if (router.id !== undefined && router.id !== null) unreachableRouterIds.push(router.id);
                    continue;
                }

                const pppConnections = await conn.write('/ppp/active/print', ['=.proplist=.id,name,service,caller-id,address,uptime']);
                if (pppConnections && Array.isArray(pppConnections)) {
                    if (router.id !== undefined && router.id !== null) reachableRouterIds.push(router.id);
                    allConnections.push(...pppConnections.map(c => ({
                        ...c,
                        router_name: router.name,
                        router_id: router.id
                    })));
                } else {
                    unreachable.push(router.name);
                    if (router.id !== undefined && router.id !== null) unreachableRouterIds.push(router.id);
                }
            } catch (err) {
                unreachable.push(router.name);
                if (router.id !== undefined && router.id !== null) unreachableRouterIds.push(router.id);
                logger.error(`Error fetching active connections from router ${router.name}: ${err.message}`);
            }
        }

        // Jika seluruh router aktif gagal dihubungi, jangan anggap sukses dengan 0 koneksi!
        if (activeRouters.length > 0 && unreachable.length === activeRouters.length) {
            return {
                success: false,
                partial: false,
                message: `Gagal ambil data PPPoE aktif: router tidak terjangkau (${unreachable.join(', ')})`,
                data: [],
                unreachable,
                unreachableRouterIds,
                reachableRouterIds
            };
        }

        const result = {
            success: true,
            partial: unreachable.length > 0,
            message: `Ditemukan ${allConnections.length} koneksi PPPoE aktif`,
            data: allConnections,
            unreachable,
            unreachableRouterIds,
            reachableRouterIds
        };

        // Hanya cache jika seluruh router aktif berhasil dibaca utuh (jangan cache data parsial saat 1 router timeout)
        if (unreachable.length === 0) {
            cacheManager.set(cacheKey, result, 30 * 1000);
        }

        return result;
    } catch (error) {
        logger.error(`Error getting active PPPoE connections: ${error.message}`);
        return { success: false, message: `Gagal ambil data PPPoE: ${error.message}`, data: [] };
    }
}

// Fungsi untuk mendapatkan daftar user PPPoE offline
async function getOfflinePPPoEUsers() {
    try {
        const activeRouters = await dbAll('SELECT * FROM routers WHERE is_active = 1');
        const offlineUsers = [];
        const activeConnections = await getActivePPPoEConnections();
        const activeNames = new Set((activeConnections && activeConnections.success && Array.isArray(activeConnections.data)) 
            ? activeConnections.data.map(c => c.name) 
            : []);

        for (const router of activeRouters) {
            try {
                const conn = await getMikrotikConnection(router);
                if (!conn) continue;

                const pppSecrets = await conn.write('/ppp/secret/print', ['=.proplist=name']);
                if (pppSecrets && Array.isArray(pppSecrets)) {
                    const routerOffline = pppSecrets
                        .filter(s => !activeNames.has(s.name))
                        .map(s => ({
                            name: s.name,
                            router_name: router.name,
                            router_id: router.id
                        }));
                    offlineUsers.push(...routerOffline);
                }
            } catch (err) {
                logger.error(`Error fetching offline users from router ${router.name}: ${err.message}`);
            }
        }

        return offlineUsers;
    } catch (error) {
        logger.error(`Error getting offline PPPoE users: ${error.message}`);
        return [];
    }
}

// Fungsi untuk mendapatkan informasi user PPPoE yang tidak aktif (untuk whatsapp.js)
async function getInactivePPPoEUsers(routerConfig = null) {
    try {
        // Check cache first
        const cacheKey = 'mikrotik:pppoe:inactive' + (routerConfig ? `:${routerConfig.id}` : '');
        const cachedData = cacheManager.get(cacheKey);

        if (cachedData) {
            logger.debug(`✅ Using cached inactive PPPoE users (${cachedData.totalInactive} users)`);
            return cachedData;
        }

        logger.debug('🔍 Fetching inactive PPPoE users from Mikrotik API...');

        // Dapatkan semua secret PPPoE - proplist optimized
        const pppSecrets = await getMikrotikConnection(routerConfig).then(conn => {
            if (!conn) return [];
            return conn.write('/ppp/secret/print', ['=.proplist=.id,name,profile,comment,last-logged-out']);
        });

        // Dapatkan koneksi aktif - use Set
        let activeUsers = new Set();
        const activeConnectionsResult = await getActivePPPoEConnections(routerConfig);
        if (activeConnectionsResult && activeConnectionsResult.success && Array.isArray(activeConnectionsResult.data)) {
            activeUsers = new Set(activeConnectionsResult.data.map(conn => conn.name));
        }

        // Filter user yang offline - O(N) lookup
        const inactiveUsers = pppSecrets.filter(secret => !activeUsers.has(secret.name));

        // Format hasil untuk whatsapp.js
        const result = {
            success: true,
            totalSecrets: pppSecrets.length,
            totalActive: activeUsers.length,
            totalInactive: inactiveUsers.length,
            data: inactiveUsers.map(user => ({
                name: user.name,
                comment: user.comment || '',
                profile: user.profile,
                lastLogout: user['last-logged-out'] || 'N/A'
            }))
        };

        // Cache the response for 1 minute (shorter TTL for real-time data)
        cacheManager.set(cacheKey, result, 1 * 60 * 1000);

        logger.debug(`✅ Found ${inactiveUsers.length} inactive PPPoE users from API`);
        return result;
    } catch (error) {
        logger.error(`Error getting inactive PPPoE users: ${error.message}`);
        return {
            success: false,
            message: error.message,
            totalSecrets: 0,
            totalActive: 0,
            totalInactive: 0,
            data: []
        };
    }
}

// Fungsi hemat bandwidth untuk statistik dashboard
async function getMikrotikPPPoEStats(routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) return { success: false, message: 'Koneksi gagal', total: 0, active: 0, offline: 0 };

        const routerId = routerConfig ? routerConfig.id : 'default';

        // Helper untuk parse count dari response !re
        const parseCount = (res) => {
            if (Array.isArray(res) && res.length > 0) {
                return parseInt(res[0].ret || res[0]['.ret'] || res[0].count || 0);
            }
            if (typeof res === 'object' && res !== null) {
                return parseInt(res.ret || res['.ret'] || res.count || 0);
            }
            return parseInt(res) || 0;
        };

        // Dapatkan total secrets pakai count-only (MUCH FASTER)
        const cacheKeySecrets = `mikrotik:pppoe:count:secrets:${routerId}`;
        let totalSecrets = cacheManager.get(cacheKeySecrets);
        if (totalSecrets === null) {
            const res = await conn.write('/ppp/secret/print', ['=count-only=']);
            totalSecrets = parseCount(res);
            cacheManager.set(cacheKeySecrets, totalSecrets, 5 * 60 * 1000);
        }

        // Dapatkan total active pakai count-only
        const cacheKeyActive = `mikrotik:pppoe:count:active:${routerId}`;
        let totalActive = cacheManager.get(cacheKeyActive);
        if (totalActive === null) {
            const res = await conn.write('/ppp/active/print', ['=count-only=']);
            totalActive = parseCount(res);
            cacheManager.set(cacheKeyActive, totalActive, 1 * 60 * 1000);
        }

        return {
            success: true,
            total: totalSecrets,
            active: totalActive,
            offline: Math.max(0, totalSecrets - totalActive)
        };
    } catch (error) {
        logger.error(`Error getting efficient stats: ${error.message}`);
        return { success: false, message: error.message, total: 0, active: 0, offline: 0 };
    }
}

// Fungsi untuk mendapatkan statistik PPPoE dari seluruh router aktif
async function getAllMikrotikPPPoEStats() {
    try {
        const routers = await dbAll('SELECT * FROM routers WHERE is_active = 1');
        let total = 0, active = 0, offline = 0;
        
        logger.info(`DEBUG: getAllMikrotikPPPoEStats found ${routers.length} active routers`);

        for (const router of routers) {
            const stats = await getMikrotikPPPoEStats(router);
            logger.info(`DEBUG: Router ${router.name} stats success: ${stats.success}, total: ${stats.total}, active: ${stats.active}`);
            if (stats.success) {
                total += stats.total || 0;
                active += stats.active || 0;
                offline += stats.offline || 0;
            }
        }
        
        return { success: true, total, active, offline };
    } catch (error) {
        logger.error(`Error getting all Mikrotik stats: ${error.message}`);
        return { success: false, message: error.message, total: 0, active: 0, offline: 0 };
    }
}

// Fungsi untuk mendapatkan resource router
async function getRouterResources(routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return null;
        }

        // Dapatkan resource router
        const resources = await conn.write('/system/resource/print');
        return resources[0];
    } catch (error) {
        logger.error(`Error getting router resources: ${error.message}`);
        return null;
    }
}

// Alias untuk getRouterResources (digunakan oleh Telegram bot)
async function getSystemResources(routerConfig = null) {
    return await getRouterResources(routerConfig);
}

// Fungsi untuk mendapatkan info sistem (identity + resource)
async function getSystemInfo(routerConfig = null) {
    try {
        const identityResult = await getRouterIdentity(routerConfig);
        const resources = await getRouterResources(routerConfig);

        return {
            identity: identityResult.success && identityResult.data ? identityResult.data.name : 'Unknown',
            version: resources ? resources.version : 'N/A',
            uptime: resources ? resources.uptime : 'N/A',
            'board-name': resources ? resources['board-name'] : 'N/A'
        };
    } catch (error) {
        logger.error(`Error getting system info: ${error.message}`);
        return {
            identity: 'Error',
            version: 'N/A',
            uptime: 'N/A',
            'board-name': 'N/A'
        };
    }
}

function safeNumber(val) {
    if (val === undefined || val === null) return 0;
    const n = Number(val);
    return isNaN(n) ? 0 : n;
}

// Helper function untuk parsing memory dengan berbagai format
function parseMemoryValue(value) {
    if (!value) return 0;

    // Jika sudah berupa number, return langsung
    if (typeof value === 'number') return value;

    // Jika berupa string yang berisi angka
    if (typeof value === 'string') {
        // Coba parse sebagai integer dulu (untuk format bytes dari MikroTik)
        const intValue = parseInt(value);
        if (!isNaN(intValue)) return intValue;

        // Jika gagal, coba parse dengan unit
        const str = value.toString().toLowerCase();
        const numericPart = parseFloat(str.replace(/[^0-9.]/g, ''));
        if (isNaN(numericPart)) return 0;

        // Check for units
        if (str.includes('kib') || str.includes('kb')) {
            return numericPart * 1024;
        } else if (str.includes('mib') || str.includes('mb')) {
            return numericPart * 1024 * 1024;
        } else if (str.includes('gib') || str.includes('gb')) {
            return numericPart * 1024 * 1024 * 1024;
        } else {
            // Assume bytes if no unit
            return numericPart;
        }
    }

    return 0;
}

// Fungsi untuk mendapatkan informasi resource yang diformat
async function getResourceInfo(routerConfig = null) {
    // Ambil traffic interface utama (default ether1)
    const interfaceName = getSetting('main_interface', 'ether1');
    let traffic = { rx: 0, tx: 0 };
    try {
        traffic = await getInterfaceTraffic(interfaceName, routerConfig);
    } catch (e) { traffic = { rx: 0, tx: 0 }; }

    try {
        const resources = await getRouterResources(routerConfig);
        if (!resources) {
            return { success: false, message: 'Resource router tidak ditemukan', data: null };
        }

        // Debug: Log raw resource data (bisa dinonaktifkan nanti)
        // logger.info('Raw MikroTik resource data:', JSON.stringify(resources, null, 2));

        // Parse memory berdasarkan field yang tersedia di debug
        // Berdasarkan debug: free-memory: 944705536, total-memory: 1073741824 (dalam bytes)
        const totalMem = parseMemoryValue(resources['total-memory']) || 0;
        const freeMem = parseMemoryValue(resources['free-memory']) || 0;
        const usedMem = totalMem > 0 && freeMem >= 0 ? totalMem - freeMem : 0;

        // Parse disk space berdasarkan field yang tersedia di debug
        // Berdasarkan debug: free-hdd-space: 438689792, total-hdd-space: 537133056 (dalam bytes)
        const totalDisk = parseMemoryValue(resources['total-hdd-space']) || 0;
        const freeDisk = parseMemoryValue(resources['free-hdd-space']) || 0;
        const usedDisk = totalDisk > 0 && freeDisk >= 0 ? totalDisk - freeDisk : 0;

        // Parse CPU load (bisa dalam format percentage atau decimal)
        let cpuLoad = safeNumber(resources['cpu-load']);
        if (cpuLoad > 0 && cpuLoad <= 1) {
            cpuLoad = cpuLoad * 100; // Convert dari decimal ke percentage
        }

        const data = {
            trafficRX: traffic && traffic.rx ? (traffic.rx / 1000000).toFixed(2) : '0.00',
            trafficTX: traffic && traffic.tx ? (traffic.tx / 1000000).toFixed(2) : '0.00',
            cpuLoad: Math.round(cpuLoad),
            cpuCount: safeNumber(resources['cpu-count']),
            cpuFrequency: safeNumber(resources['cpu-frequency']),
            architecture: resources['architecture-name'] || resources['cpu'] || 'N/A',
            model: resources['model'] || resources['board-name'] || 'N/A',
            serialNumber: resources['serial-number'] || 'N/A',
            firmware: resources['firmware-type'] || resources['version'] || 'N/A',
            voltage: resources['voltage'] || resources['board-voltage'] || 'N/A',
            temperature: resources['temperature'] || resources['board-temperature'] || 'N/A',
            badBlocks: resources['bad-blocks'] || 'N/A',
            // Konversi dari bytes ke MB dengan 2 decimal places
            memoryUsed: totalMem > 0 ? parseFloat((usedMem / 1024 / 1024).toFixed(2)) : 0,
            memoryFree: totalMem > 0 ? parseFloat((freeMem / 1024 / 1024).toFixed(2)) : 0,
            totalMemory: totalMem > 0 ? parseFloat((totalMem / 1024 / 1024).toFixed(2)) : 0,
            diskUsed: totalDisk > 0 ? parseFloat((usedDisk / 1024 / 1024).toFixed(2)) : 0,
            diskFree: totalDisk > 0 ? parseFloat((freeDisk / 1024 / 1024).toFixed(2)) : 0,
            totalDisk: totalDisk > 0 ? parseFloat((totalDisk / 1024 / 1024).toFixed(2)) : 0,
            uptime: resources.uptime || 'N/A',
            version: resources.version || 'N/A',
            boardName: resources['board-name'] || 'N/A',
            platform: resources['platform'] || 'N/A',
            // Debug info (bisa dihapus nanti)
            rawTotalMem: resources['total-memory'],
            rawFreeMem: resources['free-memory'],
            rawTotalDisk: resources['total-hdd-space'],
            rawFreeDisk: resources['free-hdd-space'],
            parsedTotalMem: totalMem,
            parsedFreeMem: freeMem,
            parsedTotalDisk: totalDisk,
            parsedFreeDisk: freeDisk
        };

        // Log parsed data for debugging (bisa dinonaktifkan nanti)
        // logger.info('Parsed memory data:', {
        //     totalMem: totalMem,
        //     freeMem: freeMem,
        //     usedMem: usedMem,
        //     totalMemMB: data.totalMemory,
        //     freeMemMB: data.memoryFree,
        //     usedMemMB: data.memoryUsed
        // });

        return {
            success: true,
            message: 'Berhasil mengambil info resource router',
            data
        };
    } catch (error) {
        logger.error(`Error getting formatted resource info: ${error.message}`);
        return { success: false, message: `Gagal ambil resource router: ${error.message}`, data: null };
    }
}

// Fungsi untuk mendapatkan daftar user hotspot aktif dari RADIUS
async function getActiveHotspotUsersRadius() {
    const conn = await getRadiusConnection();
    // Ambil user yang sedang online dari radacct (acctstoptime IS NULL)
    const [rows] = await conn.execute("SELECT DISTINCT username FROM radacct WHERE acctstoptime IS NULL");
    await conn.end();
    return {
        success: true,
        message: `Ditemukan ${rows.length} user hotspot aktif (RADIUS)`,
        data: rows.map(row => ({ name: row.username }))
    };
}

// Fungsi untuk menambah user hotspot ke RADIUS
async function addHotspotUserRadius(username, password, profile, comment = null) {
    const conn = await getRadiusConnection();
    await conn.execute(
        "INSERT INTO radcheck (username, attribute, op, value) VALUES (?, 'Cleartext-Password', ':=', ?)",
        [username, password]
    );

    // Add comment to radreply table if provided
    if (comment) {
        await conn.execute(
            "INSERT INTO radreply (username, attribute, op, value) VALUES (?, 'Reply-Message', ':=', ?)",
            [username, comment]
        );
    }

    await conn.end();
    return { success: true, message: 'User hotspot berhasil ditambahkan ke RADIUS' };
}

// Wrapper: Pilih mode autentikasi dari settings
async function getActiveHotspotUsers(routerConfig = null) {
    const mode = routerConfig ? (routerConfig.auth_mode || 'mikrotik') : getSetting('user_auth_mode', 'mikrotik');
    if (mode === 'radius') {
        return await getActiveHotspotUsersRadius();
    } else {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: [] };
        }
        // Dapatkan daftar user hotspot aktif
        const hotspotUsers = await conn.write('/ip/hotspot/active/print');
        logger.info(`Found ${hotspotUsers.length} active hotspot users`);

        return {
            success: true,
            message: `Ditemukan ${hotspotUsers.length} user hotspot aktif`,
            data: hotspotUsers
        };
    }
}

// Fungsi untuk menambahkan user hotspot
async function addHotspotUser(username, password, profile, comment = null, routerConfig = null) {
    const mode = routerConfig ? (routerConfig.auth_mode || 'mikrotik') : getSetting('user_auth_mode', 'mikrotik');
    if (mode === 'radius') {
        return await addHotspotUserRadius(username, password, profile, comment);
    } else {
        try {
            const conn = await getMikrotikConnection(routerConfig);
            if (!conn) {
                logger.error('No Mikrotik connection available');
                return { success: false, message: 'Koneksi ke Mikrotik gagal' };
            }

            // Prepare parameters
            const params = [
                '=name=' + username,
                '=password=' + password,
                '=profile=' + profile
            ];

            // Add comment if provided
            if (comment) {
                params.push('=comment=' + comment);
            }

            // Tambahkan user hotspot
            await conn.write('/ip/hotspot/user/add', params);
            return { success: true, message: 'User hotspot berhasil ditambahkan' };
        } catch (error) {
            logger.error(`Error adding hotspot user: ${error.message}`);
            return { success: false, message: `Gagal menambah user hotspot: ${error.message}` };
        }
    }
}

// Fungsi untuk menghapus user hotspot
async function deleteHotspotUser(username, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        }
        // Cari user hotspot
        const users = await conn.write('/ip/hotspot/user/print', [
            '?name=' + username
        ]);
        if (users.length === 0) {
            return { success: false, message: 'User hotspot tidak ditemukan' };
        }
        // Hapus user hotspot
        await conn.write('/ip/hotspot/user/remove', [
            '=.id=' + users[0]['.id']
        ]);
        return { success: true, message: 'User hotspot berhasil dihapus' };
    } catch (error) {
        logger.error(`Error deleting hotspot user: ${error.message}`);
        return { success: false, message: `Gagal menghapus user hotspot: ${error.message}` };
    }
}

// Fungsi untuk menambahkan secret PPPoE — mode-aware
async function addPPPoESecret(username, password, profile, localAddress = '', comment = '', routerConfig = null) {
    const mode = routerConfig ? (routerConfig.auth_mode || 'mikrotik') : getSetting('user_auth_mode', 'mikrotik');
    if (mode === 'radius') {
        try {
            return await addPPPoEUserRadius({ username, password, profile, comment });
        } catch (err) {
            logger.error(`[RADIUS] addPPPoESecret gagal: ${err.message}`);
            return { success: false, message: err.message };
        }
    }
    // Mode MikroTik API / REST v7 — Idempotent create (checks existing secret on duplicate error)
    return await withMikrotikRetry(async () => {
        const writeRouterCfg = (routerConfig && routerConfig.id && (routerConfig.auth_mode || 'mikrotik') !== 'mikrotik_rest')
            ? { ...routerConfig, id: `write:${routerConfig.id}` }
            : routerConfig;
        const conn = await getMikrotikConnection(writeRouterCfg);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        }
        // Parameter untuk menambahkan secret
        const params = [
            '=name=' + username,
            '=password=' + password,
            '=profile=' + profile,
            '=service=pppoe'
        ];
        if (localAddress) {
            params.push('=local-address=' + localAddress);
        }
        if (comment) {
            params.push('=comment=' + comment);
        }
        // Tambahkan secret PPPoE secara idempotent
        let alreadyExisted = false;
        try {
            await conn.write('/ppp/secret/add', params);
        } catch (addErr) {
            const msgLower = String(addErr.message || '').toLowerCase();
            if (msgLower.includes('already have secret') || msgLower.includes('already exists') || msgLower.includes('duplicate')) {
                // Secret sudah ada di MikroTik (mis. akibat retry pasca-timeout) — update password/profile agar konsisten
                const existing = await conn.write('/ppp/secret/print', [
                    '?name=' + username,
                    '=.proplist=.id,name,profile'
                ]);
                if (Array.isArray(existing) && existing.length > 0 && existing[0]['.id']) {
                    const setParams = [
                        '=.id=' + existing[0]['.id'],
                        '=password=' + password,
                        '=profile=' + profile
                    ];
                    if (localAddress) setParams.push('=local-address=' + localAddress);
                    if (comment) setParams.push('=comment=' + comment);
                    await conn.write('/ppp/secret/set', setParams);
                    alreadyExisted = true;
                } else {
                    throw addErr;
                }
            } else {
                throw addErr;
            }
        }
        
        // Clear related caches
        cacheManager.del('mikrotik:pppoe:secrets:basic');
        cacheManager.del('mikrotik:pppoe:count:secrets');
        cacheManager.del('mikrotik:pppoe:inactive');

        return {
            success: true,
            alreadyExisted,
            message: alreadyExisted
                ? 'Secret PPPoE sudah ada di MikroTik dan telah disinkronkan'
                : 'Secret PPPoE berhasil ditambahkan'
        };
    }, routerConfig).catch(error => {
        logger.error(`Error adding PPPoE secret: ${error.message}`);
        return { success: false, message: `Gagal menambah secret PPPoE: ${error.message}` };
    });
}

// Fungsi untuk menghapus secret PPPoE
async function deletePPPoESecret(username, routerConfig = null) {
    return await withMikrotikRetry(async () => {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        }
        // Cari secret PPPoE
        const secrets = await conn.write('/ppp/secret/print', [
            '?name=' + username
        ]);
        if (secrets.length === 0) {
            return { success: false, message: 'Secret PPPoE tidak ditemukan' };
        }
        // Hapus secret PPPoE
        await conn.write('/ppp/secret/remove', [
            '=.id=' + secrets[0]['.id']
        ]);
        return { success: true, message: 'Secret PPPoE berhasil dihapus' };
    }, routerConfig).catch(error => {
        logger.error(`Error deleting PPPoE secret: ${error.message}`);
        return { success: false, message: `Gagal menghapus secret PPPoE: ${error.message}` };
    });
}

// Fungsi untuk mengubah profile PPPoE — mode-aware
async function setPPPoEProfile(username, profile, routerConfig = null) {
    const mode = getSetting('user_auth_mode', 'mikrotik');
    if (mode === 'radius') {
        try {
            await setPPPoEProfileRadius(username, profile);
            // Best-effort kick agar profile baru langsung berlaku
            kickPPPoEUser(username, routerConfig).catch(() => {});
            return { success: true, message: 'Profile RADIUS diubah dan sesi aktif di-kick' };
        } catch (err) {
            logger.error(`[RADIUS] setPPPoEProfile gagal: ${err.message}`);
            return { success: false, message: err.message };
        }
    }
    // Mode MikroTik API (default)
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        }
        // Cari secret PPPoE
        const secrets = await conn.write('/ppp/secret/print', [
            '?name=' + username
        ]);
        if (secrets.length === 0) {
            return { success: false, message: 'Secret PPPoE tidak ditemukan' };
        }
        // Ubah profile PPPoE
        await conn.write('/ppp/secret/set', [
            '=.id=' + secrets[0]['.id'],
            '=profile=' + profile
        ]);

        // Tambahan: Kick user dari sesi aktif PPPoE
        // Cari sesi aktif
        const activeSessions = await conn.write('/ppp/active/print', [
            '?name=' + username
        ]);
        if (activeSessions.length > 0) {
            // Hapus semua sesi aktif user ini
            for (const session of activeSessions) {
                await conn.write('/ppp/active/remove', [
                    '=.id=' + session['.id']
                ]);
            }
            logger.info(`User ${username} di-kick dari sesi aktif PPPoE setelah ganti profile`);
        }

        return { success: true, message: 'Profile PPPoE berhasil diubah dan user di-kick dari sesi aktif' };
    } catch (error) {
        logger.error(`Error setting PPPoE profile: ${error.message}`);
        return { success: false, message: `Gagal mengubah profile PPPoE: ${error.message}` };
    }
}

// Fungsi untuk monitoring koneksi PPPoE
let lastActivePPPoE = [];
async function monitorPPPoEConnections() {
    try {
        // Cek ENV untuk enable/disable monitoring
        const monitorEnableRaw = getSetting('pppoe_monitor_enable', true);
        const monitorEnable = typeof monitorEnableRaw === 'string'
            ? monitorEnableRaw.toLowerCase() === 'true'
            : Boolean(monitorEnableRaw);
        if (!monitorEnable) {
            logger.info('PPPoE monitoring is DISABLED by ENV');
            return;
        }
        // Dapatkan interval monitoring dari konfigurasi dalam menit, konversi ke milidetik
        const intervalMinutes = parseFloat(getSetting('pppoe_monitor_interval_minutes', '1'));
        const interval = intervalMinutes * 60 * 1000; // Convert minutes to milliseconds

        console.log(`📋 Starting PPPoE monitoring (interval: ${intervalMinutes} menit / ${interval / 1000}s)`);

        // Bersihkan interval sebelumnya jika ada
        if (monitorInterval) {
            clearInterval(monitorInterval);
        }

        // Set interval untuk monitoring
        monitorInterval = setInterval(async () => {
            try {
                // Dapatkan koneksi PPPoE aktif (bypass cache & abaikan pembacaan parsial agar router unreachable tidak memicu false logout)
                const connections = await getActivePPPoEConnections(null, { bypassCache: true });
                if (!connections.success || connections.partial) {
                    logger.warn(`Monitoring PPPoE connections skipped (failed/partial): ${connections.message || ''} unreachable=${(connections.unreachable || []).join(',')}`);
                    return;
                }
                const activeNow = connections.data.map(u => u.name);
                // Deteksi login/logout
                const loginUsers = activeNow.filter(u => !lastActivePPPoE.includes(u));
                const logoutUsers = lastActivePPPoE.filter(u => !activeNow.includes(u));
                if (loginUsers.length > 0) {
                    // Ambil detail user login
                    const loginDetail = connections.data.filter(u => loginUsers.includes(u.name));
                    // Ambil daftar user offline
                    const offlineUsers = await getOfflinePPPoEUsers();
                    const offlineList = offlineUsers.map(u => u.name);
                    // Format pesan WhatsApp
                    let msg = `🔔 *PPPoE LOGIN*\n\n`;
                    loginDetail.forEach((u, i) => {
                        msg += `*${i + 1}. ${u.name}*\n• Address: ${u.address || '-'}\n• Uptime: ${u.uptime || '-'}\n\n`;
                    });
                    msg += `🚫 *Pelanggan Offline* (${offlineList.length})\n`;
                    offlineList.forEach((u, i) => {
                        msg += `${i + 1}. ${u}\n`;
                    });
                    // Kirim ke group WhatsApp
                    const technicianGroupId = getSetting('technician_group_id', '');
                    if (sock && technicianGroupId && !require('../services/pppoeAlertService').isEnabled()) {
                        try {
                            await sock.sendMessage(technicianGroupId, { text: msg });
                            logger.info(`PPPoE login notification sent to group: ${technicianGroupId}`);
                        } catch (e) {
                            logger.error('Gagal kirim notifikasi PPPoE ke WhatsApp group:', e);
                        }
                    } else {
                        logger.warn('No technician group configured for PPPoE notifications');
                    }
                    logger.info('PPPoE LOGIN:', loginUsers);
                }
                if (logoutUsers.length > 0) {
                    // Push Firebase (FCM) + In-App notifikasi khusus ke teknisi sesuai wilayah penugasan masing-masing
                    try {
                        if (require('../services/pppoeAlertService').isEnabled()) throw new Error('digantikan pppoeAlertService');
                        const { notifyAssignedTechniciansOnDisconnect } = require('../services/pppoeDisconnectPushService');
                        notifyAssignedTechniciansOnDisconnect(logoutUsers).catch((fcmErr) => {
                            logger.warn(`[PPPoE-FCM] Non-fatal error: ${fcmErr.message}`);
                        });
                    } catch (e) {
                        if (!/digantikan/.test(e.message)) logger.warn(`[PPPoE-FCM] Module load warning: ${e.message}`);
                    }

                    // Ambil detail user logout dari lastActivePPPoE (karena sudah tidak ada di connections.data)
                    let logoutDetail = logoutUsers.map(name => ({ name }));
                    // Ambil daftar user offline terbaru
                    let offlineList = [];
                    try {
                        const conn = await getMikrotikConnection();
                        const pppSecrets = await conn.write('/ppp/secret/print');
                        offlineList = pppSecrets.filter(secret => !activeNow.includes(secret.name)).map(u => u.name);
                    } catch (e) { }
                    // Format pesan WhatsApp
                    let msg = `🚪 *PPPoE LOGOUT*\n\n`;
                    logoutDetail.forEach((u, i) => {
                        msg += `*${i + 1}. ${u.name}*\n\n`;
                    });
                    msg += `🚫 *Pelanggan Offline* (${offlineList.length})\n`;
                    offlineList.forEach((u, i) => {
                        msg += `${i + 1}. ${u}\n`;
                    });
                    // Kirim ke group WhatsApp
                    const technicianGroupId = getSetting('technician_group_id', '');
                    if (sock && technicianGroupId && !require('../services/pppoeAlertService').isEnabled()) {
                        try {
                            await sock.sendMessage(technicianGroupId, { text: msg });
                            logger.info(`PPPoE logout notification sent to group: ${technicianGroupId}`);
                        } catch (e) {
                            logger.error('Gagal kirim notifikasi PPPoE LOGOUT ke WhatsApp group:', e);
                        }
                    } else {
                        logger.warn('No technician group configured for PPPoE notifications');
                    }
                    logger.info('PPPoE LOGOUT:', logoutUsers);
                }
                lastActivePPPoE = activeNow;
                logger.info(`Monitoring PPPoE connections: ${connections.data.length} active connections`);
            } catch (error) {
                logger.error(`Error in PPPoE monitoring: ${error.message}`);
            }
        }, interval);

        logger.info(`PPPoE monitoring started with interval ${interval}ms`);
    } catch (error) {
        logger.error(`Error starting PPPoE monitoring: ${error.message}`);
    }
}

// Fungsi untuk mendapatkan traffic interface
async function getInterfaceTraffic(interfaceName = 'ether1', routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) return { rx: 0, tx: 0 };
        const res = await conn.write('/interface/monitor-traffic', [
            `=interface=${interfaceName}`,
            '=once='
        ]);
        if (!res || !res[0]) return { rx: 0, tx: 0 };
        // RX/TX dalam bps
        return {
            rx: res[0]['rx-bits-per-second'] || 0,
            tx: res[0]['tx-bits-per-second'] || 0
        };
    } catch (error) {
        logger.error('Error getting interface traffic:', error.message, error);
        return { rx: 0, tx: 0 };
    }
}

// Fungsi untuk mendapatkan traffic PPPoE (Live)
/**
 * Get live traffic (bits per second) for a specific PPPoE user
 * @param {string} username - PPPoE username
 * @param {object} routerConfig - Optional specific router configuration
 */
async function getPPPoETraffic(username, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) return { rx: 0, tx: 0 };

        // Optimized interface search: try exact match first, then patterns
        const searchPatterns = [
            `name=${username}`,
            `name=<pppoe-${username}>`,
            `name=pppoe-${username}`
        ];

        let interfaceToMonitor = null;
        
        for (const pattern of searchPatterns) {
            const interfaces = await conn.write('/interface/print', [`?${pattern}`]);
            if (interfaces && interfaces.length > 0) {
                interfaceToMonitor = interfaces[0].name;
                break;
            }
        }

        if (!interfaceToMonitor) {
            // Fallback: search in active sessions (most reliable for dynamic interfaces)
            const active = await conn.write('/ppp/active/print', [`?name=${username}`]);
            if (active && active.length > 0) {
                interfaceToMonitor = active[0].interface;
            }
        }

        if (!interfaceToMonitor) {
            logger.debug(`[MIKROTIK] Interface for user ${username} not found on this router.`);
            return { rx: 0, tx: 0 };
        }

        const res = await conn.write('/interface/monitor-traffic', [
            `=interface=${interfaceToMonitor}`,
            '=once='
        ]);

        if (!res || !res[0]) return { rx: 0, tx: 0 };

        return {
            rx: parseInt(res[0]['rx-bits-per-second'] || 0),
            tx: parseInt(res[0]['tx-bits-per-second'] || 0)
        };
    } catch (error) {
        logger.error(`Error getting PPPoE traffic for ${username}:`, error.message);
        return { rx: 0, tx: 0 };
    }
}

/**
 * Get total session bytes (quota usage) for all active PPPoE users on a router
 * @param {object} routerConfig - Specific router configuration
 */
async function getAllActiveUsage(routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) return [];

        // Fetches name and uptime from active sessions
        const pppActive = await conn.write('/ppp/active/print', ['=.proplist=name,uptime']);
        if (!pppActive || !Array.isArray(pppActive)) return [];

        // Fetches rx-byte and tx-byte from dynamic PPPoE interfaces
        const interfaces = await conn.write('/interface/print', ['?type=pppoe-in', '=.proplist=name,rx-byte,tx-byte']);
        
        const interfaceMap = {};
        if (interfaces && Array.isArray(interfaces)) {
            interfaces.forEach(iface => {
                let username = iface.name;
                // Typical Interface Name pattern: <pppoe-USERNAME>
                if (username.startsWith('<pppoe-') && username.endsWith('>')) {
                    username = username.substring(7, username.length - 1);
                }
                interfaceMap[username] = {
                    rx: parseInt(iface['rx-byte'] || 0),
                    tx: parseInt(iface['tx-byte'] || 0)
                };
            });
        }

        return pppActive.map(u => {
            const stats = interfaceMap[u.name] || { rx: 0, tx: 0 };
            return {
                username: u.name,
                uptime_raw: u.uptime,
                bytes_in: stats.rx, // Upload (received by Mikrotik)
                bytes_out: stats.tx // Download (transmitted by Mikrotik to customer)
            };
        });
    } catch (error) {
        logger.error(`Error getting active usage from router ${routerConfig ? routerConfig.name : 'default'}:`, error.message);
        return [];
    }
}

// Fungsi untuk mendapatkan daftar interface
async function getInterfaces(routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: [] };
        }

        // Dapatkan daftar interface - proplist optimized
        const interfaces = await conn.write('/interface/print', ['=.proplist=.id,name,type,disabled,running,comment']);
        return {
            success: true,
            message: `Ditemukan ${interfaces.length} interface`,
            data: interfaces
        };
    } catch (error) {
        logger.error(`Error getting interfaces: ${error.message}`);
        return { success: false, message: `Gagal ambil data interface: ${error.message}`, data: [] };
    }
}

// Fungsi untuk mendapatkan detail interface tertentu
async function getInterfaceDetail(interfaceName, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: null };
        }

        const interfaces = await conn.write('/interface/print', [
            `?name=${interfaceName}`
        ]);

        if (interfaces.length === 0) {
            return { success: false, message: 'Interface tidak ditemukan', data: null };
        }

        return {
            success: true,
            message: `Detail interface ${interfaceName}`,
            data: interfaces[0]
        };
    } catch (error) {
        logger.error(`Error getting interface detail: ${error.message}`);
        return { success: false, message: `Gagal ambil detail interface: ${error.message}`, data: null };
    }
}

// Fungsi untuk enable/disable interface
async function setInterfaceStatus(interfaceName, enabled, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        }

        // Cari interface
        const interfaces = await conn.write('/interface/print', [
            `?name=${interfaceName}`
        ]);

        if (interfaces.length === 0) {
            return { success: false, message: 'Interface tidak ditemukan' };
        }

        // Set status interface
        const action = enabled ? 'enable' : 'disable';
        await conn.write(`/interface/${action}`, [
            `=.id=${interfaces[0]['.id']}`
        ]);

        return {
            success: true,
            message: `Interface ${interfaceName} berhasil ${enabled ? 'diaktifkan' : 'dinonaktifkan'}`
        };
    } catch (error) {
        logger.error(`Error setting interface status: ${error.message}`);
        return { success: false, message: `Gagal mengubah status interface: ${error.message}` };
    }
}

// Fungsi untuk mendapatkan daftar IP address
async function getIPAddresses(routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: [] };
        }

        // Dapatkan daftar IP address - proplist optimized
        const addresses = await conn.write('/ip/address/print', ['=.proplist=.id,address,network,interface,disabled,comment']);
        return {
            success: true,
            message: `Ditemukan ${addresses.length} IP address`,
            data: addresses
        };
    } catch (error) {
        logger.error(`Error getting IP addresses: ${error.message}`);
        return { success: false, message: `Gagal ambil data IP address: ${error.message}`, data: [] };
    }
}

// Fungsi untuk menambah IP address
async function addIPAddress(interfaceName, address, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        }

        await conn.write('/ip/address/add', [
            `=interface=${interfaceName}`,
            `=address=${address}`
        ]);

        return { success: true, message: `IP address ${address} berhasil ditambahkan ke ${interfaceName}` };
    } catch (error) {
        logger.error(`Error adding IP address: ${error.message}`);
        return { success: false, message: `Gagal menambah IP address: ${error.message}` };
    }
}

// Fungsi untuk menghapus IP address
async function deleteIPAddress(interfaceName, address, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        }

        // Cari IP address
        const addresses = await conn.write('/ip/address/print', [
            `?interface=${interfaceName}`,
            `?address=${address}`
        ]);

        if (addresses.length === 0) {
            return { success: false, message: 'IP address tidak ditemukan' };
        }

        // Hapus IP address
        await conn.write('/ip/address/remove', [
            `=.id=${addresses[0]['.id']}`
        ]);

        return { success: true, message: `IP address ${address} berhasil dihapus dari ${interfaceName}` };
    } catch (error) {
        logger.error(`Error deleting IP address: ${error.message}`);
        return { success: false, message: `Gagal menghapus IP address: ${error.message}` };
    }
}

// Fungsi untuk mendapatkan routing table
async function getRoutes(routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: [] };
        }

        const routes = await conn.write('/ip/route/print');
        return {
            success: true,
            message: `Ditemukan ${routes.length} route`,
            data: routes
        };
    } catch (error) {
        logger.error(`Error getting routes: ${error.message}`);
        return { success: false, message: `Gagal ambil data route: ${error.message}`, data: [] };
    }
}

// Fungsi untuk menambah route
async function addRoute(destination, gateway, distance = '1', routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        }

        await conn.write('/ip/route/add', [
            `=dst-address=${destination}`,
            `=gateway=${gateway}`,
            `=distance=${distance}`
        ]);

        return { success: true, message: `Route ${destination} via ${gateway} berhasil ditambahkan` };
    } catch (error) {
        logger.error(`Error adding route: ${error.message}`);
        return { success: false, message: `Gagal menambah route: ${error.message}` };
    }
}

// Fungsi untuk menghapus route
async function deleteRoute(destination, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        }

        // Cari route
        const routes = await conn.write('/ip/route/print', [
            `?dst-address=${destination}`
        ]);

        if (routes.length === 0) {
            return { success: false, message: 'Route tidak ditemukan' };
        }

        // Hapus route
        await conn.write('/ip/route/remove', [
            `=.id=${routes[0]['.id']}`
        ]);

        return { success: true, message: `Route ${destination} berhasil dihapus` };
    } catch (error) {
        logger.error(`Error deleting route: ${error.message}`);
        return { success: false, message: `Gagal menghapus route: ${error.message}` };
    }
}

// Fungsi untuk mendapatkan DHCP leases
async function getDHCPLeases(routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: [] };
        }

        const leases = await conn.write('/ip/dhcp-server/lease/print');
        return {
            success: true,
            message: `Ditemukan ${leases.length} DHCP lease`,
            data: leases
        };
    } catch (error) {
        logger.error(`Error getting DHCP leases: ${error.message}`);
        return { success: false, message: `Gagal ambil data DHCP lease: ${error.message}`, data: [] };
    }
}

// Fungsi untuk mendapatkan DHCP server
async function getDHCPServers(routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: [] };
        }

        const servers = await conn.write('/ip/dhcp-server/print');
        return {
            success: true,
            message: `Ditemukan ${servers.length} DHCP server`,
            data: servers
        };
    } catch (error) {
        logger.error(`Error getting DHCP servers: ${error.message}`);
        return { success: false, message: `Gagal ambil data DHCP server: ${error.message}`, data: [] };
    }
}

// Fungsi untuk ping
async function pingHost(host, count = '4', routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: null };
        }

        const result = await conn.write('/ping', [
            `=address=${host}`,
            `=count=${count}`
        ]);

        return {
            success: true,
            message: `Ping ke ${host} selesai`,
            data: result
        };
    } catch (error) {
        logger.error(`Error pinging host: ${error.message}`);
        return { success: false, message: `Gagal ping ke ${host}: ${error.message}`, data: null };
    }
}

// Fungsi untuk mendapatkan system logs
async function getSystemLogs(topics = '', count = '50', routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: [] };
        }

        const params = [];
        if (topics) {
            params.push(`?topics~${topics}`);
        }

        const logs = await conn.write('/log/print', params);

        // Batasi jumlah log yang dikembalikan
        const limitedLogs = logs.slice(0, parseInt(count));

        return {
            success: true,
            message: `Ditemukan ${limitedLogs.length} log entries`,
            data: limitedLogs
        };
    } catch (error) {
        logger.error(`Error getting system logs: ${error.message}`);
        return { success: false, message: `Gagal ambil system logs: ${error.message}`, data: [] };
    }
}

// Fungsi untuk mendapatkan daftar profile PPPoE
async function getPPPoEProfiles(routerConfig = null) {
    try {
        const routerId = routerConfig ? routerConfig.id : 'default';
        const cacheKey = `mikrotik:pppoe:profiles:${routerId}`;

        // Coba ambil dari cache
        const cachedProfiles = cacheManager.get(cacheKey);
        if (cachedProfiles) {
            return {
                success: true,
                message: `Ditemukan ${cachedProfiles.length} PPPoE profile (cached)`,
                data: cachedProfiles
            };
        }

        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error(`No Mikrotik connection available for router ${routerId}`);
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: [] };
        }

        // Dapatkan profile PPPoE - proplist optimized
        const profiles = await conn.write('/ppp/profile/print', ['=.proplist=.id,name,local-address,remote-address,rate-limit,comment']);
        
        // Simpan ke cache selama 5 menit
        cacheManager.set(cacheKey, profiles, 5 * 60 * 1000);

        return {
            success: true,
            message: `Ditemukan ${profiles.length} PPPoE profile`,
            data: profiles
        };
    } catch (error) {
        logger.error(`Error getting PPPoE profiles: ${error.message}`);
        return { success: false, message: `Gagal ambil data PPPoE profile: ${error.message}`, data: [] };
    }
}

// Fungsi untuk mendapatkan detail profile PPPoE
async function getPPPoEProfileDetail(id, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: null };
        }

        const profiles = await conn.write('/ppp/profile/print', [`?.id=${id}`]);
        if (profiles.length === 0) {
            return { success: false, message: 'Profile tidak ditemukan', data: null };
        }

        return {
            success: true,
            message: 'Detail profile berhasil diambil',
            data: profiles[0]
        };
    } catch (error) {
        logger.error(`Error getting PPPoE profile detail: ${error.message}`);
        return { success: false, message: `Gagal ambil detail profile: ${error.message}`, data: null };
    }
}

// Fungsi untuk mendapatkan daftar profile hotspot
async function getHotspotProfiles(routerConfig = null) {
    try {
        const routerId = routerConfig ? routerConfig.id : 'default';
        const cacheKey = `mikrotik:hotspot:profiles:${routerId}`;

        // Coba ambil dari cache
        const cachedProfiles = cacheManager.get(cacheKey);
        if (cachedProfiles) {
            return {
                success: true,
                message: `Ditemukan ${cachedProfiles.length} profile hotspot (cached)`,
                data: cachedProfiles
            };
        }

        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error(`No Mikrotik connection available for router ${routerId}`);
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: [] };
        }

        // Dapatkan profile hotspot - proplist optimized
        const profiles = await conn.write('/ip/hotspot/user/profile/print', ['=.proplist=.id,name,rate-limit,shared-users,status-autorefresh,comment']);
        
        // Simpan ke cache selama 5 menit
        cacheManager.set(cacheKey, profiles, 5 * 60 * 1000);

        return {
            success: true,
            message: `Ditemukan ${profiles.length} profile hotspot`,
            data: profiles
        };
    } catch (error) {
        logger.error(`Error getting hotspot profiles: ${error.message}`);
        return { success: false, message: `Gagal ambil data profile hotspot: ${error.message}`, data: [] };
    }
}

// Fungsi untuk mendapatkan detail profile hotspot
async function getHotspotProfileDetail(id, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: null };
        }

        const result = await conn.write('/ip/hotspot/user/profile/print', [
            '?.id=' + id
        ]);

        if (result && result.length > 0) {
            return { success: true, data: result[0] };
        } else {
            return { success: false, message: 'Profile tidak ditemukan', data: null };
        }
    } catch (error) {
        logger.error(`Error getting hotspot profile detail: ${error.message}`);
        return { success: false, message: `Gagal ambil detail profile: ${error.message}`, data: null };
    }
}

// Fungsi untuk mendapatkan daftar server hotspot
async function getHotspotServers(routerConfig = null) {
    try {
        const routerId = routerConfig ? routerConfig.id : 'default';
        const cacheKey = `mikrotik:hotspot:servers:${routerId}`;

        // Coba ambil dari cache
        const cachedServers = cacheManager.get(cacheKey);
        if (cachedServers) {
            return {
                success: true,
                message: 'Ditemukan server hotspot (cached)',
                data: cachedServers
            };
        }

        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: [] };
        }

        const result = await conn.write('/ip/hotspot/print');

        if (result && Array.isArray(result)) {
            const servers = result.map(server => ({
                id: server['.id'],
                name: server.name,
                interface: server.interface,
                profile: server.profile,
                address: server['address-pool'] || '',
                disabled: server.disabled === 'true'
            }));

            // Simpan ke cache selama 10 menit
            cacheManager.set(cacheKey, servers, 10 * 60 * 1000);

            return {
                success: true,
                data: servers
            };
        } else {
            return { success: false, message: 'Gagal mendapatkan server hotspot', data: [] };
        }
    } catch (error) {
        logger.error(`Error getting hotspot servers: ${error.message}`);
        return { success: false, message: error.message, data: [] };
    }
}

// Fungsi untuk memutus koneksi user hotspot aktif
async function disconnectHotspotUser(username, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        }

        // Cari ID koneksi aktif berdasarkan username
        const activeUsers = await conn.write('/ip/hotspot/active/print', [
            '?user=' + username
        ]);

        if (!activeUsers || activeUsers.length === 0) {
            return { success: false, message: `User ${username} tidak ditemukan atau tidak aktif` };
        }

        // Putus koneksi user dengan ID yang ditemukan
        await conn.write('/ip/hotspot/active/remove', [
            '=.id=' + activeUsers[0]['.id']
        ]);

        logger.info(`Disconnected hotspot user: ${username}`);
        return { success: true, message: `Berhasil memutus koneksi user ${username}` };
    } catch (error) {
        logger.error(`Error disconnecting hotspot user: ${error.message}`);
        return { success: false, message: error.message };
    }
}

// Fungsi untuk kick user PPPoE
async function kickPPPoEUser(username, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        // Cari sesi aktif user
        const activeSessions = await conn.write('/ppp/active/print', [
            '?name=' + username
        ]);
        if (activeSessions.length === 0) {
            return { success: false, message: 'User tidak sedang online' };
        }
        // Hapus semua sesi aktif user ini
        for (const session of activeSessions) {
            await conn.write('/ppp/active/remove', [
                '=.id=' + session['.id']
            ]);
        }
        return { success: true, message: `User ${username} berhasil di-kick dari PPPoE` };
    } catch (error) {
        return { success: false, message: `Gagal kick user: ${error.message}` };
    }
}

// Fungsi untuk menambahkan profile hotspot
async function addHotspotProfile(profileData, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) throw new Error('Koneksi ke Mikrotik gagal');

        const params = [
            '=name=' + profileData.name
        ];

        if (profileData['rate-limit']) params.push('=rate-limit=' + profileData['rate-limit']);
        if (profileData['shared-users']) params.push('=shared-users=' + profileData['shared-users']);
        if (profileData['status-autorefresh']) params.push('=status-autorefresh=' + profileData['status-autorefresh']);
        if (profileData.comment) params.push('=comment=' + profileData.comment);

        await conn.write('/ip/hotspot/user/profile/add', params);

        // Invalidate cache
        const routerId = routerConfig ? routerConfig.id : 'default';
        cacheManager.del(`mikrotik:hotspot:profiles:${routerId}`);

        return { success: true };
    } catch (error) {
        logger.error(`Error adding hotspot profile: ${error.message}`);
        return { success: false, message: error.message };
    }
}

// Fungsi untuk edit profile hotspot
async function editHotspotProfile(profileData) {
    try {
        const conn = await getMikrotikConnection();
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        }

        const {
            id,
            name,
            comment,
            rateLimit,
            rateLimitUnit,
            sessionTimeout,
            sessionTimeoutUnit,
            idleTimeout,
            idleTimeoutUnit,
            localAddress,
            remoteAddress,
            dnsServer,
            parentQueue,
            addressList,
            sharedUsers
        } = profileData;

        const params = [
            '=.id=' + id,
            '=name=' + name
        ];

        if (comment !== undefined) params.push('=comment=' + comment);
        if (rateLimit && rateLimitUnit) params.push('=rate-limit=' + rateLimit + rateLimitUnit);
        else if (rateLimit === '') params.push('=rate-limit=');
        if (sessionTimeout && sessionTimeoutUnit) params.push('=session-timeout=' + sessionTimeout + sessionTimeoutUnit);
        else if (sessionTimeout === '') params.push('=session-timeout=');
        if (idleTimeout && idleTimeoutUnit) params.push('=idle-timeout=' + idleTimeout + idleTimeoutUnit);
        else if (idleTimeout === '') params.push('=idle-timeout=');
        if (localAddress !== undefined) params.push('=local-address=' + localAddress);
        if (remoteAddress !== undefined) params.push('=remote-address=' + remoteAddress);
        if (dnsServer !== undefined) params.push('=dns-server=' + dnsServer);
        if (parentQueue !== undefined) params.push('=parent-queue=' + parentQueue);
        if (addressList !== undefined) params.push('=address-list=' + addressList);
        if (sharedUsers !== undefined) params.push('=shared-users=' + sharedUsers);

        await conn.write('/ip/hotspot/user/profile/set', params);

        // Invalidate cache
        cacheManager.delete('mikrotik:hotspot:profiles');

        return { success: true, message: 'Profile hotspot berhasil diupdate' };
    } catch (error) {
        logger.error(`Error editing hotspot profile: ${error.message}`);
        return { success: false, message: `Gagal mengupdate profile: ${error.message}` };
    }
}

// Fungsi untuk hapus profile hotspot
async function deleteHotspotProfile(id, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) throw new Error('Koneksi ke Mikrotik gagal');

        await conn.write('/ip/hotspot/user/profile/remove', ['=.id=' + id]);

        // Invalidate cache
        const routerId = routerConfig ? routerConfig.id : 'default';
        cacheManager.del(`mikrotik:hotspot:profiles:${routerId}`);

        return { success: true };
    } catch (error) {
        logger.error(`Error deleting hotspot profile: ${error.message}`);
        return { success: false, message: `Gagal menghapus profile: ${error.message}` };
    }
}

// Fungsi untuk mendapatkan firewall rules
async function getFirewallRules(chain = '') {
    try {
        const conn = await getMikrotikConnection();
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: [] };
        }

        const params = [];
        if (chain) {
            params.push(`?chain=${chain}`);
        }

        const rules = await conn.write('/ip/firewall/filter/print', params);
        return {
            success: true,
            message: `Ditemukan ${rules.length} firewall rule${chain ? ` untuk chain ${chain}` : ''}`,
            data: rules
        };
    } catch (error) {
        logger.error(`Error getting firewall rules: ${error.message}`);
        return { success: false, message: `Gagal ambil data firewall rule: ${error.message}`, data: [] };
    }
}

// Fungsi untuk restart router
async function restartRouter(routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        }

        await conn.write('/system/reboot');
        return { success: true, message: 'Router akan restart dalam beberapa detik' };
    } catch (error) {
        logger.error(`Error restarting router: ${error.message}`);
        return { success: false, message: `Gagal restart router: ${error.message}` };
    }
}

// Fungsi untuk mendapatkan identity router
async function getRouterIdentity(routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: null };
        }

        const identity = await conn.write('/system/identity/print');
        return {
            success: true,
            message: 'Identity router berhasil diambil',
            data: identity[0]
        };
    } catch (error) {
        logger.error(`Error getting router identity: ${error.message}`);
        return { success: false, message: `Gagal ambil identity router: ${error.message}`, data: null };
    }
}

// Fungsi untuk set identity router
async function setRouterIdentity(name, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal' };
        }

        await conn.write('/system/identity/set', [
            `=name=${name}`
        ]);

        return { success: true, message: `Identity router berhasil diubah menjadi: ${name}` };
    } catch (error) {
        logger.error(`Error setting router identity: ${error.message}`);
        return { success: false, message: `Gagal mengubah identity router: ${error.message}` };
    }
}

// Fungsi untuk mendapatkan clock router
async function getRouterClock(routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) {
            logger.error('No Mikrotik connection available');
            return { success: false, message: 'Koneksi ke Mikrotik gagal', data: null };
        }

        const clock = await conn.write('/system/clock/print');
        return {
            success: true,
            message: 'Clock router berhasil diambil',
            data: clock[0]
        };
    } catch (error) {
        logger.error(`Error getting router clock: ${error.message}`);
        return { success: false, message: `Gagal ambil clock router: ${error.message}`, data: null };
    }
}

// Fungsi untuk mendapatkan semua user (hotspot + PPPoE)
async function getAllUsers(routerConfig = null) {
    try {
        // Ambil user hotspot
        const hotspotResult = await getActiveHotspotUsers(routerConfig);
        const hotspotUsers = hotspotResult.success ? hotspotResult.data : [];

        // Ambil user PPPoE aktif
        const pppoeResult = await getActivePPPoEConnections(routerConfig);
        const pppoeUsers = pppoeResult.success ? pppoeResult.data : [];

        // Ambil user PPPoE offline
        const offlineResult = await getInactivePPPoEUsers(routerConfig);
        const offlineUsers = offlineResult.success ? offlineResult.data : [];

        return {
            success: true,
            message: `Total: ${hotspotUsers.length} hotspot aktif, ${pppoeUsers.length} PPPoE aktif, ${offlineUsers.length} PPPoE offline`,
            data: {
                hotspotActive: hotspotUsers,
                pppoeActive: pppoeUsers,
                pppoeOffline: offlineUsers,
                totalActive: hotspotUsers.length + pppoeUsers.length,
                totalOffline: offlineUsers.length
            }
        };
    } catch (error) {
        logger.error(`Error getting all users: ${error.message}`);
        return { success: false, message: `Gagal ambil data semua user: ${error.message}`, data: null };
    }
}

// ...

/**
 * Helper: Retry otomatis untuk operasi kritikal MikroTik.
 * Jika gagal, koneksi di-reset dan dicoba ulang hingga maxRetries kali.
 * @param {Function} operation - Fungsi async yang akan dijalankan
 * @param {object|null} routerConfig - Konfigurasi router untuk invalidasi yang tepat
 * @param {number} maxRetries - Jumlah maksimum percobaan
 */
async function withMikrotikRetry(operation, routerConfig = null, maxRetries = 2) {
    let lastError;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await operation();
        } catch (err) {
            lastError = err;
            if (attempt < maxRetries) {
                logger.warn(`[MikroTik] Operasi gagal (percobaan ${attempt}/${maxRetries}): ${err.message}. Retry dalam 1.5 detik...`);
                // Force-invalidate koneksi agar getMikrotikConnection() reconnect
                if (routerConfig && routerConfig.id) {
                    routerConnections.delete(routerConfig.id);
                    lastAliveCheck.delete(`alive:${routerConfig.id}`);
                } else {
                    mikrotikConnection = null;
                    lastAliveCheck.delete('alive:default');
                }
                await new Promise(r => setTimeout(r, 1500));
            }
        }
    }
    throw lastError;
}

// API Helper: Tambah user PPPoE
async function addPPPoEUser({ username, password, profile, static_ip, comment, router_id }, routerConfig = null) {
    // If router_id is provided in the object, fetch the config
    if (router_id && !routerConfig) {
        routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
    }

    const mode = getSetting('user_auth_mode', 'mikrotik');
    if (mode === 'radius') {
        return await addPPPoEUserRadius({ username, password });
    } else {
        return await addPPPoESecret(username, password, profile, static_ip, comment, routerConfig);
    }
}

// Update user hotspot (password dan profile)
async function updateHotspotUser(username, password, profile, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) throw new Error('Koneksi ke Mikrotik gagal');
        // Cari .id user berdasarkan username
        const users = await conn.write('/ip/hotspot/user/print', [
            '?name=' + username
        ]);
        if (!users.length) throw new Error('User tidak ditemukan');
        const id = users[0]['.id'];
        // Update password dan profile
        await conn.write('/ip/hotspot/user/set', [
            '=numbers=' + id,
            '=password=' + password,
            '=profile=' + profile
        ]);
        return true;
    } catch (err) {
        throw err;
    }
}

// Fungsi untuk generate voucher hotspot secara massal (versi lama - dihapus)
// Fungsi ini diganti dengan fungsi generateHotspotVouchers yang lebih lengkap di bawah

// Fungsi untuk menambah profile PPPoE
async function addPPPoEProfile(profileData) {
    try {
        const conn = await getMikrotikConnection();
        if (!conn) throw new Error('Koneksi ke Mikrotik gagal');

        const params = [
            '=name=' + profileData.name
        ];

        // Tambahkan field opsional jika ada
        if (profileData['rate-limit']) params.push('=rate-limit=' + profileData['rate-limit']);
        if (profileData['local-address']) params.push('=local-address=' + profileData['local-address']);
        if (profileData['remote-address']) params.push('=remote-address=' + profileData['remote-address']);
        if (profileData['dns-server']) params.push('=dns-server=' + profileData['dns-server']);
        if (profileData['parent-queue']) params.push('=parent-queue=' + profileData['parent-queue']);
        if (profileData['address-list']) params.push('=address-list=' + profileData['address-list']);
        if (profileData.comment) params.push('=comment=' + profileData.comment);
        if (profileData['bridge-learning'] && profileData['bridge-learning'] !== 'default') params.push('=bridge-learning=' + profileData['bridge-learning']);
        if (profileData['use-mpls'] && profileData['use-mpls'] !== 'default') params.push('=use-mpls=' + profileData['use-mpls']);
        if (profileData['use-compression'] && profileData['use-compression'] !== 'default') params.push('=use-compression=' + profileData['use-compression']);
        if (profileData['use-encryption'] && profileData['use-encryption'] !== 'default') params.push('=use-encryption=' + profileData['use-encryption']);
        if (profileData['only-one'] && profileData['only-one'] !== 'default') params.push('=only-one=' + profileData['only-one']);
        if (profileData['change-tcp-mss'] && profileData['change-tcp-mss'] !== 'default') params.push('=change-tcp-mss=' + profileData['change-tcp-mss']);

        await conn.write('/ppp/profile/add', params);

        // Invalidate cache
        cacheManager.delete('mikrotik:pppoe:profiles');

        return { success: true };
    } catch (error) {
        logger.error(`Error adding PPPoE profile: ${error.message}`);
        return { success: false, message: error.message };
    }
}

// Fungsi untuk edit profile PPPoE
async function editPPPoEProfile(profileData, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) throw new Error('Koneksi ke Mikrotik gagal');

        const params = [
            '=.id=' + profileData.id
        ];

        // Tambahkan field yang akan diupdate
        if (profileData.name) params.push('=name=' + profileData.name);
        if (profileData['rate-limit'] !== undefined) params.push('=rate-limit=' + profileData['rate-limit']);
        if (profileData['local-address'] !== undefined) params.push('=local-address=' + profileData['local-address']);
        if (profileData['remote-address'] !== undefined) params.push('=remote-address=' + profileData['remote-address']);
        if (profileData['dns-server'] !== undefined) params.push('=dns-server=' + profileData['dns-server']);
        if (profileData['parent-queue'] !== undefined) params.push('=parent-queue=' + profileData['parent-queue']);
        if (profileData['address-list'] !== undefined) params.push('=address-list=' + profileData['address-list']);
        if (profileData.comment !== undefined) params.push('=comment=' + profileData.comment);
        if (profileData['bridge-learning'] !== undefined) params.push('=bridge-learning=' + profileData['bridge-learning']);
        if (profileData['use-mpls'] !== undefined) params.push('=use-mpls=' + profileData['use-mpls']);
        if (profileData['use-compression'] !== undefined) params.push('=use-compression=' + profileData['use-compression']);
        if (profileData['use-encryption'] !== undefined) params.push('=use-encryption=' + profileData['use-encryption']);
        if (profileData['only-one'] !== undefined) params.push('=only-one=' + profileData['only-one']);
        if (profileData['change-tcp-mss'] !== undefined) params.push('=change-tcp-mss=' + profileData['change-tcp-mss']);

        await conn.write('/ppp/profile/set', params);

        // Invalidate cache for specific router
        const routerId = routerConfig ? routerConfig.id : 'default';
        cacheManager.del(`mikrotik:pppoe:profiles:${routerId}`);

        return { success: true };
    } catch (error) {
        logger.error(`Error editing PPPoE profile: ${error.message}`);
        return { success: false, message: error.message };
    }
}

// Fungsi untuk hapus profile PPPoE
async function deletePPPoEProfile(id, routerConfig = null) {
    try {
        const conn = await getMikrotikConnection(routerConfig);
        if (!conn) throw new Error('Koneksi ke Mikrotik gagal');

        await conn.write('/ppp/profile/remove', ['=.id=' + id]);

        // Invalidate cache for specific router
        const routerId = routerConfig ? routerConfig.id : 'default';
        cacheManager.del(`mikrotik:pppoe:profiles:${routerId}`);

        return { success: true };
    } catch (error) {
        logger.error(`Error deleting PPPoE profile: ${error.message}`);
        return { success: false, message: error.message };
    }
}

// Fungsi untuk generate hotspot vouchers
async function generateHotspotVouchers(count, prefix, profile, server, validUntil, price, charType = 'alphanumeric', _routerConfig = null, limitUptime = '') {
    try {
        const conn = await getMikrotikConnection();
        if (!conn) {
            logger.error('Tidak dapat terhubung ke Mikrotik');
            return { success: false, message: 'Tidak dapat terhubung ke Mikrotik', vouchers: [] };
        }

        // Get voucher generation settings from database
        const voucherSettings = await getVoucherGenerationSettings();

        // Fungsi untuk generate random string berdasarkan jenis karakter
        function randomString(length, charType = 'alphanumeric') {
            let chars;
            switch (charType) {
                case 'numeric':
                    chars = '0123456789';
                    break;
                case 'alphabetic':
                    chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
                    break;
                case 'alphanumeric':
                default:
                    chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
                    break;
            }
            let str = '';
            for (let i = 0; i < length; i++) {
                str += chars.charAt(Math.floor(Math.random() * chars.length));
            }
            return str;
        }

        const vouchers = [];

        // Log untuk debugging
        logger.info(`Generating ${count} vouchers with prefix ${prefix} and profile ${profile}`);

        for (let i = 0; i < count; i++) {
            // Generate username and password based on settings
            const usernameLength = parseInt(voucherSettings.username_length || 4);
            const charTypeSetting = voucherSettings.char_type || charType;
            const accountType = voucherSettings.account_type || 'voucher';

            const username = prefix + randomString(usernameLength, charTypeSetting);

            // Generate password berdasarkan tipe akun
            let password;
            if (accountType === 'voucher') {
                // Voucher: password sama dengan username
                password = username;
            } else {
                // Member: password berbeda dari username
                const passwordLength = parseInt(voucherSettings.password_length_separate || 6);
                password = randomString(passwordLength, 'alphanumeric');
            }

            try {
                // Tambahkan user hotspot ke Mikrotik
                const params = [
                    `=name=${username}`,
                    `=password=${password}`,
                    `=profile=${profile}`,
                    `=comment=voucher`
                ];

                // Batas total waktu online (mis. '48h')
                if (limitUptime) {
                    params.push(`=limit-uptime=${limitUptime}`);
                }

                // Tambahkan server jika bukan 'all'
                if (server && server !== 'all') {
                    params.push(`=server=${server}`);
                }

                // Tambahkan user hotspot
                await conn.write('/ip/hotspot/user/add', params);

                // Tambahkan ke array vouchers
                vouchers.push({
                    username,
                    password,
                    profile,
                    server: server !== 'all' ? server : 'all',
                    createdAt: new Date(),
                    price: price, // Tambahkan harga ke data voucher
                    account_type: accountType // Tambahkan tipe akun
                });

                logger.info(`${accountType === 'voucher' ? 'Voucher' : 'Member'} created: ${username} (password: ${password})`);
            } catch (err) {
                logger.error(`Failed to create voucher ${username}: ${err.message}`);
                // Lanjutkan ke voucher berikutnya
            }
        }

        logger.info(`Successfully generated ${vouchers.length} vouchers`);

        return {
            success: true,
            message: `Berhasil membuat ${vouchers.length} voucher`,
            vouchers: vouchers
        };
    } catch (error) {
        logger.error(`Error generating vouchers: ${error.message}`);
        return {
            success: false,
            message: `Gagal generate voucher: ${error.message}`,
            vouchers: []
        };
    }
}

// Fungsi untuk mengambil pengaturan generate voucher dari database
async function getVoucherGenerationSettings() {
    try {
        const sqlite3 = require('sqlite3').verbose();
        const db = new sqlite3.Database('./data/billing.db');

        return new Promise((resolve, reject) => {
            db.all("SELECT setting_key, setting_value FROM voucher_generation_settings", (err, rows) => {
                if (err) {
                    console.log('⚠️ voucher_generation_settings table not found, using defaults');
                    resolve({});
                    return;
                }

                const settings = {};
                rows.forEach(row => {
                    settings[row.setting_key] = row.setting_value;
                });

                db.close();
                resolve(settings);
            });
        });
    } catch (error) {
        console.error('Error getting voucher generation settings:', error);
        return {};
    }
}

// Fungsi untuk test generate voucher (tanpa menyimpan ke Mikrotik)
async function generateTestVoucher(settings) {
    try {
        // Fungsi untuk generate random string berdasarkan jenis karakter
        function randomString(length, charType = 'alphanumeric') {
            let chars;
            switch (charType) {
                case 'numeric':
                    chars = '0123456789';
                    break;
                case 'alphabetic':
                    chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
                    break;
                case 'alphanumeric':
                default:
                    chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
                    break;
            }
            let str = '';
            for (let i = 0; i < length; i++) {
                str += chars.charAt(Math.floor(Math.random() * chars.length));
            }
            return str;
        }

        // Generate username berdasarkan format
        let username;
        const usernameLength = parseInt(settings.username_length || 4);
        const charType = settings.char_type || 'alphanumeric';
        const usernameFormat = settings.username_format || 'V{timestamp}';

        switch (usernameFormat) {
            case 'V{timestamp}':
                const timestamp = Date.now().toString().slice(-6);
                username = 'V' + timestamp + randomString(usernameLength, charType);
                break;
            case 'V{random}':
                username = 'V' + randomString(usernameLength, charType);
                break;
            case '{random}':
                username = randomString(usernameLength, charType);
                break;
            default:
                username = 'V' + randomString(usernameLength, charType);
        }

        // Generate password berdasarkan tipe akun
        let password;
        const accountType = settings.account_type || 'voucher';

        if (accountType === 'voucher') {
            // Voucher: password sama dengan username
            password = username;
        } else {
            // Member: password berbeda dari username
            const passwordLength = parseInt(settings.password_length_separate || 6);
            password = randomString(passwordLength, 'alphanumeric');
        }

        return {
            success: true,
            username: username,
            password: password,
            account_type: accountType,
            message: `Test generate ${accountType} berhasil`
        };

    } catch (error) {
        return {
            success: false,
            message: 'Gagal test generate voucher: ' + error.message
        };
    }
}

// --- Watcher settings.json untuk reset koneksi Mikrotik jika setting berubah ---
const settingsPath = path.join(process.cwd(), 'settings.json');
let lastMikrotikConfig = {};

function getCurrentMikrotikConfig() {
    return {
        host: getSetting('mikrotik_host', '192.168.8.1'),
        port: getSetting('mikrotik_port', '8728'),
        user: getSetting('mikrotik_user', 'admin'),
        password: getSetting('mikrotik_password', 'admin')
    };
}

function mikrotikConfigChanged(newConfig, oldConfig) {
    return (
        newConfig.host !== oldConfig.host ||
        newConfig.port !== oldConfig.port ||
        newConfig.user !== oldConfig.user ||
        newConfig.password !== oldConfig.password
    );
}

// Inisialisasi config awal
lastMikrotikConfig = getCurrentMikrotikConfig();

fs.watchFile(settingsPath, { interval: 2000 }, (curr, prev) => {
    try {
        const newConfig = getCurrentMikrotikConfig();
        if (mikrotikConfigChanged(newConfig, lastMikrotikConfig)) {
            logger.info('Konfigurasi Mikrotik di settings.json berubah, reset koneksi Mikrotik...');
            mikrotikConnection = null;
            lastMikrotikConfig = newConfig;
        }
    } catch (e) {
        logger.error('Gagal cek perubahan konfigurasi Mikrotik:', e.message);
    }
});

// Fungsi untuk mengekstrak router config dari parameter bot (parameter terakhir)
async function extractRouterFromParams(params) {
    if (!params || params.length === 0) {
        return { params, routerConfig: null };
    }

    const possibleRouterName = params[params.length - 1];
    try {
        const routers = await dbAll('SELECT * FROM routers WHERE is_active = 1');
        const matchedRouter = routers.find(r => r.name.toLowerCase() === possibleRouterName.toLowerCase());

        if (matchedRouter) {
            // Hapus nama router dari params
            params.pop();
            return { params, routerConfig: matchedRouter };
        }
    } catch (error) {
        logger.error(`Error in extractRouterFromParams: ${error.message}`);
    }

    // Jika tidak match, gunakan router default atau yang pertama
    return { params, routerConfig: null };
}

module.exports = {
    setSock,
    getInterfaceTraffic,
    getPPPoEUsers,
    addPPPoEUser,
    editPPPoEUser,
    deletePPPoEUser,
    connectToMikrotik,
    getMikrotikConnection,
    getActivePPPoEConnections,
    getOfflinePPPoEUsers,
    getInactivePPPoEUsers,
    getRouterResources,
    getResourceInfo,
    getActiveHotspotUsers,
    addHotspotUser,
    deleteHotspotUser,
    addPPPoESecret,
    deletePPPoESecret,
    setPPPoEProfile,
    monitorPPPoEConnections,
    getPPPoETraffic,
    generateHotspotVouchers,
    generateTestVoucher,
    getVoucherGenerationSettings,
    getInterfaces,
    getInterfaceDetail,
    setInterfaceStatus,
    getIPAddresses,
    addIPAddress,
    deleteIPAddress,
    getRoutes,
    addRoute,
    deleteRoute,
    getDHCPLeases,
    getDHCPServers,
    pingHost,
    getSystemLogs,
    getMikrotikPPPoEStats,
    getAllMikrotikPPPoEStats,
    getPPPoEProfiles,
    getHotspotProfiles,
    getFirewallRules,
    restartRouter,
    getRouterIdentity,
    setRouterIdentity,
    getRouterClock,
    getAllUsers,
    updateHotspotUser,
    addPPPoEProfile,
    editPPPoEProfile,
    deletePPPoEProfile,
    getPPPoEProfileDetail,
    getHotspotProfileDetail,
    addHotspotProfile,
    editHotspotProfile,
    deleteHotspotProfile,
    getHotspotServers,
    getPPPoEUserByUsername,
    getSystemResources,
    getSystemInfo,
    disconnectHotspotUser,
    kickPPPoEUser,
    extractRouterFromParams,
    setPPPoESecretDisabled,
    getAllActiveUsage,
    MikrotikRestClient,
    // RADIUS-specific exports
    testRadiusConnection,
    resetRadiusPool,
    addPPPoEUserRadius,
    editPPPoEUserRadius,
    deletePPPoEUserRadius,
    setPPPoEProfileRadius,
    setPPPoESecretDisabledRadius,
    getPPPoEUserByUsernameRadius,
    getActivePPPoEConnectionsRadius
};
