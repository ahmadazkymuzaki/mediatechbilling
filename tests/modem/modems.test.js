const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-'));
process.env.DB_PATH = path.join(dir, 'test.db');

const stub = (rel, exports) => { const file = require.resolve(rel); require.cache[file] = { id: file, filename: file, loaded: true, exports }; };

// MikroTik tiruan: tidak ada koneksi ke router sungguhan.
const secrets = new Map();
const active = new Set();
let routerDown = false;
const conn = {
    async write(command, args = []) {
        const arg = (key) => args.find((a) => a.startsWith(key))?.slice(key.length);
        if (command === '/ppp/secret/print') {
            const name = arg('?name=');
            return [...secrets.values()].filter((s) => !name || s.name === name);
        }
        if (command === '/ppp/secret/set') {
            const secret = [...secrets.values()].find((s) => s['.id'] === arg('=.id=') || s.name === arg('=name='));
            if (arg('=profile=')) secret.profile = arg('=profile=');
            if (arg('=disabled=')) secret.disabled = arg('=disabled=');
            return [];
        }
        if (command === '/ppp/active/print') return active.has(arg('?name=')) ? [{ '.id': arg('?name=') }] : [];
        if (command === '/ppp/active/remove') { active.delete(arg('=.id=')); return []; }
        if (command === '/ppp/profile/print') return [{ '.id': '*P' }];
        return [];
    },
};
const connectFake = async () => { if (routerDown) throw new Error('timeout'); return conn; };

const statuses = [];
stub('../../config/mikrotik', {
    getMikrotikConnection: connectFake,
    setPPPoESecretDisabled: async (name, off) => { secrets.get(name).disabled = off ? 'yes' : 'no'; },
});
stub('../../config/billing', {
    setCustomerStatusById: async (id, status) => statuses.push([id, status]),
    getPackageById: async () => null,
});
stub('../../config/whatsapp-notifications', {});
stub('../../services/auditService', { logAdminAction: async () => {} });
stub('../../services/userNotificationService', { addNotification: async () => {} });
const notices = [];
stub('../../services/adminNotificationService', { addNotification: async (type, title, text) => notices.push(text) });

const { dbRun, dbGet } = require('../../services/dbService');
const modems = require('../../services/customerConnections');
const suspension = require('../../config/serviceSuspension');
// Nama profil isolir mengikuti pengaturan aplikasi.
const ISOLIR = require('../../config/settingsManager').getSetting('isolir_profile', 'isolir');

const customer = { id: 1, name: 'Budi', username: 'budi', pppoe_username: 'budi', pppoe_profile: '10M', status: 'active', router_id: null };
const secret = (name, profile) => { secrets.set(name, { '.id': `*${name}`, name, profile, disabled: 'no' }); };
const state = (name) => `${secrets.get(name).profile}/${secrets.get(name).disabled}`;

test.before(async () => {
    await dbRun('CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY, name TEXT, pppoe_username TEXT)');
    await dbRun("INSERT OR REPLACE INTO customers VALUES (1, 'Budi', 'budi'), (2, 'Sari', 'sari')");
    ['budi', 'budi-lt2', 'budi-toko', 'sari', 'lama'].forEach((n) => secret(n, '10M'));
});

test('tambah: hanya akun yang ada di router dan belum dipakai pelanggan lain', async () => {
    await modems.add({ customer, username: 'budi-lt2', label: 'Lantai 2' });
    await assert.rejects(modems.add({ customer, username: 'tidak-ada' }), { status: 404 });
    await assert.rejects(modems.add({ customer, username: 'SARI' }), { status: 409 });
    await assert.rejects(modems.add({ customer, username: 'BUDI-LT2' }), { status: 409 });
    routerDown = true;
    await assert.rejects(modems.add({ customer, username: 'budi-toko' }), { status: 503 });
    routerDown = false;
    assert.deepStrictEqual(await modems.usernames(), ['budi-lt2']);
});

test('isolir, buka isolir, dan nonaktif lewat jalur asli berlaku ke semua akun', async () => {
    await modems.add({ customer, username: 'budi-toko' });
    active.add('budi-lt2');

    const off = await suspension.suspendCustomerService(customer, 'Telat bayar');
    assert.deepStrictEqual([state('budi'), state('budi-lt2'), state('budi-toko'), state('sari')], [`${ISOLIR}/no`, `${ISOLIR}/no`, `${ISOLIR}/no`, '10M/no']);
    assert.ok(!active.has('budi-lt2'), 'sesi aktif diputus');
    assert.strictEqual(off.results.extra.filter((r) => r.ok).length, 2);

    await suspension.restoreCustomerService(customer, 'Lunas');
    assert.deepStrictEqual([state('budi'), state('budi-lt2'), state('budi-toko')], ['10M/no', '10M/no', '10M/no']);

    await suspension.deactivateCustomerService(customer, 'Berhenti');
    assert.deepStrictEqual([state('budi'), state('budi-lt2'), state('budi-toko')], ['10M/yes', '10M/yes', '10M/yes']);
});

test('akun hilang tidak dibuat ulang, tidak menggagalkan yang lain, dan admin diberi tahu', async () => {
    const hilang = secrets.get('budi-toko');
    secrets.delete('budi-toko');
    notices.length = 0;
    const result = await suspension.suspendCustomerService(customer, 'Telat bayar');
    assert.strictEqual(result.success, true);
    assert.strictEqual(state('budi-lt2').split('/')[0], ISOLIR);
    assert.ok(!secrets.has('budi-toko'));
    assert.match(notices[0], /budi-toko/);
    assert.strictEqual((await dbGet("SELECT last_ok FROM customer_connections WHERE pppoe_username = 'budi-toko'")).last_ok, 0);

    secrets.set('budi-toko', hilang);
    await modems.syncStatus({ ...customer, status: 'suspended' });
    assert.strictEqual(state('budi-toko').split('/')[0], ISOLIR);
});

test('ditambahkan saat pelanggan terisolir: langsung diisolir, profil normal tetap tersimpan', async () => {
    secret('budi-baru', ISOLIR);
    const out = await modems.add({ customer: { ...customer, status: 'suspended' }, username: 'budi-baru' });
    assert.strictEqual(out.applied.ok, true);
    await modems.syncStatus(customer);
    assert.strictEqual(state('budi-baru'), '10M/no');
});

test('lepas hanya milik pelanggan itu dan tidak menyentuh router', async () => {
    const [first] = await modems.list(1);
    await assert.rejects(modems.remove(2, first.id), { status: 404 });
    const before = state(first.pppoe_username);
    await modems.remove(1, first.id);
    assert.strictEqual(state(first.pppoe_username), before);
    assert.ok(!(await modems.usernames()).includes(first.pppoe_username));
});

test('pelanggan tanpa modem tambahan tidak terpengaruh; pelanggan terhapus tidak menahan username', async () => {
    assert.deepStrictEqual(await modems.apply({ id: 2, name: 'Sari' }, 'suspend', 'x'), []);
    await dbRun('DELETE FROM customers WHERE id = 1');
    assert.deepStrictEqual(await modems.usernames(), []);
    await modems.add({ customer: { ...customer, id: 2 }, username: 'budi-lt2' });
    assert.deepStrictEqual(await modems.usernames(), ['budi-lt2']);
});
