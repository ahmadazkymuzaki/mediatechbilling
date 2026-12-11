-- Pemisahan data pembeli voucher hotspot publik dari pelanggan bulanan.
-- Hanya menambah tabel dan indeks. Tabel customers, invoices, dan voucher_purchases tidak diubah.
-- Aman dijalankan berulang kali. Rollback: scripts/rollback_voucher_separation.js

CREATE TABLE IF NOT EXISTS voucher_customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    whatsapp TEXT NOT NULL UNIQUE,           -- dinormalkan ke 62xxxxxxxxxx
    created_at DATETIME NOT NULL DEFAULT (datetime('now')),
    updated_at DATETIME NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS voucher_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    purchase_id INTEGER NOT NULL UNIQUE REFERENCES voucher_purchases(id) ON DELETE CASCADE,
    customer_id INTEGER NOT NULL REFERENCES voucher_customers(id),
    transaction_code TEXT NOT NULL UNIQUE,
    package_id TEXT,
    package_name TEXT,
    quantity INTEGER NOT NULL DEFAULT 1,
    amount INTEGER NOT NULL DEFAULT 0,       -- harga paket x jumlah
    admin_fee INTEGER,                       -- biaya admin yang dibayar pembeli
    total_amount INTEGER,                    -- total yang dibayar pembeli
    net_amount INTEGER,                      -- diterima merchant dari gateway
    gateway TEXT,
    payment_method TEXT,
    payment_url TEXT,
    payment_data TEXT,
    expires_at DATETIME,
    payment_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (payment_status IN ('pending','paid','failed','expired','cancelled')),
    issue_status TEXT NOT NULL DEFAULT 'waiting'
        CHECK (issue_status IN ('waiting','issued','partial','failed')),
    created_at DATETIME NOT NULL DEFAULT (datetime('now')),
    paid_at DATETIME,
    updated_at DATETIME NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS voucher_issued (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    transaction_id INTEGER NOT NULL REFERENCES voucher_transactions(id) ON DELETE CASCADE,
    customer_id INTEGER NOT NULL REFERENCES voucher_customers(id),
    mikrotik_username TEXT NOT NULL,
    mikrotik_password TEXT,
    package_id TEXT,
    package_name TEXT,
    price INTEGER NOT NULL DEFAULT 0,
    profile TEXT,
    validity_text TEXT,
    activated_at DATETIME,                   -- pertama kali terdeteksi dipakai
    expired_at DATETIME,                     -- pertama kali terdeteksi habis
    usage_status TEXT CHECK (usage_status IN ('unused','active','expired','cancelled')),  -- NULL = belum ada data MikroTik
    router_state TEXT,                       -- 'found' / 'missing'
    last_synced_at DATETIME,
    created_at DATETIME NOT NULL DEFAULT (datetime('now')),
    UNIQUE (transaction_id, mikrotik_username)
);

CREATE TABLE IF NOT EXISTS voucher_status_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    transaction_id INTEGER NOT NULL REFERENCES voucher_transactions(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    note TEXT,
    created_at DATETIME NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_voucher_tx_customer ON voucher_transactions(customer_id);
CREATE INDEX IF NOT EXISTS idx_voucher_tx_created ON voucher_transactions(created_at);
CREATE INDEX IF NOT EXISTS idx_voucher_tx_paid ON voucher_transactions(payment_status, paid_at);
CREATE INDEX IF NOT EXISTS idx_voucher_issued_customer ON voucher_issued(customer_id);
CREATE INDEX IF NOT EXISTS idx_voucher_issued_status ON voucher_issued(usage_status);
CREATE INDEX IF NOT EXISTS idx_voucher_issued_username ON voucher_issued(mikrotik_username);
CREATE INDEX IF NOT EXISTS idx_voucher_history_tx ON voucher_status_history(transaction_id);
