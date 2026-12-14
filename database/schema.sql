-- MediaTech Digital Billing - Master Schema V2.2 (Consolidated)
-- Last Updated: 2026-05-06
-- Focus: Universal compatibility for fresh installs and manual updates.

PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

-- ==========================================
-- 1. AUTHENTICATION & SYSTEM
-- ==========================================

CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'admin',
    name TEXT NOT NULL,
    phone_number TEXT,
    email TEXT,
    push_subscription TEXT,
    is_two_factor_enabled BOOLEAN DEFAULT 0,
    two_factor_secret TEXT,
    is_active BOOLEAN DEFAULT 1,
    base_salary DECIMAL(15,2) DEFAULT 0,
    last_login DATETIME,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS admins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    name TEXT,
    password TEXT NOT NULL,
    phone_number TEXT,
    role TEXT DEFAULT 'admin',
    is_active INTEGER DEFAULT 1,
    permissions TEXT DEFAULT '{}',
    two_factor_secret TEXT,
    is_two_factor_enabled BOOLEAN DEFAULT 0,
    wa_otp_code TEXT,
    wa_otp_expires DATETIME,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    push_subscription TEXT,
    fcm_token TEXT
);

CREATE TABLE IF NOT EXISTS telegram_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_user_id TEXT UNIQUE NOT NULL,
    username TEXT,
    name TEXT NOT NULL,
    linked_role TEXT NOT NULL DEFAULT 'admin',
    linked_user_id INTEGER,
    linked_username TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    notes TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS web_settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    app_name TEXT DEFAULT 'MediaTech Digital V2',
    company_name TEXT DEFAULT 'MediaTech Digital',
    alamat TEXT,
    logo_url TEXT DEFAULT '',
    phone_contact TEXT DEFAULT '',
    email_contact TEXT DEFAULT '',
    timezone TEXT DEFAULT 'Asia/Jakarta',
    currency TEXT DEFAULT 'IDR',
    active_theme TEXT DEFAULT 'modern',
    hero_title TEXT DEFAULT 'High Speed Fiber Internet',
    hero_subtitle TEXT DEFAULT 'Nikmati koneksi internet tercepat dan stabil untuk keluarga dan bisnis Anda.',
    about_us TEXT DEFAULT 'Kami adalah penyedia layanan internet terpercaya dengan jangkauan luas.',
    contact_address TEXT DEFAULT '',
    hero_banner_url TEXT DEFAULT '',
    contact_wa TEXT,
    is_bot_active INTEGER DEFAULT 1,
    ai_sop_prompt TEXT DEFAULT "Kamu adalah 'Mita', Asisten AI Customer Service MediaTech Digital. Jawablah komplain dengan sopan dan ringkas.",
    push_on_new_invoice INTEGER DEFAULT 1,
    push_on_payment_success INTEGER DEFAULT 1,
    push_on_ticket_update INTEGER DEFAULT 1,
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS app_settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT UNIQUE NOT NULL,
    value TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    executed_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS telegram_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_user_id TEXT UNIQUE NOT NULL,
    auth_status TEXT DEFAULT 'unauthorized',
    admin_id INTEGER,
    customer_id INTEGER,
    technician_id INTEGER,
    otp_code TEXT,
    otp_expires_at DATETIME,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE SET NULL,
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL,
    FOREIGN KEY (technician_id) REFERENCES technicians(id) ON DELETE SET NULL
);

-- ==========================================
-- 2. INFRASTRUCTURE & NETWORK
-- ==========================================

