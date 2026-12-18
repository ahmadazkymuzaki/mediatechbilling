const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const oltService = require('../../services/oltService');

function buildIndex(entries) {
    const map = new Map();
    for (const [raw, customerId, source = 'acsl_mac'] of entries) {
        const mac12 = oltService._extractMac12(raw);
        if (!mac12) continue;
        const oui = mac12.slice(0, 6);
        if (!map.has(oui)) map.set(oui, []);
        map.get(oui).push({ customer_id: customerId, mac12, macVal: BigInt('0x' + mac12), source });
    }
    return map;
}

describe('oltService EPON MAC block matching', () => {
    it('extracts 12-hex MAC from standard MAC and ACS EPON Serial', () => {
        assert.equal(oltService._extractMac12('e0:38:3f:92:14:4f'), 'E0383F92144F');
        assert.equal(oltService._extractMac12('48851E0383F92144E'), 'E0383F92144E');
        assert.equal(oltService._extractMac12('short'), null);
    });

    it('matches ZTE F450 EPON PON MAC (0x56) with ACS WAN MAC (0x4F) and Serial (0x4E)', () => {
        const idx = buildIndex([
            ['e0:38:3f:92:14:4f', 101, 'acsl_mac'],
            ['48851E0383F92144E', 101, 'acsl_sn']
        ]);
        const match = oltService._matchEponMacBlock('E0:38:3F:92:14:56', idx);
        assert.ok(match);
        assert.equal(match.customer_id, 101);
        assert.equal(match.diff, 7n);
    });

    it('handles last-byte wraparound (0xFC -> 0x04) within same OUI', () => {
        const idx = buildIndex([['E0:38:3F:92:14:FC', 202]]);
        const match = oltService._matchEponMacBlock('E0:38:3F:92:15:04', idx);
        assert.ok(match);
        assert.equal(match.customer_id, 202);
        assert.equal(match.diff, 8n);
    });

    it('rejects MACs with diff > 16 or different OUI', () => {
        const idx = buildIndex([
            ['E0:38:3F:92:14:4F', 101],
            ['AA:BB:CC:92:14:56', 102]
        ]);
        assert.equal(oltService._matchEponMacBlock('E0:38:3F:92:14:70', idx), null);
        assert.equal(oltService._matchEponMacBlock('11:22:33:92:14:56', idx), null);
    });

    it('returns null when two different customers fall within offset 16 (anti false-positive)', () => {
        const idx = buildIndex([
            ['E0:38:3F:92:14:4F', 101],
            ['E0:38:3F:92:14:58', 102]
        ]);
        assert.equal(oltService._matchEponMacBlock('E0:38:3F:92:14:56', idx), null);
    });

    it('parses EPON and GPON ONU positions for customers sync', () => {
        assert.deepEqual(oltService._parseOnuPosition('0/4:23'), {
            rack: null, shelf: 0, slot: 0, pon: 4, onu: 23
        });
        assert.deepEqual(oltService._parseOnuPosition('gpon-onu_1/2/3:5'), {
            rack: 1, shelf: 1, slot: 2, pon: 3, onu: 5
        });
        assert.equal(oltService._parseOnuPosition('invalid'), null);
    });
});
