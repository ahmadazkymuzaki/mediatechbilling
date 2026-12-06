const dbService = require('./dbService');
const logger = require('../config/logger');

class AccessPointService {
    async getAllAPs() {
        const sql = 'SELECT * FROM access_points ORDER BY name ASC';
        return await dbService.dbAll(sql);
    }

    async getAPById(id) {
        const sql = 'SELECT * FROM access_points WHERE id = ?';
        return await dbService.dbGet(sql, [id]);
    }

    async createAP(data) {
        const { name, ip_address, web_port, username, password, brand, model, description } = data;
        const sql = `
            INSERT INTO access_points (name, ip_address, web_port, username, password, brand, model, description)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `;
        const result = await dbService.dbRun(sql, [
            name, ip_address, web_port || 80, username, password, brand, model, description
        ]);
        return { id: result.lastID, ...data };
    }

    async updateAP(id, data) {
        const { name, ip_address, web_port, username, password, brand, model, description } = data;
        const sql = `
            UPDATE access_points 
            SET name = ?, ip_address = ?, web_port = ?, username = ?, password = ?, brand = ?, model = ?, description = ?
            WHERE id = ?
        `;
        await dbService.dbRun(sql, [
            name, ip_address, web_port || 80, username, password, brand, model, description, id
        ]);
        return { id, ...data };
    }

    async deleteAP(id) {
        const sql = 'DELETE FROM access_points WHERE id = ?';
        return await dbService.dbRun(sql, [id]);
    }
}

module.exports = new AccessPointService();
