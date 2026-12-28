const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const dev = require('../../services/aiDeviceActions');

const raw = new sqlite3.Database(':memory:');
const run = (q, p = []) => new Promise((res, rej) => raw.run(q, p, function (e) { e ? rej(e) : res({ lastID: this.lastID, changes: this.changes }); }));
const all = (q, p = []) => new Promise((res, rej) => raw.all(q, p, (e, r) => (e ? rej(e) : res(r))));
const get = (q, p = []) => new Promise((res, rej) => raw.get(q, p, (e, r) => (e ? rej(e) : res(r))));

let NOW = Date.parse('2026-12-28T13:55:00.000Z');
let acsCalls = [];
let oltCalls = [];
let keptWifi = [];
let nocCfgState = {};
let oltShouldFail = false;

const customer = {
    id: 101,
    name: 'Mustainah Kaliwedi',
    phone: '08123456789',
    status: 'active',
    pppoe_username: '10-Mustainah',
    onu_sn: 'ZTEGC1234567'
};

test.before(async () => {
    await run('CREATE TABLE acsl_device (sn TEXT PRIMARY KEY, model TEXT, online INTEGER, ssid TEXT, pppoe TEXT, missing INTEGER DEFAULT 0, synced_at TEXT)');
    await run('CREATE TABLE acsl_link (sn TEXT, customer_id INTEGER)');
    await run('CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT, brand TEXT, ip_address TEXT)');
    await run('CREATE TABLE olt_onus (olt_id INTEGER, onu_index TEXT, onu_id INTEGER, sn TEXT, mac TEXT, status TEXT, customer_id INTEGER)');
    await run('CREATE TABLE olt_onu_state (olt_id INTEGER, onu_index TEXT, down_reason TEXT)');

    await run(`INSERT INTO acsl_device VALUES ('ZTEGC1234567', 'F660', 1, 'Lama', '10-Mustainah', 0, '2026-12-28T13:50:00Z')`);
    await run(`INSERT INTO acsl_link VALUES ('ZTEGC1234567', 101)`);
    await run(`INSERT INTO olts VALUES (1, 'OLT GUNUNG SANGKUR', 'hioso', '192.168.20.89')`);
    await run(`INSERT INTO olt_onus VALUES (1, '0/2:14', 214, 'ZTEGC1234567', NULL, 'online', 101)`);

    dev.deps.db = { dbRun: run, dbAll: all, dbGet: get };
    dev.deps.now = () => NOW;
    dev.deps.nocConfig = {
        get: () => ({
            enabled: true,
            actions: {
                allow_acslite_wifi_change: true,
                allow_remote_onu_reboot: true,
                onu_reboot_cooldown_hours: 1,
                ...nocCfgState
            },
            thresholds: { modem_temp: 70 }
        })
    };
    dev.deps.nocStore = { logDecision: async () => {} };
    dev.deps.acsConfig = { getConfig: () => ({ ready: true }) };
    dev.deps.acsClient = {
        action: async (sn, name, body) => {
            acsCalls.push({ sn, name, body });
            return { immediate: true };
        }
    };
    dev.deps.acsAudit = { log: async () => {} };
    dev.deps.acsCustomer = { keep: async (sn, payload) => { keptWifi.push({ sn, payload }); } };
    dev.deps.oltService = { getOltById: async (id) => get('SELECT * FROM olts WHERE id = ?', [id]) };
    dev.deps.hiosoTelnet = {
        rebootOnu: async (olt, onuIndex) => {
            oltCalls.push({ brand: olt.brand, olt: olt.name, onuIndex });
            if (oltShouldFail) return { success: false, error: 'telnet busy' };
            return { success: true, message: 'OK' };
        }
    };
    dev.deps.hiosoSnmp = {
        rebootOnuSnmp: async () => !oltShouldFail
    };
    dev.deps.escalation = {
        createWifiTicket: () => ({ id: 'T-99', sentence: 'Tiket ganti WiFi #T-99 dibuat.' })
    };
});

test.after(async () => {
    await new Promise((r) => raw.close(() => r()));
});

