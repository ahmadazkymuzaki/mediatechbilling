const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const { adminAuth } = require('./adminAuth');
const { safePathResolve } = require('../utils/securityConfig');

const THEMES_DIR = path.resolve(__dirname, '../views/public/themes');

// Middleware untuk memastikan folder tema ada
if (!fs.existsSync(THEMES_DIR)) {
    fs.mkdirSync(THEMES_DIR, { recursive: true });
}

/**
 * GET /admin/cms/editor
 * Render Source Code Editor Page
 */
router.get('/cms/editor', adminAuth, (req, res) => {
    res.render('admin/cms/editor', {
        title: 'Source Code Editor',
        page: 'cms_editor'
    });
});

/**
 * GET /admin/cms/editor/files
 * List all theme files
 */
router.get('/cms/editor/files', adminAuth, (req, res) => {
    try {
        if (!fs.existsSync(THEMES_DIR)) {
            fs.mkdirSync(THEMES_DIR, { recursive: true });
        }
        const files = fs.readdirSync(THEMES_DIR).filter(file => file.endsWith('.ejs'));
        res.json({ success: true, files });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

/**
 * GET /admin/cms/editor/read
 * Read file content
 */
router.get('/cms/editor/read', adminAuth, (req, res) => {
    const { filename } = req.query;
    const baseName = typeof filename === 'string' ? path.basename(filename) : '';
    if (!baseName || baseName !== filename || !baseName.endsWith('.ejs') || /[/\\]|\.\./.test(filename)) {
        return res.status(400).json({ success: false, message: "Filename tidak valid" });
    }

    try {
        const filePath = safePathResolve(THEMES_DIR, baseName);
        if (!filePath) {
            return res.status(400).json({ success: false, message: "Filename tidak valid" });
        }
        const content = fs.readFileSync(filePath, 'utf8');
        res.json({ success: true, content });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Gagal membaca file tema' });
    }
});

/**
 * POST /admin/cms/editor/save
 * Save file content
 */
router.post('/cms/editor/save', adminAuth, (req, res) => {
    const { filename, content } = req.body;
    const baseName = typeof filename === 'string' ? path.basename(filename) : '';
    if (!baseName || baseName !== filename || !baseName.endsWith('.ejs') || /[/\\]|\.\./.test(filename)) {
        return res.status(400).json({ success: false, message: "Filename tidak valid" });
    }

    try {
        const filePath = safePathResolve(THEMES_DIR, baseName);
        if (!filePath) {
            return res.status(400).json({ success: false, message: "Filename tidak valid" });
        }
        fs.writeFileSync(filePath, String(content || ''), 'utf8');
        res.json({ success: true, message: `File ${baseName} berhasil disimpan.` });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Gagal menyimpan file tema' });
    }
});

module.exports = router;
