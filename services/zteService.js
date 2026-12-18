const net = require('net');
const axios = require('axios');
const logger = require('../config/logger');
const { getSetting } = require('../config/settingsManager');

function sanitizeTelnetArg(val, fallback = '', maxLen = 64) {
    if (val === undefined || val === null) return fallback;
    const cleaned = String(val).replace(/[\r\n\x00-\x1f;|`$&<>\\]/g, '').trim();
    return cleaned ? cleaned.slice(0, maxLen) : fallback;
}

class ZteService {
    /**
     * Generates a ZTE OLT provisioning script (Telnet commands)
     * @param {Object} params - Provisioning parameters
     */
    generateProvisioningScript(params) {
        const shelf = sanitizeTelnetArg(params.shelf, '1', 8).replace(/[^0-9]/g, '') || '1';
        const slot = sanitizeTelnetArg(params.slot, '1', 8).replace(/[^0-9]/g, '') || '1';
        const port = sanitizeTelnetArg(params.port, '1', 8).replace(/[^0-9]/g, '') || '1';
        const onu_index = sanitizeTelnetArg(params.onu_index, '1', 8).replace(/[^0-9]/g, '') || '1';
        const sn = sanitizeTelnetArg(params.sn, '', 32).replace(/[^a-zA-Z0-9_-]/g, '');
        const cleanName = sanitizeTelnetArg(params.name, '', 48).replace(/\s+/g, '_');
        const pppoe_user = sanitizeTelnetArg(params.pppoe_user, '', 64).replace(/\s+/g, '');
        const pppoe_pass = sanitizeTelnetArg(params.pppoe_pass, '', 64).replace(/\s+/g, '');
        const vlan = sanitizeTelnetArg(params.vlan, '100', 8).replace(/[^0-9]/g, '') || '100';
        const onu_type = sanitizeTelnetArg(params.onu_type, 'XPON', 24).replace(/[^a-zA-Z0-9_-]/g, '');
        const service_port_id = sanitizeTelnetArg(params.service_port_id, '1', 8).replace(/[^0-9]/g, '') || '1';

        const interfaceID = `gpon-olt_${shelf}/${slot}/${port}`;
        const onuInterfaceID = `gpon-onu_${shelf}/${slot}/${port}:${onu_index}`;
        const tcontIndex = '1';
        const gemportIndex = '1';
        const tcontProfile = sanitizeTelnetArg(params.tcont_profile, 'default', 32).replace(/\s+/g, '');
        const trafficProfile = params.traffic_profile || 'default';

        let g = `configure terminal\n`;
        g += `! --- CONFIG: ${cleanName} (${sn}) ---\n`;
        g += `interface ${interfaceID}\n`;
        g += `onu ${onu_index} type ${onu_type} sn ${sn}\n`;
        g += `exit\n`;
        g += `!DELAY 2000\n`;

        g += `interface ${onuInterfaceID}\n`;
        if (cleanName) g += `name ${cleanName}\n`;
        g += `description ${cleanName}\n`;
        g += `tcont ${tcontIndex} name TCONT-${tcontIndex} profile ${tcontProfile}\n`;
        g += `gemport ${gemportIndex} name GEM-${gemportIndex} tcont ${tcontIndex}\n`;
        g += `gemport ${gemportIndex} traffic-limit upstream default downstream default\n`;
        g += `service-port ${service_port_id} vport 1 user-vlan ${vlan} vlan ${vlan}\n`;
        g += `exit\n`;
        g += `!DELAY 500\n`;

        g += `pon-onu-mng ${onuInterfaceID}\n`;
        g += `service 1 gemport ${gemportIndex} vlan ${vlan}\n`;
        g += `vlan port veip_1 mode trunk\n`;

        if (pppoe_user && pppoe_pass) {
            g += `wan-ip 1 mode pppoe username ${pppoe_user} password ${pppoe_pass} vlan-profile ${vlan} host 1\n`;
        }
        g += `exit\n`;
        
        g += `write\n`;

        return g;
    }

    /**
     * Sends provisioning request to external ZTE manager application
     */
    async provisionViaExternalApi(olt, params) {
        try {
            const apiUrl = await getSetting('zte_provisioning_url') || 'http://localhost:3003/provision';
            const apiKey = await getSetting('zte_provisioning_key') || 'mediatech_secret_key';
            const script = this.generateProvisioningScript(params);
            
            const payload = {
                script,
                meta: {
                    sn: params.sn,
                    name: params.name,
                    servicePort: params.service_port_id,
                    interface: `${params.rack}/${params.shelf}/${params.slot}/${params.port}:${params.onu_index}`,
                    rack: params.rack,
                    shelf: params.shelf,
                    slot: params.slot,
                    port: params.port,
                    onuIndex: params.onu_index,
                    vlan: params.vlan,
                    pppoeUser: params.pppoe_user,
                    pppoePass: params.pppoe_pass,
                    pppoeProfile: params.pppoe_profile,
                    customer_id: params.customer_id
                }
            };

            logger.info(`[ZTE-PROVISION] Sending request to ${apiUrl} for SN: ${params.sn}`);
            const response = await axios.post(apiUrl, payload, {
                headers: {
                    'x-api-key': apiKey
                }
            });
            return response.data;
        } catch (err) {
            logger.error(`[ZTE-PROVISION] External API Error: ${err.message}`);
            return { success: false, error: err.message };
        }
    }
    /**
     * Executes a set of commands over Telnet to a ZTE OLT
     */
    async executeTelnet(olt, commands) {
        return new Promise((resolve, reject) => {
            const { ip_address, username, password } = olt;
            // Defaulting to port 23 if not specified, though the DB field is web_port
            const port = 23; 
            
            logger.info(`[ZTE-TELNET] Connecting to ${ip_address}:${port}...`);
            const socket = new net.Socket();
            let outputData = '';
            let stage = 'CONNECT';
            let buffer = '';
            let currentResolve = null;
            let currentCmd = '';
            let commandSentTime = 0;
            
            const globalTimeout = setTimeout(() => { 
                logger.error(`[ZTE-TELNET] Timeout reached for ${ip_address}`);
                socket.destroy(); 
                reject(new Error("Telnet Timeout (90s)")); 
            }, 90000);
            
            socket.connect(port, ip_address, () => { 
                logger.info(`[ZTE-TELNET] Connected. Waiting for login...`);
                setTimeout(() => { if(stage === 'CONNECT') socket.write('\r\n'); }, 1000); 
            });
            
            socket.on('data', (data) => {
                const chunk = data.toString(); 
                outputData += chunk;
                buffer += chunk;
                
                if (stage === 'CONNECT' && (chunk.match(/Username:|Login:/i) || buffer.match(/Username:|Login:/i))) { 
                    socket.write(username + '\r\n'); 
                    stage = 'USER'; 
                    buffer = ''; 
                }
                else if (stage === 'USER' && (chunk.match(/Password:/i) || buffer.match(/Password:/i))) { 
                    socket.write(password + '\r\n'); 
                    stage = 'PASS'; 
                    buffer = ''; 
                }
                else if (stage === 'PASS' && (chunk.match(/(?:>|#|sibango)/) || buffer.match(/(?:>|#|sibango)/))) { 
                    socket.write('terminal length 0\r\n'); 
                    stage = 'SHELL'; 
                    buffer = ''; 
                    setTimeout(() => runCommandsSequence(), 500); 
                }
                else if (stage === 'SHELL') {
                    const fullText = (buffer + chunk).toLowerCase();
                    if (fullText.includes('[yes/no]') || fullText.includes('confirm to reboot?')) {
                        logger.info(`[ZTE-TELNET] Auto-responding to [yes/no] confirmation prompt: ${buffer.trim() || chunk.trim()}`);
                        socket.write('yes\r\n');
                        buffer = '';
                    }
                    else if (fullText.includes('[y/n]') || fullText.includes('(y/n)') || fullText.includes('y or n') || chunk.match(/\[y\/n\]|\(y\/n\)|y\s*or\s*n/i)) {
                        logger.info(`[ZTE-TELNET] Auto-responding to [y/n] confirmation prompt: ${buffer.trim() || chunk.trim()}`);
                        socket.write('y\r\n');
                        buffer = '';
                    }
                    else if (buffer.match(/(?:sibango|#)\s*$/i)) {
                        if (currentResolve) {
                            const tempResolve = currentResolve;
                            currentResolve = null;
                            buffer = '';
                            tempResolve();
                        }
                    }
                }
            });
            
            const runCommandsSequence = async () => {
                try {
                    for (let i = 0; i < commands.length; i++) {
                        const cmd = commands[i];
                        if (cmd.startsWith('!DELAY')) { 
                            const ms = parseInt(cmd.split(' ')[1]) || 1000; 
                            await new Promise(r => setTimeout(r, ms));
                            continue;
                        }
                        if (cmd.trim() !== '' && !cmd.trim().startsWith('!')) { 
                            const tStart = Date.now();
                            logger.info(`[ZTE-TELNET] Sending command [${i+1}/${commands.length}]: "${cmd}"`);
                            await new Promise((resolveCmd) => {
                                currentResolve = resolveCmd;
                                currentCmd = cmd.trim();
                                commandSentTime = Date.now();
                                buffer = ''; // Clear buffer before sending command
                                socket.write(cmd + '\r\n');
                            });
                            logger.info(`[ZTE-TELNET] Command [${i+1}/${commands.length}] finished in ${Date.now() - tStart}ms`);
                            // Extra 200ms padding for safety
                            await new Promise(r => setTimeout(r, 200));
                        }
                    }
                    // All commands processed, close the socket nicely
                    setTimeout(() => socket.end(), 1000);
                } catch (err) {
                    logger.error(`[ZTE-TELNET] Sequence error: ${err.message}`);
                    socket.destroy();
                    reject(err);
                }
            };
            
            socket.on('close', () => { 
                clearTimeout(globalTimeout); 
                resolve({ success: true, raw: outputData || "Success" }); 
            });
            
            socket.on('error', (err) => { 
                clearTimeout(globalTimeout); 
                resolve({ success: false, raw: `Error: ${err.message}` }); 
            });
        });
    }

    /**
     * Scans for unconfigured ONUs on a given OLT
     */
    async findUnconfiguredOnus(olt) {
        try {
            const result = await this.executeTelnet(olt, ['show gpon onu uncfg']);
            if (!result.success) return [];

            const lines = result.raw.split('\n');
            const parsed = [];
            // Regex from MonitoringModule.jsx
            const regex = /(?:gpon-onu_)?(\d{1,2})\/(\d{1,2})\/(\d{1,2}):(\d{1,3})\s+([A-Z0-9]+)/i;
            
            lines.forEach(line => {
                const match = line.match(regex);
                if (match) {
                    parsed.push({
                        olt_id: olt.id,
                        olt_name: olt.name,
                        olt_ip: olt.ip_address,
                        rack: null, 
                        shelf: match[1],
                        slot: match[2],
                        port: match[3],
                        index: match[4],
                        onu_index: match[4],
                        sn: match[5],
                        interface: `${match[1]}/${match[2]}/${match[3]}:${match[4]}`
                    });
                }
            });
            return parsed;
        } catch (error) {
            logger.error(`[ZTE-SERVICE] findUnconfiguredOnus error: ${error.message}`);
            return [];
        }
    }

    /**
     * Registers an ONU with provided parameters
     * @param {Object} olt - OLT database object
     * @param {Object} params - Registration parameters (rack, shelf, slot, onu_index, sn, name, pppoe_user, pppoe_pass, vlan, etc.)
     */
    async registerOnu(olt, params) {
        const {
            rack, shelf, slot, port, onu_index, sn, name,
            pppoe_user, pppoe_pass, vlan,
            onu_type = 'XPON', // Default values
            tcont_profile = 'default',
            traffic_profile = 'default'
        } = params;

        const description = name || 'Auto-Provisioning';
        const interfaceID = `gpon-olt_${shelf}/${slot}/${port}`;
        const onuInterfaceID = `gpon-onu_${shelf}/${slot}/${port}:${onu_index}`;
        const vlanService = vlan || '100'; 
        const commands = [
            'configure terminal',
            `interface ${interfaceID}`,
            `onu ${onu_index} type ${onu_type} sn ${sn}`,
            'exit',
            '!DELAY 2000',
            `interface ${onuInterfaceID}`,
            `name ${name}`,
            `description ${description}`,
            `tcont 1 name TCONT-1 profile ${tcont_profile}`,
            `gemport 1 name GEM-1 tcont 1`,
            `gemport 1 traffic-limit upstream default downstream default`,
            `service-port 1 vport 1 user-vlan ${vlanService} vlan ${vlanService}`,
            'exit',
            `pon-onu-mng ${onuInterfaceID}`,
            `service 1 gemport 1 vlan ${vlanService}`,
            `vlan port veip_1 mode trunk`,
            pppoe_user && pppoe_pass ? `wan-ip 1 mode pppoe username ${pppoe_user} password ${pppoe_pass} vlan-profile ${vlanService} host 1` : '! NO PPPOE',
            'exit',
            'exit',
            'write'
        ];

        // Special handling for !DELAY in executeTelnet
        // Keep !DELAY but remove other comment lines starting with !
        const cleanCommands = commands.filter(cmd => !cmd.startsWith('!') || cmd.startsWith('!DELAY'));

        logger.info(`[ZTE-SERVICE] Registering ONU ${sn} as ${name} on ${olt.name}`);
        const result = await this.executeTelnet(olt, cleanCommands);
        return result;
    }

    /**
     * Deletes an ONU configuration from the OLT (for rollback)
     */
    async deleteOnu(olt, params) {
        const { rack, shelf, slot, onu_index } = params;
        const commands = [
            'configure terminal',
            `interface gpon-olt_${shelf}/${slot}/${port}`,
            `no onu ${onu_index}`,
            'exit',
            'exit',
            'write'
        ];
        logger.info(`[ZTE-SERVICE] Deleting ONU at ${rack}/${shelf}/${slot}:${onu_index} on ${olt.name} (Rollback)`);
        return await this.executeTelnet(olt, commands);
    }

    /**
     * Fetches all registered ONUs from ZTE OLT
     * Combines 'show gpon onu state' for status and 'show running-config' for SNs
     */
    /**
     * Fast pure-SNMP sync for ZTE C300/C320:
     * - Name & Serial Number: subtree walk (~1s masing-masing untuk 561 ONU).
     * - Phase State (`1012.3.28.2.1.4`): batchGet(10) agar akurat 100% (working/LOS/DyingGasp/offline)
     *   tanpa membuat SNMP agent ZTE timeout.
     * - RX Power (`1012.3.50.12.1.1.10`): batchGet(8) HANYA untuk ONU yang `working` (phase=3),
     *   sehingga bebas `65535` dan jauh lebih cepat.
     * - Tidak membuka sesi Telnet saat sinkronisasi; Telnet hanya dipakai manual (detail/last disconnect, reboot, provisioning).
     */
    async fetchOnusViaSnmpHybrid(olt) {
        const snmp = require('net-snmp');
        const started = Date.now();
        const createSnmpSession = (timeout = 3000, retries = 1) => snmp.createSession(olt.ip_address, olt.snmp_community || 'public', {
            port: Number(olt.snmp_port) || 161,
            version: snmp.Version2c,
            timeout,
            retries
        });

        const walkMap = (sess, baseOid, maxRep = 20) => new Promise((resolve) => {
            const out = {};
            sess.subtree(baseOid, maxRep, (vbs) => {
                for (const vb of vbs) {
                    if (!snmp.isVarbindError(vb) && vb.oid.startsWith(baseOid + '.')) {
                        out[vb.oid.slice(baseOid.length + 1)] = vb.value;
                    }
                }
            }, () => resolve(out));
        });

        const batchGet = async (oids, chunkSize = 10, paceMs = 60, maxPasses = 3) => {
            const out = {};
            let pending = [...oids];
            for (let pass = 1; pass <= maxPasses && pending.length > 0; pass++) {
                if (pass > 1) {
                    // Cooldown bertahap + sesi baru jika masih ada OID yang gagal/NoSuchInstance
                    await new Promise((res) => setTimeout(res, pass === 2 ? 1500 : 2500));
                }
                const sess = createSnmpSession(3500, 1);
                const curChunk = pass >= 3 ? Math.min(5, chunkSize) : chunkSize;
                try {
                    const nextPending = [];
                    for (let i = 0; i < pending.length; i += curChunk) {
                        const slice = pending.slice(i, i + curChunk);
                        await new Promise((resolve) => {
                            sess.get(slice, (err, vbs) => {
                                if (!err && Array.isArray(vbs)) {
                                    for (const vb of vbs) {
                                        if (!snmp.isVarbindError(vb)) out[vb.oid] = vb.value;
                                    }
                                }
                                resolve();
                            });
                        });
                        for (const oid of slice) {
                            if (out[oid] === undefined) nextPending.push(oid);
                        }
                        if (paceMs > 0 && i + curChunk < pending.length) {
                            await new Promise((res) => setTimeout(res, paceMs));
                        }
                    }
                    pending = nextPending;
                } finally {
                    try { sess.close(); } catch (_) {}
                }
            }
            return out;
        };

        const ZTE_PHASE_MAP = {
            0: 'logging',
            1: 'LOS',
            2: 'syncMib',
            3: 'working',
            4: 'DyingGasp',
            5: 'authFailed',
            6: 'offline'
        };

        const decodeZteSn = (val) => {
            if (!val) return null;
            if (Buffer.isBuffer(val)) {
                if (val.length === 8) {
                    return (val.toString('ascii', 0, 4) + val.toString('hex', 4)).toUpperCase();
                }
                return val.toString('utf8').replace(/\0/g, '').trim().toUpperCase() || null;
            }
            return String(val).replace(/\0/g, '').trim().toUpperCase() || null;
        };

        const decodeZteRx = (val) => {
            const raw = Number(val);
            if (!Number.isFinite(raw) || raw >= 65000 || raw === 0) return 'N/A';
            const dbm = raw <= 30000 ? (raw * 0.002) - 30 : ((raw - 65536) * 0.002) - 30;
            if (!Number.isFinite(dbm) || dbm >= 0 || dbm < -45) return 'N/A';
            return dbm.toFixed(2);
        };

        const decodeZteOnuIndex = (ponIdxStr, onuIdStr) => {
            const ponIdx = Number(ponIdxStr);
            if (!Number.isFinite(ponIdx)) return null;
            const slot = (ponIdx >>> 16) & 0xff;
            const port = (ponIdx >>> 8) & 0xff;
            return `1/${slot}/${port}:${onuIdStr}`;
        };

        const PHASE_BASE = '1.3.6.1.4.1.3902.1012.3.28.2.1.4.';
        const RX_BASE = '1.3.6.1.4.1.3902.1012.3.50.12.1.1.10.';

        let nameMap = {};
        let snMap = {};
        let phaseRes = {};
        let rxRes = {};
        const tWalk = Date.now();
        const walkSess = createSnmpSession();
        try {
            nameMap = await walkMap(walkSess, '1.3.6.1.4.1.3902.1012.3.28.1.1.2', 20);
            snMap = await walkMap(walkSess, '1.3.6.1.4.1.3902.1012.3.28.1.1.5', 20);
        } finally {
            try { walkSess.close(); } catch (_) {}
        }

        const allKeys = Array.from(new Set([...Object.keys(nameMap), ...Object.keys(snMap)]));
        if (allKeys.length === 0) {
            return null; // SNMP tidak mengembalikan data ONU -> fallback Telnet penuh
        }

        // Tunggu sampai SNMP agent ZTE C300 benar-benar siap setelah subtree walk (probe 1 OID max 6x)
        const probeOid = `${PHASE_BASE}${allKeys[0]}`;
        for (let attempt = 0; attempt < 6; attempt++) {
            await new Promise((r) => setTimeout(r, attempt === 0 ? 1500 : 1000));
            const ready = await new Promise((resolve) => {
                const probeSess = createSnmpSession(2500, 0);
                probeSess.get([probeOid], (err, vbs) => {
                    try { probeSess.close(); } catch (_) {}
                    resolve(!err && Array.isArray(vbs) && vbs[0] && !snmp.isVarbindError(vbs[0]));
                });
            });
            if (ready) break;
        }

        // 1. Ambil Phase State akurat (working/LOS/DyingGasp/offline) via batchGet(10) dengan auto-retry hingga 3 pass
        const tPhase = Date.now();
        phaseRes = await batchGet(allKeys.map((k) => `${PHASE_BASE}${k}`), 10, 60, 3);
        const workingKeys = allKeys.filter((k) => Number(phaseRes[`${PHASE_BASE}${k}`]) === 3);
        logger.info(`[ZTE-SNMP] PhaseState selesai dalam ${((Date.now() - tPhase) / 1000).toFixed(1)}s: got=${Object.keys(phaseRes).length}/${allKeys.length}, working=${workingKeys.length}`);

        // 2. Ambil RX Power via batchGet(10) HANYA untuk ONU yang working (phase === 3)
        await new Promise((r) => setTimeout(r, 400));
        const tRx = Date.now();
        rxRes = await batchGet(workingKeys.map((k) => `${RX_BASE}${k}.1`), 10, 60, 2);
        logger.info(`[ZTE-SNMP] RX Power selesai dalam ${((Date.now() - tRx) / 1000).toFixed(1)}s: rxRead=${Object.keys(rxRes).length}/${workingKeys.length} (total ${((Date.now() - tWalk) / 1000).toFixed(1)}s)`);

        // Jika masih ada ONU yang PhaseState-nya tidak terbaca setelah 3 pass, pertahankan status terakhir dari DB (jangan asal tandai DOWN)
        let prevStatusMap = new Map();
        const missingPhaseCount = allKeys.length - Object.keys(phaseRes).length;
        if (missingPhaseCount > 0 && olt.id) {
            try {
                const db = require('./dbService');
                const rows = await db.dbAll('SELECT onu_index, status, rx_power, phase_state FROM olt_onus WHERE olt_id = ?', [olt.id]);
                for (const r of (rows || [])) prevStatusMap.set(r.onu_index, r);
            } catch (_) {}
        }

        const keys = new Set([...Object.keys(nameMap), ...Object.keys(snMap)]);
        if (keys.size === 0) {
            return null;
        }

        const onusByIndex = new Map();
        for (const key of keys) {
            const dot = key.indexOf('.');
            if (dot <= 0) continue;
            const ponIdx = key.slice(0, dot);
            const onuId = key.slice(dot + 1);
            const idx = decodeZteOnuIndex(ponIdx, onuId);
            if (!idx) continue;

            const name = nameMap[key]
                ? (Buffer.isBuffer(nameMap[key]) ? nameMap[key].toString('utf8') : String(nameMap[key])).replace(/\0/g, '').trim()
                : '';
            const sn = decodeZteSn(snMap[key]) || 'Unknown';
            const phaseCode = phaseRes[`${PHASE_BASE}${key}`];

            let status;
            let phaseName;
            let rx;
            if (phaseCode === undefined) {
                const prev = prevStatusMap.get(idx);
                status = prev && prev.status ? prev.status : 'UNKNOWN';
                phaseName = prev && prev.phase_state ? prev.phase_state : 'unknown';
                rx = prev && prev.rx_power ? prev.rx_power : 'N/A';
            } else {
                const isWorking = Number(phaseCode) === 3;
                status = isWorking ? 'UP' : 'DOWN';
                phaseName = ZTE_PHASE_MAP[Number(phaseCode)] || String(phaseCode);
                rx = isWorking ? decodeZteRx(rxRes[`${RX_BASE}${key}.1`]) : 'N/A';
            }

            onusByIndex.set(idx, {
                index: idx,
                onu_id: Number(onuId) || null,
                sn,
                name: name || 'Unknown',
                status,
                phase_state: phaseName,
                rx_power: rx,
                tx_power: 'N/A'
            });
        }

        const list = Array.from(onusByIndex.values());
        const elapsed = ((Date.now() - started) / 1000).toFixed(1);
        logger.info(`[ZTE-SNMP] Sync ${olt.ip_address} selesai dalam ${elapsed}s: ${list.length} ONU (pure SNMP Name/SN/PhaseState/RX, tanpa Telnet)`);
        return list;
    }

    /**
     * Eksekusi 1 perintah CLI read-only ZTE via Telnet dengan negosiasi IAC cepat & timeout ketat.
     */
    _runFastTelnetCmd(olt, command, timeoutMs = 12000) {
        return new Promise((resolve, reject) => {
            const sock = net.createConnection({ host: olt.ip_address, port: 23 });
            let stage = 'login';
            let acc = '';
            let output = '';
            let bytes = 0;
            let finished = false;
            const done = (err, val) => {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                try { sock.write('exit\r\n'); } catch (_) {}
                try { sock.end(); sock.destroy(); } catch (_) {}
                if (err) reject(err); else resolve(val);
            };
            const timer = setTimeout(() => {
                if (stage === 'cmd' && output.length > 0) return done(null, output);
                done(new Error(`Telnet fast timeout (${timeoutMs}ms)`));
            }, timeoutMs);

            sock.on('connect', () => {
                setTimeout(() => { if (!finished && stage === 'login' && bytes === 0) sock.write('\r\n'); }, 1500);
            });

            const stripIac = (buf) => {
                const out = [];
                for (let i = 0; i < buf.length; i++) {
                    if (buf[i] === 0xff && i + 2 < buf.length) {
                        const cmd = buf[i + 1], opt = buf[i + 2];
                        if (cmd === 0xfd) sock.write(Buffer.from([0xff, 0xfc, opt]));
                        else if (cmd === 0xfb) sock.write(Buffer.from([0xff, 0xfe, opt]));
                        i += 2;
                    } else if (buf[i] !== 0x00) out.push(buf[i]);
                }
                return Buffer.from(out).toString('utf8');
            };

            sock.on('data', (chunk) => {
                bytes += chunk.length;
                const text = stripIac(chunk);
                acc += text;
                if (stage === 'login') {
                    if (/username\s*:/i.test(acc)) { acc = ''; sock.write((olt.username || '') + '\r\n'); }
                    else if (/password\s*:/i.test(acc)) { stage = 'pass'; acc = ''; sock.write((olt.password || '') + '\r\n'); }
                } else if (stage === 'pass') {
                    if (/%Error|invalid|bad password|fail/i.test(acc)) return done(new Error('Login Telnet ditolak'));
                    if (/#\s*$/.test(acc)) { stage = 'term'; acc = ''; sock.write('terminal length 0\r\n'); }
                    else if (/>\s*$/.test(acc)) { acc = ''; sock.write('enable\r\n'); }
                } else if (stage === 'term') {
                    if (/#\s*$/.test(acc)) { stage = 'cmd'; acc = ''; output = ''; sock.write(command + '\r\n'); }
                } else if (stage === 'cmd') {
                    output += text;
                    if (/--More--/i.test(acc)) { acc = ''; sock.write(' '); return; }
                    if (/#\s*$/.test(acc)) { done(null, output); }
                }
            });
            sock.on('error', (e) => done(e));
            sock.on('close', () => done(null, output));
        });
    }

    async fetchAllOnus(olt) {
        try {
            // 0. Prioritaskan mode Hybrid (SNMP untuk Name/SN/RX + 1 perintah Telnet ringan untuk status/DyingGasp/LOS)
            if (olt.snmp_community || true) {
                try {
                    const hybrid = await this.fetchOnusViaSnmpHybrid(olt);
                    if (Array.isArray(hybrid) && hybrid.length > 0) {
                        return hybrid;
                    }
                } catch (hyErr) {
                    logger.warn(`[ZTE-SERVICE] Hybrid SNMP sync gagal (${hyErr.message}), fallback ke Telnet penuh...`);
                }
            }

            logger.info(`[ZTE-SERVICE] Fetching all ONUs via full Telnet for ${olt.name} (${olt.ip_address})...`);
            
            // 1. Get status for all ONUs
            const stateResult = await this.executeTelnet(olt, ['show gpon onu state']);
            if (!stateResult.success) {
                throw new Error(`Failed to execute show gpon onu state: ${stateResult.raw}`);
            }

            const stateLines = stateResult.raw.split('\n');
            const onuStatusMap = {};
            const uniquePorts = new Set();

            // Regex: 1/2/1:1     enable       enable      working      1(GPON)
            // Some OLTs might have gpon-onu_ prefix
            const stateRegex = /(?:gpon-onu_)?(\d{1,2}\/\d{1,2}\/\d{1,2}):(\d{1,3})\s+(\w+)\s+(\w+)\s+(\w+)/i;

            stateLines.forEach(line => {
                const match = line.match(stateRegex);
                if (match) {
                    const portPath = match[1]; // e.g. 1/2/1
                    const index = match[2];    // e.g. 1
                    const phaseState = match[5].toLowerCase();
                    
                    const fullIndex = `${portPath}:${index}`;
                    onuStatusMap[fullIndex] = {
                        index: fullIndex,
                        status: phaseState === 'working' ? 'UP' : 'DOWN',
                        phase_state: match[5],
                        name: ''
                    };
                    uniquePorts.add(portPath);
                }
            });

            logger.info(`[ZTE-SERVICE] Found ${Object.keys(onuStatusMap).length} configured ONUs across ${uniquePorts.size} ports.`);

            // 2. Get SNs, RX Power, and Names
            const powerCommands = Array.from(uniquePorts).map(port => `show pon power onu-rx gpon-olt_${port}`);
            
            const allCommands = [...powerCommands, 'show running-config | include gpon-olt_| type |gpon-onu_|  name '];
            const configResult = await this.executeTelnet(olt, allCommands);
            
            if (configResult.success) {
                const configLines = configResult.raw.split('\n');
                let currentPort = null;
                const portRegex = /interface gpon-olt_(\d{1,2}\/\d{1,2}\/\d{1,2})/i;
                const snRegex = /onu\s+(\d+)\s+type\s+[^\s]+\s+sn\s+([A-Z0-9]+)/i;
                
                // Regex for rx power: gpon-onu_1/2/1:1    -21.022(dbm) or N/A
                const rxRegex = /(?:gpon-onu_)?(\d{1,2}\/\d{1,2}\/\d{1,2}):(\d{1,3})\s+([-\d.]+|N\/A)(?:\(dbm\))?/i;

                // Regex for onu names
                let currentOnuIndex = null;
                const onuIntRegex = /interface\s+gpon-onu_(\d{1,2}\/\d{1,2}\/\d{1,2}:\d{1,3})/i;
                const onuNameRegex = /^\s*name\s+(.+)$/i;

                configLines.forEach(line => {
                    const cleanLine = line.replace(/[\r\n]+/g, '');
                    
                    const portMatch = cleanLine.match(portRegex);
                    if (portMatch) {
                        currentPort = portMatch[1];
                    } else if (currentPort) {
                        const snMatch = cleanLine.match(snRegex);
                        if (snMatch) {
                            const index = snMatch[1];
                            const sn = snMatch[2];
                            const fullIndex = `${currentPort}:${index}`;
                            
                            if (onuStatusMap[fullIndex]) {
                                onuStatusMap[fullIndex].sn = sn;
                            }
                        }
                    }
                    
                    const rxMatch = cleanLine.match(rxRegex);
                    if (rxMatch) {
                        const portPath = rxMatch[1];
                        const index = rxMatch[2];
                        const powerVal = rxMatch[3];
                        const fullIndex = `${portPath}:${index}`;
                        
                        if (onuStatusMap[fullIndex]) {
                            if (powerVal.toUpperCase() === 'N/A') {
                                onuStatusMap[fullIndex].rx_power = 'N/A';
                            } else {
                                const num = parseFloat(powerVal);
                                onuStatusMap[fullIndex].rx_power = isNaN(num) ? 'N/A' : num.toFixed(2);
                            }
                        }
                    }

                    // Parse ONU names
                    const onuIntMatch = cleanLine.match(onuIntRegex);
                    if (onuIntMatch) {
                        currentOnuIndex = onuIntMatch[1];
                    } else if (currentOnuIndex) {
                        const nameMatch = cleanLine.match(onuNameRegex);
                        if (nameMatch) {
                            const nameVal = nameMatch[1].trim().replace(/^"|"$/g, '');
                            if (onuStatusMap[currentOnuIndex]) {
                                onuStatusMap[currentOnuIndex].name = nameVal;
                            }
                            currentOnuIndex = null;
                        } else if (cleanLine.includes('interface ')) {
                            currentOnuIndex = null;
                        }
                    }
                });
            }
 
            // 3. Finalize list
            const finalOnus = Object.values(onuStatusMap).map(onu => ({
                index: onu.index,
                sn: onu.sn || 'Unknown',
                status: onu.status,
                name: onu.name || '', 
                rx_power: onu.rx_power || 'N/A', 
                tx_power: 'N/A'
            }));
 
            return finalOnus;
        } catch (error) {
            logger.error(`[ZTE-SERVICE] fetchAllOnus error: ${error.message}`);
            throw error;
        }
    }

    /**
     * Fetches single-ONU details instantly via SNMP v2c (~0.25s, zero Telnet load).
     */
    async fetchOnuDetailsViaSnmp(olt, cleanInterface) {
        const snmp = require('net-snmp');
        const [portPath, onuIdStr] = cleanInterface.split(':');
        const [shelfStr, slotStr, portStr] = portPath.split('/');
        const shelf = Number(shelfStr) || 1;
        const slot = Number(slotStr) || 1;
        const port = Number(portStr) || 1;
        const onuId = Number(onuIdStr);
        if (!Number.isFinite(onuId)) throw new Error('Invalid ONU ID');

        // ZTE C300 GPON PON ifIndex encoding: (1 << 28) | ((shelf-1) << 24) | (slot << 16) | (port << 8)
        const ponIdx = (((1 << 28) >>> 0) + (((shelf - 1) & 0xf) << 24) + ((slot & 0xff) << 16) + ((port & 0xff) << 8)) >>> 0;
        const key = `${ponIdx}.${onuId}`;

        const oidMap = {
            type: `1.3.6.1.4.1.3902.1012.3.28.1.1.1.${key}`,
            name: `1.3.6.1.4.1.3902.1012.3.28.1.1.2.${key}`,
            description: `1.3.6.1.4.1.3902.1012.3.28.1.1.3.${key}`,
            sn: `1.3.6.1.4.1.3902.1012.3.28.1.1.5.${key}`,
            adminState: `1.3.6.1.4.1.3902.1012.3.28.2.1.2.${key}`,
            omccState: `1.3.6.1.4.1.3902.1012.3.28.2.1.3.${key}`,
            phaseState: `1.3.6.1.4.1.3902.1012.3.28.2.1.4.${key}`,
            lastOnline: `1.3.6.1.4.1.3902.1012.3.28.2.1.5.${key}`,
            lastOffline: `1.3.6.1.4.1.3902.1012.3.28.2.1.6.${key}`,
            offlineReason: `1.3.6.1.4.1.3902.1012.3.28.2.1.7.${key}`,
            rxPower: `1.3.6.1.4.1.3902.1012.3.50.12.1.1.10.${key}.1`,
            txPower: `1.3.6.1.4.1.3902.1012.3.50.12.1.1.14.${key}.1`
        };

        const session = snmp.createSession(olt.ip_address, olt.snmp_community || 'public', {
            port: Number(olt.snmp_port) || 161,
            version: snmp.Version2c,
            timeout: 3000,
            retries: 1
        });

        const getOne = (oid) => new Promise((resolve) => {
            session.get([oid], (err, vbs) => {
                if (!err && Array.isArray(vbs) && vbs[0] && !snmp.isVarbindError(vbs[0])) {
                    vals[vbs[0].oid] = vbs[0].value;
                }
                resolve();
            });
        });

        const vals = {};
        try {
            // ZTE C300 cepat & aman bila masing-masing kolom di-GET terpisah secara paralel (~0.2-0.4s total)
            await Promise.all(Object.values(oidMap).map((oid) => getOne(oid)));
        } finally {
            try { session.close(); } catch (_) {}
        }

        if (Object.keys(vals).length === 0) {
            throw new Error('SNMP tidak mengembalikan data detail ONU');
        }

        const asText = (v) => {
            if (v === undefined || v === null) return null;
            const s = (Buffer.isBuffer(v) ? v.toString('utf8') : String(v)).replace(/\0/g, '').trim();
            return s || null;
        };
        const decodeSn = (v) => {
            if (!v) return null;
            if (Buffer.isBuffer(v) && v.length === 8) {
                return (v.toString('ascii', 0, 4) + v.toString('hex', 4)).toUpperCase();
            }
            return asText(v);
        };
        const decodeRx = (v) => {
            const raw = Number(v);
            if (!Number.isFinite(raw) || raw >= 65000 || raw === 0) return 'N/A';
            const dbm = raw <= 30000 ? (raw * 0.002) - 30 : ((raw - 65536) * 0.002) - 30;
            if (!Number.isFinite(dbm) || dbm >= 0 || dbm < -45) return 'N/A';
            return `${dbm.toFixed(2)} dBm`;
        };
        const decodeTx = (v) => {
            const raw = Number(v);
            if (!Number.isFinite(raw) || raw >= 65000 || raw === 0) return 'N/A';
            const dbm = (raw - 15000) * 0.002;
            if (!Number.isFinite(dbm) || dbm < -15 || dbm > 15) return 'N/A';
            return `${dbm.toFixed(2)} dBm`;
        };

        const PHASE_MAP = { 0: 'logging', 1: 'LOS', 2: 'syncMib', 3: 'working', 4: 'DyingGasp', 5: 'authFailed', 6: 'offline' };
        const REASON_MAP = {
            1: 'Unknown', 2: 'LOS', 3: 'LOSi', 4: 'LOFi', 5: 'SFi', 6: 'LOAi', 7: 'LOAMi',
            8: 'AuthFail', 9: 'DyingGasp', 10: 'DeactiveSuccess', 11: 'DeactiveFail', 12: 'Reboot', 13: 'Shutdown'
        };

        const phaseCode = vals[oidMap.phaseState];
        const phaseStr = phaseCode !== undefined ? (PHASE_MAP[Number(phaseCode)] || String(phaseCode)) : 'N/A';
        const isUp = Number(phaseCode) === 3;
        const adminCode = vals[oidMap.adminState];
        const adminStr = Number(adminCode) === 1 ? 'enable' : (Number(adminCode) === 2 ? 'disable' : 'N/A');
        const reasonCode = vals[oidMap.offlineReason];
        const reasonStr = reasonCode !== undefined ? (REASON_MAP[Number(reasonCode)] || `Code ${reasonCode}`) : 'N/A';
        const lastOnline = asText(vals[oidMap.lastOnline]) || 'N/A';
        const lastOffline = asText(vals[oidMap.lastOffline]) || 'N/A';

        const lines = [
            `ONU interface:        gpon-onu_${cleanInterface}`,
            `Name:                 ${asText(vals[oidMap.name]) || 'N/A'}`,
            `Description:          ${asText(vals[oidMap.description]) || 'N/A'}`,
            `Type:                 ${asText(vals[oidMap.type]) || 'N/A'}`,
            `State:                ${isUp ? 'ready' : 'down'}`,
            `Phase state:          ${phaseStr}`,
            `Admin state:          ${adminStr}`,
            `ONU Status:           ${isUp ? 'enable' : 'down'}`,
            `Serial number:        ${decodeSn(vals[oidMap.sn]) || 'N/A'}`,
            `ONU RX Power:         ${isUp ? decodeRx(vals[oidMap.rxPower]) : 'N/A'}`,
            `ONU TX Power:         ${isUp ? decodeTx(vals[oidMap.txPower]) : 'N/A'}`,
            `Last Online Time:     ${lastOnline}`,
            `Last Offline Time:    ${lastOffline}`,
            `Last Offline Reason:  ${reasonStr}`,
            `Data Source:          SNMP v2c (Instan, tanpa Telnet)`
        ];

        return {
            success: true,
            source: 'snmp',
            raw: lines.join('\n')
        };
    }

    /**
     * Fetches detailed information for a single ONU.
     * Default mode: SNMP v2c (instan ~0.25s, tanpa beban Telnet).
     * Mode 'telnet': menjalankan perintah CLI lengkap (WAN IP, service-port, running-config, 10 riwayat log).
     */
    async fetchOnuDetails(olt, interfaceName, options = {}) {
        try {
            const mode = (options && options.mode) || 'snmp';
            logger.info(`[ZTE-SERVICE] Fetching ONU details (${mode}) for ${interfaceName} on ${olt.name}`);
            
            // Sanitize & validate interfaceName (e.g. 1/1/1:1 or gpon-onu_1/1/1:1)
            const cleanInterface = sanitizeTelnetArg(interfaceName, '', 32).replace('gpon-onu_', '').replace(/[^0-9\/:]/g, '');
            const parts = cleanInterface.split(':');
            if (parts.length < 2 || !/^\d{1,2}\/\d{1,2}\/\d{1,2}$/.test(parts[0]) || !/^\d{1,3}$/.test(parts[1])) {
                throw new Error("Invalid interface format");
            }

            if (mode !== 'telnet') {
                try {
                    return await this.fetchOnuDetailsViaSnmp(olt, cleanInterface);
                } catch (snmpErr) {
                    logger.warn(`[ZTE-SERVICE] SNMP detail gagal untuk ${cleanInterface} (${snmpErr.message}), fallback ke Telnet...`);
                }
            }
            
            const portPath = parts[0];
            const onuIndex = parts[1];
            const portParts = portPath.split('/');
            const shelf = portParts[0] || '1';
            const slot = portParts[1] || '1';
            const port = portParts[2] || '1';

            const commands = [
                `show gpon onu detail-info gpon-onu_${cleanInterface}`,
                `show pon power attenuation gpon-onu_${cleanInterface}`,
                `show gpon remote-onu wan-ip gpon-onu_${cleanInterface}`,
                `show run interface gpon-onu_${cleanInterface}`,
                `show service-port port ${shelf}/${slot}/${port} onu ${onuIndex}`
            ];

            const result = await this.executeTelnet(olt, commands);
            return { ...result, source: 'telnet' };
        } catch (error) {
            logger.error(`[ZTE-SERVICE] fetchOnuDetails error: ${error.message}`);
            throw error;
        }
    }

    /**
     * Updates an existing ONU configuration on the OLT (Name, VLAN, and WAN PPPoE)
     * @param {Object} olt - OLT database object
     * @param {Object} params - Update parameters (onu_index, name, pppoe_user, pppoe_pass, vlan)
     */
    async updateOnuHardware(olt, params) {
        try {
            const cleanInterface = sanitizeTelnetArg(params.onu_index, '', 32).replace('gpon-onu_', '').replace(/[^0-9\/:]/g, '');
            const parts = cleanInterface.split(':');
            if (parts.length < 2 || !/^\d{1,2}\/\d{1,2}\/\d{1,2}$/.test(parts[0]) || !/^\d{1,3}$/.test(parts[1])) {
                throw new Error("Invalid ONU index format");
            }
            
            const onuInterfaceID = `gpon-onu_${cleanInterface}`;
            const cleanName = sanitizeTelnetArg(params.name, '', 48).replace(/\s+/g, '_');
            const vlanVal = params.vlan ? sanitizeTelnetArg(params.vlan, '', 8).replace(/[^0-9]/g, '') : '';
            const vlanService = vlanVal || '200';
            const pppoeUser = sanitizeTelnetArg(params.pppoe_user, '', 64).replace(/\s+/g, '');
            const pppoePass = sanitizeTelnetArg(params.pppoe_pass, '', 64).replace(/\s+/g, '');
            
            const commands = [
                'configure terminal',
                `interface ${onuInterfaceID}`
            ];
            
            if (cleanName) {
                commands.push(`name ${cleanName}`);
                commands.push(`description ${cleanName}`);
            }
            
            // If VLAN is specified, we update the service-port mapping
            if (vlanVal) {
                commands.push('no service-port 1');
                commands.push(`service-port 1 vport 1 user-vlan ${vlanService} vlan ${vlanService}`);
            }
            
            commands.push('exit');
            
            // Under pon-onu-mng
            commands.push(`pon-onu-mng ${onuInterfaceID}`);
            
            if (vlanVal) {
                commands.push('no service 1');
                commands.push(`service 1 gemport 1 vlan ${vlanService}`);
                commands.push('vlan port veip_1 mode trunk');
            }
            
            if (pppoeUser && pppoePass) {
                commands.push(`wan-ip 1 mode pppoe username ${pppoeUser} password ${pppoePass} vlan-profile ${vlanService} host 1`);
            }
            
            commands.push('exit');
            commands.push('exit');
            commands.push('write');
            
            logger.info(`[ZTE-SERVICE] Updating ONU ${cleanInterface} hardware config on ${olt.name}`);
            const result = await this.executeTelnet(olt, commands);
            return result;
        } catch (error) {
            logger.error(`[ZTE-SERVICE] updateOnuHardware error: ${error.message}`);
            return { success: false, raw: `Error: ${error.message}` };
        }
    }

    /**
     * Reboots a GPON ONU on ZTE OLT via Telnet CLI
     * @param {Object} olt - OLT database object
     * @param {string} onuIndex - ONU index identifier (e.g. 1/1/2:5)
     */
    async rebootOnu(olt, onuIndex) {
        try {
            const cleanInterface = sanitizeTelnetArg(onuIndex, '', 32).replace('gpon-onu_', '').replace(/[^0-9\/:]/g, '');
            if (!/^\d{1,2}\/\d{1,2}\/\d{1,2}:\d{1,3}$/.test(cleanInterface)) {
                return { success: false, message: 'Format ONU index tidak valid' };
            }
            const onuInterfaceID = `gpon-onu_${cleanInterface}`;
            
            const commands = [
                'configure terminal',
                `pon-onu-mng ${onuInterfaceID}`,
                'reboot',
                'exit'
            ];
            
            logger.info(`[ZTE-SERVICE] Sending reboot command to ONU ${onuIndex} on ${olt.name}`);
            const result = await this.executeTelnet(olt, commands);
            
            if (result.success) {
                // Filter out OLT welcome banner lines to avoid false error detection
                const lines = result.raw.split('\n');
                const cleanLines = lines.filter(line => {
                    const l = line.toLowerCase();
                    return !l.includes('authentication failures') && !l.includes('last login time');
                });
                
                const hasError = cleanLines.some(line => {
                    const l = line.toLowerCase();
                    return l.includes('%error') || l.includes('fail') || l.includes('invalid') || l.includes('not exist');
                });

                if (hasError) {
                    const errorLine = cleanLines.find(line => {
                        const l = line.toLowerCase();
                        return l.includes('%error') || l.includes('fail') || l.includes('invalid') || l.includes('not exist');
                    }) || 'OLT returned an error';
                    return { success: false, message: errorLine.trim() };
                }
                return { success: true, message: 'Perintah reboot berhasil dikirim' };
            }
            return { success: false, message: result.raw || 'Gagal tersambung ke Telnet OLT' };
        } catch (error) {
            logger.error(`[ZTE-SERVICE] rebootOnu error: ${error.message}`);
            return { success: false, message: error.message };
        }
    }

    /**
     * Deletes (deregisters) a GPON ONU from ZTE OLT via Telnet CLI
     * @param {Object} olt - OLT database object
     * @param {string} onuIndex - ONU index identifier (e.g. gpon-onu_1/2/11:1)
     */
    async deleteOnu(olt, onuIndex) {
        try {
            const cleanInterface = sanitizeTelnetArg(onuIndex, '', 32).replace('gpon-onu_', '');
            const parts = cleanInterface.split(':');
            if (parts.length < 2) throw new Error("Invalid ONU index format");
            
            const portPath = parts[0].replace(/[^0-9\/]/g, '');
            const onuId = parts[1].replace(/[^0-9]/g, '');
            if (!/^\d{1,2}\/\d{1,2}\/\d{1,2}$/.test(portPath) || !/^\d{1,3}$/.test(onuId)) {
                throw new Error('Invalid ONU port/index format');
            }
            
            const commands = [
                'configure terminal',
                `interface gpon-olt_${portPath}`,
                `no onu ${onuId}`,
                'exit',
                'exit',
                'write'
            ];
            
            logger.info(`[ZTE-SERVICE] Deregistering/Deleting ONU ${onuIndex} on OLT ${olt.name}`);
            const result = await this.executeTelnet(olt, commands);
            
            if (result.success) {
                // Filter out OLT welcome banner lines to avoid false error detection
                const lines = result.raw.split('\n');
                const cleanLines = lines.filter(line => {
                    const l = line.toLowerCase();
                    return !l.includes('authentication failures') && !l.includes('last login time');
                });
                
                const hasError = cleanLines.some(line => {
                    const l = line.toLowerCase();
                    return l.includes('%error') || l.includes('fail') || l.includes('invalid') || l.includes('not exist');
                });

                if (hasError) {
                    const errorLine = cleanLines.find(line => {
                        const l = line.toLowerCase();
                        return l.includes('%error') || l.includes('fail') || l.includes('invalid') || l.includes('not exist');
                    }) || 'OLT returned an error';
                    return { success: false, message: errorLine.trim() };
                }
                return { success: true, message: 'ONU berhasil dihapus dari OLT' };
            }
            return { success: false, message: result.raw || 'Gagal tersambung ke Telnet OLT' };
        } catch (error) {
            logger.error(`[ZTE-SERVICE] deleteOnu error: ${error.message}`);
            return { success: false, message: error.message };
        }
    }

    /**
     * Registers (provisions) a new GPON ONU on ZTE OLT via Telnet CLI
     * @param {Object} olt - OLT database object
     * @param {Object} params - Provisioning parameters
     * @param {string} params.portPath - PON port path (e.g. 1/2/11)
     * @param {string|number} params.onuId - ONU ID on the port (e.g. 1, 2)
     * @param {string} params.sn - ONU Serial Number (e.g. ZTEGC89CC882)
     * @param {string} params.name - Custom name for the ONU
     * @param {number} params.vlan - VLAN ID (default 200)
     * @param {string} params.onuType - ONU Type (default 'XPON')
     * @param {string} params.tcontProfile - TCONT profile name (default '1G')
     * @param {string} params.trafficLimit - Speed/traffic-limit profile name (default 'default')
     * @param {string} params.pppoeUser - PPPoE Username
     * @param {string} params.pppoePass - PPPoE Password
     */
    async registerOnuHardware(olt, params) {
        try {
            const portPath = sanitizeTelnetArg(params.portPath, '', 16).replace(/[^0-9\/]/g, '');
            const onuId = sanitizeTelnetArg(params.onuId, '', 8).replace(/[^0-9]/g, '');
            const sn = sanitizeTelnetArg(params.sn, '', 32).replace(/[^a-zA-Z0-9_-]/g, '');
            const name = sanitizeTelnetArg(params.name, 'ONU', 48).replace(/\s+/g, '_');
            const vlan = sanitizeTelnetArg(params.vlan, '200', 8).replace(/[^0-9]/g, '') || '200';
            const onuType = sanitizeTelnetArg(params.onuType, 'XPON', 24).replace(/[^a-zA-Z0-9_-]/g, '');
            const tcontProfile = sanitizeTelnetArg(params.tcontProfile, '1G', 32).replace(/\s+/g, '');
            const trafficLimit = sanitizeTelnetArg(params.trafficLimit, 'default', 32).replace(/\s+/g, '');
            const pppoeUser = sanitizeTelnetArg(params.pppoeUser, '', 64).replace(/\s+/g, '');
            const pppoePass = sanitizeTelnetArg(params.pppoePass, '', 64).replace(/\s+/g, '');

            if (!/^\d{1,2}\/\d{1,2}\/\d{1,2}$/.test(portPath) || !/^\d{1,3}$/.test(onuId) || !sn) {
                return { success: false, message: 'Parameter portPath, onuId, atau SN tidak valid' };
            }
            
            const finalOnuIndex = `gpon-onu_${portPath}:${onuId}`;
            
            logger.info(`[ZTE-SERVICE] Step 1: Registering ONU ${sn} on Port gpon-olt_${portPath} with ONU ID ${onuId} and Type ${onuType}`);
            
            // Step 1: Register ONU hardware
            const regResult = await this.executeTelnet(olt, [
                'configure terminal',
                `interface gpon-olt_${portPath}`,
                `onu ${onuId} type ${onuType} sn ${sn}`,
                'exit'
            ]);
            
            if (!regResult.success || regResult.raw.toLowerCase().includes('%error')) {
                const lines = regResult.raw.split('\n');
                const errorLine = lines.find(l => l.toLowerCase().includes('%error')) || 'Failed to register hardware';
                return { success: false, message: `Hardware registration failed: ${errorLine.trim()}` };
            }
            
            // Delay 2500ms for OLT to provision hardware
            logger.info(`[ZTE-SERVICE] Waiting 2.5s for hardware registration to propagate...`);
            await new Promise(resolve => setTimeout(resolve, 2500));
            
            // Step 2: Configure GPON ONU interface details
            logger.info(`[ZTE-SERVICE] Step 2: Configuring ONU GPON Interface ${finalOnuIndex}`);
            const ifResult = await this.executeTelnet(olt, [
                'configure terminal',
                `interface ${finalOnuIndex}`,
                `name ${name}`,
                `description ${name}`,
                `tcont 1 name TCONT-1 profile ${tcontProfile}`,
                `gemport 1 name GEM-1 tcont 1`,
                `gemport 1 traffic-limit upstream ${trafficLimit} downstream ${trafficLimit}`,
                `service-port 1 vport 1 user-vlan ${vlan} vlan ${vlan}`,
                'exit'
            ]);
            
            if (!ifResult.success || ifResult.raw.toLowerCase().includes('%error')) {
                const lines = ifResult.raw.split('\n');
                const errorLine = lines.find(l => l.toLowerCase().includes('%error')) || 'Failed to configure interface';
                return { success: false, message: `Interface configuration failed: ${errorLine.trim()}` };
            }
            
            // Delay 500ms
            await new Promise(resolve => setTimeout(resolve, 500));
            
            // Step 3: Configure WAN PPPoE details under pon-onu-mng
            logger.info(`[ZTE-SERVICE] Step 3: Configuring ONU WAN/PPPoE settings in pon-onu-mng`);
            const mngCommands = [
                'configure terminal',
                `pon-onu-mng ${finalOnuIndex}`,
                `service 1 gemport 1 vlan ${vlan}`,
                `vlan port veip_1 mode trunk`
            ];
            
            if (pppoeUser && pppoePass) {
                mngCommands.push(`wan-ip 1 mode pppoe username ${pppoeUser} password ${pppoePass} vlan-profile ${vlan} host 1`);
            }
            
            mngCommands.push('exit');
            mngCommands.push('exit');
            mngCommands.push('write');
            
            const mngResult = await this.executeTelnet(olt, mngCommands);
            
            if (!mngResult.success || mngResult.raw.toLowerCase().includes('%error')) {
                const lines = mngResult.raw.split('\n');
                const errorLine = lines.find(l => l.toLowerCase().includes('%error')) || 'Failed to configure WAN PPPoE';
                logger.warn(`[ZTE-SERVICE] WAN Config warning (modem likely still booting): ${errorLine.trim()}`);
                
                return { 
                    success: true, 
                    warning: true, 
                    message: 'ONU berhasil didaftarkan secara fisik! Konfigurasi WAN PPPoE tertunda karena modem masih proses booting (tunggu 30 detik).' 
                };
            }
            
            return { success: true, message: 'ONU berhasil didaftarkan dan dikonfigurasi ke OLT' };
        } catch (error) {
            logger.error(`[ZTE-SERVICE] registerOnuHardware error: ${error.message}`);
            return { success: false, message: error.message };
        }
    }
}

module.exports = new ZteService();
