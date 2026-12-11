/* Portal pelanggan: ganti WiFi dan restart modem. Form selalu tampil; bila belum bisa dipakai, alasannya ditulis. */
(function () {
    const box = document.getElementById('modemControl');
    if (!box) return;
    const el = (tag, props = {}, ...kids) => {
        const node = Object.assign(document.createElement(tag), props);
        node.append(...kids.filter(Boolean));
        return node;
    };
    const field = (label, input, hint) => el('div', { className: 'mb-2' },
        el('label', { className: 'form-label small mb-1', htmlFor: input.id, textContent: label }), input,
        hint ? el('div', { className: 'form-text', textContent: hint }) : null);
    const call = async (url, body) => {
        const res = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) } : { headers: { Accept: 'application/json' } })
            .catch(() => { throw new Error('Tidak bisa menghubungi server. Periksa koneksi lalu coba lagi.'); });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.message || 'Permintaan gagal. Coba lagi.');
        return data;
    };

    // layar tunggu selama perintah dikirim: halaman tidak boleh dimuat ulang sebelum ACS Lite menerimanya
    const warnLeave = (e) => { e.preventDefault(); e.returnValue = ''; };
    async function waiting(title, task) {
        const icon = el('div', { className: 'spinner-border text-primary mb-3' });
        const heading = el('div', { className: 'fw-bold mb-1', textContent: title });
        const note = el('div', { className: 'small text-muted', textContent: 'Mohon tunggu, jangan tutup atau muat ulang halaman ini.' });
        const overlay = el('div', { className: 'wifi-progress-overlay', role: 'alertdialog' },
            el('div', { className: 'wifi-progress-card' }, icon, heading, note));
        overlay.setAttribute('aria-live', 'assertive');
        document.body.append(overlay);
        document.documentElement.style.overscrollBehavior = 'none'; // tarik-untuk-memuat-ulang di HP
        window.addEventListener('beforeunload', warnLeave);
        const pause = (ms) => new Promise((r) => setTimeout(r, ms));
        try {
            const [result] = await Promise.all([task(), pause(1200)]);
            icon.className = 'bi bi-check-circle-fill text-success fs-1 d-block mb-2';
            heading.textContent = 'Berhasil dikirim';
            note.textContent = result.message;
            await pause(2000);
            return result;
        } finally {
            window.removeEventListener('beforeunload', warnLeave);
            document.documentElement.style.overscrollBehavior = '';
            overlay.remove();
        }
    }

    function render(devices, blocked) {
        const device = el('select', { id: 'mcDevice', className: 'form-select' }, ...devices.map((d) => el('option', { value: d.sn, textContent: `${d.model || d.sn} (${d.online ? 'online' : 'offline'})` })));
        const ssid = el('input', { id: 'mcSsid', className: 'form-control', maxLength: 32, autocomplete: 'off' });
        const password = el('input', { id: 'mcPass', className: 'form-control', type: 'password', maxLength: 63, autocomplete: 'new-password' });
        const code = el('input', { id: 'mcCode', className: 'form-control', inputMode: 'numeric', maxLength: 6, autocomplete: 'one-time-code' });
        const status = el('div', { className: 'd-none', role: 'status' });
        // pesan harus langsung terlihat, juga di layar HP yang tertutup menu bawah
        const say = (text, bad) => {
            status.textContent = text;
            status.className = 'alert mt-3 mb-0 py-2 ' + (bad ? 'alert-danger' : 'alert-success');
            status.scrollIntoView({ block: 'nearest' });
            status.style.scrollMarginBottom = '90px';
        };
        const needCode = () => {
            if (/^\d{6}$/.test(code.value.trim())) return false;
            say('Tekan "Kirim kode", lalu isi 6 angka dari WhatsApp di kolom Kode WhatsApp.', true);
            code.focus({ preventScroll: true });
            return true;
        };
        const showCurrent = () => { const d = devices.find((x) => x.sn === device.value); ssid.value = (d && d.ssid) || ''; };
        device.addEventListener('change', showCurrent);

        const button = (text, icon, className, onClick) => {
            const b = el('button', { type: 'button', className: 'btn ' + className },
                el('i', { className: `bi bi-${icon} me-2`, ariaHidden: 'true' }), text);
            b.addEventListener('click', async () => {
                b.disabled = true;
                b.setAttribute('aria-busy', 'true');
                const spinner = el('span', { className: 'spinner-border spinner-border-sm me-2' });
                b.prepend(spinner);
                try { await onClick(); } catch (e) { say(e.message, true); }
                spinner.remove();
                b.removeAttribute('aria-busy');
                b.disabled = false;
            });
            return b;
        };
        const send = button('Kirim kode', 'whatsapp', 'btn-outline-secondary text-nowrap', async () => {
            say((await call('/customer/api/modem/code', {})).message);
            code.focus();
        });
        const save = button('Simpan Wi-Fi', 'check2-circle', 'btn-primary w-100', async () => {
            if (password.value && password.value.length < 8) return say('Password minimal 8 karakter.', true);
            if (needCode()) return;
            const r = await waiting('Mengirim pengaturan Wi-Fi ke modem…', () => call('/customer/api/modem/wifi', { sn: device.value, ssid: ssid.value, password: password.value, code: code.value }));
            password.value = ''; code.value = '';
            say(r.message);
            // muat ulang agar nama Wi-Fi di kartu perangkat ikut berubah
            const current = devices.find((x) => x.sn === device.value);
            if (ssid.value && current && ssid.value !== current.ssid) location.assign(location.pathname + '?view=modem');
        });
        // konfirmasi di dalam halaman: dialog confirm() bisa diblokir browser sehingga tombol terlihat mati
        let armed = 0;
        const reboot = button('Restart modem', 'arrow-clockwise', 'btn-outline-danger w-100 h-100', async () => {
            if (needCode()) return;
            if (Date.now() - armed > 10000) {
                armed = Date.now();
                return say('Internet akan terputus beberapa menit. Tekan "Restart modem" sekali lagi untuk melanjutkan.', true);
            }
            armed = 0;
            const r = await waiting('Mengirim perintah restart ke modem…', () => call('/customer/api/modem/reboot', { sn: device.value, code: code.value }));
            code.value = '';
            say(r.message);
        });

        const secrets = el('div', { className: 'small mt-2' });
        const reveal = button('Lihat password', 'eye', 'btn-outline-secondary w-100 h-100', async () => {
            if (secrets.childNodes.length) { secrets.replaceChildren(); return; }
            if (needCode()) return;
            const r = await call('/customer/api/modem/password', { sn: device.value, code: code.value });
            code.value = '';
            secrets.replaceChildren(...r.passwords.map((p) => el('div', { className: 'border rounded-2 p-2 mb-1' },
                el('div', { textContent: `Wi-Fi ${p.band} GHz${p.ssid ? ' · ' + p.ssid : ''}` }),
                el('code', { className: 'fs-6 user-select-all', textContent: p.password }),
                el('div', { className: 'form-text', textContent: 'Terakhir diganti lewat Billing ' + new Date(p.at).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) }))));
        });

        // kode WhatsApp dan tombol kirimnya satu baris; tindakan tambahan berdampingan di bawah tombol utama
        const codeField = field('Kode WhatsApp', code, 'Diperlukan untuk menyimpan, restart, atau melihat password.');
        const codeRow = el('div', { className: 'input-group' });
        code.after(codeRow);
        codeRow.append(code, send);

        box.replaceChildren(
            devices.length > 1 ? field('Modem', device) : device,
            field('Nama Wi-Fi', ssid),
            field('Password baru', password, 'Kosongkan bila tidak diganti. Perangkat Anda perlu disambungkan ulang.'),
            codeField,
            el('div', { className: 'd-grid mt-3' }, save),
            el('div', { className: 'row g-2 mt-0' },
                el('div', { className: 'col-6' }, reveal),
                el('div', { className: 'col-6' }, reboot)),
            secrets,
            status
        );
        if (devices.length === 1) device.hidden = true;
        showCurrent();
        if (blocked) {
            box.querySelectorAll('input, button').forEach((n) => { n.disabled = true; });
            say(blocked, true);
            status.className = 'alert alert-warning py-2';
            box.prepend(status); // alasan terkunci dibaca lebih dulu, bukan di bawah tombol
        }
    }

    call('/customer/api/modem')
        .then((r) => render(r.devices, !r.enabled ? 'Belum diaktifkan oleh admin.'
            : !r.devices.length ? 'Modem Anda belum tertaut ke akun ini. Hubungi admin.' : ''))
        .catch((e) => render([], e.message));
})();
