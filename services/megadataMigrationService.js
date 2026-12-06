/**
 * Megadata Customer Migration Service — MediaTech Billing
 *
 * Fitur:
 *  - Hanya mengekspor pelanggan yang dipilih (berdasarkan ID terverifikasi di backend).
 *  - Menyimpan konfigurasi migrasi (ID Mitra, mapping paket, jenis koneksi, jenis layanan, billing group).
 *  - Mapping paket awal: 30Mbps -> 1674, 10Mbps -> 1673, 20Mbps -> 1649 (dapat diedit & disimpan admin).
 *  - Validasi data sebelum export + preview data.
 *  - Generator Excel (.xlsx) mengikuti struktur template Megadata asli (Sheet1, 30 kolom A-AD,
 *    header + style + komentar + format teks untuk angka nol di depan).
 *  - Menyimpan arsip file di private_uploads/megadata-exports/ (bukan publik) dan mencatat riwayat export.
 *  - Read-only terhadap tabel `customers` dan `packages` (tidak pernah mengubah data pelanggan asli).
 */
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const billingManager = require('../config/billing');

const ROOT_DIR = path.join(__dirname, '..');
const EXPORT_DIR = path.join(ROOT_DIR, 'private_uploads', 'megadata-exports');
const TEMPLATE_CANDIDATES = [
    path.join(ROOT_DIR, 'private_uploads', 'templates', 'Template_Import_Excel_Pelanggan.xlsx'),
    path.join(ROOT_DIR, 'data', 'Template_Import_Excel_Pelanggan.xlsx')
];

const DEFAULT_KODE_MITRA = '0857';

const CONNECTION_OPTIONS = [
    { value: 'FO', label: 'FO — Fiber Optic' },
    { value: 'WO', label: 'WO — Wireless' }
];

const SERVICE_TYPE_OPTIONS = [
    { value: '1', label: '1 — DEDICATED' },
    { value: '2', label: '2 — MITRA DEDICATED' },
    { value: '3', label: '3 — BROADBAND SOHO' }
];

const BILLING_GROUP_OPTIONS = [
    { value: '11', label: '11 — BC 1A' },
    { value: '1', label: '1 — BC 1' },
    { value: '21', label: '21 — BC 2A' },
    { value: '2', label: '2 — BC 2' },
    { value: '31', label: '31 — BC 3A' },
    { value: '3', label: '3 — BC 3' }
];

const VALID_CONNECTIONS = new Set(CONNECTION_OPTIONS.map((o) => o.value));
const VALID_SERVICE_TYPES = new Set(SERVICE_TYPE_OPTIONS.map((o) => o.value));
const VALID_BILLING_GROUPS = new Set(BILLING_GROUP_OPTIONS.map((o) => o.value));

// Persis 30 kolom A sampai AD sesuai template Megadata
const MEGADATA_COLUMNS = [
    { key: 'nomor_pelanggan', header: 'nomor_pelanggan', width: 18, text: true, note: 'Wajib 14 digit (format teks, angka 0 di depan dipertahankan).' },
    { key: 'nama', header: 'nama', width: 26, text: true, note: 'Nama lengkap pelanggan.' },
    { key: 'jenis_kelamin', header: 'jenis_kelamin', width: 14, text: true, note: 'Jenis kelamin sesuai kode Megadata (opsional jika tidak tersedia).' },
    { key: 'ktp', header: 'ktp', width: 20, text: true, note: 'NIK pelanggan 16 digit (format teks).' },
    { key: 'npwp', header: 'npwp', width: 18, text: true, note: 'NPWP pelanggan (opsional).' },
    { key: 'tempat_lahir', header: 'tempat_lahir', width: 16, text: true, note: 'Tempat lahir (opsional).' },
    { key: 'tanggal_lahir', header: 'tanggal_lahir', width: 15, text: true, note: 'Tanggal lahir format YYYY-MM-DD (opsional).' },
    { key: 'email', header: 'email', width: 28, text: true, note: 'Alamat email pelanggan.' },
    { key: 'phone', header: 'phone', width: 18, text: true, note: 'Nomor telepon pelanggan (format teks, angka 0 di depan dipertahankan).' },
    { key: 'tempo_pembayaran', header: 'tempo_pembayaran', width: 18, text: true, note: 'Tanggal jatuh tempo pembayaran bulanan.' },
    { key: 'status', header: 'status', width: 10, text: false, note: '0 = Non Aktif, 1 = Aktif.' },
    { key: 'status_registrasi', header: 'status_registrasi', width: 17, text: false, note: '0=Decline, 1=Open, 2=Survei, 3=Instalasi, 4=Payment, 5=Approve.' },
    { key: 'ppn', header: 'ppn', width: 8, text: true, note: 'Boleh dikosongkan karena harga bulanan sudah termasuk PPN.' },
    { key: 'paket', header: 'paket', width: 12, text: true, note: 'ID Paket Megadata (angka ID, bukan nama paket).' },
    { key: 'provinsi', header: 'provinsi', width: 16, text: true, note: 'Provinsi alamat pemasangan.' },
    { key: 'kabupaten', header: 'kabupaten', width: 16, text: true, note: 'Kabupaten/Kota alamat pemasangan.' },
    { key: 'kecamatan', header: 'kecamatan', width: 16, text: true, note: 'Kecamatan alamat pemasangan.' },
    { key: 'kelurahan', header: 'kelurahan', width: 16, text: true, note: 'Kelurahan/Desa alamat pemasangan.' },
    { key: 'alamat', header: 'alamat', width: 36, text: true, note: 'Alamat lengkap pemasangan.' },
    { key: 'tgl_survei', header: 'tgl_survei', width: 14, text: true, note: 'Tanggal survei format YYYY-MM-DD (opsional).' },
    { key: 'latitude', header: 'latitude', width: 14, text: true, note: 'Koordinat latitude.' },
    { key: 'longitude', header: 'longitude', width: 14, text: true, note: 'Koordinat longitude.' },
    { key: 'kode_mitra', header: 'kode_mitra', width: 14, text: true, note: 'ID / Kode Mitra Megadata (format teks, contoh: 0857).' },
    { key: 'jenis_koneksi', header: 'jenis_koneksi', width: 14, text: true, note: 'FO = Fiber Optic, WO = Wireless.' },
    { key: 'jenis_layanan', header: 'jenis_layanan', width: 14, text: true, note: '1 = DEDICATED, 2 = MITRA DEDICATED, 3 = BROADBAND SOHO.' },
    { key: 'billing_group', header: 'billing_group', width: 14, text: true, note: '11=BC 1A, 1=BC 1, 21=BC 2A, 2=BC 2, 31=BC 3A, 3=BC 3.' },
    { key: 'tgl_pasang', header: 'tgl_pasang', width: 14, text: true, note: 'Tanggal pasang format YYYY-MM-DD.' },
    { key: 'pppoe_username', header: 'pppoe_username', width: 24, text: true, note: 'Username PPPoE pelanggan.' },
    { key: 'pppoe_password', header: 'pppoe_password', width: 20, text: true, note: 'Password PPPoE pelanggan.' },
    { key: 'ip_address', header: 'ip_address', width: 16, text: true, note: 'IP Address pelanggan (jika tersedia).' }
];

