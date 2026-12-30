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

// Router tiruan: tabel per menu, mendukung filter ?kunci=nilai, set, unset, remove
function fakeRouter(seed) {
    const tables = JSON.parse(JSON.stringify(seed));
    const hooks = {};
    const calls = [];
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
            if (action === 'remove') rows.splice(rows.indexOf(row), 1);
            return [];
        }
    };
}

let router = null;
stub('../../config/mikrotik', { async getMikrotikConnection() { return router; } });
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
        { '.id': '*L', name: 'liar', 'remote-address': '10.60.15.10', disabled: 'false', profile: 'default' }
    ],
    '/ppp/active': [
        { '.id': '*a1', name: 'ani', address: '192.168.100.5' },
        { '.id': '*a2', name: 'budi', address: '10.20.20.7' },
        { '.id': '*a3', name: 'cici', address: '10.60.15.20' }
    ],
    '/queue/simple': [
        { '.id': '*q0', name: 'ALL TRAFIC', target: '10.20.20.0/24,192.168.100.0/24', parent: 'none', disabled: 'false', dynamic: 'false' },
        { '.id': '*q1', name: 'CLIENT KALIONTONG', target: '192.168.100.0/24', parent: 'ALL TRAFIC', disabled: 'false', dynamic: 'false' },
        { '.id': '*q2', name: 'Ani Rumah', target: '192.168.100.5/32', parent: 'CLIENT KALIONTONG', disabled: 'false', comment: 'ani lama', dynamic: 'false' },
        { '.id': '*q3', name: '<pppoe-budi>', target: '<pppoe-budi>', parent: 'PAKET 10 Mbps', disabled: 'false', dynamic: 'true' }
    ],
    '/ip/pool': [{ name: 'pool_20Mbps', ranges: '10.20.20.2-10.20.20.254' }],
    '/ip/address': [{ address: '192.168.50.1/24', disabled: 'false' }],
    '/ip/firewall/address-list': [{ list: 'IP LOKAL', address: '192.168.100.0/24', disabled: 'false' }]
});

