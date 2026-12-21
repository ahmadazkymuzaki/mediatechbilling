const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const nocConfig = require('../../services/nocAiConfig');
const store = require('../../services/nocAiStore');
const worker = require('../../services/aiOutageWatcherService');
const guidance = require('../../services/aiNocGuidance');

const raw = new sqlite3.Database(':memory:');
const run = (q, p = []) => new Promise((res, rej) => raw.run(q, p, function (e) { e ? rej(e) : res({ lastID: this.lastID, changes: this.changes }); }));
const all = (q, p = []) => new Promise((res, rej) => raw.all(q, p, (e, r) => (e ? rej(e) : res(r))));
const get = (q, p = []) => new Promise((res, rej) => raw.get(q, p, (e, r) => (e ? rej(e) : res(r))));
const mem = {};
nocConfig.deps.store = { get: (k, d) => (k in mem ? mem[k] : d), set: (k, v) => { mem[k] = v; } };

let NOW = Date.parse('2026-12-21T10:00:00.000Z');
const MIN = 60000;
let mk = {}, sent = [], sendOk = true, customers = {};
test.before(async () => {
    store.deps.db = { dbRun: run, dbAll: all, dbGet: get };
    await run(`ATTACH DATABASE ':memory:' AS logs_db`);
    worker.deps.now = () => NOW;
    worker.deps.loadCustomer = async (id) => customers[id] || null;
    worker.deps.pppoeStatus = async (c) => mk[c.id] || { tersedia: false };
    worker.deps.send = async (phone, text) => { sent.push({ phone, text }); return sendOk; };
});
test.beforeEach(async () => {
    for (const k of Object.keys(mem)) delete mem[k];
    sent = []; sendOk = true; mk = {}; NOW = Date.parse('2026-12-21T10:00:00.000Z');
    customers = { 1: { id: 1, name: 'Budi Santoso', phone: '0811', status: 'active' }, 2: { id: 2, name: 'Sari', phone: '0812', status: 'active' } };
    await store.ensureTables();
    await run('DELETE FROM ai_outage_watchers');
});
const watch = (id, at = NOW) => store.addWatcher({ customer: customers[id], scope: 'pon', verdictCode: 'PON_MASS_FIBER_DISRUPTION', now: at });
const status = async (id) => (await all('SELECT * FROM ai_outage_watchers WHERE customer_id = ?', [id]))[0];

test('pulih: harus online stabil dulu, lalu dikabari satu kali dengan teks aman', async () => {
    await watch(1);
    mk[1] = { tersedia: true, online: true };
    let r = await worker.tick();
    assert.strictEqual(r.dikabari, 0, 'baru online: belum stabil');
    assert.ok((await status(1)).stable_since);
    NOW += 2 * MIN; assert.strictEqual((await worker.tick()).dikabari, 0, 'baru 2 menit < 3 menit');
    NOW += 2 * MIN; r = await worker.tick();
    assert.strictEqual(r.dikabari, 1);
    assert.strictEqual(sent.length, 1);
    assert.match(sent[0].text, /^Halo Kak Budi,/);
    assert.ok(!/\d+\.\d+\.\d+\.\d+/.test(sent[0].text) && !/menit|jam/.test(sent[0].text), 'tanpa IP dan tanpa janji waktu');
    assert.strictEqual((await status(1)).status, 'recovered');
    NOW += 10 * MIN; await worker.tick();
    assert.strictEqual(sent.length, 1, 'tidak dikabari dua kali');
});

test('putus lagi sebelum stabil: penghitung stabil diulang; MikroTik tak terbaca tidak dianggap pulih', async () => {
    await watch(1);
    mk[1] = { tersedia: true, online: true }; await worker.tick();
    NOW += 2 * MIN; mk[1] = { tersedia: true, online: false }; await worker.tick();
    assert.strictEqual((await status(1)).stable_since, null);
    NOW += 2 * MIN; mk[1] = { tersedia: true, online: true }; await worker.tick();
    NOW += 2 * MIN; assert.strictEqual((await worker.tick()).dikabari, 0, 'hitungan dimulai ulang');
    mk[1] = { tersedia: false };
    NOW += 10 * MIN; assert.strictEqual((await worker.tick()).dikabari, 0);
    assert.strictEqual(sent.length, 0);
    assert.strictEqual((await status(1)).status, 'watching');
});

test('kedaluwarsa 24 jam, akun nonaktif dihentikan, fitur OFF tidak mengirim apa pun', async () => {
    await watch(1, NOW - 25 * 3600000);
    await watch(2); customers[2].status = 'suspended';
    mk[1] = { tersedia: true, online: true };
    let r = await worker.tick();
    assert.strictEqual(r.kedaluwarsa, 1);
    assert.strictEqual((await status(1)).status, 'expired');
    assert.strictEqual((await status(2)).status, 'dismissed');
    await run('DELETE FROM ai_outage_watchers'); customers[2].status = 'active'; await watch(2); mk[2] = { tersedia: true, online: true };
    mem['noc_ai.actions.auto_recovery_notify'] = false;
    r = await worker.tick();
    assert.strictEqual(r.dilewati, 'fitur dimatikan');
    mem['noc_ai.actions.auto_recovery_notify'] = true; mem['noc_ai.enabled'] = false;
    assert.strictEqual((await worker.tick()).dilewati, 'fitur dimatikan');
    assert.strictEqual(sent.length, 0);
});

test('gagal kirim: dicoba lagi lalu berhenti setelah 3 kali; klaim ganda ditolak', async () => {
    mem['noc_ai.actions.recovery_stable_minutes'] = 1;
    await watch(1); mk[1] = { tersedia: true, online: true }; sendOk = false;
    for (let i = 0; i < 4; i++) { NOW += 2 * MIN; await worker.tick(); }
    assert.strictEqual(sent.length, 3);
    assert.strictEqual((await status(1)).status, 'recovered', 'setelah 3 gagal dihentikan');
    NOW += 2 * MIN; await worker.tick(); assert.strictEqual(sent.length, 3);
    await run('DELETE FROM ai_outage_watchers'); const w = await watch(2);
    assert.strictEqual(await store.claimRecovered(w.id), true);
    assert.strictEqual(await store.claimRecovered(w.id), false, 'klaim kedua kalah');
});

test('janji "kami kabari otomatis" aktif karena pekerja sudah ada', () => {
    assert.strictEqual(guidance.deps.workerReady(), true);
});
