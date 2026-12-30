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
// nama WiFi yang sudah dikirim dari Billing tetapi belum dilaporkan balik oleh modem
`CREATE TABLE IF NOT EXISTS acsl_pending (
    sn TEXT PRIMARY KEY, band TEXT NOT NULL, ssid TEXT NOT NULL, old TEXT NOT NULL, sent_at TEXT NOT NULL
)`,
// URL ACS yang dilaporkan modem, dan pemindahannya ke alamat lokal (services/acslite/acsUrl.js)
`CREATE TABLE IF NOT EXISTS acsl_url (
    sn TEXT PRIMARY KEY, url TEXT NOT NULL
)`,
`CREATE TABLE IF NOT EXISTS acsl_move (
    sn TEXT PRIMARY KEY, old_url TEXT NOT NULL, new_url TEXT NOT NULL, sent_at TEXT NOT NULL,
    first_inform TEXT, state TEXT NOT NULL, actor TEXT
)`,
// jeda lapor berkala tiap modem (detik), menentukan kapan dianggap down
`CREATE TABLE IF NOT EXISTS acsl_interval (
    sn TEXT PRIMARY KEY, seconds INTEGER NOT NULL
)`,
// keadaan down/up terakhir yang sudah diberitahukan (services/acslite/alerts.js)
`CREATE TABLE IF NOT EXISTS acsl_alert (
    sn TEXT PRIMARY KEY, down INTEGER NOT NULL, since TEXT
)`,
// modem yang dihapus admin dari Billing (biasanya sudah diganti). ACS Lite tidak punya fitur hapus,
// jadi sinkron melewatinya; modem muncul lagi hanya bila melapor ke ACS setelah last_inform ini.
`CREATE TABLE IF NOT EXISTS acsl_removed (
    sn TEXT PRIMARY KEY, last_inform TEXT, customer_id INTEGER, actor TEXT, removed_at TEXT NOT NULL
)`,
`CREATE TABLE IF NOT EXISTS acsl_sync_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL, finished_at TEXT NOT NULL,
    ok INTEGER NOT NULL, devices INTEGER, changed INTEGER, message TEXT
)`,
// audit pelanggan (services/acslite/customerAudit.js): hasil terkini, riwayat, dan catatan jalannya job
`CREATE TABLE IF NOT EXISTS acsl_audit (
    key TEXT PRIMARY KEY,
    customer_id INTEGER, sn TEXT, status TEXT NOT NULL, billing_sn TEXT, candidates TEXT, reason TEXT,
    changed_at TEXT NOT NULL, checked_at TEXT NOT NULL
)`,
`CREATE INDEX IF NOT EXISTS idx_acsl_audit_status ON acsl_audit(status)`,
`CREATE INDEX IF NOT EXISTS idx_acsl_audit_customer ON acsl_audit(customer_id)`,
`CREATE TABLE IF NOT EXISTS acsl_audit_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER, sn_before TEXT, sn_after TEXT, status_before TEXT, status_after TEXT,
    source TEXT NOT NULL, actor TEXT, created_at TEXT NOT NULL
)`,
`CREATE INDEX IF NOT EXISTS idx_acsl_audit_history_customer ON acsl_audit_history(customer_id, id)`,
`CREATE TABLE IF NOT EXISTS acsl_audit_run (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL, state TEXT NOT NULL, changed INTEGER, message TEXT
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
