// Export ringkasan 1 pelanggan: GET /admin/billing/customers/:id/summary.pdf | summary.xlsx
const express = require('express');
const logger = require('../config/logger');
const summaryService = require('../services/customerSummaryService');

const router = express.Router();

const send = (kind) => async (req, res) => {
    try {
        const id = Number.parseInt(req.params.id, 10);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).type('text').send('ID pelanggan tidak valid.');
        const summary = await summaryService.loadSummary(id);
        if (!summary) return res.status(404).type('text').send('Pelanggan tidak ditemukan.');

        const pdf = kind === 'pdf';
        const buffer = pdf ? await summaryService.renderPdf(summary) : await summaryService.renderXlsx(summary);
        const filename = `${summaryService.fileBase(summary)}.${pdf ? 'pdf' : 'xlsx'}`;
        res.setHeader('Content-Type', pdf ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Length', buffer.length);
        res.setHeader('Content-Disposition', `${pdf && req.query.inline === '1' ? 'inline' : 'attachment'}; filename="${filename}"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.send(buffer);
    } catch (err) {
        logger.error(`[RINGKASAN PELANGGAN] ${err.message}`);
        return res.status(500).type('text').send('Gagal membuat ringkasan pelanggan.');
    }
};

router.get('/customers/:id/summary.pdf', send('pdf'));
router.get('/customers/:id/summary.xlsx', send('xlsx'));

module.exports = router;
