const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const log = require('../../services/waEventLog');
const buf = require('../../services/waLogBuffer');

function memoryDb() {
    const d = new sqlite3.Database(':memory:');
    return {
        raw: d,
        dbRun: (sql, p = []) => new Promise((res, rej) => d.run(sql, p, function (e) { e ? rej(e) : res({ lastID: this.lastID, changes: this.changes }); })),
        dbAll: (sql, p = []) => new Promise((res, rej) => d.all(sql, p, (e, r) => (e ? rej(e) : res(r)))),
        dbGet: (sql, p = []) => new Promise((res, rej) => d.get(sql, p, (e, r) => (e ? rej(e) : res(r))))
    };
}

test('isi pesan diringkas dan sandi disembunyikan', () => {
    assert.equal(log.describeContent({ message: { conversation: 'halo' } }), 'halo');
    assert.equal(log.describeContent({ message: { imageMessage: { caption: 'bukti' } } }), '[gambar] bukti');
    assert.equal(log.describeContent({ message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'x' } } } } }), 'x');
    assert.equal(log.describeContent({ message: { audioMessage: {} } }), '[pesan suara]');
    assert.equal(log.describeOutgoing({ text: 'balasan' }), 'balasan');
    assert.equal(log.describeOutgoing({ image: Buffer.from('a'), caption: 'foto' }), '[gambar] foto');
    assert.equal(log.redact('ganti password wifi jadi rahasia123 ya'), 'ganti password wifi jadi [disembunyikan] ya');
    assert.equal(log.redact('internet mati sudah 2 jam'), 'internet mati sudah 2 jam');
    assert.match(log.redact('password wifi: rahasia123'), /\[disembunyikan\]/);
    assert.ok(!/rahasia123/.test(log.redact('sandi baru = rahasia123')));
    assert.equal(log.peerOf('6281234567890@s.whatsapp.net'), '6281234567890');
    assert.match(log.peerOf('120363012345678901@g.us'), /\(grup\)/);
});

test('log tersimpan, bisa difilter, dicari, dan dihalamani; retensi membuang yang lama', async () => {
    const db = memoryDb();
    log.reset(); log.deps.db = db;
    let t = 1_800_000_000_000; log.deps.now = () => (t += 1000);
    await log.log('in', 'info', 'internet mati dari 6281111111111', '6281111111111@s.whatsapp.net');
    await log.log('out', 'info', 'Baik kak, kami cek', '6281111111111@s.whatsapp.net');
    await log.log('baileys', 'error', 'failed to decrypt | Bad MAC');
    await log.log('skip', 'info', 'Dilewati: saklar bot nonaktif', '6282222222222@s.whatsapp.net');
    await log.log('in', 'info', 'ganti password wifi: rahasia123', '6282222222222@s.whatsapp.net');

    const all = await log.query({});
    assert.equal(all.length, 5);
    assert.equal(all[0].kind, 'in'); // terbaru dulu
    assert.ok(!all.some((r) => /rahasia123/.test(r.text)));
    assert.equal((await log.query({ kind: 'in' })).length, 2);
    assert.equal((await log.query({ kind: 'problem' })).length, 1);
    assert.equal((await log.query({ q: 'Bad MAC' })).length, 1);
    assert.equal((await log.query({ q: '628222' })).length, 2);
    assert.equal((await log.query({ q: '%' })).length, 0); // karakter khusus LIKE tidak jadi wildcard
    const page1 = await log.query({ limit: 2 });
    const page2 = await log.query({ limit: 2, beforeId: page1[1].id });
    assert.equal(page2.length, 2);
    assert.ok(page2[0].id < page1[1].id);

    const st = await log.stats();
    assert.equal(st.total, 5); assert.equal(st.retentionDays, 14);

    // retensi: baris lebih dari 14 hari dibuang
    t += 15 * 86400000;
    await log.prune();
    assert.equal((await log.stats()).total, 0);
    log.deps.db = null; log.deps.now = () => Date.now(); log.reset();
});

test('kegagalan database tidak melempar error ke pemanggil', async () => {
    log.reset();
    log.deps.db = { dbRun: async () => { throw new Error('db down'); }, dbAll: async () => [], dbGet: async () => ({}) };
    await assert.doesNotReject(() => log.log('in', 'info', 'x', 'a@s.whatsapp.net'));
    log.deps.db = null; log.reset();
});

test('penampung log meneruskan ke penyimpanan permanen lewat sink', () => {
    const seen = [];
    buf.setSink((kind, level, text) => seen.push([kind, level, text]));
    const orig = process.stdout.write; process.stdout.write = () => true;
    try { buf.stream.write(JSON.stringify({ level: 40, time: 1, msg: 'peringatan' }) + '\n'); } finally { process.stdout.write = orig; }
    buf.push('warn', 'catatan', Date.now(), 'sys');
    buf.setSink(null);
    assert.deepEqual(seen, [['baileys', 'warn', 'peringatan'], ['sys', 'warn', 'catatan']]);
    buf.clear();
});
