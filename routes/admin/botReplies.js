const express = require('express');
const router = express.Router();
const dbService = require('../../services/dbService');
const { parseStrictBoolean } = require('../../config/settingsManager');

// Halaman utama Bot Auto Replies
router.get('/', (req, res) => {
    res.render('admin/settings/botReplies');
});

// API Get All
router.get('/api', async (req, res) => {
    try {
        const replies = await dbService.dbAll('SELECT * FROM bot_auto_replies ORDER BY id DESC');
        res.json({ success: true, data: replies });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API Create
router.post('/api', async (req, res) => {
    const { keyword, response_text, match_type, is_active } = req.body;
    try {
        // Validasi input
        if (!keyword || !response_text) {
            return res.status(400).json({ success: false, message: 'Keyword dan Teks Balasan wajib diisi' });
        }

        const query = `INSERT INTO bot_auto_replies (keyword, response_text, match_type, is_active) VALUES (?, ?, ?, ?)`;
        const result = await dbService.dbRun(query, [keyword.toLowerCase().trim(), response_text, match_type || 'exact', parseStrictBoolean(is_active, true) ? 1 : 0]);
        res.json({ success: true, id: result.lastID, message: 'Auto reply berhasil ditambahkan' });
    } catch (error) {
        if (error.message.includes('UNIQUE constraint failed')) {
            return res.status(400).json({ success: false, message: 'Keyword sudah digunakan. Gunakan keyword lain.' });
        }
        res.status(500).json({ success: false, message: error.message });
    }
});

// API Update
router.put('/api/:id', async (req, res) => {
    const { keyword, response_text, match_type, is_active } = req.body;
    try {
        if (!keyword || !response_text) {
            return res.status(400).json({ success: false, message: 'Keyword dan Teks Balasan wajib diisi' });
        }

        const query = `UPDATE bot_auto_replies SET keyword = ?, response_text = ?, match_type = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`;
        await dbService.dbRun(query, [keyword.toLowerCase().trim(), response_text, match_type || 'exact', parseStrictBoolean(is_active, true) ? 1 : 0, req.params.id]);
        res.json({ success: true, message: 'Auto reply berhasil diperbarui' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API Delete
router.delete('/api/:id', async (req, res) => {
    try {
        await dbService.dbRun('DELETE FROM bot_auto_replies WHERE id = ?', [req.params.id]);
        res.json({ success: true, message: 'Auto reply berhasil dihapus' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
