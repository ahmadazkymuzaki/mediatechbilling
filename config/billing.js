const path = require('path');
const fs = require('fs');
const sqlite3 = require('sqlite3').verbose();
const PaymentGatewayManager = require('./paymentGateway');
const logger = require('./logger'); // Added logger import
const adminNotificationService = require('../services/adminNotificationService');
const db = require('../services/database');
const dbService = require('../services/dbService');
const { getCompanyHeader } = require('./message-templates');
const { getSetting } = require('./settingsManager');
const auditService = require('../services/auditService');
const { parsePhone, toE164, generatePhoneVariants } = require('../utils/phone');

class BillingManager {
    constructor() {
        this.db = db;
        this.paymentGateway = new PaymentGatewayManager();
        this.initDatabase();
    }

    // Collector Coverage Area Management
    async getCollectorCoverageAreas(collectorId) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT ca.* 
                FROM coverage_areas ca
                JOIN collector_coverage_areas cca ON ca.id = cca.coverage_area_id
                WHERE cca.collector_id = ?
            `;
            this.db.all(sql, [collectorId], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    async setCollectorCoverageAreas(collectorId, areaIds) {
        return dbService.dbTransaction(async (db) => {
            await db.run('DELETE FROM collector_coverage_areas WHERE collector_id = ?', [collectorId]);

            if (areaIds && areaIds.length > 0) {
                const placeholders = areaIds.map(() => '(?, ?)').join(',');
                const sql = `INSERT INTO collector_coverage_areas (collector_id, coverage_area_id) VALUES ${placeholders}`;
                const params = [];
                areaIds.forEach(id => {
                    params.push(collectorId, id);
                });

                await db.run(sql, params);
            }

            return { success: true, collector_id: collectorId, areas: areaIds };
        });
    }

    // Technician Coverage Area Management
    async getTechnicianCoverageAreas(technicianId) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT ca.* 
                FROM coverage_areas ca
                JOIN technician_coverage_areas tca ON ca.id = tca.coverage_area_id
                WHERE tca.technician_id = ?
            `;
            this.db.all(sql, [technicianId], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    async setTechnicianCoverageAreas(technicianId, areaIds) {
        return dbService.dbTransaction(async (db) => {
            await db.run('DELETE FROM technician_coverage_areas WHERE technician_id = ?', [technicianId]);

            if (areaIds && areaIds.length > 0) {
                // Check if 'all' is explicitly handled or just pass through
                const placeholders = areaIds.map(() => '(?, ?)').join(',');
                const sql = `INSERT INTO technician_coverage_areas (technician_id, coverage_area_id) VALUES ${placeholders}`;
                const params = [];
                areaIds.forEach(id => {
                    params.push(technicianId, id);
                });

                await db.run(sql, params);
            }

            return { success: true, technician_id: technicianId, areas: areaIds };
        });
    }

    // Hot-reload payment gateway configuration from settings.json
    reloadPaymentGateway() {
        try {
            const result = this.paymentGateway.reload();
            return result;
        } catch (e) {
            try { logger.error('[BILLING] Failed to reload payment gateways:', e.message); } catch (_) { }
            return { error: true, message: e.message };
        }
    }

    async getCoverageAreas() {
        return new Promise((resolve, reject) => {
            this.db.all("SELECT * FROM coverage_areas ORDER BY name", (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    async getTechnicians() {
        return new Promise((resolve, reject) => {
            this.db.all("SELECT id, name, phone, role FROM technicians WHERE is_active = 1 ORDER BY name", (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    async setCustomerStatusById(id, status) {
        return new Promise(async (resolve, reject) => {
            try {
                const existing = await this.getCustomerById(id);
                if (!existing) return reject(new Error('Customer not found'));
                const sql = `UPDATE customers SET status = ? WHERE id = ?`;
                this.db.run(sql, [status, id], function (err) {
                    if (err) return reject(err);
                    try {
                        logger.info(`[BILLING] setCustomerStatusById: id=${id}, username=${existing.username}, from=${existing.status} -> to=${status}`);
                    } catch (_) { }
                    resolve({ id, status });
                });
            } catch (e) {
                reject(e);
            }
        });
    }

    initDatabase() {
        // Enable foreign keys explicitly for this connection instance
        this.db.run("PRAGMA foreign_keys = ON", (err) => {
            if (err) logger.error('[BILLING] Error enabling foreign keys:', err.message);
        });

        // Ensure updated_at exists in core tables before any other operations
        // This prevents trigger errors during subsequent updates
        const coreTables = ['invoices', 'transactions', 'payments', 'customers', 'collectors', 'technicians', 'expenses'];
        
        let completed = 0;
        coreTables.forEach(table => {
            this.db.run(`ALTER TABLE ${table} ADD COLUMN updated_at DATETIME`, (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                    console.log(`[MIGRATION] Error adding updated_at to ${table}: ${err.message}`);
                }
                completed++;
                if (completed === coreTables.length) {
                    try {
                        this.createTables();
                        this.addNmsFieldsToCustomers();
                        this.syncODPUsedPorts();
                    } catch (err) {
                        console.error('Error initializing billing data:', err);
                    }
                }
            });
        });
    }

    // Update customer coordinates untuk mapping
    async updateCustomerCoordinates(id, coordinates) {
        return new Promise((resolve, reject) => {
            const { latitude, longitude } = coordinates;

            if (latitude === undefined || longitude === undefined) {
                return reject(new Error('Latitude dan longitude wajib diisi'));
            }

            const sql = `UPDATE customers SET latitude = ?, longitude = ? WHERE id = ?`;
            this.db.run(sql, [latitude, longitude, id], function (err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id, latitude, longitude, changes: this.changes });
                }
            });
        });
    }

    // Get customer by serial number (untuk mapping device)
    async getCustomerBySerialNumber(serialNumber) {
        return new Promise((resolve, reject) => {
            const sql = `SELECT * FROM customers WHERE serial_number = ?`;
            this.db.get(sql, [serialNumber], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row || null);
                }
            });
        });
    }

    // Get customer by PPPoE username (untuk mapping device)
    async getCustomerByPPPoE(pppoeUsername) {
        return new Promise((resolve, reject) => {
            const sql = `SELECT * FROM customers WHERE pppoe_username = ?`;
            this.db.get(sql, [pppoeUsername], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row || null);
                }
            });
        });
    }

    createTables() {
        const tables = [
            // Tabel MikroTik Routers
            `CREATE TABLE IF NOT EXISTS routers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                ip_address TEXT NOT NULL,
                api_port INTEGER DEFAULT 8728,
                username TEXT NOT NULL,
                password TEXT NOT NULL,
                description TEXT,
                is_active BOOLEAN DEFAULT 1,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel paket internet
            `CREATE TABLE IF NOT EXISTS packages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                speed TEXT NOT NULL,
                price DECIMAL(10,2) NOT NULL,
                tax_rate DECIMAL(5,2) DEFAULT 11.00,
                description TEXT,
                pppoe_profile TEXT DEFAULT 'default',
                is_active BOOLEAN DEFAULT 1,
                is_public BOOLEAN DEFAULT 1,
                image_filename TEXT,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel Pengaturan Website (Mini CMS)
            `CREATE TABLE IF NOT EXISTS web_settings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                active_theme TEXT DEFAULT 'modern-dark',
                hero_title TEXT,
                hero_subtitle TEXT,
                about_us TEXT,
                contact_phone TEXT,
                contact_email TEXT,
                contact_address TEXT,
                contact_wa TEXT,
                logo_url TEXT,
                hero_banner_url TEXT,
                is_bot_active INTEGER DEFAULT 1,
                ai_sop_prompt TEXT DEFAULT "Kamu adalah 'Mita', Asisten AI Customer Service MediaTech Digital. Jawablah komplain dengan sopan dan ringkas. Dilarang memberikan harga di luar sistem.",
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,

            // Tabel pelanggan
            `CREATE TABLE IF NOT EXISTS customers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                name TEXT NOT NULL,
                phone TEXT UNIQUE NOT NULL,
                password TEXT,
                whatsapp_lid TEXT UNIQUE,
                pppoe_username TEXT,
                email TEXT,
                address TEXT,
                latitude DECIMAL(10,8),
                longitude DECIMAL(11,8),
                package_id INTEGER,
                pppoe_profile TEXT,
                status TEXT DEFAULT 'active',
                join_date DATETIME DEFAULT (datetime('now', '+7 hours')),
                -- NMS & Connection info
                olt_id INTEGER,
                pon_id INTEGER,
                onu_id INTEGER,
                cable_type TEXT,
                cable_length INTEGER,
                port_number INTEGER,
                cable_status TEXT DEFAULT 'connected',
                cable_notes TEXT,
                bot_status BOOLEAN DEFAULT 1,
                ktp_filename TEXT,
                is_free INTEGER DEFAULT 0,
                pppoe_password TEXT,
                FOREIGN KEY (package_id) REFERENCES packages (id),
                FOREIGN KEY (olt_id) REFERENCES olts (id)
            )`,

            // Tabel tagihan
            `CREATE TABLE IF NOT EXISTS invoices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                customer_id INTEGER, -- Nullable for manual/walk-in
                package_id INTEGER, -- Nullable for manual
                invoice_number TEXT UNIQUE NOT NULL,
                amount DECIMAL(10,2) NOT NULL,
                due_date DATE NOT NULL,
                status TEXT DEFAULT 'unpaid',
                payment_date DATETIME,
                payment_method TEXT DEFAULT 'Manual',
                proof_of_payment TEXT,
                payment_gateway TEXT,
                payment_token TEXT,
                payment_url TEXT,
                payment_status TEXT DEFAULT 'pending',
                notes TEXT,
                base_amount DECIMAL(10,2),
                tax_rate DECIMAL(5,2),
                created_by INTEGER,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                FOREIGN KEY (customer_id) REFERENCES customers (id),
                FOREIGN KEY (package_id) REFERENCES packages (id)
            )`,

            // Tabel pembayaran
            `CREATE TABLE IF NOT EXISTS payments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                invoice_id INTEGER NOT NULL,
                amount DECIMAL(10,2) NOT NULL,
                payment_date DATETIME DEFAULT (datetime('now', '+7 hours')),
                payment_method TEXT NOT NULL,
                reference_number TEXT,
                notes TEXT,
                FOREIGN KEY (invoice_id) REFERENCES invoices (id)
            )`,

            // Tabel transaksi payment gateway
            `CREATE TABLE IF NOT EXISTS payment_gateway_transactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                invoice_id INTEGER NOT NULL,
                gateway TEXT NOT NULL,
                order_id TEXT NOT NULL,
                payment_url TEXT,
                token TEXT,
                amount DECIMAL(10,2) NOT NULL,
                status TEXT DEFAULT 'pending',
                payment_type TEXT,
                fraud_status TEXT,
                payment_data TEXT,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                FOREIGN KEY (invoice_id) REFERENCES invoices (id)
            )`,

            // Tabel WhatsApp Templates
            `CREATE TABLE IF NOT EXISTS whatsapp_templates (
                id TEXT PRIMARY KEY,
                title TEXT,
                template TEXT,
                enabled INTEGER DEFAULT 1,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel expenses untuk pengeluaran
            `CREATE TABLE IF NOT EXISTS expenses (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                description TEXT NOT NULL,
                amount REAL NOT NULL,
                category TEXT NOT NULL,
                expense_date DATE NOT NULL,
                payment_method TEXT,
                notes TEXT,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,

            // Tabel ODP (Optical Distribution Point)
            `CREATE TABLE IF NOT EXISTS odps (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name VARCHAR(100) NOT NULL UNIQUE,
                code VARCHAR(50) NOT NULL UNIQUE,
                latitude DECIMAL(10,8) NOT NULL,
                longitude DECIMAL(11,8) NOT NULL,
                address TEXT,
                capacity INTEGER DEFAULT 64,
                used_ports INTEGER DEFAULT 0,
                type VARCHAR(20) DEFAULT 'ODP' CHECK (type IN ('ODP', 'ODC')),
                status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'inactive')),
                installation_date DATE,
                notes TEXT,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,

            // Tabel Cable Routes (Jalur Kabel dari ODP ke Pelanggan)
            `CREATE TABLE IF NOT EXISTS cable_routes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                customer_id INTEGER NOT NULL,
                odp_id INTEGER NOT NULL,
                cable_length DECIMAL(8,2),
                cable_type VARCHAR(50) DEFAULT 'Fiber Optic',
                installation_date DATE,
                status VARCHAR(20) DEFAULT 'connected' CHECK (status IN ('connected', 'disconnected', 'maintenance', 'damaged')),
                port_number INTEGER,
                notes TEXT,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                odp_attenuation DECIMAL(5,2),
                house_attenuation DECIMAL(5,2),
                connector_type VARCHAR(20),
                ont_sn VARCHAR(100),
                FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
                FOREIGN KEY (odp_id) REFERENCES odps(id) ON DELETE CASCADE
            )`,

            // Tabel Network Segments (Segmen Jaringan)
            `CREATE TABLE IF NOT EXISTS network_segments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name VARCHAR(100) NOT NULL,
                start_odp_id INTEGER NOT NULL,
                end_odp_id INTEGER,
                segment_type VARCHAR(50) DEFAULT 'Backbone' CHECK (segment_type IN ('Backbone', 'Distribution', 'Access')),
                cable_length DECIMAL(10,2),
                core_count INTEGER,
                core_color VARCHAR(50),
                tube_color VARCHAR(50),
                coordinates TEXT,
                status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'damaged', 'inactive')),
                installation_date DATE,
                notes TEXT,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                FOREIGN KEY (start_odp_id) REFERENCES odps(id) ON DELETE CASCADE,
                FOREIGN KEY (end_odp_id) REFERENCES odps(id) ON DELETE CASCADE
            )`,

            // Tabel ODP Connections (Backbone Network)
            `CREATE TABLE IF NOT EXISTS odp_connections (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                from_odp_id INTEGER NOT NULL,
                to_odp_id INTEGER NOT NULL,
                connection_type VARCHAR(50) DEFAULT 'fiber' CHECK (connection_type IN ('fiber', 'copper', 'wireless', 'microwave')),
                cable_length DECIMAL(8,2),
                cable_capacity VARCHAR(20) DEFAULT '1G' CHECK (cable_capacity IN ('100M', '1G', '10G', '100G')),
                status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'inactive', 'damaged')),
                installation_date DATE,
                notes TEXT,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                FOREIGN KEY (from_odp_id) REFERENCES odps(id) ON DELETE CASCADE,
                FOREIGN KEY (to_odp_id) REFERENCES odps(id) ON DELETE CASCADE,
                UNIQUE(from_odp_id, to_odp_id)
            )`,

            // Tabel Cable Maintenance Log
            `CREATE TABLE IF NOT EXISTS cable_maintenance_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                cable_route_id INTEGER,
                network_segment_id INTEGER,
                maintenance_type VARCHAR(50) NOT NULL CHECK (maintenance_type IN ('repair', 'replacement', 'inspection', 'upgrade')),
                description TEXT NOT NULL,
                performed_by INTEGER,
                maintenance_date DATE NOT NULL,
                duration_hours DECIMAL(4,2),
                cost DECIMAL(12,2),
                notes TEXT,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                FOREIGN KEY (cable_route_id) REFERENCES cable_routes(id) ON DELETE CASCADE,
                FOREIGN KEY (network_segment_id) REFERENCES network_segments(id) ON DELETE CASCADE
            )`, 

            // Tabel Titik Tiang (Poles)
            `CREATE TABLE IF NOT EXISTS poles (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                pole_code VARCHAR(50) NOT NULL UNIQUE,
                pole_type VARCHAR(50) NOT NULL,
                height DECIMAL(5,2) NOT NULL,
                status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'damaged', 'inactive')),
                installation_date DATE,
                latitude DECIMAL(10,8) NOT NULL,
                longitude DECIMAL(11,8) NOT NULL,
                notes TEXT,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel OLT Devices (HIOSO)
            `CREATE TABLE IF NOT EXISTS olt_devices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name VARCHAR(100) NOT NULL,
                host VARCHAR(50) NOT NULL,
                port INTEGER DEFAULT 23,
                username VARCHAR(50) NOT NULL,
                password VARCHAR(100) NOT NULL,
                brand VARCHAR(50) DEFAULT 'HIOSO',
                created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel Login History
            `CREATE TABLE IF NOT EXISTS login_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT,
                user_type VARCHAR(50) NOT NULL,
                username VARCHAR(100),
                ip_address VARCHAR(50),
                user_agent TEXT,
                status VARCHAR(20) NOT NULL,
                message TEXT,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel OLT Management
            `CREATE TABLE IF NOT EXISTS olts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                ip_address TEXT NOT NULL,
                web_port INTEGER DEFAULT 80,
                username TEXT NOT NULL,
                password TEXT NOT NULL,
                brand TEXT, -- ZTE, Huawei, HSGQ, dll
                description TEXT,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel Access Point (Radio)
            `CREATE TABLE IF NOT EXISTS access_points (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                ip_address TEXT NOT NULL,
                web_port INTEGER DEFAULT 80,
                username TEXT,
                password TEXT,
                brand TEXT,
                model TEXT,
                description TEXT,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel Coverage Areas (GIS Enabled)
            `CREATE TABLE IF NOT EXISTS coverage_areas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                code TEXT UNIQUE,
                description TEXT,
                latitude DECIMAL(10,8),
                longitude DECIMAL(11,8),
                radius_meters INTEGER DEFAULT 100,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel Monitoring (Uptime Kuma Style)
            `CREATE TABLE IF NOT EXISTS monitors (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                target TEXT NOT NULL,
                type TEXT NOT NULL CHECK (type IN ('PING', 'HTTP')),
                interval_minutes INTEGER DEFAULT 5,
                is_public BOOLEAN DEFAULT 0,
                current_status TEXT DEFAULT 'PAUSED' CHECK (current_status IN ('UP', 'DOWN', 'PAUSED')),
                last_checked DATETIME,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel Log Monitoring
            `CREATE TABLE IF NOT EXISTS monitor_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                monitor_id INTEGER NOT NULL,
                status TEXT NOT NULL,
                ping_ms INTEGER,
                timestamp DATETIME DEFAULT (datetime('now', '+7 hours')),
                FOREIGN KEY (monitor_id) REFERENCES monitors(id) ON DELETE CASCADE
            )`,
            // Tabel Mutasi Layanan (Service Requests)
            `CREATE TABLE IF NOT EXISTS service_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                customer_id INTEGER NOT NULL,
                type TEXT DEFAULT 'package_change',
                old_package_id INTEGER,
                new_package_id INTEGER,
                status TEXT DEFAULT 'pending',
                customer_notes TEXT,
                admin_notes TEXT,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                FOREIGN KEY (customer_id) REFERENCES customers(id),
                FOREIGN KEY (old_package_id) REFERENCES packages(id),
                FOREIGN KEY (new_package_id) REFERENCES packages(id)
            )`,
            // Tabel Produk & Jasa Tambahan
            `CREATE TABLE IF NOT EXISTS products (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                description TEXT,
                price INTEGER DEFAULT 0,
                image_url TEXT,
                category TEXT,
                is_active BOOLEAN DEFAULT 1,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel Chatbot Logs
            `CREATE TABLE IF NOT EXISTS chatbot_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                customer_id INTEGER,
                phone TEXT,
                sender TEXT NOT NULL,
                message TEXT NOT NULL,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL
            )`,
            // Tabel Admin & 2FA
            `CREATE TABLE IF NOT EXISTS admins (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                password TEXT NOT NULL,
                phone_number TEXT,
                two_factor_secret TEXT,
                is_two_factor_enabled BOOLEAN DEFAULT 0,
                wa_otp_code TEXT,
                wa_otp_expires DATETIME,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel Cache MikroTik untuk performa 2000+ user (PPPoE)
            `CREATE TABLE IF NOT EXISTS mikrotik_users_cache (
                name TEXT PRIMARY KEY,
                password TEXT,
                profile TEXT,
                comment TEXT,
                active BOOLEAN DEFAULT 0,
                uptime TEXT,
                last_logged_out TEXT,
                remote_address TEXT,
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel Cache MikroTik Hotspot
            `CREATE TABLE IF NOT EXISTS hotspot_users_cache (
                name TEXT PRIMARY KEY,
                password TEXT,
                profile TEXT,
                comment TEXT,
                active BOOLEAN DEFAULT 0,
                uptime TEXT,
                bytes_in TEXT,
                bytes_out TEXT,
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`,
            // Tabel Penugasan Area Teknisi
            `CREATE TABLE IF NOT EXISTS technician_coverage_areas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                technician_id INTEGER NOT NULL,
                coverage_area_id INTEGER NOT NULL,
                FOREIGN KEY (technician_id) REFERENCES technicians(id) ON DELETE CASCADE,
                FOREIGN KEY (coverage_area_id) REFERENCES coverage_areas(id) ON DELETE CASCADE
            )`,
            // Tabel Auto Replies Bot
            `CREATE TABLE IF NOT EXISTS bot_auto_replies (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                keyword TEXT NOT NULL,
                response_text TEXT NOT NULL,
                match_type TEXT DEFAULT 'exact', -- exact, starts_with, contains
                is_active INTEGER DEFAULT 1,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )`
        ]; // Penutup array tables

        // Initialize initial web settings if not exists
        this.db.get("SELECT COUNT(*) as count FROM web_settings", (err, row) => {
            if (!err && row && row.count === 0) {
                const initialSql = `INSERT INTO web_settings (hero_title, hero_subtitle, about_us) VALUES (?, ?, ?)`;
                this.db.run(initialSql, ['MediaTech - Internet Cepat & Stabil', 'Solusi internet fiber optic stabil untuk streaming 4K, gaming, dan work from home.', 'Penyedia layanan internet (ISP) rumahan terbaik.']);
            }
        });

        // Migrasi untuk Bot AI
        this.db.run("ALTER TABLE web_settings ADD COLUMN is_bot_active INTEGER DEFAULT 1", (err) => {});
        this.db.run("ALTER TABLE web_settings ADD COLUMN ai_sop_prompt TEXT DEFAULT \"Kamu adalah 'Mita', Asisten AI Customer Service MediaTech Digital. Jawablah komplain dengan sopan dan ringkas. Dilarang memberikan harga di luar sistem.\"", (err) => {});

        // Create tables sequentially to ensure proper order
        this.createTablesSequentially(tables);

        // Tambahkan kolom payment_status jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN payment_status TEXT DEFAULT 'pending'", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding payment_status column:', err);
            }
        });

        // Tambahkan kolom untuk Manual Invoice
        this.db.run("ALTER TABLE invoices ADD COLUMN items TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding items column to invoices:', err);
            }
        });

        this.db.run("ALTER TABLE invoices ADD COLUMN invoice_type TEXT DEFAULT 'auto'", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding invoice_type column to invoices:', err);
            }
        });

        this.db.run("ALTER TABLE invoices ADD COLUMN non_customer_name TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding non_customer_name column to invoices:', err);
            }
        });

        // Ensure Collector Monthly Summary table exists
        this.ensureCollectorMonthlySummaryTable().catch(err => {
            console.error('Error ensuring collector_monthly_summary table:', err);
        });

        // Tambahkan kolom pppoe_profile ke packages jika belum ada
        this.db.run("ALTER TABLE packages ADD COLUMN pppoe_profile TEXT DEFAULT 'default'", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding pppoe_profile column to packages:', err);
            }
        });

        // ==========================================
        // MIGRATION: PARTIAL PAYMENT & WALLET
        // ==========================================
        
        // 1. Add amount_paid to invoices
        this.db.run("ALTER TABLE invoices ADD COLUMN amount_paid DECIMAL(10,2) DEFAULT 0", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding amount_paid column to invoices:', err);
            }
        });

        // 2. Add wallet_balance to customers
        this.db.run("ALTER TABLE customers ADD COLUMN wallet_balance DECIMAL(10,2) DEFAULT 0", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding wallet_balance column to customers:', err);
            }
        });

        // 2b. Create wallet_ledger table for detailed wallet bookkeeping
        this.db.run(`
            CREATE TABLE IF NOT EXISTS wallet_ledger (
                id             INTEGER PRIMARY KEY AUTOINCREMENT,
                customer_id    INTEGER NOT NULL,
                type           TEXT NOT NULL CHECK (type IN ('credit', 'debit')),
                amount         DECIMAL(10,2) NOT NULL,
                balance_before DECIMAL(10,2) DEFAULT 0,
                balance_after  DECIMAL(10,2) DEFAULT 0,
                source         TEXT NOT NULL,
                reference_id   INTEGER,
                reference_type TEXT,
                notes          TEXT,
                admin_id       INTEGER,
                created_at     DATETIME DEFAULT (datetime('now', '+7 hours')),
                FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
            )
        `, (err) => {
            if (err) {
                console.error('Error creating wallet_ledger table:', err);
            } else {
                console.log('[MIGRATION] wallet_ledger table ready');
            }
        });

        // 3. Add admin_id to collector_payments
        this.db.run("ALTER TABLE collector_payments ADD COLUMN admin_id TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding admin_id column to collector_payments:', err);
            }
        });

        // 4. Ensure collected_at exists (it was missing from base migration)
        this.db.run("ALTER TABLE collector_payments ADD COLUMN collected_at DATETIME", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding collected_at column to collector_payments:', err);
            }
        });

        // Tambahkan kolom pppoe_profile ke customers jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN pppoe_profile TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding pppoe_profile column to customers:', err);
            } else if (!err) {
                console.log('Added pppoe_profile column to customers table');
            }
        });

        // Tambahkan kolom foto rumah dan modem jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN foto_rumah TEXT", (err) => {});
        this.db.run("ALTER TABLE customers ADD COLUMN foto_modem TEXT", (err) => {});

        // Tambahkan kolom cable connection ke customers jika belum ada
        this.addCableFieldsToCustomers();

        // Tambahkan kolom auto_suspension ke customers jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN auto_suspension BOOLEAN DEFAULT 1", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding auto_suspension column:', err);
            } else if (!err) {
                console.log('Added auto_suspension column to customers table');
            }
        });

        // Tambahkan kolom billing_day ke customers jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN billing_day INTEGER DEFAULT 15", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding billing_day column:', err);
            } else if (!err) {
                console.log('Added billing_day column to customers table');
            }
        });

        // Tambahkan kolom tax_rate ke packages jika belum ada
        this.db.run("ALTER TABLE packages ADD COLUMN tax_rate DECIMAL(5,2) DEFAULT 11.00", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding tax_rate column to packages:', err);
            } else if (!err) {
                console.log('Added tax_rate column to packages table');
            }
        });

        // Tambahkan kolom latitude dan longitude ke customers jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN latitude DECIMAL(10,8)", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding latitude column to customers:', err);
            } else if (!err) {
                console.log('Added latitude column to customers table');
            }
        });
        this.db.run("ALTER TABLE customers ADD COLUMN longitude DECIMAL(11,8)", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding longitude column to customers:', err);
            } else if (!err) {
                console.log('Added longitude column to customers table');
            }
        });

        // Tambahkan kolom pppoe_password ke customers jika belum ada (Migration)
        this.db.run("ALTER TABLE customers ADD COLUMN pppoe_password TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding pppoe_password column to customers:', err);
            } else if (!err) {
                console.log('Added pppoe_password column to customers table');
            }
        });

        // Tambahkan kolom odp_id ke customers jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN odp_id INTEGER", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding odp_id column to customers:', err);
            } else if (!err) {
                console.log('Added odp_id column to customers table');
            }
        });

        // Tambahkan kolom bot_status ke customers jika belum ada (Migration)
        this.db.run("ALTER TABLE customers ADD COLUMN bot_status BOOLEAN DEFAULT 1", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding bot_status column to customers:', err);
            } else if (!err) {
                console.log('Added bot_status column to customers table');
            }
        });

        // Tambahkan kolom coverage_area_id ke customers jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN coverage_area_id INTEGER", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding coverage_area_id column to customers:', err);
            }
        });
        
        // Tambahkan kolom ktp_filename ke customers jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN ktp_filename TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding ktp_filename column to customers:', err);
            } else if (!err) {
                console.log('Added ktp_filename column to customers table');
            }
        });

        // Tambahkan kolom is_free ke customers jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN is_free INTEGER DEFAULT 0", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding is_free column to customers:', err);
            } else if (!err) {
                console.log('Added is_free column to customers table');
            }
        });

        // Tambahkan kolom parent_odp_id ke odps jika belum ada
        this.db.run("ALTER TABLE odps ADD COLUMN parent_odp_id INTEGER", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding parent_odp_id column to odps:', err);
            } else if (!err) {
                console.log('Added parent_odp_id column to odps table');
            }
        });

        // ==========================================
        // MIGRATION: MANUAL PAYMENT (RECEIPTS)
        // ==========================================
        this.db.run("ALTER TABLE invoices ADD COLUMN payment_method TEXT DEFAULT 'Manual'", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding payment_method to invoices:', err);
            }
        });

        this.db.run("ALTER TABLE invoices ADD COLUMN proof_of_payment TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding proof_of_payment to invoices:', err);
            }
        });

        // Update existing customers to have username if null (for backward compatibility)
        this.db.run(`UPDATE customers SET username = 'cust_' || substr(phone, -4, 4) || '_' || strftime('%s','now') WHERE username IS NULL OR username = ''`, (err) => {
            if (err) {
                console.error('Error updating null usernames:', err);
            } else {
                console.log('Updated null usernames for existing customers');
            }
        });

        // Tabel dokumentasi pelanggan (foto KTP, rumah, modem, lokasi via Telegram)
        this.db.run(`CREATE TABLE IF NOT EXISTS customer_docs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id INTEGER NOT NULL,
            doc_type TEXT NOT NULL,
            telegram_file_id TEXT,
            file_path TEXT,
            uploaded_at DATETIME DEFAULT (datetime('now', '+7 hours')),
            FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
        )`, (err) => {
            if (err) console.error('Error creating customer_docs table:', err);
        });
    }

    addNmsFieldsToCustomers() {
        // Add NMS fields to customers table
        const nmsFields = [
            { name: 'olt_id', type: 'INTEGER' },
            { name: 'onu_id', type: 'INTEGER' },
            { name: 'onu_sn', type: 'TEXT' },
            { name: 'onu_index', type: 'INTEGER' },
            { name: 'olt_rack', type: 'INTEGER' },
            { name: 'olt_shelf', type: 'INTEGER' },
            { name: 'olt_slot', type: 'INTEGER' },
            { name: 'olt_pon', type: 'INTEGER' }
        ];

        nmsFields.forEach(field => {
            this.db.run(`ALTER TABLE customers ADD COLUMN ${field.name} ${field.type}`, (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                    console.error(`Error adding ${field.name} column:`, err);
                } else if (!err) {
                    console.log(`✅ Added ${field.name} column to customers table`);
                }
            });
        });

        // Additional fields for CRM & OLT
        this.db.run("ALTER TABLE customers ADD COLUMN onu_type TEXT DEFAULT 'XPON'", (err) => {});
        this.db.run("ALTER TABLE customers ADD COLUMN nik TEXT", (err) => {});
        this.db.run("ALTER TABLE customers ADD COLUMN registration_source TEXT DEFAULT 'manual'", (err) => {});
    }

    addCableFieldsToCustomers() {
        // Add cable connection fields to customers table
        const cableFields = [
            { name: 'cable_type', type: 'TEXT' },
            { name: 'cable_length', type: 'INTEGER' },
            { name: 'port_number', type: 'INTEGER' },
            { name: 'cable_status', type: 'TEXT DEFAULT "connected"' },
            { name: 'cable_notes', type: 'TEXT' }
        ];

        cableFields.forEach(field => {
            this.db.run(`ALTER TABLE customers ADD COLUMN ${field.name} ${field.type}`, (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                    console.error(`Error adding ${field.name} column:`, err);
                } else if (!err) {
                    console.log(`Added ${field.name} column to customers table`);
                }
            });
        });
    }

    createTablesSequentially(tables) {
        let currentIndex = 0;

        const createNextTable = () => {
            if (currentIndex >= tables.length) {
                // All tables created, now add columns and create indexes/triggers
                this.addColumnsAndCreateIndexes();
                return;
            }

            const tableSQL = tables[currentIndex];
            this.db.run(tableSQL, (err) => {
                if (err) {
                    console.error('Error creating table:', err);
                }
                currentIndex++;
                createNextTable();
            });
        };

        createNextTable();
    }

    addColumnsAndCreateIndexes() {
        // Tambahkan kolom pppoe_username jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN pppoe_username TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding pppoe_username column:', err);
            }
        });

        // Tambahkan kolom password jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN password TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding password column:', err);
            } else if (!err) {
                console.log('✅ Added password column to customers table');
            }
        });

        // Tambahkan kolom payment_gateway jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN payment_gateway TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding payment_gateway column:', err);
            }
        });

        // Tambahkan kolom payment_token jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN payment_token TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding payment_token column:', err);
            }
        });

        // Tambahkan kolom payment_url jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN payment_url TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding payment_url column:', err);
            }
        });

        // Tambahkan kolom invoice_type jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN invoice_type TEXT DEFAULT 'monthly'", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding invoice_type column:', err);
            }
        });

        // Tambahkan kolom package_name jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN package_name TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding package_name column:', err);
            }
        });

        // Tambahkan kolom created_by jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN created_by INTEGER", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding created_by column:', err);
            }
        });

        // Tambahkan kolom base_amount jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN base_amount DECIMAL(10,2)", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding base_amount column:', err);
            }
        });

        // Tambahkan kolom tax_rate jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN tax_rate DECIMAL(5,2)", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding tax_rate column:', err);
            }
        });

        // Tambahkan kolom collected_at ke collector_payments jika belum ada
        this.db.run("ALTER TABLE collector_payments ADD COLUMN collected_at DATETIME", (err) => {
            if (err && !err.message.includes('duplicate column name') && !err.message.includes('no such table')) {
                console.error('Error adding collected_at column to collector_payments:', err);
            }
        });

        // --- MIGRATION FOR SUPER CMS & GIS ---
        this.db.run("ALTER TABLE packages ADD COLUMN is_public BOOLEAN DEFAULT 1", (err) => {});
        this.db.run("ALTER TABLE packages ADD COLUMN show_on_customer BOOLEAN DEFAULT 1", (err) => {});
        
        // Web Settings Migrations
        this.db.run("ALTER TABLE web_settings ADD COLUMN active_theme TEXT DEFAULT 'modern-dark'", (err) => {});
        this.db.run("ALTER TABLE web_settings ADD COLUMN hero_title TEXT", (err) => {});
        this.db.run("ALTER TABLE web_settings ADD COLUMN hero_subtitle TEXT", (err) => {});
        this.db.run("ALTER TABLE web_settings ADD COLUMN about_us TEXT", (err) => {});
        this.db.run("ALTER TABLE web_settings ADD COLUMN contact_phone TEXT", (err) => {});
        this.db.run("ALTER TABLE web_settings ADD COLUMN contact_email TEXT", (err) => {});
        this.db.run("ALTER TABLE web_settings ADD COLUMN contact_address TEXT", (err) => {});
        this.db.run("ALTER TABLE web_settings ADD COLUMN contact_wa TEXT", (err) => {});
        this.db.run("ALTER TABLE web_settings ADD COLUMN logo_url TEXT", (err) => {});
        this.db.run("ALTER TABLE web_settings ADD COLUMN hero_banner_url TEXT", (err) => {});
        this.db.run("ALTER TABLE web_settings ADD COLUMN updated_at DATETIME", (err) => {});
        this.db.run("ALTER TABLE coverage_areas ADD COLUMN latitude DECIMAL(10,8)", (err) => {});
        this.db.run("ALTER TABLE coverage_areas ADD COLUMN longitude DECIMAL(11,8)", (err) => {});
        this.db.run("ALTER TABLE coverage_areas ADD COLUMN radius_meters INTEGER DEFAULT 100", (err) => {});

        // Tambahkan kolom expense_id ke transactions jika belum ada
        this.db.run("ALTER TABLE transactions ADD COLUMN expense_id INTEGER", (err) => {
            if (err && !err.message.includes('duplicate column name') && !err.message.includes('no such table')) {
                console.error('Error adding expense_id column to transactions:', err);
            }
        });

        // Tambahkan kolom income_id ke transactions jika belum ada
        this.db.run("ALTER TABLE transactions ADD COLUMN income_id INTEGER", (err) => {
            if (err && !err.message.includes('duplicate column name') && !err.message.includes('no such table')) {
                console.error('Error adding income_id column to transactions:', err);
            }
        });

        // Buat tabel other_incomes jika belum ada
        this.db.run(`CREATE TABLE IF NOT EXISTS other_incomes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            description TEXT NOT NULL,
            amount REAL NOT NULL,
            category TEXT,
            income_date DATE NOT NULL,
            payment_method TEXT,
            notes TEXT,
            created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
            updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
        )`, (err) => {
            if (err) {
                console.error('Error creating other_incomes table:', err);
            }
        });

        // Buat index untuk tabel ODP dan Cable Network
        this.createODPIndexes();

        // Buat trigger untuk tabel ODP dan Cable Network
        this.createODPTriggers();

        // Tambahkan kolom discount ke invoices jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN discount INTEGER DEFAULT 0", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding discount column to invoices:', err);
            }
        });

        // Tambahkan kolom discount_note ke invoices jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN discount_note TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding discount_note column to invoices:', err);
            }
        });

        // Tambahkan kolom arrears_amount ke invoices jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN arrears_amount DECIMAL(10,2) DEFAULT 0", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding arrears_amount column to invoices:', err);
            }
        });

        // Tambahkan kolom last_broadcast_at ke invoices jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN last_broadcast_at DATETIME", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding last_broadcast_at column to invoices:', err);
            }
        });

        // Tambahkan kolom last_broadcast_at ke customers jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN last_broadcast_at DATETIME", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding last_broadcast_at column to customers:', err);
            }
        });

        // --- DOWNTIME TRACKER & SLA MONITORING ---
        this.db.run(`CREATE TABLE IF NOT EXISTS downtime_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id INTEGER,
            username TEXT, 
            disconnect_time DATETIME DEFAULT (datetime('now', '+7 hours')),
            reconnect_time DATETIME,
            duration_minutes INTEGER,
            FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
        )`);

        this.db.run("ALTER TABLE customers ADD COLUMN is_online BOOLEAN DEFAULT 0", (err) => {
            if (err && !err.message.includes('duplicate column name')) console.error('Error adding is_online column:', err);
        });
        this.db.run("ALTER TABLE customers ADD COLUMN last_seen DATETIME", (err) => {
            if (err && !err.message.includes('duplicate column name')) console.error('Error adding last_seen column:', err);
        });

        // Cable Routes Attenuation Migrations
        const cableRouteColumns = [
            'odp_attenuation DECIMAL(5,2)',
            'house_attenuation DECIMAL(5,2)',
            'connector_type VARCHAR(20)',
            'ont_sn VARCHAR(100)'
        ];

        cableRouteColumns.forEach(col => {
            this.db.run(`ALTER TABLE cable_routes ADD COLUMN ${col}`, (err) => {
                // Ignore error if column already exists
            });
        });

        // Registration Approval Tracking Migrations
        this.db.run("ALTER TABLE customers ADD COLUMN approved_by_admin_id INTEGER", (err) => {});
        this.db.run("ALTER TABLE customers ADD COLUMN approval_date DATETIME", (err) => {});

        // Push Notification Subscription & FCM Token Migration
        const pushTables = ['customers', 'users', 'admins', 'technicians', 'agents'];
        pushTables.forEach(table => {
            // Kolom untuk Web Push (Browser)
            this.db.run(`ALTER TABLE ${table} ADD COLUMN push_subscription TEXT`, (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                    // Ignore error if column exists or table doesn't exist
                } else if (!err) {
                    try { console.log(`✅ Added push_subscription column to ${table} table`); } catch(_) {}
                }
            });

            // Kolom untuk FCM (APK Android) - Hard Migration
            this.db.all(`PRAGMA table_info(${table})`, (err, columns) => {
                if (!err && columns) {
                    const hasFcm = columns.some(c => c.name === 'fcm_token');
                    if (!hasFcm) {
                        this.db.run(`ALTER TABLE ${table} ADD COLUMN fcm_token TEXT`, (alterErr) => {
                            if (!alterErr) {
                                try { console.log(`🚀 [DB] Forced added fcm_token to ${table}`); } catch(_) {}
                            }
                        });
                    }
                }
            });
        });
    }




    createODPIndexes() {
        const indexes = [
            // Indexes untuk performa ODP dan Cable Network
            'CREATE INDEX IF NOT EXISTS idx_odps_location ON odps(latitude, longitude)',
            'CREATE INDEX IF NOT EXISTS idx_odps_status ON odps(status)',
            'CREATE INDEX IF NOT EXISTS idx_cable_routes_customer ON cable_routes(customer_id)',
            'CREATE INDEX IF NOT EXISTS idx_cable_routes_odp ON cable_routes(odp_id)',
            'CREATE INDEX IF NOT EXISTS idx_cable_routes_status ON cable_routes(status)',
            'CREATE INDEX IF NOT EXISTS idx_network_segments_start ON network_segments(start_odp_id)',
            'CREATE INDEX IF NOT EXISTS idx_network_segments_end ON network_segments(end_odp_id)',
            'CREATE INDEX IF NOT EXISTS idx_network_segments_status ON network_segments(status)',
            'CREATE INDEX IF NOT EXISTS idx_maintenance_logs_route ON cable_maintenance_logs(cable_route_id)',
            'CREATE INDEX IF NOT EXISTS idx_maintenance_logs_segment ON cable_maintenance_logs(network_segment_id)',
            'CREATE INDEX IF NOT EXISTS idx_maintenance_logs_date ON cable_maintenance_logs(maintenance_date)',
            'CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status)',
            'CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id)',
            'CREATE INDEX IF NOT EXISTS idx_invoices_due_date ON invoices(due_date)',
            'CREATE INDEX IF NOT EXISTS idx_invoices_created ON invoices(created_at)'
        ];

        indexes.forEach(indexSQL => {
            this.db.run(indexSQL, (err) => {
                if (err) {
                    console.error('Error creating ODP index:', err);
                }
            });
        });
    }

    createODPTriggers() {
        const triggers = [
            // Triggers untuk update timestamp
            `CREATE TRIGGER IF NOT EXISTS update_odps_updated_at 
                AFTER UPDATE ON odps
                FOR EACH ROW
            BEGIN
                UPDATE odps SET updated_at = (datetime('now', '+7 hours')) WHERE id = NEW.id;
            END`,

            `CREATE TRIGGER IF NOT EXISTS update_cable_routes_updated_at 
                AFTER UPDATE ON cable_routes
                FOR EACH ROW
            BEGIN
                UPDATE cable_routes SET updated_at = (datetime('now', '+7 hours')) WHERE id = NEW.id;
            END`,

            `CREATE TRIGGER IF NOT EXISTS update_network_segments_updated_at 
                AFTER UPDATE ON network_segments
                FOR EACH ROW
            BEGIN
                UPDATE network_segments SET updated_at = (datetime('now', '+7 hours')) WHERE id = NEW.id;
            END`,

            `CREATE TRIGGER IF NOT EXISTS update_odp_connections_updated_at 
                AFTER UPDATE ON odp_connections
                FOR EACH ROW
            BEGIN
                UPDATE odp_connections SET updated_at = (datetime('now', '+7 hours')) WHERE id = NEW.id;
            END`,

            // Trigger untuk memutakhirkan used_ports saat cable_routes berpindah ODP
            `CREATE TRIGGER IF NOT EXISTS update_odp_used_ports_change
                AFTER UPDATE OF odp_id ON cable_routes
                FOR EACH ROW
                WHEN NEW.odp_id IS NOT OLD.odp_id
            BEGIN
                UPDATE odps SET used_ports = used_ports - 1 WHERE id = OLD.odp_id;
                UPDATE odps SET used_ports = used_ports + 1 WHERE id = NEW.odp_id;
            END`,

            // Trigger untuk menambah used_ports saat ada cable_route baru
            `CREATE TRIGGER IF NOT EXISTS update_odp_used_ports_insert
                AFTER INSERT ON cable_routes
                FOR EACH ROW
            BEGIN
                UPDATE odps SET used_ports = used_ports + 1 WHERE id = NEW.odp_id;
            END`,

            // Trigger untuk mengurangi used_ports saat cable_route dihapus
            `CREATE TRIGGER IF NOT EXISTS update_odp_used_ports_delete
                AFTER DELETE ON cable_routes
                FOR EACH ROW
            BEGIN
                UPDATE odps SET used_ports = used_ports - 1 WHERE id = OLD.odp_id;
            END`,

            // Trigger Timestamp Tabel Tiang (Poles)

            // Trigger Timestamp Tabel Tiang (Poles)
            `CREATE TRIGGER IF NOT EXISTS update_poles_updated_at 
                AFTER UPDATE ON poles
                FOR EACH ROW
            BEGIN
                UPDATE poles SET updated_at = (datetime('now', '+7 hours')) WHERE id = NEW.id;
            END`
        ]; 

        triggers.forEach(triggerSQL => {
            this.db.run(triggerSQL, (err) => {
                if (err) {
                    console.error('Error creating ODP trigger:', err);
                }
            });
        });
    }

    /**
     * Recalculate used_ports for all ODPs based on cable_routes
     * Used for one-time sync or manual healing
     */
    async syncODPUsedPorts() {
        try {
            // Recalculate used_ports for all ODPs
            const sql = `
                UPDATE odps 
                SET used_ports = (
                    SELECT COUNT(*) 
                    FROM cable_routes 
                    WHERE cable_routes.odp_id = odps.id
                )
            `;
            this.db.run(sql, (err) => {
                if (err) {
                    console.error('❌ Error syncing ODP used_ports:', err.message);
                } else {
                    console.log('✅ Successfully synchronized ODP used_ports with cable_routes');
                }
            });
        } catch (error) {
            console.error('❌ Failed to initiate ODP sync:', error.message);
        }
    }

    // Router Management
    async getRouters() {
        return getRouters();
    }

    // Paket Management
    async createPackage(packageData) {
        return new Promise((resolve, reject) => {
            const { name, speed, price, tax_rate, description, pppoe_profile, image_filename, is_public, show_on_customer, router_id } = packageData;
            const sql = `INSERT INTO packages (name, speed, price, tax_rate, description, pppoe_profile, image_filename, is_public, show_on_customer, router_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

            this.db.run(sql, [
                name, 
                speed, 
                price, 
                tax_rate !== undefined ? tax_rate : 11.00, 
                description, 
                pppoe_profile || 'default', 
                image_filename || null,
                is_public !== undefined ? is_public : 1,
                show_on_customer !== undefined ? show_on_customer : 1,
                router_id || null
            ], function (err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id: this.lastID, ...packageData });
                }
            });
        });
    }

    async getPackages() {
        return new Promise((resolve, reject) => {
            const sql = `SELECT * FROM packages WHERE is_active = 1 ORDER BY price ASC`;

            this.db.all(sql, [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async getPublicPackages() {
        return new Promise((resolve, reject) => {
            const sql = `SELECT * FROM packages WHERE is_active = 1 AND is_public = 1 ORDER BY price ASC`;
            this.db.all(sql, [], (err, rows) => {
                if (err) reject(err); else resolve(rows);
            });
        });
    }

    async getPackageById(id) {
        return new Promise((resolve, reject) => {
            const sql = `SELECT * FROM packages WHERE id = ?`;

            this.db.get(sql, [id], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row);
                }
            });
        });
    }

    async updatePackage(id, packageData) {
        return new Promise((resolve, reject) => {
            const { name, speed, price, tax_rate, description, pppoe_profile, image_filename, is_public, show_on_customer, router_id } = packageData;
            const sql = `UPDATE packages SET name = ?, speed = ?, price = ?, tax_rate = ?, description = ?, pppoe_profile = ?, image_filename = ?, is_public = ?, show_on_customer = ?, router_id = ? WHERE id = ?`;

            this.db.run(sql, [
                name, 
                speed, 
                price, 
                tax_rate || 0, 
                description, 
                pppoe_profile || 'default', 
                image_filename || null, 
                is_public !== undefined ? is_public : 1,
                show_on_customer !== undefined ? show_on_customer : 1,
                router_id || null,
                id
            ], function (err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id, ...packageData });
                }
            });
        });
    }

    async deletePackage(id) {
        return new Promise((resolve, reject) => {
            const sql = `UPDATE packages SET is_active = 0 WHERE id = ?`;
            this.db.run(sql, [id], function (err) {
                if (err) reject(err); else resolve({ success: true, id });
            });
        });
    }

    async deletePackagesBulk(ids) {
        return new Promise((resolve, reject) => {
            if (!ids || !Array.isArray(ids) || ids.length === 0) {
                return resolve({ success: true, count: 0 });
            }
            const placeholders = ids.map(() => '?').join(',');
            const sql = `UPDATE packages SET is_active = 0 WHERE id IN (${placeholders})`;
            this.db.run(sql, ids, function (err) {
                if (err) reject(err); else resolve({ success: true, count: this.changes });
            });
        });
    }

    // CMS Web Settings
    async getWebSettings() {
        return new Promise((resolve, reject) => {
            this.db.get("SELECT * FROM web_settings LIMIT 1", (err, row) => {
                if (err) reject(err);
                else resolve(row || { 
                    active_theme: 'modern-dark', 
                    hero_title: 'MediaTech', 
                    hero_subtitle: 'Internet Service Provider', 
                    contact_wa: '',
                    is_bot_active: 1,
                    ai_sop_prompt: "Kamu adalah 'Mita', Asisten AI Customer Service MediaTech Digital. Jawablah komplain dengan sopan dan ringkas. Dilarang memberikan harga di luar sistem."
                });
            });
        });
    }

    async updateWebSettings(data) {
        return new Promise((resolve, reject) => {
            const { 
                active_theme, hero_title, hero_subtitle, about_us, 
                contact_phone, contact_email, contact_address, contact_wa, 
                logo_url, hero_banner_url, is_bot_active, ai_sop_prompt 
            } = data;
            const sql = `
                UPDATE web_settings SET 
                active_theme = ?, hero_title = ?, hero_subtitle = ?, about_us = ?, 
                contact_phone = ?, contact_email = ?, contact_address = ?, contact_wa = ?,
                logo_url = ?, hero_banner_url = ?, is_bot_active = ?, ai_sop_prompt = ?, 
                updated_at = (datetime('now', '+7 hours'))
                WHERE id = 1
            `;
            this.db.run(sql, [
                active_theme, hero_title, hero_subtitle, about_us, 
                contact_phone, contact_email, contact_address, contact_wa,
                logo_url, hero_banner_url, is_bot_active, ai_sop_prompt
            ], function (err) {
                if (err) reject(err); else resolve({ success: true });
            });
        });
    }

    // --- PRODUCT CATALOG METHODS ---
    async getAllProducts(onlyActive = false) {
        return new Promise((resolve, reject) => {
            const sql = onlyActive ? 'SELECT * FROM products WHERE is_active = 1' : 'SELECT * FROM products';
            this.db.all(sql, [], (err, rows) => {
                if (err) reject(err); else resolve(rows || []);
            });
        });
    }

    async getProductById(id) {
        return new Promise((resolve, reject) => {
            this.db.get('SELECT * FROM products WHERE id = ?', [id], (err, row) => {
                if (err) reject(err); else resolve(row);
            });
        });
    }

    async addProduct(data) {
        return new Promise((resolve, reject) => {
            const { name, description, price, image_url, category, is_active } = data;
            const sql = `INSERT INTO products (name, description, price, image_url, category, is_active) VALUES (?, ?, ?, ?, ?, ?)`;
            this.db.run(sql, [name, description, price, image_url, category, is_active ? 1 : 0], function(err) {
                if (err) reject(err); else resolve({ id: this.lastID, ...data });
            });
        });
    }

    async updateProduct(id, data) {
        return new Promise((resolve, reject) => {
            const { name, description, price, image_url, category, is_active } = data;
            const sql = `UPDATE products SET name = ?, description = ?, price = ?, image_url = ?, category = ?, is_active = ? WHERE id = ?`;
            this.db.run(sql, [name, description, price, image_url, category, is_active ? 1 : 0, id], function(err) {
                if (err) reject(err); else resolve({ success: true, changes: this.changes });
            });
        });
    }

    async deleteProduct(id) {
        return new Promise((resolve, reject) => {
            this.db.run('DELETE FROM products WHERE id = ?', [id], function(err) {
                if (err) reject(err); else resolve({ success: true });
            });
        });
    }

    async updateCustomerStatus(id, status) {
        return new Promise((resolve, reject) => {
            const sql = `UPDATE customers SET status = ? WHERE id = ?`;
            this.db.run(sql, [status, id], async (err) => {
                if (err) {
                    reject(err);
                } else {
                    // Trigger notification if status is 'active'
                    if (status === 'active') {
                        try {
                            const userNotificationService = require('../services/userNotificationService');
                            const customer = await this.getCustomerById(id);
                            if (customer) {
                                await userNotificationService.sendSystemNotification(
                                    customer.id,
                                    'Customer',
                                    'system_customer_activated',
                                    { name: customer.name }
                                );
                            }
                        } catch (notifErr) {
                            console.error('[NOTIF] Error triggering activation notification:', notifErr);
                        }
                    }
                    resolve({ success: true, changes: this.changes });
                }
            });
        });
    }

    // Customer Management
    async createCustomer(customerData) {
        return new Promise(async (resolve, reject) => {
            // Pastikan database sudah siap
            if (!this.db) {
                console.error('❌ Database not initialized');
                return reject(new Error('Database not initialized'));
            }

            // Simpan reference database untuk digunakan di callback
            const db = this.db;

            const { 
                name, username, phone, pppoe_username, email, address, 
                package_id, odp_id, pppoe_profile, status, auto_suspension, 
                billing_day, static_ip, assigned_ip, mac_address, 
                latitude, longitude, cable_type, cable_length, port_number, 
                cable_status, cable_notes, coverage_area_id, bot_status, ktp_filename,
                is_free, router_id,
                // OLT Integration Fields
                olt_id, onu_sn, onu_index, olt_rack, olt_shelf, olt_slot, olt_pon,
                registration_source,
                pppoe_password,
                nik,
                foto_rumah,
                foto_modem,
                join_date,
                onu_type,
                approved_by_admin_id,
                approval_date
            } = customerData;

            // Ambil date string jakarta
            let finalJoinDate = join_date;
            if (!finalJoinDate || finalJoinDate.trim() === '') {
                const d = new Date();
                const formatter = new Intl.DateTimeFormat('id-ID', {
                    timeZone: 'Asia/Jakarta',
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false
                });
                const parts = formatter.formatToParts(d);
                const p = {};
                parts.forEach(part => {
                    p[part.type] = part.value;
                });
                finalJoinDate = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:${String(p.second).padStart(2, '0')}`;
            } else if (/^\d{4}-\d{2}-\d{2}$/.test(finalJoinDate.trim())) {
                const d = new Date();
                const formatter = new Intl.DateTimeFormat('id-ID', {
                    timeZone: 'Asia/Jakarta',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false
                });
                const parts = formatter.formatToParts(d);
                const p = {};
                parts.forEach(part => {
                    p[part.type] = part.value;
                });
                finalJoinDate = `${finalJoinDate.trim()} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:${String(p.second).padStart(2, '0')}`;
            }

            // Data Validation: Ensure required fields are sensible
            if (typeof name !== 'string' || /^\d+$/.test(name)) {
                console.error(`❌ Data validation failed for createCustomer: Invalid Name "${name}"`);
                return reject(new Error(`Nama pelanggan tidak valid (nama: "${name}"). Pastikan nama adalah teks.`));
            }
            if (!phone || phone.startsWith('INV-')) {
                 console.error(`❌ Data validation failed for createCustomer: Invalid Phone/Invoice Number "${phone}"`);
                 return reject(new Error('Nomor telepon tidak valid atau terdeteksi sebagai nomor invoice.'));
            }

            // Normalize phone to strict E.164 format & extract ISO country code
            const countryHint = customerData.phone_country_code || 'ID';
            const parsedPhone = phone === '0000000000'
                ? { valid: true, e164: '0000000000', country: 'ID' }
                : parsePhone(phone, countryHint);
            const finalE164Phone = parsedPhone.valid
                ? parsedPhone.e164
                : (toE164(phone, countryHint) || String(phone).trim());
            const finalPhoneCountry = parsedPhone.country || String(countryHint || 'ID').toUpperCase();

            console.log(`[BillingManager] Creating new customer: ${name} (Phone: ${finalE164Phone}, Country: ${finalPhoneCountry})`);
            
            // Use provided username, fallback to auto-generate if not provided
            const finalUsername = username || this.generateUsername(finalE164Phone);
            const autoPPPoEUsername = pppoe_username || this.generatePPPoEUsername(finalE164Phone);

            // Normalisasi billing_day (1-28)
            const normBillingDay = Math.min(Math.max(parseInt(billing_day ?? 15, 10) || 15, 1), 28);

            const sql = `INSERT INTO customers (
                username, name, phone, phone_country_code, pppoe_username, email, address, 
                package_id, odp_id, pppoe_profile, status, auto_suspension, 
                billing_day, static_ip, assigned_ip, mac_address, 
                latitude, longitude, cable_type, cable_length, port_number, 
                cable_status, cable_notes, coverage_area_id, bot_status,
                olt_id, onu_sn, onu_index, olt_rack, olt_shelf, olt_slot, olt_pon,
                ktp_filename,
                is_free, router_id, registration_source, pppoe_password, nik, foto_rumah, foto_modem, join_date, onu_type,
                approved_by_admin_id, approval_date
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

            // Default coordinates untuk Jakarta jika tidak ada koordinat
            const finalLatitude = latitude !== undefined ? parseFloat(latitude) : -6.2088;
            const finalLongitude = longitude !== undefined ? parseFloat(longitude) : 106.8456;

            const params = [
                finalUsername, name, finalE164Phone, finalPhoneCountry, autoPPPoEUsername, email, address, 
                package_id, customerData.odp_id || null, pppoe_profile, status || 'active', 
                auto_suspension !== undefined ? auto_suspension : 1, normBillingDay, 
                static_ip || null, assigned_ip || null, mac_address || null, 
                finalLatitude, finalLongitude, cable_type || null, cable_length || null, 
                port_number || null, cable_status || 'connected', cable_notes || null, 
                coverage_area_id || null, bot_status !== undefined ? bot_status : 1,
                olt_id || null, onu_sn || null, onu_index || null, 
                olt_rack || null, olt_shelf || null, olt_slot || null, olt_pon || null,
                ktp_filename || null,
                is_free || 0,
                router_id || null,
                registration_source || 'manual',
                pppoe_password || '123456',
                nik || null,
                foto_rumah || null,
                foto_modem || null,
                finalJoinDate || null,
                onu_type || 'XPON',
                approved_by_admin_id || null,
                approval_date || null
            ];

            db.run(sql, params, async function (err) {
                if (err) {
                    reject(err);
                } else {
                    const customer = { id: this.lastID, ...customerData };

                    // Jika ada data ODP, buat cable route otomatis
                    if (odp_id) {
                        console.log(`🔧 Creating cable route for new customer ${finalUsername}, odp_id: ${odp_id}, cable_type: ${cable_type}`);
                        try {
                            // Insert cable route langsung ke database
                            const cableRouteSql = `
                                INSERT INTO cable_routes (customer_id, odp_id, cable_type, cable_length, port_number, status, notes)
                                VALUES (?, ?, ?, ?, ?, ?, ?)
                            `;

                            db.run(cableRouteSql, [
                                this.lastID,
                                odp_id,
                                cable_type || 'Fiber Optic',
                                cable_length || 0,
                                port_number || 1,
                                cable_status || 'connected',
                                cable_notes || `Auto-created for customer ${name}`
                            ], function (err) {
                                if (err) {
                                    console.error(`❌ Error creating cable route for customer ${finalUsername}:`, err.message);
                                } else {
                                    console.log(`✅ Successfully created cable route for customer ${finalUsername}`);
                                }
                            });
                        } catch (cableError) {
                            console.error(`❌ Error creating cable route for customer ${finalUsername}:`, cableError.message);
                            // Jangan reject, karena customer sudah berhasil dibuat di billing
                        }
                    }

                    // Jika ada nomor telepon dan PPPoE username, coba tambahkan tag ke GenieACS
                    // Tambahkan timeout dan error handling untuk mencegah delay
                    if (phone && autoPPPoEUsername) {
                        try {
                            // Timeout untuk operasi GenieACS
                            const genieacsPromise = new Promise(async (resolve, reject) => {
                                const timeout = setTimeout(() => reject(new Error('GenieACS operation timeout')), 3000); // 3 second timeout

                                try {
                                    const genieacs = require('./genieacs');
                                    // Cari device berdasarkan PPPoE Username
                                    const device = await genieacs.findDeviceByPPPoE(autoPPPoEUsername);

                                    if (device) {
                                        // Tambahkan tag nomor telepon ke device
                                        await genieacs.addTagToDevice(device._id, phone);
                                        console.log(`✅ Successfully added phone tag ${phone} to device ${device._id} for customer ${finalUsername} (PPPoE: ${autoPPPoEUsername})`);
                                    } else {
                                        console.log(`ℹ️ No device found with PPPoE Username ${autoPPPoEUsername} for customer ${finalUsername} - this is normal for new customers`);
                                    }
                                    clearTimeout(timeout);
                                    resolve();
                                } catch (genieacsError) {
                                    clearTimeout(timeout);
                                    reject(genieacsError);
                                }
                            });

                            await genieacsPromise;
                        } catch (genieacsError) {
                            console.log(`⚠️ GenieACS integration skipped for customer ${finalUsername} (timeout or error): ${genieacsError.message}`);
                            // Jangan reject, karena customer sudah berhasil dibuat di billing
                        }
                    } else if (phone && finalUsername) {
                        // Fallback: coba dengan username jika pppoe_username tidak ada
                        try {
                            // Timeout untuk operasi GenieACS
                            const genieacsPromise = new Promise(async (resolve, reject) => {
                                const timeout = setTimeout(() => reject(new Error('GenieACS operation timeout')), 3000); // 3 second timeout

                                try {
                                    const genieacs = require('./genieacs');
                                    const device = await genieacs.findDeviceByPPPoE(finalUsername);

                                    if (device) {
                                        await genieacs.addTagToDevice(device._id, phone);
                                        console.log(`✅ Successfully added phone tag ${phone} to device ${device._id} for customer ${finalUsername} (using username as PPPoE)`);
                                    } else {
                                        console.log(`ℹ️ No device found with PPPoE Username ${finalUsername} for customer ${finalUsername} - this is normal for new customers`);
                                    }
                                    clearTimeout(timeout);
                                    resolve();
                                } catch (genieacsError) {
                                    clearTimeout(timeout);
                                    reject(genieacsError);
                                }
                            });

                            await genieacsPromise;
                        } catch (genieacsError) {
                            console.log(`⚠️ GenieACS integration skipped for customer ${finalUsername} (timeout or error): ${genieacsError.message}`);
                        }
                    }

                    resolve(customer);
                }
            });
        });
    }

    async getCustomersDataTables(params) {
        return new Promise((resolve, reject) => {
            const draw = parseInt(params.draw) || 1;
            const start = parseInt(params.start) || 0;
            const length = parseInt(params.length) || 10;
            const search = params.search;
            const order = params.order;
            const filters = params.filters || {};
            
            // Base SQL components
            const baseQuery = `
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id 
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                LEFT JOIN routers r ON c.router_id = r.id
            `;

            const paymentStatusExpr = `
                CASE 
                    WHEN EXISTS (
                        SELECT 1 FROM invoices i 
                        WHERE i.customer_id = c.id 
                        AND LOWER(i.status) = 'unpaid' 
                        AND i.due_date < date('now')
                    ) THEN 'overdue'
                    WHEN EXISTS (
                        SELECT 1 FROM invoices i 
                        WHERE i.customer_id = c.id 
                        AND LOWER(i.status) = 'unpaid'
                    ) THEN 'unpaid'
                    WHEN EXISTS (
                        SELECT 1 FROM invoices i 
                        WHERE i.customer_id = c.id 
                        AND LOWER(i.status) = 'paid'
                    ) THEN 'paid'
                    ELSE 'no_invoice'
                END
            `;

            let whereClauses = [];
            let queryParams = [];

            // Global Search
            const searchValue = (search && typeof search === 'object') ? (search.value || '') : (search || '');
            if (searchValue && searchValue.trim() !== '') {
                const s = `%${searchValue.trim().toLowerCase()}%`;
                whereClauses.push(`(LOWER(c.name) LIKE ? OR LOWER(c.phone) LIKE ? OR LOWER(c.username) LIKE ? OR LOWER(c.pppoe_username) LIKE ? OR LOWER(c.address) LIKE ?)`);
                queryParams.push(s, s, s, s, s);
            }

            // Filters
            if (filters.area) {
                whereClauses.push(`ca.name = ?`);
                queryParams.push(filters.area);
            }
            if (filters.package_id) {
                if (filters.package_id === 'none') {
                    whereClauses.push(`c.package_id IS NULL`);
                } else {
                    whereClauses.push(`c.package_id = ?`);
                    queryParams.push(filters.package_id);
                }
            }
            if (filters.billing_day) {
                whereClauses.push(`c.billing_day = ?`);
                queryParams.push(filters.billing_day);
            }
            if (filters.status) {
                whereClauses.push(`c.status = ?`);
                queryParams.push(filters.status);
            }
            if (filters.payment_status) {
                if (filters.payment_status === 'no_invoice') {
                    whereClauses.push(`${paymentStatusExpr} = 'no_invoice'`);
                } else if (filters.payment_status === 'overdue_2m') {
                    whereClauses.push(`(SELECT COUNT(*) FROM invoices i WHERE i.customer_id = c.id AND LOWER(i.status) = 'unpaid') >= 2`);
                } else {
                    whereClauses.push(`${paymentStatusExpr} = ?`);
                    queryParams.push(filters.payment_status);
                }
            }

            const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

            // Count Total
            const countTotalSql = `SELECT COUNT(*) as count FROM customers`;
            
            // Count Filtered
            const countFilteredSql = `SELECT COUNT(*) as count ${baseQuery} ${whereSql}`;

            // Sorting
            let orderSql = 'ORDER BY c.name ASC';
            if (order && order.length > 0) {
                const colIdx = parseInt(order[0].column);
                const dir = order[0].dir === 'desc' ? 'DESC' : 'ASC';
                
                // Map DataTables column index to SQL column/expression
                // [checkbox:0, name:1, phone:2, package:3, area:4, billing_day:5, status:6, payment_status:7]
                const orderCols = ['c.id', 'c.name', 'c.phone', 'p.name', 'ca.name', 'c.billing_day', 'c.status', paymentStatusExpr];
                if (orderCols[colIdx]) {
                    orderSql = `ORDER BY ${orderCols[colIdx]} ${dir}`;
                }
            }

            let dataParams = [...queryParams];
            let limitSql = '';
            if (length !== -1 && length !== undefined) {
                limitSql = ` LIMIT ? OFFSET ?`;
                dataParams.push(length, start);
            }

            const dataSql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.image_filename as package_image,
                       ca.name as coverage_area_name,
                       r.name as router_name,
                       ${paymentStatusExpr} as payment_status
                ${baseQuery}
                ${whereSql}
                ${orderSql}
                ${limitSql}
            `;

            this.db.get(countTotalSql, [], (err, totalRow) => {
                if (err) return reject(err);
                this.db.get(countFilteredSql, queryParams, (err, filteredRow) => {
                    if (err) return reject(err);
                    this.db.all(dataSql, dataParams, (err, rows) => {
                        if (err) return reject(err);
                        resolve({
                            draw: draw,
                            recordsTotal: totalRow.count,
                            recordsFiltered: filteredRow.count,
                            data: rows
                        });
                    });
                });
            });
        });
    }

    async getCustomerStats() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    COUNT(*) as total,
                    SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active,
                    SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) as suspended,
                    SUM(CASE WHEN is_free = 1 THEN 1 ELSE 0 END) as free,
                    (SELECT COUNT(*) FROM invoices WHERE LOWER(status) = 'paid' AND customer_id IN (SELECT id FROM customers)) as paid_invoices,
                    (SELECT COUNT(*) FROM invoices WHERE LOWER(status) = 'unpaid' AND customer_id IN (SELECT id FROM customers)) as unpaid_invoices
                FROM customers
            `;
            this.db.get(sql, [], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
    }

    async getCustomers() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.image_filename as package_image,
                       ca.name as coverage_area_name,
                       r.name as router_name,
                       c.latitude, c.longitude,
                       (SELECT MAX(payment_date) FROM invoices WHERE customer_id = c.id AND LOWER(status) = 'paid') as last_payment_date,
                       CASE 
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) IN ('unpaid', 'partial', 'partially_paid') 
                               AND i.due_date < date('now')
                           ) THEN 'overdue'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) IN ('partial', 'partially_paid')
                           ) THEN 'partial'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'unpaid'
                           ) THEN 'unpaid'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'paid'
                           ) THEN 'paid'
                           ELSE 'no_invoice'
                       END as payment_status
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id 
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                LEFT JOIN routers r ON c.router_id = r.id
                ORDER BY c.name ASC
            `;

            this.db.all(sql, [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async getCustomerByUsername(username) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.speed as package_speed, p.image_filename as package_image
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id 
                WHERE c.username = ?
            `;

            this.db.get(sql, [username], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row);
                }
            });
        });
    }

    // Search customers by name, phone, or username
    async searchCustomers(searchTerm) {
        return new Promise((resolve, reject) => {
            const searchPattern = `%${searchTerm}%`;

            const sql = `
                SELECT id, username, name, phone, email, address, pppoe_username, 
                       package_id, status, join_date
                FROM customers 
                WHERE name LIKE ? OR phone LIKE ? OR username LIKE ? OR pppoe_username LIKE ?
                ORDER BY name ASC
                LIMIT 20
            `;

            this.db.all(sql, [searchPattern, searchPattern, searchPattern, searchPattern], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });
    }

    // Get customer by ID

    async getCustomerByPhone(phone) {
        return new Promise((resolve, reject) => {
            try {
                const rawPhone = (phone || '').toString().trim();
                if (!rawPhone) return resolve(null);

                const variants = generatePhoneVariants(rawPhone);
                if (variants.length === 0) return resolve(null);
                const placeholders = variants.map(() => '?').join(', ');

                const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.speed as package_speed, p.image_filename as package_image,
                       ca.name as coverage_area_name,
                       r.name as router_name,
                       CASE 
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'unpaid' 
                               AND i.due_date < date('now')
                           ) THEN 'overdue'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'unpaid'
                           ) THEN 'unpaid'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'paid'
                           ) THEN 'paid'
                           ELSE 'no_invoice'
                       END as payment_status
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id 
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                LEFT JOIN routers r ON c.router_id = r.id
                WHERE c.phone IN (${placeholders})
                   OR REPLACE(c.phone, ' ', '') IN (${placeholders})
                LIMIT 1
            `;

                this.db.get(sql, [...variants, ...variants], (err, row) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve(row || null);
                    }
                });
            } catch (e) {
                reject(e);
            }
        });
    }

    async getCustomerById(id) {
        return new Promise((resolve, reject) => {
            try {
                if (!id) return resolve(null);
                
                const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.speed as package_speed, p.image_filename as package_image,
                       ca.name as coverage_area_name,
                       r.name as router_name,
                       a.username as approved_by_admin_name,
                       CASE 
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'unpaid' 
                               AND i.due_date < date('now')
                           ) THEN 'overdue'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'unpaid'
                           ) THEN 'unpaid'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'paid'
                           ) THEN 'paid'
                           ELSE 'no_invoice'
                       END as payment_status
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id 
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                LEFT JOIN routers r ON c.router_id = r.id
                LEFT JOIN admins a ON c.approved_by_admin_id = a.id
                WHERE c.id = ?
            `;

                this.db.get(sql, [id], (err, row) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve(row || null);
                    }
                });
            } catch (e) {
                reject(e);
            }
        });
    }

    async getCustomerByWhatsAppLid(lid) {
        return new Promise((resolve, reject) => {
            try {
                if (!lid) {
                    return resolve(null);
                }

                const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.speed as package_speed, p.image_filename as package_image,
                       CASE 
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'unpaid' 
                               AND i.due_date < date('now')
                           ) THEN 'overdue'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'unpaid'
                           ) THEN 'unpaid'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'paid'
                           ) THEN 'paid'
                           ELSE 'no_invoice'
                       END as payment_status
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id 
                WHERE c.whatsapp_lid = ?
            `;

                this.db.get(sql, [lid], (err, row) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve(row || null);
                    }
                });
            } catch (e) {
                reject(e);
            }
        });
    }

    async updateCustomerWhatsAppLid(customerId, lid) {
        return new Promise((resolve, reject) => {
            try {
                if (!customerId || !lid) {
                    return reject(new Error('Customer ID and WhatsApp LID are required'));
                }

                // First check if LID is already used by another customer
                const checkSql = `SELECT id, name FROM customers WHERE whatsapp_lid = ? AND id != ?`;

                this.db.get(checkSql, [lid, customerId], (err, existingCustomer) => {
                    if (err) {
                        return reject(err);
                    }

                    if (existingCustomer) {
                        return reject(new Error(`WhatsApp LID sudah terdaftar untuk pelanggan: ${existingCustomer.name}`));
                    }

                    // Update the customer's WhatsApp LID
                    const updateSql = `UPDATE customers SET whatsapp_lid = ? WHERE id = ?`;

                    this.db.run(updateSql, [lid, customerId], function (err) {
                        if (err) {
                            reject(err);
                        } else {
                            resolve({
                                id: customerId,
                                whatsapp_lid: lid,
                                updated: this.changes > 0
                            });
                        }
                    });
                });
            } catch (e) {
                reject(e);
            }
        });
    }

    async getCustomerByNameOrPhone(searchTerm) {
        return new Promise((resolve, reject) => {
            // Bersihkan nomor telefon (hapus karakter non-digit)
            const cleanPhone = searchTerm.replace(/\D/g, '');

            const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.speed as package_speed, p.image_filename as package_image,
                       CASE 
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'unpaid' 
                               AND i.due_date < date('now')
                           ) THEN 'overdue'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'unpaid'
                           ) THEN 'unpaid'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'paid'
                           ) THEN 'paid'
                           ELSE 'no_invoice'
                       END as payment_status
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id 
                WHERE c.phone = ? 
                   OR c.name LIKE ? 
                   OR c.username LIKE ?
                ORDER BY 
                    CASE 
                        WHEN c.phone = ? THEN 1
                        WHEN c.name = ? THEN 2
                        WHEN c.name LIKE ? THEN 3
                        WHEN c.username LIKE ? THEN 4
                        ELSE 5
                    END
                LIMIT 1
            `;

            const likeTerm = `%${searchTerm}%`;
            const params = [
                cleanPhone,            // Exact phone match
                likeTerm,             // Name LIKE
                likeTerm,             // Username LIKE
                cleanPhone,           // ORDER BY phone exact
                searchTerm,           // ORDER BY name exact
                `${searchTerm}%`,     // ORDER BY name starts with
                likeTerm              // ORDER BY username LIKE
            ];

            this.db.get(sql, params, (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row);
                }
            });
        });
    }

    async findCustomersByNameOrPhone(searchTerm) {
        return new Promise((resolve, reject) => {
            // Bersihkan nomor telefon (hapus karakter non-digit) 
            const cleanPhone = searchTerm.replace(/\D/g, '');

            const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.speed as package_speed,
                       CASE 
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'unpaid' 
                               AND i.due_date < date('now')
                           ) THEN 'overdue'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'unpaid'
                           ) THEN 'unpaid'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND LOWER(i.status) = 'paid'
                           ) THEN 'paid'
                           ELSE 'no_invoice'
                       END as payment_status
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id 
                WHERE c.phone = ? 
                   OR c.name LIKE ? 
                   OR c.username LIKE ?
                ORDER BY 
                    CASE 
                        WHEN c.phone = ? THEN 1
                        WHEN c.name = ? THEN 2
                        WHEN c.name LIKE ? THEN 3
                        WHEN c.username LIKE ? THEN 4
                        ELSE 5
                    END
                LIMIT 5
            `;

            const likeTerm = `%${searchTerm}%`;
            const params = [
                cleanPhone,            // Exact phone match
                likeTerm,             // Name LIKE
                likeTerm,             // Username LIKE
                cleanPhone,           // ORDER BY phone exact
                searchTerm,           // ORDER BY name exact
                `${searchTerm}%`,     // ORDER BY name starts with
                likeTerm              // ORDER BY username LIKE
            ];

            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });
    }

    async updateCustomer(phone, customerData) {
        return this.updateCustomerByPhone(phone, customerData);
    }

    async updateCustomerByPhone(oldPhone, customerData) {
        const oldCustomer = await this.getCustomerByPhone(oldPhone);
        if (!oldCustomer) {
            throw new Error('Pelanggan tidak ditemukan');
        }
        return this.updateCustomerById(oldCustomer.id, customerData);
    }

    async updateCustomerById(id, customerData) {
        return new Promise(async (resolve, reject) => {
            // Pastikan database sudah siap
            if (!this.db) {
                console.error('Database not initialized');
                return reject(new Error('Database not initialized'));
            }

            // Simpan reference database untuk digunakan di callback
            const db = this.db;

            const { 
                name, username, phone, pppoe_username, email, address, 
                package_id, odp_id, pppoe_profile, status, auto_suspension, 
                billing_day, latitude, longitude, cable_type, cable_length, 
                port_number, cable_status, cable_notes, coverage_area_id, 
                bot_status, ktp_filename, ktp_photo_path, foto_rumah, foto_modem, router_id,
                is_free, static_ip, assigned_ip, mac_address,
                olt_id, onu_sn, onu_index, olt_rack, olt_shelf, olt_slot, olt_pon,
                pppoe_password, nik, onu_type, registration_source,
                approved_by_admin_id, approval_date, join_date
            } = customerData;

            // Sanitasi join_date ke WIB/Jakarta jika di-update
            let finalJoinDate = join_date;
            if (finalJoinDate && /^\d{4}-\d{2}-\d{2}$/.test(finalJoinDate.trim())) {
                const d = new Date();
                const formatter = new Intl.DateTimeFormat('id-ID', {
                    timeZone: 'Asia/Jakarta',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false
                });
                const parts = formatter.formatToParts(d);
                const p = {};
                parts.forEach(part => {
                    p[part.type] = part.value;
                });
                finalJoinDate = `${finalJoinDate.trim()} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:${String(p.second).padStart(2, '0')}`;
            }

            // Dapatkan data customer lama
            try {
                const oldCustomer = await this.getCustomerById(id);
                if (!oldCustomer) {
                    return reject(new Error('Pelanggan tidak ditemukan'));
                }

                const oldPhone = oldCustomer.phone;
                const oldPPPoE = oldCustomer.pppoe_username;

                const countryHint = customerData.phone_country_code || oldCustomer.phone_country_code || 'ID';
                let finalUpdatePhone = oldPhone;
                let finalUpdateCountry = oldCustomer.phone_country_code || 'ID';
                if (phone !== undefined && String(phone).trim() !== '') {
                    const parsedUpd = parsePhone(phone, countryHint);
                    finalUpdatePhone = parsedUpd.valid ? parsedUpd.e164 : (toE164(phone, countryHint) || String(phone).trim());
                    finalUpdateCountry = parsedUpd.country || String(countryHint).toUpperCase();
                }

                // Normalisasi billing_day (1-28) dengan fallback ke nilai lama atau 15
                const normBillingDay = Math.min(Math.max(parseInt(billing_day !== undefined ? billing_day : (oldCustomer.billing_day ?? 15), 10) || 15, 1), 28);

                const sql = `UPDATE customers SET 
                    name = ?, username = ?, phone = ?, phone_country_code = ?, pppoe_username = ?, email = ?, address = ?, 
                    package_id = ?, odp_id = ?, pppoe_profile = ?, status = ?, auto_suspension = ?, 
                    billing_day = ?, latitude = ?, longitude = ?, cable_type = ?, cable_length = ?, 
                    port_number = ?, cable_status = ?, cable_notes = ?, coverage_area_id = ?, 
                    bot_status = ?, ktp_filename = ?, ktp_photo_path = ?, foto_rumah = ?, foto_modem = ?, router_id = ?,
                    is_free = ?, static_ip = ?, assigned_ip = ?, mac_address = ?,
                    olt_id = ?, onu_sn = ?, onu_index = ?, 
                    olt_rack = ?, olt_shelf = ?, olt_slot = ?, olt_pon = ?,
                    pppoe_password = ?, nik = ?, onu_type = ?, registration_source = ?,
                    approved_by_admin_id = ?, approval_date = ?, join_date = ?
                    WHERE id = ?`;

                db.run(sql, [
                    name !== undefined ? name : oldCustomer.name,
                    username || oldCustomer.username,
                    finalUpdatePhone,
                    finalUpdateCountry,
                    pppoe_username !== undefined ? pppoe_username : oldCustomer.pppoe_username,
                    email !== undefined ? email : oldCustomer.email,
                    address !== undefined ? address : oldCustomer.address,
                    package_id !== undefined ? package_id : oldCustomer.package_id,
                    odp_id !== undefined ? odp_id : oldCustomer.odp_id,
                    pppoe_profile !== undefined ? pppoe_profile : oldCustomer.pppoe_profile,
                    status || oldCustomer.status,
                    auto_suspension !== undefined ? auto_suspension : oldCustomer.auto_suspension,
                    normBillingDay,
                    latitude !== undefined ? parseFloat(latitude) : oldCustomer.latitude,
                    longitude !== undefined ? parseFloat(longitude) : oldCustomer.longitude,
                    cable_type !== undefined ? cable_type : oldCustomer.cable_type,
                    cable_length !== undefined ? cable_length : oldCustomer.cable_length,
                    port_number !== undefined ? port_number : oldCustomer.port_number,
                    cable_status !== undefined ? cable_status : oldCustomer.cable_status,
                    cable_notes !== undefined ? cable_notes : oldCustomer.cable_notes,
                    coverage_area_id !== undefined ? coverage_area_id : oldCustomer.coverage_area_id,
                    bot_status !== undefined ? bot_status : oldCustomer.bot_status,
                    ktp_filename !== undefined ? ktp_filename : oldCustomer.ktp_filename,
                    ktp_photo_path !== undefined ? ktp_photo_path : oldCustomer.ktp_photo_path,
                    foto_rumah !== undefined ? foto_rumah : oldCustomer.foto_rumah,
                    foto_modem !== undefined ? foto_modem : oldCustomer.foto_modem,
                    router_id !== undefined ? router_id : oldCustomer.router_id,
                    is_free !== undefined ? is_free : oldCustomer.is_free,
                    static_ip !== undefined ? static_ip : oldCustomer.static_ip,
                    assigned_ip !== undefined ? assigned_ip : oldCustomer.assigned_ip,
                    mac_address !== undefined ? mac_address : oldCustomer.mac_address,
                    olt_id !== undefined ? olt_id : oldCustomer.olt_id,
                    onu_sn !== undefined ? onu_sn : oldCustomer.onu_sn,
                    onu_index !== undefined ? onu_index : oldCustomer.onu_index,
                    olt_rack !== undefined ? olt_rack : oldCustomer.olt_rack,
                    olt_shelf !== undefined ? olt_shelf : oldCustomer.olt_shelf,
                    olt_slot !== undefined ? olt_slot : oldCustomer.olt_slot,
                    olt_pon !== undefined ? olt_pon : oldCustomer.olt_pon,
                    pppoe_password !== undefined ? pppoe_password : oldCustomer.pppoe_password,
                    nik !== undefined ? nik : oldCustomer.nik,
                    onu_type !== undefined ? onu_type : oldCustomer.onu_type,
                    registration_source !== undefined ? registration_source : oldCustomer.registration_source,
                    approved_by_admin_id !== undefined ? approved_by_admin_id : oldCustomer.approved_by_admin_id,
                    approval_date !== undefined ? approval_date : oldCustomer.approval_date,
                    finalJoinDate !== undefined ? finalJoinDate : oldCustomer.join_date,
                    id
                ], async function (err) {
                    if (err) {
                        reject(err);
                    } else {
                        // GenieACS sync
                        const newPhone = phone || oldPhone;
                        if (newPhone && (newPhone !== oldPhone || pppoe_username !== oldPPPoE)) {
                            // GenieACS logic (shortened for brevity but keeping same functionality)
                            try {
                                const genieacs = require('./genieacs');
                                if (oldPhone && oldPPPoE) {
                                    const oldDevice = await genieacs.findDeviceByPPPoE(oldPPPoE).catch(() => null);
                                    if (oldDevice) await genieacs.removeTagFromDevice(oldDevice._id, oldPhone).catch(() => null);
                                }
                                const pppoeToUse = pppoe_username || oldCustomer.pppoe_username || oldCustomer.username;
                                const device = await genieacs.findDeviceByPPPoE(pppoeToUse).catch(() => null);
                                if (device) await genieacs.addTagToDevice(device._id, newPhone).catch(() => null);
                            } catch (e) {
                                console.error('GenieACS sync error:', e);
                            }
                        }

                        // Cable route update logic
                        if (odp_id !== undefined || cable_type !== undefined || cable_length !== undefined || 
                            port_number !== undefined || cable_status !== undefined || cable_notes !== undefined) {
                            
                            console.log(`🔧 Updating cable route for customer ${oldCustomer.username}, odp_id: ${odp_id}`);
                            try {
                                const customerId = id;

                                // Cek apakah sudah ada cable route untuk customer ini
                                const existingRoute = await new Promise((resolve, reject) => {
                                    db.get('SELECT * FROM cable_routes WHERE customer_id = ?', [customerId], (err, row) => {
                                        if (err) reject(err);
                                        else resolve(row);
                                    });
                                });

                                if (existingRoute) {
                                    console.log(`📝 Found existing cable route for customer ${oldCustomer.username}, updating...`);
                                    const updateSql = `
                                        UPDATE cable_routes 
                                        SET odp_id = ?, cable_type = ?, cable_length = ?, port_number = ?, status = ?, notes = ?, updated_at = (datetime('now', '+7 hours'))
                                        WHERE customer_id = ?
                                    `;

                                    await new Promise((resolveUpdate, rejectUpdate) => {
                                        db.run(updateSql, [
                                            odp_id !== undefined ? odp_id : existingRoute.odp_id,
                                            cable_type !== undefined ? cable_type : existingRoute.cable_type,
                                            cable_length !== undefined ? cable_length : existingRoute.cable_length,
                                            port_number !== undefined ? port_number : existingRoute.port_number,
                                            cable_status !== undefined ? cable_status : existingRoute.status,
                                            cable_notes !== undefined ? cable_notes : existingRoute.notes,
                                            customerId
                                        ], function (err) {
                                            if (err) rejectUpdate(err);
                                            else resolveUpdate();
                                        });
                                    });
                                } else if (odp_id) {
                                    console.log(`📝 Creating new cable route for customer ${oldCustomer.username}...`);
                                    const cableRouteSql = `
                                        INSERT INTO cable_routes (customer_id, odp_id, cable_type, cable_length, port_number, status, notes)
                                        VALUES (?, ?, ?, ?, ?, ?, ?)
                                    `;

                                    await new Promise((resolveInsert, rejectInsert) => {
                                        db.run(cableRouteSql, [
                                            customerId,
                                            odp_id,
                                            cable_type || 'Fiber Optic',
                                            cable_length || 0,
                                            port_number || 1,
                                            cable_status || 'connected',
                                            cable_notes || `Auto-created for customer ${name || oldCustomer.name}`
                                        ], function (err) {
                                            if (err) rejectInsert(err);
                                            else resolveInsert();
                                        });
                                    });
                                }
                            } catch (cableError) {
                                console.error(`❌ Error handling cable route for customer ${oldCustomer.username}:`, cableError.message);
                            }
                        }

                        resolve({ id, ...customerData });
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }


    async deleteCustomer(phone) {
        return new Promise(async (resolve, reject) => {
            try {
                // Dapatkan data customer sebelum dihapus
                const customer = await this.getCustomerByPhone(phone);
                if (!customer) {
                    reject(new Error('Pelanggan tidak ditemukan'));
                    return;
                }

                // Cek apakah ada invoice yang terkait dengan customer ini
                const invoices = await this.getInvoicesByCustomer(customer.id);
                if (invoices && invoices.length > 0) {
                    reject(new Error(`Tidak dapat menghapus pelanggan: ${invoices.length} tagihan masih ada untuk pelanggan ini. Silakan hapus semua tagihan terlebih dahulu.`));
                    return;
                }

                // Hapus data terkait secara manual untuk menghindari FK constraint error
                const cleanupQueries = [
                    { sql: `DELETE FROM cable_routes WHERE customer_id = ?`, name: 'cable_routes' },
                    { sql: `DELETE FROM service_requests WHERE customer_id = ?`, name: 'service_requests' },
                    { sql: `DELETE FROM collector_payments WHERE customer_id = ?`, name: 'collector_payments' },
                    { sql: `DELETE FROM collector_assignments WHERE customer_id = ?`, name: 'collector_assignments' },
                    { sql: `DELETE FROM downtime_logs WHERE customer_id = ?`, name: 'downtime_logs' },
                    { sql: `DELETE FROM customer_docs WHERE customer_id = ?`, name: 'customer_docs' },
                    { sql: `DELETE FROM agent_monthly_payments WHERE customer_id = ?`, name: 'agent_monthly_payments' },
                    { sql: `DELETE FROM agent_payments WHERE customer_id = ?`, name: 'agent_payments' },
                    { sql: `DELETE FROM chatbot_logs WHERE customer_id = ?`, name: 'chatbot_logs' },
                    { sql: `DELETE FROM live_chats WHERE customer_id = ?`, name: 'live_chats' },
                    { sql: `DELETE FROM collector_payment_requests WHERE customer_id = ?`, name: 'collector_payment_requests' },
                    { sql: `DELETE FROM transactions WHERE customer_id = ?`, name: 'transactions' }
                ];

                for (const query of cleanupQueries) {
                    await new Promise((resolveQuery) => {
                        this.db.run(query.sql, [customer.id], (err) => {
                            if (err) {
                                console.error(`❌ Error cleaning up ${query.name} for customer ${customer.username}:`, err.message);
                            } else {
                                // console.log(`✅ Successfully cleaned up ${query.name} for customer ${customer.username}`);
                            }
                            resolveQuery();
                        });
                    });
                }

                const sql = `DELETE FROM customers WHERE phone = ?`;

                this.db.run(sql, [phone], async function (err) {
                    if (err) {
                        reject(err);
                    } else {
                        // Hapus tag dari GenieACS jika ada nomor telepon
                        if (customer.phone) {
                            try {
                                const genieacs = require('./genieacs');
                                const pppoeToUse = customer.pppoe_username || customer.username; // Fallback ke username jika pppoe_username kosong
                                const device = await genieacs.findDeviceByPPPoE(pppoeToUse);

                                if (device) {
                                    await genieacs.removeTagFromDevice(device._id, customer.phone);
                                    console.log(`Removed phone tag ${customer.phone} from device ${device._id} for deleted customer ${customer.username} (PPPoE: ${pppoeToUse})`);
                                } else {
                                    console.warn(`No device found with PPPoE Username ${pppoeToUse} for deleted customer ${customer.username}`);
                                }
                            } catch (genieacsError) {
                                console.error(`Error removing phone tag from GenieACS for deleted customer ${customer.username}:`, genieacsError.message);
                                // Jangan reject, karena customer sudah berhasil dihapus di billing
                                // Log error tapi lanjutkan proses
                            }
                        }

                        resolve({ username: customer.username, deleted: true });
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    async deleteCustomerById(id) {
        return new Promise(async (resolve, reject) => {
            try {
                // Dapatkan data customer sebelum dihapus
                const customer = await this.getCustomerById(id);
                if (!customer) {
                    reject(new Error('Pelanggan tidak ditemukan'));
                    return;
                }

                // Cek apakah ada invoice yang terkait dengan customer ini
                const invoices = await this.getInvoicesByCustomer(customer.id);
                if (invoices && invoices.length > 0) {
                    reject(new Error(`Tidak dapat menghapus pelanggan: ${invoices.length} tagihan masih ada untuk pelanggan ini. Silakan hapus semua tagihan terlebih dahulu.`));
                    return;
                }

                // Hapus data terkait secara manual untuk menghindari FK constraint error
                const cleanupQueries = [
                    { sql: `DELETE FROM cable_routes WHERE customer_id = ?`, name: 'cable_routes' },
                    { sql: `DELETE FROM service_requests WHERE customer_id = ?`, name: 'service_requests' },
                    { sql: `DELETE FROM collector_payments WHERE customer_id = ?`, name: 'collector_payments' },
                    { sql: `DELETE FROM collector_assignments WHERE customer_id = ?`, name: 'collector_assignments' },
                    { sql: `DELETE FROM downtime_logs WHERE customer_id = ?`, name: 'downtime_logs' },
                    { sql: `DELETE FROM customer_docs WHERE customer_id = ?`, name: 'customer_docs' },
                    { sql: `DELETE FROM agent_monthly_payments WHERE customer_id = ?`, name: 'agent_monthly_payments' },
                    { sql: `DELETE FROM agent_payments WHERE customer_id = ?`, name: 'agent_payments' },
                    { sql: `DELETE FROM chatbot_logs WHERE customer_id = ?`, name: 'chatbot_logs' },
                    { sql: `DELETE FROM live_chats WHERE customer_id = ?`, name: 'live_chats' },
                    { sql: `DELETE FROM collector_payment_requests WHERE customer_id = ?`, name: 'collector_payment_requests' },
                    { sql: `DELETE FROM transactions WHERE customer_id = ?`, name: 'transactions' }
                ];

                for (const query of cleanupQueries) {
                    await new Promise((resolveQuery) => {
                        this.db.run(query.sql, [customer.id], (err) => {
                            if (err) {
                                console.error(`❌ Error cleaning up ${query.name} for customer ${customer.username}:`, err.message);
                            } else {
                                // console.log(`✅ Successfully cleaned up ${query.name} for customer ${customer.username}`);
                            }
                            resolveQuery();
                        });
                    });
                }

                const sql = `DELETE FROM customers WHERE id = ?`;

                this.db.run(sql, [id], async function (err) {
                    if (err) {
                        reject(err);
                    } else {
                        // Hapus tag dari GenieACS jika ada nomor telepon
                        if (customer.phone) {
                            try {
                                const genieacs = require('./genieacs');
                                const pppoeToUse = customer.pppoe_username || customer.username; // Fallback ke username jika pppoe_username kosong
                                const device = await genieacs.findDeviceByPPPoE(pppoeToUse);

                                if (device) {
                                    await genieacs.removeTagFromDevice(device._id, customer.phone);
                                    console.log(`Removed phone tag ${customer.phone} from device ${device._id} for deleted customer ${customer.username} (PPPoE: ${pppoeToUse})`);
                                } else {
                                    console.warn(`No device found with PPPoE Username ${pppoeToUse} for deleted customer ${customer.username}`);
                                }
                            } catch (genieacsError) {
                                console.error(`Error removing phone tag from GenieACS for deleted customer ${customer.username}:`, genieacsError.message);
                                // Jangan reject, karena customer sudah berhasil dihapus di billing
                                // Log error tapi lanjutkan proses
                            }
                        }

                        resolve({ username: customer.username, deleted: true });
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    // Helper function to calculate price with tax
    calculatePriceWithTax(price, taxRate) {
        if (!taxRate || taxRate === 0) {
            return Math.round(price);
        }
        const amount = price * (1 + taxRate / 100);
        return Math.round(amount); // Konsisten rounding untuk menghilangkan desimal
    }

    // Invoice Management
    async createInvoice(invoiceData) {
        return new Promise((resolve, reject) => {
            const { customer_id, package_id, amount, due_date, notes, base_amount, tax_rate, arrears_amount = 0, invoice_type = 'monthly', auto_pay = true } = invoiceData;
            const invoice_number = invoiceData.invoice_number || this.generateInvoiceNumber();

            // Check if base_amount and tax_rate columns exist
            let sql, params;
            if (base_amount !== undefined && tax_rate !== undefined) {
                sql = `INSERT INTO invoices (customer_id, package_id, invoice_number, amount, base_amount, tax_rate, arrears_amount, due_date, notes, invoice_type, created_by, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpaid')`;
                params = [customer_id, package_id, invoice_number, amount, base_amount, tax_rate, arrears_amount, due_date, notes, invoice_type, invoiceData.created_by || null];
            } else {
                sql = `INSERT INTO invoices (customer_id, package_id, invoice_number, amount, arrears_amount, due_date, notes, invoice_type, created_by, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpaid')`;
                params = [customer_id, package_id, invoice_number, amount, arrears_amount, due_date, notes, invoice_type, invoiceData.created_by || null];
            }

            this.db.run(sql, params, async function (err) {
                if (err) {
                    reject(err);
                } else {
                    const id = this.lastID;
                    const result = { id, invoice_number, ...invoiceData };
                    
                    // Auto-Pay from wallet balance if enabled
                    if (auto_pay && invoice_type === 'monthly') {
                        try {
                            const billingManager = require('./billing');
                            // Using the singleton or this
                            const manager = (typeof billingManager.getInvoiceById === 'function') ? billingManager : this;
                            
                            // Re-fetch to ensure we have context
                            await manager.applyWalletBalance(id).catch(e => console.error('Auto-pay error:', e));
                        } catch (apError) {
                            console.error('Failed to trigger auto-pay:', apError);
                        }
                    }
                    
                    resolve(result);
                }
            });
        });
    }

    async createManualInvoice(invoiceData) {
        return new Promise((resolve, reject) => {
            const { 
                customer_id, 
                package_id, 
                non_customer_name, 
                amount, 
                due_date, 
                notes, 
                items, 
                invoice_type = 'manual' 
            } = invoiceData;
            
            const invoice_number = invoiceData.invoice_number || `INV-MAN-${Date.now()}`;
            
            // Note: items is expected a JSON string or an object that will be stringified
            const itemsJson = typeof items === 'string' ? items : JSON.stringify(items || []);

            const sql = `INSERT INTO invoices (
                customer_id, 
                package_id, 
                non_customer_name, 
                invoice_number, 
                amount, 
                due_date, 
                notes, 
                items, 
                invoice_type,
                status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpaid')`;
            
            const params = [
                (customer_id && customer_id !== '0') ? customer_id : null,
                (package_id && package_id !== '0') ? package_id : null,
                non_customer_name || null,
                invoice_number,
                amount,
                due_date,
                notes || '',
                itemsJson,
                invoice_type
            ];

            this.db.run(sql, params, function (err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id: this.lastID, invoice_number, ...invoiceData });
                }
            });
        });
    }

    async updateManualInvoice(id, invoiceData) {
        return new Promise((resolve, reject) => {
            const { 
                customer_id, 
                non_customer_name, 
                amount, 
                due_date, 
                notes, 
                items 
            } = invoiceData;
            
            const itemsJson = typeof items === 'string' ? items : JSON.stringify(items || []);

            const sql = `UPDATE invoices SET 
                customer_id = ?, 
                non_customer_name = ?, 
                amount = ?, 
                due_date = ?, 
                notes = ?, 
                items = ?
                WHERE id = ?`;
            
            const params = [
                (customer_id && customer_id !== '0') ? customer_id : null,
                non_customer_name || null,
                amount,
                due_date,
                notes || '',
                itemsJson,
                id
            ];

            this.db.run(sql, params, function (err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id, ...invoiceData });
                }
            });
        });
    }

    async getInvoiceSummaryStats(filtersOrUsername = null) {
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT 
                    COALESCE(SUM(CASE WHEN LOWER(i.status) = 'paid' THEN i.amount ELSE 0 END), 0) as paid_amount,
                    COALESCE(SUM(CASE WHEN LOWER(i.status) = 'unpaid' AND date(i.due_date) >= date('now', 'localtime') THEN i.amount ELSE 0 END), 0) as unpaid_amount,
                    COALESCE(SUM(CASE WHEN LOWER(i.status) = 'unpaid' AND date(i.due_date) < date('now', 'localtime') THEN i.amount ELSE 0 END), 0) as overdue_amount,
                    COALESCE(SUM(i.amount), 0) as total_amount
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                WHERE 1=1
            `;
            const params = [];

            let customerUsername = null;
            let filters = {};

            if (typeof filtersOrUsername === 'string') {
                customerUsername = filtersOrUsername;
            } else if (filtersOrUsername !== null && typeof filtersOrUsername === 'object') {
                filters = filtersOrUsername;
                customerUsername = filters.customerUsername || null;
            }

            if (customerUsername) {
                sql += ` AND c.username = ?`;
                params.push(customerUsername);
            }

            if (filters.status) {
                const statusLower = (filters.status || '').toLowerCase();
                if (statusLower === 'belum lunas') {
                    sql += ` AND (LOWER(i.status) = 'unpaid' OR LOWER(i.status) = 'overdue')`;
                } else if (statusLower === 'lunas') {
                    sql += ` AND LOWER(i.status) = 'paid'`;
                } else if (statusLower) {
                    sql += ` AND LOWER(i.status) = ?`;
                    params.push(statusLower);
                }
            }


            if (filters.type) {
                sql += ` AND i.invoice_type = ?`;
                params.push(filters.type);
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
                    sql += ` AND ca.name IN (${placeholders})`;
                    params.push(...areaList);
                }
            }

            if (filters.search) {
                sql += ` AND (i.invoice_number LIKE ? OR c.name LIKE ? OR c.phone LIKE ? OR c.pppoe_username LIKE ?)`;
                const s = `%${filters.search}%`;
                params.push(s, s, s, s);
            }

            if (filters.period) {
                if (filters.period === 'this_month') {
                    sql += ` AND strftime('%Y-%m', i.created_at) = strftime('%Y-%m', 'now', 'localtime')`;
                } else if (filters.period === 'last_month') {
                    sql += ` AND strftime('%Y-%m', i.created_at) = strftime('%Y-%m', 'now', '-1 month', 'localtime')`;
                } else if (filters.period === 'tunggakan') {
                    sql += ` AND LOWER(i.status) = 'unpaid' AND strftime('%Y-%m', i.due_date) < strftime('%Y-%m', 'now', 'localtime')`;
                } else if (filters.period === 'terlambat') {
                    sql += ` AND LOWER(i.status) = 'unpaid' AND date(i.due_date) < date('now', 'localtime')`;
                } else if (filters.period === 'belum_bayar') {
                    sql += ` AND LOWER(i.status) = 'unpaid' AND date(i.due_date) >= date('now', 'localtime')`;
                }
            }

            if (filters.month !== undefined && filters.month !== "") {
                sql += ` AND strftime('%m', i.due_date) = ?`;
                params.push(String(parseInt(filters.month) + 1).padStart(2, '0'));
            }
            if (filters.year) {
                sql += ` AND strftime('%Y', i.due_date) = ?`;
                params.push(filters.year);
            }
            if (filters.startDate) {
                sql += ` AND date(i.due_date) >= date(?)`;
                params.push(filters.startDate);
            }
            if (filters.endDate) {
                sql += ` AND date(i.due_date) <= date(?)`;
                params.push(filters.endDate);
            }

            if (filters.collectorId) {
                if (filters.collectorId === 'none') {
                    sql += ` AND i.collector_id IS NULL`;
                } else {
                    sql += ` AND i.collector_id = ?`;
                    params.push(filters.collectorId);
                }
            }

            if (filters.customerStatus) {
                const custStatus = filters.customerStatus.toLowerCase();
                if (custStatus === 'aktif' || custStatus === 'active') {
                    sql += " AND (LOWER(c.status) = 'active' OR LOWER(c.status) = 'aktif')";
                } else if (custStatus === 'isolir' || custStatus === 'suspended' || custStatus === 'nonaktif') {
                    sql += " AND (LOWER(c.status) = 'suspended' OR LOWER(c.status) = 'isolir' OR LOWER(c.status) = 'nonaktif')";
                }
            }

            if (filters.hasArrears === 'yes') {
                sql += ` AND i.customer_id IN (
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
                    sql += " AND i.last_broadcast_at IS NOT NULL AND i.last_broadcast_at != ''";
                } else if (bStatus === 'unsent' || bStatus === 'belum') {
                    sql += " AND (i.last_broadcast_at IS NULL OR i.last_broadcast_at = '')";
                }
            }

            this.db.get(sql, params, (err, row) => {
                if (err) reject(err);
                else resolve(row || { paid_amount: 0, unpaid_amount: 0, overdue_amount: 0, total_amount: 0 });
            });
        });
    }

    async getInvoices(filtersOrUsername = null, limit = null, offset = null) {
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT i.*, c.username, c.name as customer_name, c.phone as customer_phone,
                       p.name as package_name, p.speed as package_speed, ca.name as coverage_area
                FROM invoices i
                LEFT JOIN customers c ON i.customer_id = c.id
                LEFT JOIN packages p ON i.package_id = p.id
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                WHERE 1=1
            `;

            const params = [];
            
            let customerUsername = null;
            let filters = {};

            if (typeof filtersOrUsername === 'string') {
                customerUsername = filtersOrUsername;
            } else if (filtersOrUsername !== null && typeof filtersOrUsername === 'object') {
                filters = filtersOrUsername;
                customerUsername = filters.customerUsername || null;
            }

            if (customerUsername) {
                sql += ` AND c.username = ?`;
                params.push(customerUsername);
            }

            if (filters.status) {
                sql += ` AND LOWER(i.status) = ?`;
                params.push(filters.status.toLowerCase());
            }

            if (filters.type) {
                sql += ` AND i.invoice_type = ?`;
                params.push(filters.type);
            }

            if (filters.area) {
                sql += ` AND (c.coverage_area_id = ? OR ca.name = ?)`;
                params.push(filters.area, filters.area);
            }

            if (filters.search) {
                sql += ` AND (LOWER(i.invoice_number) LIKE LOWER(?) OR LOWER(c.name) LIKE LOWER(?) OR LOWER(c.username) LIKE LOWER(?) OR LOWER(c.phone) LIKE LOWER(?) OR LOWER(c.pppoe_username) LIKE LOWER(?))`;

                const s = `%${filters.search}%`;
                params.push(s, s, s, s, s);
            }

            if (filters.period) {
                if (filters.period === 'this_month') {
                    sql += ` AND strftime('%Y-%m', i.created_at) = strftime('%Y-%m', 'now', 'localtime')`;
                } else if (filters.period === 'last_month') {
                    sql += ` AND strftime('%Y-%m', i.created_at) = strftime('%Y-%m', 'now', '-1 month', 'localtime')`;
                } else if (filters.period === 'tunggakan') {
                    sql += ` AND LOWER(i.status) = 'unpaid' AND strftime('%Y-%m', i.due_date) < strftime('%Y-%m', 'now', 'localtime')`;
                } else if (filters.period === 'terlambat') {
                    sql += ` AND LOWER(i.status) = 'unpaid' AND date(i.due_date) < date('now', 'localtime')`;
                } else if (filters.period === 'belum_bayar') {
                    sql += ` AND LOWER(i.status) = 'unpaid' AND date(i.due_date) >= date('now', 'localtime')`;
                }
            }

            sql += ` ORDER BY i.created_at DESC`;

            if (limit) {
                sql += ` LIMIT ?`;
                params.push(limit);

                if (offset) {
                    sql += ` OFFSET ?`;
                    params.push(offset);
                }
            }

            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async getUnpaidInvoices() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*, c.username, c.name as customer_name, c.phone as customer_phone,
                       p.name as package_name, p.speed as package_speed
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                JOIN packages p ON i.package_id = p.id
                WHERE LOWER(i.status) = 'unpaid'
                ORDER BY i.due_date ASC, i.created_at DESC
            `;

            this.db.all(sql, [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });
    }

    async getPaidInvoices() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*, c.username, c.name as customer_name, c.phone as customer_phone,
                       p.name as package_name, p.speed as package_speed,
                       pay.payment_date, pay.payment_method
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                JOIN packages p ON i.package_id = p.id
                LEFT JOIN payments pay ON i.id = pay.invoice_id
                WHERE LOWER(i.status) = 'paid'
                ORDER BY i.payment_date DESC, i.created_at DESC
            `;

            this.db.all(sql, [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });
    }

    async getInvoicesCount(filtersOrUsername = null) {
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT COUNT(*) as count 
                FROM invoices i 
                JOIN customers c ON i.customer_id = c.id 
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                WHERE 1=1
            `;
            const params = [];

            let customerUsername = null;
            let filters = {};

            if (typeof filtersOrUsername === 'string') {
                customerUsername = filtersOrUsername;
            } else if (filtersOrUsername !== null && typeof filtersOrUsername === 'object') {
                filters = filtersOrUsername;
                customerUsername = filters.customerUsername || null;
            }

            if (customerUsername) {
                sql += ` AND c.username = ?`;
                params.push(customerUsername);
            }

            if (filters.status) {
                sql += ` AND LOWER(i.status) = ?`;
                params.push(filters.status.toLowerCase());
            }

            if (filters.type) {
                sql += ` AND i.invoice_type = ?`;
                params.push(filters.type);
            }

            if (filters.area) {
                sql += ` AND (c.coverage_area_id = ? OR ca.name = ?)`;
                params.push(filters.area, filters.area);
            }

            if (filters.search) {
                sql += ` AND (LOWER(i.invoice_number) LIKE LOWER(?) OR LOWER(c.name) LIKE LOWER(?) OR LOWER(c.username) LIKE LOWER(?) OR LOWER(c.phone) LIKE LOWER(?) OR LOWER(c.pppoe_username) LIKE LOWER(?))`;

                const s = `%${filters.search}%`;
                params.push(s, s, s, s, s);

            }

            if (filters.period) {
                if (filters.period === 'this_month') {
                    sql += ` AND strftime('%Y-%m', i.created_at) = strftime('%Y-%m', 'now', 'localtime')`;
                } else if (filters.period === 'last_month') {
                    sql += ` AND strftime('%Y-%m', i.created_at) = strftime('%Y-%m', 'now', '-1 month', 'localtime')`;
                } else if (filters.period === 'tunggakan') {
                    sql += ` AND LOWER(i.status) = 'unpaid' AND strftime('%Y-%m', i.due_date) < strftime('%Y-%m', 'now', 'localtime')`;
                } else if (filters.period === 'terlambat') {
                    sql += ` AND LOWER(i.status) = 'unpaid' AND date(i.due_date) < date('now', 'localtime')`;
                } else if (filters.period === 'belum_bayar') {
                    sql += ` AND LOWER(i.status) = 'unpaid' AND date(i.due_date) >= date('now', 'localtime')`;
                }
            }

            this.db.get(sql, params, (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row ? row.count : 0);
                }
            });
        });
    }

    async getInvoicesByCustomer(customerId) {
        return new Promise(async (resolve, reject) => {
            try {
                // 1. Get all invoices for the customer
                const invoices = await new Promise((res, rej) => {
                    const sql = `
                        SELECT i.*, c.username, c.name as customer_name, c.phone as customer_phone,
                               p.name as package_name, p.speed as package_speed
                        FROM invoices i
                        JOIN customers c ON i.customer_id = c.id
                        JOIN packages p ON i.package_id = p.id
                        WHERE i.customer_id = ?
                        ORDER BY i.created_at DESC
                    `;
                    this.db.all(sql, [customerId], (err, rows) => {
                        if (err) rej(err); else res(rows || []);
                    });
                });

                // 2. Get pending collector requests for this customer
                const pendingRequests = await new Promise((res, rej) => {
                    this.db.all(`
                        SELECT invoice_ids FROM collector_payment_requests 
                        WHERE customer_id = ? AND status = 'pending'
                    `, [customerId], (err, rows) => {
                        if (err) rej(err); else res(rows || []);
                    });
                });

                // 3. Create a set of all invoice IDs that are pending verification
                const pendingInvoiceIds = new Set();
                pendingRequests.forEach(req => {
                    try {
                        const ids = typeof req.invoice_ids === 'string' ? JSON.parse(req.invoice_ids || '[]') : req.invoice_ids;
                        if (Array.isArray(ids)) {
                            ids.forEach(id => pendingInvoiceIds.add(String(id)));
                        }
                    } catch (e) {
                        console.error('Error parsing invoice_ids in pending requests:', e);
                    }
                });

                // 4. Enrich invoices with virtual status 'pending_verification'
                const enrichedInvoices = invoices.map(inv => {
                    if (inv.status === 'unpaid' && pendingInvoiceIds.has(String(inv.id))) {
                        return { ...inv, status: 'pending_verification' };
                    }
                    return inv;
                });

                resolve(enrichedInvoices);
            } catch (error) {
                console.error('Error in getInvoicesByCustomer:', error);
                reject(error);
            }
        });
    }

    async getCustomersByPackage(packageId) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.speed as package_speed
                FROM customers c
                LEFT JOIN packages p ON c.package_id = p.id
                WHERE c.package_id = ?
                ORDER BY c.name ASC
            `;

            this.db.all(sql, [packageId], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async getInvoicesByCustomerAndDateRange(customerUsername, startDate, endDate) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*, c.username, c.name as customer_name, c.phone as customer_phone,
                       p.name as package_name, p.speed as package_speed
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                JOIN packages p ON i.package_id = p.id
                WHERE c.username = ? 
                AND i.created_at BETWEEN ? AND ?
                ORDER BY i.created_at DESC
            `;

            const params = [
                customerUsername,
                startDate instanceof Date ? startDate.toISOString() : startDate,
                endDate instanceof Date ? endDate.toISOString() : endDate
            ];

            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });
    }

    async getInvoicesByCustomerAndDueDateRange(customerUsername, startDate, endDate) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.* 
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                WHERE c.username = ? AND i.due_date BETWEEN ? AND ?
            `;
            this.db.all(sql, [customerUsername, startDate, endDate], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    async getCustomerArrears(customerId) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT SUM(amount - COALESCE(amount_paid, 0) - COALESCE(discount, 0)) as total_arrears
                FROM invoices
                WHERE customer_id = ? 
                  AND status IN ('unpaid', 'partially_paid', 'overdue', 'partially')
            `;
            this.db.get(sql, [customerId], (err, row) => {
                if (err) reject(err);
                else resolve(row ? (row.total_arrears || 0) : 0);
            });
        });
    }

    async settlePreviousInvoices(invoiceId) {
        return dbService.dbTransaction(async (db) => {
            // 1. Get the target invoice details
            const currentInvoice = await db.get('SELECT id, customer_id, invoice_number, status, arrears_amount, due_date FROM invoices WHERE id = ?', [invoiceId]);
            
            if (!currentInvoice || currentInvoice.status !== 'paid' || !currentInvoice.arrears_amount || currentInvoice.arrears_amount <= 0) {
                return { success: false, message: 'Invoice not eligible for auto-settlement' };
            }

            // 2. Find all previous unpaid/partial/carried_over invoices for this customer
            const previousInvoices = await db.all(`
                SELECT id, amount, amount_paid, discount, invoice_number 
                FROM invoices 
                WHERE customer_id = ? 
                  AND status IN ('unpaid', 'partially_paid', 'overdue', 'partially', 'partial', 'carried_over')
                  AND id != ?
                  AND datetime(due_date) < datetime(?)
            `, [currentInvoice.customer_id, invoiceId, currentInvoice.due_date]);

            if (previousInvoices.length === 0) return { success: true, message: 'No previous invoices to settle' };

            // 3. For each previous invoice, apply an adjustment (discount) to zero out the balance and mark as paid
            for (const prev of previousInvoices) {
                const balance = Number(prev.amount) - Number(prev.amount_paid || 0) - Number(prev.discount || 0);
                if (balance > 0) {
                    await db.run(`
                        UPDATE invoices 
                        SET status = 'paid', 
                            discount = COALESCE(discount, 0) + ?,
                            discount_note = COALESCE(discount_note, '') || ' (Dilunasi via Carry-over ke #' || ? || ')'
                        WHERE id = ?
                    `, [balance, currentInvoice.invoice_number, prev.id]);
                    
                    logger.info(`[SETTLEMENT] Auto-settled invoice ${prev.invoice_number} for customer ${currentInvoice.customer_id} via ${currentInvoice.invoice_number}`);
                }
            }

            return { success: true, count: previousInvoices.length };
        });
    }

    /**
     * settlePartialInvoicesOnCarryover
     * Dipanggil setelah generate invoice baru yang sudah include arrears_amount.
     * Menutup semua invoice lama yang berstatus partial/unpaid dengan cara:
     *   - Tambah "discount" sebesar sisa balance (agar total jadi 0)
     *   - Set status = 'paid'
     *   - Catat di discount_note bahwa ini carry-over ke invoice baru
     * 
     * Dengan demikian:
     *   - getCustomerArrears() tidak akan menghitung dua kali (double-count)
     *   - Riwayat invoice tetap rapih dan dapat diaudit
     * 
     * @param {number} customerId       - ID pelanggan
     * @param {number} newInvoiceId     - ID invoice baru yang sudah include kekurangan
     * @param {string} newInvoiceNumber - Nomor invoice baru (untuk audit trail)
     */
    async settlePartialInvoicesOnCarryover(customerId, newInvoiceId, newInvoiceNumber) {
        return dbService.dbTransaction(async (db) => {
            // Ambil semua invoice lama yang partial/unpaid (bukan invoice baru itu sendiri)
            const partialInvoices = await db.all(`
                SELECT id, amount, amount_paid, discount, invoice_number
                FROM invoices
                WHERE customer_id = ?
                  AND status IN ('partial', 'partially_paid', 'unpaid', 'overdue')
                  AND id != ?
            `, [customerId, newInvoiceId]);

            if (partialInvoices.length === 0) {
                return { success: true, settled: 0, message: 'Tidak ada invoice lama yang perlu di-settle' };
            }

            let settledCount = 0;
            for (const inv of partialInvoices) {
                const totalAmount   = Number(inv.amount || 0);
                const alreadyPaid   = Number(inv.amount_paid || 0);
                const existDiscount = Number(inv.discount || 0);
                // Sisa balance yang belum terbayar di invoice lama ini
                const remainingBalance = totalAmount - alreadyPaid - existDiscount;

                if (remainingBalance <= 0) {
                    // Tidak ada sisa — hanya update status ke paid jika perlu
                    await db.run(`
                        UPDATE invoices
                        SET status = 'paid'
                        WHERE id = ? AND status != 'paid'
                    `, [inv.id]);
                    continue;
                }

                // Update status to carried_over and append a carry-over note to the invoice notes
                await db.run(`
                    UPDATE invoices
                    SET status        = 'carried_over',
                        notes         = COALESCE(notes || ' | ', '') ||
                                        'Sisa Rp ' || CAST(ROUND(?) AS TEXT) ||
                                        ' dipindahkan (carry-over) ke Invoice #' || ?
                    WHERE id = ?
                `, [remainingBalance, newInvoiceNumber, inv.id]);

                logger.info(`[CARRY-OVER] Invoice ${inv.invoice_number} (customer ${customerId}) marked as carried_over to ${newInvoiceNumber}. Balance to be settled later: Rp ${remainingBalance}`);
                settledCount++;
            }

            return { success: true, settled: settledCount };
        });
    }

    async getInvoiceById(id) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*, c.username as customer_username, c.name as customer_name, c.phone as customer_phone, c.address as customer_address,
                       p.name as package_name, p.speed as package_speed
                FROM invoices i
                LEFT JOIN customers c ON i.customer_id = c.id
                LEFT JOIN packages p ON i.package_id = p.id
                WHERE i.id = ?
            `;

            this.db.get(sql, [id], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    if (row && row.items) {
                        try {
                            row.items = JSON.parse(row.items);
                        } catch (e) {
                            row.items = [];
                        }
                    }
                    
                    // Check if this is a voucher invoice by looking at invoice_number pattern
                    if (row && row.invoice_number && row.invoice_number.includes('INV-VCR-')) {
                        // Extract voucher package name from notes field
                        const notes = row.notes || '';
                        const voucherMatch = notes.match(/Voucher Hotspot (.+?) x\d+/);
                        if (voucherMatch) {
                            row.package_name = voucherMatch[1];
                        }
                    }
                    resolve(row);
                }
            });
        });
    }

    async updateInvoiceStatus(id, status, paymentMethod = null, adminId = null) {
        return new Promise((resolve, reject) => {
            const normalizedStatus = status ? status.toLowerCase() : 'unpaid';
            const paymentDate = normalizedStatus === 'paid' ? new Date().toISOString() : null;
            
            // If status is paid, set confirmed_by and set amount_paid to total due
            let sql = `UPDATE invoices SET status = ?, payment_date = ?, payment_method = ? WHERE id = ?`;
            let params = [normalizedStatus, paymentDate, paymentMethod, id];
            
            if (normalizedStatus === 'paid') {
                if (adminId !== null) {
                    sql = `UPDATE invoices SET status = ?, payment_date = ?, payment_method = ?, confirmed_by = ?, amount_paid = (amount - COALESCE(discount, 0)) WHERE id = ?`;
                    params = [normalizedStatus, paymentDate, paymentMethod, adminId, id];
                } else {
                    sql = `UPDATE invoices SET status = ?, payment_date = ?, payment_method = ?, amount_paid = (amount - COALESCE(discount, 0)) WHERE id = ?`;
                    params = [normalizedStatus, paymentDate, paymentMethod, id];
                }
            }

            this.db.run(sql, params, async function (err) {
                if (err) {
                    reject(err);
                } else {
                    if (normalizedStatus === 'paid') {
                        try {
                            // Import billingManager singleton if 'this' is not available in some contexts,
                            // but here it should be fine as it's a class method.
                            await billingManager.settlePreviousInvoices(id);
                        } catch (settleErr) {
                            console.error(`[SETTLE-ERR] Failed to auto-settle for invoice ${id}:`, settleErr);
                        }
                    }
                    resolve({ id, status: normalizedStatus, payment_date: paymentDate, payment_method: paymentMethod });
                }
            });
        });
    }

    async applyDiscount(id, discountAmount, discountNote) {
        return new Promise(async (resolve, reject) => {
            try {
                const invoice = await this.getInvoiceById(id);
                if (!invoice) return reject(new Error('Tagihan tidak ditemukan'));

                const amount = Number(invoice.amount);
                const amountPaid = Number(invoice.amount_paid || 0);
                const discountBefore = Number(invoice.discount || 0);
                
                // Max discount based on total - paid
                const maxDiscount = amount - amountPaid;

                if (discountAmount > maxDiscount) {
                    return reject(new Error(`Diskon tidak boleh melebihi sisa tagihan (Rp ${maxDiscount.toLocaleString('id-ID')})`));
                }

                const sql = `UPDATE invoices SET discount = ?, discount_note = ? WHERE id = ?`;
                this.db.run(sql, [discountAmount, discountNote, id], function(err) {
                    if (err) return reject(err);
                    resolve({ id, discount: discountAmount, discount_note: discountNote });
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    /**
     * processWaterfallPayment
     * Menggunakan algoritma Waterfall untuk memotong tagihan unpaid/partial
     * Sisa uang akan dimasukkan ke wallet_balance pelanggan
     */
    async processWaterfallPayment(data) {
        const { customerId, amount, paymentMethod, collectorId, notes, adminName, adminId, referenceNumber, proofImage } = data;

        return await dbService.dbTransaction(async (db) => {
            // 1. Get Customer for Wallet Info
            const customer = await db.get('SELECT id, wallet_balance FROM customers WHERE id = ?', [customerId]);
            if (!customer) throw new Error('Customer not found');

            // 2. Get Unpaid/Partial Invoices sorted by oldest
            const invoices = await db.all(`
                SELECT * FROM invoices 
                WHERE customer_id = ? AND (status = 'unpaid' OR status = 'partial')
                ORDER BY due_date ASC, id ASC
            `, [customerId]);

            let remainingMoney = Number(amount);
            const processedInvoices = [];

            // 3. Waterfall Logic
            for (const inv of invoices) {
                if (remainingMoney <= 0) break;

                const totalAmount = Number(inv.amount);
                const discount = Number(inv.discount || 0);
                const alreadyPaid = Number(inv.amount_paid || 0);
                const debt = totalAmount - discount - alreadyPaid;
                
                let paymentForThisInvoice = 0;
                let newStatus = inv.status;

                if (remainingMoney >= debt) {
                    // Melunasi tagihan ini
                    paymentForThisInvoice = debt;
                    remainingMoney -= debt;
                    newStatus = 'paid';
                } else {
                    // Mencicil tagihan ini
                    paymentForThisInvoice = remainingMoney;
                    remainingMoney = 0;
                    newStatus = 'partial';
                }

                const newAmountPaid = alreadyPaid + paymentForThisInvoice;
                const paymentDate = newStatus === 'paid' ? new Date().toISOString() : null;

                // Update Invoice
                if (collectorId) {
                    await db.run(`
                        UPDATE invoices 
                        SET amount_paid = ?, status = ?, payment_method = ?, payment_date = ?, collector_id = ?
                        WHERE id = ?
                    `, [newAmountPaid, newStatus, paymentMethod, paymentDate, collectorId, inv.id]);
                } else {
                    await db.run(`
                        UPDATE invoices 
                        SET amount_paid = ?, status = ?, payment_method = ?, payment_date = ?
                        WHERE id = ?
                    `, [newAmountPaid, newStatus, paymentMethod, paymentDate, inv.id]);
                }

                // Record Payment Detail
                const pResult = await db.run(`
                    INSERT INTO payments (invoice_id, amount, payment_method, reference_number, notes, proof_image)
                    VALUES (?, ?, ?, ?, ?, ?)
                `, [inv.id, paymentForThisInvoice, paymentMethod, referenceNumber || null, notes || 'Partial Payment', proofImage || null]);
                const paymentId = pResult.lastID;

                // Record Collector Payment if collectorId exists
                if (collectorId) {
                    const collector = await this.getCollectorById(collectorId);
                    const commissionRate = collector?.commission_rate || 5;
                    const commissionAmount = Math.round((paymentForThisInvoice * commissionRate) / 100);

                    const cpResult = await db.run(`
                        INSERT INTO collector_payments (
                            invoice_id, payment_amount, customer_id, payment_method, 
                            notes, collector_id, commission_amount, status, admin_id, collected_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?, (datetime('now', '+7 hours')))
                    `, [
                        inv.id, paymentForThisInvoice, customerId, paymentMethod, 
                        notes || `Collector ${collectorId}`, collectorId, 
                        commissionAmount, adminName || `Collector ${collectorId}`
                    ]);

                    const cpId = cpResult.lastID;

                    // Record to Transactions table for the global report
                    await db.run(`
                        INSERT INTO transactions (
                            invoice_id, type, category, amount, payment_method, 
                            status, collector_id, admin_id, timestamp, customer_id, payment_id
                        ) VALUES (?, 'Income', 'Collector Payment', ?, ?, 'Pending Setoran', ?, ?, (datetime('now', '+7 hours')), ?, ?)
                    `, [
                        inv.id, paymentForThisInvoice, paymentMethod, 
                        collectorId, adminId || 1, // Default admin ID
                        customerId, cpId
                    ]);
                } else {
                    // Record to Transactions table for Direct/Online payments
                    const trxCategory = paymentMethod === 'online' ? 'Online Payment' : 'Direct Payment';
                    await db.run(`
                        INSERT INTO transactions (
                            invoice_id, type, category, amount, payment_method, 
                            status, admin_id, timestamp, customer_id, payment_id
                        ) VALUES (?, 'Income', ?, ?, ?, 'Verified', ?, (datetime('now', '+7 hours')), ?, ?)
                    `, [
                        inv.id, trxCategory, paymentForThisInvoice, paymentMethod, 
                        adminId || null, customerId, paymentId
                    ]);
                }

                processedInvoices.push({
                    id: inv.id,
                    invoice_number: inv.invoice_number,
                    amount_paid: paymentForThisInvoice,
                    new_status: newStatus
                });
            }

            // 4. Handle Leftover Money to Wallet
            let walletAdded = 0;
            if (remainingMoney > 0) {
                walletAdded = remainingMoney;
                
                // Get wallet_balance before
                const customerRow = await db.get('SELECT wallet_balance FROM customers WHERE id = ?', [customerId]);
                const balanceBefore = Number(customerRow?.wallet_balance || 0);
                const balanceAfter = balanceBefore + remainingMoney;

                await db.run(`
                    UPDATE customers 
                    SET wallet_balance = wallet_balance + ? 
                    WHERE id = ?
                `, [remainingMoney, customerId]);

                // Record in Wallet Ledger (Audit Trail)
                await db.run(`
                    INSERT INTO wallet_ledger (
                        customer_id, type, amount, balance_before, balance_after,
                        source, notes
                    ) VALUES (?, 'credit', ?, ?, ?, 'overpayment', ?)
                `, [
                    customerId, remainingMoney, balanceBefore, balanceAfter,
                    `Sisa pembayaran multi-tagihan (waterfall) dimasukkan ke saldo`
                ]);
            }

            return {
                success: true,
                processedInvoices,
                walletAdded,
                remainingMoney: 0
            };
        });
    }

    /**
     * applyWalletBalance
     * Menggunakan saldo wallet pelanggan untuk membayar tagihan.
     * Digunakan untuk Auto-Pay (Advance Payment)
     */
    async applyWalletBalance(invoiceId) {
        try {
            // 1. Get invoice details
            const invoice = await this.getInvoiceById(invoiceId);
            if (!invoice) throw new Error('Invoice not found');
            if (invoice.status === 'paid') return { success: true, message: 'Already paid' };

            // 2. Get customer details
            const customer = await this.getCustomerById(invoice.customer_id);
            if (!customer) throw new Error('Customer not found');

            const walletBalance = Number(customer.wallet_balance || 0);
            if (walletBalance <= 0) return { success: true, message: 'No wallet balance' };

            const totalAmount = Number(invoice.amount);
            const discount = Number(invoice.discount || 0);
            const alreadyPaid = Number(invoice.amount_paid || 0);
            const debt = totalAmount - discount - alreadyPaid;

            if (debt <= 0) return { success: true, message: 'No debt' };

            const deduction = Math.min(debt, walletBalance);
            const newAmountPaid = alreadyPaid + deduction;
            const newStatus = newAmountPaid >= (totalAmount - discount) ? 'paid' : 'partial';
            const paymentDate = newStatus === 'paid' ? new Date().toISOString() : null;

            // 3. Use Centralized Transaction
            const result = await dbService.dbTransaction(async (db) => {
                // Update Invoice
                await db.run(`
                    UPDATE invoices 
                    SET amount_paid = ?, status = ?, payment_date = ?, payment_method = 'Wallet Balance'
                    WHERE id = ?
                `, [newAmountPaid, newStatus, paymentDate, invoiceId]);

                // Update Customer Wallet
                await db.run(`
                    UPDATE customers 
                    SET wallet_balance = wallet_balance - ? WHERE id = ?
                `, [deduction, customer.id]);

                // Record Payment Detail
                await db.run(`
                    INSERT INTO payments (invoice_id, amount, payment_method, notes)
                    VALUES (?, ?, 'Wallet Balance', 'Auto-Paid from Wallet Balance')
                `, [invoiceId, deduction]);

                // Record in Transactions (Cash Book)
                await db.run(`
                    INSERT INTO transactions (invoice_id, type, category, amount, payment_method, status, customer_id, timestamp)
                    VALUES (?, 'Income', 'Wallet Payment', ?, 'Wallet Balance', 'Verified', ?, (datetime('now', '+7 hours')))
                `, [invoiceId, deduction, customer.id]);

                // Record in Wallet Ledger (Audit Trail)
                await db.run(`
                    INSERT INTO wallet_ledger (
                        customer_id, type, amount, balance_before, balance_after,
                        source, reference_id, reference_type, notes
                    ) VALUES (?, 'debit', ?, ?, ?, 'invoice_payment', ?, 'invoice', ?)
                `, [
                    customer.id, deduction,
                    walletBalance,
                    walletBalance - deduction,
                    invoiceId,
                    `Bayar Invoice #${invoice.invoice_number} via Saldo`
                ]);

                return {
                    success: true,
                    invoiceId,
                    deduction,
                    remainingWallet: walletBalance - deduction,
                    newStatus
                };
            });

            logger.info(`[AUTO-PAY] Applied Rp ${deduction} from Wallet to Invoice ${invoice.invoice_number} (Customer: ${customer.username})`);
            return result;

        } catch (error) {
            logger.error(`[AUTO-PAY] Error in applyWalletBalance for Invoice ${invoiceId}:`, error);
            throw error;
        }
    }

    /**
     * adjustCustomerWallet
     * Menambah atau mengurangi saldo wallet pelanggan secara manual
     * @param {number} customerId - ID pelanggan
     * @param {number} amount - Jumlah perubahan (positif untuk tambah, negatif untuk kurang)
     * @param {string} notes - Catatan transaksi
     * @param {string} adminId - ID admin yang melakukan perubahan
     */
    async adjustCustomerWallet(customerId, amount, notes, adminId = '1', referenceId = null, referenceType = null, source = null, skipTransaction = false) {
        const transType = amount >= 0 ? 'Income' : 'Expense';
        const absAmount = Math.abs(amount);
        const ledgerSource = source || (amount >= 0 ? 'manual_topup' : 'manual_deduct');
        const ledgerType   = amount >= 0 ? 'credit' : 'debit';

        return await dbService.dbTransaction(async (db) => {
            // 0. Read balance before
            const beforeRow = await db.get('SELECT wallet_balance FROM customers WHERE id = ?', [customerId]);
            const balanceBefore = Number((beforeRow || {}).wallet_balance || 0);

            // 1. Update Customer Wallet
            await db.run(`
                UPDATE customers 
                SET wallet_balance = wallet_balance + ? 
                WHERE id = ?
            `, [amount, customerId]);

            const balanceAfter = balanceBefore + amount;

            // 2. Record in Transactions (Cash Book)
            if (!skipTransaction) {
                await db.run(`
                    INSERT INTO transactions (
                        type, category, amount, payment_method, 
                        status, customer_id, admin_id, notes, timestamp
                    ) VALUES (?, 'Wallet Adjustment', ?, 'Manual Adjustment', 'Verified', ?, ?, ?, (datetime('now', '+7 hours')))
                `, [transType, absAmount, customerId, adminId, notes]);
            }

            // 3. Record in Wallet Ledger (Audit Trail)
            await db.run(`
                INSERT INTO wallet_ledger (
                    customer_id, type, amount, balance_before, balance_after,
                    source, reference_id, reference_type, notes, admin_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                customerId, ledgerType, absAmount, balanceBefore, balanceAfter,
                ledgerSource, referenceId, referenceType, notes, adminId
            ]);

            return {
                success: true,
                customerId,
                amount: amount,
                balanceBefore,
                balanceAfter,
                newBalance: balanceAfter
            };
        });
    }

    /**
     * getWalletLedger
     * Ambil riwayat pergerakan saldo wallet untuk satu pelanggan
     * @param {number} customerId
     * @param {number} limit - max rows (default 50)
     */
    async getWalletLedger(customerId, limit = 50) {
        return new Promise((resolve, reject) => {
            this.db.all(`
                SELECT wl.*, c.name as customer_name, c.username as customer_username, u.name as admin_name
                FROM wallet_ledger wl
                LEFT JOIN customers c ON c.id = wl.customer_id
                LEFT JOIN users u ON u.id = wl.admin_id
                WHERE wl.customer_id = ?
                ORDER BY wl.created_at DESC
                LIMIT ?
            `, [customerId, limit], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    async updateInvoice(id, invoiceData) {
        return new Promise((resolve, reject) => {
            const { customer_id, package_id, amount, due_date, notes } = invoiceData;
            const sql = `UPDATE invoices SET customer_id = ?, package_id = ?, amount = ?, due_date = ?, notes = ? WHERE id = ?`;

            // Use arrow function to preserve class context (this)
            this.db.run(sql, [customer_id, package_id, amount, due_date, notes, id], (err) => {
                if (err) {
                    reject(err);
                } else {
                    // Get the updated invoice
                    this.getInvoiceById(id).then(resolve).catch(reject);
                }
            });
        });
    }

    async deleteInvoice(id) {
        try {
            // First get the invoice details before deleting
            const invoice = await this.getInvoiceById(id);
            if (!invoice) return null;

            return await dbService.dbTransaction(async (db) => {
                // 1. Delete dependent records
                await db.run('DELETE FROM transactions WHERE invoice_id = ?', [id]);
                await db.run('DELETE FROM payments WHERE invoice_id = ?', [id]);
                await db.run('DELETE FROM collector_payments WHERE invoice_id = ?', [id]);
                await db.run('DELETE FROM payment_gateway_transactions WHERE invoice_id = ?', [id]);
                await db.run('DELETE FROM payment_confirmations WHERE invoice_id = ?', [id]);
                
                if (invoice.invoice_number) {
                    await db.run('DELETE FROM voucher_purchases WHERE invoice_id = ?', [invoice.invoice_number]);
                }

                // 2. Delete the invoice itself
                await db.run('DELETE FROM invoices WHERE id = ?', [id]);
                return invoice;
            });
        } catch (error) {
            logger.error(`[BILLING] Error in deleteInvoice for ${id}:`, error);
            throw error;
    }
    }

    // Payment Management
    async recordPayment(paymentData) {
        const { invoice_id, amount, payment_method, reference_number, notes, admin_id, proof_image } = paymentData;
        
        return await dbService.dbTransaction(async (db) => {
            const sql = `INSERT INTO payments (invoice_id, amount, payment_method, reference_number, notes, proof_image) VALUES (?, ?, ?, ?, ?, ?)`;
            
            const paymentResult = await db.run(sql, [invoice_id, amount, payment_method, reference_number, notes, proof_image || null]);
            const paymentId = paymentResult.lastID;
            
            // Also record to transactions table for finance logic
            const trxCategory = payment_method === 'online' ? 'Online Payment' : 'Direct Payment';
            const trxSql = `INSERT INTO transactions (invoice_id, type, category, amount, payment_method, status, admin_id, income_id) 
                           VALUES (?, 'Income', ?, ?, ?, 'Verified', ?, ?)`;
            
            await db.run(trxSql, [invoice_id, trxCategory, amount, payment_method, admin_id || null, paymentId]);
            
            // Trigger admin notification
            try {
                const userNotificationService = require('../services/userNotificationService');
                const customer = await db.get('SELECT c.id, c.name FROM customers c JOIN invoices i ON c.id = i.customer_id WHERE i.id = ?', [invoice_id]);
                const customerName = customer ? customer.name : 'Pelanggan';
                const customerId = customer ? customer.id : null;

                await adminNotificationService.addNotification(
                    'payment', 
                    'Pembayaran Baru', 
                    `Pembayaran Rp ${amount.toLocaleString('id-ID')} diterima dari ${customerName} (${payment_method}).`
                );

                // Push to Customer
                if (customerId) {
                    const invRow = await db.get('SELECT invoice_number FROM invoices WHERE id = ?', [invoice_id]);
                    await userNotificationService.sendSystemNotification(
                        customerId,
                        'Customer',
                        'system_payment_success',
                        { name: customerName, inv: invRow ? invRow.invoice_number : 'Invoice', amount: amount.toLocaleString('id-ID') }
                    );
                }
            } catch (notifErr) {
                logger.error('[NOTIF] Error triggering payment notification:', notifErr);
            }

            return {
                success: true,
                id: paymentId,
                ...paymentData
            };
        });
    }

    async recordCollectorPayment(paymentData) {
        const { invoice_id, amount, payment_method, reference_number, notes, collector_id, commission_amount, customer_id, admin_id, proof_of_payment } = paymentData;

        try {
            return await dbService.dbTransaction(async (db) => {
                // 1. Get customer_id if missing
                const invRow = await db.get('SELECT customer_id FROM invoices WHERE id = ?', [invoice_id]);
                const finalCustomerId = customer_id || (invRow ? invRow.customer_id : 0);

                // 2. Insert into payments
                const sql = `INSERT INTO payments (
                    invoice_id, amount, payment_date, payment_method, reference_number, notes, 
                    collector_id, commission_amount, payment_type, remittance_status
                ) VALUES (?, ?, (datetime('now', '+7 hours')), ?, ?, ?, ?, ?, 'collector', 'pending')`;

                const paymentResult = await db.run(sql, [
                    invoice_id, amount, payment_method, reference_number, notes,
                    collector_id, commission_amount || 0
                ]);
                const paymentId = paymentResult.lastID;

                // 3. Insert into collector_payments for reports
                const cpSql = `INSERT INTO collector_payments (
                    collector_id, customer_id, invoice_id, payment_amount, commission_amount, 
                    payment_method, notes, status, payment_date, collected_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', (datetime('now', '+7 hours')), (datetime('now', '+7 hours')))`;

                const cpResult = await db.run(cpSql, [
                    collector_id, finalCustomerId, invoice_id, amount, commission_amount || 0,
                    payment_method, notes
                ]);
                const cpId = cpResult.lastID;

                // 4. Insert into transactions for finance logic
                const trxSql = `INSERT INTO transactions (
                    invoice_id, type, category, amount, payment_method, status, 
                    collector_id, admin_id, customer_id, payment_id
                ) VALUES (?, 'Income', 'Collector Payment', ?, ?, 'Pending Setoran', ?, ?, ?, ?)`;

                await db.run(trxSql, [
                    invoice_id, amount, payment_method, 
                    collector_id, admin_id || 1, finalCustomerId, cpId
                ]);

                // 4.5. Update Invoice status to Paid or Partially Paid
                const invoice = await db.get('SELECT amount, amount_paid, discount FROM invoices WHERE id = ?', [invoice_id]);
                const currentAmountPaid = Number(invoice.amount_paid || 0);
                const totalAmountPaid = currentAmountPaid + Number(amount);
                const totalDue = Number(invoice.amount) - Number(invoice.discount || 0);
                const newStatus = totalAmountPaid >= totalDue ? 'paid' : 'partially_paid';

                if (proof_of_payment) {
                    await db.run(
                        `UPDATE invoices SET status = ?, amount_paid = ?, payment_date = (datetime('now', '+7 hours')), payment_method = ?, proof_of_payment = ?, collector_id = ?, confirmed_by = ? WHERE id = ?`,
                        [newStatus, totalAmountPaid, payment_method, proof_of_payment, collector_id, admin_id || null, invoice_id]
                    );
                } else {
                    await db.run(
                        `UPDATE invoices SET status = ?, amount_paid = ?, payment_date = (datetime('now', '+7 hours')), payment_method = ?, collector_id = ?, confirmed_by = ? WHERE id = ?`,
                        [newStatus, totalAmountPaid, payment_method, collector_id, admin_id || null, invoice_id]
                    );
                }

                // Auto-settle previous invoices if this one is now paid and has arrears
                if (newStatus === 'paid') {
                    try {
                        await this.settlePreviousInvoices(invoice_id);
                    } catch (settleErr) {
                        logger.error(`[SETTLE-ERR] Failed to auto-settle for invoice ${invoice_id}:`, settleErr);
                    }
                }

                // Trigger admin notification
                try {
                    const userNotificationService = require('../services/userNotificationService');
                    const collector = await db.get('SELECT name FROM collectors WHERE id = ?', [collector_id]);
                    const collectorName = collector ? collector.name : 'Unknown Collector';
                    const customer = await db.get('SELECT name FROM customers WHERE id = ?', [finalCustomerId]);
                    const customerName = customer ? customer.name : 'Pelanggan';
                    
                    await adminNotificationService.addNotification(
                        'collector_payment', 
                        'Setoran Kolektor', 
                        `Kolektor ${collectorName} menerima pembayaran Rp ${amount.toLocaleString('id-ID')} dari ${customerName}.`
                    );

                    // Push to Collector
                    await userNotificationService.sendSystemNotification(
                        collector_id,
                        'Collector',
                        'system_collector_commission',
                        { customerName: customerName, commission: (commission_amount || 0).toLocaleString('id-ID') }
                    );

                    // Push to Customer
                    if (finalCustomerId) {
                        const invRow = await db.get('SELECT invoice_number FROM invoices WHERE id = ?', [invoice_id]);
                        await userNotificationService.sendSystemNotification(
                            finalCustomerId,
                            'Customer',
                            'system_payment_success',
                            { name: customerName, inv: invRow ? invRow.invoice_number : 'Invoice', amount: amount.toLocaleString('id-ID') }
                        );
                    }
                } catch (notifErr) {
                    logger.error('[NOTIF] Error triggering collector payment notification:', notifErr);
                }

                // 5. Handle Commission as Expense
                if (commission_amount && commission_amount > 0) {
                    const collector = await db.get('SELECT name FROM collectors WHERE id = ?', [collector_id]);
                    const collectorName = collector ? collector.name : 'Unknown Collector';
                    
                    const expenseSql = `INSERT INTO expenses (
                        description, amount, category, expense_date, 
                        payment_method, notes, purchase_source
                    ) VALUES (?, ?, ?, DATE('now'), ?, ?, 'System / Automatic')`;

                    await db.run(expenseSql, [
                        `Komisi Kolektor - ${collectorName}`,
                        commission_amount,
                        'Operasional',
                        'Transfer Bank',
                        `Komisi dari invoice ${invoice_id} via ${collectorName}`
                    ]);
                }

                return { success: true, id: paymentId, ...paymentData };
            });
        } catch (error) {
            logger.error(`[COLLECTOR-PAY] Error in recordCollectorPayment:`, error);
            throw error;
        }
    }

    async getCollectorById(collectorId) {
        return new Promise((resolve, reject) => {
            this.db.get('SELECT * FROM collectors WHERE id = ?', [collectorId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
    }

    async recordCollectorPaymentRecord(paymentData) {
        return new Promise((resolve, reject) => {
            const { collector_id, customer_id, invoice_id, payment_amount, commission_amount, payment_method, notes, status } = paymentData;

            const sql = `INSERT INTO collector_payments (
                collector_id, customer_id, invoice_id, payment_amount, commission_amount,
                payment_method, notes, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

            this.db.run(sql, [
                collector_id, customer_id, invoice_id, payment_amount, commission_amount,
                payment_method, notes, status || 'completed'
            ], function (err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({
                        success: true,
                        id: this.lastID,
                        ...paymentData
                    });
                }
            });
        });
    }

    async getCollectorTodayPayments(collectorId) {
        return new Promise((resolve, reject) => {
            // Menggunakan strftime untuk memastikan format tanggal cocok (lokal ke database)
            this.db.get(`
                SELECT COALESCE(SUM(payment_amount), 0) as total
                FROM collector_payments 
                WHERE collector_id = ? 
                AND DATE(collected_at) = DATE('now', 'localtime')
                AND status = 'completed'
            `, [collectorId], (err, row) => {
                if (err) reject(err);
                else resolve(Math.round(parseFloat(row ? row.total : 0)));
            });
        });
    }

    // Get current month's total commission (reset every month)
    async getCollectorTotalCommission(collectorId) {
        return new Promise((resolve, reject) => {
            this.db.get(`
                SELECT COALESCE(SUM(commission_amount), 0) as total
                FROM collector_payments 
                WHERE collector_id = ? 
                AND strftime('%Y-%m', collected_at) = strftime('%Y-%m', 'now', 'localtime')
                AND status = 'completed'
            `, [collectorId], (err, row) => {
                if (err) reject(err);
                else resolve(Math.round(parseFloat(row ? row.total : 0)));
            });
        });
    }

    // Get current month's total payments count (reset every month)
    async getCollectorTotalPayments(collectorId) {
        return new Promise((resolve, reject) => {
            this.db.get(`
                SELECT COUNT(*) as count
                FROM collector_payments 
                WHERE collector_id = ? 
                AND strftime('%Y-%m', collected_at) = strftime('%Y-%m', 'now', 'localtime')
                AND status = 'completed'
            `, [collectorId], (err, row) => {
                if (err) reject(err);
                else resolve(parseInt(row ? row.count : 0));
            });
        });
    }

    async getCollectorRecentPayments(collectorId, limit = 5) {
        return new Promise((resolve, reject) => {
            this.db.all(`
                SELECT cp.*, c.name as customer_name, c.phone as customer_phone
                FROM collector_payments cp
                LEFT JOIN customers c ON cp.customer_id = c.id
                WHERE cp.collector_id = ? AND cp.status = 'completed'
                ORDER BY cp.collected_at DESC, cp.id DESC
                LIMIT ?
            `, [collectorId, limit], (err, rows) => {
                if (err) reject(err);
                else {
                    const validRows = (rows || []).map(row => ({
                        ...row,
                        payment_amount: Math.round(parseFloat(row.payment_amount || 0)),
                        commission_amount: Math.round(parseFloat(row.commission_amount || 0)),
                        customer_name: row.customer_name || 'Unknown Customer'
                    }));
                    resolve(validRows);
                }
            });
        });
    }

    async getCollectorAllPayments(collectorId) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    cp.id, 
                    cp.invoice_id, 
                    cp.payment_amount as amount, 
                    cp.collected_at as payment_date, 
                    cp.payment_method, 
                    cp.notes, 
                    NULL as admin_notes,
                    cp.commission_amount, 
                    c.name as customer_name, 
                    c.phone as customer_phone, 
                    i.invoice_number,
                    'completed' as status
                FROM collector_payments cp
                LEFT JOIN invoices i ON cp.invoice_id = i.id
                LEFT JOIN customers c ON cp.customer_id = c.id
                WHERE cp.collector_id = ? AND cp.status = 'completed'

                UNION ALL

                SELECT 
                    pr.id, 
                    NULL as invoice_id, 
                    pr.amount, 
                    pr.created_at as payment_date, 
                    pr.payment_method, 
                    pr.notes, 
                    pr.admin_notes,
                    0 as commission_amount, 
                    c.name as customer_name, 
                    c.phone as customer_phone, 
                    'Pending' as invoice_number,
                    pr.status as status
                FROM collector_payment_requests pr
                LEFT JOIN customers c ON pr.customer_id = c.id
                WHERE pr.collector_id = ? AND pr.status IN ('pending', 'rejected')

                ORDER BY payment_date DESC
            `;

            this.db.all(sql, [collectorId, collectorId], (err, rows) => {
                if (err) {
                    console.error('Error in getCollectorAllPayments:', err);
                    reject(err);
                } else {
                    const validRows = (rows || []).map(row => ({
                        ...row,
                        payment_amount: Math.round(parseFloat(row.amount || 0)),
                        commission_amount: Math.round(parseFloat(row.commission_amount || 0)),
                        customer_name: row.customer_name || 'Unknown Customer',
                        collected_at: row.payment_date || new Date().toISOString()
                    }));
                    resolve(validRows);
                }
            });
        });
    }

    // Monthly reset methods for collector summary
    async getCollectorMonthlyPayments(collectorId, year, month) {
        return new Promise((resolve, reject) => {
            const startDate = new Date(year, month - 1, 1).toISOString();
            const endDate = new Date(year, month, 0, 23, 59, 59).toISOString();

            this.db.get(`
                SELECT COALESCE(SUM(payment_amount), 0) as total
                FROM collector_payments 
                WHERE collector_id = ? AND collected_at >= ? AND collected_at <= ? AND status = 'completed'
            `, [collectorId, startDate, endDate], (err, row) => {
                if (err) reject(err);
                else resolve(Math.round(parseFloat(row ? row.total : 0)));
            });
        });
    }

    async getCollectorMonthlyCommission(collectorId, year, month) {
        return new Promise((resolve, reject) => {
            const startDate = new Date(year, month - 1, 1).toISOString();
            const endDate = new Date(year, month, 0, 23, 59, 59).toISOString();

            this.db.get(`
                SELECT COALESCE(SUM(commission_amount), 0) as total
                FROM collector_payments 
                WHERE collector_id = ? AND collected_at >= ? AND collected_at <= ? AND status = 'completed'
            `, [collectorId, startDate, endDate], (err, row) => {
                if (err) reject(err);
                else resolve(Math.round(parseFloat(row ? row.total : 0)));
            });
        });
    }

    async getCollectorMonthlyCount(collectorId, year, month) {
        return new Promise((resolve, reject) => {
            const startDate = new Date(year, month - 1, 1).toISOString();
            const endDate = new Date(year, month, 0, 23, 59, 59).toISOString();

            this.db.get(`
                SELECT COUNT(*) as count
                FROM collector_payments 
                WHERE collector_id = ? AND collected_at >= ? AND collected_at <= ? AND status = 'completed'
            `, [collectorId, startDate, endDate], (err, row) => {
                if (err) reject(err);
                else resolve(parseInt(row ? row.count : 0));
            });
        });
    }

    // Save collector monthly summary
    async saveCollectorMonthlySummary(collectorId, year, month, stats) {
        return new Promise((resolve, reject) => {
            const sql = `
                INSERT OR REPLACE INTO collector_monthly_summary (
                    collector_id, year, month, total_payments, total_commission, 
                    payment_count, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
            `;

            this.db.run(sql, [
                collectorId, year, month,
                stats.total_payments || 0,
                stats.total_commission || 0,
                stats.payment_count || 0
            ], function (err) {
                if (err) reject(err);
                else resolve({ id: this.lastID, collectorId, year, month });
            });
        });
    }

    // Get collector monthly summary
    async getCollectorMonthlySummary(collectorId, year, month) {
        return new Promise((resolve, reject) => {
            this.db.get(`
                SELECT * FROM collector_monthly_summary 
                WHERE collector_id = ? AND year = ? AND month = ?
            `, [collectorId, year, month], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
    }

    // Get all collector monthly summaries
    async getAllCollectorMonthlySummaries(collectorId, limit = 12) {
        return new Promise((resolve, reject) => {
            this.db.all(`
                SELECT * FROM collector_monthly_summary 
                WHERE collector_id = ?
                ORDER BY year DESC, month DESC
                LIMIT ?
            `, [collectorId, limit], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    async getPayments(invoiceId = null) {
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT 
                    p.*, 
                    i.invoice_number, 
                    c.username, 
                    c.name as customer_name,
                    col.name as collector_name,
                    col.phone as collector_phone
                FROM payments p
                JOIN invoices i ON p.invoice_id = i.id
                JOIN customers c ON i.customer_id = c.id
                LEFT JOIN collectors col ON p.collector_id = col.id
            `;

            const params = [];
            if (invoiceId) {
                sql += ` WHERE p.invoice_id = ?`;
                params.push(invoiceId);
            }

            sql += ` ORDER BY p.payment_date DESC`;

            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async getCollectorPayments(invoiceId = null) {
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT 
                    p.*, 
                    i.invoice_number, 
                    c.username, 
                    c.name as customer_name,
                    col.name as collector_name,
                    col.phone as collector_phone
                FROM payments p
                JOIN invoices i ON p.invoice_id = i.id
                JOIN customers c ON i.customer_id = c.id
                LEFT JOIN collectors col ON p.collector_id = col.id
                WHERE p.collector_id IS NOT NULL AND col.id IS NOT NULL
            `;

            const params = [];
            if (invoiceId) {
                sql += ` AND p.invoice_id = ?`;
                params.push(invoiceId);
            }

            sql += ` ORDER BY p.payment_date DESC`;

            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    // Aliases and helpers for Telegram bot integration
    async getAllCustomers() {
        return await this.getCustomers();
    }

    async getAllPackages() {
        return await this.getPackages();
    }

    async getAllInvoices() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*, c.name as customer_name, c.phone as customer_phone, ca.name as coverage_area_name, p.name as package_name
                FROM invoices i
                LEFT JOIN customers c ON i.customer_id = c.id
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                LEFT JOIN packages p ON i.package_id = p.id
                ORDER BY i.created_at DESC
            `;
            this.db.all(sql, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    async getAllPayments() {
        return await this.getPayments();
    }

    async getInvoicesByCustomerId(customerId) {
        return await this.getInvoicesByCustomer(customerId);
    }

    async getInvoiceByNumber(invoiceNumber) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*, c.name as customer_name, c.phone as customer_phone, c.email as customer_email,
                       p.name as package_name, p.price as package_price
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                LEFT JOIN packages p ON i.package_id = p.id
                WHERE i.invoice_number = ?
            `;
            this.db.get(sql, [invoiceNumber], (err, row) => {
                if (err) reject(err);
                else resolve(row || null);
            });
        });
    }

    async getLatestUnpaidInvoice(customerId) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT * FROM invoices 
                WHERE customer_id = ? AND status = 'unpaid' 
                ORDER BY due_date DESC LIMIT 1
            `;
            this.db.get(sql, [customerId], (err, row) => {
                if (err) reject(err);
                else resolve(row || null);
            });
        });
    }

    /**
     * Process a manual/cash payment for an invoice
     * @param {number} invoiceId - ID of the invoice
     * @param {number} amount - Amount paid
     * @param {string} method - Payment method (cash, bank_transfer, etc.)
     * @param {string} ref - Reference number (optional)
     * @param {string} notes - Additional notes (optional)
     * @returns {Promise<Object>} Result of the operation
     */
    async processManualPayment(invoiceId, amount, method = 'cash', ref = '', notes = 'Payment via Telegram Bot', adminId = null) {
        try {
            logger.info(`Processing manual payment for invoice ${invoiceId}: Rp ${amount}`);

            // 1. Record the payment transaction
            const paymentData = {
                invoice_id: parseInt(invoiceId),
                amount: parseFloat(amount),
                payment_method: method,
                reference_number: ref || '',
                notes: notes
            };
            const paymentResult = await this.recordPayment(paymentData);

            // 2. Update invoice status to 'paid'
            await this.updateInvoiceStatus(invoiceId, 'paid', method, adminId);

            // 3. Send WhatsApp notification (optional/background)
            try {
                const whatsappNotifications = require('./whatsapp-notifications');
                await whatsappNotifications.sendPaymentReceivedNotification(paymentResult.id);
            } catch (notifyErr) {
                logger.error(`Failed to send payment notification: ${notifyErr.message}`);
            }

            // 4. Check if customer should be restored
            let restoreResult = { restored: false };
            try {
                const invoice = await this.getInvoiceById(invoiceId);
                if (invoice && invoice.customer_id) {
                    const customer = await this.getCustomerById(invoice.customer_id);
                    if (customer && customer.status === 'suspended') {
                        // Check for other unpaid invoices
                        const invoices = await this.getInvoicesByCustomer(customer.id);
                        const hasUnpaid = invoices.some(i => i.id !== parseInt(invoiceId) && i.status === 'unpaid');

                        if (!hasUnpaid) {
                            const serviceSuspension = require('./serviceSuspension');
                            const result = await serviceSuspension.restoreCustomerService(customer, 'Payment completed (Auto-restore)');
                            restoreResult = { restored: true, message: result.message };
                        }
                    }
                }
            } catch (restoreErr) {
                logger.error(`Error during auto-restore check: ${restoreErr.message}`);
            }

            return {
                success: true,
                paymentId: paymentResult.id,
                restored: restoreResult.restored,
                restoreMessage: restoreResult.message
            };
        } catch (error) {
            logger.error(`Error processing manual payment: ${error.message}`);
            throw error;
        }
    }

    async getPaymentById(id) {
        return new Promise((resolve, reject) => {
            // Ubah INNER JOIN menjadi LEFT JOIN agar data pembayaran tetap 
            // ditemukan meskipun data customer atau invoice sudah terhapus
            const sql = `
                SELECT 
                    p.*, 
                    i.invoice_number, 
                    c.username, 
                    c.name as customer_name,
                    col.name as collector_name,
                    col.phone as collector_phone
                FROM payments p
                LEFT JOIN invoices i ON p.invoice_id = i.id
                LEFT JOIN customers c ON i.customer_id = c.id
                LEFT JOIN collectors col ON p.collector_id = col.id
                WHERE p.id = ?
            `;

            this.db.get(sql, [id], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row);
                }
            });
        });
    }

    async updatePayment(id, paymentData) {
        const { amount, payment_method, reference_number, notes, payment_date } = paymentData;
        
        return await dbService.dbTransaction(async (db) => {
            const payment = await this.getPaymentById(id);
            if (!payment) throw new Error('Data pembayaran tidak ditemukan di database.');

            let sql = `UPDATE payments SET amount = ?, payment_method = ?, notes = ?`;
            let params = [amount, payment_method, notes];

            if (reference_number !== undefined) {
                sql += `, reference_number = ?`;
                params.push(reference_number);
            }
            
            if (payment_date) {
                sql += `, payment_date = ?`;
                params.push(new Date(payment_date).toISOString());
            }
            
            sql += ` WHERE id = ?`;
            params.push(id);

            await db.run(sql, params);

            // Sinkronisasi ke tabel laporan collector_payments jika terkait kolektor
            if (payment.payment_type === 'collector' || payment.collector_id) {
                let cpSql = `UPDATE collector_payments SET payment_amount = ?, payment_method = ?, notes = ?`;
                let cpParams = [amount, payment_method, notes];

                if (payment_date) {
                    cpSql += `, payment_date = ?, collected_at = ?`;
                    cpParams.push(new Date(payment_date).toISOString(), new Date(payment_date).toISOString());
                }
                cpSql += ` WHERE invoice_id = ? AND collector_id = ?`;
                cpParams.push(payment.invoice_id, payment.collector_id);

                await db.run(cpSql, cpParams);
            }

            return await this.getPaymentById(id);
        });
    }

    // ==========================================
    // FUNGSI BARU UNTUK VERIFIKASI PEMBAYARAN KOLEKTOR
    // ==========================================
    async verifyCollectorPayment(id, adminId = null) {
        return await dbService.dbTransaction(async (db) => {
            // 1. Dapatkan detail pembayaran terlebih dahulu
            const payment = await this.getPaymentById(id);
            if (!payment) throw new Error('Data pembayaran tidak ditemukan.');

            // a) Update status pembayaran di tabel payments
            const updatePaymentSql = `
                UPDATE payments 
                SET remittance_status = 'received', updated_at = (datetime('now', '+7 hours'))
                WHERE id = ?
            `;
            await db.run(updatePaymentSql, [id]);

            // b) Update status invoice menjadi 'paid'
            if (payment.invoice_id) {
                const updateInvoiceSql = `
                    UPDATE invoices
                    SET status = 'paid', payment_date = (datetime('now', '+7 hours')), payment_method = ?, confirmed_by = ?
                    WHERE id = ?
                `;
                await db.run(updateInvoiceSql, [payment.payment_method, adminId, payment.invoice_id]);
                
                // Auto-settle previous invoices
                try {
                    await this.settlePreviousInvoices(payment.invoice_id);
                } catch (settleErr) {
                    logger.error(`[SETTLE-ERR] Failed to auto-settle for invoice ${payment.invoice_id}:`, settleErr);
                }
            }

            // c) Update laporan collector_payments jika ada
            const updateCollectorPaymentSql = `
                UPDATE collector_payments
                SET status = 'completed', updated_at = (datetime('now', '+7 hours'))
                WHERE invoice_id = ? AND payment_amount = ?
            `;
            await db.run(updateCollectorPaymentSql, [payment.invoice_id, payment.amount]);

            return { success: true, message: 'Pembayaran berhasil diverifikasi.' };
        });
    }

    async deletePayment(id) {
        return await dbService.dbTransaction(async (db) => {
            // Ambil payment terlebih dahulu
            const payment = await this.getPaymentById(id);
            if (!payment) throw new Error('Data pembayaran tidak ditemukan di database.');
            
            // 1. Hapus dari tabel payments utama
            await db.run(`DELETE FROM payments WHERE id = ?`, [id]);

            if (payment.invoice_id) {
                // 2. Hapus riwayat dari tabel collector_payments
                await db.run(`DELETE FROM collector_payments WHERE invoice_id = ?`, [payment.invoice_id]);

                // 3. Hapus catatan komisi dari tabel expenses jika ada
                const expenseNoteQuery = `%invoice ${payment.invoice_id}%`;
                await db.run(`DELETE FROM expenses WHERE category = 'Operasional' AND notes LIKE ?`, [expenseNoteQuery]);

                // 4. Kembalikan status invoice menjadi 'unpaid'
                await db.run(`UPDATE invoices SET status = 'unpaid', payment_date = NULL, payment_method = NULL WHERE id = ?`, [payment.invoice_id]);
            }

            return payment;
        });
    }

    // Utility functions
    generateInvoiceNumber() {
        const date = new Date();
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const random = Math.floor(Math.random() * 10000).toString().padStart(4, '0');
        return `INV-${year}${month}-${random}`;
    }

    // Generate username otomatis berdasarkan nomor telepon
    generateUsername(phone) {
        const cleanDigits = String(phone || '').replace(/\D/g, '');
        const last4Digits = (cleanDigits || '0000').slice(-4);
        const timestamp = Date.now().toString().slice(-6);
        const randomStr = Math.random().toString(36).substring(2, 6);
        return `cust_${last4Digits}_${timestamp}_${randomStr}`;
    }

    // Generate PPPoE username otomatis
    generatePPPoEUsername(phone) {
        const cleanDigits = String(phone || '').replace(/\D/g, '');
        const last4Digits = (cleanDigits || '0000').slice(-4);
        const randomStr = Math.random().toString(36).substring(2, 4);
        return `pppoe_${last4Digits}_${randomStr}`;
    }

    async getBillingStats(year = null, month = null) {
        const now = new Date();
        const finalYear = year !== null ? parseInt(year) : now.getFullYear();
        const finalMonth = month !== null ? parseInt(month) : (now.getMonth() + 1);

        const nextMonth = finalMonth === 12 ? 1 : finalMonth + 1;
        const nextYear = finalMonth === 12 ? finalYear + 1 : finalYear;
        const monthEnd = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
        const monthPattern = `${finalYear}-${String(finalMonth).padStart(2, '0')}-%`;

        return new Promise((resolve, reject) => {
            // Scoped queries to specific year/month for strictly per-month stats
            const sql = `
                SELECT 
                    (SELECT COUNT(*) FROM customers WHERE join_date < ?) as total_customers,
                    (SELECT COUNT(*) FROM customers WHERE status = 'active' AND join_date < ?) as active_customers,
                    (SELECT COUNT(*) FROM invoices WHERE invoice_type = 'monthly' AND due_date LIKE ?) as monthly_invoices,
                    (SELECT COUNT(*) FROM invoices WHERE invoice_type != 'monthly' AND due_date LIKE ?) as voucher_invoices,
                    (SELECT COUNT(*) FROM invoices WHERE invoice_type = 'monthly' AND status = 'paid' AND due_date LIKE ?) as paid_monthly_invoices,
                    (SELECT COUNT(*) FROM invoices WHERE invoice_type = 'monthly' AND status != 'paid' AND due_date LIKE ?) as unpaid_monthly_invoices,
                    (SELECT COUNT(*) FROM invoices WHERE invoice_type != 'monthly' AND status = 'paid' AND due_date LIKE ?) as paid_voucher_invoices,
                    (SELECT COUNT(*) FROM invoices WHERE invoice_type != 'monthly' AND status != 'paid' AND due_date LIKE ?) as unpaid_voucher_invoices,
                    (SELECT COALESCE(SUM(amount_paid), 0) FROM invoices WHERE invoice_type = 'monthly' AND status = 'paid' AND due_date LIKE ?) as monthly_revenue,
                    (SELECT COALESCE(SUM(amount_paid), 0) FROM invoices WHERE invoice_type != 'monthly' AND status = 'paid' AND due_date LIKE ?) as voucher_revenue,
                    (SELECT COALESCE(SUM(amount - amount_paid), 0) FROM invoices WHERE invoice_type = 'monthly' AND status != 'paid' AND due_date LIKE ?) as monthly_unpaid,
                    (SELECT COALESCE(SUM(amount - amount_paid), 0) FROM invoices WHERE invoice_type != 'monthly' AND status != 'paid' AND due_date LIKE ?) as voucher_unpaid
            `;

            const params = [
                monthEnd,
                monthEnd,
                monthPattern,
                monthPattern,
                monthPattern,
                monthPattern,
                monthPattern,
                monthPattern,
                monthPattern,
                monthPattern,
                monthPattern,
                monthPattern
            ];

            this.db.get(sql, params, (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    const stats = {
                        // Customer stats as of monthEnd
                        total_customers: parseInt(row.total_customers) || 0,
                        active_customers: parseInt(row.active_customers) || 0,

                        // Invoice counts by type in billing month
                        monthly_invoices: parseInt(row.monthly_invoices) || 0,
                        voucher_invoices: parseInt(row.voucher_invoices) || 0,

                        // Paid invoices by type in billing month
                        paid_monthly_invoices: parseInt(row.paid_monthly_invoices) || 0,
                        paid_voucher_invoices: parseInt(row.paid_voucher_invoices) || 0,

                        // Unpaid invoices by type in billing month
                        unpaid_monthly_invoices: parseInt(row.unpaid_monthly_invoices) || 0,
                        unpaid_voucher_invoices: parseInt(row.unpaid_voucher_invoices) || 0,

                        // Revenue by type in billing month
                        monthly_revenue: parseFloat(row.monthly_revenue) || 0,
                        voucher_revenue: parseFloat(row.voucher_revenue) || 0,

                        // Unpaid amounts by type in billing month (amount - amount_paid)
                        monthly_unpaid: parseFloat(row.monthly_unpaid) || 0,
                        voucher_unpaid: parseFloat(row.voucher_unpaid) || 0,

                        // Legacy fields for backward compatibility
                        total_invoices: (parseInt(row.monthly_invoices) || 0) + (parseInt(row.voucher_invoices) || 0),
                        paid_invoices: (parseInt(row.paid_monthly_invoices) || 0) + (parseInt(row.paid_voucher_invoices) || 0),
                        unpaid_invoices: (parseInt(row.unpaid_monthly_invoices) || 0) + (parseInt(row.unpaid_voucher_invoices) || 0),
                        total_revenue: (parseFloat(row.monthly_revenue) || 0) + (parseFloat(row.voucher_revenue) || 0),
                        total_unpaid: (parseFloat(row.monthly_unpaid) || 0) + (parseFloat(row.voucher_unpaid) || 0)
                    };

                    if (stats.active_customers > stats.total_customers) {
                        stats.active_customers = stats.total_customers;
                    }

                    resolve(stats);
                }
            });
        });
    }

    // Fungsi untuk membersihkan data duplikat dan memperbaiki konsistensi
    async cleanupDataConsistency() {
        return new Promise((resolve, reject) => {
            const cleanupQueries = [
                // 1. Update status customers yang tidak valid
                `UPDATE customers 
                 SET status = 'inactive' 
                 WHERE status NOT IN ('active', 'inactive', 'suspended')`,
                // 2. Update status invoices yang tidak valid (case-insensitive)
                `UPDATE invoices 
                 SET status = 'unpaid' 
                 WHERE LOWER(status) NOT IN ('paid', 'unpaid', 'cancelled', 'partial', 'overdue')`,
                // 3. Pastikan amount invoice tidak null atau negatif
                `UPDATE invoices 
                 SET amount = 0 
                 WHERE amount IS NULL OR amount < 0`
            ];

            let completed = 0;
            const total = cleanupQueries.length;

            cleanupQueries.forEach((query, index) => {
                this.db.run(query, [], (err) => {
                    if (err) {
                        console.warn(`Cleanup query ${index + 1} failed:`, err.message);
                    }

                    completed++;
                    if (completed === total) {
                        console.log('Data consistency cleanup completed');
                        resolve(true);
                    }
                });
            });
        });
    }

    // Fungsi untuk mendapatkan invoice berdasarkan type
    async getInvoicesByType(invoiceType = 'monthly') {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*, c.username as customer_username, c.name as customer_name, c.phone as customer_phone, c.address as customer_address,
                       p.name as package_name, p.speed as package_speed
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                LEFT JOIN packages p ON i.package_id = p.id
                WHERE i.invoice_type = ?
                ORDER BY i.created_at DESC
            `;

            this.db.all(sql, [invoiceType], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    // Fungsi untuk mendapatkan statistik berdasarkan invoice type
    async getInvoiceStatsByType(invoiceType = 'monthly') {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    COUNT(*) as total_invoices,
                    COUNT(CASE WHEN LOWER(status) = 'paid' THEN 1 END) as paid_invoices,
                    COUNT(CASE WHEN LOWER(status) = 'unpaid' THEN 1 END) as unpaid_invoices,
                    COALESCE(SUM(CASE WHEN LOWER(status) = 'paid' THEN (amount - COALESCE(discount, 0)) ELSE 0 END), 0) as total_revenue,
                    COALESCE(SUM(CASE WHEN LOWER(status) = 'unpaid' THEN (amount - COALESCE(discount, 0)) ELSE 0 END), 0) as total_unpaid
                FROM invoices 
                WHERE invoice_type = ?
            `;

            this.db.get(sql, [invoiceType], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve({
                        total_invoices: parseInt(row.total_invoices) || 0,
                        paid_invoices: parseInt(row.paid_invoices) || 0,
                        unpaid_invoices: parseInt(row.unpaid_invoices) || 0,
                        total_revenue: parseFloat(row.total_revenue) || 0,
                        total_unpaid: parseFloat(row.total_unpaid) || 0
                    });
                }
            });
        });
    }

    // Voucher cleanup methods
    async cleanupExpiredVoucherInvoices() {
        return new Promise((resolve, reject) => {
            const { getSetting } = require('./settings');
            const cleanupEnabled = getSetting('voucher_cleanup.enabled', true);
            const expiryHours = parseInt(getSetting('voucher_cleanup.expiry_hours', '24'));
            const deleteInvoices = getSetting('voucher_cleanup.delete_expired_invoices', true);
            const logActions = getSetting('voucher_cleanup.log_cleanup_actions', true);

            if (!cleanupEnabled) {
                resolve({ success: true, message: 'Voucher cleanup disabled', cleaned: 0 });
                return;
            }

            // Calculate expiry time
            const expiryTime = new Date();
            expiryTime.setHours(expiryTime.getHours() - expiryHours);
            const expiryTimeStr = expiryTime.toISOString();

            if (logActions) {
                console.log(`🧹 Starting voucher cleanup for invoices older than ${expiryHours} hours (before ${expiryTimeStr})`);
            }

            // First, get expired invoices for logging
            const selectSql = `
                SELECT i.id, i.invoice_number, i.amount, i.created_at, i.status, c.name as customer_name
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                WHERE i.invoice_type = 'voucher' 
                AND i.status = 'unpaid' 
                AND i.created_at < ?
                ORDER BY i.created_at ASC
            `;

            this.db.all(selectSql, [expiryTimeStr], (err, expiredInvoices) => {
                if (err) {
                    reject(err);
                    return;
                }

                if (expiredInvoices.length === 0) {
                    if (logActions) {
                        console.log('✅ No expired voucher invoices found');
                    }
                    resolve({ success: true, message: 'No expired invoices found', cleaned: 0 });
                    return;
                }

                if (logActions) {
                    console.log(`📋 Found ${expiredInvoices.length} expired voucher invoices:`);
                    expiredInvoices.forEach(invoice => {
                        console.log(`   - ${invoice.invoice_number} (${invoice.customer_name}) - ${invoice.amount} - ${invoice.created_at}`);
                    });
                }

                if (deleteInvoices) {
                    // Delete expired invoices
                    const deleteSql = `
                        DELETE FROM invoices 
                        WHERE invoice_type = 'voucher' 
                        AND status = 'unpaid' 
                        AND created_at < ?
                    `;

                    this.db.run(deleteSql, [expiryTimeStr], function (err) {
                        if (err) {
                            reject(err);
                        } else {
                            const deletedCount = this.changes;
                            if (logActions) {
                                console.log(`🗑️  Deleted ${deletedCount} expired voucher invoices`);
                            }
                            resolve({
                                success: true,
                                message: `Cleaned up ${deletedCount} expired voucher invoices`,
                                cleaned: deletedCount,
                                expiredInvoices: expiredInvoices
                            });
                        }
                    });
                } else {
                    // Just mark as expired without deleting
                    const updateSql = `
                        UPDATE invoices 
                        SET notes = COALESCE(notes, '') || ' [EXPIRED - NOT DELETED]'
                        WHERE invoice_type = 'voucher' 
                        AND status = 'unpaid' 
                        AND created_at < ?
                    `;

                    this.db.run(updateSql, [expiryTimeStr], function (err) {
                        if (err) {
                            reject(err);
                        } else {
                            const updatedCount = this.changes;
                            if (logActions) {
                                console.log(`🏷️  Marked ${updatedCount} expired voucher invoices as expired`);
                            }
                            resolve({
                                success: true,
                                message: `Marked ${updatedCount} expired voucher invoices as expired`,
                                cleaned: updatedCount,
                                expiredInvoices: expiredInvoices
                            });
                        }
                    });
                }
            });
        });
    }

    async getExpiredVoucherInvoices() {
        return new Promise((resolve, reject) => {
            const { getSetting } = require('./settings');
            const expiryHours = parseInt(getSetting('voucher_cleanup.expiry_hours', '24'));

            const expiryTime = new Date();
            expiryTime.setHours(expiryTime.getHours() - expiryHours);
            const expiryTimeStr = expiryTime.toISOString();

            const sql = `
                SELECT i.id, i.invoice_number, i.amount, i.created_at, i.status, i.notes,
                       c.name as customer_name, c.phone as customer_phone
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                WHERE i.invoice_type = 'voucher' 
                AND i.status = 'unpaid' 
                AND i.created_at < ?
                ORDER BY i.created_at ASC
            `;

            this.db.all(sql, [expiryTimeStr], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    // Monthly summary methods
    async saveMonthlySummary(year, month, stats, notes = null) {
        return new Promise((resolve, reject) => {
            const sql = `
                INSERT OR REPLACE INTO monthly_summary (
                    year, month, total_customers, active_customers,
                    monthly_invoices, voucher_invoices,
                    paid_monthly_invoices, paid_voucher_invoices,
                    unpaid_monthly_invoices, unpaid_voucher_invoices,
                    monthly_revenue, voucher_revenue,
                    monthly_unpaid, voucher_unpaid,
                    total_revenue, total_unpaid, notes
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `;

            const params = [
                year, month,
                stats.total_customers || 0,
                stats.active_customers || 0,
                stats.monthly_invoices || 0,
                stats.voucher_invoices || 0,
                stats.paid_monthly_invoices || 0,
                stats.paid_voucher_invoices || 0,
                stats.unpaid_monthly_invoices || 0,
                stats.unpaid_voucher_invoices || 0,
                stats.monthly_revenue || 0,
                stats.voucher_revenue || 0,
                stats.monthly_unpaid || 0,
                stats.voucher_unpaid || 0,
                stats.total_revenue || 0,
                stats.total_unpaid || 0,
                notes
            ];

            this.db.run(sql, params, function (err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id: this.lastID, year, month });
                }
            });
        });
    }

    async getMonthlySummary(year, month) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT * FROM monthly_summary 
                WHERE year = ? AND month = ?
            `;

            this.db.get(sql, [year, month], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row);
                }
            });
        });
    }

    async getAllMonthlySummaries(limit = 12) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT * FROM monthly_summary 
                ORDER BY year DESC, month DESC 
                LIMIT ?
            `;

            this.db.all(sql, [limit], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }
    async generateMonthlySummary(year = null, month = null) {
        try {
            const now = new Date();
            const finalYear = year !== null ? parseInt(year) : now.getFullYear();
            const finalMonth = month !== null ? parseInt(month) : (now.getMonth() + 1);

            // Get current stats
            const stats = await this.getBillingStats(finalYear, finalMonth);

            // Save to monthly summary
            const notes = `Summary generated on ${now.toISOString().split('T')[0]}`;
            const result = await this.saveMonthlySummary(finalYear, finalMonth, stats, notes);

            logger.info(`Monthly summary saved for ${finalYear}-${finalMonth}: ${JSON.stringify(stats)}`);

            return {
                success: true,
                message: `Monthly summary saved for ${finalYear}-${finalMonth}`,
                year: finalYear,
                month: finalMonth,
                stats,
                id: result.id
            };
        } catch (error) {
            logger.error('Error generating monthly summary:', error);
            throw error;
        }
    }

    // Auto reset monthly summary for all collectors and admin
    async performMonthlyReset() {
        try {
            const now = new Date();
            const currentYear = now.getFullYear();
            const currentMonth = now.getMonth() + 1;

            // Get previous month for saving summary
            const prevMonth = currentMonth === 1 ? 12 : currentMonth - 1;
            const prevYear = currentMonth === 1 ? currentYear - 1 : currentYear;

            logger.info(`🔄 Starting monthly reset for ${currentYear}-${currentMonth}`);

            // 1. Save admin monthly summary for previous month
            const adminStats = await this.getBillingStats();
            await this.saveMonthlySummary(prevYear, prevMonth, adminStats, `Auto-generated on ${now.toISOString().split('T')[0]}`);
            logger.info(`✅ Admin monthly summary saved for ${prevYear}-${prevMonth}`);

            // 2. Save collector monthly summaries for previous month
            const collectors = await this.getAllCollectors();
            for (const collector of collectors) {
                const collectorStats = {
                    total_payments: await this.getCollectorMonthlyPayments(collector.id, prevYear, prevMonth),
                    total_commission: await this.getCollectorMonthlyCommission(collector.id, prevYear, prevMonth),
                    payment_count: await this.getCollectorMonthlyCount(collector.id, prevYear, prevMonth)
                };

                await this.saveCollectorMonthlySummary(collector.id, prevYear, prevMonth, collectorStats);
                logger.info(`✅ Collector ${collector.name} monthly summary saved for ${prevYear}-${prevMonth}`);
            }

            // 3. Create collector_monthly_summary table if not exists
            await this.ensureCollectorMonthlySummaryTable();

            logger.info(`🎉 Monthly reset completed successfully for ${currentYear}-${currentMonth}`);

            return {
                success: true,
                message: `Monthly reset completed for ${currentYear}-${currentMonth}`,
                year: currentYear,
                month: currentMonth,
                previousYear: prevYear,
                previousMonth: prevMonth,
                collectorsProcessed: collectors.length
            };

        } catch (error) {
            logger.error('Error performing monthly reset:', error);
            throw error;
        }
    }

    // Ensure collector_monthly_summary table exists
    async ensureCollectorMonthlySummaryTable() {
        return new Promise((resolve, reject) => {
            this.db.run(`
                CREATE TABLE IF NOT EXISTS collector_monthly_summary (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    collector_id INTEGER NOT NULL,
                    year INTEGER NOT NULL,
                    month INTEGER NOT NULL,
                    total_payments REAL NOT NULL DEFAULT 0,
                    total_commission REAL NOT NULL DEFAULT 0,
                    payment_count INTEGER NOT NULL DEFAULT 0,
                    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                    updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                    UNIQUE(collector_id, year, month)
                )
            `, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    }

    // Get all collectors
    async getAllCollectors() {
        return new Promise((resolve, reject) => {
            this.db.all('SELECT * FROM collectors WHERE status = "active"', (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    // Mobile dashboard specific methods
    async getTotalCustomers() {
        return new Promise((resolve, reject) => {
            const sql = `SELECT COUNT(*) as count FROM customers`;
            this.db.get(sql, [], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row.count || 0);
                }
            });
        });
    }

    async getTotalInvoices() {
        return new Promise((resolve, reject) => {
            const sql = `SELECT COUNT(*) as count FROM invoices`;
            this.db.get(sql, [], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row.count || 0);
                }
            });
        });
    }

    async getTotalRevenue() {
        return new Promise((resolve, reject) => {
            const sql = `SELECT SUM(amount - COALESCE(discount, 0)) as total FROM invoices WHERE LOWER(status) = 'paid'`;
            this.db.get(sql, [], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row.total || 0);
                }
            });
        });
    }

    async getPendingPayments() {
        return new Promise((resolve, reject) => {
            const sql = `SELECT COUNT(*) as count FROM invoices WHERE status = 'unpaid'`;
            this.db.get(sql, [], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row.count || 0);
                }
            });
        });
    }

    async getOverdueInvoices() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*, c.username, c.name as customer_name, c.phone as customer_phone,
                       p.name as package_name
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                JOIN packages p ON i.package_id = p.id
                WHERE i.status = 'unpaid' AND i.due_date < date('now')
                ORDER BY i.due_date ASC
            `;

            this.db.all(sql, [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    // Close database connection
    close() {
        if (this.db) {
            this.db.close((err) => {
                if (err) {
                    console.error('Error closing billing database:', err);
                } else {
                    console.log('Billing database connection closed');
                }
            });
        }
    }

    // Payment Gateway Methods
    async createOnlinePayment(invoiceId, gateway = null) {
        return new Promise(async (resolve, reject) => {
            try {
                // Get invoice details
                const invoice = await this.getInvoiceById(invoiceId);
                if (!invoice) {
                    throw new Error('Invoice not found');
                }

                // Get customer details
                const customer = await this.getCustomerById(invoice.customer_id);
                if (!customer) {
                    throw new Error('Customer not found');
                }

                // Calculate remaining amount to pay (with arrears)
                const remainingAmount = Number(invoice.amount) + Number(invoice.arrears_amount || 0) - Number(invoice.discount || 0) - Number(invoice.amount_paid || 0);

                // Prepare invoice data for payment gateway
                const paymentData = {
                    id: invoice.id,
                    invoice_number: invoice.invoice_number,
                    amount: remainingAmount,
                    customer_name: customer.name,
                    customer_phone: customer.phone,
                    customer_email: customer.email,
                    package_name: invoice.package_name,
                    package_id: invoice.package_id
                };

                // Create payment with selected gateway
                const paymentResult = await this.paymentGateway.createPayment(paymentData, gateway);

                // Save payment transaction to database
                const sql = `
                    INSERT INTO payment_gateway_transactions 
                    (invoice_id, gateway, order_id, payment_url, token, amount, status) 
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                `;

                const db = this.db;
                db.run(sql, [
                    invoiceId,
                    paymentResult.gateway,
                    paymentResult.order_id,
                    paymentResult.payment_url,
                    paymentResult.token,
                    remainingAmount,
                    'pending'
                ], (err) => {
                    if (err) {
                        reject(err);
                    } else {
                        // Update invoice with payment gateway info
                        const updateSql = `
                            UPDATE invoices 
                            SET payment_gateway = ?, payment_token = ?, payment_url = ?, payment_status = 'pending'
                            WHERE id = ?
                        `;

                        db.run(updateSql, [
                            paymentResult.gateway,
                            paymentResult.token,
                            paymentResult.payment_url,
                            invoiceId
                        ], (updateErr) => {
                            if (updateErr) {
                                reject(updateErr);
                            } else {
                                resolve(paymentResult);
                            }
                        });
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    // Create online payment with specific method (for customer choice)
    async createOnlinePaymentWithMethod(invoiceId, gateway = null, method = null, paymentType = 'invoice', customerPhoneOverride = null, customRef = null) {
        return new Promise(async (resolve, reject) => {
            try {
                // Get invoice details
                const invoice = await this.getInvoiceById(invoiceId);
                if (!invoice) {
                    throw new Error('Invoice not found');
                }

                // Get customer details
                const customer = await this.getCustomerById(invoice.customer_id);
                if (!customer) {
                    throw new Error('Customer not found');
                }

                // Calculate remaining amount to pay (with arrears)
                const remainingAmount = Number(invoice.amount) + Number(invoice.arrears_amount || 0) - Number(invoice.discount || 0) - Number(invoice.amount_paid || 0);

                // Prepare invoice data for payment gateway
                const paymentData = {
                    id: invoice.id,
                    invoice_number: invoice.invoice_number,
                    amount: remainingAmount,
                    customer_name: customer.name,
                    customer_phone: customerPhoneOverride || customer.phone,
                    customer_email: customer.email,
                    package_name: invoice.package_name,
                    package_id: invoice.package_id,
                    payment_method: method // Add specific method for Tripay
                };

                // Create payment with selected gateway and method
                const paymentResult = await this.paymentGateway.createPaymentWithMethod(paymentData, gateway, method, paymentType, customRef);

                // Save payment transaction to database
                const sql = `
                    INSERT INTO payment_gateway_transactions 
                    (invoice_id, gateway, order_id, payment_url, token, amount, status, payment_type, payment_data) 
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                `;

                const db = this.db;
                db.run(sql, [
                    invoiceId,
                    paymentResult.gateway,
                    paymentResult.order_id,
                    paymentResult.payment_url,
                    paymentResult.token,
                    remainingAmount,
                    'pending',
                    method || 'all',
                    paymentResult.payment_data ? JSON.stringify(paymentResult.payment_data) : null
                ], (err) => {
                    if (err) {
                        reject(err);
                    } else {
                        // Update invoice with payment gateway info
                        const updateSql = `
                            UPDATE invoices 
                            SET payment_gateway = ?, payment_token = ?, payment_url = ?, payment_status = 'pending'
                            WHERE id = ?
                        `;

                        db.run(updateSql, [
                            paymentResult.gateway,
                            paymentResult.token,
                            paymentResult.payment_url,
                            invoiceId
                        ], (updateErr) => {
                            if (updateErr) {
                                reject(updateErr);
                            } else {
                                resolve(paymentResult);
                            }
                        });
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    async handlePaymentWebhook(payload, gateway) {
        return new Promise(async (resolve, reject) => {
            try {
                logger.info(`[WEBHOOK] Processing ${gateway} webhook:`, payload);

                // Normalize/parse from gateway
                const result = await this.paymentGateway.handleWebhook(payload, gateway);
                logger.info(`[WEBHOOK] Gateway result:`, result);

                // Find transaction by order_id
                const txSql = `
                SELECT * FROM payment_gateway_transactions
                WHERE order_id = ? AND gateway = ?
            `;

                this.db.get(txSql, [result.order_id, gateway], async (err, transaction) => {
                    if (err) {
                        logger.error(`[WEBHOOK] Database error:`, err);
                        return reject(err);
                    }

                    // Fallback by invoice number
                    if (!transaction) {
                        logger.warn(`[WEBHOOK] Transaction not found for order_id: ${result.order_id}`);
                        const invoiceNumber = String(result.order_id || '').replace(/^INV-/, '');
                        const fallbackSql = `
                        SELECT i.*
                        FROM invoices i
                        WHERE i.invoice_number = ?
                    `;
                        this.db.get(fallbackSql, [invoiceNumber], async (fbErr, invoice) => {
                            if (fbErr || !invoice) {
                                logger.error(`[WEBHOOK] Fallback search failed:`, fbErr);
                                return reject(new Error('Transaction and invoice not found'));
                            }
                            if (invoice.status === 'paid') {
                                return resolve({ success: true, message: 'Invoice already paid', duplicate: true, invoice_id: invoice.id });
                            }
                            const isSuccessStatus = ['success', 'settlement', 'capture'].includes(result.status) && (!result.fraud_status || result.fraud_status === 'accept');
                            if (!isSuccessStatus) {
                                return resolve({ success: true, message: 'Payment status noted', status: result.status });
                            }
                            const expectedAmount = Number(invoice.amount || 0);
                            const totalPaid = Number(result.amount || expectedAmount);
                            if (expectedAmount > 0 && totalPaid + 1 < expectedAmount) {
                                auditService.logSecurityIncident({
                                    eventType: 'TRANSACTION_MANIPULATION',
                                    severity: 'CRITICAL',
                                    riskScore: 95,
                                    actorType: 'integration',
                                    actorRole: 'Anonymous',
                                    targetResource: `invoice:${invoice.id}`,
                                    description: `Underpayment manipulation detected on ${gateway} fallback webhook (expected ${expectedAmount}, got ${totalPaid})`,
                                    details: { gateway, order_id: result.order_id, expectedAmount, totalPaid },
                                    status: 'BLOCKED'
                                }).catch(() => {});
                                return reject(new Error('Underpayment detected in fallback webhook'));
                            }
                            try {
                                await this.processWaterfallPayment({
                                    customerId: invoice.customer_id,
                                    amount: totalPaid,
                                    paymentMethod: 'online',
                                    notes: `Payment via ${gateway} - ${result.payment_type || 'online'} (Ref: ${result.order_id})`
                                });
                                const customer = await this.getCustomerById(invoice.customer_id);
                                if (customer) {
                                    await this.sendPaymentSuccessNotification(customer, invoice, totalPaid).catch(() => {});
                                    if (customer.status === 'suspended') {
                                        const invoices = await this.getInvoicesByCustomer(customer.id);
                                        const unpaid = invoices.filter(i => i.status === 'unpaid' || i.status === 'partial');
                                        if (unpaid.length === 0) {
                                            const serviceSuspension = require('./serviceSuspension');
                                            await serviceSuspension.restoreCustomerService(customer);
                                        }
                                    }
                                }
                                return resolve({ success: true, message: 'Payment processed via fallback method', invoice_id: invoice.id });
                            } catch (fbProcErr) {
                                logger.error('[WEBHOOK] Fallback payment processing failed:', fbProcErr);
                                return reject(fbProcErr);
                            }
                        });
                        return; // stop here, fallback async handled
                    }

                    // Idempotency guard: do not re-process already succeeded transaction
                    if (transaction.status === 'success' || transaction.status === 'settlement') {
                        return resolve({ success: true, message: 'Webhook already processed', duplicate: true, invoice_id: transaction.invoice_id });
                    }

                    const isSuccessStatus = ['success', 'settlement', 'capture'].includes(result.status) && (!result.fraud_status || result.fraud_status === 'accept');
                    if (isSuccessStatus && result.amount !== undefined && result.amount !== null) {
                        const expectedTxAmount = Number(transaction.amount || 0);
                        const paidAmount = Number(result.amount);
                        if (isNaN(paidAmount) || (expectedTxAmount > 0 && paidAmount + 1 < expectedTxAmount)) {
                            auditService.logSecurityIncident({
                                eventType: 'TRANSACTION_MANIPULATION',
                                severity: 'CRITICAL',
                                riskScore: 95,
                                actorType: 'integration',
                                actorRole: 'Anonymous',
                                targetResource: `transaction:${transaction.id}`,
                                description: `Underpayment manipulation detected on ${gateway} transaction ${transaction.order_id} (expected ${expectedTxAmount}, got ${paidAmount})`,
                                details: { gateway, order_id: transaction.order_id, expectedTxAmount, paidAmount },
                                status: 'BLOCKED'
                            }).catch(() => {});
                            return reject(new Error('Underpayment detected in webhook payload'));
                        }
                    }

                    // Update transaction status (atomic guard against duplicate concurrent webhooks)
                    const updateSql = `
                    UPDATE payment_gateway_transactions
                    SET status = ?, payment_type = ?, fraud_status = ?, updated_at = (datetime('now', '+7 hours'))
                    WHERE id = ? AND status NOT IN ('success', 'settlement')
                `;
                    const self = this;
                    this.db.run(updateSql, [
                        result.status,
                        result.payment_type || null,
                        result.fraud_status || null,
                        transaction.id
                    ], async function(updateErr) {
                        if (updateErr) {
                            logger.error(`[WEBHOOK] Update transaction error:`, updateErr);
                            return reject(updateErr);
                        }
                        if (this.changes === 0) {
                            return resolve({ success: true, message: 'Webhook already processed', duplicate: true, invoice_id: transaction.invoice_id });
                        }

                        if (!isSuccessStatus) {
                            logger.info(`[WEBHOOK] Payment status updated: ${result.status}`);
                            return resolve({ success: true, message: 'Payment status updated', status: result.status });
                        }

                        try {
                            logger.info(`[WEBHOOK] Processing successful payment for invoice: ${transaction.invoice_id}`);

                            const invoice = await self.getInvoiceById(transaction.invoice_id);
                            if (!invoice || invoice.status === 'paid') {
                                return resolve({ success: true, message: 'Invoice already paid', duplicate: true, invoice_id: transaction.invoice_id });
                            }
                            const customer = await self.getCustomerById(invoice.customer_id);
                            const totalPaid = Number(result.amount || transaction.amount);

                            // Mark invoice paid and record payment via Waterfall
                            await self.processWaterfallPayment({
                                customerId: invoice.customer_id,
                                amount: totalPaid,
                                paymentMethod: 'online',
                                notes: `Payment via ${gateway} - ${result.payment_type || 'online'} (Ref: ${result.order_id})`
                            });

                            // Notify and restore
                            if (customer) {
                                try {
                                    await self.sendPaymentSuccessNotification(customer, invoice, totalPaid);
                                } catch (notificationError) {
                                    logger.error(`[WEBHOOK] Failed send notification:`, notificationError);
                                }
                                try {
                                    const refreshed = await self.getCustomerById(invoice.customer_id);
                                    if (refreshed && refreshed.status === 'suspended') {
                                        const invoices = await self.getInvoicesByCustomer(refreshed.id);
                                        const unpaid = invoices.filter(i => i.status === 'unpaid' || i.status === 'partial');
                                        if (unpaid.length === 0) {
                                            const serviceSuspension = require('./serviceSuspension');
                                            await serviceSuspension.restoreCustomerService(refreshed);
                                        }
                                    }
                                } catch (restoreErr) {
                                    logger.error('[WEBHOOK] Immediate restore failed:', restoreErr);
                                }
                            } else {
                                logger.error(`[WEBHOOK] Customer not found for invoice: ${transaction.invoice_id}`);
                            }

                            return resolve({ success: true, message: 'Payment processed successfully', invoice_id: transaction.invoice_id });
                        } catch (processingError) {
                            logger.error(`[WEBHOOK] Error in payment processing:`, processingError);
                            return reject(processingError);
                        }
                    });
                });
            } catch (error) {
                logger.error(`[WEBHOOK] Webhook processing error:`, error);
                reject(error);
            }
        });
    }

    async getFinancialReport(startDate, endDate, type = 'all') {
        return new Promise((resolve, reject) => {
            try {
                let sql = '';
                const params = [];

                if (type === 'income') {
                    // Laporan pemasukan dari pembayaran online, manual, dan kolektor
                    sql = `
                        SELECT 
                            'income' as type,
                            pgt.created_at as date,
                            pgt.amount as amount,
                            COALESCE(pgt.payment_method, i.payment_method, 'Online Payment') as payment_method,
                            COALESCE(pgt.gateway_name, pgt.gateway, 'Online Gateway') as gateway_name,
                            i.invoice_number as invoice_number,
                            c.name as customer_name,
                            c.phone as customer_phone,
                            '' as description,
                            '' as notes,
                            '' as collector_name,
                            0 as commission_amount
                        FROM payment_gateway_transactions pgt
                        JOIN invoices i ON pgt.invoice_id = i.id
                        JOIN customers c ON i.customer_id = c.id
                        WHERE pgt.status = 'success' 
                        AND DATE(pgt.created_at) BETWEEN ? AND ?
                        
                        UNION ALL
                        
                        SELECT 
                            'income' as type,
                            p.payment_date as date,
                            p.amount as amount,
                            p.payment_method,
                            CASE 
                                WHEN p.payment_type = 'collector' THEN CONCAT('Kolektor - ', COALESCE(col.name, 'Unknown'))
                                WHEN p.payment_type = 'online' THEN 'Online Payment'
                                WHEN p.payment_type = 'manual' THEN 'Manual Payment'
                                ELSE 'Direct Payment'
                            END as gateway_name,
                            i.invoice_number as invoice_number,
                            c.name as customer_name,
                            c.phone as customer_phone,
                            CASE 
                                WHEN p.payment_type = 'collector' THEN CONCAT('Pembayaran via kolektor ', COALESCE(col.name, 'Unknown'))
                                ELSE ''
                            END as description,
                            p.notes,
                            COALESCE(col.name, '') as collector_name,
                            COALESCE(p.commission_amount, 0) as commission_amount
                        FROM payments p
                        JOIN invoices i ON p.invoice_id = i.id
                        JOIN customers c ON i.customer_id = c.id
                        LEFT JOIN collectors col ON p.collector_id = col.id
                        WHERE DATE(p.payment_date) BETWEEN ? AND ?
                        AND p.payment_type IN ('direct', 'collector', 'online', 'manual')
                        
                        ORDER BY date DESC
                    `;
                    params.push(startDate, endDate, startDate, endDate);
                } else if (type === 'expense') {
                    // Laporan pengeluaran dari tabel expenses
                    sql = `
                        SELECT 
                            'expense' as type,
                            e.expense_date as date,
                            e.amount as amount,
                            e.payment_method,
                            e.category as gateway_name,
                            e.description as description,
                            e.notes as notes,
                            '' as invoice_number,
                            '' as customer_name,
                            '' as customer_phone,
                            '' as collector_name,
                            0 as commission_amount
                        FROM expenses e
                        WHERE DATE(e.expense_date) BETWEEN ? AND ?
                        ORDER BY e.expense_date DESC
                    `;
                    params.push(startDate, endDate);
                } else {
                    // Laporan gabungan pemasukan dan pengeluaran
                    sql = `
                        SELECT 
                            'income' as type,
                            pgt.created_at as date,
                            pgt.amount as amount,
                            COALESCE(pgt.payment_method, i.payment_method, 'Online Payment') as payment_method,
                            COALESCE(pgt.gateway_name, pgt.gateway, 'Online Gateway') as gateway_name,
                            i.invoice_number as invoice_number,
                            c.name as customer_name,
                            c.phone as customer_phone,
                            '' as description,
                            '' as notes,
                            '' as collector_name,
                            0 as commission_amount
                        FROM payment_gateway_transactions pgt
                        JOIN invoices i ON pgt.invoice_id = i.id
                        JOIN customers c ON i.customer_id = c.id
                        WHERE pgt.status = 'success' 
                        AND DATE(pgt.created_at) BETWEEN ? AND ?
                        
                        UNION ALL
                        
                        SELECT 
                            'income' as type,
                            p.payment_date as date,
                            p.amount as amount,
                            p.payment_method,
                            CASE 
                                WHEN p.payment_type = 'collector' THEN CONCAT('Kolektor - ', COALESCE(col.name, 'Unknown'))
                                WHEN p.payment_type = 'online' THEN 'Online Payment'
                                WHEN p.payment_type = 'manual' THEN 'Manual Payment'
                                ELSE 'Direct Payment'
                            END as gateway_name,
                            i.invoice_number as invoice_number,
                            c.name as customer_name,
                            c.phone as customer_phone,
                            CASE 
                                WHEN p.payment_type = 'collector' THEN CONCAT('Pembayaran via kolektor ', COALESCE(col.name, 'Unknown'))
                                ELSE ''
                            END as description,
                            p.notes,
                            COALESCE(col.name, '') as collector_name,
                            COALESCE(p.commission_amount, 0) as commission_amount
                        FROM payments p
                        JOIN invoices i ON p.invoice_id = i.id
                        JOIN customers c ON i.customer_id = c.id
                        LEFT JOIN collectors col ON p.collector_id = col.id
                        WHERE DATE(p.payment_date) BETWEEN ? AND ?
                        AND p.payment_type IN ('direct', 'collector', 'online', 'manual')
                        
                        UNION ALL
                        
                        SELECT 
                            'expense' as type,
                            e.expense_date as date,
                            e.amount as amount,
                            e.payment_method,
                            e.category as gateway_name,
                            e.description as description,
                            e.notes as notes,
                            '' as invoice_number,
                            '' as customer_name,
                            '' as customer_phone,
                            '' as collector_name,
                            0 as commission_amount
                        FROM expenses e
                        WHERE DATE(e.expense_date) BETWEEN ? AND ?
                        
                        ORDER BY date DESC
                    `;
                    params.push(startDate, endDate, startDate, endDate, startDate, endDate);
                }

                this.db.all(sql, params, (err, rows) => {
                    if (err) {
                        reject(err);
                    } else {
                        // Hitung total dan statistik
                        const totalIncome = rows.filter(r => r.type === 'income')
                            .reduce((sum, r) => sum + (r.amount || 0), 0);
                        const totalExpense = rows.filter(r => r.type === 'expense')
                            .reduce((sum, r) => sum + (r.amount || 0), 0);
                        const totalCommission = rows.filter(r => r.type === 'income')
                            .reduce((sum, r) => sum + (r.commission_amount || 0), 0);
                        const netProfit = totalIncome - totalExpense;

                        // Statistik per tipe pembayaran
                        const incomeByType = rows.filter(r => r.type === 'income')
                            .reduce((acc, r) => {
                                const gateway = r.gateway_name || 'Unknown';
                                if (!acc[gateway]) {
                                    acc[gateway] = { count: 0, amount: 0, commission: 0 };
                                }
                                acc[gateway].count++;
                                acc[gateway].amount += (r.amount || 0);
                                acc[gateway].commission += (r.commission_amount || 0);
                                return acc;
                            }, {});

                        const result = {
                            transactions: rows,
                            summary: {
                                totalIncome,
                                totalExpense,
                                totalCommission,
                                netProfit,
                                transactionCount: rows.length,
                                incomeCount: rows.filter(r => r.type === 'income').length,
                                expenseCount: rows.filter(r => r.type === 'expense').length,
                                incomeByType
                            },
                            dateRange: { startDate, endDate }
                        };

                        resolve(result);
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    // Method untuk mengelola expenses
    async addExpense(expenseData) {
        return new Promise((resolve, reject) => {
            const { description, amount, category, expense_date, payment_method, notes } = expenseData;

            const sql = `INSERT INTO expenses (description, amount, category, expense_date, payment_method, notes) VALUES (?, ?, ?, ?, ?, ?)`;

            this.db.run(sql, [description, amount, category, expense_date, payment_method, notes], function (err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id: this.lastID, ...expenseData });
                }
            });
        });
    }

    async getExpenses(startDate = null, endDate = null) {
        return new Promise((resolve, reject) => {
            let sql = 'SELECT * FROM expenses';
            const params = [];

            if (startDate && endDate) {
                sql += ' WHERE expense_date BETWEEN ? AND ?';
                params.push(startDate, endDate);
            }

            sql += ' ORDER BY expense_date DESC';

            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async updateExpense(id, expenseData) {
        return new Promise((resolve, reject) => {
            const { description, amount, category, expense_date, payment_method, notes } = expenseData;

            const sql = `UPDATE expenses SET description = ?, amount = ?, category = ?, expense_date = ?, payment_method = ?, notes = ?, updated_at = (datetime('now', '+7 hours')) WHERE id = ?`;

            this.db.run(sql, [description, amount, category, expense_date, payment_method, notes, id], function (err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id, ...expenseData });
                }
            });
        });
    }

    async deleteExpense(id) {
        return new Promise((resolve, reject) => {
            const sql = 'DELETE FROM expenses WHERE id = ?';

            this.db.run(sql, [id], function (err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id, deleted: true });
                }
            });
        });
    }

    // Method untuk mendapatkan statistik komisi kolektor
    async getCommissionStats(startDate = null, endDate = null) {
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT 
                    c.id as collector_id,
                    c.name as collector_name,
                    COUNT(p.id) as payment_count,
                    SUM(p.amount) as total_collected,
                    SUM(p.commission_amount) as total_commission,
                    AVG(p.commission_amount) as avg_commission,
                    MAX(p.payment_date) as last_payment_date
                FROM collectors c
                LEFT JOIN payments p ON c.id = p.collector_id AND p.payment_type = 'collector'
            `;

            const params = [];
            if (startDate && endDate) {
                sql += ' WHERE DATE(p.payment_date) BETWEEN ? AND ?';
                params.push(startDate, endDate);
            }

            sql += ' GROUP BY c.id, c.name ORDER BY total_commission DESC';

            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    // Hitung total komisi dari expenses
                    const expenseSql = `
                        SELECT SUM(amount) as total_commission_expenses
                        FROM expenses 
                        WHERE category = 'Operasional' AND description LIKE 'Komisi Kolektor%'
                    `;

                    if (startDate && endDate) {
                        expenseSql += ' AND DATE(expense_date) BETWEEN ? AND ?';
                        params.push(startDate, endDate);
                    }

                    this.db.get(expenseSql, params.slice(params.length - 2), (err, expenseRow) => {
                        if (err) {
                            reject(err);
                        } else {
                            resolve({
                                collectors: rows,
                                totalCommissionExpenses: expenseRow ? expenseRow.total_commission_expenses || 0 : 0,
                                totalCommissionFromPayments: rows.reduce((sum, row) => sum + (row.total_commission || 0), 0)
                            });
                        }
                    });
                }
            });
        });
    }

    async getCollectors() {
        return new Promise((resolve, reject) => {
            if (!this.db) return reject(new Error('Database not initialized'));
            this.db.all('SELECT id, name, phone, commission_rate FROM collectors WHERE status = "active" ORDER BY name', [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    // Method untuk mendapatkan kolektor dengan pending amounts (untuk remittance)
    async getCollectorsWithPendingAmounts() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    c.id,
                    c.name,
                    c.phone,
                    c.commission_rate,
                    COALESCE(SUM(p.amount - p.commission_amount), 0) as pending_amount,
                    COUNT(p.id) as pending_payments_count
                FROM collectors c
                LEFT JOIN payments p ON c.id = p.collector_id 
                    AND p.payment_type = 'collector'
                    AND p.remittance_status IS NULL
                WHERE c.status = 'active'
                GROUP BY c.id, c.name, c.phone, c.commission_rate
                ORDER BY c.name
            `;

            this.db.all(sql, [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });
    }

    // Method untuk mendapatkan riwayat komisi (expenses) sebagai remittances
    async getCommissionExpenses() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    e.id,
                    e.description,
                    e.amount,
                    e.expense_date as received_at,
                    e.payment_method,
                    e.notes,
                    SUBSTR(e.description, 18) as collector_name
                FROM expenses e
                WHERE e.category = 'Operasional' 
                AND e.description LIKE 'Komisi Kolektor%'
                ORDER BY e.expense_date DESC
                LIMIT 20
            `;

            this.db.all(sql, [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });
    }

    // Method untuk mencatat remittance (update status di payments)
    async recordCollectorRemittance(remittanceData) {
        const { collector_id, amount, payment_method, notes, remittance_date } = remittanceData;

        return await dbService.dbTransaction(async (db) => {
            // Update payments dengan remittance_status = 'remitted'
            const updateSql = `
                UPDATE payments 
                SET remittance_status = 'remitted', 
                    remittance_date = ?,
                    remittance_notes = ?
                WHERE collector_id = ? 
                AND payment_type = 'collector'
                AND remittance_status IS NULL
            `;

            // Update semua payment yang belum di-remit
            const result = await db.run(updateSql, [remittance_date, notes, collector_id]);

            return {
                success: true,
                updatedPayments: result.changes,
                ...remittanceData
            };
        });
    }

    async getPaymentTransactions(invoiceId = null) {
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT pgt.*, i.invoice_number, c.name as customer_name
                FROM payment_gateway_transactions pgt
                JOIN invoices i ON pgt.invoice_id = i.id
                JOIN customers c ON i.customer_id = c.id
            `;

            const params = [];
            if (invoiceId) {
                sql += ' WHERE pgt.invoice_id = ?';
                params.push(invoiceId);
            }

            sql += ' ORDER BY pgt.created_at DESC';

            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async getGatewayStatus() {
        return this.paymentGateway.getGatewayStatus();
    }

    // Send payment success notification
    async sendPaymentSuccessNotification(customer, invoice, customAmount = null) {
        try {
            logger.info(`[NOTIFICATION] Sending payment success notification to ${customer.phone} for invoice ${invoice.invoice_number}`);

            // --- SEND PUSH NOTIFICATION TO CUSTOMER ---
            try {
                const userNotificationService = require('../services/userNotificationService');
                const monthNames = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
                const dueDate = new Date(invoice.due_date);
                const monthName = monthNames[dueDate.getMonth()];
                
                userNotificationService.sendSystemNotification(
                     customer.id,
                     'Customer',
                     'system_payment_success',
                     { name: customer.name, month: monthName }
                );

                // --- SEND PUSH NOTIFICATION TO COLLECTOR (if any) ---
                if (invoice.collected_by_collector_id || customer.collector_id) {
                    const collectorId = invoice.collected_by_collector_id || customer.collector_id;
                    userNotificationService.sendSystemNotification(
                        collectorId,
                        'Kolektor',
                        'system_collector_commission',
                        { name: customer.name }
                    );
                }
            } catch (pushErr) {
                logger.error(`[BILLING] Push notification failed: ${pushErr.message}`);
            }

            // --- SEND WHATSAPP NOTIFICATION ---
            const whatsappNotifications = require('./whatsapp-notifications');

            // Cek apakah template diaktifkan di pengaturan WhatsApp
            if (!whatsappNotifications.isTemplateEnabled('payment_received')) {
                logger.info('[NOTIFICATION] payment_received notification template is disabled, skipping WhatsApp message.');
                return false;
            }

            // Cari ID pembayaran terbaru untuk invoice ini dari database SQLite
            let paymentId = null;
            try {
                const latestPayment = await new Promise((resolve, reject) => {
                    this.db.get('SELECT id FROM payments WHERE invoice_id = ? ORDER BY id DESC LIMIT 1', [invoice.id], (err, row) => {
                        if (err) reject(err);
                        else resolve(row);
                    });
                });
                if (latestPayment) {
                    paymentId = latestPayment.id;
                }
            } catch (dbErr) {
                logger.error('[NOTIFICATION] Failed to query latest payment from database:', dbErr);
            }

            if (paymentId) {
                logger.info(`[NOTIFICATION] Triggering central payment received notification template for payment ID: ${paymentId}`);
                const result = await whatsappNotifications.sendPaymentReceivedNotification(paymentId);
                return result.success;
            } else {
                logger.warn(`[NOTIFICATION] No payment record found in database for invoice ${invoice.id}, falling back to dynamic template variable compilation`);
                const packageData = await this.getPackageById(invoice.package_id);
                
                const data = {
                    customer_name: customer.name,
                    invoice_number: invoice.invoice_number,
                    billing_month: new Date(invoice.due_date).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' }),
                    amount: whatsappNotifications.formatCurrency(customAmount || invoice.amount),
                    payment_method: invoice.payment_method || 'Online Payment',
                    payment_date: whatsappNotifications.formatDate(new Date()),
                    reference_number: invoice.payment_token || 'N/A'
                };

                const message = whatsappNotifications.replaceTemplateVariables(
                    whatsappNotifications.templates.payment_received.template,
                    data
                );

                const imagePath = whatsappNotifications.getInvoiceImagePath(packageData);
                const result = await whatsappNotifications.sendNotification(customer.phone, message, { imagePath });
                return result.success;
            }
        } catch (error) {
            logger.error(`[NOTIFICATION] Error sending payment success notification to ${customer.phone}:`, error);
            return false;
        }
    }
    
    // ==========================================
    // POLES (TIANG) MANAGEMENT
    // ==========================================

    async createPole(poleData) {
        return new Promise((resolve, reject) => {
            const { pole_code, pole_type, height, status, installation_date, latitude, longitude, notes } = poleData;
            const sql = `INSERT INTO poles (pole_code, pole_type, height, status, installation_date, latitude, longitude, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
            
            this.db.run(sql, [pole_code, pole_type, height, status || 'active', installation_date, latitude, longitude, notes], function (err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id: this.lastID, ...poleData });
                }
            });
        });
    }

    async getPoles() {
        return new Promise((resolve, reject) => {
            const sql = `SELECT * FROM poles ORDER BY created_at DESC`;
            this.db.all(sql, [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });
    }

    async getPoleById(id) {
        return new Promise((resolve, reject) => {
            const sql = `SELECT * FROM poles WHERE id = ?`;
            this.db.get(sql, [id], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row || null);
                }
            });
        });
    }

    async updatePole(id, poleData) {
        return new Promise((resolve, reject) => {
            const { pole_code, pole_type, height, status, installation_date, latitude, longitude, notes } = poleData;
            const sql = `UPDATE poles SET pole_code = ?, pole_type = ?, height = ?, status = ?, installation_date = ?, latitude = ?, longitude = ?, notes = ? WHERE id = ?`;
            
            this.db.run(sql, [pole_code, pole_type, height, status, installation_date, latitude, longitude, notes, id], function (err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id, changes: this.changes, ...poleData });
                }
            });
        });
    }

    async deletePole(id) {
        return new Promise((resolve, reject) => {
            const sql = `DELETE FROM poles WHERE id = ?`;
            this.db.run(sql, [id], function (err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id, deleted: true, changes: this.changes });
                }
            });
        });
    }

    async logPPPoEDown(pppoeUsername) {
        const customer = await this.getCustomerByPPPoE(pppoeUsername);
        const customerId = customer ? customer.id : null;

        return await dbService.dbTransaction(async (db) => {
            if (customerId) {
                await db.run('UPDATE customers SET is_online = 0 WHERE id = ?', [customerId]);
            }

            await db.run(
                `INSERT INTO downtime_logs (customer_id, username, disconnect_time) VALUES (?, ?, (datetime('now', '+7 hours')))`,
                [customerId, pppoeUsername]
            );
            
            return { success: true };
        });
    }

    async logPPPoEUp(pppoeUsername) {
        const customer = await this.getCustomerByPPPoE(pppoeUsername);
        const customerId = customer ? customer.id : null;

        return await dbService.dbTransaction(async (db) => {
            if (customerId) {
                await db.run(`UPDATE customers SET is_online = 1, last_seen = (datetime('now', '+7 hours')) WHERE id = ?`, [customerId]);
            }

            const findSql = `
                SELECT id, disconnect_time FROM downtime_logs 
                WHERE username = ? AND reconnect_time IS NULL 
                ORDER BY id DESC LIMIT 1
            `;

            const row = await db.get(findSql, [pppoeUsername]);
            if (row) {
                const disconnectTime = new Date(row.disconnect_time);
                const reconnectTime = new Date();
                const diffMs = reconnectTime - disconnectTime;
                const durationMinutes = Math.floor(diffMs / 60000);

                await db.run(
                    `UPDATE downtime_logs SET reconnect_time = (datetime('now', '+7 hours')), duration_minutes = ? WHERE id = ?`,
                    [durationMinutes, row.id]
                );
            }
            
            return { success: true };
        });
    }

    async getDowntimeLogsByCustomer(identifier) {
        return new Promise(async (resolve, reject) => {
            try {
                // Try phone, then ID, then username
                let customer = await this.getCustomerByPhone(identifier);
                if (!customer) {
                    customer = await this.getCustomerById(identifier);
                }
                if (!customer) {
                    customer = await this.getCustomerByPPPoE(identifier);
                }
                
                if (!customer) return resolve([]);

                const sql = `
                    SELECT * FROM downtime_logs 
                    WHERE username = ? OR customer_id = ? 
                    ORDER BY disconnect_time DESC
                `;
                this.db.all(sql, [customer.pppoe_username, customer.id], (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    async getFrequentlyDisconnectedCustomers(limit = 5) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    d.username, 
                    c.name, 
                    c.phone,
                    c.is_online,
                    COUNT(d.id) as disconnect_count 
                FROM downtime_logs d
                LEFT JOIN customers c ON d.username = c.pppoe_username OR d.customer_id = c.id
                WHERE d.disconnect_time >= date('now', '-30 days')
                GROUP BY d.username, d.customer_id
                ORDER BY disconnect_count DESC
                LIMIT ?
            `;
            this.db.all(sql, [limit], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    // Close database connection
    close() {
        if (this.db) {
            this.db.close((err) => {
                if (err) {
                    console.error('Error closing billing database:', err);
                } else {
                    console.log('Billing database connection closed');
                }
            });
        }
    }

    // --- CHATBOT MONITORING METHODS ---

    async logChatbotMessage(customerId, phone, sender, message) {
        return new Promise((resolve, reject) => {
            const sql = `INSERT INTO chatbot_logs (customer_id, phone, sender, message) VALUES (?, ?, ?, ?)`;
            this.db.run(sql, [customerId || null, phone || null, sender, message], function(err) {
                if (err) {
                    console.error('❌ Error logging chatbot message:', err.message);
                    reject(err);
                } else {
                    resolve({ id: this.lastID });
                }
            });
        });
    }

    async setBotStatus(customerId, status) {
        return new Promise((resolve, reject) => {
            const botStatus = status ? 1 : 0;
            const sql = `UPDATE customers SET bot_status = ? WHERE id = ?`;
            this.db.run(sql, [botStatus, customerId], function(err) {
                if (err) reject(err);
                else resolve({ customer_id: customerId, bot_status: botStatus, changes: this.changes });
            });
        });
    }

    async getChatbotLogs(customerId, limit = 50) {
        return new Promise((resolve, reject) => {
            const sql = `SELECT * FROM chatbot_logs WHERE customer_id = ? ORDER BY created_at DESC LIMIT ?`;
            this.db.all(sql, [customerId, limit], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    async getRecentChatSessions() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    c.id as customer_id, 
                    c.name, 
                    c.phone, 
                    c.bot_status,
                    MAX(cl.created_at) as last_message_at,
                    (SELECT message FROM chatbot_logs WHERE customer_id = c.id ORDER BY created_at DESC LIMIT 1) as last_message
                FROM customers c
                JOIN chatbot_logs cl ON c.id = cl.customer_id
                GROUP BY c.id
                ORDER BY last_message_at DESC
            `;
            this.db.all(sql, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    // --- PAYMENT CONFIRMATION METHODS ---

    async createPaymentConfirmation(data) {
        return new Promise((resolve, reject) => {
            const { invoice_id, customer_id, payment_method, collector_id, amount_paid, payment_date, bank_name, proof_image, notes } = data;
            const sql = `
                INSERT INTO payment_confirmations (
                    invoice_id, customer_id, payment_method, collector_id, amount_paid, 
                    payment_date, bank_name, proof_image, notes, status
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
            `;
            this.db.run(sql, [
                invoice_id, customer_id, payment_method, collector_id || null, amount_paid,
                payment_date, bank_name || null, proof_image || null, notes || ''
            ], function(err) {
                if (err) reject(err);
                else resolve({ id: this.lastID, ...data });
            });
        });
    }

    async getPaymentConfirmations(filters = {}) {
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT pc.*, i.invoice_number, c.name as customer_name, c.username as customer_username,
                       coll.name as collector_name
                FROM payment_confirmations pc
                JOIN invoices i ON pc.invoice_id = i.id
                JOIN customers c ON pc.customer_id = c.id
                LEFT JOIN collectors coll ON pc.collector_id = coll.id
                WHERE 1=1
            `;
            const params = [];
            
            if (filters.status) {
                sql += ` AND pc.status = ?`;
                params.push(filters.status);
            }
            
            if (filters.customer_id) {
                sql += ` AND pc.customer_id = ?`;
                params.push(filters.customer_id);
            }

            sql += ` ORDER BY pc.created_at DESC`;

            this.db.all(sql, params, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    async getPaymentConfirmationById(id) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT pc.*, i.invoice_number, i.amount as invoice_amount, 
                       c.name as customer_name, c.username as customer_username,
                       coll.name as collector_name
                FROM payment_confirmations pc
                JOIN invoices i ON pc.invoice_id = i.id
                JOIN customers c ON pc.customer_id = c.id
                LEFT JOIN collectors coll ON pc.collector_id = coll.id
                WHERE pc.id = ?
            `;
            this.db.get(sql, [id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
    }

    async approvePaymentConfirmation(confirmationId, adminId) {
        const { dbTransaction } = require('../services/dbService');
        
        return dbTransaction(async (db) => {
            // 1. Get Confirmation Data
            const pc = await db.get('SELECT * FROM payment_confirmations WHERE id = ?', [confirmationId]);
            if (!pc) throw new Error('Konfirmasi tidak ditemukan');
            if (pc.status !== 'pending') throw new Error('Konfirmasi sudah diproses');

            // 2. Process payment via Waterfall
            await this.processWaterfallPayment({
                customerId: pc.customer_id,
                amount: pc.amount_paid,
                paymentMethod: pc.payment_method === 'collector' ? 'Collector' : 'Transfer Bank',
                collectorId: pc.payment_method === 'collector' ? pc.collector_id : null,
                notes: `Approved confirmation: ${pc.notes || ''}`,
                adminName: adminId || 'Admin',
                adminId: adminId || null,
                referenceNumber: pc.bank_name || null,
                proofImage: pc.proof_image || null
            });

            // 3. Update Confirmation Status
            await db.run(`UPDATE payment_confirmations SET status = 'approved', updated_at = (datetime('now', '+7 hours')) WHERE id = ?`, [confirmationId]);

            return { success: true };
        });
    }

    async rejectPaymentConfirmation(id, adminNotes) {
        return new Promise((resolve, reject) => {
            const sql = `UPDATE payment_confirmations SET status = 'rejected', admin_notes = ?, updated_at = (datetime('now', '+7 hours')) WHERE id = ?`;
            this.db.run(sql, [adminNotes, id], function(err) {
                if (err) reject(err);
                else resolve({ success: true, changes: this.changes });
            });
        });
    }
}

// Create singleton instance
const billingManager = new BillingManager();

// Standalone exports for destructuring
async function getRouters() {
    return dbService.dbAll(`SELECT * FROM routers WHERE is_active = 1 ORDER BY name ASC`);
}

module.exports = billingManager;
module.exports.getRouters = getRouters;