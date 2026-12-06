const Telnet = require('telnet-client');
const logger = require('./logger');

class HiosoService {
    constructor() {
        this.connectionParams = {
            timeout: 5000,
            shellPrompt: /(>|#)$/i, // Prompt standar CLI
            loginPrompt: /Username:/i,
            passwordPrompt: /Password:/i,
            failedLoginMatch: /Login invalid/i,
            initialLFCR: true,
            execTimeout: 5000,
        };
    }

    /**
     * Parse output 'show epon onu-information all'
     * Karena format teks OLT HIOSO bisa bervariasi, kita gunakan regex fleksibel
     */
    parseOnuOutput(output, oltName) {
        const onus = [];
        if (!output) return onus;

        // Pisahkan teks berdasarkan baris
        const lines = output.split('\n');
        
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            
            // Lewati baris kosong atau header tabel
            if (!line || line.toLowerCase().includes('mac') || line.includes('---')) continue;

            // Biasanya output barisnya: EPON0/1:1  E0:67:B3:..  Online  1200m
            const parts = line.split(/\s+/); 
            
            if (parts.length >= 3 && parts[0].toLowerCase().includes('epon')) {
                // Ekstrak PON port dan ID (Contoh: EPON0/1:1 -> PON 1, ID 1)
                const portInfo = parts[0]; 
                let pon = 'PON?';
                let id = '?';
                
                try {
                    const splitColon = portInfo.split(':');
                    id = splitColon[1] || '?';
                    const splitSlash = splitColon[0].split('/');
                    pon = 'PON' + (splitSlash[1] || '?');
                } catch(e) {}

                onus.push({
                    olt_name: oltName,
                    pon: pon,
                    id: id,
                    mac: parts[1] || '-',
                    status: parts[2] ? parts[2].toLowerCase() : 'offline',
                    rx_power: 0, // Akan diupdate dari fungsi parsePowerOutput
                    tx_power: 0,
                    distance: parts[3] ? parseInt(parts[3]) : 0,
                    uptime: '-'
                });
            }
        }
        return onus;
    }

    /**
     * Parse output 'show epon optical-transceiver-diagnosis'
     */
    parsePowerOutput(output, onusList) {
        if (!output) return onusList;

        const lines = output.split('\n');
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line || line.includes('---')) continue;

            const parts = line.split(/\s+/);
            if (parts.length >= 4 && parts[0].toLowerCase().includes('epon')) {
                const portInfo = parts[0]; 
                let id = '?';
                try { id = portInfo.split(':')[1] || '?'; } catch(e) {}

                // Cari ONU yang ID-nya cocok di array
                const onuIndex = onusList.findIndex(o => o.id === id);
                if (onuIndex !== -1) {
                    // Biasaya urutannya: Port, Temp, Voltage, Tx Power, Rx Power
                    // Tergantung versi HIOSO, index rx/tx bisa berbeda. (Umumnya Tx di index 3, Rx di index 4)
                    let rx = parseFloat(parts[4]);
                    let tx = parseFloat(parts[3]);
                    
                    if (!isNaN(rx)) onusList[onuIndex].rx_power = rx;
                    if (!isNaN(tx)) onusList[onuIndex].tx_power = tx;
                }
            }
        }
        return onusList;
    }

    /**
     * Connect via Telnet to a single OLT and fetch data
     */
    async fetchOnuData(oltConfig) {
        const connection = new Telnet();
        const params = {
            ...this.connectionParams,
            host: oltConfig.host,
            port: oltConfig.port || 23,
            username: oltConfig.username,
            password: oltConfig.password,
        };

        try {
            logger.info(`[HIOSO] Menghubungi OLT ${oltConfig.name} di ${oltConfig.host}...`);
            await connection.connect(params);
            
            // Bypass mode enable (biasanya "en", tanpa password atau dengan password)
            try { await connection.send('enable'); } catch(e) {}
            
            // Set terminal length 0 agar tidak perlu pencet spasi untuk "More"
            try { await connection.send('terminal length 0'); } catch(e) {}

            // 1. Ambil list status ONU
            const statusOutput = await connection.send('show epon onu-information all');
            let onus = this.parseOnuOutput(statusOutput, oltConfig.name);
            
            // 2. Ambil data redaman (Rx/Tx)
            const powerOutput = await connection.send('show epon optical-transceiver-diagnosis');
            onus = this.parsePowerOutput(powerOutput, onus);

            await connection.end();
            logger.info(`[HIOSO] Sukses menarik ${onus.length} ONU dari ${oltConfig.name}`);
            return onus;

        } catch (error) {
            logger.error(`[HIOSO] Gagal koneksi ke OLT ${oltConfig.name} (${oltConfig.host}):`, error.message);
            if (connection) connection.destroy();
            return []; // Kembalikan array kosong agar aplikasi tidak crash
        }
    }

    /**
     * Fetch dari semua OLT secara paralel
     */
    async fetchAllOltData(oltList) {
        let allOnus = [];
        let stats = { total_olt: oltList.length, total_onu: 0, online: 0, offline: 0 };

        if (oltList.length === 0) return { onus: allOnus, stats };

        const promises = oltList.map(olt => this.fetchOnuData(olt));
        const results = await Promise.allSettled(promises);

        results.forEach(result => {
            if (result.status === 'fulfilled' && result.value) {
                allOnus = allOnus.concat(result.value);
            }
        });

        // Hitung Statistik
        stats.total_onu = allOnus.length;
        allOnus.forEach(onu => {
            if (onu.status === 'online') stats.online++;
            else stats.offline++;
        });

        return { onus: allOnus, stats };
    }
}

module.exports = new HiosoService();