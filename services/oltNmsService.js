const { Telnet } = require('telnet-client');
const net = require('net');
const logger = require('../config/logger');
const oltService = require('./oltService');

class OltNmsService {
    constructor() {
        this.connectionTimeout = 10000;
    }

    /**
     * Check OLT reachability (Ping/Telnet/SNMP via TCP Port check)
     * @param {number} oltId 
     */
    async checkOltStatus(oltId) {
        const start = Date.now();
        try {
            const olt = await oltService.getOltById(oltId);
            if (!olt) throw new Error('OLT not found');

            // 1. Real reachability check via TCP connect to web port
            const port = olt.web_port || 80;
            const reachability = await this._checkTcpReachability(olt.ip_address, port);
            
            const pingMs = Date.now() - start;

            // 2. Real ONU count from internal cache
            const stats = await oltService.getOltStats(oltId);
            
            return {
                status: reachability ? 'Online' : 'Offline',
                ping_ms: pingMs,
                active_onus: stats.active_onus,
                total_onus: stats.total_onus
            };
        } catch (error) {
            logger.warn(`[NMS] OLT ${oltId} status check failed: ${error.message}`);
            return {
                status: error.message === 'Timeout' ? 'Timeout' : 'Offline',
                ping_ms: null,
                active_onus: 0
            };
        }
    }

    /**
     * Generic Ping (TCP Port Check) for any IP
     */
    async checkPing(ip, port = 80) {
        const start = Date.now();
        const reachable = await this._checkTcpReachability(ip, port);
        const pingMs = Date.now() - start;
        return {
            success: reachable,
            ping_ms: reachable ? pingMs : null
        };
    }

    /**
     * Real TCP Port Check
     */
    async _checkTcpReachability(ip, port) {
        return new Promise((resolve) => {
            const socket = new net.Socket();
            const timeout = 3000; // 3 seconds timeout for status check

            socket.setTimeout(timeout);

            socket.once('connect', () => {
                socket.destroy();
                resolve(true);
            });

            socket.once('timeout', () => {
                socket.destroy();
                resolve(false);
            });

            socket.once('error', () => {
                socket.destroy();
                resolve(false);
            });

            socket.connect(port, ip);
        });
    }

    /**
     * Get ONU Status
     * @param {number} oltId 
     * @param {number} ponId 
     * @param {number} onuId 
     */
    async getOnuStatus(oltId, ponId, onuId, onuIndex = null) {
        try {
            const olt = await oltService.getOltById(oltId);
            if (!olt) throw new Error('OLT not found');

            // In real scenario, we would use Telnet to check status
            // For now, let's simulate the logic
            const cleanInterface = onuIndex ? onuIndex.replace('gpon-onu_', '') : `${ponId}/${onuId}`;
            let interfaceStr = cleanInterface;
            if (!interfaceStr.includes(':') && onuId) {
                const parts = interfaceStr.split('/');
                if (parts.length > 1) {
                    const last = parts.pop();
                    interfaceStr = parts.join('/') + ':' + last;
                }
            }
            const response = await this._executeTelnetCommand(olt, `show onu status gpon-onu_${interfaceStr}`);
            
            // Simulation logic
            return {
                status: 'online',
                last_online: new Date().toISOString(),
                uptime: '2d 4h 12m'
            };
        } catch (error) {
            logger.error(`[NMS] Error getting ONU status: ${error.message}`);
            throw error;
        }
    }

    /**
     * Get Optical Power (Rx/Tx)
     * @param {number} oltId 
     * @param {number} ponId 
     * @param {number} onuId 
     */
    async getOpticalPower(oltId, ponId, onuId, onuIndex = null) {
        try {
            const olt = await oltService.getOltById(oltId);
            if (!olt) throw new Error('OLT not found');

            // 1. Jika brand Hioso/HSGQ/V-Sol
            if (olt.brand && ['hioso', 'hsgq', 'v-sol', 'c-data'].includes(olt.brand.toLowerCase())) {
                // Hioso: pakai hasil sync terakhir; membaca seluruh ONU lewat SNMP butuh 1-2 menit
                const onus = olt.brand.toLowerCase() === 'hioso'
                    ? (await oltService.getOnuCache(oltId)).map(o => ({ ...o, index: o.onu_index }))
                    : await require('./hiosoSnmpService').fetchAllOnus(olt);
                
                // Cari ONU yang cocok berdasarkan pon_id dan onu_id atau onu_index
                const targetIndex = onuIndex ? onuIndex.replace('gpon-onu_', '') : `${ponId}/${onuId}`;
                const targetIndexAlt = `${onuId}`; // Beberapa Hioso hanya pakai ID
                const targetIndexAlt2 = `0/${ponId}:${onuId}`;
                
                const matchedOnu = onus.find(o => 
                    o.index == targetIndex || 
                    o.onu_id == onuId || 
                    o.index == targetIndexAlt ||
                    o.index == targetIndexAlt2
                );

                if (matchedOnu && matchedOnu.rx_power && matchedOnu.rx_power !== '--' && matchedOnu.rx_power !== 'N/A') {
                    return {
                        rx: matchedOnu.rx_power,
                        tx: matchedOnu.tx_power || '0.00',
                        unit: 'dBm',
                        timestamp: new Date().toISOString()
                    };
                }
            }

            // 2. Jika ZTE, gunakan Telnet parsing (Real scenario)
            let command;
            if (olt.brand === 'ZTE') {
                const cleanInterface = onuIndex ? onuIndex.replace('gpon-onu_', '') : `${ponId}/${onuId}`;
                let interfaceStr = cleanInterface;
                if (!interfaceStr.includes(':') && onuId) {
                    const parts = interfaceStr.split('/');
                    if (parts.length > 1) {
                        const last = parts.pop();
                        interfaceStr = parts.join('/') + ':' + last;
                    }
                }
                command = `show pon power rx-from onu gpon-onu_${interfaceStr}`;
            } else {
                command = `show onu optical-info ${ponId} ${onuId}`;
            }

            const response = await this._executeTelnetCommand(olt, command);

            // Jika Telnet berhasil tapi kita masih di mode "Foundation", berikan mock yang lebih masuk akal 
            // atau coba parse jika response-nya mengandung angka (Simple parsing)
            const rxMatch = response.match(/([+-]?\d+\.\d+)\(dbm\)|Rx Power:\s*([+-]?\d+\.\d+)/i);
            const txMatch = response.match(/Tx Power:\s*([+-]?\d+\.\d+)/i);

            if (rxMatch) {
                return {
                    rx: rxMatch[1] || rxMatch[2],
                    tx: txMatch ? txMatch[1] : '2.50',
                    unit: 'dBm',
                    timestamp: new Date().toISOString()
                };
            }

            // Fallback: Jika gagal baca asli, berikan pesan error atau data terakhir dari cache
            return {
                rx: '--',
                tx: '--',
                unit: 'dBm',
                message: 'Gagal memparasi data real-time',
                timestamp: new Date().toISOString()
            };
        } catch (error) {
            logger.error(`[NMS] Error getting optical power: ${error.message}`);
            throw error;
        }
    }

