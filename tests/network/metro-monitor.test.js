const test = require('node:test');
const assert = require('node:assert');

const metroMonitor = require('../../services/metroMonitor');
const diag = require('../../services/aiDiagnosis');

test('metroMonitor: histeresis 2x gagal -> lapor admin WA sekali, tidak spam, lalu pulih 2x normal', async () => {
    metroMonitor.resetRuntime();
    const sent = [];
    const fcmSent = [];
    let currentProbe = { reachable: true, state: 'normal', router: 'CCR-MAIN', jalur_utama: '', gateway_aktif: '' };

    metroMonitor.deps.probeRoutes = async () => currentProbe;
    metroMonitor.deps.sendAdminMessage = async (text) => { sent.push(text); return 1; };
    metroMonitor.deps.sendFcmAlert = async (payload) => { fcmSent.push(payload); return 2; };

    const t0 = new Date('2026-12-17T09:00:00Z');
    await metroMonitor.tick(t0);
    assert.equal(sent.length, 0);
    assert.equal(metroMonitor.getState().state, 'normal');

    // 1x gagal (belum kirim alert)
    currentProbe = {
        reachable: true,
        state: 'backup',
        router: 'CCR-MAIN',
        jalur_utama: 'IFORTE-RECURSIVE',
        gateway_aktif: '192.168.1.1%ether4_MINI, 192.168.1.1%ether6_INDIBIZ'
    };
    await metroMonitor.tick(new Date(t0.getTime() + 30000));
    assert.equal(sent.length, 0, 'belum kirim di cek gagal pertama');
    assert.equal(metroMonitor.getState().state, 'normal');

    // 2x gagal -> kirim alert METRO DOWN (MODE BACKUP) ke WA & FCM
    await metroMonitor.tick(new Date(t0.getTime() + 60000));
    assert.equal(sent.length, 1);
    assert.equal(fcmSent.length, 1);
    assert.match(sent[0], /METRO DOWN \(MODE BACKUP\)/);
    assert.match(fcmSent[0].title, /Metro Down/i);
    assert.equal(fcmSent[0].data.event, 'metro_backup');
    assert.match(sent[0], /ether4_MINI/);
    assert.match(sent[0], /ether6_INDIBIZ/);
    assert.equal(metroMonitor.getState().state, 'backup');

    // 3x gagal -> tidak boleh spam
    await metroMonitor.tick(new Date(t0.getTime() + 90000));
    assert.equal(sent.length, 1, 'tidak mengirim ulang saat masih backup');

    // Router tidak terjangkau sesaat -> state tetap backup, tidak false recovery
    currentProbe = { reachable: false, state: 'normal' };
    await metroMonitor.tick(new Date(t0.getTime() + 120000));
    assert.equal(metroMonitor.getState().state, 'backup');
    assert.equal(sent.length, 1);

    // AI CS langsung membaca state dari metroMonitor (simulasi waktu sekarang)
    metroMonitor.runtime.checkedAt = Date.now();
    const up = await diag.checkUpstreamStatus();
    assert.equal(up.aktif, true);
    assert.equal(up.jenis, 'backup');
    assert.equal(up.sumber, 'metro_monitor');

    // 1x normal (belum pulih)
    currentProbe = { reachable: true, state: 'normal', router: 'CCR-MAIN', jalur_utama: '', gateway_aktif: '' };
    await metroMonitor.tick(new Date(t0.getTime() + 150000));
    assert.equal(sent.length, 1);
    assert.equal(metroMonitor.getState().state, 'backup');

    // 2x normal -> kirim notif METRO NORMAL KEMBALI ke WA & FCM
    await metroMonitor.tick(new Date(t0.getTime() + 180000));
    assert.equal(sent.length, 2);
    assert.equal(fcmSent.length, 2);
    assert.match(sent[1], /METRO NORMAL KEMBALI/);
    assert.match(fcmSent[1].title, /Metro Pulih/i);
    assert.equal(fcmSent[1].data.event, 'metro_recovered');
    assert.match(sent[1], /Durasi Gangguan/);
    assert.equal(metroMonitor.getState().state, 'normal');
});

test('analyzeMainDefaultRoutes: pencocokan interface Metro & Backup eksplisit dari pengaturan', () => {
    const routesMetroUp = [
        { 'dst-address': '0.0.0.0/0', gateway: '1.0.0.1', 'immediate-gw': '223.25.110.133%ether1_IFORTE', distance: '1', 'routing-table': 'main', active: 'true', disabled: 'false' },
        { 'dst-address': '0.0.0.0/0', gateway: '192.168.1.1%ether4_MINI', distance: '2', 'routing-table': 'main', active: 'false', disabled: 'false' },
        { 'dst-address': '0.0.0.0/0', gateway: '192.168.1.1%ether6_INDIBIZ', distance: '2', 'routing-table': 'main', active: 'false', disabled: 'false' }
    ];
    const routesMetroDown = [
        { 'dst-address': '0.0.0.0/0', gateway: '1.0.0.1', 'immediate-gw': '223.25.110.133%ether1_IFORTE', distance: '1', 'routing-table': 'main', active: 'false', disabled: 'false' },
        { 'dst-address': '0.0.0.0/0', gateway: '192.168.1.1%ether4_MINI', 'immediate-gw': '192.168.1.1%ether4_MINI', distance: '2', 'routing-table': 'main', active: 'true', disabled: 'false' },
        { 'dst-address': '0.0.0.0/0', gateway: '192.168.1.1%ether6_INDIBIZ', 'immediate-gw': '192.168.1.1%ether6_INDIBIZ', distance: '2', 'routing-table': 'main', active: 'true', disabled: 'false' }
    ];
    const opts = { metroInterface: 'ether1_IFORTE', backupInterfaces: ['ether4_MINI', 'ether6_INDIBIZ'] };
    assert.equal(diag.analyzeMainDefaultRoutes(routesMetroUp, '', opts).aktif, false);
    const down = diag.analyzeMainDefaultRoutes(routesMetroDown, '', opts);
    assert.equal(down.aktif, true);
    assert.equal(down.jenis, 'backup');
    assert.equal(down.jalur_utama, 'ether1_IFORTE');
    assert.equal(down.gateway_aktif, 'ether4_MINI, ether6_INDIBIZ');
});
