const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const dt = require('../../services/pppoeDowntime');

const raw = new sqlite3.Database(':memory:');
const run = (q, p = []) => new Promise((res, rej) => raw.run(q, p, function (e) { e ? rej(e) : res({ lastID: this.lastID, changes: this.changes }); }));
const all = (q, p = []) => new Promise((res, rej) => raw.all(q, p, (e, r) => (e ? rej(e) : res(r))));
const get = (q, p = []) => new Promise((res, rej) => raw.get(q, p, (e, r) => (e ? rej(e) : res(r))));

const T0 = Date.UTC(2026, 6, 10, 0, 0, 0); // epoch ms; WIB = +7h
const MIN = 60000;
const snap = (over = {}) => ({ router: 'R1', ok: true, active: new Map(), secrets: new Map(), uptimeSec: 999999, ...over });
const sec = (name, extra = {}) => [name.toLowerCase(), { name, disabled: false, lastLogout: '', reason: '', ...extra }];
const act = (name, uptimeSec) => [name.toLowerCase(), { uptimeSec }];

test.before(async () => {
    dt.deps.db = { dbRun: run, dbAll: all, dbGet: get };
    dt.deps.getSetting = (k, d) => d;
    await run(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, status TEXT, pppoe_username TEXT)`);
    await run(`CREATE TABLE downtime_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, username TEXT, disconnect_time DATETIME, reconnect_time DATETIME, duration_minutes INTEGER)`);
    await run(`INSERT INTO customers VALUES (1,'Budi','0811','active','budi'),(2,'Sari','0822','active','sari'),(3,'Tono','0833','suspended','tono')`);
});
test.after(() => raw.close());

test('parseUptime dan parseRouterTime', () => {
    assert.strictEqual(dt.parseUptime('1d02:03:04'), 86400 + 2 * 3600 + 3 * 60 + 4);
    assert.strictEqual(dt.parseUptime('1w2d3h4m5s'), 604800 + 172800 + 10800 + 240 + 5);
    assert.strictEqual(dt.parseUptime('45s'), 45);
    assert.strictEqual(dt.parseUptime(''), null);
    assert.strictEqual(dt.parseRouterTime('jul/10/2026 07:00:00', 7), T0);
    assert.strictEqual(dt.parseRouterTime('xx', 7), null);
});

test('putus lalu tersambung: baris dibuka lalu ditutup memakai awal sesi, bukan waktu poll', async () => {
    await dt.reconcile([snap({ active: new Map([act('budi', 3600)]), secrets: new Map([sec('budi')]) })], T0);
    await dt.reconcile([snap({ secrets: new Map([sec('budi', { lastLogout: 'jul/10/2026 07:04:00', reason: 'peer-disconnected' })]) })], T0 + 5 * MIN);
    let rows = await all(`SELECT * FROM downtime_logs WHERE username='budi'`);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].reconnect_time, null);
    assert.strictEqual(rows[0].disconnect_time, '2026-07-10 07:04:00'); // dari last-logged-out router
    assert.strictEqual(rows[0].reason, 'gangguan');
    // poll lagi, masih putus: tidak ada baris ganda
    await dt.reconcile([snap({ secrets: new Map([sec('budi')]) })], T0 + 8 * MIN);
    assert.strictEqual((await all(`SELECT id FROM downtime_logs WHERE username='budi'`)).length, 1);
    // tersambung kembali, sesi mulai 2 menit sebelum poll (T0+10m -> awal T0+8m... pakai 120s)
    await dt.reconcile([snap({ active: new Map([act('budi', 120)]), secrets: new Map([sec('budi')]) })], T0 + 10 * MIN);
    rows = await all(`SELECT * FROM downtime_logs WHERE username='budi'`);
    assert.strictEqual(rows[0].reconnect_time, '2026-07-10 07:08:00');
    assert.strictEqual(rows[0].duration_seconds, 4 * 60);
    assert.strictEqual(rows[0].duration_minutes, 4);
});

test('router tidak terjangkau: tidak ada pelanggan ditandai putus', async () => {
    const before = (await all('SELECT id FROM downtime_logs')).length;
    const sum = await dt.reconcile([{ router: 'R1', ok: false }], T0 + 20 * MIN);
    assert.strictEqual(sum.skippedRouters, 1);
    assert.strictEqual((await all('SELECT id FROM downtime_logs')).length, before);
});

test('putus singkat di antara dua poll terekam lewat last-logged-out', async () => {
    await dt.reconcile([snap({ active: new Map([act('sari', 5000)]), secrets: new Map([sec('sari')]) })], T0 + 30 * MIN);
    // poll berikut: sudah aktif lagi, sesi baru mulai 1 menit lalu; logout 3 menit lalu
    await dt.reconcile([snap({ active: new Map([act('sari', 60)]), secrets: new Map([sec('sari', { lastLogout: 'jul/10/2026 07:36:00', reason: 'lcp-timeout' })]) })], T0 + 40 * MIN);
    const rows = await all(`SELECT * FROM downtime_logs WHERE username='sari'`);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].disconnect_time, '2026-07-10 07:36:00');
    assert.strictEqual(rows[0].reconnect_time, '2026-07-10 07:39:00');
    assert.strictEqual(rows[0].reason, 'gangguan');
    // poll ulang tidak menggandakan
    await dt.reconcile([snap({ active: new Map([act('sari', 120)]), secrets: new Map([sec('sari', { lastLogout: 'jul/10/2026 07:36:00' })]) })], T0 + 41 * MIN);
    assert.strictEqual((await all(`SELECT id FROM downtime_logs WHERE username='sari'`)).length, 1);
});

test('router restart: celah dari terakhir terlihat online sampai sesi baru tercatat', async () => {
    await dt.reconcile([snap({ active: new Map([act('budi', 9000)]), secrets: new Map([sec('budi')]), uptimeSec: 50000 })], T0 + 60 * MIN);
    // 10 menit kemudian router baru hidup 3 menit (uptime 180s) dan sesi mulai 2 menit lalu
    await dt.reconcile([snap({ active: new Map([act('budi', 120)]), secrets: new Map([sec('budi')]), uptimeSec: 180 })], T0 + 70 * MIN);
    const rows = await all(`SELECT * FROM downtime_logs WHERE username='budi' AND reason='router_restart'`);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].disconnect_time, '2026-07-10 08:00:00');
    assert.strictEqual(rows[0].reconnect_time, '2026-07-10 08:08:00');
});

test('akun isolir dicatat sebagai isolir, bukan gangguan', async () => {
    await dt.reconcile([snap({ secrets: new Map([sec('tono', { disabled: true })]) })], T0 + 80 * MIN);
    const r = await get(`SELECT reason, reconnect_time FROM downtime_logs WHERE username='tono'`);
    assert.strictEqual(r.reason, 'isolir');
    assert.strictEqual(r.reconnect_time, null);
});

test('rekap bulanan: dipotong per bulan, isolir dipisah, baris lama menggantung diabaikan', async () => {
    await run('DELETE FROM downtime_logs'); await run('DELETE FROM pppoe_downtime_state'); await run('DELETE FROM pppoe_downtime_meta');
    await run(`INSERT INTO pppoe_downtime_meta VALUES ('started_at','2026-06-01 00:00:00')`);
    const ins = (u, a, b, reason, source) => run(`INSERT INTO downtime_logs (customer_id, username, disconnect_time, reconnect_time, reason, source) VALUES (1,?,?,?,?,?)`, [u, a, b, reason, source]);
    await ins('budi', '2026-07-31 23:00:00', '2026-08-01 01:00:00', 'gangguan', 'poll');   // lintas bulan
    await ins('budi', '2026-07-05 10:00:00', '2026-07-05 10:30:00', 'gangguan', 'poll');
    await ins('budi', '2026-07-06 00:00:00', '2026-07-07 00:00:00', 'isolir', 'poll');
    await ins('sari', '2026-07-02 00:00:00', null, 'gangguan', 'webhook');                  // lama, menggantung
    await ins('sari', '2026-05-10 10:00:00', '2026-05-10 11:00:00', 'gangguan', null);      // lama, bulan lain
    const now = Date.UTC(2026, 7, 15); // 15 Agu 2026
    const jul = await dt.monthly('2026-07', now);
    const b = jul.rows.find((r) => r.username === 'budi');
    assert.strictEqual(b.outages, 2);
    assert.strictEqual(b.down_seconds, 3600 + 1800); // 1 jam terpotong di Juli + 30 menit
    assert.strictEqual(b.longest_seconds, 3600);
    assert.strictEqual(b.isolir_seconds, 86400);
    assert.ok(!jul.rows.find((r) => r.username === 'sari'), 'baris lama menggantung tidak dihitung');
    const aug = await dt.monthly('2026-08', now);
    assert.strictEqual(aug.rows.find((r) => r.username === 'budi').down_seconds, 3600);
    assert.strictEqual(aug.rows.find((r) => r.username === 'budi').outages, 0, 'putus bermula Juli tidak dihitung kejadian Agustus');
});

test('snapshot bulan lalu dibekukan sekali dan dipakai report()', async () => {
    const now = Date.UTC(2026, 7, 2); // 2 Agu 2026
    const res = await dt.ensureSnapshot(now);
    assert.strictEqual(res.period, '2026-07');
    assert.ok((await get(`SELECT COUNT(*) c FROM pppoe_downtime_monthly WHERE period='2026-07'`)).c >= 1);
    assert.strictEqual(await dt.ensureSnapshot(now), null, 'tidak dibekukan dua kali');
    await run(`UPDATE downtime_logs SET reconnect_time='2026-07-05 12:30:00' WHERE username='budi' AND disconnect_time='2026-07-05 10:00:00'`);
    const frozen = await dt.report('2026-07', now);
    assert.strictEqual(frozen.live, false);
    assert.strictEqual(frozen.rows.find((r) => r.username === 'budi').down_seconds, 3600 + 1800);
});

test('snapshot tidak dibuat bila pemantauan belum berjalan sepanjang bulan itu', async () => {
    await run('DELETE FROM pppoe_downtime_monthly'); await run('DELETE FROM pppoe_downtime_meta');
    await run(`INSERT INTO pppoe_downtime_meta VALUES ('started_at','2026-07-20 00:00:00')`);
    assert.strictEqual(await dt.ensureSnapshot(Date.UTC(2026, 7, 2)), null);
});

test('router tak terjangkau lalu kembali: pelanggan yang masih offline dihitung sejak terakhir terlihat online', async () => {
    await run('DELETE FROM downtime_logs'); await run('DELETE FROM pppoe_downtime_state'); await run('DELETE FROM pppoe_downtime_meta');
    await dt.reconcile([snap({ active: new Map([act('budi', 9000)]), secrets: new Map([sec('budi')]), uptimeSec: 50000 })], T0);
    await dt.reconcile([{ router: 'R1', ok: false }], T0 + 2 * MIN);       // router restart, tak terbaca
    await dt.reconcile([{ router: 'R1', ok: false }], T0 + 4 * MIN);
    // router kembali (uptime 60 dtk) tetapi budi belum tersambung
    await dt.reconcile([snap({ secrets: new Map([sec('budi')]), uptimeSec: 60 })], T0 + 6 * MIN);
    let r = await get(`SELECT * FROM downtime_logs WHERE username='budi'`);
    assert.strictEqual(r.disconnect_time, '2026-07-10 07:00:00'); // terakhir terlihat online, bukan waktu poll
    assert.strictEqual(r.reason, 'router_restart');
    assert.strictEqual(r.reconnect_time, null);
    // tersambung 2 menit kemudian
    await dt.reconcile([snap({ active: new Map([act('budi', 30)]), secrets: new Map([sec('budi')]), uptimeSec: 180 })], T0 + 8 * MIN);
    r = await get(`SELECT * FROM downtime_logs WHERE username='budi'`);
    assert.strictEqual(r.duration_seconds, 7 * 60 + 30);
});
