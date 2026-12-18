const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const oltMonitoringService = require('../../services/oltMonitoringService');

describe('oltMonitoringService alert classification & partitioning', () => {
    it('classifies Dying_gasp / power_down as power_down (must NOT alert)', () => {
        assert.equal(oltMonitoringService.classifyAlertReason({ offline_reason: 'Dying_gasp' }, {}), 'power_down');
        assert.equal(oltMonitoringService.classifyAlertReason({}, { down_reason: 'power_down' }), 'power_down');
    });

    it('classifies fo_cut_indicated as fo_cut_indicated', () => {
        assert.equal(oltMonitoringService.classifyAlertReason({}, { down_reason: 'fo_cut_indicated' }), 'fo_cut_indicated');
    });

    it('classifies LOS and TIMEOUT as los', () => {
        assert.equal(oltMonitoringService.classifyAlertReason({}, { down_reason: 'los' }), 'los');
        assert.equal(oltMonitoringService.classifyAlertReason({ offline_reason: 'TIMEOUT' }, {}), 'los');
    });

    it('partitions alerts: skips power_down, groups fo_cut by PON, keeps los', () => {
        const events = [
            { index: '0/1:1', pon_port: '0/1', reason: 'power_down' },
            { index: '0/1:2', pon_port: '0/1', reason: 'power_down' },
            { index: '0/2:1', pon_port: '0/2', reason: 'fo_cut_indicated' },
            { index: '0/2:2', pon_port: '0/2', reason: 'fo_cut_indicated' },
            { index: '0/2:3', pon_port: '0/2', reason: 'fo_cut_indicated' },
            { index: '0/3:9', pon_port: '0/3', reason: 'los' },
            { index: '0/4:5', pon_port: '0/4', reason: 'unknown' }
        ];
        const { foCutByPon, losEvents, skippedPowerDown } = oltMonitoringService.partitionAlerts(events);
        assert.equal(skippedPowerDown, 2);
        assert.equal(foCutByPon.size, 1);
        assert.equal(foCutByPon.get('0/2').length, 3);
        assert.equal(losEvents.length, 1);
        assert.equal(losEvents[0].index, '0/3:9');
    });
});
