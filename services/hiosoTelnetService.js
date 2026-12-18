const net = require('net');
const logger = require('../config/logger');

const DEFAULT_TELNET_PORT = 23;
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_CMD_TIMEOUT_MS = 2500;
const DEFAULT_BUDGET_MS = 12000;

// Serialisasi sesi Telnet per IP OLT karena HiOSO HA7304 membatasi sesi Telnet bersamaan
const telnetInFlight = new Map();

/**
 * Hapus byte negosiasi IAC Telnet dan jawab DO->WONT, WILL->DONT agar prompt CLI langsung muncul.
 */
function stripTelnetIac(buf, sock) {
    const out = [];
    for (let i = 0; i < buf.length; i++) {
        if (buf[i] === 0xff && i + 2 < buf.length) {
            const cmd = buf[i + 1];
            const opt = buf[i + 2];
            if (sock && !sock.destroyed) {
                if (cmd === 0xfd) sock.write(Buffer.from([0xff, 0xfc, opt])); // DO -> WONT
                else if (cmd === 0xfb) sock.write(Buffer.from([0xff, 0xfe, opt])); // WILL -> DONT
            }
            i += 2;
        } else if (buf[i] !== 0x00) {
            out.push(buf[i]);
        }
    }
    return Buffer.from(out).toString('utf8');
}

function cleanTimestamp(val) {
    if (!val) return null;
    const s = String(val).trim();
    if (!s || s === '--' || /^0{4}-0{2}-0{2}/.test(s) || /^1970-01-01/.test(s)) return null;
    return s;
}

/**
 * Parse output dari perintah `show onu info epon 0/<pon> <onu>` di HiOSO HA7304.
 * Mengembalikan objek { last_online, last_offline, offline_count, uptime, name } atau null jika kosong.
 */
function parseHiosoOnuInfoOutput(text) {
    if (!text) return null;
    const lines = String(text).split(/\r?\n/);
    const data = {};
    for (const rawLine of lines) {
        const m = rawLine.match(/^\s*([A-Za-z0-9 _-]+?)\s*:\s*(.*?)\s*$/);
        if (!m) continue;
        const key = m[1].trim().toLowerCase();
        const val = m[2].trim();
        if (key === 'last-uptime' || key === 'last uptime') {
            data.last_online = cleanTimestamp(val);
        } else if (key === 'last-offtime' || key === 'last offtime') {
            data.last_offline = cleanTimestamp(val);
        } else if (key === 'first-uptime' || key === 'first uptime') {
            data.first_online = cleanTimestamp(val);
        } else if (key === 'offlineeventcnt' || key === 'offline case count') {
            if (/^\d+$/.test(val)) data.offline_count = parseInt(val, 10);
        } else if (key === 'onlinetime' || key === 'current online time') {
            if (val && val !== '--') data.uptime = val;
        } else if (key === 'onu name' || key === 'name') {
            if (val && val !== '--' && val.toUpperCase() !== 'NA') data.name = val;
        } else if (key === 'offline reason' || key === 'offlinereason') {
            if (val && val !== '--') data.offline_reason = val;
        }
    }
    if (
        data.last_online === undefined &&
        data.last_offline === undefined &&
        data.offline_count === undefined &&
        data.offline_reason === undefined
    ) {
        return null;
    }
    return data;
}

/**
 * Parse index ONU EPON "0/1:9" menjadi { pon: "1", onu: "9" }.
 */
function parseEponIndex(index) {
    const m = String(index || '').match(/^0\/(\d+):(\d+)$/);
    if (!m) return null;
    return { pon: m[1], onu: m[2] };
}

/**
 * Koneksi Telnet ringan untuk HiOSO HA7304 dengan auto-exit bersih.
 */
class HiosoTelnetClient {
    constructor(host, { port = DEFAULT_TELNET_PORT, username = 'admin', password = '', connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS } = {}) {
        this.host = host;
        this.port = port;
        this.username = username || 'admin';
        this.password = password || '';
        this.connectTimeoutMs = connectTimeoutMs;
        this.sock = null;
        this.buffer = '';
        this.waiter = null;
        this.closed = false;
    }

