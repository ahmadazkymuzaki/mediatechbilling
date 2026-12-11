const test = require('node:test');
const assert = require('node:assert');
const { limitHours } = require('../../utils/voucherPresentation');

test('Limit Uptime mengikuti isian admin, tidak harus sama dengan nama paket', () => {
    assert.strictEqual(limitHours('3rb - 1 Hari', 5, 'hours'), 5);
    assert.strictEqual(limitHours('10rb - 5 Hari', 72, 'hours'), 72);
    assert.strictEqual(limitHours('Paket Kilat', 3, 'days'), 72);
});

test('paket berhari-hari yang masih bawaan 24 jam tidak dipotong', () => {
    assert.strictEqual(limitHours('10rb - 5 Hari', 24, 'hours'), null);
    assert.strictEqual(limitHours('3rb - 1 Hari', 24, 'hours'), 24);
    assert.strictEqual(limitHours('3rb', 0, 'hours'), null);
});

test('format MikroTik dibaca dan ditulis sebagai jam', () => {
    const { parse, format } = require('../../public/js/limit-uptime');
    assert.deepStrictEqual(['7d 00:00:00', '05:00:00', '3d', '1d 12:00:00', '1w', '5'].map(parse), [168, 5, 72, 36, 168, 5]);
    assert.deepStrictEqual(['', '0', '00:30:00', '7 hari', '00:00:00'].map(parse), [null, null, null, null, null]);
    assert.deepStrictEqual([5, 24, 168, 36].map(format), ['05:00:00', '1d 00:00:00', '7d 00:00:00', '1d 12:00:00']);
});
