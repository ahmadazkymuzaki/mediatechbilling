const express = require('express');
const router = express.Router();
const db = require('../services/database');
const { adminAuth } = require('./adminAuth');
const { sendMessage, formatMessageWithHeaderFooter } = require('../config/sendMessage');
const waQueue = require('../services/whatsappOutboundQueue');
const whatsapp = require('../config/whatsapp');
const { getSettingsWithCache } = require('../config/settingsManager');
const auditService = require('../services/auditService');
const {
    UNPAID_STATUS_SQL,
    normalizeRecipientBillingAmounts
} = require('../utils/billingBroadcastTemplate');

// Helper function to build category queries dynamically
function buildCategoryQuery(category, filters) {
    let sql = "";
    let countSql = "";
    let params = [];
    let whereClauses = [];

    if (category === 'isolatedCustomers') {
        sql = `
            SELECT c.id, c.name, c.phone, c.status, c.last_broadcast_at, c.coverage_area_id, ca.name as coverage_area_name,
                   (SELECT inv.invoice_number
                    FROM invoices inv
                    WHERE inv.customer_id = c.id
                      AND inv.status IN ${UNPAID_STATUS_SQL}
                    ORDER BY inv.due_date DESC, inv.id DESC LIMIT 1) as invoice_number,
                   (SELECT inv.due_date
                    FROM invoices inv
                    WHERE inv.customer_id = c.id
                      AND inv.status IN ${UNPAID_STATUS_SQL}
                    ORDER BY inv.due_date DESC, inv.id DESC LIMIT 1) as due_date,
                   (SELECT COALESCE(MAX(0, inv.amount - COALESCE(inv.amount_paid, 0) - COALESCE(inv.discount, 0)), 0)
                    FROM invoices inv
                    WHERE inv.customer_id = c.id
                      AND inv.status IN ${UNPAID_STATUS_SQL}
                    ORDER BY inv.due_date DESC, inv.id DESC LIMIT 1) as amount,
                   (SELECT COALESCE(SUM(MAX(0, all_i.amount - COALESCE(all_i.amount_paid, 0) - COALESCE(all_i.discount, 0))), 0)
                    FROM invoices all_i
                    WHERE all_i.customer_id = c.id
                      AND all_i.status IN ${UNPAID_STATUS_SQL}) as total_amount,
                   (SELECT old_i.invoice_number
                    FROM invoices old_i
                    WHERE old_i.customer_id = c.id
                      AND old_i.status IN ${UNPAID_STATUS_SQL}
                    ORDER BY old_i.due_date ASC, old_i.id ASC LIMIT 1) as oldest_unpaid_invoice_number
            FROM customers c 
            LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
        `;
        countSql = `
            SELECT COUNT(*) as total
            FROM customers c
            LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
        `;
        whereClauses.push("(c.status = 'suspended' OR c.status = 'inactive')");
    } else {
        sql = `
            SELECT i.*, c.name as customer_name, c.phone, c.coverage_area_id, ca.name as coverage_area_name,
                   (SELECT COALESCE(SUM(MAX(0, prev_i.amount - COALESCE(prev_i.amount_paid, 0) - COALESCE(prev_i.discount, 0))), 0)
                    FROM invoices prev_i 
                    WHERE prev_i.customer_id = i.customer_id 
                      AND prev_i.status IN ${UNPAID_STATUS_SQL}
                      AND prev_i.id != i.id 
                      AND prev_i.due_date < i.due_date) as arrears_amount,
                   (SELECT COALESCE(SUM(MAX(0, all_i.amount - COALESCE(all_i.amount_paid, 0) - COALESCE(all_i.discount, 0))), 0)
                    FROM invoices all_i
                    WHERE all_i.customer_id = i.customer_id
                      AND all_i.status IN ${UNPAID_STATUS_SQL}) as total_amount,
                   (SELECT prev_i.invoice_number 
                    FROM invoices prev_i 
                    WHERE prev_i.customer_id = i.customer_id 
                      AND prev_i.status IN ${UNPAID_STATUS_SQL}
                      AND prev_i.id != i.id 
                      AND prev_i.due_date < i.due_date 
                    ORDER BY prev_i.due_date ASC LIMIT 1) as arrears_invoice_number
            FROM invoices i 
            JOIN customers c ON i.customer_id = c.id 
            LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
        `;
        countSql = `
            SELECT COUNT(*) as total
            FROM invoices i 
            JOIN customers c ON i.customer_id = c.id
            LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
        `;
        whereClauses.push("i.status = 'unpaid'");

        // Month filter
        const monthFilter = `${filters.year}-${filters.month}`;
        whereClauses.push("strftime('%Y-%m', i.due_date) = ?");
        params.push(monthFilter);

        // Subcategory specific clauses
        if (category === 'unpaidReminders') {
            whereClauses.push("i.due_date < date('now', '+7 hours')");
        } else if (category === 'h3Reminders') {
            whereClauses.push("i.due_date = date('now', '+7 hours', '+3 days')");
        } else if (category === 'todayReminders') {
            whereClauses.push("i.due_date = date('now', '+7 hours')");
        }
    }

    // Apply filters
    // 1. Search filter
    if (filters.search) {
        const searchPattern = `%${filters.search}%`;
        if (category === 'isolatedCustomers') {
            whereClauses.push("(c.name LIKE ? OR c.phone LIKE ?)");
            params.push(searchPattern, searchPattern);
        } else {
            whereClauses.push("(c.name LIKE ? OR c.phone LIKE ? OR i.invoice_number LIKE ?)");
            params.push(searchPattern, searchPattern, searchPattern);
        }
    }

    // 2. Coverage Area Filter
    if (filters.area && filters.area !== 'all') {
        if (filters.area === 'none') {
            whereClauses.push("c.coverage_area_id IS NULL");
        } else {
            whereClauses.push("c.coverage_area_id = ?");
            params.push(filters.area);
        }
    }

    // 3. Broadcast Status Filter
    if (filters.broadcast && filters.broadcast !== 'all') {
        if (category === 'isolatedCustomers') {
            if (filters.broadcast === 'sent') {
                whereClauses.push("c.last_broadcast_at IS NOT NULL");
            } else {
                whereClauses.push("c.last_broadcast_at IS NULL");
            }
        } else {
            if (filters.broadcast === 'sent') {
                whereClauses.push("i.last_broadcast_at IS NOT NULL");
            } else {
                whereClauses.push("i.last_broadcast_at IS NULL");
            }
        }
    }

    // Append WHERE clauses
    if (whereClauses.length > 0) {
        const whereStr = " WHERE " + whereClauses.join(" AND ");
        sql += whereStr;
        countSql += whereStr;
    }

    // ORDER BY
    if (category === 'isolatedCustomers') {
        sql += " ORDER BY c.name ASC";
    } else {
        if (category === 'newInvoices') {
            sql += " ORDER BY i.created_at DESC";
        } else {
            sql += " ORDER BY i.due_date ASC";
        }
    }

    return { sql, countSql, params };
}

