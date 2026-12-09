/**
 * Uji offline: pelacakan status ONU & klasifikasi penyebab offline (tanpa perangkat OLT & tanpa DB production).
 * Jalankan: node scripts/test-olt-onu-state.js
 */
const path = require('path');
const assert = require('assert');
const sqlite3 = require('sqlite3');

// Ganti modul database dengan SQLite in-memory SEBELUM service dimuat
const dbPath = require.resolve(path.join('..', 'services', 'database'));
const memDb = new sqlite3.Database(':memory:');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

const svc = require('../services/oltOnuStateService');
const dbService = require('../services/dbService');
const { parsePon, parseRx, evidenceFromVendor } = svc._internal;

let passed = 0;
async function t(name, fn) {
    try { await fn(); passed++; console.log('  ok  ', name); }
    catch (e) { console.error('  FAIL', name, '\n      ', e.message); process.exitCode = 1; }
}
const onu = (index, status, extra = {}) => ({ index, sn: 'SN-' + index, status, rx_power: '-22.50', ...extra });
const st = (olt, idx) => dbService.dbGet('SELECT * FROM olt_onu_state WHERE olt_id = ? AND onu_index = ?', [olt, idx]);
const ev = (olt) => dbService.dbAll('SELECT * FROM olt_onu_events WHERE olt_id = ? ORDER BY id', [olt]);