    connect() {
        return new Promise((resolve, reject) => {
            const sock = net.createConnection({ host: this.host, port: this.port });
            this.sock = sock;

            const connTimer = setTimeout(() => {
                sock.destroy();
                reject(new Error(`Telnet timeout ke ${this.host}:${this.port}`));
            }, this.connectTimeoutMs);

            sock.once('connect', () => {
                clearTimeout(connTimer);
                resolve();
            });

            sock.on('data', (chunk) => {
                const text = stripTelnetIac(chunk, sock);
                this.buffer += text;
                if (this.waiter) {
                    this._checkWaiter();
                }
            });

            sock.on('error', (err) => {
                clearTimeout(connTimer);
                this.closed = true;
                if (this.waiter) {
                    const w = this.waiter;
                    this.waiter = null;
                    clearTimeout(w.timer);
                    w.reject(err);
                } else {
                    reject(err);
                }
            });

            sock.on('close', () => {
                this.closed = true;
                if (this.waiter) {
                    const w = this.waiter;
                    this.waiter = null;
                    clearTimeout(w.timer);
                    w.resolve(this.buffer);
                }
            });
        });
    }

    _checkWaiter() {
        const w = this.waiter;
        if (!w) return;
        if (/Enter Key To Continue/i.test(this.buffer)) {
            this.buffer = this.buffer.replace(/---*\s*Enter Key To Continue\s*---*/gi, '');
            if (this.sock && !this.sock.destroyed) this.sock.write('q');
            return;
        }
        if (w.regex.test(this.buffer)) {
            this.waiter = null;
            clearTimeout(w.timer);
            const out = this.buffer;
            this.buffer = '';
            w.resolve(out);
        }
    }

