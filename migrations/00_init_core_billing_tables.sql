-- Migration: Initialize Core Billing Tables
-- Date: 2026-01-18
-- Description: Create core tables for billing system (Auth, Packages, Customers, Invoices, Payments, Expenses)

-- Table: admins
CREATE TABLE IF NOT EXISTS admins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    phone_number TEXT,
    two_factor_secret TEXT,
    is_two_factor_enabled BOOLEAN DEFAULT 0,
    wa_otp_code TEXT,
    wa_otp_expires DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    push_subscription TEXT
);

-- Table: users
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
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Table: web_settings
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
    ai_sop_prompt TEXT DEFAULT "Kamu adalah 'Mita', Asisten AI Customer Service MediaTech Digital. Jawablah komplain dengan sopan dan ringkas. Dilarang memberikan harga di luar sistem.",
    push_on_new_invoice INTEGER DEFAULT 1,
    push_on_payment_success INTEGER DEFAULT 1,
    push_on_ticket_update INTEGER DEFAULT 1,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Default Admin Seed (Password: admin123)
INSERT OR IGNORE INTO admins (username, password, phone_number)
VALUES ('admin', '$2b$10$rQZ8K9mXvN3pL2sT1uY6eO7wE4rF5gH8iJ9kL0mN1oP2qR3sT4uV5wX6yZ7a', '081234567890');

-- Default Web Settings
INSERT OR IGNORE INTO web_settings (id, app_name, company_name, timezone, currency)
VALUES (1, 'MediaTech Digital V2', 'MediaTech Digital', 'Asia/Jakarta', 'IDR');

-- Table: packages
CREATE TABLE IF NOT EXISTS packages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    speed TEXT NOT NULL,
    price DECIMAL(10,2) NOT NULL,
    tax_rate DECIMAL(5,2) DEFAULT 11.00,
    description TEXT,
    pppoe_profile TEXT DEFAULT 'default',
    image_filename TEXT,
    is_active BOOLEAN DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Table: customers
CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    phone TEXT UNIQUE NOT NULL,
    whatsapp_lid TEXT UNIQUE,
    pppoe_username TEXT,
    email TEXT,
    address TEXT,
    latitude DECIMAL(10,8),
    longitude DECIMAL(11,8),
    package_id INTEGER,
    odp_id INTEGER,
    pppoe_profile TEXT,
    status TEXT DEFAULT 'active',
    auto_suspension BOOLEAN DEFAULT 1,
    billing_day INTEGER DEFAULT 15,
    join_date DATETIME DEFAULT CURRENT_TIMESTAMP,
    -- Cable connection fields
    cable_type TEXT,
    cable_length INTEGER,
    port_number INTEGER,
    cable_status TEXT DEFAULT 'connected',
    cable_notes TEXT,
    FOREIGN KEY (package_id) REFERENCES packages (id)
);

-- Table: invoices
CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL,
    package_id INTEGER NOT NULL,
    invoice_number TEXT UNIQUE NOT NULL,
    amount DECIMAL(10,2) NOT NULL,
    due_date DATE NOT NULL,
    status TEXT DEFAULT 'unpaid',
    payment_status TEXT DEFAULT 'pending',
    payment_date DATETIME,
    payment_method TEXT,
    payment_gateway TEXT,
    payment_token TEXT,
    payment_url TEXT,
    notes TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (customer_id) REFERENCES customers (id),
    FOREIGN KEY (package_id) REFERENCES packages (id)
);

-- Table: payments
CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id INTEGER NOT NULL,
    amount DECIMAL(10,2) NOT NULL,
    payment_date DATETIME DEFAULT CURRENT_TIMESTAMP,
    payment_method TEXT NOT NULL,
    reference_number TEXT,
    notes TEXT,
    FOREIGN KEY (invoice_id) REFERENCES invoices (id)
);

-- Table: payment_gateway_transactions
CREATE TABLE IF NOT EXISTS payment_gateway_transactions (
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
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (invoice_id) REFERENCES invoices (id)
);

-- Table: expenses
CREATE TABLE IF NOT EXISTS expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    description TEXT NOT NULL,
    amount REAL NOT NULL,
    category TEXT NOT NULL,
    expense_date DATE NOT NULL,
    payment_method TEXT,
    notes TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_customers_status ON customers(status);
CREATE INDEX IF NOT EXISTS idx_customers_package ON customers(package_id);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id);
CREATE INDEX IF NOT EXISTS idx_invoices_due_date ON invoices(due_date);
