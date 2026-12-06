const express = require('express');
const router = express.Router();
const inventoryService = require('../services/inventoryService');
const dbService = require('../services/dbService');
const { adminAuth } = require('../routes/adminAuth');

// -- Middleware --
router.use(adminAuth);

// -- Pages --
router.get('/', async (req, res) => {
    try {
        const stats = await inventoryService.getDashboardStats();
        const categories = await inventoryService.getCategories();
        const technicians = await dbService.dbAll('SELECT id, name FROM technicians WHERE is_active = 1 ORDER BY name ASC');
        const customers = await dbService.dbAll('SELECT id, name, username FROM customers ORDER BY name ASC');

        res.render('admin/inventory/index', {
            title: 'Manajemen Inventori & Aset',
            appSettings: req.appSettings,
            stats,
            categories,
            technicians,
            customers
        });
    } catch (err) {
        console.error(err);
        res.status(500).send('Terjadi kesalahan memuat halaman');
    }
});

// -- API Endpoints --

// Datatables API
router.get('/api/items', async (req, res) => {
    try {
        const params = {
            draw: parseInt(req.query.draw) || 1,
            start: parseInt(req.query.start) || 0,
            length: parseInt(req.query.length) || 10,
            search: req.query.search?.value || '',
            order: req.query.order || [],
            categoryId: req.query.categoryId,
            status: req.query.status,
            type: req.query.type
        };

        const result = await inventoryService.getItemsPaginated(params);
        res.json(result);
    } catch (err) {
        console.error('Error fetching inventory items:', err);
        res.status(500).json({ error: err.message });
    }
});

// Get Categories
router.get('/api/categories', async (req, res) => {
    try {
        const cats = await inventoryService.getCategories();
        res.json({ success: true, data: cats });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

// Create Item
router.post('/api/items', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        await inventoryService.createItem(req.body, adminId);
        res.json({ success: true, message: 'Item berhasil ditambahkan' });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

// Update Item
router.put('/api/items/:id', async (req, res) => {
    try {
        await inventoryService.updateItem(req.params.id, req.body);
        res.json({ success: true, message: 'Item berhasil diupdate' });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

// Delete Item
router.delete('/api/items/:id', async (req, res) => {
    try {
        await inventoryService.deleteItem(req.params.id);
        res.json({ success: true, message: 'Item berhasil dihapus' });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

// Mutate Item
router.post('/api/items/:id/mutate', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        await inventoryService.mutateItem(req.params.id, req.body, adminId);
        res.json({ success: true, message: 'Mutasi berhasil disimpan' });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

module.exports = router;
