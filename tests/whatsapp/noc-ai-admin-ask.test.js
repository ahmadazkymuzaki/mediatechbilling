const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const nocConfig = require('../../services/nocAiConfig');
const store = require('../../services/nocAiStore');
const ask = require('../../services/aiNocAdminAsk');
const actions = require('../../services/aiNocActions');
const diag = require('../../services/aiDiagnosis');
const guidance = require('../../services/aiNocGuidance');
const worker = require('../../services/aiOutageWatcherService');

const raw = new sqlite3.Database(':memory:');
const run = (q, p = []) => new Promise((res, rej) => raw.run(q, p, function (e) { e ? rej(e) : res({ lastID: this.lastID, changes: this.changes }); }));
const all = (q, p = []) => new Promise((res, rej) => raw.all(q, p, (e, r) => (e ? rej(e) : res(r))));
const get = (q, p = []) => new Promise((res, rej) => raw.get(q, p, (e, r) => (e ? rej(e) : res(r))));
const mem = {};
nocConfig.deps.store = { get: (k, d) => (k in mem ? mem[k] : d), set: (k, v) => { mem[k] = v; } };
const MIN = 60000;
let NOW, sent;
const ADMINS = ['6281111', '6282222'];
const noc = (extra = {}) => ({ enabled: true, layers: [], verdict: { code: 'PON_AREA_POWER_OUTAGE', layer: 4, scope: 'pon', mass: true, ticket_hint: 'none', ringkasan: 'Indikasi pemadaman listrik', rekomendasi: '', bukti: {} }, topologi: { olt: 'OLT-A', pon: '0/1', odp: 'ODP-A', onu_tertaut: true }, ...extra });
const cust = (id) => ({ id, name: 'Budi Santoso', phone: '0811' + id, status: 'active' });

test.before(async () => {
    store.deps.db = { dbRun: run, dbAll: all, dbGet: get };
    await run(`ATTACH DATABASE ':memory:' AS logs_db`);
    ask.deps.now = () => NOW;
    ask.deps.adminNumbers = () => ADMINS;
    ask.deps.isAdmin = (n) => ADMINS.includes(String(n));
    ask.deps.send = async (to, text) => { sent.push({ to, text }); return true; };
    guidance.deps.workerReady = () => true;
});
test.beforeEach(async () => {
    for (const k of Object.keys(mem)) delete mem[k];
    mem['noc_ai.admin_ask.enabled'] = true;
    NOW = Date.parse('2026-12-21T10:00:00.000Z'); sent = [];
    await store.ensureTables();
    await run('DELETE FROM ai_noc_incidents'); await run("DELETE FROM sqlite_sequence WHERE name='ai_noc_incidents'"); await run('DELETE FROM ai_outage_watchers');
});

