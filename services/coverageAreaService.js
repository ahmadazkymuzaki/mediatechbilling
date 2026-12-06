const dbService = require('./dbService');
const logger = require('../config/logger');

class CoverageAreaService {
    async getAll() {
        try {
            return await dbService.dbAll(`
                SELECT c.*, (SELECT COUNT(id) FROM customers WHERE coverage_area_id = c.id) as customer_count
                FROM coverage_areas c
                ORDER BY c.name ASC
            `);
        } catch (error) {
            logger.error('[CoverageAreaService] getAll Error:', error);
            throw error;
        }
    }

    async getById(id) {
        try {
            return await dbService.dbGet('SELECT * FROM coverage_areas WHERE id = ?', [id]);
        } catch (error) {
            logger.error('[CoverageAreaService] getById Error:', error);
            throw error;
        }
    }

    async create(data) {
        const { name, code, description, latitude, longitude, radius_meters } = data;
        try {
            const result = await dbService.dbRun(
                'INSERT INTO coverage_areas (name, code, description, latitude, longitude, radius_meters) VALUES (?, ?, ?, ?, ?, ?)',
                [name, code, description, latitude, longitude, radius_meters || 100]
            );
            return { id: result.lastID, ...data };
        } catch (error) {
            logger.error('[CoverageAreaService] create Error:', error);
            throw error;
        }
    }

    async update(id, data) {
        const { name, code, description, latitude, longitude, radius_meters } = data;
        try {
            await dbService.dbRun(
                'UPDATE coverage_areas SET name = ?, code = ?, description = ?, latitude = ?, longitude = ?, radius_meters = ? WHERE id = ?',
                [name, code, description, latitude, longitude, radius_meters, id]
            );
            return { id, ...data };
        } catch (error) {
            logger.error('[CoverageAreaService] update Error:', error);
            throw error;
        }
    }

    async deleteBulk(ids) {
        try {
            if (!ids || ids.length === 0) return { success: true, count: 0 };
            const placeholders = ids.map(() => '?').join(',');
            
            const customerCount = await dbService.dbGet(`SELECT COUNT(*) as count FROM customers WHERE coverage_area_id IN (${placeholders})`, ids);
            if (customerCount && customerCount.count > 0) {
                throw new Error('Sebagian atau seluruh area yang dipilih tidak dapat dihapus karena masih digunakan oleh pelanggan');
            }
            
            await dbService.dbRun(`DELETE FROM coverage_areas WHERE id IN (${placeholders})`, ids);
            return { success: true, count: ids.length };
        } catch (error) {
            logger.error('[CoverageAreaService] deleteBulk Error:', error);
            throw error;
        }
    }

    async delete(id) {
        try {
            // Check if area is used by customers
            const customerCount = await dbService.dbGet('SELECT COUNT(*) as count FROM customers WHERE coverage_area_id = ?', [id]);
            if (customerCount.count > 0) {
                throw new Error('Coverage area cannot be deleted because it is assigned to customers');
            }
            return await dbService.dbRun('DELETE FROM coverage_areas WHERE id = ?', [id]);
        } catch (error) {
            logger.error('[CoverageAreaService] delete Error:', error);
            throw error;
        }
    }
}

module.exports = new CoverageAreaService();
