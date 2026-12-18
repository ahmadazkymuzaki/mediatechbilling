const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const noc = require('../../services/oltNocService');
const db = require('../../services/dbService');

describe('oltNocService — Vendor Capabilities, PON Health, ONU Diagnosis & Alarm Engine', () => {
    it('maps multi-vendor capabilities accurately (HiOSO HA7304 vs ZTE C300)', () => {
        const hioso = noc.getVendorCapabilities('Hioso', 'HA7304');
        assert.equal(hioso.maxOnuPerPon, 64);
        assert.equal(hioso.ponCapacityMbps, 1250);
        assert.equal(hioso.supports.ponSfpDdm, true);
        assert.equal(hioso.supports.ponRxPower, false);

        const zte = noc.getVendorCapabilities('ZTE', 'C300');
        assert.equal(zte.maxOnuPerPon, 128);
        assert.equal(zte.ponCapacityMbps, 2500);
        assert.equal(zte.supports.dyingGaspSnmp, true);
    });

    it('computes PON Health Score strictly from actual available parameters', () => {
        const healthy = noc.computePonHealth({ up: true, onuTotal: 20, onuOnline: 20, utilPct: 30, sfp: { tx_dbm: 7.2, temp_c: 50 } });
        assert.equal(healthy.status, 'healthy');
        assert.equal(healthy.score, 100);

        const sfpWarn = noc.computePonHealth({ up: true, onuTotal: 20, onuOnline: 20, utilPct: 20, sfp: { tx_dbm: 3.5, temp_c: 62 } });
        assert.equal(sfpWarn.status, 'warning');
        assert.ok(sfpWarn.score < 85);

        const ponDown = noc.computePonHealth({ up: false, onuTotal: 15, onuOnline: 0, utilPct: 0, sfp: null });
        assert.equal(ponDown.status, 'critical');
        assert.equal(ponDown.score, 0);

        const unknown = noc.computePonHealth({ up: null, onuTotal: 0, onuOnline: 0, utilPct: null, sfp: null });
        assert.equal(unknown.status, 'unknown');
        assert.equal(unknown.score, null);
    });

    it('diagnoses ONU conditions accurately without fabricating causes', () => {
        assert.equal(noc.diagnoseOnu({ status: 'Up', rx_power: '-21.5' }, 0).category, 'online');
        assert.equal(noc.diagnoseOnu({ status: 'Up', rx_power: '-29.2' }, 0).category, 'signal_weak');
        assert.equal(noc.diagnoseOnu({ status: 'Up', rx_power: '-22.0' }, 5).category, 'flapping');
        assert.equal(noc.diagnoseOnu({ status: 'Down', olt_offline_reason: 'Dying_gasp' }, 0).category, 'dying_gasp');
        assert.equal(noc.diagnoseOnu({ status: 'Down', olt_offline_reason: 'TIMEOUT' }, 0).category, 'los');
        assert.equal(noc.diagnoseOnu({ status: 'Down', down_reason: 'fo_cut_indicated' }, 0).category, 'los');
        assert.equal(noc.diagnoseOnu({ status: 'Down' }, 0).category, 'unknown');
    });

    it('evaluates alarms with deduplication, acknowledge, and auto-resolve + system events', async () => {
        const testOltId = 99992;
        await noc.ensureTables();
        await db.dbRun('DELETE FROM olt_alarm_events WHERE olt_id = ?', [testOltId]);
        await db.dbRun('DELETE FROM olt_system_events WHERE olt_id = ?', [testOltId]);

        const thresholds = { ...noc.DEFAULT_THRESHOLDS, wa_enabled: false };

        // 1. Raise High CPU + SFP Tx Drop + Mass Offline PON
        const oltBad = [{
            id: testOltId, name: 'TEST-OLT-NOC', ip_address: '10.99.99.1', online: true,
            connection_status: 'online', cpu_percent: 94, ram_percent: 45
        }];
        const ponBad = {
            [testOltId]: [{
                pon_id: '0/1', up: true, onu_total: 20, onu_online: 10, onu_offline: 10,
                offline_pct: 50, dying_gasp_count: 0, util_pct: 92, downstream_mbps: 1150,
                sfp: { tx_dbm: 1.2, temp_c: 72 }
            }]
        };

        const r1 = await noc.evaluateAlarms(oltBad, ponBad, thresholds);
        assert.ok(r1.raised >= 4, 'Expected CPU, Traffic, SFP Tx/Temp, and Mass Offline alarms');

        // 2. Same poll again -> 0 duplicate alarms raised
        const r2 = await noc.evaluateAlarms(oltBad, ponBad, thresholds);
        assert.equal(r2.raised, 0);

        const open = await noc.listAlarms({ status: 'open', oltId: testOltId });
        assert.equal(open.length, r1.raised);

        // 3. Acknowledge first alarm
        await noc.acknowledgeAlarm(open[0].id, 'noc_tester');
        const acked = await noc.listAlarms({ status: 'acknowledged', oltId: testOltId });
        assert.equal(acked.length, 1);
        assert.equal(acked[0].acknowledged_by, 'noc_tester');

        // 4. Conditions return to normal -> all alarms auto-resolved!
        const oltOk = [{
            id: testOltId, name: 'TEST-OLT-NOC', ip_address: '10.99.99.1', online: true,
            connection_status: 'online', cpu_percent: 12, ram_percent: 40
        }];
        const ponOk = {
            [testOltId]: [{
                pon_id: '0/1', up: true, onu_total: 20, onu_online: 20, onu_offline: 0,
                offline_pct: 0, dying_gasp_count: 0, util_pct: 25, downstream_mbps: 300,
                sfp: { tx_dbm: 7.5, temp_c: 50 }
            }]
        };
        const r3 = await noc.evaluateAlarms(oltOk, ponOk, thresholds);
        assert.equal(r3.resolved, open.length);

        const stillOpen = await noc.listAlarms({ status: 'open', oltId: testOltId });
        assert.equal(stillOpen.length, 0);

        // 5. Distinguish SNMP Timeout (warning) vs OLT Unreachable (critical)
        await noc.evaluateAlarms([{
            id: testOltId, name: 'TEST-OLT-NOC', ip_address: '10.99.99.1', online: false,
            connection_status: 'snmp_timeout', error: 'SNMP tidak merespons'
        }], {}, thresholds);
        const snmpAlarms = await noc.listAlarms({ status: 'open', oltId: testOltId });
        assert.equal(snmpAlarms.length, 1);
        assert.equal(snmpAlarms[0].alarm_type, 'snmp_timeout');
        assert.equal(snmpAlarms[0].severity, 'warning');

        // Bersihkan data uji
        await db.dbRun('DELETE FROM olt_alarm_events WHERE olt_id = ?', [testOltId]);
        await db.dbRun('DELETE FROM olt_system_events WHERE olt_id = ?', [testOltId]);
    });
});