// GET: Render Billing Broadcast Dashboard
router.get('/', adminAuth, async (req, res) => {
    try {
        const appSettings = getSettingsWithCache();

        // Month and Year filtering
        const today = new Date();
        const selectedMonth = req.query.month || (today.getMonth() + 1).toString().padStart(2, '0');
        const selectedYear = req.query.year || today.getFullYear().toString();

        // Count categories efficiently using SQLite COUNT queries
        const counts = {};
        const baseFilters = { month: selectedMonth, year: selectedYear, search: '', area: 'all', broadcast: 'all' };
        
        const categories = ['newInvoices', 'unpaidReminders', 'h3Reminders', 'todayReminders', 'isolatedCustomers'];
        for (const cat of categories) {
            const { countSql, params } = buildCategoryQuery(cat, baseFilters);
            counts[cat] = await new Promise((resolve) => {
                db.get(countSql, params, (err, row) => resolve(row ? row.total : 0));
            });
        }

        // Fetch WhatsApp Templates
        const templates = await new Promise((resolve) => {
            db.all("SELECT id, template FROM whatsapp_templates WHERE id LIKE 'broadcast_%'", [], (err, rows) => {
                const templateMap = {};
                (rows || []).forEach(r => { templateMap[r.id] = r.template; });
                resolve(templateMap);
            });
        });

        // Fetch all Coverage Areas
        const coverageAreas = await new Promise((resolve) => {
            db.all("SELECT id, name FROM coverage_areas ORDER BY name", [], (err, rows) => resolve(rows || []));
        });

        const { getQuickPayDirectLink } = require('../config/message-templates');

        res.render('admin/whatsapp/billing-broadcast', {
            title: 'Broadcast Penagihan WhatsApp',
            page: 'billing-broadcast',
            counts,
            templates,
            selectedMonth,
            selectedYear,
            appSettings,
            getQuickPayDirectLink,
            coverageAreas
        });
    } catch (error) {
        console.error('Error rendering broadcast page:', error);
        res.status(500).send('Internal Server Error');
    }
});

