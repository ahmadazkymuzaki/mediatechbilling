const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isolir-stage-'));
process.env.DB_PATH = path.join(dir, 'test.db');
const { dbRun, dbAll, getDb } = require('../../services/dbService');
const stage = require('../../services/isolirStage');
const { getSetting } = require('../../config/settingsManager');

function fakeRouter(tables) {
    return {
        tables,
        async write(command, args = []) {
            const [path_, action] = [command.slice(0, command.lastIndexOf('/')), command.slice(command.lastIndexOf('/') + 1)];
            const rows = tables[path_] || (tables[path_] = []);
            const params = Object.fromEntries(args.map((a) => [a.slice(1, a.indexOf('=', 1)), a.slice(a.indexOf('=', 1) + 1)]));
            if (action === 'print') return rows.map((r) => ({ ...r }));
            if (action === 'set') Object.assign(rows.find((r) => r['.id'] === params['.id']), params);
            if (action === 'remove') rows.splice(rows.findIndex((r) => r['.id'] === params['.id']), 1);
            if (action === 'add') {
                const { 'place-before': before, ...row } = params;
                const at = rows.findIndex((r) => r['.id'] === before);
                rows.splice(at < 0 ? rows.length : at, 0, { ...row, '.id': `*${Math.random()}` });
            }
            return [];
        }
    };
}

test.after(async () => {
    await new Promise((resolve) => getDb().close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
});

test('diblokir hanya setelah lewat jumlah hari; yang sudah bayar tidak', async () => {
    await dbRun('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, status TEXT, pppoe_username TEXT, router_id INTEGER)');
    await dbRun("INSERT INTO customers VALUES (1, 'A', 'suspended', 'a', NULL), (2, 'B', 'suspended', 'b', 1), (3, 'C', 'active', 'c', 1)");
    const profile = getSetting('isolir_profile', 'isolir');
    const router = fakeRouter({
        '/ppp/secret': ['a', 'b', 'c'].map((name, i) => ({ '.id': `*${i}`, name, profile: name === 'c' ? 'paket' : profile })),
        '/ppp/active': [{ '.id': '*9', name: 'a' }]
    });
    const cfg = { routerId: '1', stage: { days: 5 } };
    const connect = async () => router;
    const start = Date.parse('2026-12-01T00:00:00Z');
    const day = 86400000;

    assert.deepStrictEqual(await stage.run({ now: start, connect, cfg }), { moved: 0 });
    assert.deepStrictEqual(await stage.run({ now: start + 4 * day, connect, cfg }), { moved: 0 });
    await dbRun("UPDATE customers SET status = 'active' WHERE id = 2"); // B membayar di hari ke-4

    assert.deepStrictEqual(await stage.run({ now: start + 5 * day, connect, cfg }), { moved: 1 });
    assert.strictEqual(router.tables['/ppp/secret'][0].profile, stage.blockProfile());
    assert.strictEqual(router.tables['/ppp/secret'][1].profile, profile);
    assert.strictEqual(router.tables['/ppp/active'].length, 0); // sesi diputus
    assert.strictEqual((await stage.status(1, cfg)).blocked, true);
    assert.strictEqual(await stage.status(2, cfg), null);
    assert.deepStrictEqual(await stage.run({ now: start + 6 * day, connect, cfg }), { moved: 0 });

    await stage.clear(1);
    assert.strictEqual((await dbAll('SELECT * FROM isolir_stage')).length, 0);
});

test('router: profil kedua dan aturan di paling atas, aturan lain utuh', async () => {
    const profile = getSetting('isolir_profile', 'isolir');
    const router = fakeRouter({
        '/ppp/profile': [{ '.id': '*1', name: profile, 'local-address': '10.0.0.1', 'remote-address': 'pool_x', 'address-list': 'ISOLIR_LIST' }],
        '/ip/firewall/filter': [{ '.id': '*5', action: 'fasttrack-connection' }]
    });
    await stage.setupRouter(router, { billingIp: '192.168.1.10', redirectPort: '8856' });
    await stage.setupRouter(router, { billingIp: '192.168.1.10', redirectPort: '8856' }); // diulang: tidak menumpuk
    const added = router.tables['/ppp/profile'].find((p) => p.name === stage.blockProfile());
    assert.deepStrictEqual([added['remote-address'], added['address-list']], ['pool_x', 'ISOLIR_BLOKIR']);
    assert.strictEqual(router.tables['/ppp/profile'].length, 2);
    const filter = router.tables['/ip/firewall/filter'];
    assert.strictEqual(filter.length, 6);
    assert.ok(filter.filter((r) => r.comment).every((r) => r['src-address-list'] === 'ISOLIR_BLOKIR'));
    assert.ok(router.tables['/ip/firewall/nat'].every((r) => r['src-address-list'] === 'ISOLIR_BLOKIR'));
});

test('aturan blokir hanya mengenai ISOLIR_BLOKIR dan butuh mode pengingat', async () => {
    await assert.rejects(stage.enable(fakeRouter({}), { reminder: null }, '5'), /pengingat/);
    await assert.rejects(stage.enable(fakeRouter({}), { reminder: {} }, '0'), /1 sampai 60/);
});
