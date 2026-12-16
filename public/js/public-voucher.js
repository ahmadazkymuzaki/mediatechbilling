/* Pembelian voucher: dipakai section #voucher di landing page dan halaman /voucher */
(function () {
if (!document.getElementById('checkout')) return; // katalog gagal dimuat
let selectedPackage = null;
let selectedPackagePrice = 0;

const catalog = document.getElementById('catalog');
const checkout = document.getElementById('checkout');
let lastButton = null;

document.addEventListener('click', function(e) {
    const button = e.target.closest('.btn-purchase');
    if (!button) return;
    lastButton = button;
    selectPackage(button.dataset);
});

function selectPackage(data) {
    selectedPackagePrice = parseInt(data.packagePrice);
    selectedPackage = { id: data.packageId, name: data.packageName, price: selectedPackagePrice };

    document.getElementById('summaryName').textContent = data.packageName;
    document.getElementById('summaryDuration').textContent = data.packageDuration;
    document.getElementById('summaryPrice').textContent = rupiah(selectedPackagePrice);
    document.getElementById('packageId').value = data.packageId;
    document.getElementById('quantity').value = '1';

    clearPaymentSelection();
    document.getElementById('paymentError').hidden = true;
    updateTotalLabel(1);
    loadPaymentMethods();

    history.pushState({ checkout: data.packageId }, '', '#voucher');
    showCheckout(true);
}

// Checkout adalah halaman penuh; tombol back browser kembali ke daftar paket
function showCheckout(visible) {
    catalog.hidden = visible;
    checkout.hidden = !visible;
    // Di landing page hanya section voucher yang berganti isi
    const section = document.getElementById('voucher');
    if (section) section.scrollIntoView({ behavior: 'instant' });
    else window.scrollTo({ top: 0, behavior: 'instant' });
    if (visible) {
        document.getElementById('checkoutTitle').focus({ preventScroll: true });
        if (window.MTBPhone) window.MTBPhone.syncPadding(document.getElementById('customerPhone'));
    } else if (lastButton) {
        lastButton.focus({ preventScroll: true });
    }
}

// popstate juga terpicu oleh klik menu (#kontak dll.), jadi hanya bertindak bila tampilan benar-benar berubah
window.addEventListener('popstate', () => {
    const visible = Boolean(history.state && history.state.checkout) && Boolean(selectedPackage);
    if (visible === !checkout.hidden) return;
    if (visible || location.hash === '#voucher' || !location.hash) return showCheckout(visible);
    catalog.hidden = false;
    checkout.hidden = true;
    document.querySelector(location.hash)?.scrollIntoView({ behavior: 'instant' });
});
document.getElementById('backButton').addEventListener('click', () => history.back());
// Setelah muat ulang tidak ada paket terpilih, jadi mulai lagi dari daftar paket
if (history.state && history.state.checkout) history.replaceState(null, '', location.href);

// Update Total Label when quantity changes
document.getElementById('quantity').addEventListener('change', function() {
    updateTotalLabel(this.value);
    // Re-render payment methods to check min amount
    const methods = window.currentPaymentMethods;
    if(methods) displayPaymentMethods(methods);
});

const rupiah = value => `Rp ${Math.round(value).toLocaleString('id-ID')}`;

// Biaya admin hanya perkiraan; angka final ditentukan gateway pembayaran
function adminFee(method, amount) {
    if (!method) return null;
    if (method.fee_detail) return method.fee_detail.flat + amount * method.fee_detail.percent / 100;
    return method.fee_customer === 'Gratis' ? 0 : null;
}

function feeText(method, amount) {
    const fee = adminFee(method, amount);
    if (fee === null) return 'Dihitung saat bayar';
    return fee > 0 ? `± ${rupiah(fee)}` : 'Gratis';
}

function updateTotalLabel(qty) {
    const subtotal = selectedPackagePrice * qty;
    const chosen = document.getElementById('selectedMethod').value;
    const method = (window.currentPaymentMethods || []).find(m => m.method === chosen);
    const fee = adminFee(method, subtotal);

    document.getElementById('subtotalName').textContent = `${qty} voucher × ${rupiah(selectedPackagePrice)}`;
    document.getElementById('subtotalLabel').textContent = rupiah(subtotal);
    document.getElementById('feeLabel').textContent = method ? feeText(method, subtotal) : '-';
    document.getElementById('totalPriceLabel').textContent = rupiah(subtotal + (fee || 0));
}

// Load payment methods
async function loadPaymentMethods() {
    const container = document.getElementById('payment-methods-container');
    const errorDiv = document.getElementById('paymentError');
    errorDiv.hidden = true;
    container.innerHTML = '<p class="pv-muted">Memuat metode pembayaran...</p>';

    try {
        const response = await fetch('/voucher/api/payment-methods');
        const result = await response.json();

        if (result.success) {
            window.currentPaymentMethods = result.methods; // Cache for re-render
            displayPaymentMethods(result.methods);
        } else {
            showPaymentMethodsError(result.message || 'Gagal memuat metode pembayaran');
        }
    } catch (error) {
        console.error('Error loading payment methods:', error);
        showPaymentMethodsError('Terjadi kesalahan saat memuat metode pembayaran');
    }
}

function clearPaymentSelection() {
    document.getElementById('selectedGateway').value = '';
    document.getElementById('selectedMethod').value = '';
    document.getElementById('submitBtn').disabled = true;
}

// Metode yang bisa dipakai ditampilkan sebagai pilihan; yang di luar batas
// nominal cukup diringkas di bawahnya
function displayPaymentMethods(methods) {
    const container = document.getElementById('payment-methods-container');

    if (methods.length === 0) {
        clearPaymentSelection();
        container.innerHTML = '<p class="pv-alert is-warning">Tidak ada metode pembayaran tersedia.</p>';
        return;
    }

    const total = selectedPackagePrice * document.getElementById('quantity').value;
    const tooLow = m => (m.minimum_amount || 0) > 0 && total < m.minimum_amount;
    const tooHigh = m => (m.maximum_amount || 0) > 0 && total > m.maximum_amount;
    const available = methods.filter(m => !tooLow(m) && !tooHigh(m));
    const locked = methods.filter(tooLow);
    if (!available.some(m => m.method === document.getElementById('selectedMethod').value)) clearPaymentSelection();
    const chosen = document.getElementById('selectedMethod').value;

    let html = '<div class="pv-methods" role="group" aria-label="Metode pembayaran">';
    available.forEach(method => {
        const logo = method.logo_url
            ? `<img src="${escapeHtml(method.logo_url)}" alt="" loading="lazy">`
            : '';
        html += `
            <button type="button" class="pv-method ${method.method === chosen ? 'active' : ''}" aria-pressed="${method.method === chosen}"
                    data-gateway="${escapeHtml(method.gateway)}" data-method="${escapeHtml(method.method)}">
                ${logo}
                <span>
                    <strong>${escapeHtml(method.name)}</strong>
                    <small>Biaya admin: ${feeText(method, total)}</small>
                </span>
            </button>
        `;
    });
    html += '</div>';

    if (locked.length) {
        const min = Math.min(...locked.map(m => m.minimum_amount));
        html += `<p class="pv-help">Tersedia untuk total mulai ${rupiah(min)}: ${locked.map(m => escapeHtml(m.name)).join(', ')}.</p>`;
    }
    container.innerHTML = html;
    updateTotalLabel(document.getElementById('quantity').value);
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

document.getElementById('payment-methods-container').addEventListener('click', function(e) {
    const btn = e.target.closest('.pv-method');
    if (btn) selectPayment(btn, btn.dataset.gateway, btn.dataset.method);
});

function selectPayment(btn, gateway, method) {
    document.querySelectorAll('.pv-method').forEach(b => { b.classList.remove('active'); b.setAttribute('aria-pressed', 'false'); });
    btn.classList.add('active');
    btn.setAttribute('aria-pressed', 'true');

    document.getElementById('selectedGateway').value = gateway;
    document.getElementById('selectedMethod').value = method;
    document.getElementById('submitBtn').disabled = isSubmitting;
    updateTotalLabel(document.getElementById('quantity').value);
}

function showPaymentMethodsError(message) {
    const container = document.getElementById('payment-methods-container');
    container.innerHTML = `
        <p class="pv-alert is-danger">${escapeHtml(message)}</p>
        <button class="mt-btn mt-btn--outline mt-btn--sm" type="button" data-action="retry-payment-methods">Coba Lagi</button>
    `;
    const retryBtn = container.querySelector('[data-action="retry-payment-methods"]');
    if (retryBtn) retryBtn.addEventListener('click', loadPaymentMethods);
}

let isSubmitting = false;

function setSubmitting(value) {
    isSubmitting = value;
    const submitBtn = document.getElementById('submitBtn');
    document.getElementById('submitText').textContent = value ? 'Menyiapkan pembayaran...' : 'Bayar Sekarang';
    submitBtn.disabled = value || !document.getElementById('selectedMethod').value;
}

// Kembali dari halaman pembayaran (tombol back) tidak boleh menyisakan tombol terkunci
window.addEventListener('pageshow', e => { if (e.persisted) setSubmitting(false); });

document.getElementById('purchaseForm').addEventListener('submit', async function(e) {
    e.preventDefault();
    if (isSubmitting || !document.getElementById('selectedMethod').value) return;

    const errorDiv = document.getElementById('paymentError');
    errorDiv.hidden = true;
    const formData = new FormData(this);
    setSubmitting(true);

    try {
        const response = await fetch('/voucher/purchase', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                packageId: formData.get('packageId'),
                customerName: formData.get('customerName'),
                customerPhone: formData.get('customerPhone'),
                quantity: formData.get('quantity'),
                gateway: formData.get('selectedGateway'),
                method: formData.get('selectedMethod')
            })
        });

        const result = await response.json().catch(() => ({}));

        if (result.success && result.data && result.data.paymentUrl) {
            localStorage.setItem('lastVoucherPurchase', JSON.stringify({
                packageId: formData.get('packageId'),
                customerName: formData.get('customerName'),
                purchaseId: result.data.purchaseId,
                timestamp: new Date().toISOString()
            }));
            window.location.href = result.data.paymentUrl;
            return; // tombol tetap terkunci selama berpindah halaman
        }

        // Pesan 4xx dibuat untuk pembeli; detail error server tidak ditampilkan
        throw new Error(response.status >= 400 && response.status < 500 && result.message
            ? result.message
            : 'Pembayaran belum bisa dibuat. Coba lagi, atau pilih metode pembayaran lain.');
    } catch (error) {
        console.warn('Purchase error:', error.message);
        errorDiv.textContent = error instanceof TypeError
            ? 'Koneksi terputus. Periksa internet Anda lalu coba lagi.'
            : error.message;
        errorDiv.hidden = false;
        setSubmitting(false);
    }
});

// Format Phone (delegated to MTBPhone when active)
document.getElementById('customerPhone').addEventListener('input', function(e) {
    if (window.MTBPhone && window.MTBPhone.getInstance(this)) return;
    let val = e.target.value;
    e.target.value = val.replace(/(?!^\+)[^\d]/g, '');
});

// Dibuka langsung di /#voucher: loncat ke section tanpa animasi, kecuali pengunjung sudah menggulir sendiri
const openedAtVoucher = location.hash === '#voucher' && Boolean(document.getElementById('voucher'));
let userScrolled = false;
['wheel', 'touchstart', 'keydown'].forEach(type => window.addEventListener(type, () => { userScrolled = true; }, { once: true, passive: true }));
function jumpToVoucher() {
    if (!openedAtVoucher || userScrolled) return;
    document.getElementById('voucher').scrollIntoView({ behavior: 'instant' });
    window.dispatchEvent(new Event('scroll')); // segarkan penanda menu aktif
}
jumpToVoucher(); // script defer: DOM sudah siap
window.addEventListener('load', jumpToVoucher);

// dipakai tombol "Coba Lagi"
window.loadPaymentMethods = loadPaymentMethods;
})();
