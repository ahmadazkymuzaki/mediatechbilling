const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const unknown = require('../../services/unknownSender');
const proof = require('../../services/paymentProof');

const SETTINGS = { admins: ['085225849110'], technician_group_id: '120363426432574462@g.us', payment_proof_group_id: '120363999999999999@g.us' };
const arrange = (known = false, settings = SETTINGS) => {
    unknown.reset();
    unknown.deps.findCustomer = async () => (known ? { id: 1, name: 'Budi' } : null);
    unknown.deps.getSetting = (k, d) => (k in settings ? settings[k] : d);
};
const msg = (text, extra = {}) => ({ text, senderNumber: '6281300000001', senderLid: null, remoteJid: '6281300000001@s.whatsapp.net', ...extra });

test('klasifikasi: masalah/pembayaran terdeteksi, pertanyaan umum tidak', () => {
    assert.deepEqual(unknown.classify('internet mati dari tadi'), ['complaint']);
    assert.deepEqual(unknown.classify('saya sudah transfer kemarin'), ['payment']);
    assert.deepEqual(unknown.classify('sudah bayar tapi wifi putus'), ['payment', 'complaint']);
    assert.deepEqual(unknown.classify('berapa harga paket internet?'), []);
    assert.deepEqual(unknown.classify('mau pasang wifi baru'), []);
});

test('komplain nomor baru: diteruskan ke grup teknisi, dibalas templat tetap', async () => {
    arrange();
    const r = await unknown.handle(msg('Internet saya mati sudah 2 hari'));
    assert.match(r.reply, /belum terdaftar/);
    assert.match(r.reply, /tim teknisi/);
    assert.equal(r.notices.length, 1);
    assert.equal(r.notices[0].jid, '120363426432574462@g.us');
    assert.match(r.notices[0].text, /NOMOR TIDAK TERDAFTAR/);
    assert.match(r.notices[0].text, /\+6281300000001/);
    assert.match(r.notices[0].text, /Internet saya mati/);
    assert.match(r.notices[0].text, /reg/);
});

test('konfirmasi bayar nomor baru: ke grup finance', async () => {
    arrange();
    const r = await unknown.handle(msg('Saya sudah bayar tolong dicek'));
    assert.equal(r.notices[0].jid, '120363999999999999@g.us');
    assert.match(r.reply, /tim keuangan/);
});

test('pesan lanjutan diteruskan tanpa dibalas; batas 5 pesan lalu diam', async () => {
    arrange();
    const t0 = 1_000_000;
    const first = await unknown.handle(msg('wifi saya putus', { now: t0 }));
    assert.ok(first.reply);
    const next = await unknown.handle(msg('nama saya Budi, ID 123', { now: t0 + 60_000 }));
    assert.equal(next.reply, null);
    assert.match(next.notices[0].text, /LANJUTAN/);
    assert.match(next.notices[0].text, /nama saya Budi/);
    for (let i = 0; i < 3; i += 1) await unknown.handle(msg('ok ' + i, { now: t0 + 120_000 + i }));
    const over = await unknown.handle(msg('halo?', { now: t0 + 200_000 }));
    assert.deepEqual(over, { reply: null, notices: [] });
    const later = await unknown.handle(msg('internet mati lagi', { now: t0 + 31 * 60_000 }));
    assert.ok(later.reply, 'jendela 30 menit sudah lewat, dianggap laporan baru');
});

test('bukan urusan layanan ini: pelanggan terdaftar, pertanyaan umum, grup, tanpa tujuan', async () => {
    arrange(true);
    assert.equal(await unknown.handle(msg('internet mati')), null);
    arrange();
    assert.equal(await unknown.handle(msg('berapa harga paket?')), null);
    assert.equal(await unknown.handle(msg('internet mati', { remoteJid: '120363426432574462@g.us' })), null);
    arrange(false, {});
    assert.equal(await unknown.handle(msg('internet mati')), null, 'tanpa grup dan admin: serahkan ke alur biasa');
    arrange(false, { admins: ['085225849110'] });
    const r = await unknown.handle(msg('internet mati'));
    assert.equal(r.notices[0].jid, '6285225849110@s.whatsapp.net', 'grup belum diatur: ke nomor admin agar tidak hilang');
});

// ---- bukti bayar dari nomor lain + nomor invoice ----
function proofRig(invoice) {
    const state = { invoices: [invoice], updates: [] };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
    proof.deps.dir = dir;
    proof.deps.aiChain = { plan: () => [] };
    proof.deps.getSetting = () => '';
    proof.deps.findCustomer = async () => null;
    proof.deps.db = {
        dbAll: async () => [],
        dbGet: async (sql, params) => (/FROM invoices i LEFT JOIN customers/.test(sql) ? state.invoices.find((i) => i.invoice_number.toUpperCase() === params[0]) || null : null),
        dbRun: async (sql, params) => {
            const inv = state.invoices.find((i) => i.id === params[1]);
            if (!inv || !/unpaid|overdue|partial/.test(inv.status) || inv.payment_proof) return { changes: 0 };
            Object.assign(inv, { payment_proof: params[0], status: 'pending_verification' });
            state.updates.push(inv.id);
            return { changes: 1 };
        }
    };
    return state;
}
const photo = (caption) => ({ real: { imageMessage: { mimetype: 'image/jpeg' } }, senderNumber: '6281300000001', caption, download: async () => Buffer.from('gambar-' + caption) });

test('nomor lain + nomor invoice di keterangan: bukti dipasang, balasan tanpa data pelanggan, admin diberi tahu', async () => {
    const st = proofRig({ id: 7, invoice_number: 'INV-202607-5258', amount: 165000, status: 'unpaid', payment_proof: null, customer_name: 'Budi Santoso' });
    assert.equal(proof.isProof(photo('inv-202607-5258').real, 'ini inv-202607-5258'), true);
    const out = await proof.handle(photo('sudah bayar inv-202607-5258'));
    assert.equal(out.state, 'by_invoice');
    assert.deepEqual(st.updates, [7]);
    assert.match(out.reply, /INV-202607-5258/);
    assert.ok(!/Budi|165\.000/.test(out.reply), 'balasan tidak membuka nama atau nominal');
    assert.match(out.notice.text, /PENGIRIM TIDAK TERDAFTAR/);
    assert.match(out.notice.text, /Budi Santoso/);
});

test('nomor lain: invoice tidak ada, sudah lunas, atau sudah berbukti tidak diubah', async () => {
    let st = proofRig({ id: 7, invoice_number: 'INV-1', amount: 1, status: 'unpaid', payment_proof: null, customer_name: 'X' });
    let out = await proof.handle(photo('bukti INV-999'));
    assert.equal(out.state, 'unknown');
    assert.deepEqual(st.updates, []);
    assert.match(out.reply, /INV-999 belum bisa kami cocokkan/);
    st = proofRig({ id: 7, invoice_number: 'INV-1', amount: 1, status: 'paid', payment_proof: null, customer_name: 'X' });
    out = await proof.handle(photo('bukti INV-1 b'));
    assert.equal(out.state, 'unknown');
    st = proofRig({ id: 7, invoice_number: 'INV-1', amount: 1, status: 'unpaid', payment_proof: 'sudah-ada.jpg', customer_name: 'X' });
    out = await proof.handle(photo('bukti INV-1 c'));
    assert.equal(out.state, 'unknown');
    assert.deepEqual(st.updates, []);
});
