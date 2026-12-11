const test = require('node:test');
const assert = require('node:assert');
const { qrisFor } = require('../../services/isolirQris');

const invoice = { id: 7, invoice_number: 'INV-7' };

function fake(row, delay = 0) {
    const billing = {
        created: 0,
        db: { get: (sql, params, done) => done(null, row) },
        async createOnlinePaymentWithMethod() {
            this.created += 1;
            await new Promise((resolve) => setTimeout(resolve, delay));
            return { gateway: 'tripay', payment_data: { qr_url: 'https://tripay.test/baru.png', amount: 150000, expired_time: Date.now() / 1000 + 3600 } };
        }
    };
    return billing;
}
const payable = async () => 150000;
const saved = (extra) => ({ amount: 150000, payment_data: JSON.stringify({ qr_url: 'https://tripay.test/lama.png', amount: 150000, expired_time: Date.now() / 1000 + 3600, ...extra }) });

test('transaksi yang masih berlaku dipakai lagi', async () => {
    const billing = fake(saved({}));
    const qris = await qrisFor(invoice, { billing, payable });
    assert.strictEqual(qris.url, 'https://tripay.test/lama.png');
    assert.strictEqual(billing.created, 0);
});

test('kedaluwarsa atau nominal berubah: dibuat baru, dibuka bersamaan tetap satu', async () => {
    const billing = fake(saved({ expired_time: Date.now() / 1000 - 10 }), 20);
    const [a, b] = await Promise.all([qrisFor(invoice, { billing, payable }), qrisFor(invoice, { billing, payable })]);
    assert.strictEqual(a.url, 'https://tripay.test/baru.png');
    assert.deepStrictEqual(a, b);
    assert.strictEqual(billing.created, 1);
    const changed = fake({ ...saved({}), amount: 100000 });
    await qrisFor(invoice, { billing: changed, payable });
    assert.strictEqual(changed.created, 1);
});

test('Tripay gagal atau lambat: halaman tetap jalan tanpa QR', async () => {
    const broken = fake(undefined);
    broken.createOnlinePaymentWithMethod = async () => { throw new Error('Tripay mati'); };
    assert.strictEqual(await qrisFor(invoice, { billing: broken, payable }), null);
    assert.strictEqual(await qrisFor({ ...invoice, id: 8 }, { billing: fake(undefined, 200), payable, timeoutMs: 20 }), null);
});
