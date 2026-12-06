-- Migration: Tabel Riwayat Mutasi Paket Pelanggan
-- Dibuat: 2026-04-19

CREATE TABLE IF NOT EXISTS package_mutations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL,
    old_package_id INTEGER,
    new_package_id INTEGER NOT NULL,
    old_package_name TEXT,
    new_package_name TEXT,
    old_price DECIMAL(10,2),
    new_price DECIMAL(10,2),
    mutation_type TEXT NOT NULL DEFAULT 'change', -- 'upgrade', 'downgrade', 'change'
    reason TEXT,
    effective_date DATE NOT NULL,
    created_by TEXT NOT NULL DEFAULT 'admin',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    mikrotik_updated INTEGER DEFAULT 0,
    notes TEXT,
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
    FOREIGN KEY (old_package_id) REFERENCES packages(id) ON DELETE SET NULL,
    FOREIGN KEY (new_package_id) REFERENCES packages(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_package_mutations_customer ON package_mutations(customer_id);
CREATE INDEX IF NOT EXISTS idx_package_mutations_date ON package_mutations(effective_date);
