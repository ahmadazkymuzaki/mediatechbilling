'use strict';

/**
 * Preferensi channel Tripay yang bukan rahasia (disimpan di settings.json):
 * - channel QRIS yang dipakai link QuickPay (/pay/direct/:invoice)
 * - nama tampilan per channel untuk pelanggan (mis. QRISC "QRIS (Customizable)" → "MEDIATECH DIGITAL")
 */

const KEY_METHOD = 'tripay_quickpay_method';
const KEY_LABELS = 'tripay_method_labels';
const DEFAULT_METHOD = 'QRIS';
const CODE_RE = /^[A-Z0-9_]{2,20}$/;
const MAX_LABEL = 40;

function settings() {
    return require('../config/settingsManager');
}

function cleanCode(v) {
    const c = String(v == null ? '' : v).trim().toUpperCase();
    return CODE_RE.test(c) ? c : null;
}

function cleanLabel(v) {
    const s = String(v == null ? '' : v).replace(/[<>"'`\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim();
    return s.slice(0, MAX_LABEL);
}

function quickpayMethod() {
    return cleanCode(settings().getSetting(KEY_METHOD, DEFAULT_METHOD)) || DEFAULT_METHOD;
}

/** Label tersimpan; channel QRIS custom (QRISC) tanpa label memakai nama perusahaan. */
function labels() {
    const raw = settings().getSetting(KEY_LABELS, {});
    const out = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [k, v] of Object.entries(raw)) {
            const code = cleanCode(k);
            const label = cleanLabel(v);
            if (code && label) out[code] = label;
        }
    }
    return out;
}

function defaultLabel(code) {
    if (code !== 'QRISC') return null;
    const company = cleanLabel(settings().getSetting('company_header', ''));
    return company ? company.toUpperCase() : null;
}

function label(code, fallback) {
    const c = cleanCode(code);
    if (c) {
        const own = labels()[c];
        if (own) return own;
        const def = defaultLabel(c);
        if (def) return def;
    }
    return fallback;
}

/** Salinan payment_data Tripay dengan payment_name diganti label tampilan. */
function relabel(paymentData) {
    if (!paymentData || typeof paymentData !== 'object') return paymentData;
    const code = paymentData.payment_method || paymentData.method;
    const name = label(code, paymentData.payment_name);
    return name === paymentData.payment_name ? paymentData : { ...paymentData, payment_name: name };
}

/**
 * Simpan preferensi. `patch` = { quickpay_method, labels: { CODE: 'Nama' } }.
 * Label kosong menghapus label channel itu. Melempar Error berpesan Indonesia bila tidak valid.
 */
function save(patch, set = settings().setSetting) {
    const body = patch || {};
    const out = {};
    if (body.quickpay_method !== undefined) {
        const code = cleanCode(body.quickpay_method);
        if (!code) throw new Error('Kode channel QuickPay tidak valid.');
        out.quickpay_method = code;
    }
    if (body.labels !== undefined) {
        if (!body.labels || typeof body.labels !== 'object' || Array.isArray(body.labels)) {
            throw new Error('Format nama tampilan tidak valid.');
        }
        const next = {};
        for (const [k, v] of Object.entries(body.labels)) {
            const code = cleanCode(k);
            if (!code) throw new Error(`Kode channel tidak valid: ${String(k).slice(0, 20)}`);
            const l = cleanLabel(v);
            if (l) next[code] = l;
        }
        if (Object.keys(next).length > 50) throw new Error('Terlalu banyak nama tampilan.');
        out.labels = next;
    }
    if (out.quickpay_method) set(KEY_METHOD, out.quickpay_method);
    if (out.labels) set(KEY_LABELS, out.labels);
    return { quickpay_method: quickpayMethod(), labels: labels() };
}

module.exports = { quickpayMethod, labels, label, relabel, save, cleanCode, DEFAULT_METHOD, KEY_METHOD, KEY_LABELS };
