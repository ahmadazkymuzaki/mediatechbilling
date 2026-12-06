const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcrypt');
const { getSettingsWithCache } = require('./settingsManager');
const logger = require('./logger');
const db = require('../services/database');
const dbService = require('../services/dbService');

class AgentManager {
    constructor() {
        this.db = db;
        this.createTables();
    }

    createTables() {
        const tables = [
            // Tabel Agent
            `CREATE TABLE IF NOT EXISTS agents (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                name TEXT NOT NULL,
                phone TEXT UNIQUE NOT NULL,
                email TEXT,
                password TEXT NOT NULL,
                address TEXT,
                status TEXT DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'suspended')),
                commission_rate DECIMAL(5,2) DEFAULT 5.00,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,

            // Tabel Saldo Agent
            `CREATE TABLE IF NOT EXISTS agent_balances (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                agent_id INTEGER NOT NULL,
                balance DECIMAL(15,2) DEFAULT 0.00,
                last_updated DATETIME DEFAULT (datetime('now', '+7 hours')),
                FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
            )`,

            // Tabel Transaksi Agent
            `CREATE TABLE IF NOT EXISTS agent_transactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                agent_id INTEGER NOT NULL,
                transaction_type TEXT NOT NULL CHECK (transaction_type IN ('deposit', 'withdrawal', 'voucher_sale', 'monthly_payment', 'commission', 'balance_request')),
                amount DECIMAL(15,2) NOT NULL,
                description TEXT,
                reference_id TEXT,
                status TEXT DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'failed', 'cancelled')),
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
            )`,

            // Tabel Penjualan Voucher Agent
            `CREATE TABLE IF NOT EXISTS agent_voucher_sales (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                agent_id INTEGER NOT NULL,
                voucher_code TEXT UNIQUE NOT NULL,
                package_id TEXT NOT NULL,
                package_name TEXT NOT NULL,
                customer_phone TEXT,
                customer_name TEXT,
                price DECIMAL(10,2) NOT NULL,
                commission DECIMAL(10,2) DEFAULT 0.00,
                status TEXT DEFAULT 'active' CHECK (status IN ('active', 'used', 'expired', 'cancelled')),
                sold_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                used_at DATETIME,
                notes TEXT,
                FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
            )`,

            // Tabel Request Saldo Agent
            `CREATE TABLE IF NOT EXISTS agent_balance_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                agent_id INTEGER NOT NULL,
                amount DECIMAL(15,2) NOT NULL,
                status TEXT DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
                admin_notes TEXT,
                requested_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                processed_at DATETIME,
                processed_by INTEGER,
                FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
            )`,

            // Tabel Pembayaran Bulanan oleh Agent
            `CREATE TABLE IF NOT EXISTS agent_monthly_payments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                agent_id INTEGER NOT NULL,
                customer_id INTEGER NOT NULL,
                invoice_id INTEGER NOT NULL,
                payment_amount DECIMAL(15,2) NOT NULL,
                commission_amount DECIMAL(15,2) DEFAULT 0.00,
                payment_method TEXT DEFAULT 'cash',
                notes TEXT,
                status TEXT DEFAULT 'completed' CHECK (status IN ('completed', 'cancelled')),
                paid_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE,
                FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
                FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
            )`,

            // Tabel Notifikasi Agent
            `CREATE TABLE IF NOT EXISTS agent_notifications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                agent_id INTEGER NOT NULL,
                notification_type TEXT NOT NULL CHECK (notification_type IN ('voucher_sold', 'payment_received', 'balance_updated', 'request_approved', 'request_rejected', 'registration_success', 'registration_approved', 'registration_rejected')),
                title TEXT NOT NULL,
                message TEXT NOT NULL,
                is_read INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
            )`,
            // Tabel Notifikasi Admin
            `CREATE TABLE IF NOT EXISTS admin_notifications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                type TEXT,
                title TEXT,
                message TEXT,
                agent_id INTEGER,
                status TEXT DEFAULT 'unread',
                created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`
        ];

        this.db.serialize(() => {
            tables.forEach(table => {
                this.db.run(table, (err) => {
                    if (err) {
                        logger.error('Error creating agent table:', err);
                    }
                });
            });

            // Create indexes
            this.createIndexes();
        });
    }

    createIndexes() {
        const indexes = [
            'CREATE INDEX IF NOT EXISTS idx_agents_username ON agents(username)',
            'CREATE INDEX IF NOT EXISTS idx_agents_phone ON agents(phone)',
            'CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status)',
            'CREATE INDEX IF NOT EXISTS idx_agent_balances_agent_id ON agent_balances(agent_id)',
            'CREATE INDEX IF NOT EXISTS idx_agent_transactions_agent_id ON agent_transactions(agent_id)',
            'CREATE INDEX IF NOT EXISTS idx_agent_transactions_type ON agent_transactions(transaction_type)',
            'CREATE INDEX IF NOT EXISTS idx_agent_transactions_created_at ON agent_transactions(created_at)',
            'CREATE INDEX IF NOT EXISTS idx_agent_voucher_sales_agent_id ON agent_voucher_sales(agent_id)',
            'CREATE INDEX IF NOT EXISTS idx_agent_voucher_sales_code ON agent_voucher_sales(voucher_code)',
            'CREATE INDEX IF NOT EXISTS idx_agent_voucher_sales_status ON agent_voucher_sales(status)',
            'CREATE INDEX IF NOT EXISTS idx_agent_balance_requests_agent_id ON agent_balance_requests(agent_id)',
            'CREATE INDEX IF NOT EXISTS idx_agent_balance_requests_status ON agent_balance_requests(status)',
            'CREATE INDEX IF NOT EXISTS idx_agent_monthly_payments_agent_id ON agent_monthly_payments(agent_id)',
            'CREATE INDEX IF NOT EXISTS idx_agent_notifications_agent_id ON agent_notifications(agent_id)',
            'CREATE INDEX IF NOT EXISTS idx_agent_notifications_is_read ON agent_notifications(is_read)'
        ];

        indexes.forEach(index => {
            this.db.run(index, (err) => {
                if (err) {
                    logger.error('Error creating agent index:', err);
                }
            });
        });
    }

    // ===== AUTHENTICATION METHODS =====

    async authenticateAgent(username, password) {
        return new Promise((resolve, reject) => {
            const sql = 'SELECT * FROM agents WHERE (username = ? OR phone = ?) AND status = "active"';
            this.db.get(sql, [username, username], async (err, agent) => {
                if (err) {
                    reject(err);
                    return;
                }

                if (!agent) {
                    resolve({ success: false, message: 'Agent tidak ditemukan atau tidak aktif' });
                    return;
                }

                try {
                    const isValid = await bcrypt.compare(password, agent.password);
                    if (isValid) {
                        delete agent.password; // Remove password from response
                        resolve({ success: true, agent });
                    } else {
                        resolve({ success: false, message: 'Password salah' });
                    }
                } catch (error) {
                    reject(error);
                }
            });
        });
    }

    async createAgent(agentData) {
        return new Promise(async (resolve, reject) => {
            try {
                const hashedPassword = await bcrypt.hash(agentData.password, 10);
                const sql = `INSERT INTO agents (username, name, phone, email, password, address, commission_rate, status) 
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
                const db = this.db;
                db.run(sql, [
                    agentData.username,
                    agentData.name,
                    agentData.phone,
                    agentData.email || null,
                    hashedPassword,
                    agentData.address || null,
                    agentData.commission_rate || 5.00,
                    agentData.status || 'active' // default active
                ], function(err) {
                    if (err) {
                        reject(err);
                        return;
                    }
                    const agentId = this.lastID;
                    const balanceSql = 'INSERT INTO agent_balances (agent_id, balance) VALUES (?, 0.00)';
                    db.run(balanceSql, [agentId], (err) => {
                        if (err) {
                            reject(err);
                            return;
                        }
                        resolve({ success: true, agentId });
                    });
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    // ===== BALANCE METHODS =====

    async getAgentBalance(agentId) {
        return new Promise((resolve, reject) => {
            const sql = 'SELECT balance FROM agent_balances WHERE agent_id = ?';
            this.db.get(sql, [agentId], (err, row) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(row ? row.balance : 0.00);
            });
        });
    }

    async updateAgentBalance(agentId, amount, transactionType, description, referenceId = null) {
        try {
            return await dbService.dbTransaction(async (db) => {
                // Update balance
                const updateBalanceSql = `
                    UPDATE agent_balances 
                    SET balance = balance + ?, last_updated = (datetime('now', '+7 hours')) 
                    WHERE agent_id = ?
                `;
                await db.run(updateBalanceSql, [amount, agentId]);

                // Insert transaction record
                const insertTransactionSql = `
                    INSERT INTO agent_transactions (agent_id, transaction_type, amount, description, reference_id)
                    VALUES (?, ?, ?, ?, ?)
                `;
                const result = await db.run(insertTransactionSql, [agentId, transactionType, amount, description, referenceId]);
                
                return { success: true, transactionId: result.lastID };
            });
        } catch (error) {
            logger.error(`[AGENT] Error updating balance for agent ${agentId}:`, error);
            throw error;
        }
    }

    // ===== VOUCHER SALES METHODS =====

    async sellVoucher(agentId, voucherCode, packageId, customerName, customerPhone) {
        try {
            // Get package data from voucher_pricing table
            const packageData = await this.getPackageById(packageId);
            if (!packageData) {
                return { success: false, message: 'Paket tidak ditemukan' };
            }

            // Check agent balance
            const currentBalance = await this.getAgentBalance(agentId);
            if (currentBalance < packageData.agentPrice) {
                return { 
                    success: false, 
                    message: `Saldo tidak cukup. Dibutuhkan: Rp ${packageData.agentPrice.toLocaleString()}, Tersedia: Rp ${currentBalance.toLocaleString()}` 
                };
            }

            const db = this.db; // Store database reference
            const self = this; // Store this reference for callbacks
            
            // Generate password for Mikrotik (same as voucher code for simplicity)
            const voucherPassword = voucherCode;
            
            const result = await dbService.dbTransaction(async (db) => {
                // Insert voucher sale dengan kolom lengkap
                const insertVoucherSql = `
                    INSERT INTO agent_voucher_sales 
                    (agent_id, voucher_code, package_id, package_name, customer_phone, customer_name, 
                     price, commission, agent_price, commission_amount)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `;
                
                const saleResult = await db.run(insertVoucherSql, [
                    agentId,
                    voucherCode,
                    packageData.id,
                    packageData.name,
                    customerPhone || null,
                    customerName || null,
                    packageData.customerPrice,
                    packageData.commissionAmount,
                    packageData.agentPrice,
                    packageData.commissionAmount
                ]);
                const lastSaleID = saleResult.lastID;

                // Atomic balance deduction inside transaction (prevents negative-balance race)
                const balanceUpdate = await db.run(
                    `UPDATE agent_balances SET balance = balance - ?, last_updated = (datetime('now', '+7 hours')) WHERE agent_id = ? AND balance >= ?`,
                    [packageData.agentPrice, agentId, packageData.agentPrice]
                );
                if (!balanceUpdate || balanceUpdate.changes === 0) {
                    throw new Error('Saldo tidak cukup');
                }

                // Record transaction
                const insertTransactionSql = `
                    INSERT INTO agent_transactions (agent_id, transaction_type, amount, description, reference_id)
                    VALUES (?, 'voucher_sale', ?, ?, ?)
                `;
                
                await db.run(insertTransactionSql, [
                    agentId,
                    -packageData.agentPrice,
                    `Penjualan voucher ${packageData.name} (Customer: Rp ${packageData.customerPrice.toLocaleString()})`,
                    voucherCode
                ]);

                return { lastSaleID };
            });

            // After successful DB commit, add to Mikrotik
            const { lastSaleID } = result;
            try {
                const { addHotspotUser } = require('./mikrotik');
                const agent = await this.getAgentById(agentId);
                const hotspotProfile = packageData.hotspotProfile || 'default';
                
                let mikrotikUsername, mikrotikPassword;
                const accountType = packageData.accountType || 'voucher';
                
                if (accountType === 'member') {
                    mikrotikUsername = `M${voucherCode}`;
                    mikrotikPassword = voucherCode; // voucherPassword was voucherCode
                } else {
                    mikrotikUsername = voucherCode;
                    mikrotikPassword = voucherCode;
                }
                
                const agentComment = agent ? this.createAgentComment(agent.name, agent.phone, packageData.name) : `Voucher ${packageData.name}`;
                
                const mikrotikResult = await addHotspotUser(mikrotikUsername, mikrotikPassword, hotspotProfile, agentComment);
                const newBalance = await this.getAgentBalance(agentId);

                return { 
                    success: true, 
                    voucherCode,
                    packageName: packageData.name,
                    customerPrice: packageData.customerPrice,
                    agentPrice: packageData.agentPrice,
                    commissionAmount: packageData.commissionAmount,
                    newBalance: newBalance,
                    mikrotikUsername,
                    mikrotikPassword,
                    accountType,
                    saleId: lastSaleID,
                    mikrotikAdded: mikrotikResult.success,
                    mikrotikError: mikrotikResult.success ? null : mikrotikResult.message
                };
            } catch (mikrotikError) {
                console.error('❌ Error saat menambahkan voucher ke Mikrotik:', mikrotikError.message);
                const newBalance = await this.getAgentBalance(agentId);
                return { 
                    success: true, 
                    voucherCode,
                    packageName: packageData.name,
                    customerPrice: packageData.customerPrice,
                    agentPrice: packageData.agentPrice,
                    commissionAmount: packageData.commissionAmount,
                    newBalance: newBalance,
                    saleId: lastSaleID,
                    mikrotikAdded: false,
                    mikrotikError: mikrotikError.message
                };
            }
        } catch (error) {
            console.error('Error in sellVoucher:', error);
            return { success: false, message: error.message };
        }
    }

    generateVoucherCode(packageData = null) {
        let digitType = 'mixed';
        let length = 8;
        let accountType = 'voucher';
        
        // Use package settings if available
        if (packageData) {
            digitType = packageData.voucherDigitType || 'mixed';
            length = packageData.voucherLength || 8;
            accountType = packageData.accountType || 'voucher';
        }
        
        // Define character sets
        let chars = '';
        switch (digitType) {
            case 'numbers':
                chars = '0123456789';
                break;
            case 'letters':
                chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
                break;
            case 'mixed':
            default:
                chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
                break;
        }
        
        // Generate random voucher code
        let result = '';
        for (let i = 0; i < length; i++) {
            result += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        
        // Add prefix based on account type
        if (accountType === 'member') {
            return `M${result}`;
        } else {
            return `V${result}`;
        }
    }

    // Helper function to create optimized agent comment for Mikrotik
    createAgentComment(agentName, agentPhone, packageName) {
        const maxLength = 150; // Conservative limit for Mikrotik
        
        // Clean and optimize agent name
        let optimizedName = agentName.trim();
        if (optimizedName.length > 25) {
            optimizedName = optimizedName.substring(0, 22) + '...';
        }
        
        // Clean phone number (remove non-numeric characters and take last 12 digits)
        const cleanPhone = agentPhone.replace(/[^0-9]/g, '').slice(-12);
        
        // Clean and optimize package name
        let optimizedPackage = packageName.trim();
        if (optimizedPackage.length > 20) {
            optimizedPackage = optimizedPackage.substring(0, 17) + '...';
        }
        
        // Create comment
        let comment = `vc Agent: ${optimizedName} (${cleanPhone}) - ${optimizedPackage}`;
        
        // If still too long, use abbreviated format
        if (comment.length > maxLength) {
            comment = `vc Agt: ${optimizedName.substring(0, 15)} (${cleanPhone}) - ${optimizedPackage.substring(0, 15)}`;
        }
        
        return comment;
    }

    // ===== MONTHLY PAYMENT METHODS =====

    async processMonthlyPayment(agentId, customerId, invoiceId, paymentAmount, paymentMethod = 'cash') {
        try {
            return await dbService.dbTransaction(async (db) => {
                // Verify invoice ownership, unpaid status, and full required amount inside transaction
                const invoice = await db.get(
                    `SELECT id, customer_id, amount, amount_paid, status FROM invoices WHERE id = ? AND customer_id = ?`,
                    [invoiceId, customerId]
                );
                if (!invoice) {
                    return { success: false, message: 'Invoice tidak ditemukan' };
                }
                if (invoice.status === 'paid') {
                    return { success: false, message: 'Tagihan sudah lunas' };
                }
                const expectedRemaining = Math.max(0, Number(invoice.amount || 0) - Number(invoice.amount_paid || 0));
                const requestedAmount = Number(paymentAmount);
                if (isNaN(requestedAmount) || requestedAmount <= 0 || requestedAmount + 1 < expectedRemaining) {
                    return { success: false, message: `Jumlah pembayaran tidak mencukupi tagihan (Dibutuhkan: Rp ${expectedRemaining.toLocaleString()})` };
                }
                const finalPayAmount = expectedRemaining > 0 ? expectedRemaining : requestedAmount;

                // Get agent commission rate and current balance
                const getAgentSql = `
                    SELECT a.commission_rate, ab.balance 
                    FROM agents a 
                    LEFT JOIN agent_balances ab ON a.id = ab.agent_id 
                    WHERE a.id = ? AND a.status = 'active'
                `;
                const agent = await db.get(getAgentSql, [agentId]);

                if (!agent) {
                    throw new Error('Agent tidak ditemukan atau tidak aktif');
                }

                const currentBalance = agent.balance || 0;
                const commission = (finalPayAmount * agent.commission_rate / 100);

                // Atomic check-and-deduct: balance >= finalPayAmount
                const netDelta = finalPayAmount - commission;
                const balUpdate = await db.run(
                    `UPDATE agent_balances SET balance = balance - ? + ?, last_updated = (datetime('now', '+7 hours')) WHERE agent_id = ? AND balance >= ?`,
                    [finalPayAmount, commission, agentId, finalPayAmount]
                );
                if (!balUpdate || balUpdate.changes === 0) {
                    return { 
                        success: false, 
                        message: `Saldo tidak cukup. Saldo tersedia: Rp ${currentBalance.toLocaleString()}, Dibutuhkan: Rp ${finalPayAmount.toLocaleString()}` 
                    };
                }

                // Atomically mark invoice as PAID (only if not already paid)
                const invUpdate = await db.run(
                    `UPDATE invoices SET status = 'paid', amount_paid = amount, payment_date = (datetime('now', '+7 hours')), payment_method = ? WHERE id = ? AND customer_id = ? AND status != 'paid'`,
                    [paymentMethod, invoiceId, customerId]
                );
                if (!invUpdate || invUpdate.changes === 0) {
                    throw new Error('Tagihan sudah diproses sebelumnya');
                }

                // Insert monthly payment record
                const insertPaymentSql = `
                    INSERT INTO agent_monthly_payments 
                    (agent_id, customer_id, invoice_id, payment_amount, commission_amount, payment_method)
                    VALUES (?, ?, ?, ?, ?, ?)
                `;
                
                await db.run(insertPaymentSql, [
                    agentId, customerId, invoiceId, finalPayAmount, commission, paymentMethod
                ]);

                // Record transaction untuk pemotongan saldo
                const insertDeductionSql = `
                    INSERT INTO agent_transactions (agent_id, transaction_type, amount, description, reference_id)
                    VALUES (?, 'monthly_payment', ?, ?, ?)
                `;
                await db.run(insertDeductionSql, [
                    agentId,
                    -finalPayAmount, 
                    `Pembayaran pelanggan (ID: ${customerId})`,
                    invoiceId.toString()
                ]);

                // Record transaction untuk komisi
                const insertCommissionSql = `
                    INSERT INTO agent_transactions (agent_id, transaction_type, amount, description, reference_id)
                    VALUES (?, 'commission', ?, ?, ?)
                `;
                await db.run(insertCommissionSql, [
                    agentId,
                    commission,
                    `Komisi pembayaran (${agent.commission_rate}%)`,
                    invoiceId.toString()
                ]);

                return { 
                    success: true, 
                    commission,
                    paymentAmount: finalPayAmount,
                    newBalance: currentBalance - netDelta
                };
            });
        } catch (error) {
            logger.error(`[AGENT] Error in processMonthlyPayment:`, error);
            throw error;
        }
    }

    // ===== PARTIAL PAYMENT METHODS =====

    async processPartialPayment(agentId, customerId, paymentAmount, paymentMethod = 'cash') {
        try {
            return await dbService.dbTransaction(async (db) => {
                // Get agent commission rate and current balance
                const getAgentSql = `
                    SELECT a.commission_rate, ab.balance 
                    FROM agents a 
                    LEFT JOIN agent_balances ab ON a.id = ab.agent_id 
                    WHERE a.id = ?
                `;
                const agent = await db.get(getAgentSql, [agentId]);

                if (!agent) {
                    throw new Error('Agent tidak ditemukan');
                }

                const currentBalance = agent.balance || 0;

                // Cek apakah saldo cukup
                if (currentBalance < paymentAmount) {
                    return { 
                        success: false, 
                        message: `Saldo tidak cukup. Saldo tersedia: Rp ${currentBalance.toLocaleString()}, Dibutuhkan: Rp ${paymentAmount.toLocaleString()}` 
                    };
                }

                // Get unpaid/partial invoices for this customer (oldest first)
                const getInvoicesSql = `
                    SELECT id, amount, (amount - IFNULL(amount_paid, 0) - IFNULL(discount, 0)) as remaining_debt
                    FROM invoices 
                    WHERE customer_id = ? AND status IN ('unpaid', 'partial')
                    ORDER BY due_date ASC, id ASC
                `;
                
                const invoices = await db.all(getInvoicesSql, [customerId]);

                if (!invoices || invoices.length === 0) {
                    return { 
                        success: false, 
                        message: 'Tidak ada tagihan tertunggak untuk pelanggan ini' 
                    };
                }

                let remaining = paymentAmount;
                const paidInvoices = [];
                let totalCommission = 0;

                for (const invoice of invoices) {
                    if (remaining <= 0) break;
                    
                    const debt = parseFloat(invoice.remaining_debt);
                    if (remaining >= debt) {
                        // Pay full debt of this invoice
                        await db.run(`UPDATE invoices SET status = 'paid', amount_paid = amount - IFNULL(discount, 0), payment_date = (datetime('now', '+7 hours')) WHERE id = ?`, [invoice.id]);
                        paidInvoices.push({ id: invoice.id, amount: debt, status: 'paid' });
                        totalCommission += (debt * agent.commission_rate / 100);
                        remaining -= debt;
                    } else {
                        // Partial payment to this invoice
                        await db.run(`UPDATE invoices SET status = 'partial', amount_paid = IFNULL(amount_paid, 0) + ?, payment_date = (datetime('now', '+7 hours')) WHERE id = ?`, [remaining, invoice.id]);
                        paidInvoices.push({ id: invoice.id, amount: remaining, status: 'partial' });
                        totalCommission += (remaining * agent.commission_rate / 100);
                        remaining = 0;
                    }
                }

                // Update agent balance
                await db.run(`UPDATE agent_balances SET balance = balance - ? + ?, last_updated = (datetime('now', '+7 hours')) WHERE agent_id = ?`, 
                    [paymentAmount, totalCommission, agentId]);

                // Record transactions
                const insertTransactionSql = `
                    INSERT INTO agent_transactions (agent_id, transaction_type, amount, description, reference_id)
                    VALUES (?, ?, ?, ?, ?)
                `;
                await db.run(insertTransactionSql, [
                    agentId, 
                    'monthly_payment', 
                    -paymentAmount, 
                    `Pembayaran parsial pelanggan (ID: ${customerId})`,
                    paidInvoices.map(inv => inv.id).join(',')
                ]);
                
                await db.run(insertTransactionSql, [
                    agentId, 
                    'commission', 
                    totalCommission, 
                    `Komisi pembayaran parsial (${agent.commission_rate}%)`,
                    paidInvoices.map(inv => inv.id).join(',')
                ]);

                return { 
                    success: true, 
                    commission: totalCommission,
                    paymentAmount,
                    paidInvoices,
                    newBalance: currentBalance - paymentAmount + totalCommission
                };
            });
        } catch (error) {
            logger.error(`[AGENT] Error in processPartialPayment:`, error);
            throw error;
        }
    }

    // ===== BALANCE REQUEST METHODS =====

    async requestBalance(agentId, amount) {
        // Handle optional notes parameter
        const notes = arguments.length > 2 ? arguments[2] : null;
        
        return new Promise((resolve, reject) => {
            const sql = `
                INSERT INTO agent_balance_requests (agent_id, amount, admin_notes)
                VALUES (?, ?, ?)
            `;
            
            this.db.run(sql, [agentId, amount, notes], (err) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve({ success: true, requestId: this.lastID });
            });
        });
    }

    async getBalanceRequests(status = null) {
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT abr.*, a.name as agent_name, a.phone as agent_phone
                FROM agent_balance_requests abr
                JOIN agents a ON abr.agent_id = a.id
            `;
            
            const params = [];
            if (status) {
                sql += ' WHERE abr.status = ?';
                params.push(status);
            }
            
            sql += ' ORDER BY abr.requested_at DESC';
            
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(rows);
            });
        });
    }

    async approveBalanceRequest(requestId, adminId, notes = null) {
        try {
            return await dbService.dbTransaction(async (db) => {
                // Get request details
                const getRequestSql = 'SELECT * FROM agent_balance_requests WHERE id = ?';
                const request = await db.get(getRequestSql, [requestId]);

                if (!request) {
                    throw new Error('Request tidak ditemukan');
                }

                if (request.status !== 'pending') {
                    return { success: false, message: 'Request sudah diproses' };
                }

                // Update request status
                const updateRequestSql = `
                    UPDATE agent_balance_requests 
                    SET status = 'approved', processed_at = (datetime('now', '+7 hours')), processed_by = ?, admin_notes = ?
                    WHERE id = ?
                `;
                await db.run(updateRequestSql, [adminId, notes, requestId]);

                // Update agent balance
                const updateBalanceSql = `
                    UPDATE agent_balances 
                    SET balance = balance + ?, last_updated = (datetime('now', '+7 hours')) 
                    WHERE agent_id = ?
                `;
                await db.run(updateBalanceSql, [request.amount, request.agent_id]);

                // Record transaction
                const insertTransactionSql = `
                    INSERT INTO agent_transactions (agent_id, transaction_type, amount, description, reference_id)
                    VALUES (?, 'deposit', ?, ?, ?)
                `;
                const txResult = await db.run(insertTransactionSql, [
                    request.agent_id,
                    request.amount,
                    `Top up saldo via admin (Request ID: ${requestId})`,
                    requestId.toString()
                ]);

                // Record notification for agent
                const insertNotifSql = `
                    INSERT INTO agent_notifications (agent_id, notification_type, title, message)
                    VALUES (?, 'request_approved', ?, ?)
                `;
                await db.run(insertNotifSql, [
                    request.agent_id,
                    'request_approved',
                    'Top Up Disetujui',
                    `Request top up saldo sebesar Rp ${request.amount.toLocaleString()} telah disetujui.`
                ]);

                return { 
                    success: true, 
                    amount: request.amount, 
                    agentId: request.agent_id,
                    transactionId: txResult.lastID
                };
            });
        } catch (error) {
            logger.error(`[AGENT] Error approving balance request ${requestId}:`, error);
            throw error;
        }
    }

    // ===== NOTIFICATION METHODS =====

    async createNotification(agentId, type, title, message) {
        return new Promise((resolve, reject) => {
            const sql = `
                INSERT INTO agent_notifications (agent_id, notification_type, title, message)
                VALUES (?, ?, ?, ?)
            `;
            
            this.db.run(sql, [agentId, type, title, message], (err) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve({ success: true, notificationId: this.lastID });
            });
        });
    }

    async getAgentNotifications(agentId, limit = 50) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT * FROM agent_notifications 
                WHERE agent_id = ? 
                ORDER BY created_at DESC 
                LIMIT ?
            `;
            
            this.db.all(sql, [agentId, limit], (err, rows) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(rows);
            });
        });
    }

    async markNotificationAsRead(notificationId, agentId = null) {
        if (!agentId) {
            return { success: false, message: 'Unauthorized notification access' };
        }
        return new Promise((resolve, reject) => {
            const sql = 'UPDATE agent_notifications SET is_read = 1 WHERE id = ? AND agent_id = ?';
            this.db.run(sql, [notificationId, agentId], function(err) {
                if (err) {
                    reject(err);
                    return;
                }
                resolve({ success: this.changes > 0 });
            });
        });
    }

    // ===== REPORTING METHODS =====


    async getAgentVoucherSales(agentId, limit = 100, offset = 0) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT * FROM agent_voucher_sales 
                WHERE agent_id = ? 
                ORDER BY sold_at DESC 
                LIMIT ? OFFSET ?
            `;
            
            this.db.all(sql, [agentId, limit, offset], (err, rows) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(rows);
            });
        });
    }

    async getAgentMonthlyPayments(agentId, limit = 100, offset = 0) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT amp.*, c.name as customer_name, c.phone as customer_phone
                FROM agent_monthly_payments amp
                LEFT JOIN customers c ON amp.customer_id = c.id
                WHERE amp.agent_id = ? 
                ORDER BY amp.paid_at DESC 
                LIMIT ? OFFSET ?
            `;
            
            this.db.all(sql, [agentId, limit, offset], (err, rows) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(rows);
            });
        });
    }

    // ===== STATISTICS METHODS =====

    async getAgentStats(agentId) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    (SELECT balance FROM agent_balances WHERE agent_id = ?) as current_balance,
                    (SELECT COUNT(*) FROM agent_voucher_sales WHERE agent_id = ?) as total_vouchers,
                    (SELECT COUNT(*) FROM agent_monthly_payments WHERE agent_id = ?) as total_payments,
                    (SELECT SUM(commission) FROM agent_voucher_sales WHERE agent_id = ?) as voucher_commission,
                    (SELECT SUM(commission_amount) FROM agent_monthly_payments WHERE agent_id = ?) as payment_commission,
                    (SELECT SUM(agent_price) FROM agent_voucher_sales WHERE agent_id = ?) as total_spent_vouchers,
                    (SELECT SUM(price) FROM agent_voucher_sales WHERE agent_id = ?) as total_sales_value
            `;
            
            this.db.get(sql, [agentId, agentId, agentId, agentId, agentId, agentId, agentId], (err, row) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(row);
            });
        });
    }

    // ===== UTILITY METHODS =====

    async getAllAgents() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT a.*, ab.balance 
                FROM agents a 
                LEFT JOIN agent_balances ab ON a.id = ab.agent_id
                ORDER BY a.created_at DESC
            `;
            
            this.db.all(sql, [], (err, rows) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(rows);
            });
        });
    }

    async getAgentById(agentId) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT a.*, ab.balance 
                FROM agents a 
                LEFT JOIN agent_balances ab ON a.id = ab.agent_id
                WHERE a.id = ?
            `;
            
            this.db.get(sql, [agentId], (err, row) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(row);
            });
        });
    }

    async getAgentByUsername(username) {
        return new Promise((resolve, reject) => {
            const sql = 'SELECT * FROM agents WHERE username = ?';
            this.db.get(sql, [username], (err, row) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(row);
            });
        });
    }

    async getAgentByNameOrUsername(identifier) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT a.*, ab.balance 
                FROM agents a 
                LEFT JOIN agent_balances ab ON a.id = ab.agent_id
                WHERE LOWER(a.username) = LOWER(?) OR LOWER(a.name) = LOWER(?)
            `;
            
            this.db.get(sql, [identifier, identifier], (err, row) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(row);
            });
        });
    }

    async getAgentByPhone(phone) {
        const { generatePhoneVariants } = require('../utils/phone');
        const variants = generatePhoneVariants(phone);
        if (variants.length === 0) return null;
        return new Promise((resolve, reject) => {
            const sql = `SELECT * FROM agents WHERE phone IN (${variants.map(() => '?').join(',')}) AND status = "active" LIMIT 1`;
            this.db.get(sql, variants, (err, row) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(row || null);
            });
        });
    }

    async createAdminNotification(type, title, message, agentId = null) {
        return new Promise((resolve, reject) => {
            const sql = `
                INSERT INTO admin_notifications (type, title, message, agent_id, status, created_at)
                VALUES (?, ?, ?, ?, 'unread', (datetime('now', '+7 hours')))
            `;
            this.db.run(sql, [type, title, message, agentId], (err) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve({ success: true, notificationId: this.lastID });
            });
        });
    }

    // Update agent status
    async updateAgentStatus(agentId, status) {
        return new Promise((resolve, reject) => {
            const sql = `UPDATE agents SET status = ?, updated_at = (datetime('now', '+7 hours')) WHERE id = ?`;
            this.db.run(sql, [status, agentId], (err) => {
                if (err) {
                    reject(err);
                    return;
                }
                if (this.changes === 0) {
                    resolve({ success: false, message: 'Agent tidak ditemukan' });
                } else {
                    resolve({ success: true, message: 'Status agent berhasil diubah' });
                }
            });
        });
    }

    // Update agent
    async updateAgent(agentId, agentData) {
        return new Promise((resolve, reject) => {
            let sql = `UPDATE agents SET username = ?, name = ?, phone = ?, email = ?, address = ?, status = ?, updated_at = (datetime('now', '+7 hours'))`;
            let params = [agentData.username, agentData.name, agentData.phone, agentData.email, agentData.address, agentData.status];

            if (agentData.commission_rate !== undefined && agentData.commission_rate !== null && agentData.commission_rate !== '') {
                sql += ', commission_rate = ?';
                params.push(Number(agentData.commission_rate));
            }
            
            // Add password update if provided
            if (agentData.password) {
                const bcrypt = require('bcrypt');
                const hashedPassword = bcrypt.hashSync(agentData.password, 10);
                sql += ', password = ?';
                params.push(hashedPassword);
            }
            
            sql += ' WHERE id = ?';
            params.push(agentId);
            
            this.db.run(sql, params, function (err) {
                if (err) {
                    reject(err);
                    return;
                }
                if (this.changes === 0) {
                    resolve({ success: false, message: 'Agent tidak ditemukan' });
                } else {
                    resolve({ success: true, message: 'Agent berhasil diupdate' });
                }
            });
        });
    }

    // Add balance to agent
    async addBalance(agentId, amount, notes = 'Saldo ditambahkan oleh admin') {
        return await dbService.dbTransaction(async (db) => {
            // First, check if agent_balance record exists
            const checkBalanceSql = 'SELECT balance FROM agent_balances WHERE agent_id = ?';
            const row = await db.get(checkBalanceSql, [agentId]);

            if (row) {
                // Update existing balance
                const updateBalanceSql = `
                    UPDATE agent_balances 
                    SET balance = balance + ?, last_updated = (datetime('now', '+7 hours')) 
                    WHERE agent_id = ?
                `;
                await db.run(updateBalanceSql, [amount, agentId]);
            } else {
                // Insert new balance record
                const insertBalanceSql = `
                    INSERT INTO agent_balances (agent_id, balance, last_updated)
                    VALUES (?, ?, (datetime('now', '+7 hours')))
                `;
                await db.run(insertBalanceSql, [agentId, amount]);
            }

            // Record transaction
            const insertTransactionSql = `
                INSERT INTO agent_transactions (agent_id, transaction_type, amount, description, reference_id)
                VALUES (?, 'deposit', ?, ?, ?)
            `;
            
            const txResult = await db.run(insertTransactionSql, [
                agentId,
                amount,
                notes,
                'ADMIN_' + Date.now()
            ]);

            return { 
                success: true, 
                message: 'Saldo berhasil ditambahkan',
                transactionId: txResult.lastID
            };
        });
    }

    // Delete agent and all related data
    async deleteAgent(agentId) {
        return await dbService.dbTransaction(async (db) => {
            // Delete in correct order to respect foreign key constraints
            const deleteQueries = [
                'DELETE FROM agent_voucher_sales WHERE agent_id = ?',
                'DELETE FROM agent_balances WHERE agent_id = ?',
                'DELETE FROM agent_notifications WHERE agent_id = ?',
                'DELETE FROM agent_transactions WHERE agent_id = ?',
                'DELETE FROM agent_monthly_payments WHERE agent_id = ?',
                'DELETE FROM agent_balance_requests WHERE agent_id = ?',
                'DELETE FROM agents WHERE id = ?'
            ];
            
            for (const query of deleteQueries) {
                await db.run(query, [agentId]);
            }

            return { success: true, message: 'Agent dan semua data terkait berhasil dihapus' };
        });
    }

    async getAgentStatistics(agentId) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    -- Total voucher sales
                    (SELECT COUNT(*) FROM agent_voucher_sales WHERE agent_id = ?) as total_voucher_sales,
                    (SELECT COALESCE(SUM(price), 0) FROM agent_voucher_sales WHERE agent_id = ?) as total_voucher_revenue,
                    (SELECT COALESCE(SUM(commission), 0) FROM agent_voucher_sales WHERE agent_id = ?) as total_commission_earned,
                    
                    -- Total monthly payments
                    (SELECT COUNT(*) FROM agent_monthly_payments WHERE agent_id = ?) as total_monthly_payments,
                    (SELECT COALESCE(SUM(payment_amount), 0) FROM agent_monthly_payments WHERE agent_id = ?) as total_payment_amount,
                    
                    -- Balance requests
                    (SELECT COUNT(*) FROM agent_balance_requests WHERE agent_id = ?) as total_balance_requests,
                    (SELECT COALESCE(SUM(amount), 0) FROM agent_balance_requests WHERE agent_id = ? AND status = 'approved') as total_approved_requests,
                    
                    -- Recent activity (last 30 days)
                    (SELECT COUNT(*) FROM agent_voucher_sales WHERE agent_id = ? AND sold_at >= datetime('now', '-30 days')) as recent_voucher_sales,
                    (SELECT COUNT(*) FROM agent_monthly_payments WHERE agent_id = ? AND paid_at >= datetime('now', '-30 days')) as recent_payments,
                    
                    -- Current balance
                    (SELECT COALESCE(balance, 0) FROM agent_balances WHERE agent_id = ?) as current_balance
            `;
            
            this.db.get(sql, [
                agentId, agentId, agentId,  // voucher sales
                agentId, agentId,          // monthly payments  
                agentId, agentId,          // balance requests
                agentId, agentId,          // recent activity
                agentId                    // current balance
            ], (err, row) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(row);
            });
        });
    }

    // Get balance request statistics
    async getBalanceRequestStats() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    COUNT(*) as total,
                    SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
                    SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) as approved,
                    SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) as rejected
                FROM agent_balance_requests
            `;
            
            this.db.get(sql, [], (err, row) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(row);
            });
        });
    }

    // Get voucher sales statistics
    async getVoucherSalesStats() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    COUNT(*) as total,
                    COALESCE(SUM(price), 0) as total_value
                FROM agent_voucher_sales
            `;
            
            this.db.get(sql, [], (err, row) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(row);
            });
        });
    }

    // Get monthly payment statistics
    async getMonthlyPaymentStats() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    COUNT(*) as total,
                    COALESCE(SUM(payment_amount), 0) as total_value
                FROM agent_monthly_payments
            `;
            
            this.db.get(sql, [], (err, row) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(row);
            });
        });
    }

    // ===== WHATSAPP COMMAND METHODS =====

    async getAgentByPhone(phone) {
        const { generatePhoneVariants } = require('../utils/phone');
        const variants = generatePhoneVariants(phone);
        if (variants.length === 0) return null;
        return new Promise((resolve, reject) => {
            const sql = `SELECT * FROM agents WHERE phone IN (${variants.map(() => '?').join(',')}) AND status = "active" LIMIT 1`;
            this.db.get(sql, variants, (err, row) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(row || null);
            });
        });
    }

    async getAvailablePackages() {
        return new Promise((resolve, reject) => {
            // Get packages from voucher_pricing
            const sql = 'SELECT * FROM voucher_pricing WHERE is_active = 1 ORDER BY customer_price ASC';
            this.db.all(sql, [], (err, rows) => {
                if (err) {
                    reject(err);
                    return;
                }
                
                  // Transform to package format
                  const packages = rows.map(row => ({
                      id: row.id,
                      name: row.package_name,
                      customerPrice: row.customer_price,
                      agentPrice: row.agent_price,
                      commissionAmount: row.commission_amount,
                      duration: row.duration,
                      durationType: row.duration_type || 'hours',
                      description: row.description,
                      voucherDigitType: row.voucher_digit_type || 'mixed',
                      voucherLength: row.voucher_length || 8,
                      accountType: row.account_type || 'voucher'
                  }));

                resolve(packages);
            });
        });
    }

    async getPackageById(packageId) {
        return new Promise((resolve, reject) => {
            const sql = 'SELECT * FROM voucher_pricing WHERE id = ? AND is_active = 1';
            this.db.get(sql, [packageId], (err, row) => {
                if (err) {
                    reject(err);
                    return;
                }
                
                if (!row) {
                    resolve(null);
                    return;
                }
                
                  // Transform to package format
                  const packageData = {
                      id: row.id,
                      name: row.package_name,
                      customerPrice: row.customer_price,
                      agentPrice: row.agent_price,
                      commissionAmount: row.commission_amount,
                      duration: row.duration,
                      description: row.description,
                      voucherDigitType: row.voucher_digit_type || 'mixed',
                      voucherLength: row.voucher_length || 8,
                      accountType: row.account_type || 'voucher',
                      hotspotProfile: row.hotspot_profile || 'default'
                  };

                resolve(packageData);
            });
        });
    }



    async processPayment(agentId, customerName, customerPhone, amount) {
        return await dbService.dbTransaction(async (db) => {
            // Update agent balance (add)
            const updateBalanceSql = `
                UPDATE agent_balances 
                SET balance = balance + ?, last_updated = (datetime('now', '+7 hours')) 
                WHERE agent_id = ?
            `;
            await db.run(updateBalanceSql, [amount, agentId]);

            // Record transaction
            const transactionSql = `
                INSERT INTO agent_transactions 
                (agent_id, transaction_type, amount, description)
                VALUES (?, 'monthly_payment', ?, ?)
            `;
            await db.run(transactionSql, [agentId, amount, `Pembayaran dari ${customerName} (${customerPhone})`]);

            // Get new balance
            const balanceRow = await db.get('SELECT balance FROM agent_balances WHERE agent_id = ?', [agentId]);
            
            return { 
                success: true, 
                newBalance: balanceRow ? balanceRow.balance : 0 
            };
        });
    }



    async getAgentTransactions(agentId, page = 1, limit = 20, filter = 'all') {
        return new Promise((resolve, reject) => {
            const offset = (page - 1) * limit;
            let whereClause = 'WHERE t.agent_id = ?';
            let params = [agentId];
            
            // Add filter conditions
            if (filter === 'voucher') {
                whereClause += ' AND t.transaction_type = "voucher_sale"';
            } else if (filter === 'payment') {
                whereClause += ' AND t.transaction_type = "monthly_payment"';
            } else if (filter === 'balance') {
                whereClause += ' AND (t.transaction_type = "deposit" OR t.transaction_type = "withdrawal" OR t.transaction_type = "balance_request")';
            }
            
            const sql = `
                SELECT 
                    t.*,
                    avs.voucher_code,
                    avs.package_name,
                    avs.customer_phone,
                    avs.customer_name,
                    avs.price as voucher_price,
                    avs.commission as voucher_commission,
                    avs.agent_price,
                    avs.commission_amount
                FROM agent_transactions t
                LEFT JOIN agent_voucher_sales avs ON t.reference_id = avs.voucher_code AND t.transaction_type = 'voucher_sale'
                ${whereClause}
                ORDER BY t.created_at DESC 
                LIMIT ? OFFSET ?
            `;
            
            params.push(limit, offset);
            
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                    return;
                }
                
                // Get total count for pagination
                let countSql = `SELECT COUNT(*) as total FROM agent_transactions t ${whereClause.replace('t.', '')}`;
                this.db.get(countSql, [agentId], (countErr, countRow) => {
                    if (countErr) {
                        reject(countErr);
                        return;
                    }
                    
                    resolve({
                        data: rows || [],
                        pagination: {
                            page: page,
                            limit: limit,
                            total: countRow.total,
                            pages: Math.ceil(countRow.total / limit)
                        }
                    });
                });
            });
        });
    }

    close() {
        this.db.close();
    }
}

module.exports = AgentManager;

