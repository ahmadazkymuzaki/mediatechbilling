const express = require('express');
const router = express.Router();
const authHistoryService = require('../services/authHistoryService');
const { adminAuth } = require('./adminAuth');
const logger = require('../config/logger');

/**
 * GET login history page
 * Query params: type, status, search, page, limit
 */
router.get('/', adminAuth, async (req, res) => {
    try {
        const filters = {
            type: req.query.type || '',
            status: req.query.status || '',
            search: req.query.search || '',
            page: parseInt(req.query.page) || 1,
            limit: parseInt(req.query.limit) || 20
        };

        const result = await authHistoryService.getLoginHistory(filters);
        const total = await authHistoryService.countHistory(filters);
        
        const totalPages = Math.ceil(total / filters.limit);

        res.render('admin/auth-history', {
            history: result,
            total,
            filters,
            totalPages,
            currentPage: filters.page,
            title: 'History Login'
        });
    } catch (error) {
        logger.error('Error fetching login history page:', error);
        res.status(500).render('error', { 
            message: 'Error loading login history',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

/**
 * DELETE cleanup history
 * Periodically cleanup via admin action
 */
router.post('/cleanup', adminAuth, async (req, res) => {
    try {
        const days = parseInt(req.body.days) || 30;
        const result = await authHistoryService.cleanupHistory(days);
        res.json({ success: true, message: `Berhasil hapus log lama (> ${days} hari)` });
    } catch (error) {
        logger.error('Cleanup history error:', error);
        res.status(500).json({ success: false, message: 'Gagal melakukan cleanup log' });
    }
});

module.exports = router;
