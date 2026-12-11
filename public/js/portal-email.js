// Verifikasi email akun pelanggan: kode WhatsApp (pemilik nomor) + kode di email baru.
(() => {
    const $ = (id) => document.getElementById(id);
    if (!$('emailCard')) return;
    const note = (text, bad) => { $('emailNote').textContent = text; $('emailNote').className = 'small mt-2 ' + (bad ? 'text-danger' : 'text-success'); };
    const current = (email) => {
        $('emailCurrent').textContent = email
            ? `Terverifikasi: ${email}. Alamat lama tetap dipakai sampai yang baru terverifikasi.`
            : 'Belum ada email terverifikasi, jadi Email OTP belum bisa dipakai.';
    };
    async function call(url, body) {
        const res = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) } : { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.message || 'Terjadi kesalahan. Coba lagi.');
        return data;
    }
    const act = (button, task) => $(button).addEventListener('click', async () => {
        $(button).disabled = true;
        note('Memproses…');
        try { await task(); } catch (e) { note(e.message, true); }
        $(button).disabled = false;
    });
    act('emailRequest', async () => {
        const data = await call('/customer/api/email/request', { email: $('emailNew').value.trim() });
        $('emailStep2').classList.remove('d-none');
        note(data.message);
    });
    act('emailConfirm', async () => {
        const data = await call('/customer/api/email/confirm', { email: $('emailNew').value.trim(), code: $('emailCode').value, waCode: $('emailWaCode').value });
        current(data.verified);
        $('emailStep2').classList.add('d-none');
        $('emailNew').value = $('emailCode').value = $('emailWaCode').value = '';
        note(data.message);
    });
    // Kartu hanya tampil bila Email OTP pelanggan sudah diaktifkan admin.
    call('/customer/api/email').then((data) => {
        if (!data.available) return;
        current(data.verified);
        $('emailCard').classList.remove('d-none');
        // Datang dari pengingat di beranda: kartunya baru ada setelah data dimuat.
        if (location.hash === '#emailCard') $('emailCard').scrollIntoView({ block: 'center' });
    }).catch(() => {});
})();
