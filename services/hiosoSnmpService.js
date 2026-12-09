const snmp = require('net-snmp');
const logger = require('../config/logger');
const crypto = require('crypto');
const axios = require('axios');

class HiosoSnmpService {
    constructor() {
        // Expanded OID Map for different chipsets / brands
        this.oidSets = {
            hioso: {
                enterpriseId: '34501',
                onuName: "1.3.6.1.4.1.34501.1.4.1.1.1.2",
                onuStatus: "1.3.6.1.4.1.34501.1.4.1.1.1.3",
                onuTxPower: "1.3.6.1.4.1.34501.1.4.1.1.1.4",
                onuRxPower: "1.3.6.1.4.1.34501.1.4.1.1.1.5",
                onuRxPowerAtOnu: "1.3.6.1.4.1.34501.1.4.1.1.1.28",
                onuSn: "1.3.6.1.4.1.34501.1.4.1.1.1.24",
                onuReboot: "1.3.6.1.4.1.34501.1.4.1.1.1.25",
                divider: 10
            },
            vsol: {
                enterpriseId: '25355',
                onuName: "1.3.6.1.4.1.25355.3.2.1.2.1.1.2",
                onuStatus: "1.3.6.1.4.1.25355.3.2.1.2.1.1.3",
                onuTxPower: "1.3.6.1.4.1.25355.3.2.1.2.1.5.1.1.3",
                onuRxPower: "1.3.6.1.4.1.25355.3.2.1.2.1.5.1.1.4",
                onuSn: "1.3.6.1.4.1.25355.3.2.1.2.1.1.16",
                onuReboot: "1.3.6.1.4.1.25355.3.2.1.2.1.1.13",
                divider: 100
            },
            hioso_c: {
                onuName: '1.3.6.1.4.1.25355.3.2.6.3.2.1.37',
                onuStatus: '1.3.6.1.4.1.25355.3.2.6.3.2.1.39',
                onuTxPower: '1.3.6.1.4.1.25355.3.2.6.14.2.1.4',
                onuRxPower: '1.3.6.1.4.1.25355.3.2.6.14.2.1.8',
                onuMac: '1.3.6.1.4.1.25355.3.2.6.3.2.1.11',
                divider: 1
            },
            hioso_gpon: {
                onuName: '1.3.6.1.4.1.25355.3.3.1.1.1.2',
                onuStatus: '1.3.6.1.4.1.25355.3.3.1.1.1.11',
                onuTxPower: '1.3.6.1.4.1.25355.3.3.1.1.4.1.2',
                onuRxPower: '1.3.6.1.4.1.25355.3.3.1.1.4.1.1',
                onuMac: '1.3.6.1.4.1.25355.3.3.1.1.1.5',
                divider: 100
            },
            zte: {
                enterpriseId: '3902',
                onuName: '1.3.6.1.4.1.3902.1012.3.28.1.1.2',
                onuSn: '1.3.6.1.4.1.3902.1012.3.28.1.1.5',
                onuStatus: '1.3.6.1.4.1.3902.1012.3.28.2.1.4',
                onuTxPower: '1.3.6.1.4.1.3902.1012.3.50.12.1.1.9',
                onuRxPower: '1.3.6.1.4.1.3902.1012.3.50.12.1.1.10',
                divider: 'zte'
            },
            huawei: {
                enterpriseId: '2011',
                onuName: '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.9',
                onuStatus: '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.10',
                onuTxPower: '1.3.6.1.4.1.2011.6.128.1.1.2.51.1.3',
                onuRxPower: '1.3.6.1.4.1.2011.6.128.1.1.2.51.1.4',
                onuSn: '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.3',
                divider: 100
            },
            hsgq_gpon: {
                onuName: '1.3.6.1.4.1.55047.1.3.2.1.2.1.5',
                onuStatus: '1.3.6.1.4.1.55047.1.3.2.1.2.1.13',
                onuTxPower: '1.3.6.1.4.1.55047.1.3.2.1.2.1.19',
                onuRxPower: '1.3.6.1.4.1.55047.1.3.2.1.2.1.20',
                onuSn: '1.3.6.1.4.1.55047.1.3.2.1.2.1.2',
                divider: 100
            },
            cdata: {
                enterpriseId: '3320',
                onuName: "1.3.6.1.4.1.3320.101.10.1.1.2",
                onuStatus: "1.3.6.1.4.1.3320.101.10.1.1.26",
                onuTxPower: "1.3.6.1.4.1.3320.101.10.5.1.5",
                onuRxPower: "1.3.6.1.4.1.3320.101.10.5.1.6",
                onuSn: "1.3.6.1.4.1.3320.101.10.1.1.4",
                onuReboot: "1.3.6.1.4.1.3320.101.10.1.1.29",
                divider: 10
            },
            hsgq: {
                enterpriseId: '44479',
                onuName: "1.3.6.1.4.1.44479.1.1.2.1.1.2",
                onuStatus: "1.3.6.1.4.1.44479.1.1.2.1.1.3",
                onuTxPower: "1.3.6.1.4.1.44479.1.1.2.1.1.4",
                onuRxPower: "1.3.6.1.4.1.44479.1.1.2.1.1.5",
                onuRxPowerAtOnu: "1.3.6.1.4.1.44479.1.1.2.1.1.28",
                onuSn: "1.3.6.1.4.1.44479.1.1.2.1.1.24",
                onuReboot: "1.3.6.1.4.1.44479.1.1.2.1.1.25",
                divider: 10
            }
        };
    }

