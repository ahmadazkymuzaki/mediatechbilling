const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulk-import-'));
process.env.DB_PATH = path.join(dir, 'test.db');

const stub = (rel, exports) => {
    const file = require.resolve(rel);
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

const { dbRun, dbAll, dbGet } = require('../../services/dbService');
const phone = require('../../utils/phone');

// Router tiruan lewat hasil scan: daftar akun yang hanya ada di MikroTik (dengan password)
let illegal = [];
let scans = 0;
let lastScan;
stub('../../services/mikrotikSync', { async scanPppoe(routerId) {
    scans++; lastScan = routerId;
    return { illegal: illegal.filter((s) => !routerId || !s.router_id || s.router_id === Number(routerId)).map((s) => ({ ...s })) };
} });

// createCustomer tiruan: kolom dan aturan UNIQUE sama, nomor HP diubah seperti aslinya (toE164)
stub('../../config/billing', {
    async createCustomer(c) {
        // aturan yang sama dengan config/billing.js
        if (typeof c.name !== 'string' || /^\d+$/.test(c.name)) throw new Error('Nama pelanggan tidak valid');
        if (!c.phone || c.phone.startsWith('INV-')) throw new Error('Nomor telepon tidak valid');
        const stored = phone.parsePhone(c.phone, 'ID').valid ? phone.parsePhone(c.phone, 'ID').e164 : (phone.toE164(c.phone, 'ID') || c.phone);
        const r = await dbRun(`INSERT INTO customers (username, name, phone, pppoe_username, pppoe_password, pppoe_profile, package_id, status, is_free, auto_suspension,
            billing_day, coverage_area_id, router_id, registration_source, address, email) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [c.username, c.name, stored, c.pppoe_username, c.pppoe_password, c.pppoe_profile, c.package_id, c.status, c.is_free, c.auto_suspension,
            c.billing_day, c.coverage_area_id, c.router_id, c.registration_source, c.address, c.email]);
        return { id: r.lastID, ...c };
    }
});
stub('../../routes/adminAuth', { adminAuth: (req, res, next) => next() });
const audits = [];
stub('../../services/auditService', { async logAdminAction(...args) { audits.push(args); } });

const bulk = require('../../services/pppoeBulkImport');
const { nameFromUsername, billingDayFrom, detectArea, loginSlug } = bulk._internal;

async function seed() {
    for (const t of ['customers', 'packages', 'coverage_areas', 'routers']) await dbRun(`DROP TABLE IF EXISTS ${t}`);
    await dbRun('CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT)');
    await dbRun('CREATE TABLE coverage_areas (id INTEGER PRIMARY KEY, name TEXT)');
    await dbRun('CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, pppoe_profile TEXT, router_id INTEGER, price REAL, is_active INTEGER)');
    await dbRun(`CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL, phone TEXT NOT NULL UNIQUE,
        pppoe_username TEXT, pppoe_password TEXT, pppoe_profile TEXT, package_id INTEGER, status TEXT, is_free INTEGER DEFAULT 0, auto_suspension INTEGER DEFAULT 1,
        billing_day INTEGER, coverage_area_id INTEGER, router_id INTEGER, registration_source TEXT, address TEXT, email TEXT)`);
    await dbRun("INSERT INTO routers VALUES (3, 'MEDIATECH'), (4, 'CADANGAN')");
    await dbRun("INSERT INTO coverage_areas VALUES (15, 'Kaliontong'), (34, 'Kaliwedi'), (31, 'Kaliwedi Legok'), (18, 'Celiling')");
    await dbRun(`INSERT INTO packages VALUES (49, 'Paket Up To 10 Mbps', 'Paket10Mbps', 3, 165000, 1), (89, 'Test', 'Paket10Mbps', 3, 0, 1),
        (50, 'Paket Up To 20 Mbps', 'Paket20Mbps', 3, 220000, 1), (77, 'Paket lama', 'Paket10Mbps', 3, 1, 0)`);
    // pelanggan lama: paket 49 paling banyak dipakai; username login dawir.nusajati sudah ada (meski dihapus)
    await dbRun(`INSERT INTO customers (username, name, phone, pppoe_username, package_id, status) VALUES
        ('a', 'A', '+6281200000001', 'a-lama', 49, 'active'), ('b', 'B', '+6281200000002', 'b-lama', 49, 'active'),
        ('dawir.nusajati', 'Dawir Lama', '+6281200000003', 'dawir-lama', 89, 'deleted'), ('sys', 'Sistem', '0000000000', NULL, NULL, 'active')`);
    illegal = [
        { name: '20-DawirNusajati', password: 'rahasia-1', profile: 'Paket10Mbps', active: true },
        { name: 'Free-JuliKaliontong', password: 'rahasia-2', profile: 'default', active: false },
        { name: '5-IndraSantosaCeliling', password: 'rahasia-3', profile: 'Paket20Mbps', active: true },
        { name: 'TokoKaliwediLegok', password: '', profile: 'Paket10Mbps', active: false },
        { name: '1234', password: 'rahasia-5', profile: 'Paket10Mbps', active: false }
    ];
}

test('tebakan dari username: nama, tanggal tagihan, wilayah', () => {
    assert.strictEqual(nameFromUsername('20-DawirNusajati'), 'Dawir Nusajati');
    assert.strictEqual(nameFromUsername('Free-JuliKaliontong'), 'Free Juli Kaliontong');
    assert.strictEqual(billingDayFrom('20-DawirNusajati'), 20);
    assert.strictEqual(billingDayFrom('5-Indra'), 5);
    assert.strictEqual(billingDayFrom('31-Indra'), 20);
    assert.strictEqual(billingDayFrom('Free-Juli'), 20);
    const areas = [{ id: 34, name: 'Kaliwedi' }, { id: 31, name: 'Kaliwedi Legok' }, { id: 15, name: 'Kaliontong' }];
    assert.strictEqual(detectArea('TokoKaliwediLegok', areas).id, 31, 'nama terpanjang menang');
    assert.strictEqual(detectArea('20-DawirNusajati', areas), null);
    assert.strictEqual(loginSlug('Dawir  Nusajati'), 'dawir.nusajati');
});

test('pratinjau: tanpa password, paket dari profil (paling banyak dipakai), wilayah dan tanggal tagihan', async () => {
    await seed();
    const d = await bulk.preview(3);
    assert.ok(!JSON.stringify(d).includes('rahasia'), 'password tidak ikut dikirim');
    const by = Object.fromEntries(d.rows.map((r) => [r.pppoe_username, r]));
    assert.deepStrictEqual(by['20-DawirNusajati'], { pppoe_username: '20-DawirNusajati', router_id: 3, router_name: '', profile: 'Paket10Mbps', active: true, name: 'Dawir Nusajati', package_id: 49, coverage_area_id: null, billing_day: 20 });
    assert.strictEqual(by['Free-JuliKaliontong'].package_id, null, 'profil default tidak punya paket');
    assert.strictEqual(by['Free-JuliKaliontong'].coverage_area_id, 15);
    assert.strictEqual(by['5-IndraSantosaCeliling'].package_id, 50);
    assert.strictEqual(by['5-IndraSantosaCeliling'].billing_day, 5);
    assert.strictEqual(by.TokoKaliwediLegok.coverage_area_id, 31);
    assert.ok(!d.packages.some((p) => p.id === 77), 'paket nonaktif tidak ditawarkan');
    assert.strictEqual(lastScan, 3);
    await bulk.preview('all');
    assert.strictEqual(lastScan, null, 'semua router: scan tanpa router');
    await assert.rejects(() => bulk.preview(9), /Router tidak ditemukan/);
});

test('impor: pelanggan gratis dengan nomor kosong unik, password dari router, dan dilewati bila tidak aman', async () => {
    const items = [
        { pppoe_username: '20-DawirNusajati', name: 'Dawir Nusajati', package_id: 49 },
        { pppoe_username: 'Free-JuliKaliontong', name: '<b>Juli</b>', package_id: 49, coverage_area_id: 15 },
        { pppoe_username: '5-IndraSantosaCeliling', package_id: null },
        { pppoe_username: 'TokoKaliwediLegok', name: 'Toko', package_id: 50, coverage_area_id: 31 },
        { pppoe_username: '1234', name: '', package_id: 49 },
        { pppoe_username: '20-DawirNusajati', package_id: 49 },
        { pppoe_username: 'tidak-ada', package_id: 49 },
        { pppoe_username: '5-IndraSantosaCeliling', package_id: 50, coverage_area_id: 999 }
    ];
    const r = await bulk.importAccounts(3, items, { free: true });
    assert.deepStrictEqual(r.created.map((c) => c.pppoe_username), ['20-DawirNusajati', 'Free-JuliKaliontong', 'TokoKaliwediLegok', '1234']);
    assert.deepStrictEqual(r.skipped.map((s) => s.reason), ['Paket belum dipilih', 'Sudah terdaftar di billing', 'Tidak ada lagi di daftar akun ilegal router', 'Wilayah tidak ditemukan']);
    const rows = await dbAll("SELECT * FROM customers WHERE registration_source = 'sync_pppoe_bulk' ORDER BY id");
    const by = Object.fromEntries(rows.map((c) => [c.pppoe_username, c]));
    const d = by['20-DawirNusajati'];
    assert.deepStrictEqual([d.name, d.username, d.phone, d.pppoe_password, d.pppoe_profile, d.package_id, d.status, d.is_free, d.auto_suspension, d.billing_day, d.router_id, d.address],
        ['Dawir Nusajati', 'dawir.nusajati.2', '+62000000001', 'rahasia-1', 'Paket10Mbps', 49, 'active', 1, 0, 20, 3, '-']);
    assert.deepStrictEqual([by['Free-JuliKaliontong'].name, by['Free-JuliKaliontong'].coverage_area_id, by['Free-JuliKaliontong'].phone], ['b Juli /b', 15, '+62000000002']);
    assert.strictEqual(by.TokoKaliwediLegok.pppoe_password, 'TokoKaliwediLegok', 'password kosong di router -> username');
    assert.deepStrictEqual([by['1234'].name, by['1234'].username, by['1234'].phone], ['Pelanggan 1234', 'pelanggan.1234', '+62000000004'], 'nama angka saja diberi awalan');
    assert.strictEqual(new Set(rows.map((c) => c.phone)).size, rows.length);
    for (const c of rows) assert.strictEqual(phone.toWhatsAppJid(c.phone), null, `${c.phone} tidak boleh dikirimi WhatsApp`);
    assert.strictEqual((await dbGet("SELECT phone FROM customers WHERE username = 'sys'")).phone, '0000000000', 'nomor kosong sistem tidak dipakai ulang');
});

test('impor tanpa tanda gratis: tagihan dan isolir otomatis aktif; batas jumlah dan isian kosong ditolak', async () => {
    illegal.push({ name: 'BayarSendiri', password: 'rahasia-6', profile: 'Paket20Mbps', active: true });
    const r = await bulk.importAccounts(3, [{ pppoe_username: 'BayarSendiri', package_id: 50 }], { free: false });
    assert.strictEqual(r.created.length, 1);
    const c = await dbGet("SELECT is_free, auto_suspension, phone FROM customers WHERE pppoe_username = 'BayarSendiri'");
    assert.deepStrictEqual([c.is_free, c.auto_suspension, c.phone], [0, 1, '+62000000005']);
    await assert.rejects(() => bulk.importAccounts(3, []), /minimal satu/);
    await assert.rejects(() => bulk.importAccounts(3, Array.from({ length: 201 }, () => ({}))), /Maksimal 200/);
});

test('semua router: router tiap akun dari hasil scan, username kembar di dua router harus dipilih', async () => {
    illegal.push({ name: 'Kembar', password: 'r3', profile: 'Paket10Mbps', router_id: 3, router_name: 'MEDIATECH' },
        { name: 'Kembar', password: 'r4', profile: 'Paket10Mbps', router_id: 4, router_name: 'CADANGAN' });
    const pv = await bulk.preview('all');
    const twins = pv.rows.filter((r) => r.pppoe_username === 'Kembar');
    assert.deepStrictEqual(twins.map((r) => [r.router_id, r.package_id]), [[3, 49], [4, null]], 'paket router 3 tidak ditebak untuk router 4');
    const r = await bulk.importAccounts('all', [{ pppoe_username: 'Kembar', package_id: 49 }, { pppoe_username: 'Kembar', router_id: 4, package_id: 49 }]);
    assert.deepStrictEqual(r.skipped.map((x) => x.reason), ['Username ada di lebih dari satu router']);
    const c = await dbGet("SELECT router_id, pppoe_password FROM customers WHERE pppoe_username = 'Kembar'");
    assert.deepStrictEqual([c.router_id, c.pppoe_password], [4, 'r4']);
    const one = await bulk.importAccounts(4, [{ pppoe_username: 'Kembar', router_id: 3, package_id: 49 }]);
    assert.strictEqual(one.skipped[0].reason, 'Tidak ada lagi di daftar akun ilegal router', 'akun router lain tidak ikut saat scan satu router');
});

test('endpoint: butuh konfirmasi, pratinjau tanpa password, impor dicatat di audit', async () => {
    await seed();
    const express = require('express');
    const request = require('supertest');
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.session = { admin: { id: 1, name: 'tester' } }; next(); });
    app.use('/admin/sync', require('../../routes/adminSync'));

    const pv = await request(app).post('/admin/sync/bulk-import/preview').send({ routerId: 3 });
    assert.strictEqual(pv.status, 200);
    assert.strictEqual(pv.body.data.rows.length, 5);
    assert.ok(!JSON.stringify(pv.body).includes('rahasia'));
    assert.strictEqual((await request(app).post('/admin/sync/bulk-import/preview').send({ routerId: 99 })).status, 404);
    assert.strictEqual((await request(app).post('/admin/sync/bulk-import').send({ routerId: 3, items: [{ pppoe_username: '20-DawirNusajati', package_id: 49 }] })).status, 400);
    const ok = await request(app).post('/admin/sync/bulk-import').send({ routerId: 3, confirm: true, items: [{ pppoe_username: '20-DawirNusajati', package_id: 49 }] });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.data.created.length, 1);
    assert.strictEqual(ok.body.data.free, true);
    const a = audits.at(-1);
    assert.deepStrictEqual([a[1], a[3], a[5].afterData.free, a[5].afterData.customer_ids.length], ['CREATE', 'PPPOE_BULK_IMPORT', true, 1]);
});
