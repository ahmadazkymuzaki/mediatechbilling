const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const pppoeMonitor = require('../../config/pppoe-monitor');

const raw = new sqlite3.Database(':memory:');
const run = (q, p = []) => new Promise((res, rej) => raw.run(q, p, function (e) { e ? rej(e) : res({ lastID: this.lastID, changes: this.changes }); }));

let sentWaMessages = [];
let sentLogoutNotifs = [];
let sentLoginNotifs = [];
let mockPollQueue = [];
let mockNow = Date.parse('2026-12-26T15:58:00.000Z');
let mockSettings = {};

const ALL_ONLINE_USERS = [
    // Router 1 (MEDIATECH) - ODP-CB-05 (4 user)
    { name: '10-HeruSaputraSawangan', router_id: 1, router_name: 'MEDIATECH' },
    { name: '20-KawenSawangan', router_id: 1, router_name: 'MEDIATECH' },
    { name: '20-ParyudiSawangan', router_id: 1, router_name: 'MEDIATECH' },
    { name: '10-SartiniSawangan', router_id: 1, router_name: 'MEDIATECH' },
    // Router 1 (MEDIATECH) - ODP-BNG-3 (4 user)
    { name: '8-Nano', router_id: 1, router_name: 'MEDIATECH' },
    { name: '7-AlmaunKarangtalun', router_id: 1, router_name: 'MEDIATECH' },
    { name: '7-DafidBekamKarangtalun', router_id: 1, router_name: 'MEDIATECH' },
    { name: '7-ArnoBinangun', router_id: 1, router_name: 'MEDIATECH' },
    // Router 2 (Mikrotik Maos) - ODP-MAOS-1 (4 user)
    { name: 'maos-user-1', router_id: 2, router_name: 'Mikrotik Maos' },
    { name: 'maos-user-2', router_id: 2, router_name: 'Mikrotik Maos' },
    { name: 'maos-user-3', router_id: 2, router_name: 'Mikrotik Maos' },
    { name: 'maos-user-4', router_id: 2, router_name: 'Mikrotik Maos' }
];

test.before(async () => {
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT)');
    await run('CREATE TABLE coverage_areas (id INTEGER PRIMARY KEY, name TEXT)');
    await run('CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, pppoe_username TEXT, status TEXT, odp_id INTEGER, coverage_area_id INTEGER)');

    await run(`INSERT INTO odps (id, name) VALUES (1, 'ODP-CB-05'), (2, 'ODP-BNG-3'), (3, 'ODP-MAOS-1'), (4, 'ODP-GS-1'), (5, 'ODP-GS-2')`);
    await run(`INSERT INTO coverage_areas (id, name) VALUES (10, 'Sawangan'), (20, 'Binangun'), (30, 'Maos')`);

    for (const u of ALL_ONLINE_USERS.slice(0, 4)) {
        await run(`INSERT INTO customers (name, pppoe_username, status, odp_id, coverage_area_id) VALUES (?, ?, 'active', 1, 10)`, [u.name, u.name]);
    }
    for (const u of ALL_ONLINE_USERS.slice(4, 8)) {
        await run(`INSERT INTO customers (name, pppoe_username, status, odp_id, coverage_area_id) VALUES (?, ?, 'active', 2, 20)`, [u.name, u.name]);
    }
    for (const u of ALL_ONLINE_USERS.slice(8, 12)) {
        await run(`INSERT INTO customers (name, pppoe_username, status, odp_id, coverage_area_id) VALUES (?, ?, 'active', 3, 30)`, [u.name, u.name]);
    }

    pppoeMonitor.deps.dbService = {
        all: (sql, params, cb) => raw.all(sql, params, cb),
        get: (sql, params, cb) => raw.get(sql, params, cb)
    };
    pppoeMonitor.deps.getSetting = (k, d) => (k in mockSettings ? mockSettings[k] : d);
    pppoeMonitor.deps.getBooleanSetting = (k, d) => (k in mockSettings ? Boolean(mockSettings[k]) : d);
    pppoeMonitor.deps.pppoeNotifications = {
        getSettings: () => ({
            enabled: true,
            loginNotifications: false,
            logoutNotifications: false,
            monitorInterval: 60000
        }),
        getAdminNumbers: () => [],
        getTechnicianNumbers: () => [],
        sendLoginNotification: async (c) => { sentLoginNotifs.push(c.name); },
        sendLogoutNotification: async (c) => { sentLogoutNotifs.push(c.name); },
        setSock: () => {}
    };
    pppoeMonitor.deps.getWaNotifications = () => ({
        sock: {
            sendMessage: async (jid, payload) => {
                sentWaMessages.push({ jid, text: payload.text });
            }
        }
    });
    pppoeMonitor.deps.now = () => mockNow;
    pppoeMonitor.deps.sleep = async () => {};
    pppoeMonitor.deps.confirmDropDelayMs = 0;
    pppoeMonitor.deps.outageVerifyDelayMs = 0;
    pppoeMonitor.deps.getActivePPPoEConnections = async () => {
        if (mockPollQueue.length === 0) {
            return { success: true, data: ALL_ONLINE_USERS, unreachable: [], unreachableRouterIds: [] };
        }
        const next = mockPollQueue.shift();
        if (next instanceof Error) throw next;
        return typeof next === 'function' ? await next() : next;
    };
});