    /**
     * Detect which OID set to use by checking the OLT's Enterprise ID
     * @param {Object} session 
     */
    async detectOidSet(session) {
        return new Promise((resolve) => {
            const sysObjectId = "1.3.6.1.2.1.1.2.0";
            session.get([sysObjectId], (err, vbs) => {
                if (err || !vbs || !vbs[0]) {
                    logger.warn(`[SNMP-DETECTION] Could not detect sysObjectId for ${session.target}: ${err ? err.message : 'No value'}. Using default Hioso set.`);
                    return resolve({ ...this.oidSets.hioso, model: 'unknown' });
                }
                const oid = vbs[0].value.toString();
                logger.info(`[SNMP-DETECTION] Detected sysObjectId: ${oid}`);
                
                let result = { ...this.oidSets.hioso, model: oid };
                
                if (oid.includes('.34501.')) result = this.oidSets.hioso;
                else if (oid.includes('.25355.3.3')) result = this.oidSets.hioso_gpon;
                else if (oid.includes('.25355.')) result = this.oidSets.vsol;
                else if (oid.includes('.3320.')) result = this.oidSets.cdata;
                else if (oid.includes('.44479.')) result = this.oidSets.hsgq;
                else if (oid.includes('.3902.')) result = this.oidSets.zte;
                else if (oid.includes('.2011.')) result = this.oidSets.huawei;
                else if (oid.includes('.55047.')) result = this.oidSets.hsgq_gpon;
                else if (oid.includes('.34592.')) result = this.oidSets.hsgq;
                
                resolve({ ...result, model: oid });
            });
        });
    }

    /**
     * Fetch all ONU data from a Hioso/V-Sol/C-Data OLT
     * Falls back to Web API for OLTs with limited SNMP (e.g. HA7304)
     * @param {Object} olt 
     */
    async fetchAllOnus(olt) {
        const brand = olt.brand ? olt.brand.toLowerCase() : '';
        if (brand === 'zte') {
            logger.info(`[HIOSO] ZTE brand OLT detected, bypassing SNMP walk and jumping directly to Telnet sync...`);
            const zteService = require('./zteService');
            return await zteService.fetchAllOnus(olt);
        }

        let session = null;
        try {
            // 1. Single session for both detection and walks
            const options = { 
                port: olt.snmp_port || 161, 
                timeout: 3000, // Shorter timeout for initial check
                retries: 0     // No retries for initial check to fail fast if non-SNMP
            };
            session = snmp.createSession(olt.ip_address, olt.snmp_community || 'public', options);
            
            const oidInfo = await this.detectOidSet(session);
            
            // Close initial short-timeout session
            try { session.close(); } catch(e) {}

            // HA7304 optimization: If model is 25355.4.3, jump directly to Web API
            if (oidInfo.model.includes('.25355.4.3')) {
                logger.info(`[HIOSO] Model HA7304 detected, jumping directly to Web API sync...`);
                return await this.fetchOnusViaWeb(olt);
            }

            // 2. Try SNMP First using a fresh resilient session (5s timeout, 2 retries)
            const onusSnmp = await this.fetchOnusViaSnmp(olt, oidInfo, null);
            if (onusSnmp && onusSnmp.length > 0) {
                return onusSnmp;
            }

            // 3. Brand specific Fallbacks
            const brand = olt.brand ? olt.brand.toLowerCase() : '';
            if (brand === 'hsgq') {
                logger.info(`[HIOSO] SNMP sync failed for HSGQ, attempting Web API...`);
                return await this.fetchOnusViaHsgqWeb(olt);
            } else if (brand === 'zte') {
                logger.info(`[SNMP-SYNC] SNMP sync failed for ZTE, attempting Telnet fallback...`);
                const zteService = require('./zteService');
                return await zteService.fetchAllOnus(olt);
            }

            // 4. Fallback to Web API (Hioso Generic)
            logger.info(`[HIOSO] SNMP sync returned 0 results, attempting Web API fallback...`);
            return await this.fetchOnusViaWeb(olt);
        } catch (err) {
            logger.info(`[HIOSO] SNMP check failed (${err.message}), trying Web API fallback...`);
            if (session) { try { session.close(); } catch (e) {} }
            return await this.fetchOnusViaWeb(olt);
        }
    }

