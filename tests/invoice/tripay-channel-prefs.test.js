'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const settingsPath = require.resolve('../../config/settingsManager.js');
const real = require(settingsPath);

function withSettings(values, fn) {
    const store = { ...values };
    const fake = { ...real, getSetting: (k, d) => (k in store ? store[k] : d), setSetting: (k, v) => { store[k] = v; return true; } };
    require.cache[settingsPath].exports = fake;
    try { return fn(require('../../services/tripayChannelPrefs'), store); }
    finally { require.cache[settingsPath].exports = real; }
}

test('QuickPay memakai QRIS bawaan bila belum dipilih, dan channel pilihan bila ada', () => {
    withSettings({}, (p) => assert.equal(p.quickpayMethod(), 'QRIS'));
    withSettings({ tripay_quickpay_method: 'qrisc' }, (p) => assert.equal(p.quickpayMethod(), 'QRISC'));
    withSettings({ tripay_quickpay_method: 'QRIS\nX;rm' }, (p) => assert.equal(p.quickpayMethod(), 'QRIS'));
});

test('QRIS Custom tampil dengan nama merchant, bukan "QRIS (Customizable)"', () => {
    withSettings({ company_header: 'MediaTech Digital' }, (p) => {
        assert.equal(p.label('QRISC', 'QRIS (Customizable)'), 'MEDIATECH DIGITAL');
        assert.equal(p.label('QRIS', 'QRIS by ShopeePay'), 'QRIS by ShopeePay', 'channel lain tetap nama Tripay');
        const pd = p.relabel({ payment_method: 'QRISC', payment_name: 'QRIS (Customizable)', qr_url: 'x' });
        assert.equal(pd.payment_name, 'MEDIATECH DIGITAL');
        assert.equal(pd.qr_url, 'x');
    });
    withSettings({ company_header: 'MediaTech Digital', tripay_method_labels: { QRISC: 'QRIS MediaTech', QRIS: 'QRIS ShopeePay' } }, (p) => {
        assert.equal(p.label('QRISC', 'QRIS (Customizable)'), 'QRIS MediaTech');
        assert.equal(p.label('QRIS', 'QRIS by ShopeePay'), 'QRIS ShopeePay');
    });
});

test('simpan memvalidasi kode dan membersihkan label', () => {
    withSettings({}, (p, store) => {
        const out = p.save({ quickpay_method: 'qrisc', labels: { QRISC: '  <b>MEDIATECH</b>  DIGITAL ', BRIVA: '' } });
        assert.equal(out.quickpay_method, 'QRISC');
        assert.deepEqual(store.tripay_method_labels, { QRISC: 'bMEDIATECH/b DIGITAL' });
        assert.throws(() => p.save({ quickpay_method: 'QRIS;reboot' }), /tidak valid/);
        assert.throws(() => p.save({ labels: { 'BAD CODE!': 'x' } }), /tidak valid/);
        assert.throws(() => p.save({ labels: 'x' }), /tidak valid/);
        assert.equal(store.tripay_quickpay_method, 'QRISC', 'penyimpanan gagal tidak mengubah nilai');
    });
});

test('QuickPay, checkout pelanggan, dan daftar metode memakai preferensi channel', () => {
    const read = (f) => fs.readFileSync(path.join(__dirname, '../..', f), 'utf8');
    const qp = read('routes/quickPay.js');
    assert.match(qp, /tripayPrefs\.quickpayMethod\(\)/);
    assert.doesNotMatch(qp, /'tripay',\s*\n\s*'QRIS',/, 'kode QRIS tidak lagi ditulis mati');
    assert.match(qp, /sameMethod/);
    assert.match(read('routes/customerBilling.js'), /tripayChannelPrefs'\)\.relabel/);
    assert.match(read('config/paymentGateway.js'), /tripayChannelPrefs'\)\.label\(channel\.code, channel\.name\)/);
    const admin = read('routes/adminBilling.js');
    assert.ok(admin.indexOf("'/payment-settings/tripay-channels'") < admin.indexOf("'/payment-settings/:gateway'"), 'route khusus didaftarkan sebelum :gateway');
});
