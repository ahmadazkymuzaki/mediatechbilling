const express = require('express');
const router = express.Router();
const dbService = require('../../services/dbService');
const { parseStrictBoolean } = require('../../config/settingsManager');
const botReply = require('../../services/botAutoReply');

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

// Kata kunci yang sama (tanpa beda huruf besar/kecil) tidak boleh dobel
async function keywordTaken(keyword, exceptId = null) {
    const rows = await dbService.dbAll('SELECT id, keyword FROM bot_auto_replies');
    return rows.some((r) => String(r.id) !== String(exceptId) && botReply.normalize(r.keyword) === keyword);
}

// API Create
router.post('/api', async (req, res) => {
    try {
        const value = botReply.validate(req.body);
        if (await keywordTaken(value.keyword)) {
            return res.status(400).json({ success: false, message: 'Keyword sudah digunakan. Gunakan keyword lain.' });
        }
        const active = parseStrictBoolean(req.body.is_active, true) ? 1 : 0;
        const result = await dbService.dbRun(
            'INSERT INTO bot_auto_replies (keyword, response_text, match_type, is_active) VALUES (?, ?, ?, ?)',
            [value.keyword, value.response_text, value.match_type, active]);
        res.json({ success: true, id: result.lastID, message: 'Auto reply berhasil ditambahkan' });
    } catch (error) {
        res.status(error.status || 500).json({ success: false, message: error.message });
    }
});

// API Update
router.put('/api/:id', async (req, res) => {
    try {
        const value = botReply.validate(req.body);
        const existing = await dbService.dbGet('SELECT id FROM bot_auto_replies WHERE id = ?', [req.params.id]);
        if (!existing) return res.status(404).json({ success: false, message: 'Auto reply tidak ditemukan' });
        if (await keywordTaken(value.keyword, req.params.id)) {
            return res.status(400).json({ success: false, message: 'Keyword sudah digunakan. Gunakan keyword lain.' });
        }
        const active = parseStrictBoolean(req.body.is_active, true) ? 1 : 0;
        await dbService.dbRun(
            "UPDATE bot_auto_replies SET keyword = ?, response_text = ?, match_type = ?, is_active = ?, updated_at = datetime('now', '+7 hours') WHERE id = ?",
            [value.keyword, value.response_text, value.match_type, active, req.params.id]);
        res.json({ success: true, message: 'Auto reply berhasil diperbarui' });
    } catch (error) {
        res.status(error.status || 500).json({ success: false, message: error.message });
    }
});

// API Delete
router.delete('/api/:id', async (req, res) => {
    try {
        const result = await dbService.dbRun('DELETE FROM bot_auto_replies WHERE id = ?', [req.params.id]);
        if (!result || !result.changes) return res.status(404).json({ success: false, message: 'Auto reply tidak ditemukan' });
        res.json({ success: true, message: 'Auto reply berhasil dihapus' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
