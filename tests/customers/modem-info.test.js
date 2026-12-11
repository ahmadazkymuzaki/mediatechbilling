const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modem-info-'));
process.env.DB_PATH = path.join(dir, 'test.db');
const { dbRun, dbGet, getDb } = require('../../services/dbService');
const info = require('../../services/customerModemInfo');

// Tunggu inisialisasi database selesai supaya lognya tidak bercampur dengan laporan test.
test.before(async () => {
    await dbGet('SELECT 1');
    await new Promise((resolve) => setTimeout(resolve, 300));
});

test.after(async () => {
    await new Promise((resolve) => getDb().close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
});

test('MAC dinormalkan ke AA:BB:CC:DD:EE:FF, yang salah ditolak', () => {
    assert.strictEqual(info.normalizeMac('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
    assert.strictEqual(info.normalizeMac('aabb.ccdd.eeff'), 'AA:BB:CC:DD:EE:FF');
    assert.strictEqual(info.normalizeMac(' 001122334455 '), '00:11:22:33:44:55');
    assert.strictEqual(info.normalizeMac('AA:BB:CC'), null);
    assert.strictEqual(info.normalizeMac('ZZ:BB:CC:DD:EE:FF'), null);
    assert.strictEqual(info.normalizeMac(''), null);
    assert.strictEqual(info.normalizeSn(' zteg c1234 '), 'ZTEGC1234');
});

test('tanpa tabel ACSLite hasilnya kosong, tidak error', async () => {
    const map = await info.loadModemInfo([{ id: 1, onu_sn: 'X' }]);
    assert.strictEqual(map.size, 0);
});

test('modem dicocokkan lewat tautan ACS, SN, lalu username PPPoE', async () => {
    await dbRun('CREATE TABLE acsl_device (sn TEXT PRIMARY KEY, manufacturer TEXT, model TEXT, software TEXT, ssid TEXT, rx REAL, last_inform TEXT, pppoe TEXT)');
    await dbRun('CREATE TABLE acsl_net (sn TEXT PRIMARY KEY, mac TEXT)');
    await dbRun('CREATE TABLE acsl_link (sn TEXT PRIMARY KEY, customer_id INTEGER)');
    await dbRun("INSERT INTO acsl_device VALUES ('ZTEG1', 'ZTE', 'F660', 'V8', 'Rumah A', -21.5, '2026-12-12', 'user_a')");
    await dbRun("INSERT INTO acsl_device VALUES ('ZTEG2', 'ZTE', 'F670L', 'V9', 'Rumah B', -19, '2026-12-11', 'user_b')");
    await dbRun("INSERT INTO acsl_device VALUES ('ZTEG3', 'Huawei', 'HG8245', 'V3', 'Rumah C', NULL, NULL, 'user_c')");
    await dbRun("INSERT INTO acsl_net VALUES ('ZTEG1', 'aa:bb:cc:dd:ee:01')");
    await dbRun("INSERT INTO acsl_link VALUES ('ZTEG1', 10)");

    const map = await info.loadModemInfo([
        { id: 10 },                                  // lewat tautan ACS
        { id: 11, onu_sn: 'zteg2' },                 // lewat SN di billing
        { id: 12, pppoe_username: 'USER_C' },        // lewat username PPPoE
        { id: 13, onu_sn: 'TIDAKADA' }               // tidak ketemu
    ]);
    assert.deepStrictEqual(
        [map.get(10).sn, map.get(10).mac, map.get(10).model, map.get(10).rx],
        ['ZTEG1', 'AA:BB:CC:DD:EE:01', 'F660', -21.5]
    );
    assert.strictEqual(map.get(11).model, 'F670L');
    assert.strictEqual(map.get(12).merk, 'Huawei');
    assert.strictEqual(map.get(12).rx, '');
    assert.strictEqual(map.has(13), false);
});
