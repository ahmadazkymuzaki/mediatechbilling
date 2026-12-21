const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const proof = require('../../services/paymentProof');

const img = { imageMessage: { mimetype: 'image/jpeg' } };
const jpg = Buffer.from('fake-jpeg-bytes');
const customer = { id: 5, name: 'Sari Dewi', phone: '0812' };

function setup({ invoices = [], found = customer, ai, dup = false } = {}) {
    const calls = { updates: [] };
    proof.deps.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
    proof.deps.findCustomer = async () => found;
    proof.deps.getSetting = () => 'https://mediatechdigital.net';
    proof.deps.db = {
        dbAll: async () => invoices,
        dbGet: async () => (dup ? { id: 1 } : null),
        dbRun: async (sql, params) => { calls.updates.push({ sql, params }); return { changes: 1 }; }
    };
    proof.deps.aiChain = ai || { plan: () => [], complete: async () => { throw new Error('tidak dipakai'); } };
    return calls;
}
const run = (extra = {}) => proof.handle({ real: img, senderNumber: `6281${Math.random().toString().slice(2, 9)}`, senderLid: null, download: async () => jpg, ...extra });
const one = [{ id: 11, invoice_number: 'INV-1', amount: 165000, due_date: '2026-12-01', status: 'unpaid' }];

test('gambar tanpa keterangan atau berkata bayar = bukti; keluhan bergambar bukan', () => {
    assert.equal(proof.isProof(img, ''), true);
    assert.equal(proof.isProof(img, 'ini bukti transfernya kak'), true);
    assert.equal(proof.isProof(img, 'lampu modem merah dari tadi'), false);
    assert.equal(proof.isProof({ conversation: 'halo' }, ''), false);
    assert.equal(proof.isProof({ documentMessage: { mimetype: 'image/png' } }, ''), true);
    assert.equal(proof.isProof({ documentMessage: { mimetype: 'application/pdf' } }, ''), false);
});

test('TANPA AI tetapi pelanggan menyebut bukti bayar: dibalas, tagihan jadi menunggu verifikasi, admin diberi tahu', async () => {
    const calls = setup({ invoices: one });
    const out = await run({ caption: 'ini bukti transfernya kak' });
    assert.equal(out.state, 'attached');
    assert.match(out.reply, /Kak Sari/);
    assert.match(out.reply, /INV-1 \(Rp 165\.000\) sudah kami terima dan sedang diverifikasi/);
    assert.equal(calls.updates.length, 1);
    assert.match(calls.updates[0].sql, /pending_verification/);
    assert.doesNotMatch(out.notice.text, /Dibaca AI/);
    assert.match(out.notice.text, /billing\/confirmations/);
    assert.equal(fs.readdirSync(proof.deps.dir).length, 1, 'gambar tersimpan');
});

test('AI gagal/limit dengan keterangan bayar: tetap diproses tanpa error', async () => {
    setup({ invoices: one, ai: { plan: () => [{}], complete: async () => { throw new Error('HTTP 429'); } } });
    const out = await run({ caption: 'sudah bayar kak' });
    assert.equal(out.state, 'attached');
    assert.doesNotMatch(out.notice.text, /Dibaca AI/);
});

test('RAGU (AI gagal/limit/tidak yakin) tanpa keterangan: tidak dibalas, tagihan tidak diubah, tidak disimpan, staf diberi tahu', async () => {
    const down = { plan: () => [{}], complete: async () => { throw new Error('HTTP 429'); } };
    const unsure = { plan: () => [{}], complete: async () => ({ text: '{"bukti_pembayaran":null,"jenis":"lainnya","ringkasan":"gambar buram"}' }) };
    for (const ai of [undefined, down, unsure]) {
        const calls = setup({ invoices: one, ai });
        const out = await run();
        assert.equal(out.state, 'uncertain');
        assert.equal(out.reply, null, 'pelanggan tidak dibalas');
        assert.equal(calls.updates.length, 0, 'status tagihan tidak berubah');
        assert.equal(fs.readdirSync(proof.deps.dir).length, 0, 'tidak disimpan sebagai bukti');
        assert.match(out.notice.text, /BELUM PASTI BUKTI BAYAR/);
        assert.match(out.notice.text, /tidak ada balasan ke pelanggan/);
    }
});

test('AI memastikan bukti transfer tanpa keterangan: diproses seperti biasa', async () => {
    const calls = setup({ invoices: one, ai: { plan: () => [{}], complete: async () => ({ text: '{"bukti_pembayaran":true,"jenis":"bukti_pembayaran","nominal":165000}' }) } });
    const out = await run();
    assert.equal(out.state, 'attached');
    assert.equal(calls.updates.length, 1);
});