CREATE TABLE IF NOT EXISTS routers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    ip_address TEXT NOT NULL,
    api_port INTEGER DEFAULT 8728,
    username TEXT NOT NULL,
    password TEXT NOT NULL,
    description TEXT,
    is_active BOOLEAN DEFAULT 1,
    auth_mode TEXT DEFAULT 'mikrotik',
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS mikrotik_users_cache (
    name TEXT PRIMARY KEY,
    password TEXT,
    profile TEXT,
    comment TEXT,
    active INTEGER DEFAULT 0,
    uptime TEXT,
    last_logged_out TEXT,
    remote_address TEXT,
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS hotspot_users_cache (
    name TEXT PRIMARY KEY,
    password TEXT,
    profile TEXT,
    comment TEXT,
    active INTEGER DEFAULT 0,
    uptime TEXT,
    bytes_in TEXT,
    bytes_out TEXT,
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS olts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    ip_address TEXT NOT NULL,
    web_port INTEGER DEFAULT 80,
    snmp_port INTEGER DEFAULT 161,
    snmp_community TEXT DEFAULT 'public',
    username TEXT NOT NULL,
    password TEXT NOT NULL,
    brand TEXT,
    description TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS olt_onus (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    olt_id INTEGER NOT NULL,
    onu_index TEXT NOT NULL,
    onu_id INTEGER,
    name TEXT,
    sn TEXT,
    tx_power TEXT,
    rx_power TEXT,
    status TEXT,
    custom_name TEXT,
    customer_id INTEGER,
    last_updated DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (olt_id) REFERENCES olts(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS olt_port_aliases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    olt_id INTEGER NOT NULL,
    port_index TEXT NOT NULL,
    alias TEXT NOT NULL,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (olt_id) REFERENCES olts(id) ON DELETE CASCADE,
    UNIQUE(olt_id, port_index)
);

CREATE TABLE IF NOT EXISTS odps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name VARCHAR(100) NOT NULL UNIQUE,
    code VARCHAR(50) NOT NULL UNIQUE,
    latitude DECIMAL(10,8) NOT NULL,
    longitude DECIMAL(11,8) NOT NULL,
    address TEXT,
    capacity INTEGER DEFAULT 64,
    used_ports INTEGER DEFAULT 0,
    status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'inactive')),
    installation_date DATE,
    is_pole INTEGER DEFAULT 0,
    parent_odp_id INTEGER,
    notes TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS odp_connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_odp_id INTEGER NOT NULL,
    to_odp_id INTEGER NOT NULL,
    connection_type VARCHAR(50) DEFAULT 'fiber' CHECK (connection_type IN ('fiber', 'copper', 'wireless', 'microwave')),
    cable_length DECIMAL(8,2),
    cable_capacity VARCHAR(20) DEFAULT '1G' CHECK (cable_capacity IN ('100M', '1G', '10G', '100G')),
    status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'inactive', 'damaged')),
    installation_date DATE,
    polyline_geojson TEXT,
    notes TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (from_odp_id) REFERENCES odps(id) ON DELETE CASCADE,
    FOREIGN KEY (to_odp_id) REFERENCES odps(id) ON DELETE CASCADE,
    UNIQUE(from_odp_id, to_odp_id)
);

