const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-scan-'));
process.env.DB_PATH = path.join(dir, 'test.db');

const stub = (rel, exports) => {
    const file = require.resolve(rel);
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

const { dbRun, dbAll } = require('../../services/dbService');

// Akun di router tiruan (hanya dibaca oleh scan)
let secrets = [];
stub('../../config/mikrotik', { async getPPPoEUsers() { return { success: true, data: secrets.map((s) => ({ ...s })) }; } });
stub('../../config/billing', { db: { all: (sql, params, cb) => dbAll(sql, params).then((r) => cb(null, r), cb) } });
stub('../../config/settingsManager', { getSetting: (k, d) => d, getBooleanSetting: (k, d) => d });
stub('../../services/isolirStage', { blockProfile: () => 'BLOKIR' });
stub('../../services/customerConnections', { async usernames() { return []; } });

const { scanPppoe } = require('../../services/mikrotikSync');

test('scan: pelanggan Nonaktif tidak diaudit, akun routernya juga tidak dianggap ilegal', async () => {
    await dbRun('CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT)');
    await dbRun('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, status TEXT, pppoe_username TEXT, password TEXT, pppoe_profile TEXT, router_id INTEGER)');
    await dbRun("INSERT INTO routers VALUES (3, 'MEDIATECH')");
    await dbRun(`INSERT INTO customers VALUES
        (1, 'Aktif Sinkron', 'active', 'aktif-ok', 'aktif-ok', 'Paket20Mbps', 3),
        (2, 'Aktif Hilang', 'active', 'aktif-hilang', 'aktif-hilang', 'Paket20Mbps', 3),
        (3, 'Isolir Hilang', 'suspended', 'isolir-hilang', 'isolir-hilang', 'Paket20Mbps', 3),
        (4, 'Berhenti', 'inactive', 'berhenti', 'berhenti', 'Paket20Mbps', 3),
        (5, 'Berhenti Masih Ada', 'inactive', 'berhenti-ada', 'berhenti-ada', 'Paket20Mbps', 3),
        (6, 'Nonaktif Lama', 'Nonaktif', 'nonaktif-lama', 'x', 'Paket10Mbps', 3),
        (7, 'Dihapus', 'deleted', 'dihapus', 'dihapus', 'Paket20Mbps', 3)`);
    secrets = [
        { name: 'aktif-ok', password: 'aktif-ok', profile: 'Paket20Mbps', router_id: 3 },
        { name: 'berhenti-ada', password: 'beda', profile: 'default', router_id: 3 },
        { name: 'liar', password: 'liar', profile: 'default', router_id: 3 },
        { name: 'dihapus', password: 'dihapus', profile: 'Paket20Mbps', router_id: 3 }
    ];

    const r = await scanPppoe(3);
    assert.deepStrictEqual(r.valid.map((x) => x.billing.pppoe_username), ['aktif-ok']);
    assert.deepStrictEqual(r.mismatch, [], 'akun nonaktif yang masih ada di router tidak masuk mismatch');
    assert.deepStrictEqual(r.missing.map((c) => c.pppoe_username), ['aktif-hilang', 'isolir-hilang'], 'pelanggan aktif/isolir tetap diaudit');
    assert.deepStrictEqual(r.illegal.map((s) => s.name), ['liar', 'dihapus'], 'akun pelanggan nonaktif bukan akun ilegal; pelanggan dihapus tetap ilegal');
    assert.deepStrictEqual(r.inactive, [
        { id: 4, name: 'Berhenti', pppoe_username: 'berhenti', on_router: false },
        { id: 5, name: 'Berhenti Masih Ada', pppoe_username: 'berhenti-ada', on_router: true },
        { id: 6, name: 'Nonaktif Lama', pppoe_username: 'nonaktif-lama', on_router: false }
    ]);
    assert.deepStrictEqual(r.summary, {
        totalBilling: 6, totalMikrotik: 4, valid: 1, mismatch: 0, illegal: 2, missing: 2, inactive: 3, inactiveOnRouter: 1
    });
});