/* ------------------------------------------------------------------ */
/* DB Helpers                                                          */
/* ------------------------------------------------------------------ */
const db = () => billingManager.db;
const dbGet = (sql, params = []) => new Promise((resolve, reject) =>
    db().get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null))));
const dbAll = (sql, params = []) => new Promise((resolve, reject) =>
    db().all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
const dbRun = (sql, params = []) => new Promise((resolve, reject) =>
    db().run(sql, params, function (err) { return err ? reject(err) : resolve(this); }));

let schemaReady = null;
function ensureTables() {
    if (!schemaReady) {
        schemaReady = (async () => {
            await dbRun(`
                CREATE TABLE IF NOT EXISTS megadata_migration_config (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    kode_mitra TEXT NOT NULL DEFAULT '0857',
                    package_mappings_json TEXT NOT NULL DEFAULT '{}',
                    connection_defaults_json TEXT NOT NULL DEFAULT '{}',
                    service_type_defaults_json TEXT NOT NULL DEFAULT '{}',
                    billing_group_defaults_json TEXT NOT NULL DEFAULT '{}',
                    updated_by TEXT,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await dbRun(`
                CREATE TABLE IF NOT EXISTS megadata_migration_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    exported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    admin_username TEXT NOT NULL,
                    selected_count INTEGER NOT NULL DEFAULT 0,
                    valid_count INTEGER NOT NULL DEFAULT 0,
                    exported_count INTEGER NOT NULL DEFAULT 0,
                    skipped_count INTEGER NOT NULL DEFAULT 0,
                    filename TEXT NOT NULL,
                    file_path TEXT NOT NULL,
                    customer_ids_json TEXT NOT NULL DEFAULT '[]',
                    customer_summary_json TEXT NOT NULL DEFAULT '[]',
                    config_snapshot_json TEXT NOT NULL DEFAULT '{}',
                    status TEXT NOT NULL DEFAULT 'completed',
                    notes TEXT
                )
            `);
            await dbRun('CREATE INDEX IF NOT EXISTS idx_megadata_history_exported_at ON megadata_migration_history(exported_at DESC)');
        })().catch((err) => {
            schemaReady = null;
            throw err;
        });
    }
    return schemaReady;
}

function safeJsonParse(raw, fallback) {
    if (!raw || typeof raw !== 'string') return fallback;
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (_) {
        return fallback;
    }
}

/* ------------------------------------------------------------------ */
/* Mapping & Default Detection Helpers                                 */
/* ------------------------------------------------------------------ */

/**
 * Mapping awal resmi Megadata berdasarkan nama/kecepatan paket MediaTech:
 *   - Paket 30Mbps => 1674
 *   - Paket 10Mbps => 1673
 *   - Paket 20Mbps => 1649
 * Paket lain yang tidak cocok dibiarkan kosong ('') agar diisi admin (tidak mengarang ID).
 */
function getInitialMegadataPackageId(packageName, packageSpeed) {
    const normalizedName = String(packageName || '').toLowerCase().replace(/\s+/g, '');
    const normalizedSpeed = String(packageSpeed || '').toLowerCase().replace(/\s+/g, '');

    // Jangan otomatis memetakan paket dedicated ke paket broadband standar
    if (normalizedName.includes('dedicated')) return '';

    const matchMbps = (str) => {
        const m = str.match(/(?:^|[^0-9])(10|20|30)\s*mbps/i);
        return m ? m[1] : null;
    };

    const mbps = matchMbps(normalizedName) || matchMbps(normalizedSpeed);
    if (mbps === '30') return '1674';
    if (mbps === '10') return '1673';
    if (mbps === '20') return '1649';
    return '';
}

function detectDefaultConnection(customer, savedDefaults = {}) {
    const custKey = String(customer.id);
    if (savedDefaults.byCustomer && VALID_CONNECTIONS.has(savedDefaults.byCustomer[custKey])) {
        return { value: savedDefaults.byCustomer[custKey], source: 'saved' };
    }
    const ct = String(customer.cable_type || '').toLowerCase().trim();
    if (ct) {
        if (ct.includes('fiber') || ct === 'fo' || ct.includes('ftth') || ct.includes('optik') || ct.includes('optic')) {
            return { value: 'FO', source: 'database' };
        }
        if (ct.includes('wireless') || ct === 'wo' || ct.includes('radio') || ct.includes('wifi') || ct.includes('antena')) {
            return { value: 'WO', source: 'database' };
        }
    }
    if (savedDefaults.default && VALID_CONNECTIONS.has(savedDefaults.default)) {
        return { value: savedDefaults.default, source: 'saved' };
    }
    return { value: '', source: 'unset' };
}

function detectDefaultServiceType(customer, savedDefaults = {}) {
    const custKey = String(customer.id);
    const pkgKey = customer.package_id ? String(customer.package_id) : '';
    if (savedDefaults.byCustomer && VALID_SERVICE_TYPES.has(savedDefaults.byCustomer[custKey])) {
        return { value: savedDefaults.byCustomer[custKey], source: 'saved' };
    }
    if (pkgKey && savedDefaults.byPackage && VALID_SERVICE_TYPES.has(savedDefaults.byPackage[pkgKey])) {
        return { value: savedDefaults.byPackage[pkgKey], source: 'saved' };
    }
    const pkgName = String(customer.package_name || '').toLowerCase();
    if (pkgName.includes('mitra dedicated')) {
        return { value: '2', source: 'database' };
    }
    if (pkgName.includes('dedicated')) {
        return { value: '1', source: 'database' };
    }
    if (savedDefaults.default && VALID_SERVICE_TYPES.has(savedDefaults.default)) {
        return { value: savedDefaults.default, source: 'saved' };
    }
    return { value: '', source: 'unset' };
}

function detectDefaultBillingGroup(customer, savedDefaults = {}) {
    const custKey = String(customer.id);
    const dayKey = customer.billing_day ? String(customer.billing_day) : '';
    const areaKey = customer.coverage_area_id ? String(customer.coverage_area_id) : '';
    if (savedDefaults.byCustomer && VALID_BILLING_GROUPS.has(savedDefaults.byCustomer[custKey])) {
        return { value: savedDefaults.byCustomer[custKey], source: 'saved' };
    }
    if (dayKey && savedDefaults.byBillingDay && VALID_BILLING_GROUPS.has(savedDefaults.byBillingDay[dayKey])) {
        return { value: savedDefaults.byBillingDay[dayKey], source: 'saved' };
    }
    if (areaKey && savedDefaults.byArea && VALID_BILLING_GROUPS.has(savedDefaults.byArea[areaKey])) {
        return { value: savedDefaults.byArea[areaKey], source: 'saved' };
    }
    if (savedDefaults.default && VALID_BILLING_GROUPS.has(savedDefaults.default)) {
        return { value: savedDefaults.default, source: 'saved' };
    }
    return { value: '', source: 'unset' };
}

/**
 * Format nomor pelanggan 14 digit dengan angka 0 di depan dipertahankan.
 * Jika customer sudah memiliki username/kode numerik 14 digit, gunakan langsung.
 * Jika belum, gabungkan kode_mitra (dipertahankan leading zero) + zero-padded customer.id = 14 digit.
 */
function buildCustomerNumber14(customer, kodeMitra) {
    const rawUsername = String(customer.username || '').trim();
    if (/^\d{14}$/.test(rawUsername)) {
        return rawUsername;
    }
    const mitraClean = String(kodeMitra || '').trim();
    if (!mitraClean || !/^\d+$/.test(mitraClean)) {
        return '';
    }
    const idDigits = String(customer.id || '').replace(/\D/g, '');
    if (!idDigits) return '';
    const remainingLen = 14 - mitraClean.length;
    if (remainingLen <= 0) return '';
    if (idDigits.length > remainingLen) return '';
    return mitraClean + idDigits.padStart(remainingLen, '0');
}

function formatDateYMD(raw) {
    if (!raw) return '';
    const str = String(raw).trim();
    const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
    const d = new Date(str);
    if (Number.isNaN(d.getTime())) return '';
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}

function mapMegadataStatus(status) {
    return String(status || '').toLowerCase() === 'active' ? 1 : 0;
}

function mapMegadataRegistrationStatus(status) {
    const s = String(status || '').toLowerCase();
    if (s === 'active') return 5; // Approve
    if (s === 'pending_approval' || s === 'pending_verification') return 1; // Open
    if (s === 'suspended' || s === 'inactive') return 5; // Sudah pernah terpasang/approve
    return 1;
}

function normalizeCustomerIds(rawIds) {
    if (!Array.isArray(rawIds)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawIds) {
        const n = Number.parseInt(String(item).trim(), 10);
        if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
            seen.add(n);
            out.push(n);
        }
    }
    return out;
}

/* ------------------------------------------------------------------ */
/* Config CRUD                                                         */
/* ------------------------------------------------------------------ */
async function getSavedConfig() {
    await ensureTables();
    const row = await dbGet('SELECT * FROM megadata_migration_config WHERE id = 1');
    if (!row) {
        return {
            kode_mitra: DEFAULT_KODE_MITRA,
            package_mappings: {},
            connection_defaults: {},
            service_type_defaults: {},
            billing_group_defaults: {},
            updated_by: null,
            updated_at: null
        };
    }
    return {
        kode_mitra: row.kode_mitra || DEFAULT_KODE_MITRA,
        package_mappings: safeJsonParse(row.package_mappings_json, {}),
        connection_defaults: safeJsonParse(row.connection_defaults_json, {}),
        service_type_defaults: safeJsonParse(row.service_type_defaults_json, {}),
        billing_group_defaults: safeJsonParse(row.billing_group_defaults_json, {}),
        updated_by: row.updated_by || null,
        updated_at: row.updated_at || null
    };
}

async function saveConfig(inputConfig = {}, adminUsername = 'admin') {
    await ensureTables();
    const existing = await getSavedConfig();

    const kodeMitra = String(inputConfig.kode_mitra || '').trim();
    if (!kodeMitra) {
        throw new Error('ID Mitra / Kode Mitra wajib diisi.');
    }

    // Merge package mappings so existing mappings for unselected packages are preserved
    const mergedPkg = { ...existing.package_mappings };
    if (inputConfig.package_mappings && typeof inputConfig.package_mappings === 'object') {
        for (const [pkgKey, val] of Object.entries(inputConfig.package_mappings)) {
            const cleanVal = String(val || '').trim();
            if (cleanVal) {
                mergedPkg[String(pkgKey)] = cleanVal;
            } else {
                delete mergedPkg[String(pkgKey)];
            }
        }
    }

    const mergeScoped = (prev, incoming, validSet) => {
        const out = {
            default: prev.default || '',
            byCustomer: { ...(prev.byCustomer || {}) },
            byPackage: { ...(prev.byPackage || {}) },
            byBillingDay: { ...(prev.byBillingDay || {}) },
            byArea: { ...(prev.byArea || {}) }
        };
        if (!incoming || typeof incoming !== 'object') return out;
        if (incoming.default !== undefined) {
            const d = String(incoming.default || '').trim();
            out.default = validSet.has(d) ? d : '';
        }
        for (const bucket of ['byCustomer', 'byPackage', 'byBillingDay', 'byArea']) {
            if (incoming[bucket] && typeof incoming[bucket] === 'object') {
                for (const [k, v] of Object.entries(incoming[bucket])) {
                    const clean = String(v || '').trim();
                    if (validSet.has(clean)) {
                        out[bucket][String(k)] = clean;
                    }
                }
            }
        }
        return out;
    };

    const mergedConn = mergeScoped(existing.connection_defaults, inputConfig.connection_defaults, VALID_CONNECTIONS);
    const mergedSvc = mergeScoped(existing.service_type_defaults, inputConfig.service_type_defaults, VALID_SERVICE_TYPES);
    const mergedBg = mergeScoped(existing.billing_group_defaults, inputConfig.billing_group_defaults, VALID_BILLING_GROUPS);

    await dbRun(
        `INSERT INTO megadata_migration_config (
            id, kode_mitra, package_mappings_json, connection_defaults_json,
            service_type_defaults_json, billing_group_defaults_json, updated_by, updated_at
         ) VALUES (1, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(id) DO UPDATE SET
            kode_mitra = excluded.kode_mitra,
            package_mappings_json = excluded.package_mappings_json,
            connection_defaults_json = excluded.connection_defaults_json,
            service_type_defaults_json = excluded.service_type_defaults_json,
            billing_group_defaults_json = excluded.billing_group_defaults_json,
            updated_by = excluded.updated_by,
            updated_at = CURRENT_TIMESTAMP`,
        [
            kodeMitra,
            JSON.stringify(mergedPkg),
            JSON.stringify(mergedConn),
            JSON.stringify(mergedSvc),
            JSON.stringify(mergedBg),
            String(adminUsername || 'admin')
        ]
    );

    return getSavedConfig();
}

/* ------------------------------------------------------------------ */
/* Fetch Selected Customers (Read-Only, Verified IDs Only)             */
/* ------------------------------------------------------------------ */
async function fetchSelectedCustomers(customerIds) {
    const cleanIds = normalizeCustomerIds(customerIds);
    if (cleanIds.length === 0) return [];

    const placeholders = cleanIds.map(() => '?').join(',');
    const rows = await dbAll(
        `SELECT
            c.id, c.username, c.name, c.phone, c.email, c.nik,
            c.address, c.latitude, c.longitude, c.package_id,
            c.status, c.join_date, c.billing_day, c.cable_type,
            c.coverage_area_id, c.pppoe_username, c.pppoe_password,
            c.assigned_ip, c.static_ip,
            p.name AS package_name, p.speed AS package_speed, p.price AS package_price,
            ca.name AS coverage_area_name
         FROM customers c
         LEFT JOIN packages p ON p.id = c.package_id
         LEFT JOIN coverage_areas ca ON ca.id = c.coverage_area_id
         WHERE c.id IN (${placeholders})`,
        cleanIds
    );

    // Pertahankan urutan yang dipilih admin
    const byId = new Map(rows.map((r) => [r.id, r]));
    return cleanIds.map((id) => byId.get(id)).filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Prepare Payload for Popup                                           */
/* ------------------------------------------------------------------ */
async function prepareMigration(customerIds) {
    const cleanIds = normalizeCustomerIds(customerIds);
    if (cleanIds.length === 0) {
        throw new Error('Pilih minimal satu pelanggan terlebih dahulu.');
    }

    const customers = await fetchSelectedCustomers(cleanIds);
    if (customers.length === 0) {
        throw new Error('Pelanggan yang dipilih tidak ditemukan di database.');
    }

    const saved = await getSavedConfig();

    // Kumpulkan paket unik yang dipakai pelanggan terpilih
    const pkgMap = new Map();
    for (const c of customers) {
        const pkgKey = c.package_id ? String(c.package_id) : 'UNASSIGNED';
        if (!pkgMap.has(pkgKey)) {
            const savedId = saved.package_mappings[pkgKey];
            const initialId = c.package_id ? getInitialMegadataPackageId(c.package_name, c.package_speed) : '';
            pkgMap.set(pkgKey, {
                package_id: c.package_id || null,
                package_key: pkgKey,
                package_name: c.package_name || '(Belum memiliki paket)',
                package_speed: c.package_speed || '',
                package_price: c.package_price || 0,
                customer_count: 0,
                megadata_package_id: savedId !== undefined ? String(savedId) : initialId,
                mapping_source: savedId !== undefined ? 'saved' : (initialId ? 'default_rule' : 'unmapped')
            });
        }
        pkgMap.get(pkgKey).customer_count += 1;
    }

    // Ringkasan per pelanggan (TIDAK menyertakan pppoe_password plaintext!)
    const customerItems = customers.map((c) => {
        const conn = detectDefaultConnection(c, saved.connection_defaults);
        const svc = detectDefaultServiceType(c, saved.service_type_defaults);
        const bg = detectDefaultBillingGroup(c, saved.billing_group_defaults);
        return {
            id: c.id,
            name: c.name || '',
            username: c.username || '',
            phone: c.phone || '',
            package_id: c.package_id || null,
            package_key: c.package_id ? String(c.package_id) : 'UNASSIGNED',
            package_name: c.package_name || '(Belum memiliki paket)',
            billing_day: c.billing_day || null,
            coverage_area_id: c.coverage_area_id || null,
            coverage_area_name: c.coverage_area_name || '',
            status: c.status || '',
            cable_type: c.cable_type || '',
            has_pppoe_username: Boolean(String(c.pppoe_username || '').trim()),
            has_pppoe_password: Boolean(String(c.pppoe_password || c.pppoe_username || '').trim()),
            default_connection: conn.value,
            connection_source: conn.source,
            default_service_type: svc.value,
            service_type_source: svc.source,
            default_billing_group: bg.value,
            billing_group_source: bg.source
        };
    });

    return {
        selectedCount: customers.length,
        missingIds: cleanIds.filter((id) => !customers.some((c) => c.id === id)),
        config: saved,
        packages: Array.from(pkgMap.values()),
        customers: customerItems,
        options: {
            connections: CONNECTION_OPTIONS,
            serviceTypes: SERVICE_TYPE_OPTIONS,
            billingGroups: BILLING_GROUP_OPTIONS
        }
    };
}

/* ------------------------------------------------------------------ */
/* Resolve Effective Config & Validate Selected Customers              */
/* ------------------------------------------------------------------ */
function resolveCustomerSetting(customer, perCustomerMap, globalValue, savedScoped, detectorFn) {
    const custKey = String(customer.id);
    if (perCustomerMap && perCustomerMap[custKey] !== undefined && String(perCustomerMap[custKey]).trim() !== '') {
        return String(perCustomerMap[custKey]).trim();
    }
    if (globalValue !== undefined && String(globalValue).trim() !== '') {
        return String(globalValue).trim();
    }
    const detected = detectorFn(customer, savedScoped);
    return detected.value || '';
}

async function validateAndBuildRows(customerIds, runtimeConfig = {}) {
    const cleanIds = normalizeCustomerIds(customerIds);
    if (cleanIds.length === 0) {
        throw new Error('Pilih minimal satu pelanggan terlebih dahulu.');
    }

    const customers = await fetchSelectedCustomers(cleanIds);
    if (customers.length === 0) {
        throw new Error('Pelanggan yang dipilih tidak ditemukan di database.');
    }

    const saved = await getSavedConfig();
    const kodeMitra = String(
        runtimeConfig.kode_mitra !== undefined ? runtimeConfig.kode_mitra : saved.kode_mitra
    ).trim();

    const pkgMappings = {
        ...saved.package_mappings,
        ...(runtimeConfig.package_mappings || {})
    };

    const connPerCustomer = runtimeConfig.connections_by_customer || {};
    const connGlobal = runtimeConfig.default_connection || '';
    const svcPerCustomer = runtimeConfig.service_types_by_customer || {};
    const svcGlobal = runtimeConfig.default_service_type || '';
    const bgPerCustomer = runtimeConfig.billing_groups_by_customer || {};
    const bgGlobal = runtimeConfig.default_billing_group || '';

    const validRows = [];
    const invalidItems = [];
    const previewRows = [];

    for (const c of customers) {
        const errors = [];
        const warnings = [];

        const pkgKey = c.package_id ? String(c.package_id) : 'UNASSIGNED';
        const rawPkgId = pkgMappings[pkgKey] !== undefined
            ? String(pkgMappings[pkgKey]).trim()
            : (c.package_id ? getInitialMegadataPackageId(c.package_name, c.package_speed) : '');

        const jenisKoneksi = resolveCustomerSetting(c, connPerCustomer, connGlobal, saved.connection_defaults, detectDefaultConnection);
        const jenisLayanan = resolveCustomerSetting(c, svcPerCustomer, svcGlobal, saved.service_type_defaults, detectDefaultServiceType);
        const billingGroup = resolveCustomerSetting(c, bgPerCustomer, bgGlobal, saved.billing_group_defaults, detectDefaultBillingGroup);

        const nomorPelanggan = buildCustomerNumber14(c, kodeMitra);
        const rawKtp = String(c.nik || '').replace(/\s+/g, '');
        const rawPhone = String(c.phone || '').trim();
        const pppoeUsername = String(c.pppoe_username || '').trim();
        // Aturan MediaTech Billing: jika pppoe_password kosong di DB, password PPPoE = username PPPoE
        const pppoePassword = String(c.pppoe_password || '').trim() || pppoeUsername;

        // Validasi ketat
        if (!kodeMitra) {
            errors.push({ field: 'kode_mitra', reason: 'ID Mitra / Kode Mitra belum diisi.' });
        }
        if (!nomorPelanggan || !/^\d{14}$/.test(nomorPelanggan)) {
            errors.push({ field: 'nomor_pelanggan', reason: 'Nomor pelanggan bukan 14 digit angka valid (periksa format ID Mitra).' });
        }
        if (!String(c.name || '').trim()) {
            errors.push({ field: 'nama', reason: 'Nama pelanggan kosong.' });
        }
        if (rawKtp && !/^\d{16}$/.test(rawKtp)) {
            errors.push({ field: 'ktp', reason: `NIK harus 16 digit angka (saat ini ${rawKtp.length} karakter).` });
        } else if (!rawKtp) {
            warnings.push({ field: 'ktp', reason: 'NIK belum diisi di database (dikosongkan pada Excel).' });
        }
        if (!rawPhone) {
            errors.push({ field: 'phone', reason: 'Nomor telepon kosong.' });
        }
        if (!rawPkgId || !/^\d+$/.test(rawPkgId)) {
            errors.push({ field: 'paket', reason: `ID Paket Megadata untuk "${c.package_name || 'Tanpa Paket'}" belum dipetakan.` });
        }
        if (!VALID_CONNECTIONS.has(jenisKoneksi)) {
            errors.push({ field: 'jenis_koneksi', reason: 'Jenis koneksi (FO / WO) belum ditentukan.' });
        }
        if (!VALID_SERVICE_TYPES.has(jenisLayanan)) {
            errors.push({ field: 'jenis_layanan', reason: 'Jenis layanan (1 / 2 / 3) belum ditentukan.' });
        }
        if (!VALID_BILLING_GROUPS.has(billingGroup)) {
            errors.push({ field: 'billing_group', reason: 'Billing group belum ditentukan.' });
        }
        if (!pppoeUsername) {
            errors.push({ field: 'pppoe_username', reason: 'Username PPPoE kosong.' });
        }
        if (!pppoePassword) {
            errors.push({ field: 'pppoe_password', reason: 'Password PPPoE tidak tersedia di database.' });
        }

        const excelRow = {
            nomor_pelanggan: nomorPelanggan,
            nama: String(c.name || '').trim(),
            jenis_kelamin: '',
            ktp: rawKtp,
            npwp: '',
            tempat_lahir: '',
            tanggal_lahir: '',
            email: String(c.email || '').trim(),
            phone: rawPhone,
            tempo_pembayaran: c.billing_day ? String(c.billing_day) : '',
            status: mapMegadataStatus(c.status),
            status_registrasi: mapMegadataRegistrationStatus(c.status),
            ppn: '',
            paket: rawPkgId,
            provinsi: '',
            kabupaten: '',
            kecamatan: '',
            kelurahan: '',
            alamat: String(c.address || '').trim(),
            tgl_survei: '',
            latitude: c.latitude !== null && c.latitude !== undefined && c.latitude !== '' ? String(c.latitude) : '',
            longitude: c.longitude !== null && c.longitude !== undefined && c.longitude !== '' ? String(c.longitude) : '',
            kode_mitra: kodeMitra,
            jenis_koneksi: jenisKoneksi,
            jenis_layanan: jenisLayanan,
            billing_group: billingGroup,
            tgl_pasang: formatDateYMD(c.join_date),
            pppoe_username: pppoeUsername,
            pppoe_password: pppoePassword,
            ip_address: String(c.assigned_ip || c.static_ip || '').trim()
        };

        if (errors.length > 0) {
            invalidItems.push({
                id: c.id,
                name: c.name || '(Tanpa Nama)',
                phone: rawPhone,
                package_name: c.package_name || '-',
                errors,
                warnings
            });
        } else {
            validRows.push({
                customerId: c.id,
                packageName: c.package_name || '-',
                warnings,
                excelRow
            });
            previewRows.push({
                id: c.id,
                nomor_pelanggan: excelRow.nomor_pelanggan,
                nama: excelRow.nama,
                phone: excelRow.phone,
                package_name: c.package_name || '-',
                paket: excelRow.paket,
                kode_mitra: excelRow.kode_mitra,
                status: excelRow.status,
                status_label: excelRow.status === 1 ? 'Aktif (1)' : 'Non Aktif (0)',
                jenis_koneksi: excelRow.jenis_koneksi,
                jenis_layanan: excelRow.jenis_layanan,
                billing_group: excelRow.billing_group,
                pppoe_username: excelRow.pppoe_username,
                has_pppoe_password: Boolean(excelRow.pppoe_password),
                tgl_pasang: excelRow.tgl_pasang,
                warnings
            });
        }
    }

    return {
        selectedCount: customers.length,
        validCount: validRows.length,
        invalidCount: invalidItems.length,
        warningCount: validRows.filter((r) => r.warnings.length > 0).length,
        kodeMitra,
        validRows,
        invalidItems,
        previewRows
    };
}

/* ------------------------------------------------------------------ */
/* Excel Generator (Template Megadata Asli: Sheet1, 30 Kolom A-AD)     */
/* ------------------------------------------------------------------ */
function findTemplatePath() {
    for (const candidate of TEMPLATE_CANDIDATES) {
        if (fs.existsSync(candidate)) return candidate;
    }
    return null;
}

async function buildMegadataWorkbook(validRows) {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'MediaTech Billing';
    workbook.created = new Date();

    const templatePath = findTemplatePath();
    let worksheet;

    if (templatePath) {
        await workbook.xlsx.readFile(templatePath);
        worksheet = workbook.getWorksheet('Sheet1') || workbook.worksheets[0];
        if (worksheet.name !== 'Sheet1') worksheet.name = 'Sheet1';
        // Hapus baris contoh/data mulai baris 2 tanpa merusak header, style, & komentar baris 1
        while (worksheet.rowCount > 1) {
            worksheet.spliceRows(2, 1);
        }
    } else {
        worksheet = workbook.addWorksheet('Sheet1', {
            views: [{ state: 'frozen', ySplit: 1 }]
        });

        worksheet.columns = MEGADATA_COLUMNS.map((col) => ({
            header: col.header,
            key: col.key,
            width: col.width
        }));

        const headerRow = worksheet.getRow(1);
        headerRow.height = 24;
        MEGADATA_COLUMNS.forEach((col, idx) => {
            const cell = headerRow.getCell(idx + 1);
            cell.value = col.header;
            cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
            cell.alignment = { vertical: 'middle', horizontal: 'center' };
            cell.border = {
                top: { style: 'thin', color: { argb: 'FFD9D9D9' } },
                left: { style: 'thin', color: { argb: 'FFD9D9D9' } },
                bottom: { style: 'medium', color: { argb: 'FF1F4E78' } },
                right: { style: 'thin', color: { argb: 'FFD9D9D9' } }
            };
            if (col.note) {
                cell.note = col.note;
            }
        });
    }

    // Isi data mulai baris ke-2 dengan format teks terjaga untuk kolom sensitif leading-zero
    validRows.forEach((item, index) => {
        const rowNum = index + 2;
        const row = worksheet.getRow(rowNum);
        const data = item.excelRow;

        MEGADATA_COLUMNS.forEach((col, colIdx) => {
            const cell = row.getCell(colIdx + 1);
            const val = data[col.key];
            if (col.text) {
                cell.numFmt = '@';
                cell.value = val === null || val === undefined ? '' : String(val);
            } else {
                cell.value = val === '' || val === null || val === undefined ? '' : Number(val);
            }
            cell.font = { name: 'Calibri', size: 10 };
            cell.alignment = { vertical: 'middle', horizontal: col.text ? 'left' : 'center' };
            cell.border = {
                top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
                left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
                bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
                right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
            };
        });
        row.commit();
    });

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
}

function buildExportFilename(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    }).formatToParts(date).reduce((acc, p) => {
        acc[p.type] = p.value;
        return acc;
    }, {});
    return `Export_Megadata_${parts.year}${parts.month}${parts.day}_${parts.hour}${parts.minute}${parts.second}.xlsx`;
}

/* ------------------------------------------------------------------ */
/* Generate, Persist Archive & History                                 */
/* ------------------------------------------------------------------ */
async function executeExport({ customerIds, config = {}, mode = 'valid_only', saveConfigFlag = true, adminUsername = 'admin' }) {
    await ensureTables();

    if (saveConfigFlag && config.kode_mitra) {
        await saveConfig({
            kode_mitra: config.kode_mitra,
            package_mappings: config.package_mappings || {},
            connection_defaults: {
                default: config.default_connection || '',
                byCustomer: config.connections_by_customer || {}
            },
            service_type_defaults: {
                default: config.default_service_type || '',
                byCustomer: config.service_types_by_customer || {}
            },
            billing_group_defaults: {
                default: config.default_billing_group || '',
                byCustomer: config.billing_groups_by_customer || {}
            }
        }, adminUsername);
    }

    const validation = await validateAndBuildRows(customerIds, config);
    if (mode === 'strict' && validation.invalidCount > 0) {
        return {
            success: false,
            code: 'VALIDATION_FAILED',
            message: `Terdapat ${validation.invalidCount} pelanggan bermasalah. Perbaiki data atau pilih opsi export hanya pelanggan valid.`,
            validation: {
                selectedCount: validation.selectedCount,
                validCount: validation.validCount,
                invalidCount: validation.invalidCount,
                invalidItems: validation.invalidItems
            }
        };
    }

    if (validation.validCount === 0) {
        return {
            success: false,
            code: 'NO_VALID_ROWS',
            message: 'Tidak ada pelanggan valid yang dapat diekspor.',
            validation: {
                selectedCount: validation.selectedCount,
                validCount: 0,
                invalidCount: validation.invalidCount,
                invalidItems: validation.invalidItems
            }
        };
    }

    const buffer = await buildMegadataWorkbook(validation.validRows);
    const filename = buildExportFilename();
    fs.mkdirSync(EXPORT_DIR, { recursive: true });
    const uniqueName = `${Date.now()}_${filename}`;
    const absPath = path.join(EXPORT_DIR, uniqueName);
    fs.writeFileSync(absPath, buffer, { flag: 'wx' });

    const relPath = path.relative(ROOT_DIR, absPath).replace(/\\/g, '/');
    const exportedIds = validation.validRows.map((r) => r.customerId);
    // Ringkasan pelanggan TANPA password atau kredensial sensitif
    const customerSummary = validation.previewRows.map((r) => ({
        id: r.id,
        nomor_pelanggan: r.nomor_pelanggan,
        nama: r.nama,
        package_name: r.package_name,
        paket: r.paket,
        jenis_koneksi: r.jenis_koneksi,
        jenis_layanan: r.jenis_layanan,
        billing_group: r.billing_group,
        pppoe_username: r.pppoe_username
    }));

    const configSnapshot = {
        kode_mitra: validation.kodeMitra,
        package_mappings: config.package_mappings || {},
        default_connection: config.default_connection || '',
        default_service_type: config.default_service_type || '',
        default_billing_group: config.default_billing_group || ''
    };

    const status = validation.invalidCount > 0 ? 'partial' : 'completed';
    const notes = validation.invalidCount > 0
        ? `${validation.validCount} pelanggan valid diekspor; ${validation.invalidCount} pelanggan bermasalah dilewati.`
        : `${validation.validCount} pelanggan berhasil diekspor ke format Megadata.`;

    const ins = await dbRun(
        `INSERT INTO megadata_migration_history (
            admin_username, selected_count, valid_count, exported_count, skipped_count,
            filename, file_path, customer_ids_json, customer_summary_json, config_snapshot_json,
            status, notes
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            String(adminUsername || 'admin'),
            validation.selectedCount,
            validation.validCount,
            validation.validCount,
            validation.invalidCount,
            filename,
            relPath,
            JSON.stringify(exportedIds),
            JSON.stringify(customerSummary),
            JSON.stringify(configSnapshot),
            status,
            notes
        ]
    );

    return {
        success: true,
        historyId: ins.lastID,
        filename,
        selectedCount: validation.selectedCount,
        exportedCount: validation.validCount,
        skippedCount: validation.invalidCount,
        status,
        notes
    };
}

/* ------------------------------------------------------------------ */
/* History Retrieval & Safe File Download                              */
/* ------------------------------------------------------------------ */
async function listHistory(limit = 50) {
    await ensureTables();
    const rows = await dbAll(
        `SELECT id, exported_at, admin_username, selected_count, valid_count, exported_count,
                skipped_count, filename, file_path, status, notes
         FROM megadata_migration_history
         ORDER BY id DESC
         LIMIT ?`,
        [Math.min(Math.max(Number(limit) || 50, 1), 200)]
    );
    return rows.map((r) => {
        const abs = path.resolve(ROOT_DIR, r.file_path || '');
        const fileAvailable = abs.startsWith(path.resolve(EXPORT_DIR)) && fs.existsSync(abs);
        return {
            id: r.id,
            exported_at: r.exported_at,
            admin_username: r.admin_username,
            selected_count: r.selected_count,
            valid_count: r.valid_count,
            exported_count: r.exported_count,
            skipped_count: r.skipped_count,
            filename: r.filename,
            status: r.status,
            notes: r.notes,
            file_available: fileAvailable
        };
    });
}

async function getHistoryDetail(historyId) {
    await ensureTables();
    const row = await dbGet('SELECT * FROM megadata_migration_history WHERE id = ?', [historyId]);
    if (!row) return null;
    const abs = path.resolve(ROOT_DIR, row.file_path || '');
    const fileAvailable = abs.startsWith(path.resolve(EXPORT_DIR)) && fs.existsSync(abs);
    return {
        id: row.id,
        exported_at: row.exported_at,
        admin_username: row.admin_username,
        selected_count: row.selected_count,
        valid_count: row.valid_count,
        exported_count: row.exported_count,
        skipped_count: row.skipped_count,
        filename: row.filename,
        status: row.status,
        notes: row.notes,
        file_available: fileAvailable,
        customer_ids: safeJsonParse(row.customer_ids_json, []),
        customers: safeJsonParse(row.customer_summary_json, []),
        config: safeJsonParse(row.config_snapshot_json, {})
    };
}

async function getHistoryFile(historyId) {
    await ensureTables();
    const row = await dbGet('SELECT id, filename, file_path FROM megadata_migration_history WHERE id = ?', [historyId]);
    if (!row) return null;
    const abs = path.resolve(ROOT_DIR, row.file_path || '');
    if (!abs.startsWith(path.resolve(EXPORT_DIR))) return null;
    if (!fs.existsSync(abs)) return { missing: true, filename: row.filename };
    return {
        id: row.id,
        filename: row.filename,
        buffer: fs.readFileSync(abs)
    };
}

module.exports = {
    DEFAULT_KODE_MITRA,
    MEGADATA_COLUMNS,
    CONNECTION_OPTIONS,
    SERVICE_TYPE_OPTIONS,
    BILLING_GROUP_OPTIONS,
    EXPORT_DIR,
    ensureTables,
    getInitialMegadataPackageId,
    buildCustomerNumber14,
    getSavedConfig,
    saveConfig,
    prepareMigration,
    validateAndBuildRows,
    buildMegadataWorkbook,
    executeExport,
    listHistory,
    getHistoryDetail,
    getHistoryFile
};
