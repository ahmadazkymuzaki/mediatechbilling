const test = require('node:test');
const assert = require('node:assert');
const { isBotOff, shouldStaySilent } = require('../../utils/botSwitch');

test('saklar: semua bentuk nilai MATI dikenali, kosong dianggap hidup', () => {
    for (const off of [0, '0', false, 'false', 'off', 'no', ' FALSE ']) assert.equal(isBotOff({ is_bot_active: off }), true, String(off));
    for (const on of [1, '1', true, 'true', null, undefined, '']) assert.equal(isBotOff({ is_bot_active: on }), false, String(on));
    assert.equal(isBotOff(null), false);
    assert.equal(isBotOff(undefined), false);
});

test('saklar mati: pelanggan diam total, admin dan teknisi tetap dilayani', () => {
    const settings = { is_bot_active: 0 };
    assert.equal(shouldStaySilent({ settings, isAdmin: false, isTechnician: false }), true);
    assert.equal(shouldStaySilent({ settings, isAdmin: true, isTechnician: false }), false);
    assert.equal(shouldStaySilent({ settings, isAdmin: false, isTechnician: true }), false);
});

test('saklar hidup: tidak ada yang didiamkan', () => {
    assert.equal(shouldStaySilent({ settings: { is_bot_active: 1 }, isAdmin: false, isTechnician: false }), false);
});
