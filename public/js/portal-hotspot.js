// Kartu voucher hotspot gratis di dasbor pelanggan.
(() => {
    const $ = (id) => document.getElementById(id);
    const card = $('freeVoucherCard');
    if (!card) return;
    const button = $('freeVoucherButton');
    const info = $('freeVoucherInfo');

    function show(voucher, eligible) {
        card.classList.remove('d-none');
        $('freeVoucherResult').classList.toggle('d-none', !voucher);
        button.classList.toggle('d-none', !eligible);
        button.textContent = voucher ? 'Pasang ulang' : 'Buat voucher';
        if (voucher) {
            $('freeVoucherUser').textContent = voucher.username;
            $('freeVoucherPass').textContent = voucher.password;
        }
        info.textContent = !eligible
            ? 'Voucher nonaktif karena langganan tidak aktif. Aktif kembali setelah tagihan dilunasi.'
            : voucher ? 'Login di hotspot dengan data berikut. Berlaku selama Anda berlangganan.'
                : '1 voucher gratis selama Anda berlangganan.';
    }

    async function request(url, options) {
        const response = await fetch(url, { headers: { Accept: 'application/json' }, ...options });
        const body = await response.json().catch(() => ({}));
        if (!response.ok || !body.success) throw new Error(body.message || 'Terjadi kesalahan. Coba lagi.');
        return body;
    }

    button.addEventListener('click', async () => {
        button.disabled = true;
        info.textContent = 'Memasang voucher di hotspot…';
        try {
            const body = await request('/customer/api/hotspot-voucher', { method: 'POST' });
            show(body.voucher, true);
        } catch (e) {
            info.textContent = e.message;
        } finally {
            button.disabled = false;
        }
    });

    // Kartu tetap tersembunyi bila fitur belum diaktifkan admin atau data gagal diambil.
    request('/customer/api/hotspot-voucher')
        .then((body) => { if (body.available) show(body.voucher, body.eligible); })
        .catch(() => {});
})();