CREATE TABLE IF NOT EXISTS cable_routes (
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
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
    FOREIGN KEY (odp_id) REFERENCES odps(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS onu_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name VARCHAR(100) NOT NULL,
    serial_number VARCHAR(100) UNIQUE,
    mac_address VARCHAR(17),
    ip_address VARCHAR(15),
    status VARCHAR(20) DEFAULT 'online' CHECK (status IN ('online', 'offline', 'maintenance')),
    latitude DECIMAL(10,8),
    longitude DECIMAL(11,8),
    customer_id INTEGER,
    odp_id INTEGER,
    ssid VARCHAR(50),
    password VARCHAR(100),
    model VARCHAR(100),
    firmware_version VARCHAR(50),
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL,
    FOREIGN KEY (odp_id) REFERENCES odps(id) ON DELETE SET NULL
);

-- ==========================================
-- 3. PRODUCTS & PACKAGES
-- ==========================================

CREATE TABLE IF NOT EXISTS packages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    router_id INTEGER,
    name TEXT NOT NULL,
    speed TEXT NOT NULL,
    price DECIMAL(15,2) NOT NULL,
    tax_rate DECIMAL(5,2) DEFAULT 11.00,
    description TEXT,
    pppoe_profile TEXT DEFAULT 'default',
    image_filename TEXT,
    is_active BOOLEAN DEFAULT 1,
    is_public BOOLEAN DEFAULT 1,
    show_on_customer BOOLEAN DEFAULT 1,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS package_mutations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL,
    old_package_id INTEGER,
    new_package_id INTEGER NOT NULL,
    old_package_name TEXT,
    new_package_name TEXT,
    old_price DECIMAL(10,2),
    new_price DECIMAL(10,2),
    mutation_type TEXT NOT NULL DEFAULT 'change',
    reason TEXT,
    effective_date DATE NOT NULL,
    created_by TEXT NOT NULL DEFAULT 'admin',
    mikrotik_updated INTEGER DEFAULT 0,
    notes TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
    FOREIGN KEY (old_package_id) REFERENCES packages(id) ON DELETE SET NULL,
    FOREIGN KEY (new_package_id) REFERENCES packages(id) ON DELETE RESTRICT
);

-- ==========================================
-- 4. CUSTOMERS & BILLING
-- ==========================================

CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    router_id INTEGER,
    package_id INTEGER,
    username TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    phone TEXT UNIQUE NOT NULL,
    email TEXT,
    password TEXT,
    address TEXT,
    latitude DECIMAL(10,8),
    longitude DECIMAL(11,8),
    pppoe_username TEXT,
    pppoe_password TEXT,
    pppoe_profile TEXT,
    status TEXT DEFAULT 'active',
    join_date DATETIME DEFAULT (datetime('now', '+7 hours')),
    billing_day INTEGER DEFAULT 15,
    is_free INTEGER DEFAULT 0,
    auto_suspension BOOLEAN DEFAULT 1,
    registration_source TEXT DEFAULT 'manual',
    -- Connection Details
    odp_id INTEGER,
    onu_id INTEGER,
    pon_id INTEGER,
    olt_id INTEGER,
    onu_index INTEGER,
    onu_sn TEXT,
    coverage_area_id INTEGER,
    -- Meta/Auth
    otp_code TEXT,
    otp_expires_at DATETIME,
    is_verified BOOLEAN DEFAULT 0,
    wallet_balance DECIMAL(10,2) DEFAULT 0,
    bot_status BOOLEAN DEFAULT 1,
    ktp_filename TEXT,
    google_id TEXT,
    avatar_url TEXT,
    push_subscription TEXT,
    fcm_token TEXT,
    last_seen DATETIME,
    is_online BOOLEAN DEFAULT 0,
    whatsapp_lid TEXT,
    created_by_technician_id INTEGER,
    FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE SET NULL,
    FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER,
    package_id INTEGER,
    invoice_number TEXT UNIQUE NOT NULL,
    month INTEGER,
    year INTEGER,
    amount DECIMAL(15,2) NOT NULL,
    base_amount DECIMAL(15,2),
    tax_rate DECIMAL(5,2),
    discount INTEGER DEFAULT 0,
    discount_note TEXT,
    due_date DATE NOT NULL,
    status TEXT DEFAULT 'unpaid',
    payment_date DATETIME,
    payment_method TEXT,
    amount_paid DECIMAL(15,2) DEFAULT 0,
    payment_proof TEXT,
    proof_of_payment TEXT,
    confirmed_by INTEGER,
    collector_id INTEGER,
    invoice_type TEXT DEFAULT 'auto',
    non_customer_name TEXT,
    description TEXT,
    unique_code INTEGER DEFAULT 0,
    notes TEXT,
    package_name TEXT,
    cashier_id INTEGER,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
    FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE SET NULL,
    FOREIGN KEY (cashier_id) REFERENCES cashiers(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id INTEGER NOT NULL,
    amount DECIMAL(15,2) NOT NULL,
    payment_date DATETIME DEFAULT (datetime('now', '+7 hours')),
    payment_method TEXT NOT NULL,
    payment_type TEXT DEFAULT 'direct' CHECK(payment_type IN ('direct', 'collector', 'online', 'manual')),
    collector_id INTEGER,
    commission_amount DECIMAL(15,2) DEFAULT 0,
    reference_number TEXT,
    notes TEXT,
    remittance_status TEXT DEFAULT 'pending' CHECK(remittance_status IN ('pending', 'remitted', 'cancelled')),
    remittance_date DATETIME,
    remittance_notes TEXT,
    FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS voucher_purchases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_name TEXT NOT NULL,
    customer_phone TEXT NOT NULL,
    amount INTEGER NOT NULL,
    description TEXT,
    type TEXT NOT NULL DEFAULT 'voucher',
    voucher_package TEXT NOT NULL,
    voucher_quantity INTEGER NOT NULL DEFAULT 1,
    voucher_profile TEXT NOT NULL,
    voucher_data TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed', 'cancelled')),
    payment_gateway TEXT,
    payment_transaction_id TEXT,
    payment_url TEXT,
    invoice_id TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    completed_at DATETIME,
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

-- ==========================================
-- 5. FINANCE & TRANSACTIONS
-- ==========================================

CREATE TABLE IF NOT EXISTS finance_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'bank',
    account_number TEXT,
    current_balance DECIMAL(15,2) DEFAULT 0,
    category TEXT DEFAULT 'asset',
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id INTEGER,
    income_id INTEGER,
    expense_id INTEGER,
    customer_id INTEGER,
    payment_id INTEGER,
    type TEXT NOT NULL CHECK (type IN ('Income', 'Expense', 'Other')),
    category TEXT NOT NULL,
    amount DECIMAL(15,2) NOT NULL,
    payment_method TEXT NOT NULL,
    collector_id INTEGER,
    admin_id INTEGER,
    status TEXT DEFAULT 'Verified' CHECK (status IN ('Pending Setoran', 'Verified')),
    notes TEXT,
    timestamp DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE SET NULL
);

