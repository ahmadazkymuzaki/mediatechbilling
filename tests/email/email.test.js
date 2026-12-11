const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'em-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.EMAIL_SECRET_KEY = 'a'.repeat(64);

const stub = (rel, exports) => { const file = require.resolve(rel); require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
const events = [];
stub('../../services/auditService', { logSecurityEvent: async (req, event, role, id, details) => events.push({ event, role, id, details }) });

const { dbGet, dbRun, dbAll } = require('../../services/dbService');
const settings = require('../../services/email/settings');
const sender = require('../../services/email/sender');
const otp = require('../../services/email/otp');

// SMTP tiruan: tidak ada koneksi keluar.
let outbox = [];
let failWith = null;
let lastOptions = null;
sender.setTransportFactory((options) => {
    lastOptions = options;
    return {
        sendMail: async (m) => { if (failWith) throw Object.assign(new Error('x'), failWith); outbox.push(m); return {}; },
        verify: async () => { if (failWith) throw Object.assign(new Error('x'), failWith); return true; },
    };
});

const codeIn = (mail) => /\n(\d{6,8})\n/.exec(mail.text)[1];
const login = (accountId, extra = {}) => otp.emailCode({ template: 'otp_login', purpose: 'login', role: 'customer', accountId, email: 'budi@contoh.test', ip: '10.0.0.1', ...extra });
const check = (accountId, code) => otp.verify({ purpose: 'login', role: 'customer', accountId, code });
const age = (accountId, ms) => dbRun('UPDATE email_otps SET created_at = created_at - ?, expires_at = expires_at - ? WHERE account_id = ?', [ms, ms, String(accountId)]);

test.before(async () => {
    await settings.save({
        smtp: { enabled: true, host: 'smtp.titan.email', port: 465, security: 'ssl', user: 'otp@contoh.test', password: 'rahasia-mailbox', senderEmail: 'otp@contoh.test', senderName: 'MediaTech Digital' },
        otp: { enabled: true, portals: { customer: true } },
    });
});

test('password SMTP terenkripsi di database dan tidak keluar ke browser', async () => {
    const raw = (await dbGet('SELECT data FROM email_settings WHERE id = 1')).data;
    assert.ok(!raw.includes('rahasia-mailbox'));
    const view = settings.publicView(await settings.get());
    assert.strictEqual(view.smtp.hasPassword, true);
    assert.ok(!JSON.stringify(view).includes('rahasia-mailbox') && !JSON.stringify(view).includes('passwordEnc'));
    await settings.save({ smtp: { ...view.smtp, password: '' } }); // simpan ulang tanpa mengisi password
    assert.strictEqual(settings.password(await settings.get()), 'rahasia-mailbox');
});

test('ganti kunci enkripsi: password lama tetap terbaca lewat EMAIL_SECRET_KEY_OLD', async () => {
    process.env.EMAIL_SECRET_KEY_OLD = process.env.EMAIL_SECRET_KEY;
    process.env.EMAIL_SECRET_KEY = 'b'.repeat(64);
    assert.strictEqual(settings.password(await settings.get()), 'rahasia-mailbox');
    process.env.EMAIL_SECRET_KEY = process.env.EMAIL_SECRET_KEY_OLD;
    delete process.env.EMAIL_SECRET_KEY_OLD;
});

test('kode: terkirim, hanya hash tersimpan, sekali pakai', async () => {
    assert.strictEqual((await login(1)).ok, true);
    assert.strictEqual(lastOptions.secure, true);
    const code = codeIn(outbox.at(-1));
    assert.match(code, /^\d{6}$/);
    assert.ok(!JSON.stringify(await dbGet('SELECT * FROM email_otps WHERE account_id = ?', ['1'])).includes(code));
    assert.ok(outbox.at(-1).html.includes(code) && outbox.at(-1).html.includes('MediaTech Digital'));
    assert.strictEqual((await check(1, code)).ok, true);
    assert.strictEqual((await check(1, code)).ok, false);
    assert.ok(!events.some((e) => String(e.details).includes(code)));
});

test('klik ganda dan refresh tidak mengirim ulang; setelah jeda, kode lama hangus', async () => {
    const before = outbox.length;
    await Promise.all([login(2), login(2)]);
    await login(2);
    assert.strictEqual(outbox.length, before + 1);
    const first = codeIn(outbox.at(-1));
    await age(2, 61 * 1000);
    await login(2);
    assert.strictEqual(outbox.length, before + 2);
    const second = codeIn(outbox.at(-1));
    if (first !== second) assert.strictEqual((await check(2, first)).ok, false);
    assert.strictEqual((await check(2, second)).ok, true);
});

test('lima kali salah: kode dikunci walau kemudian benar', async () => {
    await login(3);
    const code = codeIn(outbox.at(-1));
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) assert.strictEqual((await check(3, wrong)).ok, false);
    assert.strictEqual((await check(3, code)).ok, false);
    assert.ok(events.some((e) => e.event === 'EMAIL_OTP_LOCKED'));
});

