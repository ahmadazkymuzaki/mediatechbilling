const { arrearsNoteEnabled } = require('../services/invoiceBalance');

const UNPAID_STATUS_SQL = "('unpaid', 'partially_paid', 'overdue', 'partially', 'partial')";

/**
 * Format angka menjadi nominal Rupiah tanpa desimal dengan pemisah ribuan titik.
 * Contoh: 165000 -> "165.000", 1500000 -> "1.500.000".
 */
function formatRupiahNumber(value) {
    const numeric = Number(value);
    const safeInt = Number.isFinite(numeric) ? Math.round(numeric) : 0;
    return safeInt.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

/**
 * Format tanggal ke format Indonesia (mis. "24 November 2026").
 */
function formatIndoDate(dateStr) {
    if (!dateStr || dateStr === '-') return '-';
    try {
        let d;
        if (typeof dateStr === 'string') {
            const cleanStr = dateStr.trim();
            if (/^\d{4}-\d{2}-\d{2}$/.test(cleanStr)) {
                const [y, m, dNum] = cleanStr.split('-').map(Number);
                d = new Date(y, m - 1, dNum);
            } else {
                d = new Date(cleanStr);
            }
        } else {
            d = new Date(dateStr);
        }
        if (isNaN(d.getTime())) return String(dateStr);
        return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
    } catch (_) {
        return String(dateStr);
    }
}

/**
 * Menormalkan nilai tagihan bulan berjalan, tunggakan, total kewajiban, dan link pembayaran
 * untuk seluruh kategori broadcast secara konsisten tanpa penghitungan ganda.
 */
function normalizeRecipientBillingAmounts(item, category, getQuickPayDirectLink) {
    // Catatan tunggakan nonaktif: pesan hanya memuat tagihan bulan itu (pelanggan terisolir tetap ditagih totalnya).
    const noteOff = !arrearsNoteEnabled();
    if (noteOff && category !== 'isolatedCustomers') item = { ...item, arrears_amount: 0, total_amount: null, arrears_invoice_number: null };
    const resolveLink = typeof getQuickPayDirectLink === 'function' ? getQuickPayDirectLink : () => '';

    if (category === 'isolatedCustomers') {
        const amount = Math.max(0, Math.round(Number(item.amount || 0)));
        const totalAmount = Math.max(0, Math.round(Number(item.total_amount || 0)));
        const arrearsAmount = noteOff ? 0 : Math.max(0, totalAmount - amount);
        const arrearsInvoiceNumber = (
            arrearsAmount > 0 &&
            item.oldest_unpaid_invoice_number &&
            item.oldest_unpaid_invoice_number !== item.invoice_number
        ) ? item.oldest_unpaid_invoice_number : null;

        return {
            ...item,
            amount,
            arrears_amount: arrearsAmount,
            total_amount: totalAmount,
            arrears_invoice_number: arrearsInvoiceNumber,
            payment_link: item.invoice_number ? resolveLink(item.invoice_number) : '',
            arrears_payment_link: arrearsInvoiceNumber ? resolveLink(arrearsInvoiceNumber) : ''
        };
    }

    const amount = Math.max(0, Math.round(Number(item.amount || 0)));
    const currentRemaining = Math.max(
        0,
        Math.round(Number(item.amount || 0) - Number(item.amount_paid || 0) - Number(item.discount || 0))
    );
    const arrearsAmount = Math.max(0, Math.round(Number(item.arrears_amount || 0)));
    const totalAmount = (item.total_amount !== undefined && item.total_amount !== null)
        ? Math.max(0, Math.round(Number(item.total_amount)))
        : (currentRemaining + arrearsAmount);

    return {
        ...item,
        amount,
        arrears_amount: arrearsAmount,
        total_amount: totalAmount,
        payment_link: item.invoice_number ? resolveLink(item.invoice_number) : '',
        arrears_payment_link: item.arrears_invoice_number ? resolveLink(item.arrears_invoice_number) : ''
    };
}

/**
 * Mengganti seluruh placeholder template pesan broadcast penagihan.
 * Mendukung format `{var}` maupun `{{var}}`.
 */
function renderBroadcastTemplate(templateText, recipient, options = {}) {
    const { companyName = 'MediaTech', customTime = null } = options;
    const rawTemplate = String(templateText || '');
    const customerName = recipient.customer_name || recipient.name || '';
    const amountVal = Math.max(0, Math.round(Number(recipient.amount || 0)));
    const arrearsVal = Math.max(0, Math.round(Number(recipient.arrears_amount || 0)));
    const totalAmountVal = (recipient.total_amount !== undefined && recipient.total_amount !== null)
        ? Math.max(0, Math.round(Number(recipient.total_amount)))
        : (amountVal + arrearsVal);

    const payLink = recipient.payment_link || '';
    const arrearsPayLink = recipient.arrears_payment_link || '';

    const replacements = {
        name: customerName,
        invoice_number: recipient.invoice_number || '-',
        amount: formatRupiahNumber(amountVal),
        arrears_amount: formatRupiahNumber(arrearsVal),
        total_amount: formatRupiahNumber(totalAmountVal),
        due_date: formatIndoDate(recipient.due_date),
        payment_link: payLink ? `\n\n🚀 *Bayar Instan (QRIS/Transfer):*\n${payLink}` : '',
        arrears_payment_link: arrearsPayLink ? `\n\n🔗 *Bayar Instan Tunggakan Bulan Lalu:*\n${arrearsPayLink}` : '',
        company_name: companyName
    };

    let message = rawTemplate;
    for (const [key, val] of Object.entries(replacements)) {
        const regex = new RegExp(`\\{\\{?${key}\\}?\\}`, 'g');
        message = message.replace(regex, () => val);
    }

    if (arrearsVal > 0) {
        if (
            !rawTemplate.includes('arrears_amount') &&
            !rawTemplate.includes('total_amount') &&
            !rawTemplate.includes('arrears_payment_link')
        ) {
            message += `\n\n📌 *CATATAN TUNGGAKAN BULAN LALU:*\nTerdapat tunggakan tagihan sebelumnya sebesar *Rp ${formatRupiahNumber(arrearsVal)}*${recipient.arrears_invoice_number ? ` (No. Invoice: *${recipient.arrears_invoice_number}*)` : ''}.`;
            if (arrearsPayLink) {
                message += `\n🔗 *Bayar Tunggakan Bulan Lalu:* ${arrearsPayLink}`;
            }
        }
    }

    if (customTime) {
        message += `\n_Waktu Ref: ${new Date(customTime).toLocaleString('id-ID')}_`;
    }

    return message;
}

module.exports = {
    UNPAID_STATUS_SQL,
    formatRupiahNumber,
    formatIndoDate,
    normalizeRecipientBillingAmounts,
    renderBroadcastTemplate
};
