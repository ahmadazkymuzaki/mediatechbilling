const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pppoe-pwd-sync-'));
process.env.DB_PATH = path.join(dir, 'test.db');

// Ganti modul berat dengan tiruan: billing manager tidak dipakai fungsi ini, router dibaca dari stub
const stub = (rel, exports) => {
    const file = require.resolve(rel);
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
const router = { response: { success: true, data: [] }, beforeReturn: null };
stub('../../config/billing', {});
const audits = [];
stub('../../routes/adminAuth', { adminAuth: (req, res, next) => next() });
stub('../../services/auditService', { async logAdminAction(...args) { audits.push(args); } });
stub('../../config/mikrotik', {
    async getPPPoEUsers() {
        if (router.beforeReturn) await router.beforeReturn();
        return router.response;
    }
});

const { dbRun, dbAll } = require('../../services/dbService');
const sync = require('../../services/mikrotikSync');

const secret = (name, password, router_id = 3) => ({ id: `*${name}`, name, password, profile: 'Paket20Mbps', router_id, router_name: 'MEDIATECH' });

async function seed(rows) {
    await dbRun('DROP TABLE IF EXISTS customers');
    await dbRun(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, status TEXT, pppoe_username TEXT, pppoe_password TEXT, router_id INTEGER, updated_at TEXT)`);
    await dbRun('DROP TABLE IF EXISTS routers');
    await dbRun('CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT)');
    await dbRun("INSERT INTO routers (id, name) VALUES (3, 'MEDIATECH'), (4, 'KAUR')");
    for (const r of rows) {
        await dbRun('INSERT INTO customers (id, name, status, pppoe_username, pppoe_password, router_id) VALUES (?, ?, ?, ?, ?, ?)',
            [r.id, r.name || `Pelanggan ${r.id}`, r.status || 'active', r.u, r.pp ?? null, 'router_id' in r ? r.router_id : 3]);
    }
}
const passwords = async () => Object.fromEntries((await dbAll('SELECT id, pppoe_password FROM customers')).map(r => [r.id, r.pppoe_password]));

test('pratinjau menghitung selisih tanpa mengubah billing dan tanpa membocorkan password', async () => {
    await seed([
        { id: 1, u: 'budi', pp: '123456' },
        { id: 2, u: 'sari', pp: null },
        { id: 3, u: 'eko', pp: 'eko' },
        { id: 4, u: 'tono', pp: 'lama' },
        { id: 5, u: 'hilang', pp: '123456' },
        { id: 6, u: 'dihapus', pp: '123456', status: 'deleted' }
    ]);
    router.beforeReturn = null;
    router.response = { success: true, data: [secret('budi', 'budi'), secret('sari', 'sari'), secret('eko', 'eko'), secret('tono', 'Rahasia#9'), secret('dihapus', 'dihapus')] };

    const before = await passwords();
    const res = await sync.syncPasswordsFromRouter('all', { apply: false });

    assert.strictEqual(res.applied, false);
    assert.deepStrictEqual(
        { perlu: res.summary.perluDiperbarui, sama: res.summary.sudahSama, hilang: res.summary.tidakAdaDiRouter, diperbarui: res.summary.diperbarui },
        { perlu: 3, sama: 1, hilang: 1, diperbarui: 0 }
    );
    assert.deepStrictEqual(res.before, { kosong: 1, default123456: 1, lainnya: 1 });
    assert.deepStrictEqual(res.items.map(i => [i.pppoe_username, i.billing_was, i.router_is_username]),
        [['budi', 'default123456', true], ['sari', 'kosong', true], ['tono', 'lainnya', false]]);
    assert.deepStrictEqual(await passwords(), before);
    // Tidak ada nilai password di respons ("default123456" hanya label kategori)
    const json = JSON.stringify(res);
    for (const pw of ['Rahasia#9', '"123456"', '"lama"']) assert.ok(!json.includes(pw), `respons memuat ${pw}`);
    for (const item of res.items) assert.ok(!Object.keys(item).some(k => /pass|pwd/i.test(k)), 'item memuat kolom password');
});

test('terapkan hanya menyalin password router, lalu pratinjau berikutnya bersih', async () => {
    const res = await sync.syncPasswordsFromRouter('all', { apply: true });
    assert.strictEqual(res.summary.diperbarui, 3);
    assert.strictEqual(res.summary.gagal, 0);
    assert.deepStrictEqual(await passwords(), { 1: 'budi', 2: 'sari', 3: 'eko', 4: 'Rahasia#9', 5: '123456', 6: '123456' });

    const again = await sync.syncPasswordsFromRouter('all', { apply: false });
    assert.strictEqual(again.summary.perluDiperbarui, 0);
    assert.strictEqual(again.summary.sudahSama, 4);
});

test('password yang tidak terkirim dari router tidak menimpa billing', async () => {
    await seed([{ id: 1, u: 'budi', pp: '123456' }, { id: 2, u: 'sari', pp: '123456' }]);
    router.response = { success: true, data: [{ ...secret('budi', undefined) }, secret('sari', '')] };
    const res = await sync.syncPasswordsFromRouter('all', { apply: true });
    assert.strictEqual(res.summary.passwordTidakTerbaca, 2);
    assert.strictEqual(res.summary.diperbarui, 0);
    assert.deepStrictEqual(await passwords(), { 1: '123456', 2: '123456' });
});

test('akun di dua router memakai router pelanggan, tanpa router_id dilewati', async () => {
    await seed([{ id: 1, u: 'budi', pp: '123456', router_id: 4 }, { id: 2, u: 'sari', pp: '123456', router_id: null }]);
    router.response = { success: true, data: [secret('budi', 'budi-mt', 3), secret('budi', 'budi', 4), secret('sari', 'a', 3), secret('sari', 'b', 4)] };
    const res = await sync.syncPasswordsFromRouter('all', { apply: true });
    assert.strictEqual(res.summary.diperbarui, 1);
    assert.strictEqual(res.summary.ganda, 1);
    assert.deepStrictEqual(await passwords(), { 1: 'budi', 2: '123456' });
});

test('perubahan billing saat proses berjalan tidak ditimpa', async () => {
    await seed([{ id: 1, u: 'budi', pp: '123456' }]);
    router.response = { success: true, data: [secret('budi', 'budi')] };
    router.beforeReturn = () => dbRun("UPDATE customers SET pppoe_password = 'diubah-admin' WHERE id = 1");
    const res = await sync.syncPasswordsFromRouter('all', { apply: true });
    router.beforeReturn = null;
    assert.strictEqual(res.summary.diperbarui, 0);
    assert.strictEqual(res.summary.gagal, 1);
    assert.deepStrictEqual(await passwords(), { 1: 'diubah-admin' });
});

test('router gagal dibaca: berhenti dengan error tanpa mengubah billing', async () => {
    await seed([{ id: 1, u: 'budi', pp: '123456' }]);
    router.response = { success: false, message: 'koneksi ditolak', data: [] };
    await assert.rejects(() => sync.syncPasswordsFromRouter('all', { apply: true }), /koneksi ditolak/);
    await assert.rejects(() => sync.syncPasswordsFromRouter(99, { apply: true }), /Router tidak ditemukan/);
    assert.deepStrictEqual(await passwords(), { 1: '123456' });
});

test('endpoint: pratinjau tidak mencatat audit, terapkan mencatat ringkasan tanpa password', async () => {
    const express = require('express');
    const request = require('supertest');
    const app = express();
    app.use(express.urlencoded({ extended: true }));
    app.use('/admin/sync', require('../../routes/adminSync'));

    await seed([{ id: 1, u: 'budi', pp: '123456' }, { id: 2, u: 'sari', pp: null }]);
    router.response = { success: true, data: [secret('budi', 'Rahasia#9'), secret('sari', 'sari')] };
    audits.length = 0;

    const preview = await request(app).post('/admin/sync/passwords-from-router').type('form').send({ routerId: 'all', apply: 'false' });
    assert.strictEqual(preview.status, 200);
    assert.strictEqual(preview.body.data.summary.perluDiperbarui, 2);
    assert.strictEqual(audits.length, 0);
    assert.deepStrictEqual(await passwords(), { 1: '123456', 2: null });

    const applied = await request(app).post('/admin/sync/passwords-from-router').type('form').send({ routerId: 'all', apply: 'true' });
    assert.strictEqual(applied.status, 200);
    assert.strictEqual(applied.body.data.summary.diperbarui, 2);
    assert.ok(!JSON.stringify(applied.body).includes('Rahasia#9'));
    assert.strictEqual(audits.length, 1);
    assert.ok(!JSON.stringify(audits[0].slice(1)).includes('Rahasia#9'));
    assert.deepStrictEqual(audits[0][5].afterData.customer_ids, [1, 2]);

    router.response = { success: false, message: 'koneksi ditolak' };
    const failed = await request(app).post('/admin/sync/passwords-from-router').type('form').send({ routerId: 'all', apply: 'true' });
    assert.strictEqual(failed.status, 500);
    assert.strictEqual(failed.body.success, false);
});
