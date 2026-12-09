/** Skema tabel ACS (idempoten, non-destruktif: hanya CREATE ... IF NOT EXISTS). */
const dbService = require('../dbService');
let ready = null;

const STATEMENTS = [
`CREATE TABLE IF NOT EXISTS acs_device_cache (
    device_id TEXT PRIMARY KEY,
    serial_number TEXT, manufacturer TEXT, product_class TEXT, oui TEXT,
    software_version TEXT, hardware_version TEXT, model TEXT,
    pppoe_username TEXT, ip_address TEXT, rx_power REAL, ssid TEXT,
    tags TEXT, last_inform TEXT, registered TEXT,
    synced_at TEXT NOT NULL
)`,
`CREATE INDEX IF NOT EXISTS idx_acs_dev_serial ON acs_device_cache(serial_number)`,
`CREATE INDEX IF NOT EXISTS idx_acs_dev_pppoe ON acs_device_cache(pppoe_username)`,
`CREATE INDEX IF NOT EXISTS idx_acs_dev_inform ON acs_device_cache(last_inform)`,
`CREATE TABLE IF NOT EXISTS acs_customer_link (
    device_id TEXT PRIMARY KEY,
    customer_id INTEGER NOT NULL UNIQUE,
    source TEXT NOT NULL,
    linked_by TEXT,
    created_at TEXT DEFAULT (datetime('now','+7 hours'))
)`,
`CREATE TABLE IF NOT EXISTS acs_task_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    task_name TEXT NOT NULL,
    nbi_task_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    params_summary TEXT,
    error TEXT,
    actor TEXT, actor_role TEXT, ip TEXT,
    created_at TEXT DEFAULT (datetime('now','+7 hours')),
    updated_at TEXT DEFAULT (datetime('now','+7 hours'))
)`,
`CREATE INDEX IF NOT EXISTS idx_acs_task_dev ON acs_task_log(device_id, id)`,
`CREATE INDEX IF NOT EXISTS idx_acs_task_status ON acs_task_log(status)`,
`CREATE TABLE IF NOT EXISTS acs_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    device_id TEXT, customer_id INTEGER,
    detail TEXT,
    actor TEXT, actor_role TEXT, ip TEXT,
    result TEXT,
    created_at TEXT DEFAULT (datetime('now','+7 hours'))
)`,
`CREATE INDEX IF NOT EXISTS idx_acs_audit_dev ON acs_audit_log(device_id, id)`,
`CREATE TABLE IF NOT EXISTS acs_device_event (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    event TEXT NOT NULL,
    detail TEXT,
    created_at TEXT DEFAULT (datetime('now','+7 hours'))
)`,
`CREATE INDEX IF NOT EXISTS idx_acs_event_dev ON acs_device_event(device_id, id)`
];

function ensureSchema() {
    if (!ready) {
        ready = (async () => { for (const s of STATEMENTS) await dbService.dbRun(s); })()
            .catch((e) => { ready = null; throw e; });
    }
    return ready;
}

module.exports = { ensureSchema, STATEMENTS };
