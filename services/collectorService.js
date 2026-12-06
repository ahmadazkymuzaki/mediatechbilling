const dbService = require('./dbService');
const bcrypt = require('bcrypt');
const { signPortalJwt } = require('../utils/securityConfig');
const { normalizePhone, generatePhoneVariants } = require('../utils/phone');

/**
 * Authenticate a collector based on phone and password
 * @param {string} phone 
 * @param {string} password 
 * @param {string} _jwtSecret 
 * @returns {Promise<Object>} Object containing success status, message, and token/collector info if valid
 */
const authenticateCollector = async (phone, password, _jwtSecret) => {
    try {
        if (!phone || !password) {
            return { success: false, message: 'Nomor telepon dan password harus diisi' };
        }

        const normalized = normalizePhone(phone);
        const variants = generatePhoneVariants(phone);
        const placeholders = variants.map(() => '?').join(',');

        const collector = await dbService.dbGet(
            `SELECT * FROM collectors WHERE phone IN (${placeholders}) AND status = "active"`, 
            variants
        );

        if (!collector) {
            return { success: false, message: 'Nomor telepon tidak ditemukan atau akun tidak aktif' };
        }

        const validPassword = collector.password ? bcrypt.compareSync(password, collector.password) : false;

        if (!validPassword) {
            return { success: false, message: 'Password salah' };
        }

        const token = signPortalJwt(
            {
                id: collector.id,
                name: collector.name,
                phone: collector.phone,
                role: 'collector'
            },
            'collector',
            { expiresIn: '24h' }
        );

        return {
            success: true,
            message: 'Login berhasil',
            token,
            collector: {
                id: collector.id,
                name: collector.name,
                phone: collector.phone
            }
        };

    } catch (error) {
        console.error('Error in collector authentication service:', error);
        throw error;
    }
};

module.exports = {
    authenticateCollector
};
