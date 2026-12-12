/**
 * Asal bukti pembayaran, dibaca dari awalan nama file bukti:
 *   wa-x-...  WhatsApp, nomor pengirim tidak terdaftar (dicocokkan lewat nomor invoice)
 *   wa-<id>-  WhatsApp, pelanggan terdaftar (services/paymentProof.js)
 *   proof-... unggahan lewat halaman QuickPay (web)
 */
function sourceOf(filename) {
    const name = String(filename || '');
    if (/^wa-x-/.test(name)) return { key: 'wa_unknown', label: 'WhatsApp (nomor tidak terdaftar)', icon: 'whatsapp', cls: 'bg-warning-subtle text-warning-emphasis border-warning' };
    if (/^wa-/.test(name)) return { key: 'wa', label: 'WhatsApp', icon: 'whatsapp', cls: 'bg-success-subtle text-success-emphasis border-success' };
    if (/^proof-/.test(name)) return { key: 'quickpay', label: 'QuickPay (web)', icon: 'globe', cls: 'bg-primary-subtle text-primary-emphasis border-primary' };
    return { key: 'web', label: 'Web', icon: 'globe', cls: 'bg-primary-subtle text-primary-emphasis border-primary' };
}

const PORTAL = { key: 'portal', label: 'Portal Pelanggan', icon: 'person-circle', cls: 'bg-info-subtle text-info-emphasis border-info' };

/**
 * Bukti dari WhatsApp / QuickPay disimpan di private_uploads/payments, sedangkan riwayat pembayaran
 * (invoice-detail) membaca private_uploads/payment-proofs. Saat tagihan disetujui, salin berkasnya ke folder
 * riwayat dengan nama baru agar tampil di kolom "Bukti". Berkas asli tidak diubah. Mengembalikan nama berkas
 * baru, atau null bila tidak ada / tidak aman / gagal (persetujuan pembayaran tidak boleh gagal karenanya).
 */
function adoptProof(filename, { srcDir, destDir } = {}) {
    const fs = require('fs');
    const path = require('path');
    const crypto = require('crypto');
    const name = String(filename || '');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/.test(name) || name.includes('..')) return null;
    const from = path.join(srcDir || path.join(__dirname, '../private_uploads/payments'), name);
    const dir = destDir || path.join(__dirname, '../private_uploads/payment-proofs');
    try {
        if (!fs.statSync(from).isFile()) return null;
        fs.mkdirSync(dir, { recursive: true });
        const ext = path.extname(name).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.jpg';
        const out = `proof-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
        fs.copyFileSync(from, path.join(dir, out), fs.constants.COPYFILE_EXCL);
        return out;
    } catch (_) {
        return null;
    }
}

module.exports = { sourceOf, PORTAL, adoptProof };
