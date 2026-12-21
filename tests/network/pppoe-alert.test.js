const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const alert = require('../../services/pppoeAlertService');

const raw = new sqlite3.Database(':memory:');
const run = (q, p = []) => new Promise((res, rej) => raw.run(q, p, function (e) { e ? rej(e) : res({ lastID: this.lastID, changes: this.changes }); }));
const all = (q, p = []) => new Promise((res, rej) => raw.all(q, p, (e, r) => (e ? rej(e) : res(r))));
const get = (q, p = []) => new Promise((res, rej) => raw.get(q, p, (e, r) => (e ? rej(e) : res(r))));
const MIN = 60000, WIB = 7 * 3600000;
const wib = (ms) => new Date(ms + WIB).toISOString().slice(0, 19).replace('T', ' ');
// 2026-12-21 10:00 WIB (siang, di luar jam tenang)
let NOW = Date.parse('2026-12-21T03:00:00.000Z');
let sent, cfg;
alert.deps.db = { dbRun: run, dbAll: all, dbGet: get };
alert.deps.deliver = async (tech, title, body, data) => { sent.push({ tech, title, body, data }); };
alert.deps.getSetting = (k, d) => (k.replace('pppoe_alert.', '') in cfg ? cfg[k.replace('pppoe_alert.', '')] : d);
alert.deps.now = () => NOW;

let n = 0;
async function down(areaId, minutesAgo, { reason = 'gangguan', status = 'active', name } = {}) {
    n++;
    const cid = 1000 + n;
    await run('INSERT INTO customers (id, name, status, coverage_area_id) VALUES (?,?,?,?)', [cid, name || `Pelanggan ${n}`, status, areaId]);
    const r = await run(`INSERT INTO downtime_logs (customer_id, username, disconnect_time, reconnect_time, reason, source) VALUES (?,?,?,NULL,?, 'poll')`, [cid, `u${n}`, wib(NOW - minutesAgo * MIN), reason]);
    return r.lastID;
}
const close = (id) => run('UPDATE downtime_logs SET reconnect_time = ? WHERE id = ?', [wib(NOW), id]);

test.before(async () => {
    await run('CREATE TABLE downtime_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, username TEXT, disconnect_time TEXT, reconnect_time TEXT, reason TEXT, source TEXT)');
    await run('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, status TEXT, coverage_area_id INTEGER)');
    await run('CREATE TABLE coverage_areas (id INTEGER PRIMARY KEY, name TEXT)');
    await run('CREATE TABLE technicians (id INTEGER PRIMARY KEY, is_active INTEGER)');
    await run('CREATE TABLE technician_coverage_areas (technician_id INTEGER, coverage_area_id INTEGER)');
    await run(`INSERT INTO coverage_areas VALUES (1,'Gunung Sangkur'),(2,'Maos')`);
    await run('INSERT INTO technicians VALUES (7,1),(8,1),(9,0)');
    await run('INSERT INTO technician_coverage_areas VALUES (7,1),(8,1),(9,1),(8,2)');
});
test.beforeEach(async () => {
    sent = []; cfg = {}; NOW = Date.parse('2026-12-21T03:00:00.000Z'); alert.reset();
    await run('DELETE FROM downtime_logs'); await run('DELETE FROM customers');
    await alert.deps.db.dbRun('DROP TABLE IF EXISTS pppoe_alert_sent'); await alert.deps.db.dbRun('DROP TABLE IF EXISTS pppoe_alert_incidents');
});

test('masa tunggu: baru offline tidak dikirim; setelah 10 menit dikirim; yang sudah online lagi tidak pernah dikirim', async () => {
    const flap = await down(1, 3); const stay = await down(1, 4);
    assert.deepStrictEqual(await alert.tick(NOW), { massal: 0, pembaruan: 0, pulih: 0, individu: 0, ditahan_jam_tenang: 0, dilewati: null });
    assert.strictEqual(sent.length, 0);
    await close(flap);
    NOW += 8 * MIN;
    const r = await alert.tick(NOW);
    assert.strictEqual(r.individu, 1);
    assert.deepStrictEqual(sent.map((s) => s.tech).sort(), [7, 8], 'hanya teknisi aktif di area 1');
    assert.match(sent[0].body, /offline sejak 12 menit/);
    sent = []; NOW += 20 * MIN;
    assert.strictEqual((await alert.tick(NOW)).individu, 0, 'tidak dikirim dua kali');
    assert.strictEqual(sent.length, 0);
    assert.ok(stay);
});

test('putus tunggal digabung per teknisi dalam satu push, dan dibatasi jendela batch', async () => {
    await down(1, 20); await down(1, 15); await down(2, 12);
    const r = await alert.tick(NOW);
    assert.strictEqual(r.individu, 3);
    assert.strictEqual(sent.length, 2, 'teknisi 7 dan 8 masing-masing satu push');
    const t8 = sent.find((s) => s.tech === 8);
    assert.match(t8.title, /3 pelanggan offline/);
    sent = []; await down(1, 11);
    NOW += 5 * MIN; assert.strictEqual((await alert.tick(NOW)).individu, 0, 'jendela batch 15 menit belum lewat');
    NOW += 11 * MIN; assert.strictEqual((await alert.tick(NOW)).individu, 1);
});

