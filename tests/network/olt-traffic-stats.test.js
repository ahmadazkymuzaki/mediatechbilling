const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const svc = require('../../services/oltTrafficStatsService');

describe('oltTrafficStatsService', () => {
    it('normalizes PON port names and sanitizes Mbps values', () => {
        assert.equal(svc._internal.normalizePortKey('Pon-Nni1'), '0/1');
        assert.equal(svc._internal.normalizePortKey('Pon-Nni4'), '0/4');
        assert.equal(svc._internal.sanitizeMbps(123.456), 123.46);
        assert.equal(svc._internal.sanitizeMbps(-1), null);
        assert.equal(svc._internal.sanitizeMbps(99999), null);
    });

    it('records peaks (Max Upstream & Downstream) and preserves higher peaks', async () => {
        const testOltId = 99991;
        await svc.ensureTables();
        const db = require('../../services/dbService');
        await db.dbRun('DELETE FROM olt_pon_traffic_peaks WHERE olt_id = ?', [testOltId]);
        await db.dbRun('DELETE FROM olt_traffic_history WHERE olt_id = ?', [testOltId]);

        await svc.recordBatch([{
            id: testOltId,
            online: true,
            cpu_percent: 10,
            ram_percent: 40,
            ports: [
                { name: 'Pon-Nni1', kind: 'pon', upstream_mbps: 15.5, downstream_mbps: 120.25 },
                { name: 'Pon-Nni2', kind: 'pon', upstream_mbps: 5.0, downstream_mbps: 80.0 }
            ]
        }]);

        // Sampel kedua lebih rendah -> Max harus tetap bertahan di nilai puncak pertama
        await svc.recordBatch([{
            id: testOltId,
            online: true,
            cpu_percent: 8,
            ram_percent: 39,
            ports: [
                { name: 'Pon-Nni1', kind: 'pon', upstream_mbps: 10.0, downstream_mbps: 90.0 },
                { name: 'Pon-Nni2', kind: 'pon', upstream_mbps: 12.0, downstream_mbps: 40.0 }
            ]
        }]);

        const snap = await svc.getPeaksSnapshot();
        const p = snap.byOlt[testOltId];
        assert.ok(p);
        assert.equal(p.today['0/1'].max_down_mbps, 120.25);
        assert.equal(p.today['0/1'].max_up_mbps, 15.5);
        assert.equal(p.today['0/2'].max_up_mbps, 12.0);
        assert.equal(p.today.TOTAL.max_down_mbps, 200.25);
        assert.equal(p.allTime.TOTAL.max_down_mbps, 200.25);

        const hist = await svc.getTrafficHistory({ oltId: testOltId, range: '24h' });
        assert.ok(hist.series.length >= 1);
        assert.ok(hist.daily.length >= 1);

        // Bersihkan data uji
        await db.dbRun('DELETE FROM olt_pon_traffic_peaks WHERE olt_id = ?', [testOltId]);
        await db.dbRun('DELETE FROM olt_traffic_history WHERE olt_id = ?', [testOltId]);
    });
});