test.after(async () => {
    pppoeMonitor.resetState();
    await new Promise((resolve) => raw.close(() => resolve()));
    try {
        const fs = require('fs');
        const path = require('path');
        fs.unwatchFile(path.join(__dirname, '../../settings.json'));
    } catch (_) {}
    try {
        const sharedDb = require('../../services/database');
        if (sharedDb && typeof sharedDb.close === 'function') {
            await new Promise((resolve) => sharedDb.close(() => resolve()));
        }
    } catch (_) {}
});

test.beforeEach(() => {
    pppoeMonitor.resetState();
    sentWaMessages = [];
    sentLogoutNotifs = [];
    sentLoginNotifs = [];
    mockPollQueue = [];
    mockNow = Date.parse('2026-12-26T15:58:00.000Z');
    mockSettings = {
        technician_group_id: '120363000000@g.us',
        'trouble_report.massive_outage_threshold': '3',
        'trouble_report.massive_outage_cooldown_minutes': '60'
    };
});

test('MikroTik API timeout / gagal berulang saat semua user UP tidak pernah memicu spam GANGGUAN MASAL ODP', async () => {
    // Siklus 1: Semua 12 pelanggan UP (baseline)
    mockPollQueue.push({ success: true, data: ALL_ONLINE_USERS, unreachable: [], unreachableRouterIds: [] });
    await pppoeMonitor.checkPPPoEChanges();
    assert.strictEqual(sentWaMessages.length, 0);

    // Siklus 2: API MikroTik timeout / semua router gagal -> success: false / throw Error
    mockPollQueue.push(new Error('Timeout saat mengambil data PPPoE dari Mikrotik after 10000ms'));
    const r2 = await pppoeMonitor.checkPPPoEChanges();
    assert.strictEqual(r2.skipped, true);
    assert.strictEqual(sentWaMessages.length, 0, 'tidak boleh kirim WA saat API timeout');

    // Siklus 3: MikroTik kembali normal -> previousPPPoEData masih utuh (bukan di-wipe jadi [])
    mockPollQueue.push({ success: true, data: ALL_ONLINE_USERS, unreachable: [], unreachableRouterIds: [] });
    await pppoeMonitor.checkPPPoEChanges();
    assert.strictEqual(sentWaMessages.length, 0);

    // Siklus 4: API MikroTik gagal lagi ({ success: false, data: [] })
    mockPollQueue.push({ success: false, data: [], unreachable: ['MEDIATECH', 'Mikrotik Maos'] });
    const r4 = await pppoeMonitor.checkPPPoEChanges();
    assert.strictEqual(r4.skipped, true);
    assert.strictEqual(sentWaMessages.length, 0, 'tetap 0 spam WA walaupun gagal berulang');
});

test('Multi-router: Router MEDIATECH timeout sesaat sedangkan Mikrotik Maos terbaca tidak menandai ODP-CB-05 & ODP-BNG-3 mati', async () => {
    // Siklus 1: Kedua router UP
    mockPollQueue.push({ success: true, data: ALL_ONLINE_USERS, unreachable: [], unreachableRouterIds: [] });
    await pppoeMonitor.checkPPPoEChanges();

    // Siklus 2: Router 1 (MEDIATECH) unreachable sesaat, hanya user Router 2 (Maos) yang kembali di data
    const onlyMaos = ALL_ONLINE_USERS.filter((u) => u.router_id === 2);
    mockPollQueue.push({
        success: true,
        partial: true,
        data: onlyMaos,
        unreachable: ['MEDIATECH'],
        unreachableRouterIds: [1]
    });
    await pppoeMonitor.checkPPPoEChanges();
    assert.strictEqual(sentWaMessages.length, 0, 'user router unreachable di-carry-forward, bukan dianggap logout masal');
});

