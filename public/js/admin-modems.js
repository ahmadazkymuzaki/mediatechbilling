// Detail pelanggan: kelola modem/akun PPPoE tambahan.
(() => {
    const box = document.getElementById('extraModems');
    if (!box) return;
    const $ = (id) => document.getElementById(id);
    const base = `/admin/billing/customers/${box.dataset.customer}/modems`;
    const ACTION = { suspend: 'Isolir', restore: 'Aktif', deactivate: 'Nonaktif' };

    const note = (text, bad) => {
        $('modemAlert').textContent = text;
        $('modemAlert').className = `alert py-2 small ${bad ? 'alert-danger' : 'alert-success'}`;
    };
    async function call(path, body) {
        const res = await fetch(base + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) } : { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.message || 'Terjadi kesalahan. Muat ulang halaman lalu coba lagi.');
        return data;
    }
    const cell = (row, text, className) => {
        const td = row.insertCell();
        td.textContent = text;
        if (className) td.className = className;
        return td;
    };

    function draw(items) {
        $('modemRows').textContent = '';
        $('modemSync').classList.toggle('d-none', !items.length);
        if (!items.length) {
            const row = $('modemRows').insertRow();
            cell(row, 'Belum ada modem tambahan.', 'text-secondary').colSpan = 5;
            return;
        }
        items.forEach((item) => {
            const row = $('modemRows').insertRow();
            cell(row, item.label || '-');
            cell(row, item.pppoe_username, 'font-monospace');
            cell(row, item.pppoe_profile);
            if (!item.last_action) cell(row, '-', 'text-secondary');
            else cell(row, `${ACTION[item.last_action]}: ${item.last_ok ? 'berhasil' : `gagal (${item.last_error})`}`, item.last_ok ? 'text-success' : 'text-danger');
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn btn-outline-danger btn-sm';
            button.textContent = 'Lepas';
            button.addEventListener('click', () => {
                if (!confirm(`Lepas ${item.pppoe_username} dari pelanggan ini? Akun di MikroTik tidak diubah, jadi kalau sedang diisolir akan tetap terisolir.`)) return;
                act(button, () => call(`/${item.id}/delete`, {}));
            });
            cell(row, '', 'text-end').appendChild(button);
        });
    }

    async function loadSecrets() {
        const data = await call(`/secrets?routerId=${encodeURIComponent($('modemRouter').value)}`).catch(() => ({ names: [] }));
        $('modemSecrets').textContent = '';
        data.names.forEach((name) => $('modemSecrets').appendChild(new Option(name)));
    }

    async function load(first) {
        const data = await call('');
        draw(data.items);
        if (!first) return;
        $('modemRouter').textContent = '';
        $('modemRouter').appendChild(new Option('Router bawaan', ''));
        data.routers.forEach((r) => $('modemRouter').appendChild(new Option(r.name, r.id)));
        if (data.defaultRouterId) $('modemRouter').value = String(data.defaultRouterId);
    }

    async function act(button, task) {
        button.disabled = true;
        try {
            note((await task()).message);
            await load();
        } catch (e) {
            note(e.message, true);
            await load().catch(() => {});
        }
        button.disabled = false;
    }

    $('modemForm').addEventListener('submit', (event) => {
        event.preventDefault();
        act(event.submitter, async () => {
            const data = await call('', { username: $('modemUser').value, label: $('modemLabel').value, routerId: $('modemRouter').value });
            $('modemUser').value = $('modemLabel').value = '';
            return data;
        });
    });
    $('modemSync').addEventListener('click', () => act($('modemSync'), () => call('/sync', {})));
    $('modemRouter').addEventListener('change', loadSecrets);
    // Daftar akun router baru diambil saat kolomnya dipakai, supaya halaman tidak menunggu router.
    $('modemUser').addEventListener('focus', loadSecrets, { once: true });

    load(true).catch((e) => note(e.message, true));
})();
