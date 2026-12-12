const test = require('node:test');
const assert = require('node:assert');
const { withHeader } = require('../../utils/waHeader');
const self = require('../../services/customerSelfCommands');

test('header selalu dipisah satu baris kosong dari isi pesan', () => {
    assert.equal(withHeader('MEDIATECH DIGITAL', '💰 TAGIHAN'), 'MEDIATECH DIGITAL\n\n💰 TAGIHAN');
    assert.equal(withHeader('MEDIATECH DIGITAL\n\n', 'isi'), 'MEDIATECH DIGITAL\n\nisi', 'tidak jadi tiga baris kosong');
    assert.equal(withHeader('📱 SISTEM BILLING \n\n', 'isi'), '📱 SISTEM BILLING\n\nisi');
    assert.equal(withHeader('', 'isi'), 'isi');
});

test('perintah tagihan memuat link QuickPay tiap tagihan belum lunas', async () => {
    self.deps.billing = { getCustomerByWhatsAppLid: async () => null, getCustomerByPhone: async () => ({ id: 1, name: 'A', status: 'active' }) };
    self.deps.db = { dbAll: async () => [{ number: 'INV-202612-4503', amount: 1000, due_date: '2026-12-01' }] };
    self.deps.getSetting = () => '';
    self.deps.quickPayLink = (n) => `https://mediatechdigital.net/quickpay/direct/${n}`;
    const text = await self.reply('tagihan', { senderNumber: '0812' });
    assert.match(text, /INV-202612-4503 — Rp 1\.000/);
    assert.match(text, /Bayar online: https:\/\/mediatechdigital\.net\/quickpay\/direct\/INV-202612-4503/);
});

test('aturan AI: link pembayaran online didukung dan dikirim dari recent_invoices', () => {
    const src = require('node:fs').readFileSync(require.resolve('../../services/geminiAi.js'), 'utf8');
    assert.match(src, /payment_link/);
    assert.match(src, /jangan pernah bilang Quickpay tidak didukung/);
});