test('kedaluwarsa ditolak', async () => {
    await login(4);
    const code = codeIn(outbox.at(-1));
    await age(4, 6 * 60 * 1000);
    assert.strictEqual((await check(4, code)).ok, false);
});

test('gagal kirim tidak dianggap terkirim, alasannya aman', async () => {
    failWith = { code: 'EAUTH' };
    const r = await login(5);
    assert.deepStrictEqual([r.ok, r.reason], [false, 'delivery']);
    assert.match(r.error, /Autentikasi SMTP/);
    assert.strictEqual((await dbGet("SELECT status FROM email_otps WHERE account_id = '5'")).status, 'failed');
    assert.strictEqual((await sender.testConnection()).ok, false);
    assert.ok(!JSON.stringify(await sender.recent()).includes('budi@'));
    failWith = null;
    assert.strictEqual((await login(5)).ok, true); // kegagalan tidak memasang jeda
});

test('batas per akun per jam; akun lain di IP yang sama tidak ikut terblokir', async () => {
    for (let i = 0; i < 5; i++) { await login(6); await age(6, 61 * 1000); }
    assert.strictEqual((await login(6)).reason, 'limit');
    assert.strictEqual((await login(7)).ok, true);
});

test('STARTTLS wajib terenkripsi; SMTP dimatikan berarti Email OTP tidak tersedia', async () => {
    const s = await settings.get();
    await settings.save({ smtp: { ...s.smtp, port: 587, security: 'starttls' } });
    await sender.testConnection();
    assert.deepStrictEqual([lastOptions.secure, lastOptions.requireTLS], [false, true]);
    // nodemailer menghitung masa menunggu salam di dalam connectionTimeout.
    assert.ok(lastOptions.connectionTimeout > lastOptions.greetingTimeout && lastOptions.greetingTimeout >= 30000);
    assert.strictEqual(await otp.available('customer'), true);
    assert.strictEqual(await otp.available('admin'), false);
    await settings.save({ smtp: { ...(await settings.get()).smtp, enabled: false } });
    assert.strictEqual(await otp.available('customer'), false);
});

test('host SMTP diganti tanpa mengisi ulang password ditolak', async () => {
    const s = await settings.get();
    await assert.rejects(settings.save({ smtp: { ...s.smtp, host: 'smtp.lain.test' } }), { status: 400 });
    assert.strictEqual((await settings.get()).smtp.host, 'smtp.titan.email');
});

test('template tanpa {code} ditolak; email tidak sah ditolak', async () => {
    await assert.rejects(settings.save({ templates: { otp_login: { subject: 'x', body: 'tanpa kode' } } }), { status: 400 });
    await assert.rejects(settings.save({ smtp: { senderEmail: 'a@b.com\r\nBcc: x@y.com' } }), { status: 400 });
});

test('email terverifikasi tersimpan per peran dan bisa diganti', async () => {
    await otp.setVerified('customer', 9, 'lama@contoh.test', '62800');
    await otp.setVerified('customer', 9, 'baru@contoh.test', '62800');
    assert.strictEqual((await otp.getVerified('customer', 9)).email, 'baru@contoh.test');
    assert.strictEqual(await otp.getVerified('technician', 9), undefined);
    assert.ok(events.some((e) => e.event === 'EMAIL_CHANGED' && !e.details.includes('baru@')));
});

test('latar belakang: tidak menunggu server email; kode lama tidak hidup lagi; gagal tidak memasang jeda', async () => {
    const pending = [];
    const slow = (accountId) => otp.issue({ purpose: 'login', role: 'customer', accountId, target: 'x@contoh.test', background: true,
        deliver: (code) => new Promise((done) => pending.push({ code, done })) });
    const status = async (accountId) => (await dbAll('SELECT status FROM email_otps WHERE account_id = ? ORDER BY id', [String(accountId)])).map((r) => r.status);
    const until = async (cond) => { for (let i = 0; i < 200 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 5)); };

    assert.strictEqual((await slow(20)).queued, true); // kembali walau pengiriman belum selesai
    await until(() => pending.length === 1);
    assert.strictEqual((await slow(20)).reused, true); // klik ulang tidak mengirim lagi
    assert.strictEqual((await check(20, pending[0].code)).ok, false);

    await age(20, 61 * 1000);
    await slow(20);
    await until(() => pending.length === 2);
    pending[1].done({ ok: true });
    pending[0].done({ ok: true }); // pengiriman lama selesai belakangan
    await until(async () => (await status(20)).includes('sent'));
    await new Promise((r) => setTimeout(r, 50));
    assert.deepStrictEqual(await status(20), ['replaced', 'sent']);
    assert.strictEqual((await check(20, pending[1].code)).ok, true);

    await slow(21);
    await until(() => pending.length === 3);
    pending[2].done({ ok: false, error: 'x' });
    await until(async () => (await status(21))[0] === 'failed');
    assert.strictEqual((await slow(21)).queued, true);
    await until(() => pending.length === 4);
    pending[3].done({ ok: true });
    await until(async () => (await status(21)).includes('sent'));
});
