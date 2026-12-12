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

module.exports = { sourceOf, PORTAL };