(async () => {
    console.log('Parser & helper');
    await t('parsePon', () => {
        assert.strictEqual(parsePon('0/4:9'), '0/4');
        assert.strictEqual(parsePon('gpon-onu_1/1/3:5'), '1/1/3');
        assert.strictEqual(parsePon('12'), null);
        assert.strictEqual(parsePon(null), null);
    });
    await t('parseRx menolak nilai tidak valid', () => {
        assert.strictEqual(parseRx('-22.5'), -22.5);
        assert.strictEqual(parseRx('N/A'), null);
        assert.strictEqual(parseRx('0.10'), null);
        assert.strictEqual(parseRx('-60'), null);
    });
    await t('evidence vendor DyingGasp/LOS', () => {
        assert.strictEqual(evidenceFromVendor({ phase_state: 'DyingGasp' }).reason, 'power_down');
        assert.strictEqual(evidenceFromVendor({ phase_state: 'LOS' }).reason, 'los');
        assert.strictEqual(evidenceFromVendor({ phase_state: 'OffLine' }), null);
        assert.strictEqual(evidenceFromVendor({}), null);
    });

    console.log('Alur transisi (OLT 1: 5 ONU di PON 0/1, 3 ONU di PON 0/2)');
    const OLT = { id: 1 };
    const base = [
        ...[1, 2, 3, 4, 5].map(i => onu(`0/1:${i}`, 'Up')),
        ...[1, 2, 3].map(i => onu(`0/2:${i}`, 'Up'))
    ];

    await t('poll pertama: semua online, tanpa event & tanpa histori palsu', async () => {
        await svc.processPoll(OLT, base);
        assert.strictEqual((await ev(1)).length, 0);
        const s = await st(1, '0/1:1');
        assert.strictEqual(s.status, 'Up');
        assert.strictEqual(s.last_disconnect_at, null);
        assert.strictEqual(s.last_valid_rx, -22.5);
    });

    await t('poll ulang status sama: tidak ada event / last_disconnect tidak berubah', async () => {
        const r = await svc.processPoll(OLT, base);
        assert.strictEqual(r.transitions, 0);
        assert.strictEqual((await ev(1)).length, 0);
    });

    await t('1 ONU offline sendirian di PON 0/2 tanpa evidence => unknown (bukan FO cut / power down)', async () => {
        const poll = base.map(o => o.index === '0/2:2' ? onu('0/2:2', 'Down') : o);
        await svc.processPoll(OLT, poll);
        const s = await st(1, '0/2:2');
        assert.strictEqual(s.status, 'Down');
        assert.strictEqual(s.down_reason, 'unknown');
        assert.ok(s.last_disconnect_at);
        assert.strictEqual(s.rx_before_disconnect, -22.5);
        assert.strictEqual(s.down_since_exact, 1);
        const pon = await dbService.dbAll('SELECT * FROM olt_pon_events WHERE olt_id = 1');
        assert.strictEqual(pon.length, 0);
    });

    await t('poll ulang ONU yang tetap offline: last_disconnect tidak berubah & event tidak ganda', async () => {
        const before = await st(1, '0/2:2');
        const poll = base.map(o => o.index === '0/2:2' ? onu('0/2:2', 'Down') : o);
        await svc.processPoll(OLT, poll);
        const after = await st(1, '0/2:2');
        assert.strictEqual(after.last_disconnect_at, before.last_disconnect_at);
        assert.strictEqual((await ev(1)).filter(e => e.event_type === 'onu_offline').length, 1);
    });

    await t('DyingGasp (evidence vendor) => power_down', async () => {
        const poll = base.map(o => o.index === '0/2:2' ? onu('0/2:2', 'Down')
            : o.index === '0/2:3' ? onu('0/2:3', 'Down', { phase_state: 'DyingGasp' }) : o);
        await svc.processPoll(OLT, poll);
        const s = await st(1, '0/2:3');
        assert.strictEqual(s.down_reason, 'power_down');
        assert.match(s.down_evidence, /DyingGasp/);
    });

    await t('4 dari 5 ONU di PON 0/1 offline bersamaan => Indikasi FO Cut + insiden PON', async () => {
        const down = new Set(['0/1:1', '0/1:2', '0/1:3', '0/1:4']);
        const poll = base.map(o => down.has(o.index) ? onu(o.index, 'Down')
            : o.index === '0/2:2' ? onu('0/2:2', 'Down')
            : o.index === '0/2:3' ? onu('0/2:3', 'Down', { phase_state: 'DyingGasp' }) : o);
        const r = await svc.processPoll(OLT, poll);
        assert.strictEqual(r.ponIncidents, 1);
        for (const i of down) assert.strictEqual((await st(1, i)).down_reason, 'fo_cut_indicated');
        const pon = await dbService.dbAll('SELECT * FROM olt_pon_events WHERE olt_id = 1 AND resolved_at IS NULL');
        assert.strictEqual(pon.length, 1);
        assert.strictEqual(pon[0].pon_port, '0/1');
        assert.strictEqual(pon[0].onus_affected, 4);
        // ONU 0/1:5 masih online dan tidak ikut ditandai
        assert.strictEqual((await st(1, '0/1:5')).status, 'Up');
    });

    await t('poll ulang insiden PON: tidak membuka insiden ganda', async () => {
        const down = new Set(['0/1:1', '0/1:2', '0/1:3', '0/1:4']);
        const poll = base.map(o => down.has(o.index) ? onu(o.index, 'Down') : o);
        await svc.processPoll(OLT, poll);
        const pon = await dbService.dbAll('SELECT * FROM olt_pon_events WHERE olt_id = 1');
        assert.strictEqual(pon.length, 1);
    });

    await t('ONU kembali online: last_online, durasi downtime, event & insiden ditutup', async () => {
        await new Promise(r => setTimeout(r, 1100));
        await svc.processPoll(OLT, base);
        const s = await st(1, '0/1:1');
        assert.strictEqual(s.status, 'Up');
        assert.ok(s.last_online_at);
        assert.ok(s.last_downtime_seconds >= 1);
        assert.ok(s.last_disconnect_at, 'last_disconnect tetap tersimpan setelah pulih');
        assert.ok((await ev(1)).some(e => e.event_type === 'onu_online' && e.onu_index === '0/1:1'));
        const open = await dbService.dbAll('SELECT * FROM olt_pon_events WHERE olt_id = 1 AND resolved_at IS NULL');
        assert.strictEqual(open.length, 0);
    });

    await t('ONU yang pertama dipantau dalam keadaan offline: tanpa waktu diskoneksi palsu', async () => {
        await svc.processPoll({ id: 2 }, [onu('0/1:1', 'Down'), onu('0/1:2', 'Up')]);
        const s = await st(2, '0/1:1');
        assert.strictEqual(s.status, 'Down');
        assert.strictEqual(s.last_disconnect_at, null);
        assert.strictEqual(s.down_since_exact, 0);
        assert.strictEqual((await ev(2)).length, 0);
        // Pulih: durasi tidak dihitung karena awal offline tidak diketahui pasti
        await svc.processPoll({ id: 2 }, [onu('0/1:1', 'Up'), onu('0/1:2', 'Up')]);
        const r = await st(2, '0/1:1');
        assert.strictEqual(r.last_downtime_seconds, null);
        assert.ok(r.last_online_at);
    });

    await t('polling gagal/kosong tidak mengubah status ONU (stale, bukan offline)', async () => {
        await svc.recordPollFailure(1, 'timeout SNMP');
        const r = await svc.processPoll(OLT, []);
        assert.strictEqual(r.transitions, 0);
        assert.strictEqual((await st(1, '0/1:5')).status, 'Up');
        const ps = await dbService.dbGet('SELECT * FROM olt_poll_status WHERE olt_id = 1');
        assert.strictEqual(ps.last_error, 'timeout SNMP');
        await svc.recordPollSuccess(1, 8);
        assert.strictEqual((await dbService.dbGet('SELECT * FROM olt_poll_status WHERE olt_id = 1')).last_error, null);
    });

    await t('RX tidak tersedia: tidak menimpa last_valid_rx dengan nilai tidak valid', async () => {
        const before = (await st(1, '0/1:5')).last_valid_rx;
        await svc.processPoll(OLT, base.map(o => o.index === '0/1:5' ? onu('0/1:5', 'Up', { rx_power: 'N/A' }) : o));
        assert.strictEqual((await st(1, '0/1:5')).last_valid_rx, before);
    });

    console.log(`\n${passed} pengujian lolos${process.exitCode ? ' (ADA YANG GAGAL)' : ''}`);
    process.exit(process.exitCode || 0);
})();
