-- 1. Tabel Kategori Inventori
CREATE TABLE IF NOT EXISTS inventory_categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('unique', 'bulk', 'tool')),
    description TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

-- 2. Tabel Item / Barang Inventori
CREATE TABLE IF NOT EXISTS inventory_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    brand TEXT,
    model TEXT,
    price DECIMAL(15,2) DEFAULT 0,
    stock_quantity DECIMAL(10,2) DEFAULT 0,
    unit TEXT, -- e.g., 'pcs', 'meter', 'roll'
    serial_number TEXT UNIQUE,
    mac_address TEXT,
    status TEXT DEFAULT 'available' CHECK(status IN ('available', 'deployed', 'maintenance', 'lost', 'retired')),
    current_holder_type TEXT CHECK(current_holder_type IN ('warehouse', 'technician', 'customer', 'supplier')),
    current_holder_id INTEGER, -- Bisa ID teknisi atau ID customer tergantung current_holder_type
    purchase_date DATE,
    warranty_expiry_date DATE,
    vendor TEXT,
    notes TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (category_id) REFERENCES inventory_categories(id)
);

-- 3. Tabel Riwayat/Mutasi Aset
CREATE TABLE IF NOT EXISTS inventory_mutations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER NOT NULL,
    mutation_type TEXT NOT NULL CHECK(mutation_type IN ('stock_in', 'stock_out', 'assign_tech', 'assign_cust', 'return', 'status_change', 'audit')),
    quantity_change DECIMAL(10,2) DEFAULT 0,
    previous_holder_type TEXT,
    previous_holder_id INTEGER,
    new_holder_type TEXT,
    new_holder_id INTEGER,
    notes TEXT,
    performed_by INTEGER, -- admin_id
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (item_id) REFERENCES inventory_items(id),
    FOREIGN KEY (performed_by) REFERENCES users(id)
);

-- Seed Initial Categories
INSERT INTO inventory_categories (name, type, description) VALUES
('Modem ONT/ONU', 'unique', 'Modem fiber optik yang dipinjamkan ke pelanggan'),
('Router Wi-Fi', 'unique', 'Router tambahan untuk pelanggan'),
('Switch/Hub', 'unique', 'Perangkat jaringan pasif/aktif'),
('Kabel Drop Core FO', 'bulk', 'Kabel fiber optik luar ruangan (meteran/roll)'),
('Kabel Patch Cord', 'bulk', 'Kabel fiber optik dalam ruangan (pcs)'),
('Splicer', 'tool', 'Alat sambung fiber optik teknisi'),
('Kendaraan Operasional', 'tool', 'Motor/Mobil inventaris teknisi'),
('Material Pasif (ODP, Splitter, FastCon)', 'bulk', 'Material instalasi (pcs/box)');
