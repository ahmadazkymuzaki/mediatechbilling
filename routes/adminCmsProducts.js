const express = require('express');
const router = express.Router();
const billingManager = require('../config/billing');
const { adminAuth } = require('./adminAuth');
const { parseStrictBoolean } = require('../config/settingsManager');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

// Ensure upload directory exists
const uploadDir = path.join(__dirname, '../public/uploads/products');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

// Multer Storage Configuration
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
    }
});

const upload = multer({ 
    storage: storage,
    fileFilter: (req, file, cb) => {
        const filetypes = /jpeg|jpg|png|webp/;
        const mimetype = filetypes.test(file.mimetype);
        const extname = filetypes.test(path.extname(file.originalname).toLowerCase());
        if (mimetype && extname) return cb(null, true);
        cb(new Error("Hanya file gambar (jpg, png, webp) yang diperbolehkan!"));
    }
});

// GET: Product List Page
router.get('/cms/products', adminAuth, async (req, res) => {
    try {
        const products = await billingManager.getAllProducts();
        res.render('admin/cms/products', {
            title: 'Katalog Produk',
            products,
            page: 'cms_products',
            adminUser: req.session.adminUser
        });
    } catch (err) {
        res.status(500).send(err.message);
    }
});

// GET: All Products API (for Datatable if needed)
router.get('/cms/products/list', adminAuth, async (req, res) => {
    try {
        const products = await billingManager.getAllProducts();
        res.json({ success: true, data: products });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

// POST: Add Product
router.post('/cms/products/add', adminAuth, upload.single('product_image'), async (req, res) => {
    try {
        const { name, description, price, category, is_active } = req.body;
        const imageUrl = req.file ? `/uploads/products/${req.file.filename}` : null;
        
        await billingManager.addProduct({
            name,
            description,
            price: parseInt(price),
            category,
            image_url: imageUrl,
            is_active: parseStrictBoolean(is_active, false) ? 1 : 0
        });
        
        res.json({ success: true, message: 'Produk berhasil ditambahkan' });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

// POST: Update Product
router.post('/cms/products/update/:id', adminAuth, upload.single('product_image'), async (req, res) => {
    try {
        const { id } = req.params;
        const { name, description, price, category, is_active } = req.body;
        
        const existing = await billingManager.getProductById(id);
        if(!existing) throw new Error('Produk tidak ditemukan');

        let imageUrl = existing.image_url;
        if (req.file) {
            imageUrl = `/uploads/products/${req.file.filename}`;
            // Optional: Delete old image
            if (existing.image_url) {
                const oldPath = path.join(__dirname, '../public', existing.image_url);
                if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
            }
        }

        await billingManager.updateProduct(id, {
            name,
            description,
            price: parseInt(price),
            category,
            image_url: imageUrl,
            is_active: parseStrictBoolean(is_active, false) ? 1 : 0
        });
        
        res.json({ success: true, message: 'Produk berhasil diperbarui' });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

// DELETE: Delete Product
router.delete('/cms/products/delete/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const existing = await billingManager.getProductById(id);
        if(existing && existing.image_url) {
            const imgPath = path.join(__dirname, '../public', existing.image_url);
            if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
        }
        await billingManager.deleteProduct(id);
        res.json({ success: true, message: 'Produk berhasil dihapus' });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

module.exports = router;
