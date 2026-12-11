// Beranda pelanggan: ingatkan verifikasi email bila Email OTP aktif dan belum ada email terverifikasi.
(() => {
    const box = document.getElementById('emailReminder');
    if (!box) return;
    fetch('/customer/api/email', { headers: { Accept: 'application/json' } })
        .then((res) => res.json())
        .then((data) => { if (data.success && data.available && !data.verified) box.classList.remove('d-none'); })
        .catch(() => {});
})();
