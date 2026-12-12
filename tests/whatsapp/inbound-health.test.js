const test = require('node:test');
const assert = require('node:assert');
const h = require('../../services/waInboundHealth');

const bad = (n = 1) => ({ key: { remoteJid: `6281${n}@s.whatsapp.net`, fromMe: false }, messageStubType: 2 });
const ok = { key: { remoteJid: '6281@s.whatsapp.net', fromMe: false }, message: { conversation: 'hi' } };
const MIN = 60 * 1000;

test('klasifikasi pesan masuk', () => {
    h.reset();
    assert.equal(h.classify(ok), 'ok');
    assert.equal(h.classify(bad()), 'undecryptable');
    assert.equal(h.classify({ key: { remoteJid: 'status@broadcast' }, messageStubType: 2 }), null);
    assert.equal(h.classify({ key: { remoteJid: 'a@s.whatsapp.net', fromMe: true }, messageStubType: 2 }), null);
    assert.equal(h.classify({ key: { remoteJid: 'a@s.whatsapp.net' }, messageStubType: 1 }), null);
});

test('tiga pesan gagal dalam 10 menit memicu pemulihan, dua tidak', () => {
    h.reset();
    const t0 = 1_000_000_000;
    h.record(bad(1), t0); h.record(bad(2), t0 + MIN);
    assert.equal(h.shouldHeal(t0 + MIN), false);
    h.record(bad(3), t0 + 2 * MIN);
    assert.equal(h.shouldHeal(t0 + 2 * MIN), true);
});

test('kegagalan lama di luar jendela tidak dihitung, pesan terbaca mengatur ulang hitungan', () => {
    h.reset();
    const t0 = 2_000_000_000;
    h.record(bad(1), t0); h.record(bad(2), t0 + 1 * MIN); h.record(bad(3), t0 + 20 * MIN);
    assert.equal(h.shouldHeal(t0 + 20 * MIN), false);
    h.record(bad(4), t0 + 21 * MIN); h.record(ok, t0 + 22 * MIN); h.record(bad(5), t0 + 23 * MIN);
    assert.equal(h.shouldHeal(t0 + 23 * MIN), false);
});

test('jeda 15 menit antar pemulihan dan peringatan admin hanya bila berulang', () => {
    h.reset();
    const t0 = 3_000_000_000;
    for (let i = 0; i < 3; i++) h.record(bad(i), t0 + i * 1000);
    assert.equal(h.shouldHeal(t0 + 5000), true);
    assert.equal(h.markHeal(t0 + 5000), false);
    for (let i = 0; i < 3; i++) h.record(bad(i), t0 + 6000 + i * 1000);
    assert.equal(h.shouldHeal(t0 + 10000), false); // masih dalam jeda
    for (let i = 0; i < 3; i++) h.record(bad(i), t0 + 16 * MIN + i * 1000);
    assert.equal(h.shouldHeal(t0 + 16 * MIN + 5000), true);
    assert.equal(h.markHeal(t0 + 16 * MIN + 5000), true); // kedua dalam satu jam
    const s = h.snapshot();
    assert.equal(s.healCount, 2);
    assert.ok(s.lastUndecryptableAt);
    assert.equal(s.undecryptableTotal, 9);
});
