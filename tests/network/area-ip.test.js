const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'area-ip-'));
process.env.DB_PATH = path.join(dir, 'test.db');

const stub = (rel, exports) => {
    const file = require.resolve(rel);
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

// Router tiruan: tabel per menu, mendukung filter ?kunci=nilai, add (dengan place-before), set, unset, remove
function fakeRouter(seed) {
    const tables = JSON.parse(JSON.stringify(seed));
    const hooks = {};
    const calls = [];
    let seq = 1000;
    return {
        tables, hooks, calls,
        async write(command, words = []) {
            calls.push(command);
            const menu = command.slice(0, command.lastIndexOf('/'));
            const action = command.slice(menu.length + 1);
            const rows = tables[menu] || (tables[menu] = []);
            const params = {}; const filters = {};
            for (const w of words) {
                const body = w.slice(1); const i = body.indexOf('=');
                const [k, v] = [body.slice(0, i), body.slice(i + 1)];
                if (w[0] === '?') filters[k] = v; else if (k !== '.proplist') params[k] = v;
            }
            const match = (r) => Object.entries(filters).every(([k, v]) => (k === 'dynamic' ? String(r.dynamic === 'true') === v : String(r[k] ?? '') === v));
            if (action === 'print') return rows.filter(match).map((r) => ({ ...r }));
            if (action === 'add') {
                if (hooks.beforeAdd) await hooks.beforeAdd(menu, params);
                const { 'place-before': before, ...rest } = params;
                if (rows.some((r) => r.name && r.name === rest.name)) throw new Error('failure: already have such name');
                const row = { '.id': `*N${++seq}`, disabled: 'false', dynamic: 'false', ...rest };
                const at = before ? rows.findIndex((r) => r['.id'] === before) : -1;
                if (before && at < 0) throw new Error('no such item (place-before)');
                if (at >= 0) rows.splice(at, 0, row); else rows.push(row);
                return [{ ret: row['.id'] }];
            }
            const id = params['.id'] || params.numbers;
            const row = rows.find((r) => r['.id'] === id);
            if (action === 'set') {
                if (!row) throw new Error('no such item');
                if (hooks.beforeSet) await hooks.beforeSet(menu, row, params);
                const { '.id': _, ...rest } = params;
                if (rest.disabled) rest.disabled = rest.disabled === 'yes' ? 'true' : 'false';
                Object.assign(row, rest);
            }
            if (action === 'unset') { if (!row) throw new Error('no such item'); delete row[params['value-name']]; }
            if (action === 'remove') { if (!row) throw new Error('no such item'); rows.splice(rows.indexOf(row), 1); }
            return [];
        }
    };
}

let router = null;
// router id 9 dipakai sebagai router yang tidak bisa dihubungi
stub('../../config/mikrotik', { async getMikrotikConnection(rc) { if (rc && Number(rc.id) === 9) throw new Error('timeout'); return router; } });
stub('../../config/settingsManager', { getSetting: (k, d) => d });

const { dbRun, dbAll, dbGet } = require('../../services/dbService');
const areaIp = require('../../services/areaIpService');
const { parseCidr, validateBlock, effectiveBlock } = areaIp._internal;

const seedRouter = () => ({
    '/ppp/secret': [
        { '.id': '*A', name: 'ani', 'remote-address': '192.168.100.5', disabled: 'false', profile: 'Paket20Mbps' },
        { '.id': '*B', name: 'budi', disabled: 'false', profile: 'Paket10Mbps' },
        { '.id': '*C', name: 'cici', 'remote-address': '10.60.15.20', disabled: 'false', profile: 'Paket20Mbps' },
        { '.id': '*D', name: 'dodi', 'remote-address': '10.60.15.30', disabled: 'false', profile: 'Paket20Mbps' },
        { '.id': '*F', name: 'fani', disabled: 'true', profile: 'Paket20Mbps' },
        { '.id': '*H', name: 'hana', disabled: 'false', profile: 'Paket20Mbps' },
        { '.id': '*L', name: 'liar', 'remote-address': '10.60.15.10', disabled: 'false', profile: 'default' }
    ],
    '/ppp/active': [
        { '.id': '*a1', name: 'ani', address: '192.168.100.5' },
        { '.id': '*a2', name: 'budi', address: '10.20.20.7' },
        { '.id': '*a3', name: 'cici', address: '10.60.15.20' }
    ],
    '/ppp/profile': [
        { name: 'Paket10Mbps', 'rate-limit': '20M/20M' },
        { name: 'Paket20Mbps', 'rate-limit': '30M/30M 40M/40M 30M/30M 8/8' },
        { name: 'default' }
    ],
    '/queue/simple': [
        { '.id': '*q0', name: 'ALL TRAFIC', target: '10.20.20.0/24,192.168.100.0/24', parent: 'none', disabled: 'false', dynamic: 'false', 'max-limit': '2000000000/2000000000' },
        { '.id': '*qb', name: 'Bypas SpeedTest', target: '10.20.20.0/24,192.168.100.0/24', parent: 'none', disabled: 'false', dynamic: 'false', 'packet-marks': 'BYPAS_SPEEDTEST', 'max-limit': '200000000/200000000' },
        { '.id': '*q1', name: 'CLIENT KALIONTONG', target: '192.168.100.0/24', parent: 'ALL TRAFIC', disabled: 'false', dynamic: 'false', 'max-limit': '0/0' },
        { '.id': '*q2', name: 'ani', target: '192.168.100.5/32', parent: 'CLIENT KALIONTONG', disabled: 'false', comment: 'ani lama', dynamic: 'false', 'max-limit': '15000000/15000000' },
        { '.id': '*d1', name: '<pppoe-ani>', target: '<pppoe-ani>', parent: 'PAKET 20 Mbps', disabled: 'false', dynamic: 'true' },
        { '.id': '*d2', name: '<pppoe-budi>', target: '<pppoe-budi>', parent: 'PAKET 10 Mbps', disabled: 'false', dynamic: 'true' },
        { '.id': '*d3', name: '<pppoe-cici>', target: '<pppoe-cici>', parent: 'PAKET 20 Mbps', disabled: 'false', dynamic: 'true' }
    ],
    '/ip/pool': [{ name: 'pool_20Mbps', ranges: '10.20.20.2-10.20.20.254' }],
    '/ip/address': [{ address: '192.168.50.1/24', disabled: 'false' }],
    '/ip/firewall/address-list': [{ list: 'IP LOKAL', address: '192.168.100.0/24', disabled: 'false' }]
});

async function seedDb() {
    for (const t of ['customers', 'coverage_areas', 'packages', 'routers', 'customer_ip_changes', 'network_queues']) await dbRun(`DROP TABLE IF EXISTS ${t}`);
    await dbRun('CREATE TABLE coverage_areas (id INTEGER PRIMARY KEY, name TEXT, code TEXT)');
    await dbRun('CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, speed TEXT)');
    await dbRun('CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, auth_mode TEXT, is_active INTEGER)');
    await dbRun(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, status TEXT, pppoe_username TEXT, static_ip TEXT, assigned_ip TEXT,
        router_id INTEGER, coverage_area_id INTEGER, package_id INTEGER, updated_at TEXT)`);
    await dbRun("INSERT INTO coverage_areas (id, name) VALUES (15, 'Kaliontong'), (16, 'Kalisalak'), (300, 'Besar')");
    await dbRun("INSERT INTO packages (id, name, speed) VALUES (1, 'Paket 20 Mbps', '20 Mbps'), (2, 'Paket 200K', 'Paket 200K')");
    await dbRun("INSERT INTO routers (id, name, auth_mode, is_active) VALUES (3, 'MEDIATECH', 'mikrotik', 1)");
    const rows = [
        [1, 'Ani', 'active', 'ani', null], [2, 'Budi', 'active', 'budi', null], [3, 'Cici', 'active', 'cici', '10.60.15.20'],
        [4, 'Dodi', 'suspended', 'dodi', null], [5, 'Eko', 'active', 'eko', null], [6, 'Fani', 'inactive', 'fani', '10.60.15.40'],
        [7, 'Gina', 'deleted', 'gina', null], [8, 'Hana', 'active', 'hana', null, 2]
    ];
    for (const [id, name, status, u, ip, pkg = 1] of rows) {
        await dbRun('INSERT INTO customers (id, name, status, pppoe_username, static_ip, router_id, coverage_area_id, package_id) VALUES (?, ?, ?, ?, ?, 3, 15, ?)', [id, name, status, u, ip, pkg]);
    }
    areaIp._internal.resetJob();
    await areaIp._internal.ensureSchema();
}

async function waitJob() {
    for (let i = 0; i < 200; i++) {
        const j = areaIp.jobStatus();
        if (!j.running) return j;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('pekerjaan tidak selesai');
}
const secretOf = (name) => router.tables['/ppp/secret'].find((s) => s.name === name);
const ipsOf = async () => Object.fromEntries((await dbAll('SELECT id, static_ip FROM customers ORDER BY id')).map((r) => [r.id, r.static_ip]));
const queueOf = (name) => router.tables['/queue/simple'].find((q) => q.name === name);
const queueIndex = (name) => router.tables['/queue/simple'].findIndex((q) => q.name === name);
const legacySnapshot = () => JSON.stringify(seedRouter()['/queue/simple'].filter((q) => q.dynamic !== 'true').map((q) => router.tables['/queue/simple'].find((x) => x['.id'] === q['.id'])));
const legacyOriginal = JSON.stringify(seedRouter()['/queue/simple'].filter((q) => q.dynamic !== 'true'));

test('aturan blok: bawaan per ID wilayah, validasi format dan rentang privat', () => {
    assert.strictEqual(effectiveBlock({ id: 15 }), '10.60.15.0/24');
    assert.strictEqual(effectiveBlock({ id: 300 }), null);
    assert.strictEqual(effectiveBlock({ id: 15, ip_block: '10.61.0.0/23' }), '10.61.0.0/23');
    assert.strictEqual(validateBlock('10.60.15.0/24'), null);
    assert.match(validateBlock('10.60.15.5/24'), /alamat awalnya: 10\.60\.15\.0\/24/);
    assert.match(validateBlock('8.8.8.0/24'), /IP privat/);
    assert.match(validateBlock('10.0.0.0/8'), /\/16 dan \/28/);
    assert.match(validateBlock('abc'), /Format/);
    assert.deepStrictEqual(parseCidr('10.60.15.0/24').bits, 24);
    const { fmtLimit, speedToLimit, customerQueueName } = areaIp._internal;
    assert.strictEqual(speedToLimit('20 Mbps'), '20M/20M');
    assert.strictEqual(speedToLimit('1.5 Mbps'), '1500k/1500k');
    assert.strictEqual(speedToLimit('Paket 200K'), null);
    assert.strictEqual(fmtLimit('20000000/10000000'), '20M/10M');
    assert.strictEqual(fmtLimit('30M/30M 40M/40M'), '30M/30M');
    assert.strictEqual(fmtLimit('abc'), null);
    assert.strictEqual(customerQueueName({ name: '  Budi\tSantoso ', pppoe_username: '12-Budi' }), 'Budi Santoso (12-Budi)');
});

test('pratinjau: IP, antrean baru, kecepatan sekarang vs paket, dan IP milik akun lain tidak dibagi', async () => {
    await seedDb();
    router = fakeRouter(seedRouter());
    const plan = await areaIp.buildPlan(15);
    const by = Object.fromEntries(plan.items.map((i) => [i.pppoe_username, i]));
    assert.deepStrictEqual(plan.errors, []);
    assert.strictEqual(plan.warnings.length, 2, 'address-list dan antrean bypass belum mencakup blok');
    assert.ok(plan.warnings.some((w) => /Bypas SpeedTest/.test(w)));
    assert.ok(plan.notes.some((n) => /GLOBAL PELANGGAN" akan dibuat/.test(n)));
    assert.ok(plan.notes.some((n) => /WILAYAH KALIONTONG" akan dibuat/.test(n)));
    assert.deepStrictEqual(plan.summary, { keep: 1, adopt: 1, move: 3, skip: 2, queue: 5, speed_changed: 4 });
    assert.strictEqual(by.cici.action, 'keep');
    assert.strictEqual(by.dodi.action, 'adopt');
    assert.strictEqual(by.dodi.new_ip, '10.60.15.30');
    assert.strictEqual(by.fani.new_ip, '10.60.15.40', 'IP di billing dipakai ulang');
    assert.strictEqual(by.ani.new_ip, '10.60.15.11', '.10 dipakai akun liar di router');
    assert.strictEqual(by.budi.new_ip, '10.60.15.12');
    assert.strictEqual(by.eko.reason, 'Akun PPPoE tidak ada di router');
    assert.strictEqual(by.hana.reason, 'Batas kecepatan paket Paket 200K belum diisi');
    assert.ok(!by.gina, 'pelanggan terhapus tidak ikut');
    assert.deepStrictEqual(by.ani.queue, { name: 'Ani (ani)', target: '10.60.15.11/32', parent: 'WILAYAH KALIONTONG', limit: '20M/20M', action: 'create' });
    assert.deepStrictEqual([by.ani.speed_now, by.ani.speed_after], ['15M/15M', '20M/20M'], 'antrean lama 15M menang sekarang');
    assert.deepStrictEqual([by.budi.speed_now, by.budi.speed_after], ['20M/20M', '20M/20M'], 'tanpa antrean statis: dari profil');
    assert.deepStrictEqual([by.cici.speed_now, by.dodi.speed_now], ['30M/30M', '30M/30M'], 'rate-limit profil dengan burst');
    assert.deepStrictEqual(by.ani.old_queues, [{ name: 'ani', limit: '15M/15M' }]);
    assert.deepStrictEqual(await ipsOf(), { 1: null, 2: null, 3: '10.60.15.20', 4: null, 5: null, 6: '10.60.15.40', 7: null, 8: null }, 'pratinjau tidak mengubah apa pun');
    assert.ok(router.calls.every((c) => c.endsWith('/print')), 'pratinjau hanya membaca router');
});

test('terapkan: IP pindah, antrean global, wilayah, dan pelanggan dibuat, antrean lama tidak disentuh', async () => {
    const { batchId, total } = await areaIp.startApply(15, { admin: 'tester' });
    assert.strictEqual(total, 5, 'termasuk pelanggan yang IP-nya sudah sesuai tapi belum punya antrean');
    await assert.rejects(() => areaIp.startApply(15), /masih ada proses/i);
    const j = await waitJob();
    assert.deepStrictEqual({ ok: j.ok, failed: j.failed }, { ok: 5, failed: 0 });

    assert.strictEqual(secretOf('ani')['remote-address'], '10.60.15.11');
    assert.strictEqual(secretOf('budi')['remote-address'], '10.60.15.12');
    assert.strictEqual(secretOf('fani')['remote-address'], '10.60.15.40');
    assert.strictEqual(secretOf('dodi')['remote-address'], '10.60.15.30', 'adopt tidak mengubah router');
    assert.deepStrictEqual(await ipsOf(), { 1: '10.60.15.11', 2: '10.60.15.12', 3: '10.60.15.20', 4: '10.60.15.30', 5: null, 6: '10.60.15.40', 7: null, 8: null });

    const g = queueOf('GLOBAL PELANGGAN');
    assert.deepStrictEqual([g.target, g.parent, g['max-limit'], g.comment], ['10.60.0.0/16', undefined, '0/0', '[BILLING] antrean global']);
    const w = queueOf('WILAYAH KALIONTONG');
    assert.deepStrictEqual([w.target, w.parent, w['max-limit']], ['10.60.15.0/24', 'GLOBAL PELANGGAN', '0/0']);
    const a = queueOf('Ani (ani)');
    assert.deepStrictEqual([a.target, a.parent, a['max-limit'], a.comment], ['10.60.15.11/32', 'WILAYAH KALIONTONG', '20M/20M', '[BILLING] pelanggan #1']);
    assert.ok(queueIndex('Ani (ani)') < queueIndex('<pppoe-ani>'), 'di atas antrean dinamis PPPoE-nya');
    assert.ok(queueIndex('Cici (cici)') < queueIndex('<pppoe-cici>'));
    for (const n of ['Budi (budi)', 'Dodi (dodi)', 'Fani (fani)', 'Cici (cici)']) assert.ok(queueOf(n), n);
    assert.strictEqual(legacySnapshot(), legacyOriginal, 'antrean lama (termasuk ALL TRAFIC dan bypass) tidak diubah');

    const active = router.tables['/ppp/active'].map((x) => x.name);
    assert.deepStrictEqual(active.sort(), ['cici'], 'yang IP-nya pindah diputus; yang sudah sesuai tidak');
    const recs = await dbAll('SELECT level, COUNT(*) AS n FROM network_queues GROUP BY level ORDER BY level');
    assert.deepStrictEqual(recs.map((r) => [r.level, r.n]), [['area', 1], ['customer', 5], ['global', 1]]);

    const rows = await areaIp.batchRows(batchId);
    assert.ok(rows.every((r) => r.status === 'applied' && !r.error));
    const again = await areaIp.buildPlan(15);
    assert.deepStrictEqual(again.summary, { keep: 5, adopt: 0, move: 0, skip: 2, queue: 0, speed_changed: 0 });
    assert.ok(!again.notes.some((n) => /akan dibuat/.test(n)));
    const k = (await areaIp.listAreas()).find((x) => x.id === 15);
    assert.deepStrictEqual(k.queue, { name: 'WILAYAH KALIONTONG', created: true, limit: '0/0', customer_queues: 5 });
    await assert.rejects(() => areaIp.startApply(15), /Tidak ada pelanggan/);
});

test('batas antrean: paket, wilayah, dan global dikirim ke router; antrean pelanggan ikut perubahan billing', async () => {
    const pkg = await areaIp.setPackageLimit(1, '25M/10M');
    assert.deepStrictEqual([pkg.limit, pkg.custom, pkg.pushed], ['25M/10M', true, 5]);
    assert.strictEqual(queueOf('Ani (ani)')['max-limit'], '25M/10M');
    await assert.rejects(() => areaIp.setPackageLimit(1, '0'), /tidak boleh 0/);
    assert.strictEqual((await areaIp.setPackageLimit(1, '')).limit, '20M/20M', 'kosong = ikut kolom kecepatan');
    const area = await areaIp.setAreaQueueLimit(15, '300M/300M');
    assert.deepStrictEqual([area.limit, area.pushed, queueOf('WILAYAH KALIONTONG')['max-limit']], ['300M/300M', 1, '300M/300M']);
    await assert.rejects(() => areaIp.setAreaQueueLimit(15, 'cepat'), /Format batas/);
    const gl = await areaIp.setGlobalLimit('1G/1G');
    assert.deepStrictEqual([gl.limit, queueOf('GLOBAL PELANGGAN')['max-limit']], ['1G/1G', '1G/1G']);
    const pk = await areaIp.listPackages();
    assert.deepStrictEqual(pk.map((p) => [p.name, p.limit, p.customers]), [['Paket 20 Mbps', '20M/20M', 6], ['Paket 200K', null, 1]]);

    // ganti nama dan paket di billing -> antrean diperbarui; IP dikosongkan -> antrean dihapus
    await dbRun("UPDATE customers SET name = 'Ani Wulan', package_id = 2 WHERE id = 1");
    await dbRun("UPDATE packages SET queue_limit = '50M/50M' WHERE id = 2");
    assert.deepStrictEqual(await areaIp.syncCustomerQueue(1), { changed: true });
    assert.ok(!queueOf('Ani (ani)'));
    assert.deepStrictEqual([queueOf('Ani Wulan (ani)')['max-limit'], queueOf('Ani Wulan (ani)').target], ['50M/50M', '10.60.15.11/32']);
    assert.deepStrictEqual(await areaIp.syncCustomerQueue(1), { changed: false });
    router.tables['/queue/simple'].splice(queueIndex('Ani Wulan (ani)'), 1);
    assert.deepStrictEqual(await areaIp.syncCustomerQueue(1), { changed: true, recreated: true }, 'dihapus manual di router -> dibuat lagi');
    await dbRun("UPDATE customers SET name = 'Ani', package_id = 1 WHERE id = 1");
    assert.deepStrictEqual(await areaIp.syncCustomerQueue(1), { changed: true });
    assert.deepStrictEqual(await areaIp.syncCustomerQueue(5), { changed: false }, 'pelanggan tanpa antrean billing tidak disentuh');
    assert.strictEqual(legacySnapshot(), legacyOriginal);
});

test('antrean global: satu per router yang dipakai; router gagal dibaca dilaporkan tanpa menghentikan yang lain', async () => {
    await dbRun("INSERT INTO routers (id, name, auth_mode, is_active) VALUES (4, 'CADANGAN', 'mikrotik', 1), (9, 'MATI', 'mikrotik', 1)");
    await dbRun("INSERT INTO customers (id, name, status, pppoe_username, router_id) VALUES (90, 'Zaki', 'active', 'zaki', 9)");
    try {
        const list = await areaIp.globalQueues();
        assert.deepStrictEqual(list.map((g) => [g.router.id, g.name, g.exists, g.billing, g.error]), [
            [9, 'GLOBAL PELANGGAN', undefined, undefined, 'timeout'],
            [3, 'GLOBAL PELANGGAN', true, true, undefined]
        ], 'router tanpa pelanggan PPPoE (CADANGAN) tidak ditampilkan');
        await assert.rejects(() => areaIp.globalQueue(), /Router belum dipilih/);
        await assert.rejects(() => areaIp.setGlobalLimit('2G/2G'), /Router belum dipilih/);
        const gl = await areaIp.setGlobalLimit('2G/2G', 3);
        assert.deepStrictEqual([gl.limit, gl.router_id, gl.router, queueOf('GLOBAL PELANGGAN')['max-limit']], ['2G/2G', 3, 'MEDIATECH', '2G/2G']);
        await areaIp.setGlobalLimit('1G/1G', 3);
    } finally {
        await dbRun('DELETE FROM customers WHERE id = 90');
        await dbRun('DELETE FROM routers WHERE id IN (4, 9)');
    }
});

test('kembalikan: IP router dan billing kembali, antrean pelanggan dihapus, antrean lama tetap utuh', async () => {
    const [batch] = await areaIp.listBatches();
    await areaIp.startRevert(batch.batch_id, { admin: 'tester' });
    const j = await waitJob();
    assert.deepStrictEqual({ ok: j.ok, failed: j.failed }, { ok: 5, failed: 0 });
    assert.strictEqual(secretOf('ani')['remote-address'], '192.168.100.5');
    assert.ok(!('remote-address' in secretOf('budi')), 'pelanggan pool kembali tanpa remote-address');
    assert.ok(!('remote-address' in secretOf('fani')));
    assert.strictEqual(secretOf('dodi')['remote-address'], '10.60.15.30');
    assert.deepStrictEqual(await ipsOf(), { 1: null, 2: null, 3: '10.60.15.20', 4: null, 5: null, 6: '10.60.15.40', 7: null, 8: null });
    assert.deepStrictEqual(router.tables['/queue/simple'].filter((q) => String(q.comment || '').startsWith('[BILLING] pelanggan')), []);
    assert.ok(queueOf('WILAYAH KALIONTONG') && queueOf('GLOBAL PELANGGAN'), 'antrean induk dibiarkan');
    assert.strictEqual(legacySnapshot(), legacyOriginal);
    assert.strictEqual((await dbGet("SELECT COUNT(*) AS n FROM network_queues WHERE level = 'customer'")).n, 0);
    const rows = await areaIp.batchRows(batch.batch_id);
    assert.ok(rows.every((r) => r.status === 'reverted'));
    await assert.rejects(() => areaIp.startRevert(batch.batch_id), /Tidak ada perubahan/);
});

test('antrean lama yang menargetkan IP baru diberi peringatan; nama antrean yang dipakai antrean lain dilewati', async () => {
    await seedDb();
    const seed = seedRouter();
    seed['/queue/simple'].push({ '.id': '*q9', name: 'cici rumah', target: '10.60.15.20/32', parent: 'none', disabled: 'false', dynamic: 'false', 'max-limit': '5000000/5000000' });
    seed['/queue/simple'].push({ '.id': '*q8', name: 'Budi (budi)', target: '1.1.1.1/32', parent: 'none', disabled: 'false', dynamic: 'false' });
    router = fakeRouter(seed);
    const plan = await areaIp.buildPlan(15);
    const by = Object.fromEntries(plan.items.map((i) => [i.pppoe_username, i]));
    assert.match(by.cici.warning, /cici rumah masih menargetkan 10\.60\.15\.20/);
    assert.deepStrictEqual([by.cici.speed_now, by.cici.speed_after], ['5M/5M', '5M/5M']);
    assert.ok(plan.warnings.some((w) => /^cici: /.test(w)));
    assert.strictEqual(by.budi.reason, 'Nama antrean "Budi (budi)" sudah dipakai antrean lain');
});

test('billing berubah saat proses: pelanggan itu gagal dan router dikembalikan', async () => {
    await seedDb();
    router = fakeRouter(seedRouter());
    router.hooks.beforeSet = async (menu, row) => {
        if (menu === '/ppp/secret' && row.name === 'ani') await dbRun("UPDATE customers SET static_ip = '10.9.9.9' WHERE id = 1");
    };
    await areaIp.startApply(15, { customerIds: [1, 2] });
    const j = await waitJob();
    assert.deepStrictEqual({ ok: j.ok, failed: j.failed }, { ok: 1, failed: 1 });
    assert.strictEqual(secretOf('ani')['remote-address'], '192.168.100.5');
    assert.strictEqual((await dbGet('SELECT static_ip FROM customers WHERE id = 1')).static_ip, '10.9.9.9');
    assert.strictEqual(secretOf('budi')['remote-address'], '10.60.15.12');
    assert.ok(queueOf('Budi (budi)') && !queueOf('Ani (ani)'));
});

test('antrean gagal dibuat: IP tetap tercatat, pelanggan dihitung gagal, dan bisa diulang', async () => {
    await seedDb();
    router = fakeRouter(seedRouter());
    router.hooks.beforeAdd = async (menu, params) => { if (params.name === 'Budi (budi)') throw new Error('router sibuk'); };
    const { batchId } = await areaIp.startApply(15, { customerIds: [2] });
    const j = await waitJob();
    assert.deepStrictEqual({ ok: j.ok, failed: j.failed }, { ok: 0, failed: 1 });
    assert.strictEqual(secretOf('budi')['remote-address'], '10.60.15.12');
    const [row] = await areaIp.batchRows(batchId);
    assert.deepStrictEqual([row.status, row.error], ['applied', 'Antrean: router sibuk']);
    router.hooks.beforeAdd = null;
    const plan = await areaIp.buildPlan(15);
    const budi = plan.items.find((i) => i.pppoe_username === 'budi');
    assert.deepStrictEqual([budi.action, budi.queue.action], ['keep', 'create']);
});

test('blok bentrok dengan pool router: pratinjau memberi galat dan penerapan ditolak', async () => {
    await seedDb();
    const seed = seedRouter();
    seed['/ip/pool'].push({ name: 'pool_baru', ranges: '10.60.15.100-10.60.15.200' });
    router = fakeRouter(seed);
    const plan = await areaIp.buildPlan(15);
    assert.strictEqual(plan.errors.length, 1);
    await assert.rejects(() => areaIp.startApply(15), /pool_baru/);
    assert.ok(router.calls.every((c) => c.endsWith('/print')));
});

test('ubah blok: tolak tumpang tindih dan blok lama yang masih dipakai', async () => {
    await seedDb();
    await assert.rejects(() => areaIp.setAreaBlock(16, '10.60.15.0/25'), /bertumpuk dengan wilayah Kaliontong/);
    await assert.rejects(() => areaIp.setAreaBlock(16, '10.60.16.7/24'), /alamat awalnya/);
    await assert.rejects(() => areaIp.setAreaBlock(300, ''), /isi blok secara manual/);
    const ok = await areaIp.setAreaBlock(300, '10.61.0.0/23');
    assert.strictEqual(ok.block, '10.61.0.0/23');
    await assert.rejects(() => areaIp.setAreaBlock(15, '10.62.0.0/24'), /2 pelanggan sudah memakai blok lama/);
    const areas = await areaIp.listAreas();
    const k = areas.find((a) => a.id === 15);
    assert.deepStrictEqual([k.block, k.customers, k.assigned, k.capacity], ['10.60.15.0/24', 7, 2, 245]);
    assert.deepStrictEqual(k.queue, { name: 'WILAYAH KALIONTONG', created: false, limit: '0/0', customer_queues: 0 });
});

test('edit pelanggan: validasi IP, kirim ke router, tolak IP milik akun lain, lepas saat dikosongkan', async () => {
    await seedDb();
    router = fakeRouter(seedRouter());
    assert.match(await areaIp.validateCustomerIp('10.60.15.20', 1), /sudah dipakai Cici/);
    assert.match(await areaIp.validateCustomerIp('10.60.15.999', 1), /tidak valid/);
    assert.strictEqual(await areaIp.validateCustomerIp('', 1), null);

    const budi = await dbGet('SELECT * FROM customers WHERE id = 2');
    const clash = await areaIp.pushCustomerIp(budi, null, '10.60.15.10');
    assert.strictEqual(clash.conflict, true);
    assert.ok(!('remote-address' in secretOf('budi')));

    const ok = await areaIp.pushCustomerIp(budi, null, '10.60.15.50');
    assert.strictEqual(ok.changed, true);
    assert.strictEqual(secretOf('budi')['remote-address'], '10.60.15.50');
    assert.ok(!router.tables['/ppp/active'].some((a) => a.name === 'budi'), 'sesi diputus');

    const cleared = await areaIp.pushCustomerIp(budi, '10.60.15.50', '');
    assert.strictEqual(cleared.changed, true);
    assert.ok(!('remote-address' in secretOf('budi')));

    const ani = await dbGet('SELECT * FROM customers WHERE id = 1');
    const untouched = await areaIp.pushCustomerIp(ani, '10.1.1.1', '');
    assert.strictEqual(untouched.changed, false, 'remote-address router yang bukan dari billing tidak dilepas');
    assert.strictEqual(secretOf('ani')['remote-address'], '192.168.100.5');
});

test('endpoint: butuh konfirmasi, validasi ID, dan mengembalikan rencana', async () => {
    await seedDb();
    router = fakeRouter(seedRouter());
    stub('../../routes/adminAuth', { adminAuth: (req, res, next) => next() });
    stub('../../services/auditService', { async logAdminAction() {} });
    const express = require('express');
    const request = require('supertest');
    const app = express();
    app.use(express.json());
    app.use('/admin', require('../../routes/adminAreaIp'));

    const pv = await request(app).get('/admin/api/ip-wilayah/areas/15/preview');
    assert.strictEqual(pv.status, 200);
    assert.strictEqual(pv.body.data.summary.move, 3);
    assert.strictEqual((await request(app).get('/admin/api/ip-wilayah/areas/abc/preview')).status, 400);
    assert.strictEqual((await request(app).get('/admin/api/ip-wilayah/areas/999/preview')).status, 404);
    assert.strictEqual((await request(app).post('/admin/api/ip-wilayah/areas/15/apply').send({})).status, 400);
    assert.strictEqual((await request(app).post('/admin/api/ip-wilayah/areas/15/apply').send({ confirm: true, customer_ids: ['1;drop'] })).status, 400);
    assert.strictEqual((await request(app).get('/admin/api/ip-wilayah/batches/x')).status, 400);
    const put = await request(app).put('/admin/api/ip-wilayah/areas/16/block').send({ ip_block: '10.60.15.0/25' });
    assert.strictEqual(put.status, 400);
    const gq = await request(app).get('/admin/api/ip-wilayah/global-queue');
    assert.strictEqual(gq.status, 200);
    assert.deepStrictEqual(gq.body.data.map((g) => g.router.id), [3], 'tanpa router_id: daftar per router');
    assert.strictEqual((await request(app).get('/admin/api/ip-wilayah/global-queue?router_id=3')).body.data.router.id, 3);
    assert.strictEqual((await request(app).get('/admin/api/ip-wilayah/global-queue?router_id=abc')).status, 400);
    assert.strictEqual((await request(app).put('/admin/api/ip-wilayah/global-queue').send({ limit: '1G/1G', router_id: 'x' })).status, 400);
    assert.ok(router.calls.every((c) => c.endsWith('/print')));
});