test.beforeEach(async () => {
    dev.reset();
    acsCalls = [];
    oltCalls = [];
    keptWifi = [];
    nocCfgState = {};
    oltShouldFail = false;
    NOW = Date.parse('2026-12-28T13:55:00.000Z');
    await run(`UPDATE olt_onus SET status = 'online' WHERE customer_id = 101`);
    await run(`DELETE FROM olt_onu_state`);
});

test('Ganti WiFi: tolak password < 8 karakter (misal 281126), minta konfirmasi 1x untuk input valid, lalu eksekusi setelah dijawab YA', async () => {
    // 1. Password 6 angka ("281126") ditolak sebelum menyentuh ACS Lite
    const bad = await dev.processAiReply({
        reply: 'Baik Kak [[WIFI-SET:ssid=Zhafira|pass=281126]]',
        customer,
        lastMessage: 'Zhafira 281126'
    });
    assert.match(bad.text, /minimal harus \*8 karakter\*/);
    assert.strictEqual(acsCalls.length, 0);

    // 2. Input valid ("Zhafira" + "28112600"): belum dieksekusi, minta konfirmasi YA 1x dulu
    const step1 = await dev.processAiReply({
        reply: 'Siap Kak [[WIFI-SET:ssid=Zhafira|pass=28112600]]',
        customer,
        lastMessage: 'Zhafira 28112600'
    });
    assert.strictEqual(step1.actionExecuted, 'wifi_pending_confirm');
    assert.match(step1.text, /Konfirmasi sekali lagi ya Kak Mustainah/);
    assert.match(step1.text, /\*Zhafira\*/);
    assert.doesNotMatch(step1.text, /28112600/, 'password tidak ditampilkan utuh di pesan konfirmasi');
    assert.strictEqual(acsCalls.length, 0, 'belum dieksekusi sebelum pelanggan balas YA');

    // 3. Pelanggan balas "Ya" -> langsung dieksekusi ke ACS Lite
    const step2 = await dev.handlePendingConfirmation({ customer, text: 'Ya kak' });
    assert.strictEqual(step2.handled, true);
    assert.strictEqual(acsCalls.length, 1);
    assert.deepStrictEqual(acsCalls[0], {
        sn: 'ZTEGC1234567',
        name: 'wifi',
        body: { ssid: 'Zhafira', password: '28112600' }
    });
    assert.strictEqual(keptWifi.length, 1);
    assert.match(step2.reply, /berhasil kami perbarui/);
});

test('Ganti WiFi: jawaban BATAL membatalkan perubahan tanpa memanggil ACS Lite', async () => {
    await dev.processAiReply({
        reply: '[[WIFI-SET:ssid=RumahBaru]]',
        customer,
        lastMessage: 'ganti nama wifi RumahBaru'
    });
    const cancel = await dev.handlePendingConfirmation({ customer, text: 'gak jadi deh' });
    assert.strictEqual(cancel.handled, true);
    assert.match(cancel.reply, /kami batalkan/);
    assert.strictEqual(acsCalls.length, 0);
});

test('Reboot TIDAK URGENT (koneksi online normal): wajib konfirmasi 1x dulu, lalu eksekusi lewat OLT utama saat dijawab YA', async () => {
    const healthyDiag = { mikrotik: { tersedia: true, online: true }, modem: { online: true } };

    const ask = await dev.processAiReply({
        reply: 'Baik Kak [[REBOOT-ONU]]',
        customer,
        diagnosis: healthyDiag,
        lastMessage: 'tolong restart modem saya dong'
    });
    assert.strictEqual(ask.actionExecuted, 'reboot_pending_confirm');
    assert.match(ask.text, /Balas \*YA\*/);
    assert.strictEqual(oltCalls.length, 0, 'belum me-reboot OLT sebelum konfirmasi YA');

    const confirm = await dev.handlePendingConfirmation({ customer, text: 'oke gas', diagnosis: healthyDiag });
    assert.strictEqual(confirm.handled, true);
    assert.strictEqual(oltCalls.length, 1, 'dieksekusi lewat OLT utama');
    assert.strictEqual(oltCalls[0].onuIndex, '0/2:14');
    assert.strictEqual(acsCalls.length, 0, 'tidak menyentuh ACS Lite karena OLT utama sudah sukses');
    assert.match(confirm.reply, /server OLT pusat/);
});

