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

test('metroMonitor: FCM terkirim paralel tanpa terblokir socket WA yang menggantung saat failover ke Backup', async () => {
    metroMonitor.resetRuntime();
    const prevNudgeMs = metroMonitor.deps.waFailoverNudgeMs;
    const prevMaxWaitMs = metroMonitor.deps.waTickMaxWaitMs;
    const prevFlush = metroMonitor.deps.flushOutboundSockets;
    const prevNudge = metroMonitor.deps.nudgeWhatsAppFailover;

    let flushed = 0;
    let nudged = 0;
    let fcmDeliveredAt = 0;
    let resolveHangingWa = null;

    try {
        metroMonitor.deps.waFailoverNudgeMs = 60;
        metroMonitor.deps.waTickMaxWaitMs = 140;
        metroMonitor.deps.flushOutboundSockets = () => { flushed += 1; return 1; };
        metroMonitor.deps.nudgeWhatsAppFailover = () => { nudged += 1; return true; };

        metroMonitor.deps.probeRoutes = async () => ({
            reachable: true,
            state: 'backup',
            router: 'MEDIATECH',
            jalur_utama: 'SFP3_INPUT METRO IFORTE',
            gateway_aktif: 'ether6_INDIBIZ'
        });
        metroMonitor.deps.sendFcmAlert = async () => {
            fcmDeliveredAt = Date.now();
            return 2;
        };
        metroMonitor.deps.sendAdminMessage = () => new Promise((resolve) => {
            resolveHangingWa = resolve;
        });

        const t0 = Date.now();
        // Cek ke-1 (streak 1)
        await metroMonitor.tick(new Date(t0));
        assert.equal(fcmDeliveredAt, 0);

        // Cek ke-2 (transisi normal -> backup): WA sengaja dibuat menggantung, tapi FCM wajib langsung terkirim & WS WA di-nudge!
        const startedAt = Date.now();
        await metroMonitor.tick(new Date(t0 + 15000));
        const elapsedMs = Date.now() - startedAt;

        assert.ok(fcmDeliveredAt > 0, 'Push Firebase harus langsung terkirim meski WA masih menggantung');
        assert.ok(fcmDeliveredAt - startedAt < 80, `FCM tidak boleh menunggu timeout WA (selesai dalam ${fcmDeliveredAt - startedAt}ms)`);
        assert.equal(flushed, 1, 'Idle HTTP/HTTPS socket harus di-flush saat failover');
        assert.equal(nudged, 1, 'WebSocket WA yang nyangkut di jalur lama harus di-nudge agar reconnect via Backup');
        assert.ok(elapsedMs < 400, `tick() tidak boleh terkunci puluhan detik (elapsed ${elapsedMs}ms)`);
        assert.equal(metroMonitor.getState().state, 'backup');
    } finally {
        if (resolveHangingWa) resolveHangingWa(1);
        metroMonitor.deps.waFailoverNudgeMs = prevNudgeMs;
        metroMonitor.deps.waTickMaxWaitMs = prevMaxWaitMs;
        metroMonitor.deps.flushOutboundSockets = prevFlush;
        metroMonitor.deps.nudgeWhatsAppFailover = prevNudge;
    }
});

test('metroMonitor: clamp poll_interval_sec & fail_threshold berjalan aman', () => {
    const cfgDefault = metroMonitor.config();
    assert.ok(cfgDefault.poll_interval_sec >= 10 && cfgDefault.poll_interval_sec <= 120);
    assert.ok(cfgDefault.fail_threshold >= 1 && cfgDefault.fail_threshold <= 5);
});