    async fetchOnusViaSnmp(olt, existingOidSet = null, existingSession = null) {
        return new Promise(async (resolve, reject) => {
            const session = existingSession || snmp.createSession(olt.ip_address, olt.snmp_community || 'public', {
                port: olt.snmp_port || 161,
                retries: 2,
                timeout: 5000,
                version: snmp.Version2c
            });
            const onus = {};

            try {
                const currentOids = existingOidSet || await this.detectOidSet(session);
                
                const parseSignal = (val) => {
                    let num = parseFloat(val);
                    if (isNaN(num) || num === 0 || num === 65535 || num === -65535) return "0.00";
                    if (currentOids.divider === 'zte') return ((num - 15000) / 500).toFixed(2);
                    const div = currentOids.divider || 1;
                    if (Math.abs(num) > 500 && div === 1) return (num / 100).toFixed(2);
                    return (num / div).toFixed(2);
                };

                const formatMac = (val) => {
                    if (!val) return '';
                    if (Buffer.isBuffer(val)) {
                        if (val.length === 6) return Array.from(val).map(b => b.toString(16).padStart(2, '0')).join(':').toUpperCase();
                        const s = val.toString().trim();
                        if (/^[0-9A-Fa-f]{12}$/.test(s)) return s.match(/.{2}/g).join(':').toUpperCase();
                        return s.toUpperCase();
                    }
                    return val.toString().trim().toUpperCase();
                };

                const walk = (oid, name, callback) => {
                    return new Promise((res) => {
                        session.walk(oid, 20, (varbinds) => {
                            for (let i = 0; i < varbinds.length; i++) {
                                if (snmp.isVarbindError(varbinds[i])) continue;
                                callback(varbinds[i]);
                            }
                        }, (err) => {
                            res();
                        });
                    });
                };

                const extractIndex = (vbOid, baseOid) => {
                    if (vbOid.startsWith(baseOid)) {
                        return vbOid.substring(baseOid.length).replace(/^\./, '');
                    }
                    return vbOid.split('.').slice(-1)[0];
                };

                const taskConfigs = [
                    { oid: currentOids.onuName, name: 'ONU Name', cb: (vb) => {
                        const index = extractIndex(vb.oid, currentOids.onuName);
                        if (!onus[index]) onus[index] = { index, onu_id: index }; 
                        onus[index].name = vb.value.toString().replace(/[^\x20-\x7E]/g, '').trim();
                    }},
                    { oid: currentOids.onuStatus, name: 'ONU Status', cb: (vb) => {
                        const index = extractIndex(vb.oid, currentOids.onuStatus);
                        if (!onus[index]) onus[index] = { index, onu_id: index };
                        const v = parseInt(vb.value);
                        // Multi-brand status mapping
                        if (currentOids.enterpriseId === '3902') onus[index].status = (v === 3) ? 'Up' : 'Down'; // ZTE
                        else if (currentOids.enterpriseId === '2011') onus[index].status = (v === 1) ? 'Up' : 'Down'; // Huawei
                        else onus[index].status = (v === 1 || v === 3 || v === 4) ? 'Up' : 'Down'; // Generic/Hioso
                    }},
                    { oid: currentOids.onuRxPower, name: 'Rx Power', cb: (vb) => {
                        let index = extractIndex(vb.oid, currentOids.onuRxPower);
                        if (currentOids.enterpriseId === '3902' && index.endsWith('.1')) {
                            index = index.slice(0, -2);
                        }
                        if (!onus[index]) onus[index] = { index, onu_id: index }; 
                        if (onus[index].rx_power && onus[index].rx_power !== '--' && onus[index].rx_power !== '0.00') return;
                        onus[index].rx_power = parseSignal(vb.value);
                    }},
                    { oid: currentOids.onuRxPowerAtOnu, name: 'Rx Power (At ONU)', cb: (vb) => {
                        if (!vb || !vb.oid) return;
                        const index = extractIndex(vb.oid, currentOids.onuRxPowerAtOnu);
                        if (!onus[index]) onus[index] = { index, onu_id: index };
                        const sig = parseSignal(vb.value);
                        if (sig !== '0.00') onus[index].rx_power = sig;
                    }},
                    { oid: currentOids.onuTxPower, name: 'Tx Power', cb: (vb) => {
                        let index = extractIndex(vb.oid, currentOids.onuTxPower);
                        if (currentOids.enterpriseId === '3902' && index.endsWith('.1')) {
                            index = index.slice(0, -2);
                        }
                        if (!onus[index]) onus[index] = { index, onu_id: index };
                        onus[index].tx_power = parseSignal(vb.value);
                    }},
                    { oid: currentOids.onuSn, name: 'Serial Number', cb: (vb) => {
                        const index = extractIndex(vb.oid, currentOids.onuSn);
                        if (!onus[index]) onus[index] = { index, onu_id: index };
                        onus[index].sn = vb.value.toString().trim();
                    }},
                    { oid: currentOids.onuMac, name: 'MAC Address', cb: (vb) => {
                        const index = extractIndex(vb.oid, currentOids.onuMac);
                        if (!onus[index]) onus[index] = { index, onu_id: index };
                        onus[index].mac = formatMac(vb.value);
                    }}
                ].filter(t => t.oid); // Only walk if OID exists for this brand

                // Run all walks sequentially for ZTE to prevent packet drop/congestion, others in parallel
                if (currentOids.enterpriseId === '3902') {
                    for (const task of taskConfigs) {
                        await walk(task.oid, task.name, task.cb);
                    }
                } else {
                    await Promise.all(taskConfigs.map(task => walk(task.oid, task.name, task.cb)));
                }

                session.close();
                resolve(Object.values(onus).filter(o => o.name || o.sn || o.mac));
            } catch (err) {
                session.close();
                reject(err);
            }
        });
    }