test('Reboot URGENT (ONU online di OLT tapi sesi PPPoE/WAN hang): langsung eksekusi via OLT tanpa tanya ulang + fallback ACS Lite bila OLT gagal', async () => {
    const urgentDiag = {
        mikrotik: { tersedia: true, online: false },
        modem: { online: true }
    };
    Object.defineProperty(urgentDiag, '_noc', {
        enumerable: false,
        value: { enabled: true, topologi: { onu_tertaut: true, onu_online: true }, verdict: { code: 'ONU_ONLINE_PPPOE_DOWN', mass: false } }
    });

    const urgentRes = await dev.processAiReply({
        reply: '[[REBOOT-ONU]]',
        customer,
        diagnosis: urgentDiag,
        lastMessage: 'internet bengong ga jalan dari tadi tolong restart'
    });
    assert.strictEqual(urgentRes.actionExecuted, 'reboot_urgent_olt');
    assert.strictEqual(oltCalls.length, 1, 'langsung reboot lewat OLT pada giliran pertama tanpa konfirmasi tambahan');
    assert.match(urgentRes.text, /restart dari server OLT pusat/);

    // Masih dalam cooldown 1 jam -> percobaan kedua ditahan dengan sopan
    NOW += 5 * 60 * 1000;
    const cool = await dev.processAiReply({
        reply: '[[REBOOT-URGENT]]',
        customer,
        diagnosis: urgentDiag,
        lastMessage: 'restart lagi urgent'
    });
    assert.strictEqual(cool.actionExecuted, 'reboot_blocked_COOLDOWN');
    assert.strictEqual(oltCalls.length, 1);

    // Setelah lewat cooldown > 1 jam dan OLT sedang gagal/sibuk -> otomatis fallback ke ACS Lite
    NOW += 65 * 60 * 1000;
    oltShouldFail = true;
    const fallbackRes = await dev.processAiReply({
        reply: '[[REBOOT-URGENT]]',
        customer,
        diagnosis: urgentDiag,
        lastMessage: 'urgent tolong reboot sekarang'
    });
    assert.strictEqual(fallbackRes.actionExecuted, 'reboot_urgent_acslite');
    assert.strictEqual(acsCalls.length, 1);
    assert.strictEqual(acsCalls[0].name, 'reboot');
});

test('Pengaman Reboot: ditolak saat gangguan massal atau saat ONU mati listrik / LOS di OLT', async () => {
    // 1. Saat gangguan massal aktif
    const massDiag = { gangguan_jaringan: { aktif: true, jenis: 'down' } };
    const blockedMass = await dev.processAiReply({
        reply: '[[REBOOT-URGENT]]',
        customer,
        diagnosis: massDiag,
        lastMessage: 'urgent restart modem'
    });
    assert.strictEqual(blockedMass.actionExecuted, 'reboot_blocked_MASS_OUTAGE');
    assert.strictEqual(oltCalls.length, 0);

    // 2. Saat ONU di OLT sedang mati listrik (power_down)
    await run(`UPDATE olt_onus SET status = 'offline' WHERE customer_id = 101`);
    await run(`INSERT INTO olt_onu_state VALUES (1, '0/2:14', 'power_down')`);
    const blockedPower = await dev.processAiReply({
        reply: '[[REBOOT-URGENT]]',
        customer,
        lastMessage: 'urgent restart modem'
    });
    assert.strictEqual(blockedPower.actionExecuted, 'reboot_blocked_ONU_POWER_DOWN');
    assert.match(blockedPower.text, /mati daya/);
    assert.strictEqual(oltCalls.length, 0);
});

test('Redaksi log password WiFi menyembunyikan kata sandi di chatbot_logs', () => {
    const logged = dev.redactWifiPasswordInLog('mbak ganti nama wifi Zhafira passwordnya Rahasia999');
    assert.doesNotMatch(logged, /Rahasia999/);
    assert.match(logged, /\[disembunyikan\]/);
});
