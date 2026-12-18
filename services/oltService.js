const dbService = require('./dbService');
const logger = require('../config/logger');

function parseOnuIndex(onuIndex) {
    if (!onuIndex) return [];
    const clean = onuIndex.replace('gpon-onu_', '').replace('epon-onu_', '');
    const matches = clean.match(/\d+/g);
    if (!matches) return [];
    return matches.map(Number);
}

function compareOnuIndex(a, b) {
    const partsA = parseOnuIndex(a);
    const partsB = parseOnuIndex(b);
    const minLength = Math.min(partsA.length, partsB.length);
    for (let i = 0; i < minLength; i++) {
        if (partsA[i] !== partsB[i]) {
            return partsA[i] - partsB[i];
        }
    }
    return partsA.length - partsB.length;
}

const STATE_COLUMNS = `
                    s.last_disconnect_at, s.status_since AS state_since, s.down_since_exact, s.last_online_at,
                    s.last_downtime_seconds, s.down_reason, s.down_evidence, s.last_valid_rx, s.rx_before_disconnect,
                    s.first_seen_at AS state_first_seen_at`;

// Kolom detail ONU dari OLT. Hanya ditambahkan (ADD COLUMN), data lama tidak diubah.
const ONU_DETAIL_COLUMNS = {
    mac: 'TEXT', distance_m: 'INTEGER', temperature: 'TEXT', voltage: 'TEXT', bias_current: 'TEXT',
    fw_version: 'TEXT', olt_last_online: 'TEXT', olt_last_offline: 'TEXT', olt_offline_reason: 'TEXT',
    offline_count: 'INTEGER', stale_since: 'TEXT'
};

let onuColumnsReady = null;
function ensureOnuColumns() {
    if (!onuColumnsReady) {
        onuColumnsReady = (async () => {
            const existing = new Set((await dbService.dbAll('PRAGMA table_info(olt_onus)')).map(c => c.name));
            for (const [name, type] of Object.entries(ONU_DETAIL_COLUMNS)) {
                if (!existing.has(name)) await dbService.dbRun(`ALTER TABLE olt_onus ADD COLUMN ${name} ${type}`);
            }
        })().catch((err) => { onuColumnsReady = null; throw err; });
    }
    return onuColumnsReady;
}

async function ensureStateTables() {
    await ensureOnuColumns();
    await require('./oltOnuStateService').ensureTables();
}

/** Filter penyebab offline: power_down | los | fo_cut_indicated | unknown (hanya ONU yang sedang offline) */
function reasonFilterSql(reasonFilter, params) {
    const r = String(reasonFilter || '').trim().toLowerCase();
    if (!r) return '';
    const offline = " AND LOWER(o.status) NOT IN ('up','online')";
    if (r === 'unknown') return offline + " AND COALESCE(s.down_reason, 'unknown') = 'unknown' AND COALESCE(o.olt_offline_reason, '') != 'Dying_gasp'";
    if (r === 'power_down') return offline + " AND (s.down_reason = 'power_down' OR o.olt_offline_reason = 'Dying_gasp')";
    if (['power_down', 'los', 'fo_cut_indicated'].includes(r)) {
        params.push(r);
        return offline + ' AND s.down_reason = ?';
    }
    return '';
}

class OltService {
    async getAllOlts() {
        const sql = 'SELECT * FROM olts ORDER BY name ASC';
        return await dbService.dbAll(sql);
    }

    async getOltById(id) {
        const sql = 'SELECT * FROM olts WHERE id = ?';
        return await dbService.dbGet(sql, [id]);
    }

