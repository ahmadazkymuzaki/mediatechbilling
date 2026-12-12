const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const reply = require('../../services/botAutoReply');
const r = (id, keyword, match_type, extra = {}) => ({ id, keyword, match_type, response_text: `balas-${id}`, is_active: 1, ...extra });

test('validasi: kata kunci kosong/spasi, terlalu pendek, atau tipe salah ditolak', () => {
    assert.throws(() => reply.validate({ keyword: '   ', response_text: 'x' }), /Keyword tidak boleh kosong/);
    assert.throws(() => reply.validate({ keyword: 'ab', match_type: 'contains', response_text: 'x' }), /minimal 3/);
    assert.throws(() => reply.validate({ keyword: 'halo', match_type: 'regex', response_text: 'x' }), /Tipe pencocokan/);
    assert.throws(() => reply.validate({ keyword: 'halo', response_text: '  ' }), /Teks balasan/);
    assert.deepEqual(reply.validate({ keyword: '  HALO  ', response_text: ' hai ' }), { keyword: 'halo', response_text: 'hai', match_type: 'exact' });
    assert.equal(reply.validate({ keyword: 'hi', response_text: 'x' }).keyword, 'hi', 'exact boleh pendek');
});

test('pencocokan: tanda baca dan huruf besar diabaikan, kata utuh saja', () => {
    const rows = [r(1, 'halo', 'exact'), r(2, 'promo', 'contains')];
    assert.equal(reply.findReply(rows, 'Halo!')?.id, 1);
    assert.equal(reply.findReply(rows, '  HALO  ')?.id, 1);
    assert.equal(reply.findReply(rows, 'halo kak'), null, 'exact tidak cocok dengan tambahan kata');
    assert.equal(reply.findReply(rows, 'ada promo apa ya?')?.id, 2);
    assert.equal(reply.findReply(rows, 'promosi besar'), null, 'bukan kata utuh');
    assert.equal(reply.findReply([r(3, 'halo', 'contains')], 'shalom'), null);
    assert.equal(reply.findReply(rows, ''), null);
});

test('prioritas: exact, lalu diawali, lalu mengandung; yang lebih panjang dulu; nonaktif dilewati', () => {
    const rows = [r(1, 'bantuan', 'contains'), r(2, 'bantuan', 'exact'), r(3, 'minta bantuan', 'contains'), r(4, 'bantuan', 'starts_with')];
    assert.equal(reply.findReply(rows, 'bantuan')?.id, 2);
    assert.equal(reply.findReply(rows, 'bantuan dong')?.id, 4);
    assert.equal(reply.findReply(rows, 'tolong minta bantuan')?.id, 3);
    assert.equal(reply.findReply([r(5, 'halo', 'exact', { is_active: 0 })], 'halo'), null);
    assert.equal(reply.findReply([r(6, '', 'contains')], 'apa saja'), null, 'kata kunci kosong tidak cocok dengan semuanya');
});

test('keluhan tidak tertelan: tipe "mengandung" dilewati agar sampai ke AI', () => {
    const rows = [r(1, 'terima kasih', 'contains'), r(2, 'halo', 'exact')];
    assert.equal(reply.findReply(rows, 'terima kasih ya kak')?.id, 1);
    assert.equal(reply.findReply(rows, 'terima kasih tapi internet saya mati', { complaint: true }), null);
    assert.equal(reply.findReply(rows, 'halo', { complaint: true })?.id, 2, 'exact tetap jalan');
});

test('CRUD: duplikat ditolak, id tidak ada 404, hapus id tidak ada 404', async () => {
    const rows = [{ id: 1, keyword: 'halo' }];
    const id = require.resolve(path.join('../..', 'services/dbService.js'));
    require.cache[id] = { id, filename: id, loaded: true, exports: {
        dbAll: async () => rows,
        dbGet: async (sql, [rid]) => rows.find((x) => String(x.id) === String(rid)),
        dbRun: async (sql, params) => (/^DELETE/.test(sql) ? { changes: rows.some((x) => String(x.id) === String(params[0])) ? 1 : 0 } : { lastID: 9, changes: 1 })
    } };
    const router = require('../../routes/admin/botReplies');
    const handle = (method, p) => router.stack.find((l) => l.route && l.route.path === p && l.route.methods[method]).route.stack.at(-1).handle;
    const call = async (method, p, req) => { let out; await handle(method, p)({ body: {}, params: {}, ...req }, { status(c) { this.code = c; return this; }, json(j) { out = { code: this.code || 200, ...j }; } }); return out; };

    assert.equal((await call('post', '/api', { body: { keyword: ' HALO ', response_text: 'x' } })).code, 400);
    assert.equal((await call('post', '/api', { body: { keyword: ' ', response_text: 'x' } })).code, 400);
    assert.equal((await call('post', '/api', { body: { keyword: 'promo', response_text: 'x', match_type: 'contains' } })).success, true);
    assert.equal((await call('put', '/api/:id', { params: { id: '77' }, body: { keyword: 'baru', response_text: 'x' } })).code, 404);
    assert.equal((await call('put', '/api/:id', { params: { id: '1' }, body: { keyword: 'halo', response_text: 'y' } })).success, true, 'boleh simpan dirinya sendiri');
    assert.equal((await call('delete', '/api/:id', { params: { id: '77' } })).code, 404);
    assert.equal((await call('delete', '/api/:id', { params: { id: '1' } })).success, true);
});