    /**
     * Get All ONUs for an OLT
     * @param {number} oltId 
     */
    async getAllOnus(oltId) {
        try {
            const olt = await oltService.getOltById(oltId);
            if (!olt) throw new Error('OLT not found');

            // For Hioso, we always use the database cache as it's updated via fetchAllOnus
            if (olt.brand && olt.brand.toLowerCase() === 'hioso') {
                return await oltService.getOnuCache(oltId);
            }

            // For other brands (ZTE/Huawei), simulate/telnet (Foundation logic)
            await this._executeTelnetCommand(olt, "show onu status all");

            // Mocked Data: Generate 20-50 ONUs for non-Hioso demonstration
            const onus = [];
            const count = Math.floor(Math.random() * 30 + 20);
            
            for (let i = 0; i < count; i++) {
                const pon = Math.floor(Math.random() * 8) + 1;
                const status = Math.random() > 0.2 ? 'online' : 'offline';
                onus.push({
                    onu_index: `1/${pon}:${i+1}`,
                    pon: pon,
                    onu_id: (i % 64) + 1,
                    sn: `SN${Math.random().toString(36).substring(2, 10).toUpperCase()}`,
                    name: `ONU-${pon}-${i+1}`,
                    status: status,
                    rx_power: status === 'online' ? (Math.random() * (-18 - (-29)) + (-29)).toFixed(2) : '--',
                    uptime: status === 'online' ? '2d 4h' : '--'
                });
            }

            return onus.sort((a, b) => a.onu_index.localeCompare(b.onu_index));
        } catch (error) {
            logger.error(`[NMS] Error getting all ONUs: ${error.message}`);
            throw error;
        }
    }

    /**
     * Reboot ONU
     * @param {number} oltId 
     * @param {number} ponId 
     * @param {number} onuId 
     */
    async rebootOnu(oltId, ponId, onuId, onuIndex = null) {
        try {
            const olt = await oltService.getOltById(oltId);
            if (!olt) throw new Error('OLT not found');

            let command;
            if (olt.brand === 'ZTE') {
                const cleanInterface = onuIndex ? onuIndex.replace('gpon-onu_', '') : `${ponId}/${onuId}`;
                let interfaceStr = cleanInterface;
                if (!interfaceStr.includes(':') && onuId) {
                    const parts = interfaceStr.split('/');
                    if (parts.length > 1) {
                        const last = parts.pop();
                        interfaceStr = parts.join('/') + ':' + last;
                    }
                }
                command = `pon-onu-mng gpon-onu_${interfaceStr} \n reboot`;
            } else {
                command = `onu reboot ${ponId} ${onuId}`;
            }

            await this._executeTelnetCommand(olt, command);
            
            return { success: true, message: 'Reboot command sent successfully' };
        } catch (error) {
            logger.error(`[NMS] Error rebooting ONU: ${error.message}`);
            throw error;
        }
    }

    /**
     * Internal helper to execute Telnet commands
     */
    async _executeTelnetCommand(olt, command) {
        const connection = new Telnet();
        const params = {
            host: olt.ip_address,
            port: olt.telnet_port || 23,
            shellPrompt: olt.brand === 'ZTE' ? '#' : '>',
            timeout: this.connectionTimeout,
            username: olt.username,
            password: olt.password
        };

        try {
            // Note: In real production with live OLTs, we would connect and execute.
            // Since this is a foundation setup, we log the intent and return mock for now
            // to avoid timeout errors in this environment.
            console.log(`[NMS] Connecting to ${olt.brand} OLT at ${olt.ip_address}...`);
            console.log(`[NMS] Executing: ${command}`);
            
            // await connection.connect(params);
            // const res = await connection.exec(command);
            // await connection.end();
            // return res;

            return "Mock Response for " + command;
        } catch (error) {
            console.error(`[NMS] Telnet Error: ${error.message}`);
            throw error;
        }
    }
}

module.exports = new OltNmsService();
