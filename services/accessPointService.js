const dbService = require('./dbService');
const logger = require('../config/logger');

let snmpColumnsChecked = false;

class AccessPointService {
    async ensureSnmpColumns() {
        if (snmpColumnsChecked) return;
        try {
            const cols = await dbService.dbAll('PRAGMA table_info(access_points)');
            const names = new Set((cols || []).map((c) => c.name));
            if (!names.has('snmp_community')) {
                await dbService.dbRun("ALTER TABLE access_points ADD COLUMN snmp_community TEXT DEFAULT 'public'");
            }
            if (!names.has('snmp_port')) {
                await dbService.dbRun('ALTER TABLE access_points ADD COLUMN snmp_port INTEGER DEFAULT 161');
            }
            if (!names.has('snmp_version')) {
                await dbService.dbRun("ALTER TABLE access_points ADD COLUMN snmp_version TEXT DEFAULT 'auto'");
            }
            snmpColumnsChecked = true;
        } catch (err) {
            logger.warn(`[AP] ensureSnmpColumns skipped: ${err.message}`);
        }
    }

    async getAllAPs() {
        await this.ensureSnmpColumns();
        const sql = 'SELECT * FROM access_points ORDER BY name ASC';
        return await dbService.dbAll(sql);
    }

    async getAPById(id) {
        await this.ensureSnmpColumns();
        const sql = 'SELECT * FROM access_points WHERE id = ?';
        return await dbService.dbGet(sql, [id]);
    }

    async createAP(data) {
        await this.ensureSnmpColumns();
        const {
            name, ip_address, web_port, username, password, brand, model, description,
            snmp_community, snmp_port, snmp_version
        } = data;
        const sql = `
            INSERT INTO access_points (
                name, ip_address, web_port, username, password, brand, model, description,
                snmp_community, snmp_port, snmp_version
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        const result = await dbService.dbRun(sql, [
            name,
            ip_address,
            Number(web_port) || 80,
            username || '',
            password || '',
            brand || 'UBNT',
            model || '',
            description || '',
            (snmp_community || 'public').trim() || 'public',
            Number(snmp_port) || 161,
            (snmp_version || 'auto').trim().toLowerCase() || 'auto'
        ]);
        return { id: result.lastID, ...data };
    }

    async updateAP(id, data) {
        await this.ensureSnmpColumns();
        const {
            name, ip_address, web_port, username, password, brand, model, description,
            snmp_community, snmp_port, snmp_version
        } = data;
        const sql = `
            UPDATE access_points 
            SET name = ?, ip_address = ?, web_port = ?, username = ?, password = ?, brand = ?, model = ?, description = ?,
                snmp_community = ?, snmp_port = ?, snmp_version = ?
            WHERE id = ?
        `;
        await dbService.dbRun(sql, [
            name,
            ip_address,
            Number(web_port) || 80,
            username || '',
            password || '',
            brand || 'UBNT',
            model || '',
            description || '',
            (snmp_community || 'public').trim() || 'public',
            Number(snmp_port) || 161,
            (snmp_version || 'auto').trim().toLowerCase() || 'auto',
            id
        ]);
        return { id, ...data };
    }

    async deleteAP(id) {
        const sql = 'DELETE FROM access_points WHERE id = ?';
        return await dbService.dbRun(sql, [id]);
    }
}

module.exports = new AccessPointService();