async function seedDb() {
    for (const t of ['customers', 'coverage_areas', 'packages', 'routers', 'customer_ip_changes']) await dbRun(`DROP TABLE IF EXISTS ${t}`);
    await dbRun('CREATE TABLE coverage_areas (id INTEGER PRIMARY KEY, name TEXT, code TEXT)');
    await dbRun('CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT)');
    await dbRun('CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, auth_mode TEXT, is_active INTEGER)');
    await dbRun(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, status TEXT, pppoe_username TEXT, static_ip TEXT, assigned_ip TEXT,
        router_id INTEGER, coverage_area_id INTEGER, package_id INTEGER, updated_at TEXT)`);
    await dbRun("INSERT INTO coverage_areas (id, name) VALUES (15, 'Kaliontong'), (16, 'Kalisalak'), (300, 'Besar')");
    await dbRun("INSERT INTO packages (id, name) VALUES (1, 'Paket 20 Mbps')");
    await dbRun("INSERT INTO routers (id, name, auth_mode, is_active) VALUES (3, 'MEDIATECH', 'mikrotik', 1)");
    const rows = [
        [1, 'Ani', 'active', 'ani', null], [2, 'Budi', 'active', 'budi', null], [3, 'Cici', 'active', 'cici', '10.60.15.20'],
        [4, 'Dodi', 'suspended', 'dodi', null], [5, 'Eko', 'active', 'eko', null], [6, 'Fani', 'inactive', 'fani', '10.60.15.40'],
        [7, 'Gina', 'deleted', 'gina', null]
    ];
    for (const [id, name, status, u, ip] of rows) {
        await dbRun('INSERT INTO customers (id, name, status, pppoe_username, static_ip, router_id, coverage_area_id, package_id) VALUES (?, ?, ?, ?, ?, 3, 15, 1)', [id, name, status, u, ip]);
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
});

test('pratinjau: pindah, catat, sudah sesuai, dilewati, dan IP yang dipakai akun lain tidak dibagi', async () => {
    await seedDb();
    router = fakeRouter(seedRouter());
    const plan = await areaIp.buildPlan(15);
    const by = Object.fromEntries(plan.items.map((i) => [i.pppoe_username, i]));
    assert.deepStrictEqual(plan.errors, []);
    assert.strictEqual(plan.warnings.length, 2, 'address-list dan antrean total belum mencakup blok');
    assert.deepStrictEqual(plan.summary, { keep: 1, adopt: 1, move: 3, skip: 1 });
    assert.strictEqual(by.cici.action, 'keep');
    assert.strictEqual(by.dodi.action, 'adopt');
    assert.strictEqual(by.dodi.new_ip, '10.60.15.30');
    assert.strictEqual(by.fani.action, 'move');
    assert.strictEqual(by.fani.new_ip, '10.60.15.40', 'IP di billing dipakai ulang');
    assert.strictEqual(by.ani.new_ip, '10.60.15.11', '.10 dipakai akun liar di router');
    assert.strictEqual(by.budi.new_ip, '10.60.15.12');
    assert.strictEqual(by.eko.action, 'skip');
    assert.ok(!by.gina, 'pelanggan terhapus tidak ikut');
    assert.deepStrictEqual(by.ani.queues.map((q) => q.name), ['Ani Rumah'], 'antrean induk area tidak ikut');
    assert.deepStrictEqual(by.budi.queues, []);
    assert.deepStrictEqual(await ipsOf(), { 1: null, 2: null, 3: '10.60.15.20', 4: null, 5: null, 6: '10.60.15.40', 7: null }, 'pratinjau tidak mengubah apa pun');
    assert.ok(router.calls.every((c) => c.endsWith('/print')), 'pratinjau hanya membaca router');
});

test('terapkan: router dan billing berubah, antrean lama nonaktif, sesi diputus, lalu pratinjau ulang bersih', async () => {
    const { batchId, total } = await areaIp.startApply(15, { admin: 'tester' });
    assert.strictEqual(total, 4);
    await assert.rejects(() => areaIp.startApply(15), /masih ada proses/i);
    const j = await waitJob();
    assert.deepStrictEqual({ ok: j.ok, failed: j.failed }, { ok: 4, failed: 0 });

    assert.strictEqual(secretOf('ani')['remote-address'], '10.60.15.11');
    assert.strictEqual(secretOf('budi')['remote-address'], '10.60.15.12');
    assert.strictEqual(secretOf('fani')['remote-address'], '10.60.15.40');
    assert.strictEqual(secretOf('dodi')['remote-address'], '10.60.15.30', 'adopt tidak mengubah router');
    assert.deepStrictEqual(await ipsOf(), { 1: '10.60.15.11', 2: '10.60.15.12', 3: '10.60.15.20', 4: '10.60.15.30', 5: null, 6: '10.60.15.40', 7: null });
    const q = router.tables['/queue/simple'].find((x) => x.name === 'Ani Rumah');
    assert.strictEqual(q.disabled, 'true');
    assert.strictEqual(q.comment, '[IP-WILAYAH] ani lama');
    assert.strictEqual(router.tables['/queue/simple'].find((x) => x.name === 'CLIENT KALIONTONG').disabled, 'false');
    const active = router.tables['/ppp/active'].map((a) => a.name);
    assert.deepStrictEqual(active.sort(), ['cici'], 'sesi yang dipindah diputus, yang sudah sesuai tidak');

    const rows = await areaIp.batchRows(batchId);
    assert.ok(rows.every((r) => r.status === 'applied'));
    const again = await areaIp.buildPlan(15);
    assert.deepStrictEqual(again.summary, { keep: 5, adopt: 0, move: 0, skip: 1 });
    const batches = await areaIp.listBatches();
    assert.strictEqual(batches[0].batch_id, batchId);
    assert.strictEqual(batches[0].applied, 4);
});

test('kembalikan: IP router dan billing kembali, antrean aktif lagi dengan komentar lama', async () => {
    const [batch] = await areaIp.listBatches();
    await areaIp.startRevert(batch.batch_id, { admin: 'tester' });
    const j = await waitJob();
    assert.deepStrictEqual({ ok: j.ok, failed: j.failed }, { ok: 4, failed: 0 });
    assert.strictEqual(secretOf('ani')['remote-address'], '192.168.100.5');
    assert.ok(!('remote-address' in secretOf('budi')), 'pelanggan pool kembali tanpa remote-address');
    assert.ok(!('remote-address' in secretOf('fani')));
    assert.strictEqual(secretOf('dodi')['remote-address'], '10.60.15.30');
    assert.deepStrictEqual(await ipsOf(), { 1: null, 2: null, 3: '10.60.15.20', 4: null, 5: null, 6: '10.60.15.40', 7: null });
    const q = router.tables['/queue/simple'].find((x) => x.name === 'Ani Rumah');
    assert.deepStrictEqual([q.disabled, q.comment], ['false', 'ani lama']);
    const rows = await areaIp.batchRows(batch.batch_id);
    assert.ok(rows.every((r) => r.status === 'reverted'));
    await assert.rejects(() => areaIp.startRevert(batch.batch_id), /Tidak ada perubahan/);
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
    assert.deepStrictEqual([k.block, k.customers, k.assigned, k.capacity], ['10.60.15.0/24', 6, 2, 245]);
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
    assert.ok(router.calls.every((c) => c.endsWith('/print')));
});
