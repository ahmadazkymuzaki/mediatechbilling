const test = require('node:test');
const assert = require('node:assert');
const batcher = require('../../utils/messageBatcher');

test('pesan berurutan digabung dan dijawab sekali oleh pesan pertama', async () => {
    batcher.reset();
    let t = 0;
    const arrivals = [{ at: 3000, text: 'dari tadi pagi' }, { at: 5000, text: 'tolong dicek' }];
    const opts = { quietMs: 8000, maxMs: 40000, now: () => t };
    opts.sleep = async (ms) => {
        const end = t + ms;
        while (arrivals.length && arrivals[0].at <= end) {
            const next = arrivals.shift();
            t = next.at;
            assert.equal(await batcher.collect('628', next.text, opts), null, 'pesan lanjutan tidak dijawab sendiri');
        }
        t = end;
    };
    const out = await batcher.collect('628', 'internet mati', opts);
    assert.equal(out, 'internet mati\ndari tadi pagi\ntolong dicek');
    assert.equal(t, 13000, 'menunggu hening 8 detik sejak pesan terakhir (5 dtk + 8 dtk)');
});

test('pengirim berbeda tidak digabung; setelah selesai, pesan baru jadi pemimpin baru', async () => {
    batcher.reset();
    let t = 0;
    const opts = { quietMs: 5000, now: () => t, sleep: async (ms) => { t += ms; } };
    assert.equal(await batcher.collect('A', 'halo', opts), 'halo');
    assert.equal(await batcher.collect('B', 'hai', opts), 'hai');
    assert.equal(await batcher.collect('A', 'lagi', opts), 'lagi');
});

test('batas waktu total: terus mengetik tidak membuat bot menunggu tanpa akhir', async () => {
    batcher.reset();
    let t = 0;
    const opts = { quietMs: 8000, maxMs: 30000, now: () => t, sleep: async (ms) => { t += Math.min(ms, 5000); await batcher.collect('C', 'x', opts); } };
    const out = await batcher.collect('C', 'awal', opts);
    assert.ok(out.startsWith('awal'));
    assert.ok(t <= 40000, 'berhenti menunggu di sekitar batas maksimum, t=' + t);
});

test('nol detik = tanpa penundaan', async () => {
    batcher.reset();
    assert.equal(await batcher.collect('D', 'langsung', { quietMs: 0 }), 'langsung');
});