test('Glitch 1 siklus (data kosong sesaat padahal saat verifikasi live semua user sudah UP) tidak mengirim WA ke grup teknisi', async () => {
    // Siklus 1: Semua 12 user UP
    mockPollQueue.push({ success: true, data: ALL_ONLINE_USERS, unreachable: [], unreachableRouterIds: [] });
    await pppoeMonitor.checkPPPoEChanges();

    // Siklus 2: Poll pertama sempat kehilangan ODP-CB-05 (4 user), namun saat verifikasi live 4 user tersebut SUDAH UP
    const withoutCb05 = ALL_ONLINE_USERS.slice(4);
    mockPollQueue.push({ success: true, data: withoutCb05, unreachable: [], unreachableRouterIds: [] });
    // Poll verifikasi live di detectMassiveOutage mengembalikan semua 12 user UP!
    mockPollQueue.push({ success: true, data: ALL_ONLINE_USERS, unreachable: [], unreachableRouterIds: [] });

    await pppoeMonitor.checkPPPoEChanges();
    assert.strictEqual(sentWaMessages.length, 0, 'karena saat verifikasi live sudah UP, 0 pesan WA terkirim');
});

test('ODP benar-benar putus: terkirim 1x saja (ditahan cooldown), lalu reset otomatis setelah kembali UP', async () => {
    // Siklus 1: Semua 12 user UP
    mockPollQueue.push({ success: true, data: ALL_ONLINE_USERS, unreachable: [], unreachableRouterIds: [] });
    await pppoeMonitor.checkPPPoEChanges();

    // Siklus 2: 4 user ODP-CB-05 benar-benar putus (tetap mati pada verifikasi live)
    const cb05Offline = ALL_ONLINE_USERS.slice(4);
    mockPollQueue.push({ success: true, data: cb05Offline, unreachable: [], unreachableRouterIds: [] }); // poll utama
    mockPollQueue.push({ success: true, data: cb05Offline, unreachable: [], unreachableRouterIds: [] }); // poll verifikasi live
    await pppoeMonitor.checkPPPoEChanges();

    assert.strictEqual(sentWaMessages.length, 1, 'kirim tepat 1 alert untuk ODP-CB-05');
    assert.match(sentWaMessages[0].text, /ODP-CB-05/);
    assert.strictEqual(pppoeMonitor.getOutageAlertState().length, 1);

    // Simulasi jika detectMassiveOutage dipanggil lagi 2 menit kemudian untuk ODP yang sama (masih dalam cooldown 60 menit)
    mockNow += 2 * 60 * 1000;
    mockPollQueue.push({ success: true, data: cb05Offline, unreachable: [], unreachableRouterIds: [] });
    await pppoeMonitor.detectMassiveOutage(ALL_ONLINE_USERS.slice(0, 4).map((c) => ({ type: 'logout', connection: c })));
    assert.strictEqual(sentWaMessages.length, 1, 'tidak spam berulang selama masa cooldown');

    // Siklus pulih: Semua 12 user kembali UP -> state cooldown ODP-CB-05 otomatis dibersihkan
    mockNow += 5 * 60 * 1000;
    mockPollQueue.push({ success: true, data: ALL_ONLINE_USERS, unreachable: [], unreachableRouterIds: [] });
    await pppoeMonitor.checkPPPoEChanges();
    assert.strictEqual(pppoeMonitor.getOutageAlertState().length, 0, 'insiden di-reset setelah pelanggan ODP kembali UP');
});

test('Pelanggan berstatus suspended/isolir pada 1 ODP tidak memicu alert gangguan FO cut ODP', async () => {
    await run(`UPDATE customers SET status = 'suspended' WHERE odp_id = 2`);
    try {
        mockPollQueue.push({ success: true, data: ALL_ONLINE_USERS, unreachable: [], unreachableRouterIds: [] });
        await pppoeMonitor.checkPPPoEChanges();

        // 4 user ODP-BNG-3 kena auto-isolir bersamaan
        const bng3Isolated = ALL_ONLINE_USERS.filter((_, idx) => idx < 4 || idx >= 8);
        mockPollQueue.push({ success: true, data: bng3Isolated, unreachable: [], unreachableRouterIds: [] });
        mockPollQueue.push({ success: true, data: bng3Isolated, unreachable: [], unreachableRouterIds: [] });
        await pppoeMonitor.checkPPPoEChanges();

        assert.strictEqual(sentWaMessages.length, 0, 'auto-isolir tidak boleh dianggap kabel ODP putus');
    } finally {
        await run(`UPDATE customers SET status = 'active' WHERE odp_id = 2`);
    }
});
