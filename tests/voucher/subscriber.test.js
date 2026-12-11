const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-'));
process.env.DB_PATH = path.join(dir, 'test.db');

// Router dan pengaturan tiruan: tidak ada koneksi ke MikroTik asli.
const settings = { voucher_gratis_profile: 'gratis' };
let users = [];
let sessions = [];
let down = false;
let seq = 0;
const conn = {
    async write(cmd, params = []) {
        const arg = Object.fromEntries(params.map((p) => p.slice(1).split(/=(.*)/s).slice(0, 2)).filter(([k]) => k));
        const query = Object.fromEntries(params.filter((p) => p.startsWith('?')).map((p) => p.slice(1).split('=')));
        if (cmd === '/ip/hotspot/user/print') return users.filter((u) => !query.name || u.name === query.name).map((u) => ({ ...u }));
        if (cmd === '/ip/hotspot/user/add') { users.push({ '.id': `*${++seq}`, disabled: 'false', ...arg }); return []; }
        if (cmd === '/ip/hotspot/user/set') {
            const u = users.find((x) => x['.id'] === arg['.id']);
            if (arg.disabled) u.disabled = arg.disabled === 'yes' ? 'true' : 'false';
            if (arg.profile) u.profile = arg.profile;
            if (arg.name) u.name = arg.name;
            return [];
        }
        if (cmd === '/ip/hotspot/user/remove') { users = users.filter((u) => u['.id'] !== arg['.id']); return []; }
        if (cmd === '/ip/hotspot/active/print') return sessions.filter((s) => s.user === query.user);
        if (cmd === '/ip/hotspot/active/remove') { sessions = sessions.filter((s) => s['.id'] !== arg['.id']); return []; }
        throw new Error('perintah tak dikenal ' + cmd);
    },
};
const stub = (rel, exports) => { const file = require.resolve(rel); require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
stub('../../config/mikrotik', { getMikrotikConnection: async () => (down ? null : conn) });
stub('../../config/settingsManager', { getSetting: (k, d) => settings[k] ?? d });
stub('../../config/logger', { info() {}, warn() {}, error() {} });

const { dbRun, dbGet } = require('../../services/dbService');
const voucher = require('../../services/subscriberVoucher');

const customer = (id, status = 'active') => ({ id, status, router_id: 1 });
const setStatus = (id, status) => dbRun('UPDATE customers SET status = ? WHERE id = ?', [status, id]);

test.before(async () => {
    await dbRun('CREATE TABLE routers (id INTEGER PRIMARY KEY, auth_mode TEXT, is_active INTEGER)');
    await dbRun('INSERT INTO routers VALUES (1, NULL, 1)');
    await dbRun('CREATE TABLE customers (id INTEGER PRIMARY KEY, status TEXT)');
    for (const id of [1, 2, 3]) await dbRun('INSERT INTO customers VALUES (?, ?)', [id, 'active']);
});

test('satu pelanggan hanya satu akun, walau tombol ditekan berulang', async () => {
    const [a, b] = await Promise.all([voucher.generate(customer(1)), voucher.generate(customer(1))]);
    assert.deepStrictEqual(a, b);
    assert.strictEqual(users.length, 1);
    assert.strictEqual(users[0].profile, 'gratis');
});

test('isolir menonaktifkan dan memutus, lunas mengaktifkan lagi', async () => {
    sessions = [{ '.id': '*s1', user: users[0].name }];
    await setStatus(1, 'suspended');
    await voucher.sync();
    assert.strictEqual(users[0].disabled, 'true');
    assert.strictEqual(sessions.length, 0);
    await assert.rejects(voucher.generate(customer(1, 'suspended')), { status: 403 });
    await setStatus(1, 'active');
    await voucher.sync();
    assert.strictEqual(users[0].disabled, 'false');
});

test('router mati: tidak ada akun setengah jadi, dan pelanggan lama tidak terhapus', async () => {
    down = true;
    await assert.rejects(voucher.generate(customer(2)), { status: 503 });
    assert.strictEqual(await dbGet('SELECT * FROM subscriber_vouchers WHERE customer_id = 2'), undefined);
    assert.strictEqual((await voucher.sync()).failed, 1);
    down = false;
});

test('akun yang hilang dari router dipasang lagi dengan kode yang sama', async () => {
    const before = users[0].name;
    users = [];
    await voucher.sync();
    assert.strictEqual(users[0].name, before);
});

test('akun milik orang lain tidak diubah', async () => {
    const name = users[0].name;
    users = [{ '.id': '*x', name, comment: 'voucher dibeli', disabled: 'false', profile: '3k' }];
    await setStatus(1, 'suspended');
    assert.strictEqual((await voucher.sync()).failed, 1);
    assert.strictEqual(users[0].disabled, 'false');
    users = [];
    await setStatus(1, 'active');
});

test('profil kosong: tidak ada voucher baru, akun lama tetap mengikuti status', async () => {
    await voucher.sync();
    settings.voucher_gratis_profile = '';
    await assert.rejects(voucher.generate(customer(3)), { status: 409 });
    assert.strictEqual((await voucher.status(customer(3))).available, false);
    await setStatus(1, 'inactive');
    await voucher.sync();
    assert.strictEqual(users[0].disabled, 'true');
    settings.voucher_gratis_profile = 'gratis';
});

test('username memakai nama pelanggan, kembar diberi angka, akun lama tidak ditimpa', async () => {
    users.push({ '.id': '*lain', name: 'budisantoso', comment: 'voucher dibeli' });
    const a = await voucher.generate({ ...customer(2), name: 'Budi Santoso' });
    const b = await voucher.generate({ ...customer(3), name: 'Budi  Santoso.' });
    assert.deepStrictEqual([a.username, b.username], ['budisantoso2', 'budisantoso3']);
    assert.match(a.password, /^[a-z2-9]{6}$/);
});

test('username acak versi awal diganti menjadi nama, password tetap', async () => {
    users = users.filter((u) => u.comment !== 'gratis-pelanggan id:2');
    users.push({ '.id': '*old', name: 'p2abc', comment: 'gratis-pelanggan id:2', disabled: 'false', profile: 'gratis' });
    await dbRun("UPDATE subscriber_vouchers SET username = 'p2abc', password = 'tetap1' WHERE customer_id = 2");
    const v = await voucher.generate({ ...customer(2), name: 'Siti' });
    assert.deepStrictEqual([v.username, v.password], ['siti', 'tetap1']);
    assert.strictEqual(users.find((u) => u['.id'] === '*old').name, 'siti');
    await dbRun('DELETE FROM subscriber_vouchers WHERE customer_id IN (2, 3)');
    users = users.filter((u) => u.comment === 'gratis-pelanggan id:1');
});

test('pelanggan dihapus: akun hotspotnya ikut dihapus', async () => {
    await dbRun('DELETE FROM customers WHERE id = 1');
    assert.strictEqual((await voucher.sync()).removed, 1);
    assert.strictEqual(users.length, 0);
});