test('bertanya ke semua admin sekali per cakupan; keluhan berikutnya hanya menambah hitungan', async () => {
    const a = await ask.onMassVerdict({ noc: noc(), now: NOW });
    assert.strictEqual(a.asked, true);
    assert.deepStrictEqual(sent.map((s) => s.to), ADMINS);
    assert.match(sent[0].text, /#1\b/);
    assert.match(sent[0].text, /OLT OLT-A · PON 0\/1/);
    assert.ok(!/kabel.*putus/i.test(sent[0].text) && !/\d+\.\d+\.\d+\.\d+/.test(sent[0].text));
    const b = await ask.onMassVerdict({ noc: noc(), now: NOW + 5 * MIN });
    assert.strictEqual(b.asked, false);
    assert.strictEqual(sent.length, 2);
    assert.strictEqual((await store.getIncident(1)).affected, 2);
    const other = await ask.onMassVerdict({ noc: noc({ topologi: { olt: 'OLT-A', pon: '0/2' } }), now: NOW });
    assert.strictEqual(other.asked, true, 'PON lain = kasus lain');
    const later = await ask.onMassVerdict({ noc: noc(), now: NOW + 61 * MIN });
    assert.strictEqual(later.asked, true, 'lewat jeda: bertanya lagi');
});

test('serentak: dua keluhan bersamaan tidak membuat dua kasus', async () => {
    const [x, y] = await Promise.all([ask.onMassVerdict({ noc: noc(), now: NOW }), ask.onMassVerdict({ noc: noc(), now: NOW })]);
    assert.strictEqual([x, y].filter((r) => r.asked).length, 1);
    assert.strictEqual((await store.listIncidents()).length, 1);
});

test('fitur OFF atau master OFF: tidak bertanya; vonis individu tidak bertanya', async () => {
    mem['noc_ai.admin_ask.enabled'] = false;
    assert.strictEqual((await ask.onMassVerdict({ noc: noc(), now: NOW })).asked, false);
    mem['noc_ai.admin_ask.enabled'] = true; mem['noc_ai.enabled'] = false;
    assert.strictEqual((await ask.onMassVerdict({ noc: noc(), now: NOW })).asked, false);
    mem['noc_ai.enabled'] = true;
    const n = noc(); n.verdict.mass = false;
    assert.strictEqual((await ask.onMassVerdict({ noc: n, now: NOW })).asked, false);
    assert.strictEqual(sent.length, 0);
});

test('balasan admin: hanya admin, hanya kasus yang ada, dibersihkan; abaikan menutup kasus', async () => {
    await ask.onMassVerdict({ noc: noc(), now: NOW }); sent = [];
    assert.strictEqual(await ask.handleAdminReply({ senderNumber: '6289999', text: '#1 listrik padam' }), false, 'bukan admin');
    assert.strictEqual(await ask.handleAdminReply({ senderNumber: '6281111', text: '#77 listrik padam' }), false, 'kasus tak ada: lanjut ke perintah lain');
    assert.strictEqual(await ask.handleAdminReply({ senderNumber: '6281111', text: 'listrik padam' }), false);
    assert.strictEqual((await store.getIncident(1)).status, 'open');
    assert.strictEqual(await ask.handleAdminReply({ senderNumber: '6281111', text: '#1 PLN padam, hubungi 081234567890 router 192.168.1.1 password=abc' }), true);
    const inc = await store.getIncident(1);
    assert.strictEqual(inc.status, 'answered');
    assert.ok(!/\d{8,}|192\.168|abc/.test(inc.reason), inc.reason);
    assert.match(inc.reason, /PLN padam/);
    assert.match(sent[0].text, /Dicatat untuk kasus #1/);
    await ask.onMassVerdict({ noc: noc({ topologi: { olt: 'OLT-B', pon: '0/1' } }), now: NOW });
    assert.strictEqual(await ask.handleAdminReply({ senderNumber: '6282222', text: '#2 abaikan' }), true);
    assert.strictEqual((await store.getIncident(2)).status, 'closed');
});

test('penyebab dipakai bot: masuk langkah AI dan fakta noc, kedaluwarsa 24 jam, OFF tidak dipakai', async () => {
    await ask.onMassVerdict({ noc: noc(), now: NOW });
    await ask.handleAdminReply({ senderNumber: '6281111', text: '#1 PLN padam di area Gunung' });
    const key = ask.scopeKeyOf(noc().verdict, noc().topologi);
    assert.match(await ask.reasonFor(key, NOW + MIN), /PLN padam/);
    assert.strictEqual(await ask.reasonFor(key, NOW + 25 * 60 * MIN), null);
    diag.deps.pppoeStatus = async () => ({ tersedia: true, online: false, nonaktif: false });
    diag.deps.modemData = async () => null; diag.deps.checkUpstreamStatus = async () => ({ aktif: false });
    diag.deps.nocCorrelate = async () => noc();
    const d = await diag.diagnose({ ...cust(1), recent_invoices: [] }, 'internet mati', []);
    assert.match(d.langkah.join(' '), /penyebabnya: "PLN padam di area Gunung"/);
    assert.strictEqual(d.noc.alasan_tim, 'PLN padam di area Gunung');
    assert.ok(!JSON.stringify(d).includes('OLT-A'));
    mem['noc_ai.admin_ask.enabled'] = false;
    const d2 = await diag.diagnose({ ...cust(1), recent_invoices: [] }, 'internet mati', []);
    assert.ok(!/penyebabnya/.test(d2.langkah.join(' ')));
    diag.deps.nocCorrelate = null;
});

test('tanpa balasan: bot tetap netral; pengingat sekali; kasus tua ditutup', async () => {
    await ask.onMassVerdict({ noc: noc(), now: NOW }); sent = [];
    assert.strictEqual(await ask.reasonFor(ask.scopeKeyOf(noc().verdict, noc().topologi), NOW), null);
    assert.deepStrictEqual(await ask.remind(NOW + 5 * MIN), { diingatkan: 0, ditutup: 0 });
    assert.strictEqual((await ask.remind(NOW + 11 * MIN)).diingatkan, 1);
    assert.strictEqual(sent.length, 2);
    assert.match(sent[0].text, /Pengingat kasus #1/);
    assert.strictEqual((await ask.remind(NOW + 20 * MIN)).diingatkan, 0, 'hanya sekali');
    assert.strictEqual((await ask.remind(NOW + 25 * 60 * MIN)).ditutup, 1);
});

test('aksi NOC: mencatat tanya_admin dan memakai kunci cakupan yang sama untuk pengawas', async () => {
    const diagnosis = {}; Object.defineProperty(diagnosis, '_noc', { value: noc(), enumerable: false });
    const r = await actions.record({ customer: cust(1), diagnosis, text: 'mati', now: NOW });
    assert.ok(r.actions.includes('tanya_admin') && r.actions.includes('pengawas_pemulihan'));
    const r2 = await actions.record({ customer: cust(2), diagnosis, text: 'mati', now: NOW + MIN });
    assert.ok(r2.actions.includes('kasus_sudah_ada'));
    const w = await store.listWatchers({ status: 'watching' });
    assert.deepStrictEqual([...new Set(w.map((x) => x.scope_key))], ['pon:OLT-A|0/1']);
    const sim = await actions.record({ customer: cust(3), diagnosis, text: 'uji', simulated: true, now: NOW });
    assert.ok(!sim.actions.includes('tanya_admin'), 'simulasi tidak mengirim WA ke admin');
    assert.strictEqual(sent.length, 2);
});

test('pesan pulih menyebut penyebab dari admin bila ada', async () => {
    assert.ok(!/Informasi dari tim/.test(worker.recoveryText('Budi Santoso')));
    assert.match(worker.recoveryText('Budi Santoso', 'PLN padam'), /Informasi dari tim kami: PLN padam\./);
});