    async createOlt(oltData) {
        const { name, ip_address, web_port, username, password, brand, description, snmp_community, snmp_port } = oltData;
        const sql = `
            INSERT INTO olts (name, ip_address, web_port, username, password, brand, description, snmp_community, snmp_port)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        const result = await dbService.dbRun(sql, [
            name, ip_address, web_port || 80, username, password, brand, description, 
            snmp_community || 'public', snmp_port || 161
        ]);
        return { id: result.lastID, ...oltData };
    }

    async updateOlt(id, oltData) {
        const { name, ip_address, web_port, username, password, brand, description, snmp_community, snmp_port } = oltData;
        const sql = `
            UPDATE olts 
            SET name = ?, ip_address = ?, web_port = ?, username = ?, password = ?, brand = ?, description = ?, snmp_community = ?, snmp_port = ?
            WHERE id = ?
        `;
        await dbService.dbRun(sql, [
            name, ip_address, web_port || 80, username, password, brand, description, 
            snmp_community || 'public', snmp_port || 161, id
        ]);
        return { id, ...oltData };
    }

    async deleteOlt(id) {
        const sql = 'DELETE FROM olts WHERE id = ?';
        return await dbService.dbRun(sql, [id]);
    }

    // --- ONU Cache Management ---

    async getOnuCache(oltId) {
        // Updated to join with customers to show linked account names
        const sql = `
            SELECT o.*, c.name as customer_name, c.username as customer_username
            FROM olt_onus o
            LEFT JOIN customers c ON o.customer_id = c.id
            WHERE o.olt_id = ? 
            ORDER BY o.onu_index ASC
        `;
        const rows = await dbService.dbAll(sql, [oltId]);
        return rows.sort((a, b) => compareOnuIndex(a.onu_index, b.onu_index));
    }

    async saveOnuCache(oltId, onus) {
        if (!onus || onus.length === 0) {
            logger.warn(`[OltService] saveOnuCache dipanggil dengan data ONU kosong untuk OLT ID ${oltId}. Lewati proses penimpaan cache untuk menghindari kehilangan data.`);
            return false;
        }
        const saved = await this._saveOnuCacheTx(oltId, onus);
        // Lacak transisi status & histori offline (terpisah dari cache; kegagalan tidak boleh menggagalkan sync)
        try {
            const stateSvc = require('./oltOnuStateService');
            const linked = await dbService.dbAll('SELECT onu_index, customer_id FROM olt_onus WHERE olt_id = ? AND customer_id IS NOT NULL', [oltId]);
            const byIndex = {};
            linked.forEach(r => { byIndex[r.onu_index] = r.customer_id; });
            await stateSvc.processPoll({ id: oltId }, onus, byIndex);
            await stateSvc.recordPollSuccess(oltId, onus.length);
        } catch (trackErr) {
            logger.error(`[OltService] Pelacakan status ONU gagal untuk OLT ${oltId}: ${trackErr.message}`);
        }
        return saved;
    }

    async _saveOnuCacheTx(oltId, onus) {
        await ensureOnuColumns();
        return await dbService.dbTransaction(async (db) => {
            // Self-correcting migration: Ensure onu_id column exists
            try {
                await db.run('ALTER TABLE olt_onus ADD COLUMN onu_id INTEGER');
            } catch (e) {}

            // 1. Backup manual data from current cache
            const existingManual = await db.all(
                'SELECT sn, custom_name, customer_id FROM olt_onus WHERE olt_id = ? AND sn IS NOT NULL AND sn != "N/A"', 
                [oltId]
            );
            
            // 2. Fetch persistent mappings from customers table for this OLT
            const customersMapping = await db.all(
                'SELECT id as customer_id, name as custom_name, onu_sn FROM customers WHERE olt_id = ? AND onu_sn IS NOT NULL',
                [oltId]
            );

            // Helper to normalize SN for stable matching (Case insensitive, no colons)
            const normalizeSn = (sn) => (sn || '').replace(/:/g, '').toUpperCase();

            const manualMap = {};
            
            // Fill from cache first
            existingManual.forEach(m => {
                const key = normalizeSn(m.sn);
                if (key) manualMap[key] = { ...m };
            });

            // Override/Supplement from customers table (Master Record)
            customersMapping.forEach(m => {
                const key = normalizeSn(m.onu_sn);
                if (key) {
                    if (!manualMap[key]) manualMap[key] = { sn: m.onu_sn };
                    manualMap[key].customer_id = m.customer_id;
                    // If no custom name in cache, use customer name as suggestion
                    if (!manualMap[key].custom_name) manualMap[key].custom_name = m.custom_name;
                }
            });

            // 3. Clear old cache
            await db.run('DELETE FROM olt_onus WHERE olt_id = ?', [oltId]);
            
            // 4. Insert new data
            const sql = `
                INSERT INTO olt_onus (olt_id, onu_index, onu_id, name, sn, tx_power, rx_power, status, custom_name, customer_id,
                    mac, distance_m, temperature, voltage, bias_current, fw_version, olt_last_online, olt_last_offline, olt_offline_reason, offline_count, stale_since)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `;
            
            for (const onu of onus) {
                const key = normalizeSn(onu.sn);
                const manual = (key && manualMap[key]) ? manualMap[key] : {};
                
                await db.run(sql, [
                    oltId, 
                    onu.index,
                    onu.onu_id || null,
                    onu.name || 'Unknown', 
                    onu.sn || 'N/A', 
                    onu.tx_power || 'N/A', 
                    onu.rx_power || 'N/A', 
                    onu.status || 'Down',
                    manual.custom_name || null,
                    manual.customer_id || null,
                    onu.mac || null,
                    onu.distance_m ?? null,
                    onu.temperature || null,
                    onu.voltage || null,
                    onu.bias_current || null,
                    onu.fw_version || null,
                    onu.last_online || null,
                    onu.last_offline || null,
                    onu.offline_reason || null,
                    onu.offline_count ?? null,
                    onu.stale_since || null
                ]);
            }

            return true;
        });
    }

    async updateOnuManualData(oltId, onuIndex, data) {
        const { custom_name, customer_id, pppoe_user, pppoe_pass } = data;
        
        // 1. Update the cache table
        const sql = `
            UPDATE olt_onus 
            SET custom_name = ?, customer_id = ?
            WHERE olt_id = ? AND onu_index = ?
        `;
        await dbService.dbRun(sql, [custom_name, customer_id, oltId, onuIndex]);

        // 2. Persistent link to customers table
        if (customer_id && customer_id != 0) {
            // Fetch the SN from cache first
            const onu = await dbService.dbGet('SELECT sn FROM olt_onus WHERE olt_id = ? AND onu_index = ?', [oltId, onuIndex]);
            if (onu && onu.sn && onu.sn !== 'N/A') {
                logger.info(`[OltService] Linking customer ${customer_id} to OLT ${oltId}, SN: ${onu.sn}`);
                
                // Parse pon_id and onu_id from onuIndex
                let ponId = null;
                let onuId = null;
                if (onuIndex) {
                    const cleanIndex = onuIndex.replace('gpon-onu_', '');
                    const indexParts = cleanIndex.split(':');
                    if (indexParts.length >= 2) {
                        const portParts = indexParts[0].split('/');
                        ponId = portParts[portParts.length - 1]; // e.g. 11
                        onuId = indexParts[1]; // e.g. 1
                    } else if (cleanIndex.includes('/')) {
                        const parts = cleanIndex.split('/');
                        ponId = parts[0];
                        onuId = parts[1];
                    }
                }
                
                // Build dynamic update sql for customer
                let customerSql = 'UPDATE customers SET olt_id = ?, onu_sn = ?, onu_index = ?, pon_id = ?, onu_id = ?';
                const customerParams = [oltId, onu.sn, onuIndex, ponId ? parseInt(ponId) : null, onuId ? parseInt(onuId) : null];
                
                if (pppoe_user !== undefined && pppoe_user !== null) {
                    customerSql += ', pppoe_username = ?';
                    customerParams.push(pppoe_user);
                }
                if (pppoe_pass !== undefined && pppoe_pass !== null) {
                    customerSql += ', pppoe_password = ?';
                    customerParams.push(pppoe_pass);
                }
                
                customerSql += ' WHERE id = ?';
                customerParams.push(customer_id);
                
                await dbService.dbRun(customerSql, customerParams);
            }
        } else {
            // If unlinking, we might want to clear it from customers table too 
            // but only if it matches this OLT and index to avoid accidental clears of different technical links
            await dbService.dbRun(
                'UPDATE customers SET olt_id = NULL, onu_sn = NULL, onu_index = NULL, pon_id = NULL, onu_id = NULL WHERE id = ? AND olt_id = ?',
                [data.previous_customer_id || 0, oltId]
            );
        }
        
        return true;
    }

    /**
     * Ekstrak 12 digit hex MAC (48-bit) dari MAC biasa ("e0:38:3f:92:14:4f")
     * atau Serial EPON yang memuat MAC di 12 hex terakhir ("48851E0383F92144E" -> "E0383F92144E").
     */
    _extractMac12(value) {
        if (!value) return null;
        const hex = String(value).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
        if (hex.length === 12) return hex;
        if (hex.length > 12) return hex.slice(-12);
        return null;
    }

    /**
     * Cocokkan MAC ONU di OLT dengan kandidat MAC dari pelanggan / ACS Lite.
     * Pada ONU EPON (ZTE F450/F609, Huawei, FiberHome, XPON), 1 perangkat mendapat blok 8-16 MAC berurutan:
     * MAC PON di OLT (mis. E0:38:3F:92:14:56) vs MAC WAN PPPoE di ACS (E0:38:3F:92:14:4F) atau Serial (..E0383F92144E).
     * Cocok jika OUI (6 hex pertama) sama dan selisih 48-bit <= maxOffset (default 16), serta unik (1 pelanggan).
     */
    _matchEponMacBlock(oltMacRaw, candidatesByOui, maxOffset = 16n) {
        const mac12 = this._extractMac12(oltMacRaw);
        if (!mac12) return null;
        const oui = mac12.slice(0, 6);
        const list = candidatesByOui.get(oui);
        if (!list || list.length === 0) return null;

        const oltVal = BigInt('0x' + mac12);
        const matchedByCustomer = new Map();
        for (const cand of list) {
            const diff = oltVal >= cand.macVal ? (oltVal - cand.macVal) : (cand.macVal - oltVal);
            if (diff <= maxOffset) {
                const prev = matchedByCustomer.get(cand.customer_id);
                if (!prev || diff < prev.diff) {
                    matchedByCustomer.set(cand.customer_id, { customer_id: cand.customer_id, diff, source: cand.source });
                }
            }
        }
        // Prioritaskan exact match (diff === 0) jika unik; kalau tidak, ambil kandidat unik dalam blok MAC
        if (matchedByCustomer.size === 1) {
            return [...matchedByCustomer.values()][0];
        }
        const exact = [...matchedByCustomer.values()].filter((m) => m.diff === 0n);
        if (exact.length === 1) return exact[0];
        return null;
    }

    /**
     * Parse posisi ONU dari string onu_index:
     * - EPON HiOSO: "0/4:23" -> { rack: null, shelf: 0, slot: 0, pon: 4, onu: 23 }
     * - GPON ZTE: "gpon-onu_1/2/3:5" atau "1/2/3:5" -> { rack: 1, shelf: 1, slot: 2, pon: 3, onu: 5 }
     */
    _parseOnuPosition(onuIndex) {
        if (!onuIndex) return null;
        const clean = String(onuIndex).trim().replace(/^(gpon|epon)-onu_/i, '');
        const m3 = clean.match(/^(\d+)\/(\d+)\/(\d+):(\d+)$/);
        if (m3) {
            return {
                rack: parseInt(m3[1], 10),
                shelf: parseInt(m3[1], 10),
                slot: parseInt(m3[2], 10),
                pon: parseInt(m3[3], 10),
                onu: parseInt(m3[4], 10)
            };
        }
        const m2 = clean.match(/^(\d+)\/(\d+):(\d+)$/);
        if (m2) {
            return {
                rack: null,
                shelf: parseInt(m2[1], 10),
                slot: parseInt(m2[1], 10),
                pon: parseInt(m2[2], 10),
                onu: parseInt(m2[3], 10)
            };
        }
        return null;
    }

    /**
     * Sinkronkan data OLT/ONU yang sudah tertaut di `olt_onus` ke tabel `customers`
     * (olt_id, onu_index, pon_id, onu_id, olt_rack/shelf/slot/pon, mac_address, onu_sn).
     * Non-destruktif: tidak menimpa `onu_sn` atau `mac_address` yang sudah terisi (mis. Serial ACS Lite).
     */
    async syncMappedOnusToCustomers(oltId = null) {
        const where = oltId ? 'WHERE o.olt_id = ? AND o.customer_id IS NOT NULL' : 'WHERE o.customer_id IS NOT NULL';
        const params = oltId ? [oltId] : [];
        const rows = await dbService.dbAll(
            `SELECT o.olt_id, o.onu_index, o.sn, o.mac, o.customer_id FROM olt_onus o ${where}`,
            params
        );
        if (!rows || rows.length === 0) return 0;

        let updated = 0;
        await dbService.dbTransaction(async (db) => {
            for (const r of rows) {
                const pos = this._parseOnuPosition(r.onu_index);
                const snVal = (r.sn && r.sn !== 'N/A') ? r.sn : null;
                const macVal = (r.mac && r.mac !== 'N/A') ? r.mac : snVal;
                await db.run(`
                    UPDATE customers
                    SET olt_id = ?,
                        onu_index = ?,
                        pon_id = COALESCE(?, pon_id),
                        onu_id = COALESCE(?, onu_id),
                        olt_rack = COALESCE(?, olt_rack),
                        olt_shelf = COALESCE(?, olt_shelf),
                        olt_slot = COALESCE(?, olt_slot),
                        olt_pon = COALESCE(?, olt_pon),
                        onu_sn = COALESCE(NULLIF(TRIM(onu_sn), ''), ?),
                        mac_address = COALESCE(NULLIF(TRIM(mac_address), ''), ?)
                    WHERE id = ?
                `, [
                    r.olt_id,
                    r.onu_index || null,
                    pos ? pos.pon : null,
                    pos ? pos.onu : null,
                    pos ? pos.rack : null,
                    pos ? pos.shelf : null,
                    pos ? pos.slot : null,
                    pos ? pos.pon : null,
                    snVal,
                    macVal,
                    r.customer_id
                ]);
                updated++;
            }
        });
        return updated;
    }

    async autoMapCustomers(oltId) {
        try {
            // Backfill custom_name untuk ONU yang sudah tertaut ke pelanggan tetapi custom_name masih kosong
            await dbService.dbRun(`
                UPDATE olt_onus
                SET custom_name = (SELECT c.name FROM customers c WHERE c.id = olt_onus.customer_id)
                WHERE olt_id = ?
                  AND customer_id IS NOT NULL
                  AND (custom_name IS NULL OR TRIM(custom_name) = '')
            `, [oltId]);

            // Find ONUs that are not yet mapped to a customer
            const unmappedOnus = await dbService.dbAll(
                'SELECT id, onu_index, sn, mac FROM olt_onus WHERE olt_id = ? AND (customer_id IS NULL OR customer_id = 0) AND sn != "N/A"',
                [oltId]
            );
            if (!unmappedOnus || unmappedOnus.length === 0) {
                try { await this.syncMappedOnusToCustomers(oltId); } catch (_) {}
                return 0;
            }

            // Bangun indeks kandidat MAC per OUI (6 hex pertama) dari customers.onu_sn + ACS Lite (acsl_device/acsl_net/acsl_link)
            const candidatesByOui = new Map();
            const addCandidate = (rawVal, customerId, source) => {
                if (!customerId) return;
                const mac12 = this._extractMac12(rawVal);
                if (!mac12) return;
                const oui = mac12.slice(0, 6);
                const macVal = BigInt('0x' + mac12);
                if (!candidatesByOui.has(oui)) candidatesByOui.set(oui, []);
                candidatesByOui.get(oui).push({ customer_id: customerId, mac12, macVal, source });
            };

            const custRows = await dbService.dbAll(
                'SELECT id, name, onu_sn, mac_address, pppoe_username FROM customers'
            );
            const custByPppoe = new Map();
            const custNameById = new Map();
            for (const c of custRows) {
                if (c.name) custNameById.set(c.id, c.name);
                if (c.onu_sn) addCandidate(c.onu_sn, c.id, 'customer_sn');
                if (c.mac_address) addCandidate(c.mac_address, c.id, 'customer_mac');
                if (c.pppoe_username && String(c.pppoe_username).trim()) {
                    custByPppoe.set(String(c.pppoe_username).trim().toLowerCase(), c.id);
                }
            }

            // Tambahkan kandidat dari tabel onu_devices jika tersedia
            try {
                const onuDevRows = await dbService.dbAll(
                    'SELECT serial_number, mac_address, customer_id FROM onu_devices WHERE customer_id IS NOT NULL'
                );
                for (const d of onuDevRows) {
                    addCandidate(d.serial_number, d.customer_id, 'onu_device_sn');
                    addCandidate(d.mac_address, d.customer_id, 'onu_device_mac');
                }
            } catch (_) {}

            // Tambahkan kandidat dari ACS Lite (MAC WAN PPPoE & Serial Number) bila tabel ACS Lite tersedia
            try {
                const acsRows = await dbService.dbAll(`
                    SELECT d.sn AS acs_sn, n.mac AS acs_mac, COALESCE(l.customer_id, c.id) AS customer_id
                    FROM acsl_device d
                    LEFT JOIN acsl_net n ON n.sn = d.sn
                    LEFT JOIN acsl_link l ON l.sn = d.sn
                    LEFT JOIN customers c ON LOWER(TRIM(c.pppoe_username)) = LOWER(TRIM(d.pppoe))
                        AND d.pppoe IS NOT NULL AND TRIM(d.pppoe) != ''
                    WHERE COALESCE(l.customer_id, c.id) IS NOT NULL
                `);
                for (const row of acsRows) {
                    addCandidate(row.acs_mac, row.customer_id, 'acsl_mac');
                    addCandidate(row.acs_sn, row.customer_id, 'acsl_sn');
                }
            } catch (acsErr) {
                // Tabel ACS Lite opsional; lanjutkan dengan sumber lain
                logger.debug(`[OltService] ACS Lite lookup skipped during autoMap: ${acsErr.message}`);
            }

            // Tambahkan kandidat dari MikroTik Active PPPoE (caller-id = MAC WAN modem)
            // Bekerja bahkan untuk ONU yang tidak terhubung ke ACS Lite!
            try {
                const { getActivePPPoEConnections } = require('../config/mikrotik');
                const pppRes = await Promise.race([
                    getActivePPPoEConnections(),
                    new Promise((resolve) => setTimeout(() => resolve(null), 6000))
                ]);
                const sessions = Array.isArray(pppRes && pppRes.data) ? pppRes.data : [];
                for (const s of sessions) {
                    const userKey = String(s.name || '').trim().toLowerCase();
                    const customerId = custByPppoe.get(userKey);
                    if (customerId && s['caller-id']) {
                        addCandidate(s['caller-id'], customerId, 'mikrotik_pppoe');
                    }
                }
            } catch (mkErr) {
                logger.debug(`[OltService] MikroTik PPPoE caller-id lookup skipped during autoMap: ${mkErr.message}`);
            }

            let mappedCount = 0;
            for (const onu of unmappedOnus) {
                let matchedCustomerId = null;

                // 1. Exact SN match di customers.onu_sn (kompatibel penuh dengan GPON/EPON lama)
                const exactCustomer = await dbService.dbGet(
                    'SELECT id FROM customers WHERE UPPER(REPLACE(REPLACE(onu_sn, ":", ""), "-", "")) = UPPER(REPLACE(REPLACE(?, ":", ""), "-", ""))',
                    [onu.sn]
                );
                if (exactCustomer) {
                    matchedCustomerId = exactCustomer.id;
                }

                // 2. EPON MAC Block match (OUI sama, selisih <= 16) dari customers.onu_sn & ACS Lite
                if (!matchedCustomerId) {
                    const blockMatch = this._matchEponMacBlock(onu.mac || onu.sn, candidatesByOui, 16n);
                    if (blockMatch) {
                        matchedCustomerId = blockMatch.customer_id;
                    }
                }

                if (matchedCustomerId) {
                    const custName = custNameById.get(matchedCustomerId) || null;
                    await dbService.dbRun(
                        'UPDATE olt_onus SET customer_id = ?, custom_name = COALESCE(NULLIF(TRIM(custom_name), ""), ?) WHERE id = ?',
                        [matchedCustomerId, custName, onu.id]
                    );
                    // Lengkapi olt_id / onu_index di customers jika belum terisi (tanpa menimpa onu_sn ACS)
                    try {
                        await dbService.dbRun(
                            'UPDATE customers SET olt_id = COALESCE(olt_id, ?), onu_index = COALESCE(onu_index, ?) WHERE id = ?',
                            [oltId, onu.onu_index || null, matchedCustomerId]
                        );
                    } catch (_) {}
                    mappedCount++;
                }
            }

            // Backfill custom_name untuk ONU yang sudah tertaut ke pelanggan tetapi custom_name masih kosong
            await dbService.dbRun(`
                UPDATE olt_onus
                SET custom_name = (SELECT c.name FROM customers c WHERE c.id = olt_onus.customer_id)
                WHERE olt_id = ?
                  AND customer_id IS NOT NULL
                  AND (custom_name IS NULL OR TRIM(custom_name) = '')
            `, [oltId]);

            // Sinkronkan seluruh data OLT/ONU (olt_id, onu_index, pon_id, onu_id, onu_sn, mac_address) ke tabel customers
            try { await this.syncMappedOnusToCustomers(oltId); } catch (syncErr) {
                logger.warn(`[OltService] syncMappedOnusToCustomers warning: ${syncErr.message}`);
            }

            return mappedCount;
        } catch (error) {
            logger.error(`[OltService] Error auto-mapping customers: ${error.message}`);
            throw error;
        }
    }

    async getOltStats(oltId) {
        const sql = `
            SELECT 
                COUNT(*) as total,
                SUM(CASE WHEN status = 'UP' OR status = 'online' THEN 1 ELSE 0 END) as active
            FROM olt_onus 
            WHERE olt_id = ?
        `;
        const res = await dbService.dbGet(sql, [oltId]);
        return {
            total_onus: res.total || 0,
            active_onus: res.active || 0
        };
    }

    /**
     * Fetch all ONUs from all OLTs for global monitoring
     */
    async getAllOnusGlobal() {
        const sql = `
            SELECT 
                o.*, 
                lt.name as olt_name, 
                lt.brand as olt_brand,
                c.name as customer_name, 
                c.username as customer_username
            FROM olt_onus o
            JOIN olts lt ON o.olt_id = lt.id
            LEFT JOIN customers c ON o.customer_id = c.id
            ORDER BY lt.name ASC, o.onu_index ASC
        `;
        const rows = await dbService.dbAll(sql);
        return rows.sort((a, b) => {
            const cmpOlt = (a.olt_name || '').localeCompare(b.olt_name || '');
            if (cmpOlt !== 0) return cmpOlt;
            return compareOnuIndex(a.onu_index, b.onu_index);
        });
    }

    /**
     * Register or update an ONU from an external source (e.g., ZTE Manager)
     */
    async registerExternalOnu(oltId, onuData) {
        const { sn, onu_index, name, status, customer_id, tx_power, rx_power } = onuData;
        
        try {
            // Check if ONU exists by SN and OLT
            const existing = await dbService.dbGet(
                'SELECT id FROM olt_onus WHERE olt_id = ? AND sn = ?',
                [oltId, sn]
            );

            let resultId;
            let action;

            if (existing) {
                // Update existing
                const sql = `
                    UPDATE olt_onus 
                    SET onu_index = ?, name = ?, status = ?, customer_id = ?, tx_power = ?, rx_power = ?
                    WHERE id = ?
                `;
                await dbService.dbRun(sql, [
                    onu_index, name, status || 'online', customer_id || null, 
                    tx_power || 'N/A', rx_power || 'N/A', 
                    existing.id
                ]);
                resultId = existing.id;
                action = 'updated';
            } else {
                // Insert new
                const sql = `
                    INSERT INTO olt_onus (olt_id, onu_index, name, sn, status, customer_id, tx_power, rx_power)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                `;
                const result = await dbService.dbRun(sql, [
                    oltId, onu_index, name, sn, status || 'online', 
                    customer_id || null, tx_power || 'N/A', rx_power || 'N/A'
                ]);
                resultId = result.lastID;
                action = 'created';
            }

            // Sync with customers table if linked
            if (customer_id && customer_id != 0 && sn && sn !== 'N/A') {
                await dbService.dbRun(
                    'UPDATE customers SET olt_id = ?, onu_sn = ?, onu_index = ? WHERE id = ?',
                    [oltId, sn, onu_index, customer_id]
                );
            }

            return { success: true, id: resultId, action: action };
        } catch (error) {
            logger.error(`[OltService] Error registering external ONU: ${error.message}`);
            throw error;
        }
    }

    /**
     * Get all port aliases for an OLT
     * @param {number} oltId
     * @returns {Promise<Object>} Map of port_index to alias
     */
    async getPortAliases(oltId) {
        try {
            const rows = await dbService.dbAll(
                'SELECT port_index, alias FROM olt_port_aliases WHERE olt_id = ?',
                [oltId]
            );
            const aliasMap = {};
            rows.forEach(row => {
                aliasMap[row.port_index] = row.alias;
            });
            return aliasMap;
        } catch (error) {
            logger.error(`[OltService] Error getting port aliases: ${error.message}`);
            return {};
        }
    }

    /**
     * Save/update a port alias
     * @param {number} oltId
     * @param {string} portIndex
     * @param {string} alias
     */
    async savePortAlias(oltId, portIndex, alias) {
        try {
            if (!alias || alias.trim() === '') {
                await dbService.dbRun(
                    'DELETE FROM olt_port_aliases WHERE olt_id = ? AND port_index = ?',
                    [oltId, portIndex]
                );
                return { success: true, action: 'deleted' };
            }

            const sql = `
                INSERT INTO olt_port_aliases (olt_id, port_index, alias, updated_at)
                VALUES (?, ?, ?, datetime('now', '+7 hours'))
                ON CONFLICT(olt_id, port_index) DO UPDATE SET
                    alias = excluded.alias,
                    updated_at = datetime('now', '+7 hours')
            `;
            await dbService.dbRun(sql, [oltId, portIndex, alias.trim()]);
            return { success: true, action: 'saved' };
        } catch (error) {
            logger.error(`[OltService] Error saving port alias: ${error.message}`);
            throw error;
        }
    }

    /**
     * Count all global ONUs (no filters)
     */
    async countAllOnusGlobal() {
        try {
            const sql = 'SELECT COUNT(*) as count FROM olt_onus';
            const row = await dbService.dbGet(sql);
            return row ? row.count : 0;
        } catch (error) {
            logger.error(`[OltService] Error counting all global ONUs: ${error.message}`);
            return 0;
        }
    }

    /**
     * Build WHERE clause filters helper for global ONUs
     */
    _buildGlobalOnuFilters(search, statusFilter, signalFilter, reasonFilter) {
        let sqlFilters = ' WHERE 1=1';
        const params = [];

        // Search filter
        if (search && search.trim() !== '') {
            const searchPattern = `%${search.trim()}%`;
            const cleanSearch = search.trim().replace(/:/g, '');
            const cleanPattern = `%${cleanSearch}%`;
            sqlFilters += ` AND (
                c.name LIKE ? 
                OR c.username LIKE ? 
                OR c.pppoe_username LIKE ?
                OR o.custom_name LIKE ? 
                OR o.name LIKE ?
                OR lt.name LIKE ? 
                OR o.sn LIKE ? 
                OR REPLACE(o.sn, ':', '') LIKE ?
                OR o.onu_index LIKE ?
            )`;
            params.push(searchPattern, searchPattern, searchPattern, searchPattern, searchPattern, searchPattern, searchPattern, cleanPattern, searchPattern);
        }

        // Status filter
        if (statusFilter) {
            const sLower = statusFilter.toLowerCase();
            if (sLower === 'online' || sLower === 'up') {
                sqlFilters += " AND (LOWER(o.status) = 'up' OR LOWER(o.status) = 'online')";
            } else if (sLower === 'offline' || sLower === 'down') {
                sqlFilters += " AND (LOWER(o.status) != 'up' AND LOWER(o.status) != 'online' AND LOWER(o.status) != 'los')";
            } else if (sLower === 'los') {
                sqlFilters += " AND (LOWER(o.status) = 'los' OR (CAST(o.rx_power AS REAL) < -27 AND o.rx_power != 'N/A'))";
            }
        }

        sqlFilters += reasonFilterSql(reasonFilter, params);

        // Signal filter
        if (signalFilter) {
            const level = signalFilter.toLowerCase();
            if (level === 'pas') {
                sqlFilters += " AND (CAST(o.rx_power AS REAL) >= -22 AND o.rx_power != 'N/A')";
            } else if (level === 'sedang') {
                sqlFilters += " AND (CAST(o.rx_power AS REAL) < -22 AND CAST(o.rx_power AS REAL) >= -25 AND o.rx_power != 'N/A')";
            } else if (level === 'tinggi') {
                sqlFilters += " AND (CAST(o.rx_power AS REAL) < -25 AND CAST(o.rx_power AS REAL) >= -27 AND o.rx_power != 'N/A')";
            } else if (level === 'rendah') {
                sqlFilters += " AND (CAST(o.rx_power AS REAL) < -27 AND o.rx_power != 'N/A')";
            }
        }

        return { sqlFilters, params };
    }

    /**
     * Count filtered global ONUs
     */
    async countFilteredOnusGlobal({ search, statusFilter, signalFilter, reasonFilter }) {
        await ensureStateTables();
        try {
            const { sqlFilters, params } = this._buildGlobalOnuFilters(search, statusFilter, signalFilter, reasonFilter);
            const sql = `
                SELECT COUNT(*) as count 
                FROM olt_onus o
                JOIN olts lt ON o.olt_id = lt.id
                LEFT JOIN customers c ON o.customer_id = c.id
                LEFT JOIN olt_onu_state s ON s.olt_id = o.olt_id AND s.onu_index = o.onu_index
                ${sqlFilters}
            `;
            const row = await dbService.dbGet(sql, params);
            return row ? row.count : 0;
        } catch (error) {
            logger.error(`[OltService] Error counting filtered global ONUs: ${error.message}`);
            return 0;
        }
    }

    /**
     * Fetch all global ONUs with pagination, search, filters and ordering
     */
    async getOnusGlobalPaginated({ start, length, search, statusFilter, signalFilter, reasonFilter, orderColumn, orderDir }) {
        await ensureStateTables();
        try {
            const { sqlFilters, params } = this._buildGlobalOnuFilters(search, statusFilter, signalFilter, reasonFilter);
            
            // Map column index/name to actual database column
            let orderSql = ' ORDER BY lt.name ASC, o.onu_index ASC'; // fallback default
            if (orderColumn) {
                const columnMap = {
                    'customer_name': 'c.name',
                    'sn': 'o.sn',
                    'status': 'o.status',
                    'rx_power': 'CAST(o.rx_power AS REAL)',
                    'onu_index': 'o.onu_index'
                };
                
                const mappedCol = columnMap[orderColumn];
                if (mappedCol) {
                    const dir = (orderDir && orderDir.toUpperCase() === 'DESC') ? 'DESC' : 'ASC';
                    orderSql = ` ORDER BY ${mappedCol} ${dir}`;
                }
            }

            const sql = `
                SELECT 
                    o.*, 
                    lt.name as olt_name, 
                    lt.brand as olt_brand,
                    c.name as customer_name, 
                    c.username as customer_username,
                    ${STATE_COLUMNS}
                FROM olt_onus o
                JOIN olts lt ON o.olt_id = lt.id
                LEFT JOIN customers c ON o.customer_id = c.id
                LEFT JOIN olt_onu_state s ON s.olt_id = o.olt_id AND s.onu_index = o.onu_index
                ${sqlFilters}
                ${orderSql}
                LIMIT ? OFFSET ?
            `;
            
            params.push(parseInt(length) || 25, parseInt(start) || 0);
            return await dbService.dbAll(sql, params);
        } catch (error) {
            logger.error(`[OltService] Error getting paginated global ONUs: ${error.message}`);
            return [];
        }
    }

    /**
     * Count all ONUs on a specific OLT
     */
    async countAllOnusByOlt(oltId) {
        try {
            const sql = 'SELECT COUNT(*) as count FROM olt_onus WHERE olt_id = ?';
            const row = await dbService.dbGet(sql, [oltId]);
            return row ? row.count : 0;
        } catch (error) {
            logger.error(`[OltService] Error counting all ONUs by OLT ${oltId}: ${error.message}`);
            return 0;
        }
    }

    /**
     * Build WHERE clause filters helper for single OLT ONUs
     */
    _buildOltOnuFilters(oltId, { search, ponFilter, snFilter, nameFilter, customerFilter, statusFilter, rxFilter, reasonFilter }) {
        let sqlFilters = ' WHERE o.olt_id = ?';
        const params = [oltId];

        // Search global
        if (search && search.trim() !== '') {
            const searchPattern = `%${search.trim()}%`;
            const cleanSearch = search.trim().replace(/:/g, '');
            const cleanPattern = `%${cleanSearch}%`;
            sqlFilters += ` AND (
                c.name LIKE ? 
                OR c.username LIKE ? 
                OR c.pppoe_username LIKE ?
                OR o.custom_name LIKE ? 
                OR o.name LIKE ?
                OR o.sn LIKE ? 
                OR REPLACE(o.sn, ':', '') LIKE ?
                OR o.onu_index LIKE ?
            )`;
            params.push(searchPattern, searchPattern, searchPattern, searchPattern, searchPattern, searchPattern, cleanPattern, searchPattern);
        }

        // PON filter
        if (ponFilter && ponFilter.trim() !== '') {
            const pon = ponFilter.trim();
            sqlFilters += ` AND (
                INSTR(o.onu_index, '/' || ? || ':') > 0 
                OR INSTR(o.onu_index, '_' || ? || ':') > 0
                OR o.onu_index LIKE ? || ':%'
                OR o.onu_index LIKE ? || '/%' 
                OR o.onu_index LIKE '%/' || ? 
                OR o.onu_index = ?
            )`;
            params.push(pon, pon, pon, pon, pon, pon);
        }

        // SN filter
        if (snFilter && snFilter.trim() !== '') {
            const snTrim = snFilter.trim();
            const cleanSn = snTrim.replace(/:/g, '');
            sqlFilters += ' AND (o.sn LIKE ? OR REPLACE(o.sn, ":", "") LIKE ?)';
            params.push(`%${snTrim}%`, `%${cleanSn}%`);
        }

        // Name filter
        if (nameFilter && nameFilter.trim() !== '') {
            sqlFilters += ' AND (o.custom_name LIKE ? OR o.name LIKE ?)';
            const namePattern = `%${nameFilter.trim()}%`;
            params.push(namePattern, namePattern);
        }

        // Customer filter
        if (customerFilter && customerFilter.trim() !== '') {
            sqlFilters += ' AND (c.name LIKE ? OR c.username LIKE ? OR c.pppoe_username LIKE ?)';
            const custPattern = `%${customerFilter.trim()}%`;
            params.push(custPattern, custPattern, custPattern);
        }

        // Status filter
        if (statusFilter && statusFilter.trim() !== '') {
            sqlFilters += ' AND LOWER(o.status) = ?';
            params.push(statusFilter.trim().toLowerCase());
        }

        sqlFilters += reasonFilterSql(reasonFilter, params);

        // Rx filter
        if (rxFilter && rxFilter.trim() !== '') {
            const rxTrim = rxFilter.trim();
            if (rxTrim.startsWith('>=')) {
                const val = parseFloat(rxTrim.replace('>=', '').trim());
                if (!isNaN(val)) {
                    sqlFilters += " AND (CAST(REPLACE(REPLACE(o.rx_power, ' dBm', ''), ' ', '') AS REAL) >= ? AND o.rx_power != 'N/A')";
                    params.push(val);
                }
            } else if (rxTrim.startsWith('>')) {
                const val = parseFloat(rxTrim.replace('>', '').trim());
                if (!isNaN(val)) {
                    sqlFilters += " AND (CAST(REPLACE(REPLACE(o.rx_power, ' dBm', ''), ' ', '') AS REAL) > ? AND o.rx_power != 'N/A')";
                    params.push(val);
                }
            } else if (rxTrim.startsWith('<=')) {
                const val = parseFloat(rxTrim.replace('<=', '').trim());
                if (!isNaN(val)) {
                    sqlFilters += " AND (CAST(REPLACE(REPLACE(o.rx_power, ' dBm', ''), ' ', '') AS REAL) <= ? AND o.rx_power != 'N/A')";
                    params.push(val);
                }
            } else if (rxTrim.startsWith('<')) {
                const val = parseFloat(rxTrim.replace('<', '').trim());
                if (!isNaN(val)) {
                    sqlFilters += " AND (CAST(REPLACE(REPLACE(o.rx_power, ' dBm', ''), ' ', '') AS REAL) < ? AND o.rx_power != 'N/A')";
                    params.push(val);
                }
            } else {
                sqlFilters += ' AND o.rx_power LIKE ?';
                params.push(`%${rxTrim}%`);
            }
        }

        return { sqlFilters, params };
    }

    /**
     * Count filtered ONUs on a specific OLT
     */
    async countFilteredOnusByOlt(oltId, { search, ponFilter, snFilter, nameFilter, customerFilter, statusFilter, rxFilter, reasonFilter }) {
        await ensureStateTables();
        try {
            const { sqlFilters, params } = this._buildOltOnuFilters(oltId, { search, ponFilter, snFilter, nameFilter, customerFilter, statusFilter, rxFilter, reasonFilter });
            const sql = `
                SELECT COUNT(*) as count 
                FROM olt_onus o
                LEFT JOIN customers c ON o.customer_id = c.id
                LEFT JOIN olt_onu_state s ON s.olt_id = o.olt_id AND s.onu_index = o.onu_index
                ${sqlFilters}
            `;
            const row = await dbService.dbGet(sql, params);
            return row ? row.count : 0;
        } catch (error) {
            logger.error(`[OltService] Error counting filtered ONUs by OLT ${oltId}: ${error.message}`);
            return 0;
        }
    }

    /**
     * Fetch ONUs by OLT with pagination, search, filters and ordering
     */
    async getOnusByOltPaginated(oltId, { start, length, search, ponFilter, snFilter, nameFilter, customerFilter, statusFilter, rxFilter, reasonFilter, orderColumn, orderDir }) {
        await ensureStateTables();
        try {
            const { sqlFilters, params } = this._buildOltOnuFilters(oltId, { search, ponFilter, snFilter, nameFilter, customerFilter, statusFilter, rxFilter, reasonFilter });
            
            // Map column index/name to actual database column
            let orderSql = ' ORDER BY o.onu_index ASC'; // default fallback
            if (orderColumn) {
                const dir = (orderDir && orderDir.toUpperCase() === 'DESC') ? 'DESC' : 'ASC';
                if (orderColumn === 'rx_power') {
                    if (dir === 'DESC') {
                        orderSql = ` ORDER BY (CASE WHEN o.rx_power IS NULL OR o.rx_power = '' OR o.rx_power LIKE '%N/A%' OR o.rx_power = '--' THEN -999.0 ELSE CAST(REPLACE(REPLACE(o.rx_power, ' dBm', ''), ' ', '') AS REAL) END) DESC`;
                    } else {
                        orderSql = ` ORDER BY (CASE WHEN o.rx_power IS NULL OR o.rx_power = '' OR o.rx_power LIKE '%N/A%' OR o.rx_power = '--' THEN 999.0 ELSE CAST(REPLACE(REPLACE(o.rx_power, ' dBm', ''), ' ', '') AS REAL) END) ASC`;
                    }
                } else {
                    const columnMap = {
                        'onu_index': 'o.onu_index',
                        'sn': 'o.sn',
                        'name': 'COALESCE(o.custom_name, o.name)',
                        'customer': 'COALESCE(c.name, c.username)',
                        'status': 'LOWER(o.status)'
                    };
                    const mappedCol = columnMap[orderColumn];
                    if (mappedCol) {
                        orderSql = ` ORDER BY ${mappedCol} ${dir}`;
                    }
                }
            }

            const sql = `
                SELECT 
                    o.*, 
                    c.name as customer_name, 
                    c.username as customer_username,
                    ${STATE_COLUMNS}
                FROM olt_onus o
                LEFT JOIN customers c ON o.customer_id = c.id
                LEFT JOIN olt_onu_state s ON s.olt_id = o.olt_id AND s.onu_index = o.onu_index
                ${sqlFilters}
                ${orderSql}
                LIMIT ? OFFSET ?
            `;
            
            params.push(parseInt(length) || 25, parseInt(start) || 0);
            return await dbService.dbAll(sql, params);
        } catch (error) {
            logger.error(`[OltService] Error getting paginated ONUs for OLT ${oltId}: ${error.message}`);
            return [];
        }
    }

    /**
     * Get unique ports for an OLT (used for filter dropdowns and alias mapping)
     */
    async getUniquePortsByOlt(oltId) {
        try {
            const sql = 'SELECT DISTINCT onu_index FROM olt_onus WHERE olt_id = ?';
            const rows = await dbService.dbAll(sql, [oltId]);
            const ports = [...new Set(rows.map(o => {
                if (!o.onu_index) return null;
                const beforeColon = o.onu_index.split(':')[0];
                const parts = beforeColon.split('/');
                return parts[parts.length - 1] || null;
            }))].filter(p => p !== null).sort((a,b) => {
                const numA = parseInt(a);
                const numB = parseInt(b);
                if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
                return a.localeCompare(b);
            });
            return ports;
        } catch (error) {
            logger.error(`[OltService] Error getting unique ports for OLT ${oltId}: ${error.message}`);
            return [];
        }
    }
}

module.exports = new OltService();
