const { localDate } = require('../utils/billingPeriod');
const dbService = require('./dbService');
const logger = require('../config/logger');
const auditService = require('./auditService');
const axios = require('axios');
const cheerio = require('cheerio');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const https = require('https');

class FinanceService {
    
    // --- AUDIT LOGS ---
    async logAudit(action, tableName, recordId, changedBy, oldValue, newValue) {
        try {
            const sql = `INSERT INTO audit_logs (admin_id, action, module, target_id, details)
                         VALUES (?, ?, ?, ?, ?)`;
            
            const details = JSON.stringify({
                old: auditService.redactDeep(oldValue),
                new: auditService.redactDeep(newValue)
            });

            await dbService.dbRun(sql, [
                changedBy || null,
                action, 
                tableName, 
                recordId, 
                details
            ]);

            const upperAction = String(action || 'UPDATE').toUpperCase();
            await auditService.logActivity({
                actor: changedBy ? undefined : { actorType: 'system', actorRole: 'System', actorId: 'finance', actorName: 'FinanceService' },
                action: upperAction === 'EDIT' ? 'UPDATE' : upperAction,
                module: String(tableName || 'BILLING').toUpperCase() === 'INVOICES' ? 'INVOICE' : String(tableName || 'BILLING').toUpperCase(),
                resourceType: String(tableName || 'INVOICE').toUpperCase(),
                resourceId: recordId != null ? String(recordId) : null,
                description: `${upperAction} pada ${tableName} #${recordId}`,
                severity: upperAction === 'DELETE' ? 'WARNING' : 'INFO',
                beforeData: oldValue,
                afterData: newValue
            });
        } catch (error) {
            logger.error(`[FINANCE] Failed to write audit log for ${action} on ${tableName} ID ${recordId}: ${error.message}`);
        }
    }

    // --- INVOICE CRUD ---
    generateInvoiceNumber() {
        const date = new Date();
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const random = Math.floor(Math.random() * 10000).toString().padStart(4, '0');
        return `INV-${year}${month}-${random}`;
    }

    async getInvoiceById(id) {
        const sql = `
            SELECT i.*, c.name as customer_name, c.username as customer_username,
                   ca.name as coverage_area_name, p.name as package_name
            FROM invoices i
            LEFT JOIN customers c ON i.customer_id = c.id
            LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
            LEFT JOIN packages p ON i.package_id = p.id
            WHERE i.id = ?
        `;
        return await dbService.dbGet(sql, [id]);
    }

    async createInvoice(invoiceData, adminId) {
        const { customer_id, package_id, amount, due_date, notes, base_amount, tax_rate } = invoiceData;
        const invoice_number = invoiceData.invoice_number || this.generateInvoiceNumber();
        
        const sql = `INSERT INTO invoices (customer_id, package_id, invoice_number, amount, due_date, notes, created_by, status, base_amount, tax_rate)
                     VALUES (?, ?, ?, ?, ?, ?, ?, 'unpaid', ?, ?)`;
                     
        const result = await dbService.dbRun(sql, [
            customer_id, package_id, invoice_number, amount, due_date, notes, adminId, base_amount || null, tax_rate || null
        ]);
        
        return { id: result.lastID, ...invoiceData, invoice_number, status: 'unpaid' };
    }

    async updateInvoice(id, updateData, adminId) {
        // Fetch old for audit
        const oldInvoice = await dbService.dbGet('SELECT * FROM invoices WHERE id = ?', [id]);
        if (!oldInvoice) throw new Error('Invoice not found');

        const { amount, due_date, notes, collector_id } = updateData;
        
        // 1. Update basic invoice data
        const sql = `UPDATE invoices SET amount = ?, due_date = ?, notes = ?, collector_id = ? WHERE id = ?`;
        await dbService.dbRun(sql, [amount, due_date, notes, collector_id || null, id]);

        // 2. If invoice is already paid and collector has changed, we need to handle re-attribution
        if (oldInvoice.status === 'paid' && Number(oldInvoice.collector_id) !== Number(collector_id)) {
            try {
                const billingManager = require('../config/billing');
                
                // If there was an old collector, we might want to clean up their records?
                // Actually, let's just use the existing billingManager.recordCollectorPayment approach 
                // but first we should probably clean up old collector_payments for this invoice.
                await dbService.dbRun('DELETE FROM collector_payments WHERE invoice_id = ?', [id]);
                // Delete existing commission expense for this specific invoice
                await dbService.dbRun("DELETE FROM expenses WHERE notes LIKE ?", [`%invoice ${id}%collector%`]);

                if (collector_id) {
                    const collector = await dbService.dbGet('SELECT * FROM collectors WHERE id = ?', [collector_id]);
                    if (collector) {
                        const amountToPay = Number(oldInvoice.amount) - Number(oldInvoice.discount || 0);
                        const commissionRate = (collector.commission_rate !== null && collector.commission_rate !== undefined) ? collector.commission_rate : 5;
                        const commissionAmount = (amountToPay * commissionRate) / 100;

                        // Normalize payment_method for the 'payments' table CHECK constraint ('cash', 'transfer', 'other')
                        let method = (oldInvoice.payment_method || 'cash').toLowerCase();
                        if (method.includes('transfer')) method = 'transfer';
                        else if (method.includes('cash')) method = 'cash';
                        else method = 'other';

                        // Re-record payment for the new collector
                        await billingManager.recordCollectorPayment({
                            invoice_id: id,
                            amount: amountToPay,
                            payment_method: method,
                            reference_number: `Re-attributed-to-Collector-${collector.name}`,
                            notes: `Re-atribusi dari admin pada ${new Date().toLocaleString('id-ID')}`,
                            collector_id: collector_id,
                            commission_amount: commissionAmount,
                            admin_id: adminId
                        });
                    }
                }
            } catch (reAttrError) {
                console.error(`[FINANCE] Error re-attributing collector for invoice ${id}:`, reAttrError);
            }
        }

        const newInvoice = await dbService.dbGet('SELECT * FROM invoices WHERE id = ?', [id]);

        // Log edit
        await this.logAudit('Edit', 'invoices', id, adminId, oldInvoice, newInvoice);

        return newInvoice;
    }

    async updateInvoiceStatus(id, newStatus, adminId) {
        const validStatuses = ['unpaid', 'paid', 'void'];
        const normalizedStatus = newStatus.toLowerCase();
        if (!validStatuses.includes(normalizedStatus)) throw new Error('Invalid status');

        const oldInvoice = await dbService.dbGet('SELECT * FROM invoices WHERE id = ?', [id]);
        if (!oldInvoice) throw new Error('Invoice not found');

        let sql = `UPDATE invoices SET status = ? WHERE id = ?`;
        let params = [normalizedStatus, id];

        if (normalizedStatus === 'paid' && adminId !== null && adminId !== undefined) {
            sql = `UPDATE invoices SET status = ?, payment_date = CURRENT_TIMESTAMP, confirmed_by = ? WHERE id = ?`;
            params = [normalizedStatus, adminId, id];
        } else if (normalizedStatus === 'paid') {
             sql = `UPDATE invoices SET status = ?, payment_date = CURRENT_TIMESTAMP WHERE id = ?`;
             params = [normalizedStatus, id];
        }

        await dbService.dbRun(sql, params);

        const newInvoice = await dbService.dbGet('SELECT * FROM invoices WHERE id = ?', [id]);

        // Log edit explicitly
        if (normalizedStatus === 'void' || normalizedStatus === 'unpaid') {
            await this.logAudit(newStatus, 'invoices', id, adminId, oldInvoice, newInvoice);

            // Mikrotik Sync: Safely isolate user if unpaid or void
            try {
                const serviceSuspension = require('../config/serviceSuspension');
                const billingManager = require('../config/billing');
                const customer = await billingManager.getCustomerById(newInvoice.customer_id);
                if (customer && customer.status !== 'suspended') {
                    // Trigger suspension if unpaid invoices exist
                    const invoices = await billingManager.getInvoicesByCustomer(customer.id);
                    const hasUnpaid = invoices.some(i => {
                        const s = i.status ? i.status.toLowerCase() : '';
                        return s === 'unpaid' || s === 'void';
                    });
                    if (hasUnpaid) {
                        logger.info(`[FINANCE] Suspending customer ${customer.username} due to invoice status change to ${newStatus}`);
                        await serviceSuspension.suspendCustomerService(customer, `Invoice ${newInvoice.invoice_number} marked as ${newStatus}`);
                    }
                }
            } catch (suspendErr) {
                logger.error(`[FINANCE] Failed Mikrotik suspension check for invoice ${id}: ${suspendErr.message}`);
            }
        }

        return newInvoice;
    }

    async deleteInvoice(id, adminId) {
        const oldInvoice = await dbService.dbGet('SELECT * FROM invoices WHERE id = ?', [id]);
        if (!oldInvoice) throw new Error('Invoice not found');

        await dbService.dbTransaction(async (db) => {
            // 1. Delete formal Foreign Key dependencies in order of depth
            
            // Delete voucher purchases linked to gateway transactions first
            await db.run(`DELETE FROM voucher_purchases WHERE payment_transaction_id IN 
                         (SELECT id FROM payment_gateway_transactions WHERE invoice_id = ?)`, [id]);
            
            // Delete formal dependencies
            await db.run('DELETE FROM transactions WHERE invoice_id = ?', [id]);
            await db.run('DELETE FROM payments WHERE invoice_id = ?', [id]);
            await db.run('DELETE FROM collector_payments WHERE invoice_id = ?', [id]);
            await db.run('DELETE FROM payment_gateway_transactions WHERE invoice_id = ?', [id]);
            await db.run('DELETE FROM agent_payments WHERE invoice_id = ?', [id]);
            await db.run('DELETE FROM agent_monthly_payments WHERE invoice_id = ?', [id]);
            await db.run('DELETE FROM payment_confirmations WHERE invoice_id = ?', [id]);
            
            // 2. Delete non-formal dependencies or potential blockers
            await db.run('DELETE FROM collector_payment_requests WHERE invoice_ids LIKE ?', [`%${id}%`]);
            
            // 3. Cleanup voucher_purchases by invoice_number (string id)
            if (oldInvoice.invoice_number) {
                await db.run('DELETE FROM voucher_purchases WHERE invoice_id = ?', [oldInvoice.invoice_number]);
            }

            // 4. Finally delete the invoice itself
            await db.run('DELETE FROM invoices WHERE id = ?', [id]);
        });

        await this.logAudit('Delete', 'invoices', id, adminId, oldInvoice, null);
        return oldInvoice;
    }

    async bulkDeleteInvoices(ids, adminId) {
        if (!ids || !Array.isArray(ids) || ids.length === 0) return 0;

        return await dbService.dbTransaction(async (db) => {
            let deletedCount = 0;
            for (const id of ids) {
                const oldInvoice = await db.get('SELECT * FROM invoices WHERE id = ?', [id]);
                if (!oldInvoice) continue;

                // 1. Delete formal Foreign Key dependencies in order of depth
                
                // Delete voucher purchases linked to gateway transactions first
                await db.run(`DELETE FROM voucher_purchases WHERE payment_transaction_id IN 
                             (SELECT id FROM payment_gateway_transactions WHERE invoice_id = ?)`, [id]);

                // Delete other formal dependencies
                await db.run('DELETE FROM transactions WHERE invoice_id = ?', [id]);
                await db.run('DELETE FROM payments WHERE invoice_id = ?', [id]);
                await db.run('DELETE FROM collector_payments WHERE invoice_id = ?', [id]);
                await db.run('DELETE FROM payment_gateway_transactions WHERE invoice_id = ?', [id]);
                await db.run('DELETE FROM agent_payments WHERE invoice_id = ?', [id]);
                await db.run('DELETE FROM agent_monthly_payments WHERE invoice_id = ?', [id]);
                await db.run('DELETE FROM payment_confirmations WHERE invoice_id = ?', [id]);
                
                // 2. Delete non-formal dependencies
                await db.run('DELETE FROM collector_payment_requests WHERE invoice_ids LIKE ?', [`%${id}%`]);
                
                // 3. Cleanup voucher_purchases
                if (oldInvoice.invoice_number) {
                    await db.run('DELETE FROM voucher_purchases WHERE invoice_id = ?', [oldInvoice.invoice_number]);
                }

                // 4. Finally delete the invoice itself
                await db.run('DELETE FROM invoices WHERE id = ?', [id]);
                
                // Audit Log
                await this.logAudit('Bulk Delete', 'invoices', id, adminId, oldInvoice, null);
                deletedCount++;
            }
            return deletedCount;
        });
    }

