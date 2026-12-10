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
        const res = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) } : { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.message || 'Permintaan gagal. Coba lagi.');
        return data;
    };

    function render(devices, blocked) {
        const device = el('select', { id: 'mcDevice', className: 'form-select' }, ...devices.map((d) => el('option', { value: d.sn, textContent: `${d.model || d.sn} (${d.online ? 'online' : 'offline'})` })));
        const ssid = el('input', { id: 'mcSsid', className: 'form-control', maxLength: 32, autocomplete: 'off' });
        const password = el('input', { id: 'mcPass', className: 'form-control', type: 'password', maxLength: 63, autocomplete: 'new-password' });
        const code = el('input', { id: 'mcCode', className: 'form-control', inputMode: 'numeric', maxLength: 6, autocomplete: 'one-time-code' });
        const status = el('div', { className: 'small mt-2', role: 'status' });
        const say = (text, bad) => { status.textContent = text; status.className = 'small mt-2 ' + (bad ? 'text-danger' : 'text-success'); };
        const showCurrent = () => { const d = devices.find((x) => x.sn === device.value); ssid.value = (d && d.ssid) || ''; };
        device.addEventListener('change', showCurrent);

        const button = (text, className, onClick) => {
            const b = el('button', { type: 'button', className: 'btn ' + className, textContent: text });
            b.addEventListener('click', async () => {
                b.disabled = true;
                try { await onClick(); } catch (e) { say(e.message, true); }
                b.disabled = false;
            });
            return b;
        };
        const send = button('Kirim kode ke WhatsApp', 'btn-outline-secondary btn-sm', async () => {
            say((await call('/customer/api/modem/code', {})).message);
            code.focus();
        });
        const save = button('Simpan Wi-Fi', 'btn-primary', async () => {
            if (password.value && password.value.length < 8) return say('Password minimal 8 karakter.', true);
            const r = await call('/customer/api/modem/wifi', { sn: device.value, ssid: ssid.value, password: password.value, code: code.value });
            password.value = ''; code.value = '';
            say(r.message);
        });
        const reboot = button('Restart modem', 'btn-outline-danger', async () => {
            if (!confirm('Restart modem sekarang? Internet terputus beberapa menit.')) return;
            const r = await call('/customer/api/modem/reboot', { sn: device.value, code: code.value });
            code.value = '';
            say(r.message);
        });

        box.replaceChildren(
            devices.length > 1 ? field('Modem', device) : device,
            field('Nama Wi-Fi', ssid),
            field('Password baru', password, 'Kosongkan bila tidak diganti. Perangkat Anda perlu disambungkan ulang.'),
            field('Kode WhatsApp', code, 'Diperlukan untuk menyimpan atau restart.'),
            send,
            el('div', { className: 'd-grid gap-2 mt-3' }, save, reboot),
            status
        );
        if (devices.length === 1) device.hidden = true;
        showCurrent();
        if (blocked) {
            box.querySelectorAll('input, button').forEach((n) => { n.disabled = true; });
            say(blocked, true);
        }
    }

    call('/customer/api/modem')
        .then((r) => render(r.devices, !r.enabled ? 'Belum diaktifkan oleh admin.'
            : !r.devices.length ? 'Modem Anda belum tertaut ke akun ini. Hubungi admin.' : ''))
        .catch((e) => render([], e.message));
})();