    /**
     * Web API / Scraping implementation for Hioso HA7304
     */
    async fetchOnusViaWeb(olt) {
        try {
            const axios = require('axios');
            const auth = { 
                username: olt.username || 'admin', 
                password: olt.password || 'admin' 
            };
            // Ensure IP address is correct
            const baseUrl = `http://${olt.ip_address}:${olt.web_port || 80}`;
            
            logger.info(`[HIOSO] Scraping Web UI for ${olt.ip_address} (HA7304 fallback)...`);
            
            const res = await axios.get(`${baseUrl}/onuAllPonOnuList.asp`, { 
                auth, 
                timeout: 20000,
                headers: {
                    'Referer': `${baseUrl}/`
                }
            });

            if (res.status !== 200) {
                throw new Error(`Web UI returned status ${res.status}`);
            }

            // Parse onutable array from HTML
            const match = res.data.match(/var\s+onutable\s*=\s*new\s+Array\(([\s\S]*?)\);/);
            if (!match || !match[1]) {
                logger.warn(`[HIOSO] onutable array not found in Web UI for ${olt.ip_address}`);
                return [];
            }

            const cleanStr = match[1].replace(/\r?\n|\r/g, "").replace(/'/g, "");
            const items = cleanStr.split(',').map(s => s.trim());
            
            const onus = [];
            const fieldsPerOnu = 22;
            
            for (let i = 0; i < items.length; i += fieldsPerOnu) {
                if (!items[i]) continue;
                
                onus.push({
                    index: items[i],
                    onu_id: (i / fieldsPerOnu) + 1, // Row index for Web API reboot fallback
                    name: items[i + 1] === 'NA' ? 'Unknown' : items[i + 1],
                    sn: items[i + 2],
                    status: items[i + 3] === 'Up' ? 'Up' : 'Down',
                    tx_power: items[i + 14],
                    rx_power: items[i + 15],
                    uptime: items[i + 19]
                });
            }

            logger.info(`[HIOSO] Web Sync complete. Found ${onus.length} ONUs.`);
            return onus;

        } catch (err) {
            logger.error(`[HIOSO] Web API fallback failed for ${olt.ip_address}: ${err.message}`);
            throw err;
        }
    }

    /**
     * Reboot ONU via SNMP (Preferred) or Web API (Fallback)
     * @param {Object} olt { ip_address, web_port, snmp_community, username, password }
     * @param {string|number} onuId Numeric ID (e.g. 1025 or 1)
     * @param {string} onuIndex Display Index (e.g. 0/4:1)
     */
    async rebootOnu(olt, onuId, onuIndex) {
        // Use onuId (numeric) for all technical operations if available
        const techIndex = onuId || onuIndex;

        // 1. Try SNMP First
        try {
            logger.info(`[HIOSO] Attempting ONU reboot via SNMP: ${techIndex} on ${olt.ip_address}`);
            const result = await this.rebootOnuSnmp(olt, techIndex);
            if (result) {
                logger.info(`[HIOSO] Reboot via SNMP successful for ${techIndex}`);
                return true;
            }
        } catch (err) {
            logger.warn(`[HIOSO] SNMP reboot failed for ${techIndex}: ${err.message}. Trying Web API...`);
        }

        // 2. Brand specific Fallback to Web API
        try {
            if (olt.brand && olt.brand.toLowerCase() === 'hsgq') {
                return await this.rebootOnuHsgqWeb(olt, techIndex);
            }
            
            // Default Hioso Fallback
            const auth = { 
                username: olt.username || 'admin', 
                password: olt.password || 'admin' 
            };
            const baseUrl = `http://${olt.ip_address}:${olt.web_port || 80}`;

            logger.info(`[HIOSO] Sending reboot command via Web API (POST) to ONU ${techIndex} on OLT ${olt.ip_address}`);

            // Many V-Sol/Hioso actually prefer POST for goform
            const params = new URLSearchParams();
            params.append('index', techIndex);

            const res = await axios.post(`${baseUrl}/goform/formOnuReboot`, params, {
                auth,
                timeout: 10000,
                headers: {
                    'Referer': `${baseUrl}/onuAllPonOnuList.asp`,
                    'Content-Type': 'application/x-www-form-urlencoded'
                }
            });

            if (res.status === 200) {
                logger.info(`[HIOSO] Web Reboot command sent successfully to ${techIndex}`);
                return true;
            } else {
                logger.error(`[HIOSO] Web Reboot failed for ${techIndex}, OLT status: ${res.status}`);
                return false;
            }
        } catch (err) {
            logger.error(`[HIOSO] Full Reboot Failure for ${techIndex}: ${err.message}`);
            return false;
        }
    }

    /**
     * Internal helper for SNMP SET reboot
     */
    async rebootOnuSnmp(olt, onuIndex) {
        return new Promise(async (resolve, reject) => {
            const session = snmp.createSession(olt.ip_address, olt.snmp_community || 'public', {
                port: olt.snmp_port || 161,
                version: snmp.Version2c,
                timeout: 5000,
                retries: 1
            });

            try {
                const oidInfo = await this.detectOidSet(session);
                const rebootOid = `${oidInfo.onuReboot}.${onuIndex}`;
                
                const varbinds = [
                    {
                        oid: rebootOid,
                        type: snmp.ObjectType.Integer,
                        value: 1
                    }
                ];

                session.set(varbinds, (error, varbinds) => {
                    session.close();
                    if (error) {
                        reject(error);
                    } else {
                        resolve(true);
                    }
                });
            } catch (err) {
                if (session) { try { session.close(); } catch (e) {} }
                reject(err);
            }
        });
    }
    /**
     * Web API Scraper for HSGQ XE08ID (JSON based)
     */
    async fetchOnusViaHsgqWeb(olt) {
        try {
            const baseUrl = `http://${olt.ip_address}:${olt.web_port || 80}`;
            
            // 1. Login
            const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
            const base64 = (s) => Buffer.from(s).toString('base64');
            const username = olt.username || "root";
            
            const loginPayload = {
                method: "set",
                param: {
                    name: username,
                    key: md5(username + ":" + olt.password),
                    value: base64(olt.password),
                    captcha_v: "",
                    captcha_f: ""
                }
            };

            logger.info(`[HSGQ-WEB] Logging in to ${baseUrl} with user: ${username}...`);
            const loginRes = await axios.post(`${baseUrl}/userlogin?form=login`, loginPayload, {
                timeout: 10000,
                headers: {
                    'Content-Type': 'application/json;charset=UTF-8',
                    'Accept': 'application/json, text/plain, */*',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
                    'Referer': `${baseUrl}/`
                }
            });

            // The token is not in the body but usually in a cookie or sessionStorage.
            // However, the subagent said it's in sessionStorage.
            // In a Node.js context, we usually check cookies or see if it's returned in some way.
            // Wait, if it's a SPA, the token might be in the response headers or a specific field.
            // Let's re-check the subagent's finding: "stores an x-token in the sessionStorage after a successful login".
            // This usually means the API returns it in the response body or headers.
            
            // Re-evaluating login response: loginRes.data might have it?
            // Some HSGQ models return the token in the response body if 'method' is 'set' and 'form' is 'login'.
            
            // Let's try to find where the token comes from.
            // If it's not in the body, maybe it's in the cookies?
            
            let token = null;
            if (loginRes.headers['x-token']) {
                token = loginRes.headers['x-token'];
            } else if (loginRes.data && loginRes.data.token) {
                token = loginRes.data.token;
            } else if (loginRes.data && loginRes.data.data && loginRes.data.data.token) {
                token = loginRes.data.data.token;
            }
            
            if (!token) {
                logger.warn(`[HSGQ-WEB] Login response received but token not found. Code: ${loginRes.data.code}, Message: ${loginRes.data.message}`);
                throw new Error(`HSGQ Login Failed: ${loginRes.data.message || 'Token not found'}`);
            }

            const allOnus = [];
            const ports = [1, 2, 3, 4, 5, 6, 7, 8];

            for (const portId of ports) {
                try {
                    const res = await axios.get(`${baseUrl}/onu_allow_list?port_id=${portId}`, {
                        headers: { 'X-Token': token },
                        timeout: 5000
                    });

                    if (res.data && Array.isArray(res.data.data)) {
                        res.data.data.forEach(item => {
                            allOnus.push({
                                index: `${portId}/${item.onu_id}`,
                                onu_id: item.onu_id,
                                name: item.onu_name || 'Unknown',
                                sn: item.macaddr,
                                status: item.status === 'Online' ? 'Up' : 'Down',
                                tx_power: 'N/A', // Not in this specific API call usually
                                rx_power: item.receive_power || 'N/A'
                            });
                        });
                    }
                } catch (err) {
                    logger.warn(`[HSGQ-WEB] Failed to fetch port ${portId}: ${err.message}`);
                }
            }

            logger.info(`[HSGQ-WEB] Sync complete. Found ${allOnus.length} ONUs.`);
            return allOnus;

        } catch (err) {
            logger.error(`[HSGQ-WEB] Sync failed for ${olt.ip_address}: ${err.message}`);
            throw err;
        }
    }
    /**
     * Reboot ONU via HSGQ Web API
     */
    async rebootOnuHsgqWeb(olt, onuIndex) {
        try {
            const baseUrl = `http://${olt.ip_address}:${olt.web_port || 80}`;
            
            // 1. Get Token (similar to fetch)
            const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
            const base64 = (s) => Buffer.from(s).toString('base64');
            const username = olt.username || "root";
            
            const loginRes = await axios.post(`${baseUrl}/userlogin?form=login`, {
                method: "set",
                param: {
                    name: username,
                    key: md5(username + ":" + olt.password),
                    value: base64(olt.password),
                    captcha_v: "",
                    captcha_f: ""
                }
            }, { timeout: 10000 });

            let token = loginRes.headers['x-token'] || (loginRes.data && loginRes.data.token) || (loginRes.data && loginRes.data.data && loginRes.data.data.token);
            if (!token) throw new Error("Could not retrieve X-Token for reboot");

            // 2. Parse port_id and onu_id from index (e.g. "1/5")
            const parts = onuIndex.split('/');
            if (parts.length < 2) throw new Error("Invalid ONU index format for HSGQ reboot");
            
            const port_id = parseInt(parts[0]);
            const onu_id = parseInt(parts[1]);

            // 3. Send Reboot Command
            const rebootPayload = {
                method: "reboot",
                param: {
                    port_id: port_id,
                    onu_id: [onu_id]
                }
            };

            logger.info(`[HSGQ-WEB] Rebooting ONU ${onuIndex} on ${olt.ip_address}...`);
            const res = await axios.post(`${baseUrl}/onu_allow_list?form=batch`, rebootPayload, {
                headers: { 'X-Token': token },
                timeout: 10000
            });

            return res.data && (res.data.code === 1 || res.data.message === 'success');

        } catch (err) {
            logger.error(`[HSGQ-WEB] Reboot failed for ${onuIndex} on ${olt.ip_address}: ${err.message}`);
            return false;
        }
    }
}

module.exports = new HiosoSnmpService();