test('gangguan massal: satu peringatan, push individu area itu ditahan, pembaruan terbatas, lalu satu kabar pulih', async () => {
    const ids = []; for (let i = 0; i < 5; i++) ids.push(await down(1, 15));
    let r = await alert.tick(NOW);
    assert.strictEqual(r.massal, 1);
    assert.strictEqual(sent.length, 2);
    assert.match(sent[0].title, /Gangguan massal — Gunung Sangkur/);
    assert.strictEqual(sent[0].data.count, '5');
    sent = [];
    for (let i = 0; i < 2; i++) ids.push(await down(1, 12));
    NOW += 2 * MIN; r = await alert.tick(NOW);
    assert.deepStrictEqual([r.massal, r.pembaruan, r.individu], [0, 0, 0], 'tidak spam saat bertambah sedikit');
    for (let i = 0; i < 4; i++) ids.push(await down(1, 12));
    NOW += 31 * MIN; r = await alert.tick(NOW);
    assert.strictEqual(r.pembaruan, 1);
    assert.match(sent[0].body, /Kini 11 pelanggan offline/);
    sent = [];
    for (const id of ids) await close(id);
    NOW += 2 * MIN; r = await alert.tick(NOW);
    assert.strictEqual(r.pulih, 1);
    assert.match(sent[0].title, /Pulih — Gunung Sangkur/);
    assert.match(sent[0].body, /puncak 11/);
    sent = []; NOW += 2 * MIN;
    assert.strictEqual((await alert.tick(NOW)).pulih, 0, 'pulih hanya sekali');
});

test('isolir, nonaktif, dan router restart tidak pernah memicu peringatan', async () => {
    await down(1, 30, { reason: 'isolir' }); await down(1, 30, { reason: 'router_restart' });
    await down(1, 30, { status: 'suspended' }); await down(1, 30, { status: 'inactive' });
    const r = await alert.tick(NOW);
    assert.strictEqual(r.individu + r.massal, 0);
    assert.strictEqual(sent.length, 0);
});

test('jam tenang: putus tunggal ditahan lalu dikirim saat pagi; gangguan massal tetap berbunyi', async () => {
    NOW = Date.parse('2026-12-21T17:00:00.000Z'); // 00:00 WIB
    await down(2, 40);
    let r = await alert.tick(NOW);
    assert.strictEqual(r.ditahan_jam_tenang, 1); assert.strictEqual(sent.length, 0);
    for (let i = 0; i < 5; i++) await down(1, 20);
    r = await alert.tick(NOW);
    assert.strictEqual(r.massal, 1, 'massal tidak ditahan jam tenang');
    sent = [];
    NOW = Date.parse('2026-12-21T23:30:00.000Z'); // 06:30 WIB
    r = await alert.tick(NOW);
    assert.strictEqual(r.individu, 1);
    assert.match(sent[0].body, /masih offline|offline sejak/);
    assert.strictEqual(alert.isQuiet(Date.parse('2026-12-21T03:00:00.000Z'), alert.config()), false);
});

test('fitur OFF: tidak mengirim apa pun; pengaturan di luar rentang memakai bawaan', async () => {
    await down(1, 30);
    cfg = { enabled: false };
    assert.strictEqual((await alert.tick(NOW)).dilewati, 'fitur dimatikan');
    assert.strictEqual(alert.isEnabled(), false);
    cfg = { grace_minutes: 0, mass_threshold: 'abc', quiet_start: 99 };
    const c = alert.config();
    assert.deepStrictEqual([c.grace_minutes, c.mass_threshold, c.quiet_start], [10, 5, 22]);
    assert.strictEqual(sent.length, 0);
});

test('pengaturan: masa tunggu dan ambang massal bisa diubah', async () => {
    cfg = { grace_minutes: 20, mass_threshold: 3 };
    for (let i = 0; i < 3; i++) await down(1, 15);
    assert.strictEqual((await alert.tick(NOW)).massal, 0, 'belum 20 menit');
    NOW += 6 * MIN;
    assert.strictEqual((await alert.tick(NOW)).massal, 1);
});

test('simpan pengaturan: validasi rentang, tipe, dan kunci asing', () => {
    const saved = {};
    const set = (k, v) => { saved[k] = v; };
    assert.strictEqual(alert.save({ grace_minutes: 15, quiet_enabled: false }, set).ok, true);
    assert.deepStrictEqual(saved, { 'pppoe_alert.grace_minutes': 15, 'pppoe_alert.quiet_enabled': false });
    for (const bad of [{ grace_minutes: 0 }, { grace_minutes: 2.5 }, { mass_threshold: '' }, { quiet_start: 24 }, { enabled: 'ya' }, { hack: 1 }, { grace_minutes: true }]) {
        const r = alert.save(bad, set);
        assert.strictEqual(r.ok, false, JSON.stringify(bad));
    }
    assert.strictEqual(Object.keys(saved).length, 2, 'patch yang gagal tidak menyimpan apa pun');
});
