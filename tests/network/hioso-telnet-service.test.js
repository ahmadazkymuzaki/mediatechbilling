const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
    parseHiosoOnuInfoOutput,
    parseEponIndex,
    stripTelnetIac,
    sanitizeHiosoOnuName
} = require('../../services/hiosoTelnetService');

describe('hiosoTelnetService', () => {
    it('parses HA7304 show onu info output with Last-offtime and OfflineEventCnt', () => {
        const raw = [
            'show onu info epon 0/1 9',
            'Onu Id           : 0/1:9 ',
            'Onu mac          : 68:d1:ba:2a:f3:b8',
            'Onu name         : RUMAH PAK BUDI',
            'Online status    : Down',
            'First-uptime     : 2026-04-28 21:24:07',
            'Last-uptime      : 2026-12-12 01:32:09',
            'Last-offtime     : 2026-12-12 17:50:04',
            'OnlineTime       : 16H17M54S',
            'OfflineEventCnt  : 11',
            'SERVER# '
        ].join('\r\n');

        const parsed = parseHiosoOnuInfoOutput(raw);
        assert.deepEqual(parsed, {
            name: 'RUMAH PAK BUDI',
            first_online: '2026-04-28 21:24:07',
            last_online: '2026-12-12 01:32:09',
            last_offline: '2026-12-12 17:50:04',
            uptime: '16H17M54S',
            offline_count: 11
        });
    });

    it('treats placeholder timestamps and NA names as null/omitted', () => {
        const raw = [
            'Onu name         : NA',
            'Last-uptime      : 0000-00-00 00:00:00',
            'Last-offtime     : --',
            'OfflineEventCnt  : 0'
        ].join('\n');

        const parsed = parseHiosoOnuInfoOutput(raw);
        assert.equal(parsed.name, undefined);
        assert.equal(parsed.last_online, null);
        assert.equal(parsed.last_offline, null);
        assert.equal(parsed.offline_count, 0);
    });

    it('returns null when output has no ONU info fields', () => {
        assert.equal(parseHiosoOnuInfoOutput('% Unknown command'), null);
        assert.equal(parseHiosoOnuInfoOutput(''), null);
    });

    it('parses EPON index 0/pon:onu correctly', () => {
        assert.deepEqual(parseEponIndex('0/1:9'), { pon: '1', onu: '9' });
        assert.deepEqual(parseEponIndex('0/4:64'), { pon: '4', onu: '64' });
        assert.equal(parseEponIndex('1/1/1:5'), null);
        assert.equal(parseEponIndex('invalid'), null);
    });

    it('strips Telnet IAC sequences and replies WONT/DONT cleanly', () => {
        const written = [];
        const fakeSock = { destroyed: false, write: (b) => written.push(Array.from(b)) };
        const buf = Buffer.from([0xff, 0xfd, 0x01, 0xff, 0xfb, 0x03, 0x55, 0x73, 0x65, 0x72]);
        const text = stripTelnetIac(buf, fakeSock);
        assert.equal(text, 'User');
        assert.deepEqual(written, [
            [0xff, 0xfc, 0x01], // DO -> WONT
            [0xff, 0xfe, 0x03]  // WILL -> DONT
        ]);
    });

    it('sanitizes ONU names safely for HiOSO CLI without spaces or injection chars', () => {
        assert.equal(sanitizeHiosoOnuName('Samsidah Kaliontong'), 'Samsidah_Kaliontong');
        assert.equal(sanitizeHiosoOnuName('  Pak Budi; reload\r\n  '), 'Pak_Budi_reload');
        assert.equal(sanitizeHiosoOnuName('A'.repeat(50)).length, 32);
        assert.equal(sanitizeHiosoOnuName('   !!!   '), null);
    });
});
