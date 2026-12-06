const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const dbPath = path.join(__dirname, '../data/billing.db');
const db = new sqlite3.Database(dbPath);

const createPaymentConfirmationsTable = `
CREATE TABLE IF NOT EXISTS payment_confirmations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id INTEGER NOT NULL,
    customer_id INTEGER NOT NULL,
    payment_method TEXT NOT NULL, -- 'transfer' or 'collector'
    collector_id INTEGER, -- Only if payment_method is 'collector'
    amount_paid DECIMAL(10,2) NOT NULL,
    payment_date DATE NOT NULL,
    bank_name TEXT, -- Source bank name if transfer
    proof_image TEXT, -- Filename of uploaded proof
    notes TEXT,
    status TEXT DEFAULT 'pending', -- 'pending', 'approved', 'rejected'
    admin_notes TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (invoice_id) REFERENCES invoices (id),
    FOREIGN KEY (customer_id) REFERENCES customers (id),
    FOREIGN KEY (collector_id) REFERENCES collectors (id)
);
`;

db.serialize(() => {
    db.run(createPaymentConfirmationsTable, (err) => {
        if (err) {
            console.error('Error creating payment_confirmations table:', err.message);
        } else {
            console.log('Successfully created/verified payment_confirmations table.');
        }
    });

    // Add indexes for performance
    db.run("CREATE INDEX IF NOT EXISTS idx_pc_status ON payment_confirmations(status)");
    db.run("CREATE INDEX IF NOT EXISTS idx_pc_invoice ON payment_confirmations(invoice_id)");
});

db.close();
