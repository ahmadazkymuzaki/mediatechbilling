/**
 * Laporan kualitas data peta (dry-run, HANYA MEMBACA; tidak mengubah data apa pun).
 * `db` cukup punya all(sql, params, cb) seperti sqlite3.
 */
const { listUnplaced, validPoint, isDefaultPoint } = require('./mapLayers');

const DEF_LAT = -6.2088;
const DEF_LNG = 106.8456;
const OUTLIER_KM = 30;
const MAX_ROWS = 5000;

const all = (db, sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
});

const VALID_CUST = `latitude IS NOT NULL AND longitude IS NOT NULL
    AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180
    AND NOT (latitude = 0 AND longitude = 0)`;
const DEFAULT_CUST = `ABS(latitude - ${DEF_LAT}) < 0.0001 AND ABS(longitude - ${DEF_LNG}) < 0.0001`;

function haversineKm(a, b) {
    const R = 6371, rad = (d) => (d * Math.PI) / 180;
    const dLat = rad(b[0] - a[0]), dLng = rad(b[1] - a[1]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
}

const median = (arr) => {
    const s = arr.slice().sort((x, y) => x - y);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

async function outlierCustomers(db) {
    const rows = await all(db, `SELECT id, name, latitude, longitude FROM customers WHERE ${VALID_CUST} AND NOT (${DEFAULT_CUST})`);
    if (rows.length < 5) return [];
    const center = [median(rows.map(r => Number(r.latitude))), median(rows.map(r => Number(r.longitude)))];
    return rows
        .map(r => ({ id: r.id, name: r.name, latitude: r.latitude, longitude: r.longitude, jarak_km: Math.round(haversineKm(center, [Number(r.latitude), Number(r.longitude)]) * 10) / 10 }))
        .filter(r => r.jarak_km > OUTLIER_KM);
}

const CHECKS = [
    { key: 'cust_no_coords', title: 'Pelanggan tanpa koordinat', severity: 'warn',
      hint: 'Isi lokasi dari halaman pelanggan atau aplikasi teknisi.',
      run: (db) => all(db, 'SELECT id, name, phone FROM customers WHERE latitude IS NULL OR longitude IS NULL ORDER BY name') },
    { key: 'cust_default', title: 'Pelanggan di titik default (Jakarta)', severity: 'warn',
      hint: 'Lokasi belum diisi; peta menyembunyikannya secara default.',
      run: (db) => all(db, `SELECT id, name, phone FROM customers WHERE ${DEFAULT_CUST} ORDER BY name`) },
    { key: 'cust_invalid', title: 'Pelanggan dengan koordinat tidak valid', severity: 'error',
      hint: 'Koordinat di luar rentang, 0,0, atau bukan angka.',
      run: (db) => all(db, `SELECT id, name, latitude, longitude FROM customers
          WHERE latitude IS NOT NULL AND longitude IS NOT NULL AND NOT (${VALID_CUST}) ORDER BY name`) },
    { key: 'cust_outlier', title: `Pelanggan jauh dari pusat layanan (> ${OUTLIER_KM} km)`, severity: 'warn',
      hint: 'Kemungkinan salah ketik koordinat.', run: outlierCustomers },
    { key: 'cust_orphan_odp', title: 'Pelanggan dengan ODP yang tidak ada (yatim)', severity: 'error',
      hint: 'odp_id menunjuk ODP yang sudah dihapus atau salah isi.',
      run: (db) => all(db, `SELECT c.id, c.name, c.odp_id FROM customers c
          WHERE c.odp_id IS NOT NULL AND c.odp_id <> 0 AND c.odp_id NOT IN (SELECT id FROM odps) ORDER BY c.name`) },
    { key: 'cust_no_odp', title: 'Pelanggan berkoordinat tapi belum punya ODP', severity: 'info',
      hint: 'Hubungkan ke ODP agar jalur kabel dan kapasitas port akurat.',
      run: (db) => all(db, `SELECT id, name FROM customers WHERE (odp_id IS NULL OR odp_id = 0) AND ${VALID_CUST} AND NOT (${DEFAULT_CUST}) ORDER BY name`) },
    { key: 'cust_dup_coords', title: 'Beberapa pelanggan di koordinat yang sama', severity: 'info',
      hint: 'Wajar bila satu bangunan; selain itu periksa salin-tempel koordinat.',
      run: (db) => all(db, `SELECT ROUND(latitude, 6) AS latitude, ROUND(longitude, 6) AS longitude, COUNT(*) AS jumlah, GROUP_CONCAT(name, ' | ') AS nama
          FROM customers WHERE ${VALID_CUST} AND NOT (${DEFAULT_CUST})
          GROUP BY ROUND(latitude, 6), ROUND(longitude, 6) HAVING COUNT(*) > 1 ORDER BY jumlah DESC`) },
    { key: 'odp_no_coords', title: 'ODP/ODC tanpa koordinat valid', severity: 'error',
      hint: 'Tanpa koordinat tidak tampil di peta dan kabelnya tidak tergambar.',
      run: async (db) => (await all(db, 'SELECT id, name, code, latitude, longitude FROM odps ORDER BY name'))
          .filter(r => !validPoint(r.latitude, r.longitude)) },
    { key: 'odp_dup_coords', title: 'ODP di koordinat yang sama', severity: 'warn',
      hint: 'Dua ODP bertumpuk menyulitkan pemilihan di peta.',
      run: (db) => all(db, `SELECT ROUND(latitude, 6) AS latitude, ROUND(longitude, 6) AS longitude, COUNT(*) AS jumlah, GROUP_CONCAT(name, ' | ') AS nama
          FROM odps WHERE latitude IS NOT NULL AND longitude IS NOT NULL
          GROUP BY ROUND(latitude, 6), ROUND(longitude, 6) HAVING COUNT(*) > 1`) },
    { key: 'odp_ports_mismatch', title: 'Port terpakai ODP tidak sama dengan jumlah pelanggan', severity: 'warn',
      hint: 'used_ports dicatat manual; bandingkan dengan pelanggan yang terhubung.',
      run: (db) => all(db, `SELECT o.id, o.name, o.used_ports, (SELECT COUNT(*) FROM customers c WHERE c.odp_id = o.id) AS pelanggan_terhubung
          FROM odps o WHERE COALESCE(o.used_ports, 0) <> (SELECT COUNT(*) FROM customers c WHERE c.odp_id = o.id) ORDER BY o.name`) },
    { key: 'odp_over_capacity', title: 'ODP melebihi kapasitas', severity: 'error',
      hint: 'Pelanggan terhubung atau port terpakai lebih besar dari kapasitas.',
      run: (db) => all(db, `SELECT o.id, o.name, o.capacity, o.used_ports, (SELECT COUNT(*) FROM customers c WHERE c.odp_id = o.id) AS pelanggan_terhubung
          FROM odps o WHERE o.capacity > 0 AND (o.used_ports > o.capacity OR (SELECT COUNT(*) FROM customers c WHERE c.odp_id = o.id) > o.capacity)`) },
    { key: 'cable_orphan', title: 'Jalur kabel akses yatim', severity: 'error',
      hint: 'Pelanggan atau ODP pada jalur sudah tidak ada.',
      run: (db) => all(db, `SELECT cr.id, cr.customer_id, cr.odp_id FROM cable_routes cr
          WHERE cr.customer_id NOT IN (SELECT id FROM customers) OR cr.odp_id NOT IN (SELECT id FROM odps)`) },
    { key: 'cable_no_coords', title: 'Jalur kabel akses tanpa koordinat ujung', severity: 'warn',
      hint: 'Pelanggan atau ODP pada jalur belum punya lokasi, jadi garis tidak tergambar.',
      run: (db) => all(db, `SELECT cr.id, c.name AS pelanggan, o.name AS odp FROM cable_routes cr
          JOIN customers c ON cr.customer_id = c.id JOIN odps o ON cr.odp_id = o.id
          WHERE c.latitude IS NULL OR c.longitude IS NULL OR o.latitude IS NULL OR o.longitude IS NULL`) },
    { key: 'backbone_orphan', title: 'Jalur backbone dengan ODP yang tidak ada', severity: 'error',
      hint: 'Ujung segmen atau koneksi menunjuk ODP yang hilang.',
      run: async (db) => {
          const a = await all(db, `SELECT id, 'network_segments' AS tabel, start_odp_id AS odp_a, end_odp_id AS odp_b FROM network_segments
              WHERE start_odp_id NOT IN (SELECT id FROM odps) OR end_odp_id NOT IN (SELECT id FROM odps)`);
          const b = await all(db, `SELECT id, 'odp_connections' AS tabel, from_odp_id AS odp_a, to_odp_id AS odp_b FROM odp_connections
              WHERE from_odp_id NOT IN (SELECT id FROM odps) OR to_odp_id NOT IN (SELECT id FROM odps)`);
          return a.concat(b);
      } },
    { key: 'pole_invalid', title: 'Tiang dengan koordinat tidak valid', severity: 'error',
      hint: 'Tiang tidak tampil di peta.',
      run: async (db) => (await all(db, 'SELECT id, pole_code, latitude, longitude FROM poles')).filter(r => !validPoint(r.latitude, r.longitude)) },
    { key: 'device_unplaced', title: 'OLT / Access Point belum punya lokasi', severity: 'info',
      hint: 'Tempatkan lewat Tambah Data > Tempatkan OLT / AP di Peta.', run: (db) => listUnplaced(db) },
    { key: 'coverage_same_coords', title: 'Area coverage dengan koordinat sama', severity: 'info',
      hint: 'Titik pusat area belum diisi sendiri-sendiri.',
      run: (db) => all(db, `SELECT latitude, longitude, COUNT(*) AS jumlah, GROUP_CONCAT(name, ' | ') AS nama FROM coverage_areas
          WHERE latitude IS NOT NULL GROUP BY latitude, longitude HAVING COUNT(*) > 1`) },
    { key: 'onu_unlinked', title: 'ONU di OLT yang belum terhubung ke pelanggan', severity: 'info',
      hint: 'Hubungkan ONU ke pelanggan agar status live muncul di peta.',
      run: (db) => all(db, 'SELECT id, olt_id, sn, name FROM olt_onus WHERE customer_id IS NULL ORDER BY olt_id, id') }
];

const CHECK_KEYS = CHECKS.map(c => c.key);

async function runCheck(db, check) {
    try {
        const rows = await check.run(db);
        return { rows, error: null };
    } catch (e) {
        return { rows: [], error: e.message };
    }
}

/** Ringkasan semua pemeriksaan + contoh baris (maks. `sample`). */
async function buildReport(db, sample = 10) {
    const items = [];
    for (const c of CHECKS) {
        const { rows, error } = await runCheck(db, c);
        items.push({ key: c.key, title: c.title, severity: c.severity, hint: c.hint,
            count: rows.length, sample: rows.slice(0, sample), unavailable: !!error });
    }
    return { generatedAt: new Date().toISOString(), items };
}

async function getCheckRows(db, key) {
    const check = CHECKS.find(c => c.key === key);
    if (!check) return null;
    const { rows } = await runCheck(db, check);
    return rows.slice(0, MAX_ROWS);
}

/** CSV aman: sel yang diawali = + - @ diberi tanda kutip agar tidak dieksekusi sebagai rumus. */
function toCsv(rows) {
    if (!rows.length) return '﻿tidak ada data\r\n';
    const cols = Array.from(rows.reduce((set, r) => { Object.keys(r).forEach(k => set.add(k)); return set; }, new Set()));
    const cell = (v) => {
        let t = v === null || v === undefined ? '' : String(v);
        if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
        return /[",\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
    };
    return '﻿' + [cols.join(',')].concat(rows.map(r => cols.map(c => cell(r[c])).join(','))).join('\r\n') + '\r\n';
}

module.exports = { buildReport, getCheckRows, toCsv, CHECK_KEYS, haversineKm, OUTLIER_KM };