-- ==========================================
-- 6. MONITORING & USAGE
-- ==========================================

CREATE TABLE IF NOT EXISTS customer_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL,
    year INTEGER NOT NULL,
    month INTEGER NOT NULL,
    download_mb REAL DEFAULT 0,
    upload_mb REAL DEFAULT 0,
    last_session_bytes_down BIGINT DEFAULT 0,
    last_session_bytes_up BIGINT DEFAULT 0,
    last_updated DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
    UNIQUE(customer_id, year, month)
);

CREATE TABLE IF NOT EXISTS monthly_summary (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    year INTEGER NOT NULL,
    month INTEGER NOT NULL,
    total_customers INTEGER DEFAULT 0,
    active_customers INTEGER DEFAULT 0,
    monthly_invoices INTEGER DEFAULT 0,
    voucher_invoices INTEGER DEFAULT 0,
    paid_monthly_invoices INTEGER DEFAULT 0,
    paid_voucher_invoices INTEGER DEFAULT 0,
    unpaid_monthly_invoices INTEGER DEFAULT 0,
    unpaid_voucher_invoices INTEGER DEFAULT 0,
    monthly_revenue DECIMAL(15,2) DEFAULT 0,
    voucher_revenue DECIMAL(15,2) DEFAULT 0,
    monthly_unpaid DECIMAL(15,2) DEFAULT 0,
    voucher_unpaid DECIMAL(15,2) DEFAULT 0,
    total_revenue DECIMAL(15,2) DEFAULT 0,
    total_unpaid DECIMAL(15,2) DEFAULT 0,
    notes TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    UNIQUE(year, month)
);

-- ==========================================
-- 7. STAFF & AGENTS
-- ==========================================