    async applyDiscount(id, discountAmount, discountNote, adminId) {
        console.log(`[FINANCE] Applying discount: ID ${id}, Amount ${discountAmount}, Admin ${adminId}`);
        const result = await dbService.dbTransaction(async (db) => {
            // 1. Fetch invoice
            const invoice = await db.get('SELECT * FROM invoices WHERE id = ?', [id]);
            if (!invoice) throw new Error('Invoice not found');

            const amount = Number(invoice.amount);
            const amountPaid = Number(invoice.amount_paid || 0);
            
            // Max discount based on total - paid
            const maxDiscount = amount - amountPaid;

            if (discountAmount > maxDiscount) {
                throw new Error(`Diskon tidak boleh melebihi sisa tagihan (Rp ${maxDiscount.toLocaleString('id-ID')})`);
            }

            // 2. Update invoice
            console.log(`[FINANCE] Updating invoice ${invoice.invoice_number}...`);
            await db.run(`UPDATE invoices SET discount = ?, discount_note = ? WHERE id = ?`, [discountAmount, discountNote, id]);

            // 3. Record in expenses table
            const description = `Kompensasi Tagihan ${invoice.invoice_number}${discountNote ? ': ' + discountNote : ''}`;
            const expenseDate = localDate(new Date());
            
            console.log(`[FINANCE] Creating expense record: ${description}`);
            const expenseSql = `INSERT INTO expenses (description, amount, category, expense_date, payment_method, notes) 
                                VALUES (?, ?, ?, ?, ?, ?)`;
            const expenseResult = await db.run(expenseSql, [description, discountAmount, 'Kompensasi', expenseDate, 'Adjustment', discountNote]);
            const expenseId = expenseResult.lastID;
            console.log(`[FINANCE] Expense created with ID: ${expenseId}`);

            // 4. Record in transactions table (Cash Book)
            console.log(`[FINANCE] Recording transaction in Cash Book...`);
            const transactionSql = `INSERT INTO transactions 
                                    (type, category, amount, payment_method, admin_id, status, timestamp, expense_id, invoice_id, customer_id, notes)
                                    VALUES ('Expense', 'Kompensasi', ?, 'Adjustment', ?, 'Verified', (datetime('now', '+7 hours')), ?, ?, ?, ?)`;
            await db.run(transactionSql, [
                discountAmount, 
                adminId, 
                expenseId,
                id,
                invoice.customer_id,
                description
            ]);

            const newInvoice = await db.get('SELECT * FROM invoices WHERE id = ?', [id]);
            
            // Log audit
            console.log(`[FINANCE] Logging audit trail...`);
            await this.logAudit('Apply Discount', 'invoices', id, adminId, invoice, newInvoice);

            console.log(`[FINANCE] Discount applied successfully!`);
            return { id, discount: discountAmount, discount_note: discountNote };
        });
        
        return result;
    }

    async getCompensations() {
        const sql = `
            SELECT i.*, c.name as customer_name, c.username as customer_username
            FROM invoices i
            JOIN customers c ON i.customer_id = c.id
            WHERE i.discount > 0
            ORDER BY i.created_at DESC
        `;
        return await dbService.dbAll(sql);
    }