test('AI membaca nominal: hanya untuk admin, dengan peringatan cek manual', async () => {
    setup({ invoices: one, ai: { plan: () => [{}], complete: async () => ({ text: '{"bukti_pembayaran":true,"nominal":165000,"tanggal":"2026-12-12","metode":"BRI","berhasil":true}' }) } });
    const out = await run();
    assert.match(out.notice.text, /Dibaca AI: nominal Rp 165\.000, tanggal 2026-12-12, via BRI/);
    assert.match(out.notice.text, /belum tentu benar/);
    assert.doesNotMatch(out.reply, /165\.000, tanggal/);
});

test('AI menilai bukan bukti bayar: status tagihan tidak diubah, tidak jawab terima kasih, dan tidak diteruskan ke finance', async () => {
    const calls = setup({ invoices: one, ai: { plan: () => [{}], complete: async () => ({ text: '{"bukti_pembayaran":false,"jenis":"modem_lampu","ringkasan":"foto modem dengan lampu LOS merah"}' }) } });
    const out = await run();
    assert.equal(out.state, 'not_proof');
    assert.equal(calls.updates.length, 0);
    assert.equal(out.notice, null);
    assert.doesNotMatch(out.reply, /terima kasih/i);
    assert.doesNotMatch(out.reply, /sedang diverifikasi/);
    assert.match(out.reply, /modem/i);
});

test('lebih dari satu tagihan: status tidak diubah, admin mencocokkan', async () => {
    const calls = setup({ invoices: [...one, { id: 12, invoice_number: 'INV-2', amount: 165000, due_date: '2026-11-01', status: 'overdue' }] });
    const out = await run({ caption: 'bukti bayar' });
    assert.equal(out.state, 'multiple');
    assert.equal(calls.updates.length, 0);
    assert.match(out.reply, /2 tagihan yang belum lunas \(INV-1, INV-2\)/);
});

test('sudah menunggu verifikasi, tanpa tagihan, dan nomor tidak dikenal', async () => {
    setup({ invoices: [{ id: 1, invoice_number: 'INV-9', amount: 1, status: 'pending_verification' }] });
    assert.equal((await run({ caption: 'bukti bayar' })).state, 'already_pending');
    setup({ invoices: [] });
    assert.equal((await run({ caption: 'bukti bayar' })).state, 'no_invoice');
    const calls = setup({ found: null });
    const out = await run({ caption: 'bukti bayar' });
    assert.equal(out.state, 'unknown');
    assert.equal(calls.updates.length, 0);
    assert.match(out.reply, /belum terhubung ke akun pelanggan/);
});

test('bukti ganda, unduhan gagal, dan file terlalu besar dijawab jelas', async () => {
    setup({ invoices: one, dup: true });
    assert.match((await run()).reply, /sudah kami terima sebelumnya/);
    setup({ invoices: one });
    assert.match((await run({ download: async () => { throw new Error('x'); } })).reply, /belum bisa kami baca/);
    assert.match((await run({ download: async () => Buffer.alloc(9 * 1024 * 1024) })).reply, /terlalu besar/);
});

test('pembatas: pengirim yang membanjiri tidak dibalas lagi', async () => {
    setup({ invoices: one });
    const sender = '6289990000001';
    const results = [];
    for (let i = 0; i < 8; i++) results.push(await proof.handle({ real: img, senderNumber: sender, download: async () => Buffer.from(`b${i}`) }));
    assert.equal(results.filter((r) => r === null).length, 2);
});

test('gambar dikirim ke penyedia AI dengan format masing-masing', async () => {
    const axios = require('axios');
    const chain = require('../../services/aiChain');
    process.env.ANTHROPIC_API_KEY = 'x'; process.env.OPENAI_API_KEY = 'y';
    const original = axios.post;
    const sent = [];
    axios.post = async (url, body) => { sent.push({ url, body }); return { data: { content: [{ text: 'ok' }], choices: [{ message: { content: 'ok' } }] } }; };
    try {
        const messages = [{ role: 'user', content: 'baca', image: { mime: 'image/png', data: 'QUJD' } }];
        await chain.callers.claude({ model: 'm', system: 's', messages, maxTokens: 10 });
        await chain.callers.openai({ model: 'm', system: 's', messages, maxTokens: 10 });
    } finally { axios.post = original; }
    assert.equal(sent[0].body.messages[0].content[0].source.data, 'QUJD');
    assert.equal(sent[0].body.messages[0].content[0].source.media_type, 'image/png');
    assert.match(sent[1].body.messages[1].content[1].image_url.url, /^data:image\/png;base64,QUJD$/);
});