CREATE TABLE IF NOT EXISTS technicians (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT UNIQUE NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('technician', 'field_officer', 'collector')),
    email TEXT,
    username TEXT,
    password TEXT,
    notes TEXT,
    is_active INTEGER DEFAULT 1,
    area_coverage TEXT,
    whatsapp_group_id TEXT,
    join_date DATETIME DEFAULT (datetime('now', '+7 hours')),
    base_salary DECIMAL DEFAULT 0,
    push_subscription TEXT,
    fcm_token TEXT,
    last_login DATETIME,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS installation_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_number TEXT UNIQUE NOT NULL,
    customer_name TEXT NOT NULL,
    customer_phone TEXT NOT NULL,
    customer_address TEXT NOT NULL,
    package_id INTEGER,
    installation_date DATE,
    assigned_technician_id INTEGER,
    status TEXT DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'assigned', 'in_progress', 'completed', 'cancelled')),
    priority TEXT DEFAULT 'normal',
    notes TEXT,
    customer_latitude REAL,
    customer_longitude REAL,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (package_id) REFERENCES packages(id),
    FOREIGN KEY (assigned_technician_id) REFERENCES technicians(id)
);

CREATE TABLE IF NOT EXISTS agents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    phone TEXT UNIQUE NOT NULL,
    email TEXT,
    password TEXT NOT NULL,
    address TEXT,
    status TEXT DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'suspended')),
    commission_rate DECIMAL(5,2) DEFAULT 5.00,
    fcm_token TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

-- ==========================================
-- 8. VOUCHERS & ONLINE SETTINGS
-- ==========================================

CREATE TABLE IF NOT EXISTS voucher_pricing (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    package_name TEXT NOT NULL,
    customer_price DECIMAL(10,2) NOT NULL,
    agent_price DECIMAL(10,2) NOT NULL,
    commission_amount DECIMAL(10,2) NOT NULL,
    duration INTEGER DEFAULT 0,
    description TEXT,
    is_active BOOLEAN DEFAULT 1,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS voucher_online_settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    package_id TEXT NOT NULL UNIQUE,
    profile TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    duration INTEGER DEFAULT 24,
    duration_type TEXT DEFAULT 'hours',
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS whatsapp_templates (
    id TEXT PRIMARY KEY,
    title TEXT,
    template TEXT NOT NULL,
    enabled INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS push_templates (
    id TEXT PRIMARY KEY,
    title TEXT,
    body TEXT,
    is_active INTEGER DEFAULT 1,
    target_role TEXT DEFAULT 'Customer',
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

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
);

-- Essential Indexes
CREATE INDEX IF NOT EXISTS idx_customers_status ON customers(status);
CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
CREATE INDEX IF NOT EXISTS idx_payments_invoice ON payments(invoice_id);
CREATE INDEX IF NOT EXISTS idx_usage_lookup ON customer_usage(customer_id, year, month);
CREATE INDEX IF NOT EXISTS idx_voucher_purchases_invoice_id ON voucher_purchases(invoice_id);
CREATE INDEX IF NOT EXISTS idx_wallet_ledger_customer ON wallet_ledger(customer_id);

-- Essential Triggers
CREATE TRIGGER IF NOT EXISTS update_customers_updated_at AFTER UPDATE ON customers BEGIN UPDATE customers SET updated_at = (datetime('now', '+7 hours')) WHERE id = NEW.id; END;
CREATE TRIGGER IF NOT EXISTS update_invoices_updated_at AFTER UPDATE ON invoices BEGIN UPDATE invoices SET updated_at = (datetime('now', '+7 hours')) WHERE id = NEW.id; END;
CREATE TRIGGER IF NOT EXISTS update_technicians_updated_at AFTER UPDATE ON technicians BEGIN UPDATE technicians SET updated_at = (datetime('now', '+7 hours')) WHERE id = NEW.id; END;