    waitFor(regex, timeoutMs = DEFAULT_CMD_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            if (this.closed) return reject(new Error('Telnet connection closed'));
            if (regex.test(this.buffer)) {
                const out = this.buffer;
                this.buffer = '';
                return resolve(out);
            }
            const timer = setTimeout(() => {
                this.waiter = null;
                reject(new Error(`Telnet prompt timeout (${timeoutMs}ms)`));
            }, timeoutMs);
            this.waiter = { regex, resolve, reject, timer };
        });
    }

    async sendAndWait(cmd, regex = /[>#]\s*$/, timeoutMs = DEFAULT_CMD_TIMEOUT_MS) {
        if (!this.sock || this.sock.destroyed) throw new Error('Telnet socket not connected');
        this.buffer = '';
        this.sock.write(`${cmd}\r\n`);
        return await this.waitFor(regex, timeoutMs);
    }

    async login() {
        await this.waitFor(/username\s*:|login\s*:/i, 4000);
        const afterUser = await this.sendAndWait(this.username, /password\s*:/i, 3000);
        if (!/password\s*:/i.test(afterUser)) {
            throw new Error('Prompt password Telnet tidak muncul');
        }
        const afterPass = await this.sendAndWait(this.password, /([>#]\s*$|username\s*:|login\s*:|invalid|fail)/i, 4000);
        if (/username\s*:|login\s*:|invalid|fail/i.test(afterPass) && !/[>#]\s*$/.test(afterPass)) {
            throw new Error('Login Telnet ditolak OLT (periksa username/password OLT)');
        }
        if (/>\s*$/.test(afterPass)) {
            await this.sendAndWait('enable', /\r?\n[^\r\n]*#\s*$|#\s*$/, 3000);
        }
        // Beri jeda singkat untuk menguras prompt ganda (mis. "SERVER# \r\nSERVER# ") sebelum perintah pertama
        await new Promise((r) => setTimeout(r, 120));
        this.buffer = '';
    }

    async close() {
        if (!this.sock || this.sock.destroyed) return;
        try {
            this.sock.write('exit\r\nexit\r\n');
            await new Promise((r) => setTimeout(r, 150));
        } catch (_) {}
        try {
            this.sock.end();
            this.sock.destroy();
        } catch (_) {}
    }
}

/**
 * Lengkapi data `last_offline`, `last_online`, `offline_count` pada daftar ONU HiOSO EPON
 * lewat 1 sesi Telnet CLI singkat (khusus ONU yang sedang Offline agar cepat & ringan).
 *
 * - Tidak pernah melempar error ke pemanggil SNMP (gagal Telnet = return 0, SNMP tetap jalan).
 * - Menghormati batas waktu `budgetMs` agar total sync tidak pernah timeout.
 *
 * @param {Object} olt Row OLT dari database
 * @param {Array<Object>} onus Array ONU hasil SNMP (dimutasi in-place)
 * @param {Object} [opts]
 * @returns {Promise<{queried: number, enriched: number, skipped: number, error?: string}>}
 */
async function enrichOfflineOnus(olt, onus, opts = {}) {
    if (!olt || !olt.ip_address || !Array.isArray(onus) || onus.length === 0) {
        return { queried: 0, enriched: 0, skipped: 0 };
    }

    // Prioritaskan ONU offline yang belum punya last_offline, lalu ONU offline lainnya
    const offlineMissing = [];
    const offlineExisting = [];
    for (const onu of onus) {
        const isDown = !['up', 'online'].includes(String(onu.status || '').toLowerCase());
        if (!isDown || onu.stale_since) continue;
        if (!parseEponIndex(onu.index)) continue;
        if (!onu.last_offline) offlineMissing.push(onu);
        else offlineExisting.push(onu);
    }

    const targets = [...offlineMissing, ...offlineExisting];
    if (targets.length === 0) {
        return { queried: 0, enriched: 0, skipped: 0 };
    }

    const key = String(olt.ip_address);
    if (telnetInFlight.has(key)) {
        return { queried: 0, enriched: 0, skipped: targets.length, error: 'Telnet session already in progress' };
    }

    const budgetMs = Number(opts.budgetMs) || DEFAULT_BUDGET_MS;
    const job = (async () => {
        const started = Date.now();
        const client = new HiosoTelnetClient(olt.ip_address, {
            port: Number(olt.telnet_port) || DEFAULT_TELNET_PORT,
            username: olt.username || 'admin',
            password: olt.password || 'admin',
            connectTimeoutMs: Number(opts.connectTimeoutMs) || DEFAULT_CONNECT_TIMEOUT_MS
        });

        let queried = 0;
        let enriched = 0;
        try {
            await client.connect();
            await client.login();

            for (const onu of targets) {
                if (Date.now() - started >= budgetMs) break;
                const parsedIdx = parseEponIndex(onu.index);
                if (!parsedIdx) continue;
                queried++;
                try {
                    const out = await client.sendAndWait(
                        `show onu info epon 0/${parsedIdx.pon} ${parsedIdx.onu}`,
                        /\r?\n[^\r\n]*#\s*$/,
                        DEFAULT_CMD_TIMEOUT_MS
                    );
                    const info = parseHiosoOnuInfoOutput(out);
                    if (info) {
                        if (info.last_offline) onu.last_offline = info.last_offline;
                        if (info.last_online) onu.last_online = info.last_online;
                        if (info.offline_count != null) onu.offline_count = info.offline_count;
                        if (info.uptime) onu.uptime = info.uptime;
                        if (info.offline_reason && !onu.offline_reason) onu.offline_reason = info.offline_reason;
                        if (info.name && (!onu.name || onu.name === 'Unknown')) onu.name = info.name;
                        if (info.last_offline || info.last_online || info.offline_count != null) {
                            enriched++;
                        }
                    }
                } catch (cmdErr) {
                    logger.debug(`[HIOSO-TELNET] Gagal baca ONU ${onu.index} di ${olt.ip_address}: ${cmdErr.message}`);
                    if (client.closed) break;
                }
            }

            const elapsed = ((Date.now() - started) / 1000).toFixed(1);
            logger.info(`[HIOSO-TELNET] ${olt.ip_address}: ${enriched}/${queried} ONU offline diperkaya Last-offtime dalam ${elapsed}s (total offline: ${targets.length})`);
            return { queried, enriched, skipped: Math.max(0, targets.length - queried) };
        } catch (err) {
            logger.warn(`[HIOSO-TELNET] Lewati pengayaan Telnet untuk ${olt.ip_address}: ${err.message}`);
            return { queried, enriched, skipped: Math.max(0, targets.length - queried), error: err.message };
        } finally {
            await client.close();
        }
    })().finally(() => telnetInFlight.delete(key));

    telnetInFlight.set(key, job);
    return await job;
}

/**
 * Bersihkan nama ONU agar 100% aman untuk perintah CLI `onu <id> name <NAME>` (1 token tanpa spasi/karakter berbahaya, max 32 karakter).
 */
function sanitizeHiosoOnuName(rawName) {
    if (!rawName) return null;
    const cleaned = String(rawName)
        .trim()
        .replace(/\s+/g, '_')
        .replace(/[^A-Za-z0-9._-]/g, '')
        .replace(/_+/g, '_')
        .replace(/^[_-]+|[_-]+$/g, '')
        .slice(0, 32);
    return cleaned || null;
}

/**
 * Push satu atau banyak nama ONU ke OLT HiOSO HA7304 lewat 1 sesi Telnet CLI,
 * dikelompokkan per port PON dan diakhiri `write` agar permanen setelah OLT reboot.
 *
 * @param {Object} olt Row OLT dari database
 * @param {Array<{index: string, name: string}>} items Daftar ONU yang akan diberi nama
 * @param {Object} [opts]
 * @returns {Promise<{success: boolean, pushed: number, failed: number, saved: boolean, pushedItems: Array<{index: string, name: string}>, error?: string}>}
 */
async function pushOnuNames(olt, items, opts = {}) {
    if (!olt || !olt.ip_address) {
        return { success: false, pushed: 0, failed: 0, saved: false, pushedItems: [], error: 'Data OLT tidak valid' };
    }
    if (!Array.isArray(items) || items.length === 0) {
        return { success: true, pushed: 0, failed: 0, saved: false, pushedItems: [] };
    }

    // Kelompokkan per PON agar masuk `interface epon 0/<pon>` cukup sekali per port
    const byPon = new Map();
    let skippedInvalid = 0;
    for (const item of items) {
        const parsed = parseEponIndex(item && item.index);
        const safeName = sanitizeHiosoOnuName(item && item.name);
        if (!parsed || !safeName) {
            skippedInvalid++;
            continue;
        }
        if (!byPon.has(parsed.pon)) byPon.set(parsed.pon, []);
        byPon.get(parsed.pon).push({ index: item.index, pon: parsed.pon, onu: parsed.onu, name: safeName });
    }

    if (byPon.size === 0) {
        return { success: true, pushed: 0, failed: skippedInvalid, saved: false, pushedItems: [] };
    }

    const key = String(olt.ip_address);
    if (telnetInFlight.has(key)) {
        return { success: false, pushed: 0, failed: items.length, saved: false, pushedItems: [], error: 'Sesi Telnet ke OLT ini sedang dipakai, coba beberapa detik lagi.' };
    }

    const saveConfig = opts.saveConfig !== false;
    const job = (async () => {
        const started = Date.now();
        const client = new HiosoTelnetClient(olt.ip_address, {
            port: Number(olt.telnet_port) || DEFAULT_TELNET_PORT,
            username: olt.username || 'admin',
            password: olt.password || 'admin',
            connectTimeoutMs: Number(opts.connectTimeoutMs) || DEFAULT_CONNECT_TIMEOUT_MS
        });

        let pushed = 0;
        let failed = skippedInvalid;
        let saved = false;
        const pushedItems = [];

        try {
            await client.connect();
            await client.login();

            await client.sendAndWait('configure terminal', /\(config\)#\s*$|#\s*$/, 3000);

            for (const [pon, list] of byPon.entries()) {
                await client.sendAndWait(`interface epon 0/${pon}`, /\(epon_0\/\d+\)#\s*$|#\s*$/, 3000);
                for (const entry of list) {
                    try {
                        const out = await client.sendAndWait(
                            `onu ${entry.onu} name ${entry.name}`,
                            /\r?\n[^\r\n]*#\s*$/,
                            DEFAULT_CMD_TIMEOUT_MS
                        );
                        if (/%\s*(unknown|invalid|command|error)|failed/i.test(out)) {
                            failed++;
                            logger.warn(`[HIOSO-TELNET] Gagal set nama ONU ${entry.index} -> ${entry.name}: ${out.trim()}`);
                        } else {
                            pushed++;
                            pushedItems.push({ index: entry.index, name: entry.name });
                        }
                    } catch (cmdErr) {
                        failed++;
                        logger.warn(`[HIOSO-TELNET] Timeout set nama ONU ${entry.index}: ${cmdErr.message}`);
                        if (client.closed) break;
                    }
                }
                if (client.closed) break;
                await client.sendAndWait('exit', /\(config\)#\s*$|#\s*$/, 3000);
            }

            if (!client.closed) {
                await client.sendAndWait('exit', /#\s*$/, 3000);
                if (pushed > 0 && saveConfig) {
                    try {
                        await client.sendAndWait('write', /\r?\n[^\r\n]*#\s*$/, 12000);
                        saved = true;
                    } catch (writeErr) {
                        logger.warn(`[HIOSO-TELNET] Perintah write di ${olt.ip_address} gagal/timeout: ${writeErr.message}`);
                    }
                }
            }

            const elapsed = ((Date.now() - started) / 1000).toFixed(1);
            logger.info(`[HIOSO-TELNET] Push nama ke ${olt.ip_address} selesai dalam ${elapsed}s: ${pushed} berhasil, ${failed} gagal, write=${saved}`);
            return { success: true, pushed, failed, saved, pushedItems };
        } catch (err) {
            logger.error(`[HIOSO-TELNET] Push nama ke ${olt.ip_address} gagal: ${err.message}`);
            return { success: false, pushed, failed: Math.max(failed, items.length - pushed), saved, pushedItems, error: err.message };
        } finally {
            await client.close();
        }
    })().finally(() => telnetInFlight.delete(key));

    telnetInFlight.set(key, job);
    return await job;
}

/**
 * Reboot 1 ONU di OLT HiOSO HA7304 lewat 1 sesi Telnet CLI singkat (tanpa menyentuh Web UI GoAhead).
 * Perintah: configure terminal -> interface epon 0/<pon> -> onu <onu> reboot -> exit -> exit.
 *
 * @param {Object} olt Row OLT dari database
 * @param {string} onuIndex Index EPON mis. "0/4:23"
 * @returns {Promise<{success: boolean, message?: string, error?: string}>}
 */
async function rebootOnu(olt, onuIndex) {
    if (!olt || !olt.ip_address) {
        return { success: false, error: 'Data OLT tidak valid' };
    }
    const parsed = parseEponIndex(onuIndex);
    if (!parsed) {
        return { success: false, error: `Format index ONU tidak valid: ${onuIndex}` };
    }

    const key = String(olt.ip_address);
    if (telnetInFlight.has(key)) {
        return { success: false, error: 'Sesi Telnet ke OLT ini sedang dipakai, coba beberapa detik lagi.' };
    }

    const job = (async () => {
        const client = new HiosoTelnetClient(olt.ip_address, {
            port: Number(olt.telnet_port) || DEFAULT_TELNET_PORT,
            username: olt.username || 'admin',
            password: olt.password || 'admin',
            connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS
        });
        try {
            await client.connect();
            await client.login();
            await client.sendAndWait('configure terminal', /\(config\)#\s*$|#\s*$/, 3000);
            await client.sendAndWait(`interface epon 0/${parsed.pon}`, /\(epon_0\/\d+\)#\s*$|#\s*$/, 3000);
            const out = await client.sendAndWait(`onu ${parsed.onu} reboot`, /\r?\n[^\r\n]*#\s*$/, DEFAULT_CMD_TIMEOUT_MS);
            await client.sendAndWait('exit', /\(config\)#\s*$|#\s*$/, 3000).catch(() => {});
            await client.sendAndWait('exit', /#\s*$/, 3000).catch(() => {});

            if (/%\s*(unknown|invalid|command|error)|failed|not exist/i.test(out)) {
                return { success: false, error: `OLT menolak perintah reboot: ${out.trim()}` };
            }
            logger.info(`[HIOSO-TELNET] Reboot ONU ${onuIndex} berhasil dikirim ke ${olt.ip_address}`);
            return { success: true, message: `Perintah reboot ONU ${onuIndex} berhasil dikirim via Telnet CLI` };
        } catch (err) {
            logger.error(`[HIOSO-TELNET] Gagal reboot ONU ${onuIndex} di ${olt.ip_address}: ${err.message}`);
            return { success: false, error: err.message };
        } finally {
            await client.close();
        }
    })().finally(() => telnetInFlight.delete(key));

    telnetInFlight.set(key, job);
    return await job;
}

module.exports = {
    enrichOfflineOnus,
    pushOnuNames,
    rebootOnu,
    sanitizeHiosoOnuName,
    parseHiosoOnuInfoOutput,
    parseEponIndex,
    stripTelnetIac,
    HiosoTelnetClient
};
