/* Aksi modem untuk admin (ganti Wi-Fi, restart), dipakai halaman ACS Lite dan detail pelanggan. */
(() => {
    'use strict';
    const el = (tag, props = {}, ...kids) => {
        const node = Object.assign(document.createElement(tag), props);
        node.append(...kids.filter(Boolean));
        return node;
    };
    let count = 0;

    window.acsliteActions = (device, can) => {
        if (!can.wifi && !can.reboot) return null;
        const id = 'acsAct' + (++count);
        const status = el('div', { className: 'd-none', role: 'status' });
        const say = (text, kind) => { status.textContent = text; status.className = `alert alert-${kind} small py-2 mt-2 mb-0`; };
        const send = async (button, action, body, done) => {
            button.disabled = true;
            say('Mengirim perintah ke modem…', 'info');
            try {
                const r = await fetch(`/admin/acslite/api/devices/${encodeURIComponent(device.sn)}/${action}`, {
                    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body)
                });
                const j = await r.json().catch(() => null);
                if (!j || !j.success) throw new Error((j && j.message) || `Permintaan gagal (${r.status}).`);
                say(done + (j.data.immediate ? '' : ' Modem akan menerapkannya saat terhubung berikutnya.'), 'success');
                return true;
            } catch (e) {
                say(e.message, 'danger');
                return false;
            } finally { button.disabled = false; }
        };

        const box = el('div', { className: 'mt-3' }, el('h6', { className: 'fw-bold text-main', textContent: 'Aksi modem' }));
        if (can.wifi) {
            const ssid = el('input', { id: id + 'Ssid', className: 'form-control form-control-sm', maxLength: 32, autocomplete: 'off', value: device.ssid || '' });
            const password = el('input', { id: id + 'Pass', className: 'form-control form-control-sm', type: 'password', maxLength: 63, autocomplete: 'new-password', placeholder: 'Kosongkan bila tidak diganti' });
            const col = (label, input) => el('div', { className: 'col-sm-6' }, el('label', { className: 'form-label small mb-1', htmlFor: input.id, textContent: label }), input);
            const save = el('button', { type: 'submit', className: 'btn btn-sm btn-primary', textContent: 'Simpan Wi-Fi' });
            const form = el('form', { className: 'row g-2' }, col('Nama Wi-Fi', ssid), col('Password baru', password), el('div', { className: 'col-12' }, save));
            form.addEventListener('submit', async (e) => {
                e.preventDefault();
                if (!ssid.value.trim() && !password.value) return say('Isi nama Wi-Fi atau password baru.', 'danger');
                if (password.value && password.value.length < 8) return say('Password minimal 8 karakter.', 'danger');
                if (await send(save, 'wifi', { ssid: ssid.value.trim(), password: password.value }, 'Perubahan Wi-Fi sudah dikirim ke modem.')) password.value = '';
            });
            box.append(form);
        }
        if (can.reboot) {
            // dua kali klik, tanpa dialog browser yang bisa diblokir
            let armed = 0;
            const reboot = el('button', { type: 'button', className: 'btn btn-sm btn-outline-danger mt-2', textContent: 'Restart modem' });
            reboot.addEventListener('click', async () => {
                if (Date.now() - armed > 10000) {
                    armed = Date.now();
                    return say('Internet pelanggan akan terputus beberapa menit. Klik "Restart modem" sekali lagi untuk melanjutkan.', 'warning');
                }
                armed = 0;
                await send(reboot, 'reboot', {}, 'Perintah restart sudah dikirim.');
            });
            box.append(reboot);
        }
        box.append(status);
        return box;
    };
})();