// GET: Server-side pagination & filter data for a specific category
router.get('/data', adminAuth, async (req, res) => {
    try {
        const { category, month, year, page, limit, search, area, broadcast } = req.query;

        if (!category) {
            return res.status(400).json({ success: false, message: 'Category is required' });
        }

        const filters = {
            month: String(month || (new Date().getMonth() + 1)).padStart(2, '0'),
            year: String(year || new Date().getFullYear()),
            search: search || '',
            area: area || 'all',
            broadcast: broadcast || 'all'
        };

        const { sql, countSql, params } = buildCategoryQuery(category, filters);

        // 1. Get filtered count
        const totalFiltered = await new Promise((resolve) => {
            db.get(countSql, params, (err, row) => resolve(row ? row.total : 0));
        });

        // 2. Get total items in category (without filter)
        const defaultFilters = { month: filters.month, year: filters.year, search: '', area: 'all', broadcast: 'all' };
        const { countSql: totalSql, params: totalParams } = buildCategoryQuery(category, defaultFilters);
        const totalItems = await new Promise((resolve) => {
            db.get(totalSql, totalParams, (err, row) => resolve(row ? row.total : 0));
        });

        // 3. Paginate
        let paginatedSql = sql;
        let queryParams = [...params];
        
        if (limit !== 'all') {
            const limitNum = parseInt(limit) || 50;
            const pageNum = parseInt(page) || 1;
            const offset = (pageNum - 1) * limitNum;
            paginatedSql += " LIMIT ? OFFSET ?";
            queryParams.push(limitNum, offset);
        }

        const rows = await new Promise((resolve) => {
            db.all(paginatedSql, queryParams, (err, rows) => resolve(rows || []));
        });

        const { getQuickPayDirectLink } = require('../config/message-templates');

        const data = rows.map(item => normalizeRecipientBillingAmounts(item, category, getQuickPayDirectLink));

        res.json({
            success: true,
            data,
            totalFiltered,
            totalItems
        });
    } catch (error) {
        console.error('Error fetching broadcast data:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Resolve recipient details for broadcast (support specific list or select-all with exclusions)
router.post('/get-recipients', adminAuth, async (req, res) => {
    try {
        const { category, month, year, search, area, broadcast, selectAllFiltered, selectedIds, excludedIds } = req.body;

        if (!category) {
            return res.status(400).json({ success: false, message: 'Category is required' });
        }

        const filters = {
            month: String(month || (new Date().getMonth() + 1)).padStart(2, '0'),
            year: String(year || new Date().getFullYear()),
            search: search || '',
            area: area || 'all',
            broadcast: broadcast || 'all'
        };

        const { sql, params } = buildCategoryQuery(category, filters);
        
        let finalSql = sql;
        let queryParams = [...params];

        if (!selectAllFiltered) {
            if (!selectedIds || !Array.isArray(selectedIds) || selectedIds.length === 0) {
                return res.json({ success: true, data: [] });
            }
            
            const placeholders = selectedIds.map(() => '?').join(',');
            finalSql = `SELECT * FROM (${sql}) AS sub WHERE id IN (${placeholders})`;
            queryParams.push(...selectedIds);
        } else {
            if (excludedIds && Array.isArray(excludedIds) && excludedIds.length > 0) {
                const placeholders = excludedIds.map(() => '?').join(',');
                finalSql = `SELECT * FROM (${sql}) AS sub WHERE id NOT IN (${placeholders})`;
                queryParams.push(...excludedIds);
            }
        }

        const rows = await new Promise((resolve) => {
            db.all(finalSql, queryParams, (err, rows) => resolve(rows || []));
        });

        const { getQuickPayDirectLink } = require('../config/message-templates');

        const data = rows.map(item => normalizeRecipientBillingAmounts(item, category, getQuickPayDirectLink));

        res.json({
            success: true,
            data
        });
    } catch (error) {
        console.error('Error getting recipients:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Save Template
router.post('/save-template', adminAuth, async (req, res) => {
    const { id, template } = req.body;
    if (!id || !template) return res.status(400).json({ success: false, message: 'ID dan Template harus diisi.' });

    try {
        await new Promise((resolve, reject) => {
            const sql = `INSERT INTO whatsapp_templates (id, template, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
                        ON CONFLICT(id) DO UPDATE SET template = excluded.template, updated_at = CURRENT_TIMESTAMP`;
            db.run(sql, [id, template], (err) => err ? reject(err) : resolve());
        });
        await auditService.logAdminAction(req, 'UPDATE', 'WHATSAPP', `TEMPLATE:${id}`, `Memperbarui template WhatsApp Broadcast (${id})`, {
            afterData: { template_id: id, length: String(template).length }
        });
        res.json({ success: true, message: 'Template berhasil disimpan.' });
    } catch (error) {
        console.error('Error saving template:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Save Scheduler Settings
router.post('/save-scheduler', adminAuth, async (req, res) => {
    const { updateSetting, parseStrictBoolean, clearSettingsCache } = require('../config/settingsManager');
    const scheduler = require('../config/scheduler');

    try {
        // Global switch (supports boolean true/false and string 'true'/'false')
        if (req.body.enabled !== undefined) {
            updateSetting('broadcast_auto_enabled', parseStrictBoolean(req.body.enabled, false));
        }

        const boolKeys = new Set(['sch_on_new', 'sch_on_unpaid', 'sch_on_h3', 'sch_on_today', 'sch_on_iso']);
        const settings = [
            'sch_on_new', 'sch_day_new', 'sch_time_new',
            'sch_on_unpaid', 'sch_day_unpaid', 'sch_time_unpaid',
            'sch_on_h3', 'sch_offset_h3', 'sch_time_h3',
            'sch_on_today', 'sch_time_today',
            'sch_on_iso', 'sch_day_iso', 'sch_time_iso',
            'sch_interval', 'sch_batch_size', 'sch_batch_delay'
        ];

        settings.forEach(key => {
            if (!Object.prototype.hasOwnProperty.call(req.body, key)) return;
            let val = req.body[key];
            if (boolKeys.has(key)) {
                val = parseStrictBoolean(val, false);
            }
            updateSetting(key, val);
        });
        clearSettingsCache();

        // Reload scheduler to apply changes
        scheduler.reloadDynamicSchedules();
        await auditService.logAdminAction(req, 'UPDATE', 'CONFIGURATION', 'WA_SCHEDULER', 'Memperbarui konfigurasi jadwal WhatsApp Broadcast', {
            afterData: req.body
        });

        res.json({ success: true, message: 'Pengaturan jadwal granular berhasil disimpan.' });
    } catch (error) {
        console.error('Error saving granular scheduler settings:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Helper: prepare recipients & enqueue into persistent WhatsAppOutboundQueue
async function enqueueBroadcastRequest(req) {
    const { recipients, category, name, intervalSeconds } = req.body || {};
    if (!recipients || !Array.isArray(recipients) || recipients.length === 0) {
        const err = new Error('Tidak ada penerima yang dipilih.');
        err.statusCode = 400;
        throw err;
    }

    if (intervalSeconds !== undefined && Number(intervalSeconds) > 0) {
        waQueue.cfg.broadcastGapMs = Math.max(1000, Math.round(Number(intervalSeconds) * 1000));
    }

    const prepared = recipients.map((item) => {
        const rawText = item && item.text ? String(item.text) : '';
        return {
            phone: item ? item.phone : '',
            name: item ? (item.name || item.customer_name || null) : null,
            text: rawText ? formatMessageWithHeaderFooter(rawText) : '',
            meta: {
                invoice_id: item && item.invoice_id ? item.invoice_id : null,
                customer_id: item && item.customer_id ? item.customer_id : null
            }
        };
    });

    const waStatus = typeof whatsapp.getWhatsAppStatus === 'function'
        ? whatsapp.getWhatsAppStatus()
        : { state: 'DISCONNECTED', connected: false };

    const enq = await waQueue.enqueueBatch({
        recipients: prepared,
        kind: 'broadcast',
        priority: waQueue.PRIORITY.BROADCAST,
        name: name || `Broadcast ${category || 'Manual'}`,
        category: category || 'manual',
        createdBy: req.session?.admin_username || 'admin'
    });

    return { enq, waStatus, total: recipients.length };
}

// POST: Enqueue Persistent Broadcast (non-blocking, monitored via /batches/:batchId)
router.post('/enqueue', adminAuth, async (req, res) => {
    try {
        const { enq, waStatus, total } = await enqueueBroadcastRequest(req);
        await auditService.logAdminAction(req, 'WHATSAPP_BROADCAST', 'WHATSAPP', `BATCH:${enq.batchId}`,
            `Broadcast masuk antrean persisten: ${enq.accepted} valid, ${enq.rejected.length} ditolak`, {
                status: enq.rejected.length > 0 ? 'WARNING' : 'SUCCESS',
                afterData: { batchId: enq.batchId, total, accepted: enq.accepted, rejected: enq.rejected.length }
            });

        const sessionReady = Boolean(waStatus.connected || waQueue.isConnected());
        res.json({
            success: enq.accepted > 0 || enq.rejected.length > 0,
            queued: true,
            batchId: enq.batchId,
            total,
            accepted: enq.accepted,
            rejected: enq.rejected,
            sessionReady,
            whatsappState: waStatus.state || 'DISCONNECTED',
            message: sessionReady
                ? `${enq.accepted} pesan masuk antrean pengiriman berurutan${enq.rejected.length ? ` (${enq.rejected.length} nomor tidak valid ditolak)` : ''}.`
                : `${enq.accepted} pesan disimpan aman di antrean persisten dan akan otomatis dikirim saat koneksi WhatsApp pulih (${waStatus.state}).`
        });
    } catch (error) {
        console.error('Error enqueueing broadcast:', error);
        res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Gagal memasukkan broadcast ke antrean' });
    }
});

// POST: Send Broadcast (supports async persistent mode + legacy synchronous wait for small batches)
router.post('/send', adminAuth, async (req, res) => {
    try {
        const { enq, waStatus, total } = await enqueueBroadcastRequest(req);
        const wantAsync = Boolean(req.body && req.body.async);

        if (wantAsync) {
            const sessionReady = Boolean(waStatus.connected || waQueue.isConnected());
            return res.json({
                success: true,
                queued: true,
                batchId: enq.batchId,
                accepted: enq.accepted,
                rejected: enq.rejected,
                sessionReady,
                whatsappState: waStatus.state || 'DISCONNECTED'
            });
        }

        // Wait up to 60s for small synchronous calls so sentCount/failedCount reflect REAL Baileys outcome
        const deadline = Date.now() + Math.min(60000, Math.max(8000, total * 6000));
        let summary = await waQueue.getBatch(enq.batchId, { includeRows: false });
        while (summary && !summary.finished && waQueue.isConnected() && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 250));
            summary = await waQueue.getBatch(enq.batchId, { includeRows: false });
        }

        const sentCount = summary ? summary.success : 0;
        const failedCount = summary ? summary.failed : enq.rejected.length;
        const pendingCount = summary ? (summary.waiting + summary.processing) : 0;

        await auditService.logAdminAction(req, 'WHATSAPP_BROADCAST', 'WHATSAPP', `BATCH:${enq.batchId}`,
            `WhatsApp broadcast: ${sentCount} terkirim, ${failedCount} gagal, ${pendingCount} dalam antrean`, {
                status: failedCount > 0 ? 'WARNING' : 'SUCCESS',
                afterData: { batchId: enq.batchId, total, sentCount, failedCount, pendingCount }
            });

        if (sentCount > 0 || pendingCount > 0) {
            return res.json({
                success: true,
                batchId: enq.batchId,
                sentCount,
                failedCount,
                pendingCount,
                message: pendingCount > 0
                    ? `${sentCount} terkirim, ${pendingCount} masih diproses di antrean${failedCount ? `, ${failedCount} gagal` : ''}.`
                    : `${sentCount} pesan terkirim${failedCount ? `, ${failedCount} gagal` : ''}.`
            });
        }

        return res.status(500).json({
            success: false,
            batchId: enq.batchId,
            sentCount: 0,
            failedCount,
            message: 'Gagal mengirim pesan (periksa nomor tujuan atau status koneksi WhatsApp).'
        });
    } catch (error) {
        console.error('Error sending broadcast:', error);
        res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Gagal mengirim broadcast' });
    }
});

// GET: List recent broadcast batches + live queue & worker telemetry
router.get('/batches', adminAuth, async (req, res) => {
    try {
        const [batches, queue] = await Promise.all([
            waQueue.listRecentBatches(15),
            waQueue.getQueueStats()
        ]);
        const waStatus = typeof whatsapp.getWhatsAppStatus === 'function' ? whatsapp.getWhatsAppStatus() : {};
        res.json({ success: true, batches, queue, whatsapp: waStatus });
    } catch (error) {
        console.error('Error listing broadcast batches:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET: Detailed monitoring for one broadcast batch (per-recipient status, ACK, attempts, error)
router.get('/batches/:batchId', adminAuth, async (req, res) => {
    try {
        const batch = await waQueue.getBatch(req.params.batchId, { includeRows: true });
        if (!batch) {
            return res.status(404).json({ success: false, message: 'Batch broadcast tidak ditemukan.' });
        }
        const waStatus = typeof whatsapp.getWhatsAppStatus === 'function' ? whatsapp.getWhatsAppStatus() : {};
        res.json({ success: true, batch, whatsapp: waStatus });
    } catch (error) {
        console.error('Error fetching broadcast batch detail:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Retry ONLY failed messages in a broadcast batch (never duplicates SENT/DELIVERED)
router.post('/batches/:batchId/retry-failed', adminAuth, async (req, res) => {
    try {
        const { requeued } = await waQueue.retryFailed(req.params.batchId);
        const batch = await waQueue.getBatch(req.params.batchId, { includeRows: true });
        await auditService.logAdminAction(req, 'WHATSAPP_BROADCAST_RETRY', 'WHATSAPP', `BATCH:${req.params.batchId}`,
            `Mengirim ulang ${requeued} pesan gagal pada batch ${req.params.batchId}`, {
                afterData: { batchId: req.params.batchId, requeued }
            });
        res.json({
            success: true,
            requeued,
            batch,
            message: requeued > 0
                ? `${requeued} pesan gagal dimasukkan kembali ke antrean pengiriman.`
                : 'Tidak ada pesan gagal yang memenuhi syarat kirim ulang (nomor tidak valid tidak di-retry).'
        });
    } catch (error) {
        console.error('Error retrying failed broadcast messages:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Trigger Auto-Broadcast Sekarang (untuk testing/debug)
router.post('/trigger-now', adminAuth, async (req, res) => {
    try {
        const scheduler = require('../config/scheduler');
        console.log(`[BROADCAST] Manual trigger oleh: ${req.session.admin_username}`);
        // Jalankan cek jadwal sekarang juga (tanpa menunggu cron jam berikutnya)
        await scheduler.checkAndRunGranularBroadcasts();
        res.json({ success: true, message: 'Pengecekan jadwal broadcast dijalankan. Cek log server untuk detail kategori yang dikirim.' });
    } catch (error) {
        console.error('Error triggering broadcast manually:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
