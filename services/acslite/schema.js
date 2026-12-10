/** Tabel integrasi ACS Lite. Idempoten dan non-destruktif: hanya CREATE ... IF NOT EXISTS, tabel lain tidak disentuh. */
const dbService = require('../dbService');
let ready = null;

const STATEMENTS = [
`CREATE TABLE IF NOT EXISTS acsl_device (
    sn TEXT PRIMARY KEY,
    manufacturer TEXT, product_class TEXT, vendor TEXT, model TEXT, hardware TEXT, software TEXT,
    online INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0, last_inform TEXT,
    ip TEXT, wan_ip TEXT, pppoe TEXT, ssid TEXT, clients INTEGER, rx REAL, temp REAL,
    problems TEXT, missing INTEGER NOT NULL DEFAULT 0, synced_at TEXT NOT NULL
)`,
`CREATE INDEX IF NOT EXISTS idx_acsl_device_pppoe ON acsl_device(pppoe)`,
// satu perangkat = satu pelanggan (PRIMARY KEY); satu pelanggan boleh punya beberapa perangkat
`CREATE TABLE IF NOT EXISTS acsl_link (
    sn TEXT PRIMARY KEY,
    customer_id INTEGER NOT NULL,
    source TEXT NOT NULL,
    linked_by TEXT,
    linked_at TEXT DEFAULT (datetime('now','+7 hours'))
)`,
`CREATE INDEX IF NOT EXISTS idx_acsl_link_customer ON acsl_link(customer_id)`,
`CREATE TABLE IF NOT EXISTS acsl_link_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sn TEXT NOT NULL,
    action TEXT NOT NULL,
    from_customer INTEGER, to_customer INTEGER,
    source TEXT, actor TEXT,
    created_at TEXT DEFAULT (datetime('now','+7 hours'))
)`,
`CREATE INDEX IF NOT EXISTS idx_acsl_history_sn ON acsl_link_history(sn, id)`,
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
// cache permanen data modem (services/acslite/cache.js); PRIMARY KEY sudah menjadi indeks sn
`CREATE TABLE IF NOT EXISTS acsl_wifi (
    sn TEXT NOT NULL, band TEXT NOT NULL,
    ssid TEXT, enabled INTEGER, channel INTEGER, security TEXT, clients INTEGER,
    password_enc TEXT, password_customer INTEGER, password_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (sn, band)
)`,
`CREATE TABLE IF NOT EXISTS acsl_net (
    sn TEXT PRIMARY KEY,
    mac TEXT, oui TEXT, lan_ip TEXT, gateway TEXT, dns TEXT, tx REAL, uptime TEXT, cpu TEXT, mem_total TEXT, mem_free TEXT,
    wan_status TEXT, hosts TEXT,
    updated_at TEXT NOT NULL
)`,
`CREATE TABLE IF NOT EXISTS acsl_sync_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL, finished_at TEXT NOT NULL,
    ok INTEGER NOT NULL, devices INTEGER, changed INTEGER, message TEXT
)`
];

function ensureSchema() {
    if (!ready) {
        ready = (async () => { for (const s of STATEMENTS) await dbService.dbRun(s); })()
            .catch((e) => { ready = null; throw e; });
    }
    return ready;
}

module.exports = { ensureSchema, STATEMENTS };
