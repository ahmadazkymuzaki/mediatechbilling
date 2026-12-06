const dbService = require('./dbService');
const bcrypt = require('bcrypt');

/**
 * Update profil agent
 * @param {number|string} agentId 
 * @param {Object} data 
 * @returns {Promise<Object>} Status update
 */
const updateProfile = async (agentId, { name, email, address, phone }) => {
    try {
        const updateSql = `
            UPDATE agents 
            SET name = ?, email = ?, address = ?, phone = ?, updated_at = (datetime('now', '+7 hours')) 
            WHERE id = ?
        `;
        
        await dbService.dbRun(updateSql, [name, email, address, phone, agentId]);
        
        return { success: true, message: 'Profil berhasil diupdate' };
    } catch (error) {
        console.error('Error in agentService.updateProfile:', error);
        throw error;
    }
};

/**
 * Update password agent
 * @param {number|string} agentId 
 * @param {string} currentPassword 
 * @param {string} newPassword 
 * @returns {Promise<Object>} Status update
 */
const changePassword = async (agentId, currentPassword, newPassword) => {
    try {
        const getPasswordSql = 'SELECT password FROM agents WHERE id = ?';
        const row = await dbService.dbGet(getPasswordSql, [agentId]);
        
        if (!row) {
            return { success: false, message: 'Terjadi kesalahan: Agent tidak ditemukan' };
        }
        
        const isValid = await bcrypt.compare(currentPassword, row.password);
        
        if (!isValid) {
            return { success: false, message: 'Password lama salah' };
        }
        
        const hashedPassword = await bcrypt.hash(newPassword, 10);
        const updateSql = `UPDATE agents SET password = ?, updated_at = (datetime('now', '+7 hours')) WHERE id = ?`;
        
        await dbService.dbRun(updateSql, [hashedPassword, agentId]);
        
        return { success: true, message: 'Password berhasil diubah' };
    } catch (error) {
        console.error('Error in agentService.changePassword:', error);
        throw error;
    }
};

module.exports = {
    updateProfile,
    changePassword
};