    // --- TRANSACTIONS & COLLECTORS ---
    async recordTransaction(transactionData) {
        const { invoice_id, type, category, amount, payment_method, collector_id, admin_id, status, payment_id, notes } = transactionData;
        
        const sql = `INSERT INTO transactions 
                     (invoice_id, type, category, amount, payment_method, collector_id, admin_id, status, payment_id, income_id, notes)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
                     
        const result = await dbService.dbRun(sql, [
            invoice_id || null, 
            type, 
            category, 
            amount, 
            payment_method, 
            collector_id || null, 
            admin_id || null, 
            status || 'Verified',
            payment_id || null,
            payment_id || null, // Map to income_id as well for compatibility
            notes || null
        ]);
        
        return { id: result.lastID, ...transactionData };
    }

    async updateCollectorTransaction(trxId, data, adminId) {
        // Fetch old for audit
        const oldTrx = await dbService.dbGet('SELECT * FROM transactions WHERE id = ?', [trxId]);
        if (!oldTrx) throw new Error('Transaction not found');

        const { amount, date } = data;
        
        let sql = `UPDATE transactions SET amount = ?`;
        const params = [amount];

        if (date) {
            sql += `, timestamp = ?`;
            params.push(date);
        }

        sql += ` WHERE id = ?`;
        params.push(trxId);

        await dbService.dbRun(sql, params);

        // Update collector_payments if amount changed and there is commission rate?
        // Actually, let's just update the amount in transaction and collector_payment appropriately.
        if (data.commission_amount !== undefined) {
             await dbService.dbRun(
                `UPDATE collector_payments SET commission_amount = ? WHERE invoice_id = ? AND collector_id = ?`,
                [data.commission_amount, oldTrx.invoice_id, oldTrx.collector_id]
             );
        }

        const newTrx = await dbService.dbGet('SELECT * FROM transactions WHERE id = ?', [trxId]);
        await this.logAudit('Edit', 'transactions', trxId, adminId, oldTrx, newTrx);

        return newTrx;
    }

    async deleteCollectorTransaction(trxId, adminId) {
        const oldTrx = await dbService.dbGet('SELECT * FROM transactions WHERE id = ?', [trxId]);
        if (!oldTrx) throw new Error('Transaction not found');

        // Execute Cascading deletes for related child data
        try {
            await dbService.dbRun('DELETE FROM transactions WHERE id = ?', [trxId]);
            await dbService.dbRun('DELETE FROM collector_payments WHERE invoice_id = ? AND collector_id = ?', [oldTrx.invoice_id, oldTrx.collector_id]);
            
            // Should we revert invoice to unpaid?
            await dbService.dbRun('UPDATE invoices SET status = ? WHERE id = ?', ['unpaid', oldTrx.invoice_id]);
        } catch (cascadeError) {
            logger.error(`[FINANCE] Warning: Failed cascade delete for transaction ${trxId}: ${cascadeError.message}`);
        }

        await this.logAudit('Delete', 'transactions', trxId, adminId, oldTrx, null);
        return oldTrx;
    }
    
    async getPendingCollectorSetoran() {
        const sql = `SELECT t.collector_id, c.name, COUNT(t.id) as trx_count, 
                            SUM(t.amount) as gross_amount,
                            SUM(COALESCE(cp.commission_amount, 0)) as total_commission,
                            SUM(t.amount) - SUM(COALESCE(cp.commission_amount, 0)) as total_amount
                     FROM transactions t
                     LEFT JOIN collectors c ON t.collector_id = c.id
                     LEFT JOIN collector_payments cp ON t.invoice_id = cp.invoice_id AND t.collector_id = cp.collector_id
                     WHERE t.status = 'Pending Setoran' AND t.collector_id IS NOT NULL
                     GROUP BY t.collector_id, c.name`;
        return await dbService.dbAll(sql);
    }

    async getCollectorCollectedInvoices(filters = {}) {
        let sql = `
            SELECT t.*, 
                   i.invoice_number, 
                   c.name as collector_name, 
                   COALESCE(u.name, u.username) as customer_name,
                   cp.commission_amount
            FROM transactions t
            LEFT JOIN invoices i ON t.invoice_id = i.id
            LEFT JOIN customers u ON i.customer_id = u.id
            LEFT JOIN collectors c ON t.collector_id = c.id
            LEFT JOIN collector_payments cp ON t.invoice_id = cp.invoice_id AND t.collector_id = cp.collector_id
            WHERE t.collector_id IS NOT NULL
        `;
        const params = [];

        if (filters.collectorId) {
            sql += ` AND t.collector_id = ?`;
            params.push(filters.collectorId);
        }
        if (filters.startDate) {
            sql += ` AND date(t.timestamp) >= date(?)`;
            params.push(filters.startDate);
        }
        if (filters.endDate) {
            sql += ` AND date(t.timestamp) <= date(?)`;
            params.push(filters.endDate);
        }
        if (filters.status) {
            sql += ` AND t.status = ?`;
            params.push(filters.status);
        }

        sql += ` GROUP BY t.id ORDER BY t.timestamp DESC`;
        return await dbService.dbAll(sql, params);
    }

    /**
     * Optimized Paginated Collector Reports for DataTables Server-Side
     */
    async getCollectorReportsPaginated(params) {
        const { start, length, search, order, filters } = params;
        
        let whereClause = "WHERE t.type = 'Income' AND t.collector_id IS NOT NULL";
        const queryParams = [];

        // Filters
        if (filters) {
            if (filters.collectorId) {
                whereClause += " AND t.collector_id = ?";
                queryParams.push(filters.collectorId);
            }
            if (filters.startDate) {
                whereClause += " AND date(t.timestamp) >= date(?)";
                queryParams.push(filters.startDate);
            }
            if (filters.endDate) {
                whereClause += " AND date(t.timestamp) <= date(?)";
                queryParams.push(filters.endDate);
            }
            if (filters.status) {
                whereClause += " AND t.status = ?";
                queryParams.push(filters.status);
            }
        }

        // Search
        if (search && search.trim() !== '') {
            const searchTerm = `%${search.trim().toLowerCase()}%`;
            whereClause += " AND (LOWER(i.invoice_number) LIKE ? OR LOWER(u.name) LIKE ? OR LOWER(u.username) LIKE ? OR LOWER(c.name) LIKE ?)";
            queryParams.push(searchTerm, searchTerm, searchTerm, searchTerm);
        }

        // Count Total (Filtered)
        const countSql = `
            SELECT COUNT(DISTINCT t.id) as count 
            FROM transactions t
            LEFT JOIN invoices i ON t.invoice_id = i.id
            LEFT JOIN customers u ON i.customer_id = u.id
            LEFT JOIN collectors c ON t.collector_id = c.id
            ${whereClause}
        `;
        const totalFiltered = await dbService.dbGet(countSql, queryParams);

        // Sorting
        let orderBy = "t.timestamp DESC";
        if (order && order.length > 0) {
            const columns = ['t.timestamp', 'u.name', 'i.invoice_number', 'c.name', 't.amount', 'cp.commission_amount', 't.status'];
            const colIdx = parseInt(order[0].column, 10);
            const colDir = String(order[0].dir || '').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
            if (columns[colIdx]) {
                orderBy = `${columns[colIdx]} ${colDir}`;
            }
        }

        // Fetch Data
        let dataSql = `
            SELECT t.*, 
                   i.invoice_number, 
                   c.name as collector_name, 
                   COALESCE(u.name, u.username) as customer_name,
                   cp.commission_amount
            FROM transactions t
            LEFT JOIN invoices i ON t.invoice_id = i.id
            LEFT JOIN customers u ON i.customer_id = u.id
            LEFT JOIN collectors c ON t.collector_id = c.id
            LEFT JOIN collector_payments cp ON (t.invoice_id = cp.invoice_id AND t.collector_id = cp.collector_id)
            ${whereClause}
            GROUP BY t.id
            ORDER BY ${orderBy}
        `;

        const dataParams = [...queryParams];
        if (length !== -1) {
            dataSql += ` LIMIT ? OFFSET ?`;
            dataParams.push(length, start);
        }

        try {
            // Summary Stats (Filtered)
            // Use a subquery to avoid double-counting from JOINs, then SUM the result
            const summarySql = `
                SELECT 
                    SUM(sub.t_amount) as total_amount,
                    SUM(sub.t_commission) as total_commission
                FROM (
                    SELECT t.amount as t_amount, COALESCE(cp.commission_amount, 0) as t_commission
                    FROM transactions t
                    LEFT JOIN invoices i ON t.invoice_id = i.id
                    LEFT JOIN customers u ON i.customer_id = u.id
                    LEFT JOIN collectors c ON t.collector_id = c.id
                    LEFT JOIN collector_payments cp ON (t.invoice_id = cp.invoice_id AND t.collector_id = cp.collector_id)
                    ${whereClause}
                    GROUP BY t.id
                ) sub
            `;
            
            // Chart Data (Aggregated by Day) - using subquery to prevent duplicate rows
            const chartSql = `
                SELECT 
                    sub.day,
                    SUM(sub.t_amount) as total_amount,
                    SUM(sub.t_commission) as total_commission
                FROM (
                    SELECT 
                        date(t.timestamp) as day,
                        t.amount as t_amount,
                        COALESCE(cp.commission_amount, 0) as t_commission
                    FROM transactions t
                    LEFT JOIN invoices i ON t.invoice_id = i.id
                    LEFT JOIN customers u ON i.customer_id = u.id
                    LEFT JOIN collectors c ON t.collector_id = c.id
                    LEFT JOIN collector_payments cp ON (t.invoice_id = cp.invoice_id AND t.collector_id = cp.collector_id)
                    ${whereClause}
                    GROUP BY t.id
                ) sub
                GROUP BY sub.day
                ORDER BY sub.day ASC
            `;

            // Count Total Records (Unfiltered)
            const totalRecordsSql = "SELECT COUNT(*) as count FROM transactions t WHERE t.type = 'Income' AND t.collector_id IS NOT NULL";
            const totalRecords = await dbService.dbGet(totalRecordsSql);

            // Fetch Data, Summary, and Chart in Parallel for Performance
            const [rows, summary, chartRows] = await Promise.all([
                dbService.dbAll(dataSql, dataParams),
                dbService.dbGet(summarySql, queryParams),
                dbService.dbAll(chartSql, queryParams)
            ]);

            return {
                draw: params.draw,
                recordsTotal: totalRecords ? totalRecords.count : 0,
                recordsFiltered: totalFiltered.count,
                data: rows,
                summary: {
                    totalAmount: Number(summary?.total_amount || 0),
                    totalCommission: Number(summary?.total_commission || 0),
                    totalNet: Number(summary?.total_amount || 0) - Number(summary?.total_commission || 0),
                    chartData: (chartRows || []).map(r => ({
                        day: r.day,
                        amount: Number(r.total_amount || 0),
                        commission: Number(r.total_commission || 0)
                    }))
                }
            };
        } catch (error) {
            console.error('[FINANCE SERVICE] getCollectorReportsPaginated Error:', error);
            console.error('[DEBUG] Params:', { queryParams, dataParams });
            return {
                draw: params.draw,
                recordsTotal: 0,
                recordsFiltered: 0,
                data: [],
                error: error.message
            };
        }
    }

    async getCollectorPendingTransactions(collectorId) {
        const sql = `SELECT t.*, i.invoice_number 
                     FROM transactions t
                     LEFT JOIN invoices i ON t.invoice_id = i.id
                     WHERE t.collector_id = ? AND t.status = 'Pending Setoran'`;
        return await dbService.dbAll(sql, [collectorId]);
    }

    async verifyCollectorSetoran(collectorId, adminId) {
        const sql = `UPDATE transactions 
                     SET status = 'Verified', admin_id = ? 
                     WHERE collector_id = ? AND status = 'Pending Setoran'`;
        const result = await dbService.dbRun(sql, [adminId, collectorId]);
        return result.changes;
    }

    async getMainCashBook(filters = {}) {
        let sql = `SELECT * FROM transactions t WHERE t.status = 'Verified'`;
        const params = [];

        if (filters.startDate) {
            sql += ` AND date(t.timestamp) >= date(?)`;
            params.push(filters.startDate);
        }
        if (filters.endDate) {
            sql += ` AND date(t.timestamp) <= date(?)`;
            params.push(filters.endDate);
        }
        if (filters.category) {
            sql += ` AND t.category = ?`;
            params.push(filters.category);
        }
        if (filters.type) {
            sql += ` AND t.type = ?`;
            params.push(filters.type);
        }

        sql += ` ORDER BY t.timestamp DESC`;
        return await dbService.dbAll(sql, params);
    }

    async getAllTransactionsDetailed(filters = {}) {
        let sql = `
            SELECT 
                t.*, 
                COALESCE(i.invoice_number, 'INV-' || t.invoice_id) as invoice_number, 
                c.name as customer_name,
                col.name as collector_name,
                'Admin' as admin_name
            FROM transactions t
            LEFT JOIN invoices i ON t.invoice_id = i.id
            LEFT JOIN customers c ON i.customer_id = c.id
            LEFT JOIN collectors col ON t.collector_id = col.id
            WHERE 1=1
        `;
        const params = [];

        if (filters.startDate) {
            sql += ` AND date(t.timestamp) >= date(?)`;
            params.push(filters.startDate);
        }
        if (filters.endDate) {
            sql += ` AND date(t.timestamp) <= date(?)`;
            params.push(filters.endDate);
        }
        if (filters.category) {
            sql += ` AND t.category = ?`;
            params.push(filters.category);
        }
        if (filters.status) {
            sql += ` AND t.status = ?`;
            params.push(filters.status);
        } else {
            // Default: show Verified and Pending Setoran
            sql += ` AND t.status IN ('Verified', 'Pending Setoran')`;
        }
        sql += ` ORDER BY t.timestamp DESC`;
        return await dbService.dbAll(sql, params);
    }

    async getTransactionById(id) {
        const sql = `
            SELECT t.*, 
                   i.invoice_number,
                   c.name as customer_name,
                   col.name as collector_name
            FROM transactions t
            LEFT JOIN invoices i ON t.invoice_id = i.id
            LEFT JOIN customers c ON i.customer_id = c.id
            LEFT JOIN collectors col ON t.collector_id = col.id
            WHERE t.id = ?
        `;
        return await dbService.dbGet(sql, [id]);
    }

    async updateGeneralTransaction(id, data, adminId) {
        const oldTrx = await dbService.dbGet('SELECT * FROM transactions WHERE id = ?', [id]);
        if (!oldTrx) throw new Error('Transaksi tidak ditemukan');

        return await dbService.dbTransaction(async (db) => {
            const { amount, category, payment_method, timestamp, notes } = data;

            // 1. Update the transaction itself
            const updateTrxSql = `UPDATE transactions 
                                 SET amount = ?, category = ?, payment_method = ?, timestamp = ?, notes = ?
                                 WHERE id = ?`;
            await db.run(updateTrxSql, [amount, category, payment_method, timestamp, notes, id]);

            // 2. Sync with linked tables based on type
            if (oldTrx.type === 'Expense' && oldTrx.expense_id) {
                await db.run(
                    `UPDATE expenses SET amount = ?, category = ?, description = ?, expense_date = ?, payment_method = ? WHERE id = ?`,
                    [amount, category, notes || category, timestamp.split(' ')[0], payment_method, oldTrx.expense_id]
                );
            } else if (oldTrx.type === 'Income' && oldTrx.income_id) {
                await db.run(
                    `UPDATE other_incomes SET amount = ?, category = ?, description = ?, income_date = ?, payment_method = ? WHERE id = ?`,
                    [amount, category, notes || category, timestamp.split(' ')[0], payment_method, oldTrx.income_id]
                );
            } else if (oldTrx.invoice_id) {
                // If it's an invoice payment, we only update the transaction record. 
                // Updating the invoice amount from here might be dangerous as it's linked to package price.
                // But we can update the payment_date if it matches.
                await db.run(
                    `UPDATE invoices SET payment_date = ?, payment_method = ? WHERE id = ?`,
                    [timestamp, payment_method, oldTrx.invoice_id]
                );
            }

            const newTrx = await db.get('SELECT * FROM transactions WHERE id = ?', [id]);
            await this.logAudit('Edit', 'transactions', id, adminId, oldTrx, newTrx);
            return newTrx;
        });
    }

    async deleteGeneralTransaction(id, adminId) {
        const oldTrx = await dbService.dbGet('SELECT * FROM transactions WHERE id = ?', [id]);
        if (!oldTrx) throw new Error('Transaksi tidak ditemukan');

        return await dbService.dbTransaction(async (db) => {
            // 1. Revert or clean up linked records
            if (oldTrx.invoice_id) {
                // Revert invoice to unpaid
                await db.run(`UPDATE invoices SET status = 'unpaid', payment_date = NULL WHERE id = ?`, [oldTrx.invoice_id]);
                
                // Cleanup related payments or gateway records
                await db.run(`DELETE FROM payments WHERE invoice_id = ?`, [oldTrx.invoice_id]);
                await db.run(`DELETE FROM collector_payments WHERE invoice_id = ?`, [oldTrx.invoice_id]);
            }
            
            if (oldTrx.expense_id) {
                await db.run(`DELETE FROM expenses WHERE id = ?`, [oldTrx.expense_id]);
            }
            
            if (oldTrx.income_id) {
                await db.run(`DELETE FROM other_incomes WHERE id = ?`, [oldTrx.income_id]);
            }

            // 2. Delete the transaction
            await db.run(`DELETE FROM transactions WHERE id = ?`, [id]);

            await this.logAudit('Delete', 'transactions', id, adminId, oldTrx, null);
            return oldTrx;
        });
    }

    // --- EXPENSES CRUD (Synchronized with Transactions) ---
    async getExpenses(filters = {}) {
        let sql = `SELECT * FROM expenses WHERE 1=1`;
        const params = [];

        if (filters.start_date) {
            sql += ` AND date(expense_date) >= date(?)`;
            params.push(filters.start_date);
        }
        if (filters.end_date) {
            sql += ` AND date(expense_date) <= date(?)`;
            params.push(filters.end_date);
        }
        if (filters.category) {
            sql += ` AND category = ?`;
            params.push(filters.category);
        }
        if (filters.purchase_source) {
            if (filters.purchase_source === 'Offline / Cash' || filters.purchase_source === 'Manual / Offline') {
                sql += ` AND (purchase_source = 'Manual / Offline' OR purchase_source = 'Offline / Cash' OR purchase_source = 'Offline' OR purchase_source IS NULL)`;
            } else {
                sql += ` AND purchase_source = ?`;
                params.push(filters.purchase_source);
            }
        }
        if (filters.payment_method) {
            sql += ` AND payment_method = ?`;
            params.push(filters.payment_method);
        }
        if (filters.has_proof === 'yes') {
            sql += ` AND proof_of_purchase IS NOT NULL AND proof_of_purchase != ''`;
        } else if (filters.has_proof === 'no') {
            sql += ` AND (proof_of_purchase IS NULL OR proof_of_purchase = '')`;
        }
        if (filters.collector_commission) {
            if (filters.collector_commission === 'exclude') {
                sql += ` AND (description NOT LIKE 'Komisi Kolektor%' AND description NOT LIKE 'Komisi Collector%')`;
            } else if (filters.collector_commission === 'all_commission') {
                sql += ` AND (description LIKE 'Komisi Kolektor%' OR description LIKE 'Komisi Collector%')`;
            } else if (filters.collector_commission.startsWith('collector:')) {
                const collectorName = filters.collector_commission.replace('collector:', '').trim();
                sql += ` AND (description LIKE ? OR notes LIKE ?)`;
                params.push(`Komisi Kolektor - ${collectorName}%`, `%via ${collectorName}%`);
            }
        }
        if (filters.q) {
            sql += ` AND (description LIKE ? OR notes LIKE ?)`;
            params.push(`%${filters.q}%`, `%${filters.q}%`);
        }

        sql += ` ORDER BY expense_date DESC`;
        return await dbService.dbAll(sql, params);
    }

    async getExpensesPaginated(params) {
        const { start, length, search, order, filters } = params;

        let whereClause = 'WHERE 1=1';
        const queryParams = [];

        // Date and filter options
        if (filters) {
            if (filters.start_date) {
                whereClause += ` AND date(expense_date) >= date(?)`;
                queryParams.push(filters.start_date);
            }
            if (filters.end_date) {
                whereClause += ` AND date(expense_date) <= date(?)`;
                queryParams.push(filters.end_date);
            }
            if (filters.category) {
                whereClause += ` AND category = ?`;
                queryParams.push(filters.category);
            }
            if (filters.purchase_source) {
                if (filters.purchase_source === 'Offline / Cash' || filters.purchase_source === 'Manual / Offline') {
                    whereClause += ` AND (purchase_source = 'Manual / Offline' OR purchase_source = 'Offline / Cash' OR purchase_source = 'Offline' OR purchase_source IS NULL)`;
                } else {
                    whereClause += ` AND purchase_source = ?`;
                    queryParams.push(filters.purchase_source);
                }
            }
            if (filters.payment_method) {
                whereClause += ` AND payment_method = ?`;
                queryParams.push(filters.payment_method);
            }
            if (filters.has_proof === 'yes') {
                whereClause += ` AND proof_of_purchase IS NOT NULL AND proof_of_purchase != ''`;
            } else if (filters.has_proof === 'no') {
                whereClause += ` AND (proof_of_purchase IS NULL OR proof_of_purchase = '')`;
            }
            if (filters.collector_commission) {
                if (filters.collector_commission === 'exclude') {
                    whereClause += ` AND (description NOT LIKE 'Komisi Kolektor%' AND description NOT LIKE 'Komisi Collector%')`;
                } else if (filters.collector_commission === 'all_commission') {
                    whereClause += ` AND (description LIKE 'Komisi Kolektor%' OR description LIKE 'Komisi Collector%')`;
                } else if (filters.collector_commission.startsWith('collector:')) {
                    const collectorName = filters.collector_commission.replace('collector:', '').trim();
                    whereClause += ` AND (description LIKE ? OR notes LIKE ?)`;
                    queryParams.push(`Komisi Kolektor - ${collectorName}%`, `%via ${collectorName}%`);
                }
            }
        }

        // Search logic
        let searchVal = '';
        if (typeof search === 'string') {
            searchVal = search.trim().toLowerCase();
        } else if (search && typeof search.value === 'string') {
            searchVal = search.value.trim().toLowerCase();
        } else if (params['search[value]']) {
            searchVal = params['search[value]'].trim().toLowerCase();
        }

        if (searchVal) {
            whereClause += " AND (LOWER(description) LIKE ? OR LOWER(notes) LIKE ? OR LOWER(category) LIKE ? OR LOWER(payment_method) LIKE ? OR LOWER(purchase_source) LIKE ?)";
            const searchTerm = `%${searchVal}%`;
            queryParams.push(searchTerm, searchTerm, searchTerm, searchTerm, searchTerm);
        }

        // Sorting
        let orderBy = "expense_date DESC, id DESC";
        let orderColumnIdx = null;
        let orderDir = 'desc';

        if (order && order.length > 0 && order[0]) {
            orderColumnIdx = parseInt(order[0].column);
            orderDir = order[0].dir || 'desc';
        } else if (params['order[0][column]'] !== undefined) {
            orderColumnIdx = parseInt(params['order[0][column]']);
            orderDir = params['order[0][dir]'] || 'desc';
        }

        if (orderColumnIdx !== null && !isNaN(orderColumnIdx)) {
            // 0: Checkbox, 1: Tanggal, 2: Deskripsi, 3: Kategori, 4: Sumber, 5: Metode, 6: Jumlah
            const sortColumns = [null, 'expense_date', 'description', 'category', 'purchase_source', 'payment_method', 'amount'];
            const colName = sortColumns[orderColumnIdx];
            const safeDir = String(orderDir || '').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
            if (colName) {
                orderBy = `${colName} ${safeDir}, id DESC`;
            }
        }

        // Count Filtered
        const countSql = `SELECT COUNT(*) as count FROM expenses ${whereClause}`;

        // Fetch paginated data
        let dataSql = `SELECT * FROM expenses ${whereClause} ORDER BY ${orderBy}`;
        const dataParams = [...queryParams];

        if (length !== -1 && length !== undefined) {
            dataSql += ` LIMIT ? OFFSET ?`;
            dataParams.push(parseInt(length), parseInt(start));
        }

        // Summary Calculations for Filtered Data
        const summarySql = `
            SELECT 
                COALESCE(SUM(amount), 0) as total_amount,
                COALESCE(SUM(CASE WHEN LOWER(payment_method) LIKE '%cash%' OR LOWER(payment_method) LIKE '%tunai%' THEN amount ELSE 0 END), 0) as cash_amount,
                COALESCE(SUM(CASE WHEN LOWER(payment_method) LIKE '%transfer%' THEN amount ELSE 0 END), 0) as transfer_amount,
                COALESCE(SUM(CASE WHEN LOWER(payment_method) NOT LIKE '%cash%' AND LOWER(payment_method) NOT LIKE '%tunai%' AND LOWER(payment_method) NOT LIKE '%transfer%' THEN amount ELSE 0 END), 0) as other_amount,
                COUNT(CASE WHEN proof_of_purchase IS NOT NULL AND proof_of_purchase != '' THEN 1 END) as with_proof_count,
                COUNT(CASE WHEN proof_of_purchase IS NULL OR proof_of_purchase = '' THEN 1 END) as without_proof_count,
                COALESCE(SUM(CASE WHEN description LIKE 'Komisi Kolektor%' OR description LIKE 'Komisi Collector%' THEN amount ELSE 0 END), 0) as commission_amount
            FROM expenses ${whereClause}
        `;

        const chartSql = `
            SELECT 
                date(expense_date) as day,
                SUM(amount) as total_amount
            FROM expenses ${whereClause}
            GROUP BY date(expense_date)
            ORDER BY date(expense_date) ASC
        `;

        const [data, totalFiltered, summaryRes, chartRows, total] = await Promise.all([
            dbService.dbAll(dataSql, dataParams),
            dbService.dbGet(countSql, queryParams),
            dbService.dbGet(summarySql, queryParams),
            dbService.dbAll(chartSql, queryParams),
            dbService.dbGet("SELECT COUNT(*) as count FROM expenses")
        ]);

        return {
            success: true,
            draw: parseInt(params.draw) || 1,
            recordsTotal: total ? total.count : 0,
            recordsFiltered: totalFiltered ? totalFiltered.count : 0,
            data: data,
            summary: {
                totalAmount: Number(summaryRes?.total_amount || 0),
                commissionTotal: Number(summaryRes?.commission_amount || 0),
                cashTotal: Number(summaryRes?.cash_amount || 0),
                transferTotal: Number(summaryRes?.transfer_amount || 0),
                otherTotal: Number(summaryRes?.other_amount || 0),
                withProofCount: Number(summaryRes?.with_proof_count || 0),
                withoutProofCount: Number(summaryRes?.without_proof_count || 0),
                chartData: (chartRows || []).map(r => ({
                    day: r.day,
                    amount: Number(r.total_amount || 0)
                }))
            }
        };
    }

    async addExpense(expenseData, adminId) {
        const { description, amount, category, expense_date, payment_method, notes, proof_of_purchase, purchase_source } = expenseData;

        return await dbService.dbTransaction(async (db) => {
            // 1. Insert into expenses table
            const expenseSql = `INSERT INTO expenses (description, amount, category, expense_date, payment_method, notes, proof_of_purchase, purchase_source) 
                                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
            const expenseResult = await db.run(expenseSql, [description, amount, category, expense_date, payment_method, notes, proof_of_purchase, purchase_source]);
            const expenseId = expenseResult.lastID;

            // 2. Insert into transactions table (Cash Book)
            const transactionSql = `INSERT INTO transactions 
                                    (type, category, amount, payment_method, admin_id, status, timestamp, expense_id, notes)
                                    VALUES ('Expense', ?, ?, ?, ?, 'Verified', ?, ?, ?)`;
            await db.run(transactionSql, [
                category, 
                amount, 
                payment_method || 'Cash', 
                adminId, 
                expense_date + ' ' + new Date().toTimeString().split(' ')[0],
                expenseId,
                description + (notes ? ` (${notes})` : '')
            ]);

            return { id: expenseId, ...expenseData };
        });
    }

    async updateExpense(id, expenseData, adminId) {
        const { description, amount, category, expense_date, payment_method, notes, proof_of_purchase, purchase_source } = expenseData;
        
        // Fetch old for audit
        const oldExpense = await dbService.dbGet('SELECT * FROM expenses WHERE id = ?', [id]);
        if (!oldExpense) throw new Error('Expense not found');

        return await dbService.dbTransaction(async (db) => {
            // 1. Update expenses table
            let expenseSql = `UPDATE expenses SET description = ?, amount = ?, category = ?, expense_date = ?, 
                                payment_method = ?, notes = ?, purchase_source = ?`;
            const params = [description, amount, category, expense_date, payment_method, notes, purchase_source];

            if (proof_of_purchase !== undefined) {
                expenseSql += `, proof_of_purchase = ?`;
                params.push(proof_of_purchase);
            }

            expenseSql += `, updated_at = (datetime('now', '+7 hours')) WHERE id = ?`;
            params.push(id);

            await db.run(expenseSql, params);

            // 2. Update linked transaction
            const transactionSql = `UPDATE transactions 
                                    SET category = ?, amount = ?, payment_method = ?, timestamp = ?, notes = ?
                                    WHERE expense_id = ?`;
            await db.run(transactionSql, [
                category, 
                amount, 
                payment_method || 'Cash', 
                expense_date + ' ' + new Date().toTimeString().split(' ')[0],
                description + (notes ? ` (${notes})` : ''),
                id
            ]);

            const newExpense = await db.get('SELECT * FROM expenses WHERE id = ?', [id]);
            
            // Audit Log
            await this.logAudit('Edit', 'expenses', id, adminId, oldExpense, newExpense);

            return newExpense;
        });
    }

    async deleteExpense(id, adminId) {
        const oldExpense = await dbService.dbGet('SELECT * FROM expenses WHERE id = ?', [id]);
        if (!oldExpense) throw new Error('Expense not found');

        return await dbService.dbTransaction(async (db) => {
            // 1. Delete from transactions first (linked by expense_id)
            await db.run('DELETE FROM transactions WHERE expense_id = ?', [id]);

            // 2. Delete from expenses table
            await db.run('DELETE FROM expenses WHERE id = ?', [id]);

            // Audit Log
            await this.logAudit('Delete', 'expenses', id, adminId, oldExpense, null);

            return oldExpense;
        });
    }

    async bulkDeleteExpenses(ids, adminId) {
        if (!ids || !ids.length) return 0;

        return await dbService.dbTransaction(async (db) => {
            let totalDeleted = 0;
            for (const id of ids) {
                const oldExpense = await db.get('SELECT * FROM expenses WHERE id = ?', [id]);
                if (oldExpense) {
                    // 1. Delete from transactions first
                    await db.run('DELETE FROM transactions WHERE expense_id = ?', [id]);
                    // 2. Delete from expenses table
                    await db.run('DELETE FROM expenses WHERE id = ?', [id]);
                    
                    // Audit Log
                    if (adminId) {
                        await this.logAudit('Bulk Delete', 'expenses', id, adminId, oldExpense, null);
                    }
                    totalDeleted++;
                }
            }
            return totalDeleted;
        });
    }

    // --- OTHER INCOME CRUD (Synchronized with Transactions) ---
    async getOtherIncomes(filters = {}) {
        let sql = `SELECT * FROM other_incomes WHERE 1=1`;
        const params = [];

        if (filters.start_date) {
            sql += ` AND date(income_date) >= date(?)`;
            params.push(filters.start_date);
        }
        if (filters.end_date) {
            sql += ` AND date(income_date) <= date(?)`;
            params.push(filters.end_date);
        }
        if (filters.category) {
            sql += ` AND category = ?`;
            params.push(filters.category);
        }
        if (filters.q) {
            sql += ` AND (description LIKE ? OR notes LIKE ?)`;
            params.push(`%${filters.q}%`, `%${filters.q}%`);
        }

        sql += ` ORDER BY income_date DESC`;
        return await dbService.dbAll(sql, params);
    }

    async addOtherIncome(incomeData, adminId) {
        const { description, amount, category, income_date, payment_method, notes } = incomeData;

        return await dbService.dbTransaction(async (db) => {
            // 1. Insert into other_incomes table
            const incomeSql = `INSERT INTO other_incomes (description, amount, category, income_date, payment_method, notes) 
                                 VALUES (?, ?, ?, ?, ?, ?)`;
            const incomeResult = await db.run(incomeSql, [description, amount, category, income_date, payment_method, notes]);
            const incomeId = incomeResult.lastID;

            // 2. Insert into transactions table (Cash Book)
            const transactionSql = `INSERT INTO transactions 
                                     (type, category, amount, payment_method, admin_id, status, timestamp, income_id, notes)
                                     VALUES ('Income', ?, ?, ?, ?, 'Verified', ?, ?, ?)`;
            await db.run(transactionSql, [
                category || 'Pemasukan Lain', 
                amount, 
                payment_method || 'Cash', 
                adminId, 
                income_date + ' ' + new Date().toTimeString().split(' ')[0],
                incomeId,
                description + (notes ? ` (${notes})` : '')
            ]);

            return { id: incomeId, ...incomeData };
        });
    }

    async updateOtherIncome(id, incomeData, adminId) {
        const { description, amount, category, income_date, payment_method, notes } = incomeData;
        
        // Fetch old for audit
        const oldIncome = await dbService.dbGet('SELECT * FROM other_incomes WHERE id = ?', [id]);
        if (!oldIncome) throw new Error('Other income not found');

        return await dbService.dbTransaction(async (db) => {
            // 1. Update other_incomes table
            const incomeSql = `UPDATE other_incomes SET description = ?, amount = ?, category = ?, income_date = ?, 
                                 payment_method = ?, notes = ?, updated_at = (datetime('now', '+7 hours')) WHERE id = ?`;
            await db.run(incomeSql, [description, amount, category, income_date, payment_method, notes, id]);

            // 2. Update linked transaction
            const transactionSql = `UPDATE transactions 
                                     SET category = ?, amount = ?, payment_method = ?, timestamp = ?, notes = ?
                                     WHERE income_id = ?`;
            await db.run(transactionSql, [
                category || 'Pemasukan Lain', 
                amount, 
                payment_method || 'Cash', 
                income_date + ' ' + new Date().toTimeString().split(' ')[0],
                description + (notes ? ` (${notes})` : ''),
                id
            ]);

            const newIncome = await db.get('SELECT * FROM other_incomes WHERE id = ?', [id]);
            
            // Audit Log
            await this.logAudit('Edit', 'other_incomes', id, adminId, oldIncome, newIncome);

            return newIncome;
        });
    }

    async deleteOtherIncome(id, adminId) {
        const oldIncome = await dbService.dbGet('SELECT * FROM other_incomes WHERE id = ?', [id]);
        if (!oldIncome) throw new Error('Other income not found');

        return await dbService.dbTransaction(async (db) => {
            // 1. Delete from transactions first (linked by income_id)
            await db.run('DELETE FROM transactions WHERE income_id = ?', [id]);

            // 2. Delete from other_incomes table
            await db.run('DELETE FROM other_incomes WHERE id = ?', [id]);

            // Audit Log
            await this.logAudit('Delete', 'other_incomes', id, adminId, oldIncome, null);

            return oldIncome;
        });
    }



    /**
     * Optimized Paginated Invoices for DataTables
     */
    async getInvoicesPaginated(params) {
        const { start, length, search, order, filters } = params;
        console.log('!!! DEBUG [FINANCE] filters:', JSON.stringify(filters));
        
        let whereClause = 'WHERE 1=1';
        const queryParams = [];

        // Dynamic Filtering
        if (filters) {
            if (filters.status) {
                const statusLower = filters.status.toLowerCase();
                if (statusLower === 'belum lunas') {
                    whereClause += " AND (LOWER(i.status) = 'unpaid' OR LOWER(i.status) = 'overdue')";
                } else if (statusLower === 'lunas') {
                    whereClause += " AND LOWER(i.status) = 'paid'";
                } else {
                    whereClause += " AND LOWER(i.status) = ?";
                    queryParams.push(statusLower);
                }
            }
            if (filters.month !== undefined && filters.month !== "") {
                whereClause += " AND strftime('%m', i.due_date) = ?";
                queryParams.push(String(parseInt(filters.month) + 1).padStart(2, '0'));
            }
            if (filters.year) {
                whereClause += " AND strftime('%Y', i.due_date) = ?";
                queryParams.push(filters.year);
            }
            if (filters.area) {
                let areaList = [];
                if (Array.isArray(filters.area)) {
                    areaList = filters.area;
                } else if (typeof filters.area === 'string' && filters.area.trim() !== '') {
                    areaList = filters.area.split(',').map(s => s.trim()).filter(s => s !== '');
                }

                console.log('!!! DEBUG [FINANCE] areaList:', JSON.stringify(areaList));
                if (areaList.length > 0) {
                    const placeholders = areaList.map(() => '?').join(',');
                    whereClause += ` AND ca.name IN (${placeholders})`;
                    queryParams.push(...areaList);
                }
            }
            if (filters.startDate) {
                whereClause += " AND date(i.due_date) >= date(?)";
                queryParams.push(filters.startDate);
            }
            if (filters.endDate) {
                whereClause += " AND date(i.due_date) <= date(?)";
                queryParams.push(filters.endDate);
            }
            if (filters.type) {
                whereClause += " AND i.invoice_type = ?";
                queryParams.push(filters.type);
            }
            if (filters.collectorId) {
                if (filters.collectorId === 'none') {
                    whereClause += " AND i.collector_id IS NULL";
                } else {
                    whereClause += " AND i.collector_id = ?";
                    queryParams.push(filters.collectorId);
                }
            }
            if (filters.period) {
                if (filters.period === 'this_month') {
                    whereClause += " AND strftime('%Y-%m', i.created_at) = strftime('%Y-%m', 'now', '+7 hours')";
                } else if (filters.period === 'last_month') {
                    whereClause += " AND strftime('%Y-%m', i.created_at) = strftime('%Y-%m', 'now', '-1 month', 'localtime')";
                } else if (filters.period === 'tunggakan') {
                    whereClause += " AND LOWER(i.status) = 'unpaid' AND strftime('%Y-%m', i.due_date) < strftime('%Y-%m', 'now', '+7 hours')";
                } else if (filters.period === 'terlambat') {
                    whereClause += " AND LOWER(i.status) = 'unpaid' AND date(i.due_date) < date('now', '+7 hours')";
                } else if (filters.period === 'belum_bayar') {
                    whereClause += " AND LOWER(i.status) = 'unpaid' AND date(i.due_date) >= date('now', '+7 hours')";
                }
            }
            if (filters.confirmStartDate) {
                whereClause += " AND date(i.payment_date) >= date(?)";
                queryParams.push(filters.confirmStartDate);
            }
            if (filters.confirmEndDate) {
                whereClause += " AND date(i.payment_date) <= date(?)";
                queryParams.push(filters.confirmEndDate);
            }
            if (filters.adminId) {
                whereClause += " AND i.confirmed_by = ?";
                queryParams.push(filters.adminId);
            }
            if (filters.customerStatus) {
                const custStatus = filters.customerStatus.toLowerCase();
                if (custStatus === 'aktif' || custStatus === 'active') {
                    whereClause += " AND (LOWER(c.status) = 'active' OR LOWER(c.status) = 'aktif')";
                } else if (custStatus === 'isolir' || custStatus === 'suspended' || custStatus === 'nonaktif') {
                    whereClause += " AND (LOWER(c.status) = 'suspended' OR LOWER(c.status) = 'isolir' OR LOWER(c.status) = 'nonaktif')";
                }
            }
            if (filters.hasArrears === 'yes') {
                whereClause += ` AND i.customer_id IN (
                    SELECT customer_id 
                    FROM invoices 
                    WHERE LOWER(status) IN ('unpaid', 'overdue') 
                    GROUP BY customer_id 
                    HAVING COUNT(*) > 1
                )`;
            }
            if (filters.broadcastStatus) {
                const bStatus = filters.broadcastStatus.toLowerCase();
                if (bStatus === 'sent' || bStatus === 'sudah') {
                    whereClause += " AND i.last_broadcast_at IS NOT NULL AND i.last_broadcast_at != ''";
                } else if (bStatus === 'unsent' || bStatus === 'belum') {
                    whereClause += " AND (i.last_broadcast_at IS NULL OR i.last_broadcast_at = '')";
                }
            }
        }

        // Search logic
        if (search && search.trim() !== '') {
            const searchTerm = `%${search.trim().toLowerCase()}%`;
            whereClause += " AND (LOWER(i.invoice_number) LIKE ? OR LOWER(c.name) LIKE ? OR LOWER(c.username) LIKE ? OR LOWER(i.non_customer_name) LIKE ?)";
            queryParams.push(searchTerm, searchTerm, searchTerm, searchTerm);
        }

        // Count Total (Filtered)
        const countSql = `
            SELECT COUNT(*) as count 
            FROM invoices i
            LEFT JOIN customers c ON i.customer_id = c.id
            LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
            ${whereClause}
        `;
        console.log('!!! DEBUG [FINANCE] countSql:', countSql);
        console.log('!!! DEBUG [FINANCE] queryParams:', JSON.stringify(queryParams));
        const totalFiltered = await dbService.dbGet(countSql, queryParams);

        // Sorting
        let orderBy;
        const hasManualSort = order && order.length > 0 && order[0].column && parseInt(order[0].column) > 0;
        if (hasManualSort) {
            const columns = [
                null, 
                'invoice_number', 
                'customer_name', 
                'coverage_area_name', 
                'amount', 
                'due_date', 
                'last_broadcast_at', 
                'payment_date', 
                'confirmed_admin_name', 
                'status'
            ];
            const colIdx = parseInt(order[0].column, 10);
            const colDir = String(order[0].dir || '').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
            if (columns[colIdx]) {
                const colName = columns[colIdx] === 'customer_name' ? 'c.name' : 
                                columns[colIdx] === 'coverage_area_name' ? 'ca.name' : 
                                columns[colIdx] === 'invoice_number' ? 'i.invoice_number' : 
                                columns[colIdx] === 'confirmed_admin_name' ? 'u_admin.username' :
                                `i.${columns[colIdx]}`;
                orderBy = `${colName} ${colDir}`;
            } else {
                orderBy = "i.created_at DESC";
            }
        } else if (filters && filters.hasArrears === 'yes') {
            // When filtering by arrears, group by customer name so all their invoices appear together
            orderBy = "c.name ASC, i.created_at DESC";
        } else {
            orderBy = "i.created_at DESC";
        }

        // Fetch Data
        let dataSql = `
            SELECT i.*, c.name as customer_name, c.username as customer_username, c.pppoe_username as pppoe_username, c.status as customer_status,
                   ca.name as coverage_area_name, p.name as package_name,
                   col.name as collector_name,
                   u_admin.username as confirmed_admin_name
            FROM invoices i
            LEFT JOIN customers c ON i.customer_id = c.id
            LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
            LEFT JOIN packages p ON i.package_id = p.id
            LEFT JOIN collectors col ON i.collector_id = col.id
            LEFT JOIN admins u_admin ON i.confirmed_by = u_admin.id
            ${whereClause}
            ORDER BY ${orderBy}
        `;
        
        let dataParams = [...queryParams];
        if (length !== -1 && length !== undefined) {
            dataSql += ` LIMIT ? OFFSET ?`;
            dataParams.push(length, start);
        }

        const data = await dbService.dbAll(dataSql, dataParams);

        // Count Total (Unfiltered for info)
        const totalSql = "SELECT COUNT(*) as count FROM invoices";
        const total = await dbService.dbGet(totalSql);

        return {
            draw: params.draw,
            recordsTotal: total.count,
            recordsFiltered: totalFiltered.count,
            data: data
        };
    }

    /**
     * Generate Full Excel Report for Invoices based on filters
     */
    async generateInvoicesExcelReport(params) {
        const { search, filters } = params;
        
        let whereClause = 'WHERE 1=1';
        const queryParams = [];

        // Dynamic Filtering (Same logic as getInvoicesPaginated)
        if (filters) {
            if (filters.status) {
                const statusLower = filters.status.toLowerCase();
                if (statusLower === 'belum lunas') {
                    whereClause += " AND (LOWER(i.status) = 'unpaid' OR LOWER(i.status) = 'overdue')";
                } else if (statusLower === 'lunas') {
                    whereClause += " AND LOWER(i.status) = 'paid'";
                } else {
                    whereClause += " AND LOWER(i.status) = ?";
                    queryParams.push(statusLower);
                }
            }
            if (filters.month !== undefined && filters.month !== "") {
                whereClause += " AND strftime('%m', i.due_date) = ?";
                queryParams.push(String(parseInt(filters.month) + 1).padStart(2, '0'));
            }
            if (filters.year) {
                whereClause += " AND strftime('%Y', i.due_date) = ?";
                queryParams.push(filters.year);
            }
            if (filters.area) {
                let areaList = [];
                if (Array.isArray(filters.area)) {
                    areaList = filters.area;
                } else if (typeof filters.area === 'string' && filters.area.trim() !== '') {
                    areaList = filters.area.split(',').map(s => s.trim()).filter(s => s !== '');
                }
                if (areaList.length > 0) {
                    const placeholders = areaList.map(() => '?').join(',');
                    whereClause += ` AND ca.name IN (${placeholders})`;
                    queryParams.push(...areaList);
                }
            }
            if (filters.startDate) {
                whereClause += " AND date(i.due_date) >= date(?)";
                queryParams.push(filters.startDate);
            }
            if (filters.endDate) {
                whereClause += " AND date(i.due_date) <= date(?)";
                queryParams.push(filters.endDate);
            }
            if (filters.confirmStartDate) {
                whereClause += " AND date(i.payment_date) >= date(?)";
                queryParams.push(filters.confirmStartDate);
            }
            if (filters.confirmEndDate) {
                whereClause += " AND date(i.payment_date) <= date(?)";
                queryParams.push(filters.confirmEndDate);
            }
            if (filters.type) {
                whereClause += " AND i.invoice_type = ?";
                queryParams.push(filters.type);
            }
            if (filters.collectorId) {
                if (filters.collectorId === 'none') {
                    whereClause += " AND i.collector_id IS NULL";
                } else {
                    whereClause += " AND i.collector_id = ?";
                    queryParams.push(filters.collectorId);
                }
            }
            if (filters.customerStatus) {
                const custStatus = filters.customerStatus.toLowerCase();
                if (custStatus === 'aktif' || custStatus === 'active') {
                    whereClause += " AND (LOWER(c.status) = 'active' OR LOWER(c.status) = 'aktif')";
                } else if (custStatus === 'isolir' || custStatus === 'suspended' || custStatus === 'nonaktif') {
                    whereClause += " AND (LOWER(c.status) = 'suspended' OR LOWER(c.status) = 'isolir' OR LOWER(c.status) = 'nonaktif')";
                }
            }
            if (filters.hasArrears === 'yes') {
                whereClause += ` AND i.customer_id IN (
                    SELECT customer_id 
                    FROM invoices 
                    WHERE LOWER(status) IN ('unpaid', 'overdue') 
                    GROUP BY customer_id 
                    HAVING COUNT(*) > 1
                )`;
            }
            if (filters.broadcastStatus) {
                const bStatus = filters.broadcastStatus.toLowerCase();
                if (bStatus === 'sent' || bStatus === 'sudah') {
                    whereClause += " AND i.last_broadcast_at IS NOT NULL AND i.last_broadcast_at != ''";
                } else if (bStatus === 'unsent' || bStatus === 'belum') {
                    whereClause += " AND (i.last_broadcast_at IS NULL OR i.last_broadcast_at = '')";
                }
            }
        }

        // Search logic
        if (search && search.trim() !== '') {
            const searchTerm = `%${search.trim().toLowerCase()}%`;
            whereClause += " AND (LOWER(i.invoice_number) LIKE ? OR LOWER(c.name) LIKE ? OR LOWER(c.username) LIKE ? OR LOWER(i.non_customer_name) LIKE ?)";
            queryParams.push(searchTerm, searchTerm, searchTerm, searchTerm);
        }

        const sql = `
            SELECT i.*, c.name as customer_name, c.username as customer_username,
                   ca.name as coverage_area_name, col.name as collector_name
            FROM invoices i
            LEFT JOIN customers c ON i.customer_id = c.id
            LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
            LEFT JOIN collectors col ON i.collector_id = col.id
            ${whereClause}
            ORDER BY i.created_at DESC
        `;

        const invoices = await dbService.dbAll(sql, queryParams);

        // Generate Excel using ExcelJS
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Laporan Invoice');

        worksheet.columns = [
            { header: 'No', key: 'no', width: 5 },
            { header: 'No. Invoice', key: 'invoice_number', width: 20 },
            { header: 'Pelanggan', key: 'customer_name', width: 30 },
            { header: 'Username', key: 'customer_username', width: 20 },
            { header: 'Area', key: 'coverage_area_name', width: 20 },
            { header: 'Jumlah Tagihan', key: 'amount', width: 15 },
            { header: 'Jatuh Tempo', key: 'due_date', width: 15 },
            { header: 'Tgl Konfirmasi', key: 'payment_date', width: 15 },
            { header: 'Kolektor', key: 'collector_name', width: 20 },
            { header: 'Status', key: 'status', width: 15 }
        ];

        // Style the header
        worksheet.getRow(1).font = { bold: true };
        worksheet.getRow(1).alignment = { vertical: 'middle', horizontal: 'center' };

        let totalAmount = 0;
        invoices.forEach((inv, index) => {
            const amount = parseFloat(inv.amount || 0);
            totalAmount += amount;
            
            let statusText = inv.status;
            if (statusText === 'paid') statusText = 'LUNAS';
            else if (statusText === 'unpaid') statusText = 'BELUM LUNAS';
            else if (statusText === 'overdue') statusText = 'TERLAMBAT';

            worksheet.addRow({
                no: index + 1,
                invoice_number: '#' + inv.invoice_number,
                customer_name: inv.customer_name || inv.non_customer_name || '-',
                customer_username: inv.customer_username || '-',
                coverage_area_name: inv.coverage_area_name || '-',
                amount: amount,
                due_date: inv.due_date ? new Date(inv.due_date).toLocaleDateString('id-ID') : '-',
                payment_date: inv.payment_date ? new Date(inv.payment_date).toLocaleDateString('id-ID') : '-',
                collector_name: inv.collector_name || '-',
                status: statusText.toUpperCase()
            });
        });

        // Add Summary Row
        worksheet.addRow([]);
        const summaryRow = worksheet.addRow({
            coverage_area_name: 'TOTAL',
            amount: totalAmount
        });
        summaryRow.getCell('coverage_area_name').font = { bold: true };
        summaryRow.getCell('amount').font = { bold: true };

        // Number format for amount column
        worksheet.getColumn('amount').numFmt = '#,##0';

        return await workbook.xlsx.writeBuffer();
    }

    /**
     * Generate ZIP archive of Invoices Excel report + Proof of Payments
     */
    async generateInvoicesZipExport(params, res) {
        const ExcelJS = require('exceljs');
        const archiver = require('../utils/archiverCompat');
        const fs = require('fs');
        const path = require('path');

        let whereClause = "WHERE 1=1";
        const queryParams = [];

        const search = params.search;
        const filters = params.filters || {};

        if (filters) {
            if (filters.status) {
                whereClause += " AND LOWER(i.status) = ?";
                queryParams.push(filters.status.toLowerCase());
            }
            if (filters.month) {
                whereClause += " AND CAST(strftime('%m', i.created_at) AS INTEGER) = ?";
                queryParams.push(parseInt(filters.month) + 1);
            }
            if (filters.year) {
                whereClause += " AND strftime('%Y', i.created_at) = ?";
                queryParams.push(filters.year);
            }
            if (filters.area) {
                const areas = filters.area.split(',').map(a => a.trim());
                if (areas.length > 0 && areas[0] !== '') {
                    const placeholders = areas.map(() => '?').join(',');
                    whereClause += ` AND ca.name IN (${placeholders})`;
                    areas.forEach(a => queryParams.push(a));
                }
            }
            if (filters.startDate) {
                whereClause += " AND date(i.created_at) >= date(?)";
                queryParams.push(filters.startDate);
            }
            if (filters.endDate) {
                whereClause += " AND date(i.created_at) <= date(?)";
                queryParams.push(filters.endDate);
            }
            if (filters.confirmStartDate) {
                whereClause += " AND date(i.payment_date) >= date(?)";
                queryParams.push(filters.confirmStartDate);
            }
            if (filters.confirmEndDate) {
                whereClause += " AND date(i.payment_date) <= date(?)";
                queryParams.push(filters.confirmEndDate);
            }
            if (filters.type) {
                whereClause += " AND i.invoice_type = ?";
                queryParams.push(filters.type);
            }
            if (filters.collectorId) {
                if (filters.collectorId === 'none') {
                    whereClause += " AND i.collector_id IS NULL";
                } else {
                    whereClause += " AND i.collector_id = ?";
                    queryParams.push(filters.collectorId);
                }
            }
            if (filters.adminId) {
                whereClause += " AND i.confirmed_by = ?";
                queryParams.push(filters.adminId);
            }
            if (filters.customerStatus) {
                const custStatus = filters.customerStatus.toLowerCase();
                if (custStatus === 'aktif' || custStatus === 'active') {
                    whereClause += " AND (LOWER(c.status) = 'active' OR LOWER(c.status) = 'aktif')";
                } else if (custStatus === 'isolir' || custStatus === 'suspended' || custStatus === 'nonaktif') {
                    whereClause += " AND (LOWER(c.status) = 'suspended' OR LOWER(c.status) = 'isolir' OR LOWER(c.status) = 'nonaktif')";
                }
            }
            if (filters.hasArrears === 'yes') {
                whereClause += ` AND i.customer_id IN (
                    SELECT customer_id 
                    FROM invoices 
                    WHERE LOWER(status) IN ('unpaid', 'overdue') 
                    GROUP BY customer_id 
                    HAVING COUNT(*) > 1
                )`;
            }
        }

        if (search && search.trim() !== '') {
            const searchTerm = `%${search.trim().toLowerCase()}%`;
            whereClause += " AND (LOWER(i.invoice_number) LIKE ? OR LOWER(c.name) LIKE ? OR LOWER(c.username) LIKE ? OR LOWER(i.non_customer_name) LIKE ?)";
            queryParams.push(searchTerm, searchTerm, searchTerm, searchTerm);
        }

        const sql = `
            SELECT i.*, c.name as customer_name, c.username as customer_username,
                   ca.name as coverage_area_name, col.name as collector_name,
                   u.name as confirmed_admin_name
            FROM invoices i
            LEFT JOIN customers c ON i.customer_id = c.id
            LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
            LEFT JOIN collectors col ON i.collector_id = col.id
            LEFT JOIN users u ON i.confirmed_by = u.id
            ${whereClause}
            ORDER BY i.created_at DESC
        `;

        const invoices = await dbService.dbAll(sql, queryParams);

        // Generate Excel using ExcelJS
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Laporan Invoice');

        worksheet.columns = [
            { header: 'No', key: 'no', width: 5 },
            { header: 'No. Invoice', key: 'invoice_number', width: 20 },
            { header: 'Pelanggan', key: 'customer_name', width: 30 },
            { header: 'Username', key: 'customer_username', width: 20 },
            { header: 'Area', key: 'coverage_area_name', width: 20 },
            { header: 'Jumlah Tagihan', key: 'amount', width: 15 },
            { header: 'Jatuh Tempo', key: 'due_date', width: 15 },
            { header: 'Tgl Konfirmasi', key: 'payment_date', width: 15 },
            { header: 'Dikonfirmasi Oleh', key: 'confirmed_admin_name', width: 20 },
            { header: 'Kolektor', key: 'collector_name', width: 20 },
            { header: 'Status', key: 'status', width: 15 },
            { header: 'File Bukti', key: 'proof_link', width: 20 }
        ];

        worksheet.getRow(1).font = { bold: true };
        worksheet.getRow(1).alignment = { vertical: 'middle', horizontal: 'center' };

        // Setup Archiver
        const archive = archiver('zip', { zlib: { level: 9 } });
        
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="Export_Tagihan_Lengkap_${localDate(new Date())}.zip"`);
        archive.pipe(res);

        let totalAmount = 0;
        
        // Define possible upload directories
        const uploadDirs = [
            path.join(__dirname, '../private_uploads/receipts'),
            path.join(__dirname, '../private_uploads/payments'),
            path.join(__dirname, '../private_uploads/remittances')
        ];

        invoices.forEach((inv, index) => {
            const amount = parseFloat(inv.amount || 0);
            totalAmount += amount;
            
            let statusText = inv.status;
            if (statusText === 'paid') statusText = 'LUNAS';
            else if (statusText === 'unpaid') statusText = 'BELUM LUNAS';
            else if (statusText === 'overdue') statusText = 'TERLAMBAT';

            let proofLink = '-';
            let proofHyperlink = null;

            if (inv.proof_of_payment) {
                // Determine clean file name for the zip
                const ext = path.extname(inv.proof_of_payment) || '.jpg';
                const safeCustomerName = (inv.customer_name || inv.non_customer_name || 'TanpaNama').replace(/[^a-z0-9]/gi, '_');
                const cleanFileName = `Bukti_${safeCustomerName}_${inv.invoice_number}${ext}`;
                
                // Find file in directories
                let foundFile = null;
                for (const dir of uploadDirs) {
                    const checkPath = path.join(dir, inv.proof_of_payment);
                    if (fs.existsSync(checkPath)) {
                        foundFile = checkPath;
                        break;
                    }
                }

                if (foundFile) {
                    archive.file(foundFile, { name: `Bukti_Pembayaran/${cleanFileName}` });
                    proofLink = 'Lihat Bukti';
                    proofHyperlink = `Bukti_Pembayaran/${cleanFileName}`;
                }
            }

            const row = worksheet.addRow({
                no: index + 1,
                invoice_number: '#' + inv.invoice_number,
                customer_name: inv.customer_name || inv.non_customer_name || '-',
                customer_username: inv.customer_username || '-',
                coverage_area_name: inv.coverage_area_name || '-',
                amount: amount,
                due_date: inv.due_date ? new Date(inv.due_date).toLocaleDateString('id-ID') : '-',
                payment_date: inv.payment_date ? new Date(inv.payment_date).toLocaleDateString('id-ID') : '-',
                confirmed_admin_name: inv.confirmed_admin_name || '-',
                collector_name: inv.collector_name || '-',
                status: statusText.toUpperCase(),
                proof_link: proofLink
            });

            if (proofHyperlink) {
                row.getCell('proof_link').value = { text: 'Lihat Bukti', hyperlink: proofHyperlink };
                row.getCell('proof_link').font = { color: { argb: '0000EE' }, underline: true };
            }
        });

        // Add Summary Row
        worksheet.addRow([]);
        const summaryRow = worksheet.addRow({
            coverage_area_name: 'TOTAL',
            amount: totalAmount
        });
        summaryRow.getCell('coverage_area_name').font = { bold: true };
        summaryRow.getCell('amount').font = { bold: true };
        worksheet.getColumn('amount').numFmt = '#,##0';

        // Wait for excel to be generated to buffer
        const buffer = await workbook.xlsx.writeBuffer();
        archive.append(buffer, { name: `Laporan_Tagihan_${localDate(new Date())}.xlsx` });
        
        await archive.finalize();
    }

    /**
     * Get all invoices with extended details (customer, area, package)
     */
    async getAllInvoicesExtended() {
        const sql = `
            SELECT i.*, c.name as customer_name, c.username as customer_username, 
                   ca.name as coverage_area_name, p.name as package_name
            FROM invoices i
            LEFT JOIN customers c ON i.customer_id = c.id
            LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
            LEFT JOIN packages p ON i.package_id = p.id
            ORDER BY i.created_at DESC
        `;
        return await dbService.dbAll(sql);
    }

    /**
     * Optimized summary stats for invoices
     */
    async getInvoiceStatsSummary() {
        const sql = `
            SELECT 
                COALESCE(SUM(amount), 0) as total_amount,
                COALESCE(SUM(CASE WHEN LOWER(status) = 'paid' THEN amount ELSE 0 END), 0) as paid_amount,
                COALESCE(SUM(CASE WHEN LOWER(status) = 'unpaid' OR LOWER(status) = 'overdue' THEN amount ELSE 0 END), 0) as unpaid_amount
            FROM invoices
        `;
        return await dbService.dbGet(sql);
    }

    async getFinancialChartData(months = 6) {
        const sql = `
            WITH RECURSIVE months(m) AS (
                SELECT date('now', '+7 hours', 'start of month', '-' || (? - 1) || ' months')
                UNION ALL
                SELECT date(m, '+1 month') FROM months WHERE m < date('now', '+7 hours', 'start of month')
            )
            SELECT 
                strftime('%Y-%m', m) as month,
                COALESCE(SUM(CASE WHEN t.type = 'Income' THEN t.amount ELSE 0 END), 0) as income,
                COALESCE(SUM(CASE WHEN t.type = 'Expense' THEN t.amount ELSE 0 END), 0) as expense
            FROM months
            LEFT JOIN transactions t ON strftime('%Y-%m', t.timestamp) = strftime('%Y-%m', m) AND t.status IN ('Verified', 'Pending Setoran')
            GROUP BY month
            ORDER BY month ASC
        `;
        const data = await dbService.dbAll(sql, [months]);

        const categorySql = `
            SELECT category, SUM(amount) as value
            FROM transactions
            WHERE type = 'Income' AND status IN ('Verified', 'Pending Setoran') AND strftime('%m', timestamp) = strftime('%m', 'now', '+7 hours')
            GROUP BY category
            ORDER BY value DESC
        `;
        const categories = await dbService.dbAll(categorySql);

        return { main: data, categories };
    }

    // --- BOT SPECIFIC REPORTING ---
    async getDailySummary() {
        const sql = `
            SELECT 
                COALESCE(SUM(CASE WHEN type = 'Income' THEN amount ELSE 0 END), 0) as total_income,
                COALESCE(SUM(CASE WHEN type = 'Expense' THEN amount ELSE 0 END), 0) as total_expense
            FROM transactions
            WHERE date(timestamp) = date('now', '+7 hours')
            AND status IN ('Verified', 'Pending Setoran')
        `;
        return await dbService.dbGet(sql);
    }

    async getMonthlyTransactions() {
        const sql = `
            SELECT timestamp as date, type, category, amount, payment_method, 
                   CASE 
                       WHEN type = 'Expense' THEN (SELECT description FROM expenses WHERE expenses.id = transactions.expense_id)
                       WHEN type = 'Income' AND income_id IS NOT NULL THEN (SELECT description FROM other_incomes WHERE other_incomes.id = transactions.income_id)
                       ELSE category
                   END as description
            FROM transactions
            WHERE strftime('%Y-%m', timestamp) = strftime('%Y-%m', 'now', '+7 hours')
            AND status IN ('Verified', 'Pending Setoran')
            ORDER BY timestamp ASC
        `;
        return await dbService.dbAll(sql);
    }

    async getDuplicateInvoices() {
        // Group by customer and month of due_date
        const sql = `
            SELECT i.customer_id, c.name as customer_name, c.username as customer_username,
                   strftime('%Y-%m', i.due_date) as billing_month,
                   COUNT(*) as duplicate_count,
                   GROUP_CONCAT(i.id) as invoice_ids,
                   GROUP_CONCAT(i.invoice_number) as invoice_numbers
            FROM invoices i
            JOIN customers c ON i.customer_id = c.id
            WHERE i.status != 'void'
            GROUP BY i.customer_id, billing_month
            HAVING duplicate_count > 1
            ORDER BY billing_month DESC, customer_name ASC
        `;
        
        const groups = await dbService.dbAll(sql);
        
        // For each group, we want to fetch the actual invoice records to return to UI
        const results = [];
        for (const group of groups) {
            const ids = group.invoice_ids.split(',');
            const invoices = await dbService.dbAll(`
                SELECT i.*, c.name as customer_name, c.username as customer_username
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                WHERE i.id IN (${ids.map(() => '?').join(',')})
            `, ids);
            
            results.push({
                ...group,
                invoices: invoices
            });
        }
        
        return results;
    }

    // --- CASHFLOW ACCOUNTS ---
    async getAccounts() {
        return await dbService.dbAll('SELECT * FROM finance_accounts WHERE is_active = 1 ORDER BY type ASC, name ASC');
    }

    async addAccount(data) {
        const { name, type, account_number, initial_balance, category } = data;
        const sql = `INSERT INTO finance_accounts (name, type, account_number, current_balance, category)
                     VALUES (?, ?, ?, ?, ?)`;
        const result = await dbService.dbRun(sql, [
            name, 
            type || 'bank', 
            account_number || null, 
            initial_balance || 0,
            category || 'asset'
        ]);
        
        // If initial balance is provided, create a snapshot
        if (initial_balance > 0) {
            await this.updateAccountBalance(result.lastID, initial_balance, 'Saldo awal', null);
        }
        
        return { id: result.lastID, ...data };
    }

    async updateAccountBalance(accountId, newBalance, notes, adminId) {
        return await dbService.dbTransaction(async (db) => {
            // 1. Get old balance for logging if needed
            const account = await db.get('SELECT current_balance FROM finance_accounts WHERE id = ?', [accountId]);
            if (!account) throw new Error('Account not found');

            // 2. Update current balance
            await db.run(`UPDATE finance_accounts SET current_balance = ?, updated_at = (datetime('now', '+7 hours')) WHERE id = ?`, 
                [newBalance, accountId]);

            // 3. Create snapshot
            await db.run(`INSERT INTO finance_account_snapshots (account_id, balance, notes, admin_id)
                          VALUES (?, ?, ?, ?)`,
                [accountId, newBalance, notes || 'Pembaruan saldo harian', adminId || null]);

            return { success: true, newBalance };
        });
    }

    async updateAccount(id, data) {
        const { name, type, account_number, category } = data;
        const sql = `UPDATE finance_accounts 
                     SET name = ?, type = ?, account_number = ?, category = ?, updated_at = (datetime('now', '+7 hours')) 
                     WHERE id = ?`;
        await dbService.dbRun(sql, [name, type, account_number, category, id]);
        return { success: true };
    }

    async deleteAccount(id) {
        // Soft delete: just set is_active = 0
        const sql = `UPDATE finance_accounts SET is_active = 0, updated_at = (datetime('now', '+7 hours')) WHERE id = ?`;
        await dbService.dbRun(sql, [id]);
        return { success: true };
    }

    async getAccountSnapshots(accountId, limit = 30) {
        return await dbService.dbAll(`
            SELECT s.*, a.name as account_name
            FROM finance_account_snapshots s
            JOIN finance_accounts a ON s.account_id = a.id
            WHERE s.account_id = ?
            ORDER BY s.created_at DESC
            LIMIT ?
        `, [accountId, limit]);
    }

    async getCashflowTimeline(days = 30) {
        // Updated logic: SUM(assets) - SUM(liabilities)
        const sql = `
            SELECT date, SUM(net_balance) as total_liquidity
            FROM (
                SELECT date(sh.created_at) as date, 
                       (CASE WHEN a.category = 'liability' THEN -sh.balance ELSE sh.balance END) as net_balance,
                       ROW_NUMBER() OVER (PARTITION BY sh.account_id, date(sh.created_at) ORDER BY sh.created_at DESC) as rn
                FROM finance_account_snapshots sh
                JOIN finance_accounts a ON sh.account_id = a.id
            )
            WHERE rn = 1
            GROUP BY date
            ORDER BY date DESC
            LIMIT ?
        `;
        return await dbService.dbAll(sql, [days]);
    }

    async transferFunds(fromId, toId, amount, notes, adminId) {
        return await dbService.dbTransaction(async (db) => {
            // 1. Get both accounts
            const fromAccount = await db.get('SELECT * FROM finance_accounts WHERE id = ?', [fromId]);
            const toAccount = await db.get('SELECT * FROM finance_accounts WHERE id = ?', [toId]);

            if (!fromAccount || !toAccount) throw new Error('Salah satu akun tidak ditemukan.');
            if (fromAccount.current_balance < amount && fromAccount.category === 'asset') {
                throw new Error('Saldo pengirim tidak mencukupi.');
            }

            // 2. Calculate new balances
            const newFromBalance = parseFloat(fromAccount.current_balance) - parseFloat(amount);
            
            // Logic for TO account:
            // If it's an asset, balance increases.
            // If it's a liability, debt decreases (balance goes down towards zero).
            let newToBalance;
            if (toAccount.category === 'liability') {
                newToBalance = parseFloat(toAccount.current_balance) - parseFloat(amount);
            } else {
                newToBalance = parseFloat(toAccount.current_balance) + parseFloat(amount);
            }

            // 3. Update DB
            await db.run(`UPDATE finance_accounts SET current_balance = ?, updated_at = (datetime('now', '+7 hours')) WHERE id = ?`, [newFromBalance, fromId]);
            await db.run(`UPDATE finance_accounts SET current_balance = ?, updated_at = (datetime('now', '+7 hours')) WHERE id = ?`, [newToBalance, toId]);

            // 4. Record snapshots
            const transferNote = notes || `Transfer dari ${fromAccount.name} ke ${toAccount.name}`;
            await db.run(`INSERT INTO finance_account_snapshots (account_id, balance, notes, admin_id) VALUES (?, ?, ?, ?)`,
                [fromId, newFromBalance, transferNote, adminId]);
            await db.run(`INSERT INTO finance_account_snapshots (account_id, balance, notes, admin_id) VALUES (?, ?, ?, ?)`,
                [toId, newToBalance, transferNote, adminId]);

            return { success: true, fromBalance: newFromBalance, toBalance: newToBalance };
        });
    }

    // --- GOLD & CASH FLOW MODIFICATION (BRANKAS MEDIATECH) ---

    async getGoldPrices() {
        const sql = 'SELECT * FROM gold_prices ORDER BY id DESC LIMIT 1';
        let row = await dbService.dbGet(sql);
        if (!row) {
            // Default fallback if table is completely empty somehow
            row = { current_spot_price: 1500000, current_buyback_price: 1400000 };
        }
        return row;
    }

    async updateGoldPrices(spotPrice, buybackPrice) {
        const sql = `UPDATE gold_prices SET current_spot_price = ?, current_buyback_price = ?, last_updated = (datetime('now', '+7 hours'))`;
        await dbService.dbRun(sql, [spotPrice, buybackPrice]);
        return { success: true, spotPrice, buybackPrice };
    }

    async fetchGoldPriceByBrand(brand) {
        try {
            let sellPrice = 0;
            let buybackPrice = 0;
            let note = "";

            if (brand === 'antam') {
                // Antam layout changes on weekends. Sell price is reliable in weight table, Buyback in hidden input on /sell/gold.
                try {
                    const [pricePage, sellPage] = await Promise.all([
                        axios.get('https://www.logammulia.com/id/harga-emas-hari-ini', { 
                            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' },
                            timeout: 10000
                        }),
                        axios.get('https://www.logammulia.com/sell/gold', { 
                            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' },
                            timeout: 10000
                        })
                    ]);

                    const $p = cheerio.load(pricePage.data);
                    const $s = cheerio.load(sellPage.data);

                    // 1. Get Sell Price for 1 gram from Price Table
                    const matchSell = pricePage.data.match(/<td>\s*1 gr\s*<\/td>\s*<td[^>]*>([\d,.]+)<\/td>/i);
                    if (matchSell) {
                        sellPrice = parseInt(matchSell[1].replace(/[.,]/g, ''));
                    }

                    // 2. Get Buyback Price from Sell Page (Hidden Input or Class .value)
                    const hiddenBuyback = $s('#valBasePrice').val();
                    if (hiddenBuyback) {
                        buybackPrice = Math.floor(parseFloat(hiddenBuyback));
                    } else {
                        const valueText = $s('.value').first().text().trim().replace(/[^0-9]/g, '');
                        buybackPrice = parseInt(valueText) || 0;
                    }

                    // Final Fallback for Sell Price
                    if (!sellPrice) {
                        const sellText = $p('.listing-price .price-val').first().text().replace(/[^0-9]/g, '');
                        sellPrice = parseInt(sellText) || 0;
                    }

                    note = "Sumber: Logam Mulia (Antam) - Official Web Parsing";

                } catch (err) {
                    logger.error(`[GOLD] Antam Scraping Exception: ${err.message}`);
                    throw new Error(`Gagal menghubungi server Antam: ${err.message}`);
                }

            } else if (brand === 'hartadinata') {
                const res = await axios.get('https://hrtagold.id/api/v1/brandings/price/daily');
                // HRTA returns an array in 'data' field
                const seriesList = res.data?.data || [];
                const goldSeries = seriesList.find(s => s.series === 'Gold' || s.series === 'Harta Gold') || seriesList[0];
                
                if (goldSeries && goldSeries.prices) {
                    // Find price for 1 gram
                    const p1g = goldSeries.prices.find(p => p.gramasi === 1 || p.gramasi === "1") || goldSeries.prices[0];
                    sellPrice = p1g.price || 0;
                    buybackPrice = p1g.buyback_price || 0;
                }
                note = "Sumber: Hartadinata Abadi - Official API (Harta Gold)";

            } else if (brand === 'galeri24') {
                const res = await axios.get('https://galeri24.co.id/api/gold-prices');
                // Galeri24 returns results in 'results' or 'data'
                const results = res.data?.results || res.data?.data || res.data || [];
                // Filtering for Galeri 24 brand and 1 gram denomination
                const g24Record = results.find(r => 
                    (r.vendorName === 'GALERI 24' || r.vendorName === 'G24') && 
                    (r.denomination === 1 || r.denomination === "1")
                ) || results.find(r => r.denomination === 1 || r.denomination === "1") || results[0];

                if (g24Record) {
                    sellPrice = g24Record.sellingPrice || g24Record.sell_price || 0;
                    buybackPrice = g24Record.buybackPrice || g24Record.buyback_price || 0;
                }
                note = "Sumber: Galeri 24 (Pegadaian) - Official API";
            }

            if (!sellPrice || !buybackPrice) {
                throw new Error(`Gagal mendapatkan harga dari sumber ${brand}. Struktur data mungkin berubah.`);
            }

            // Jika Hartadinata, sinkronkan ke harga global utama (sesuai permintaan user)
            if (brand === 'hartadinata') {
                const sqlGlobal = `UPDATE gold_prices SET 
                                   current_spot_price = ?, 
                                   current_buyback_price = ?, 
                                   last_updated = (datetime('now', '+7 hours'))`;
                await dbService.dbRun(sqlGlobal, [sellPrice, buybackPrice]);
            }

            // Simpan cache ke database
            const sql = `INSERT INTO gold_prices_multi (brand, current_sell_price, current_buyback_price, last_updated)
                         VALUES (?, ?, ?, (datetime('now', '+7 hours')))
                         ON CONFLICT(brand) DO UPDATE SET
                         current_sell_price = excluded.current_sell_price,
                         current_buyback_price = excluded.current_buyback_price,
                         last_updated = (datetime('now', '+7 hours'))`;
            await dbService.dbRun(sql, [brand, sellPrice, buybackPrice]);

            return {
                success: true,
                brand,
                sell_price: sellPrice,
                buyback_price: buybackPrice,
                note,
                last_updated: new Date().toLocaleString('id-ID')
            };

        } catch (error) {
            logger.error(`Error fetchGoldPriceByBrand (${brand}): ${error.message}`);
            return { success: false, message: error.message };
        }
    }

    async fetchGlobalGoldPrice() {
        try {
            const https = require('https');
            
            // 1. Fetch Live USD to IDR Rate (Free API)
            const exchangeData = await new Promise((resolve, reject) => {
                https.get('https://open.er-api.com/v6/latest/USD', (res) => {
                    let d = '';
                    res.on('data', c => d += c);
                    res.on('end', () => {
                        try { resolve(JSON.parse(d)); } catch(e) { reject(e); }
                    });
                }).on('error', reject);
            });
            
            const usdToIdr = exchangeData?.rates?.IDR;
            if (!usdToIdr) throw new Error('Gagal menarik data kurs USD/IDR');

            // 2. Fetch Live Gold Spot USD/oz (Free Public API)
            const goldData = await new Promise((resolve, reject) => {
                https.get('https://api.gold-api.com/price/XAU', (res) => {
                    let d = '';
                    res.on('data', c => d += c);
                    res.on('end', () => {
                        try { resolve(JSON.parse(d)); } catch(e) { reject(e); }
                    });
                }).on('error', (e) => {
                    logger.warn(`[GOLD] Primary Gold API failed, using fallback: ${e.message}`);
                    resolve({ price: 2350 }); // Safe fallback
                });
            });

            const goldUsdPerOunce = goldData.price || 2350.00;
            
            // Konversi Ounce ke Gram (1 Troy Ounce = 31.1034768 Gram)
            const goldUsdPerGram = goldUsdPerOunce / 31.1034768;
            
            // Konversi ke Rupiah
            const spotIdrPerGram = Math.floor(goldUsdPerGram * usdToIdr);
            
            // Harga Buyback fisik biasanya dipotong spread ~5% s/d 10% dari spot dunia
            const buybackIdrPerGram = Math.floor(spotIdrPerGram * 0.92); 

            return {
                success: true,
                live_kurs_usd_idr: usdToIdr,
                gold_usd_ounce: goldUsdPerOunce,
                calculated_spot_idr: spotIdrPerGram,
                calculated_buyback_idr: buybackIdrPerGram,
                note: "Harga berdasarkan Pasar Spot Dunia (Estimasi Ounce) dikalikan Kurs Live IDR. Buyback memiliki margin 8%."
            };
        } catch (error) {
            logger.error(`[FINANCE] Error fetching global gold: ${error.message}`);
            return { success: false, message: error.message };
        }
    }

    getAssetCategory(asset) {
        if (!asset) return 'logam_mulia';
        const brand = (asset.gold_brand || '').trim().toLowerCase();
        const type = (asset.gold_type || '').trim().toLowerCase();
        if (brand === 'perhiasan' || type.includes('perhiasan') || type.includes('gelang') || type.includes('kalung') || type.includes('cincin') || type.includes('anting')) {
            return 'perhiasan';
        }
        return 'logam_mulia';
    }

    // Harga nilai sekarang per gram. Logam mulia memakai harga buyback pasar.
    // Perhiasan dijual kembali di toko dengan potongan (ongkos/susut), jadi nilainya
    // tidak pernah dihitung di atas harga belinya agar profit tidak menggelembung.
    goldValuePerGram(asset, marketBuyback) {
        const market = parseFloat(marketBuyback) || 0;
        if (this.getAssetCategory(asset) !== 'perhiasan') return market;
        const bought = parseFloat(asset && asset.purchase_price_per_gram) || 0;
        return bought > 0 ? Math.min(bought, market || bought) : market;
    }

    async getGoldAssets() {
        const sql = 'SELECT * FROM gold_inventory ORDER BY purchase_date DESC, id DESC';
        return await dbService.dbAll(sql);
    }

    async getGoldAssetsSummary() {
        const prices = await this.getGoldPrices();
        const assets = await this.getGoldAssets();
        const summary = {
            overall: { total_weight: 0, total_purchase: 0, total_current_value: 0, total_profit_loss: 0, asset_count: 0 },
            logam_mulia: { total_weight: 0, total_purchase: 0, total_current_value: 0, total_profit_loss: 0, asset_count: 0 },
            perhiasan: { total_weight: 0, total_purchase: 0, total_current_value: 0, total_profit_loss: 0, asset_count: 0 },
            total_weight: 0,
            total_purchase: 0,
            total_current_value: 0,
            total_profit_loss: 0,
            prices
        };

        assets.forEach(asset => {
            if (asset.is_sold === 0) {
                const weight = parseFloat(asset.weight_grams || 0);
                const purchaseVal = weight * parseFloat(asset.purchase_price_per_gram || 0);
                const curVal = weight * this.goldValuePerGram(asset, prices.current_buyback_price);
                const cat = this.getAssetCategory(asset);

                summary.overall.total_weight += weight;
                summary.overall.total_purchase += purchaseVal;
                summary.overall.total_current_value += curVal;
                summary.overall.total_profit_loss += (curVal - purchaseVal);
                summary.overall.asset_count += 1;

                if (cat === 'perhiasan') {
                    summary.perhiasan.total_weight += weight;
                    summary.perhiasan.total_purchase += purchaseVal;
                    summary.perhiasan.total_current_value += curVal;
                    summary.perhiasan.total_profit_loss += (curVal - purchaseVal);
                    summary.perhiasan.asset_count += 1;
                } else {
                    summary.logam_mulia.total_weight += weight;
                    summary.logam_mulia.total_purchase += purchaseVal;
                    summary.logam_mulia.total_current_value += curVal;
                    summary.logam_mulia.total_profit_loss += (curVal - purchaseVal);
                    summary.logam_mulia.asset_count += 1;
                }
            }
        });

        summary.total_weight = summary.overall.total_weight;
        summary.total_purchase = summary.overall.total_purchase;
        summary.total_current_value = summary.overall.total_current_value;
        summary.total_profit_loss = summary.overall.total_profit_loss;

        return summary;
    }

    async addGoldAsset(data, adminId) {
        return await dbService.dbTransaction(async (db) => {
            const { gold_type, gold_brand, weight_grams, purchase_price_per_gram, purchase_date, photo_path, cert_path, account_id } = data;
            const totalPurchaseAmount = parseFloat(weight_grams) * parseFloat(purchase_price_per_gram);

            const sqlInsert = `
                INSERT INTO gold_inventory (gold_type, gold_brand, weight_grams, purchase_price_per_gram, purchase_date, photo_path, cert_path)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `;
            const result = await db.run(sqlInsert, [gold_type, gold_brand, weight_grams, purchase_price_per_gram, purchase_date, photo_path, cert_path]);

            if (account_id) {
                const account = await db.get('SELECT * FROM finance_accounts WHERE id = ?', [account_id]);
                
                if (!account) throw new Error('Sumber pendanaan tidak ditemukan.');
                if (account.current_balance < totalPurchaseAmount && account.category !== 'liability') {
                    throw new Error('Saldo tidak mencukupi.');
                }

                const newBalance = parseFloat(account.current_balance) - totalPurchaseAmount;
                await db.run(`UPDATE finance_accounts SET current_balance = ?, updated_at = (datetime('now', '+7 hours')) WHERE id = ?`, [newBalance, account_id]);

                const snapshotNote = `Pembelian Emas ${gold_type} (${weight_grams}g) #GOLD-${result.lastID}`;
                await db.run('INSERT INTO finance_account_snapshots (account_id, balance, notes, admin_id) VALUES (?, ?, ?, ?)', [account_id, newBalance, snapshotNote, adminId]);
            }

            return { id: result.lastID, success: true };
        });
    }

    async sellGoldAsset(id, sellingPricePerGram, targetAccountId, adminId) {
        return await dbService.dbTransaction(async (db) => {
            const asset = await db.get('SELECT * FROM gold_inventory WHERE id = ?', [id]);
            if (!asset || asset.is_sold === 1) throw new Error('Aset tidak valid atau sudah terjual.');

            const targetAccount = await db.get('SELECT * FROM finance_accounts WHERE id = ?', [targetAccountId]);
            if (!targetAccount) throw new Error('Akun tujuan tidak ditemukan.');

            const totalSaleValue = parseFloat(asset.weight_grams) * parseFloat(sellingPricePerGram);
            await db.run(`UPDATE gold_inventory SET is_sold = 1, updated_at = (datetime('now', '+7 hours')) WHERE id = ?`, [id]);

            const newBalance = parseFloat(targetAccount.current_balance) + totalSaleValue;
            await db.run(`UPDATE finance_accounts SET current_balance = ?, updated_at = (datetime('now', '+7 hours')) WHERE id = ?`, [newBalance, targetAccountId]);

            const snapshotNote = `Penjualan Emas ${asset.gold_type} (${asset.weight_grams}g) #GOLD-${id}`;
            await db.run('INSERT INTO finance_account_snapshots (account_id, balance, notes, admin_id) VALUES (?, ?, ?, ?)', [targetAccountId, newBalance, snapshotNote, adminId]);

            return { success: true };
        });
    }

    async getGoldAnalyticsData() {
        try {
            const assets = await this.getGoldAssets() || [];
            const prices = await this.getGoldPrices() || { current_spot_price: 0, current_buyback_price: 0 };
            const multiPrices = await dbService.dbAll('SELECT * FROM gold_prices_multi') || [];
            
            const brandPriceMap = {};
            multiPrices.forEach(p => {
                if (p.brand && p.current_buyback_price) {
                    brandPriceMap[p.brand.toLowerCase()] = p.current_buyback_price;
                }
            });

            const brandWeight = {};
            const categoryWeight = { logam_mulia: 0, perhiasan: 0 };
            const categoryValue = { logam_mulia: 0, perhiasan: 0 };

            assets.forEach(asset => {
                if (asset.is_sold === 0) {
                    const brand = asset.gold_brand || 'Lainnya';
                    const weight = parseFloat(asset.weight_grams || 0);
                    brandWeight[brand] = (brandWeight[brand] || 0) + weight;

                    const cat = this.getAssetCategory(asset);
                    categoryWeight[cat] = (categoryWeight[cat] || 0) + weight;
                    
                    const brandKey = asset.gold_brand ? asset.gold_brand.toLowerCase() : null;
                    const brandPrice = brandKey ? brandPriceMap[brandKey] : null;
                    const currentUnitPrice = this.goldValuePerGram(asset, brandPrice || prices.current_buyback_price || 0);
                    categoryValue[cat] = (categoryValue[cat] || 0) + (weight * currentUnitPrice);
                }
            });

            const sortedAssets = [...assets].sort((a, b) => new Date(a.purchase_date) - new Date(b.purchase_date));
            
            let lmCost = 0, lmVal = 0;
            let perhiasanCost = 0, perhiasanVal = 0;
            let totalCost = 0, totalVal = 0;

            const trendData = sortedAssets.map(asset => {
                const weight = parseFloat(asset.weight_grams || 0);
                const brandKey = asset.gold_brand ? asset.gold_brand.toLowerCase() : null;
                const brandPrice = brandKey ? brandPriceMap[brandKey] : null;
                const currentUnitPrice = this.goldValuePerGram(asset, brandPrice || prices.current_buyback_price || 0);
                const currentValue = weight * currentUnitPrice;
                const purchaseVal = weight * parseFloat(asset.purchase_price_per_gram || 0);
                const cat = this.getAssetCategory(asset);

                if (asset.is_sold === 0) {
                    totalCost += purchaseVal;
                    totalVal += currentValue;

                    if (cat === 'perhiasan') {
                        perhiasanCost += purchaseVal;
                        perhiasanVal += currentValue;
                    } else {
                        lmCost += purchaseVal;
                        lmVal += currentValue;
                    }
                }

                return { 
                    date: asset.purchase_date,
                    lm_cost: Math.floor(lmCost),
                    lm_value: Math.floor(lmVal),
                    perhiasan_cost: Math.floor(perhiasanCost),
                    perhiasan_value: Math.floor(perhiasanVal),
                    cumulative_cost: Math.floor(totalCost), 
                    cumulative_value: Math.floor(totalVal) 
                };
            });

            return { 
                brand_distribution: Object.keys(brandWeight).map(k => ({ brand: k, weight: brandWeight[k] })),
                category_distribution: [
                    { category: 'Logam Mulia', key: 'logam_mulia', weight: categoryWeight.logam_mulia, value: categoryValue.logam_mulia },
                    { category: 'Perhiasan', key: 'perhiasan', weight: categoryWeight.perhiasan, value: categoryValue.perhiasan }
                ],
                growth_trend: trendData 
            };
        } catch (error) {
            logger.error(`[GOLD] Error in getGoldAnalyticsData: ${error.message}`);
            return { brand_distribution: [], category_distribution: [], growth_trend: [] };
        }
    }

    async generateGoldExcelReport() {
        const assets = await this.getGoldAssets();
        const summary = await this.getGoldAssetsSummary();
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Laporan Emas');

        worksheet.columns = [
            { header: 'ID', key: 'id', width: 10 },
            { header: 'Merek', key: 'gold_brand', width: 20 },
            { header: 'Tipe/Varian', key: 'gold_type', width: 25 },
            { header: 'Berat (g)', key: 'weight_grams', width: 12 },
            { header: 'Harga Beli/g', key: 'purchase_price_per_gram', width: 15 },
            { header: 'Total Beli', key: 'total_purchase', width: 15 },
            { header: 'Tgl Beli', key: 'purchase_date', width: 15 },
            { header: 'Status', key: 'status', width: 12 }
        ];

        assets.forEach(asset => {
            worksheet.addRow({
                id: asset.id, gold_brand: asset.gold_brand || '-', gold_type: asset.gold_type, weight_grams: asset.weight_grams,
                purchase_price_per_gram: asset.purchase_price_per_gram, total_purchase: asset.weight_grams * asset.purchase_price_per_gram,
                purchase_date: asset.purchase_date, status: asset.is_sold === 1 ? 'Terjual' : 'Aktif'
            });
        });

        worksheet.addRow([]);
        worksheet.addRow({ gold_brand: 'Total Berat:', gold_type: summary.total_weight + ' g' });
        worksheet.addRow({ gold_brand: 'Total Modal:', gold_type: 'Rp ' + summary.total_purchase.toLocaleString() });
        worksheet.addRow({ gold_brand: 'Nilai Saat Ini:', gold_type: 'Rp ' + summary.total_current_value.toLocaleString() });
        worksheet.addRow({ gold_brand: 'Potensi Profit:', gold_type: 'Rp ' + summary.total_profit_loss.toLocaleString() });

        return await workbook.xlsx.writeBuffer();
    }

    async generateGoldPdfReport(res) {
        const doc = new PDFDocument({ margin: 50 });
        const assets = await this.getGoldAssets();
        const summary = await this.getGoldAssetsSummary();

        doc.fontSize(20).text('Laporan Inventaris Emas', { align: 'center' });
        doc.moveDown().fontSize(10).text(`Dicetak pada: ${new Date().toLocaleString('id-ID')}`, { align: 'right' });
        doc.moveDown();

        doc.rect(50, doc.y, 500, 80).stroke().fontSize(12).text('  Ringkasan Eksekutif', 60, doc.y + 10);
        doc.fontSize(10).text(`  - Total Berat: ${summary.total_weight} gram`, 70, doc.y + 20)
           .text(`  - Total Modal: Rp ${summary.total_purchase.toLocaleString('id-ID')}`, 70, doc.y + 35)
           .fillColor(summary.total_profit_loss >= 0 ? 'green' : 'red')
           .text(`  - Potensi Profit: Rp ${summary.total_profit_loss.toLocaleString('id-ID')}`, 70, doc.y + 50).fillColor('black');

        doc.moveDown(5).fontSize(14).text('Daftar Aset');
        doc.moveDown().fontSize(10).text('Tanggal', 50).text('Merek/Tipe', 150).text('Berat', 300).text('Harga Beli', 380).text('Status', 480);
        doc.moveTo(50, doc.y + 15).lineTo(550, doc.y + 15).stroke();

        let y = doc.y + 25;
        assets.forEach(asset => {
            if (y > 700) { doc.addPage(); y = 50; }
            doc.text(asset.purchase_date, 50, y).text(`${asset.gold_brand || '-'}\n${asset.gold_type}`, 150, y)
               .text(`${asset.weight_grams}g`, 300, y).text(`Rp ${(asset.purchase_price_per_gram * asset.weight_grams).toLocaleString()}`, 380, y)
               .text(asset.is_sold === 1 ? 'Dijual' : 'Simpan', 480, y);
            y += 30;
        });

        doc.pipe(res); doc.end();
    }
    async deleteGoldAsset(id, adminId) {
        return await dbService.dbTransaction(async (db) => {
            const asset = await db.get('SELECT * FROM gold_inventory WHERE id = ?', [id]);
            if (!asset) throw new Error('Aset tidak ditemukan.');

            // Delete the files from disk if they exist
            const fs = require('fs');
            const path = require('path');
            
            if (asset.photo_path) {
                const photoFull = path.join(__dirname, '../public', asset.photo_path);
                if (fs.existsSync(photoFull)) {
                    try { fs.unlinkSync(photoFull); } catch(e) { console.error('Failed to delete photo:', e); }
                }
            }
            if (asset.cert_path) {
                const certFull = path.join(__dirname, '../public', asset.cert_path);
                if (fs.existsSync(certFull)) {
                    try { fs.unlinkSync(certFull); } catch(e) { console.error('Failed to delete cert:', e); }
                }
            }

            const sql = 'DELETE FROM gold_inventory WHERE id = ?';
            await db.run(sql, [id]);

            await this.logAudit('Delete', 'gold_inventory', id, adminId, asset, null);

            return { success: true };
        });
    }


}

module.exports = new FinanceService();
