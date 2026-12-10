/* Tab "Perangkat ACS" di detail pelanggan. Teks server dimasukkan lewat textContent; aksi modem di acslite-actions.js. */
(() => {
    'use strict';
    const pane = document.getElementById('acslite-pane');
    const item = document.getElementById('acslite-tab-item');
    if (!pane || !item) return;
    const cid = pane.dataset.customerId;

    function el(tag, props = {}, ...kids) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(props)) {
            if (k === 'onclick') node.addEventListener('click', v); else if (v !== null && v !== undefined) node.setAttribute(k, v);
        }
        node.append(...kids.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false));
        return node;
    }
    async function api(path) {
        const r = await fetch('/admin/acslite/api' + path, { headers: { Accept: 'application/json' } });
        const j = await r.json().catch(() => null);
        if (!j || !j.success) throw Object.assign(new Error((j && j.message) || 'Permintaan gagal (' + r.status + ').'), { status: r.status });
        return j.data;
    }
    const when = (v) => (v ? new Date(v).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '-');
    const badge = (kind, text) => el('span', { class: `badge bg-${kind}-subtle text-${kind}-emphasis` }, text);
    const val = (v, unit = '') => (v === null || v === undefined || v === '' ? '-' : v + unit);
    const status = (d) => (!d.seen ? badge('secondary', 'Unknown') : d.online ? badge('success', 'Online') : badge('danger', 'Offline'));

    const fields = (title, rows) => el('div', { class: 'col-md-6' },
        el('h6', { class: 'fw-bold text-main' }, title),
        el('dl', { class: 'row small mb-0' }, rows.map(([k, v]) => [el('dt', { class: 'col-5 text-muted fw-normal' }, k), el('dd', { class: 'col-7 text-break' }, v)])));

    const link = (t) => (t === '802.11' ? 'WiFi' : t === 'Ethernet' ? 'LAN' : val(t));
    // daftar klien hanya ada pada detail langsung (punya wans), tidak pada data tersimpan
    function hostTable(d) {
        if (!d.wans) return null;
        const box = (...kids) => el('div', { class: 'col-12' }, el('h6', { class: 'fw-bold text-main' }, 'Perangkat terhubung'), kids);
        if (!d.hosts) return box(el('div', { class: 'small text-muted' }, 'Perbarui panel ACS Lite untuk melihat daftar perangkat.'));
        if (!d.hosts.length) return box(el('div', { class: 'small text-muted' }, 'Modem belum melaporkan perangkat terhubung. Tekan "Ambil info terbaru" di panel ACS.'));
        return box(el('div', { class: 'table-responsive' }, el('table', { class: 'table table-sm small mb-0' },
            el('thead', {}, el('tr', {}, ['Nama', 'IP', 'MAC', 'Koneksi'].map((h) => el('th', {}, h)))),
            el('tbody', {}, d.hosts.map((x) => el('tr', {}, [x.HostName || 'Tanpa nama', val(x.IPAddress), val(x.MACAddress), link(x.InterfaceType)].map((v) => el('td', {}, v))))))));
    }

    function body(d) {
        return el('div', { class: 'row g-4' },
            fields('Informasi Perangkat', [
                ['Serial Number', el('code', {}, d.sn)], ['Vendor', val(d.vendor)], ['Model', val(d.model)], ['Hardware', val(d.hardware)], ['Firmware', val(d.software)],
                ['Status', status(d)], ['IP TR-069', val(d.ip)], ['Last Inform', when(d.lastInform)]
            ]),
            fields('Informasi Jaringan', [
                ['PPPoE', val(d.pppoe)], ['SSID', val(d.ssid)], ['Client WiFi', val(d.clients)], ['RX Power', val(d.rx, ' dBm')], ['Suhu', val(d.temp, ' °C')], ['IP WAN', val(d.wanIp)]
            ]),
            hostTable(d),
            d.problems.length ? el('div', { class: 'col-12' }, d.problems.map((p) => el('div', { class: `alert alert-${p.level === 'bad' ? 'danger' : 'warning'} py-2 small mb-2` }, p.text))) : null,
            d.wans && d.wans.length ? el('div', { class: 'col-12' }, el('h6', { class: 'fw-bold text-main' }, 'WAN'),
                el('div', { class: 'table-responsive' }, el('table', { class: 'table table-sm small mb-0' },
                    el('thead', {}, el('tr', {}, ['Nama', 'Layanan', 'Tipe', 'VLAN', 'IP', 'Status'].map((h) => el('th', {}, h)))),
                    el('tbody', {}, d.wans.map((w) => el('tr', {}, [w.name || w.kind, w.service, w.type, w.vlan, w.ip, w.status].map((x) => el('td', {}, val(x))))))))) : null,
            d.parameters && d.parameters.length ? el('div', { class: 'col-12' }, el('details', {}, el('summary', { class: 'fw-bold text-main' }, `Parameter terbaca (${d.parameters.length})`),
                el('dl', { class: 'row small mt-2 mb-0' }, d.parameters.map((p) => [el('dt', { class: 'col-5 col-md-3 text-muted fw-normal' }, p.label), el('dd', { class: 'col-7 col-md-3 text-break' }, val(p.value))])))) : null);
    }

    function deviceCard(d, info) {
        const content = el('div', {}, body(d));
        const note = el('div', { class: 'small text-muted mb-3', role: 'status' }, `Data tersimpan per ${when(d.syncedAt)}`);
        if (d.stale) note.append(' ', badge('warning', 'Belum diperbarui'));
        if (d.missing) note.append(' ', badge('danger', 'Tidak ada lagi di ACS Lite'));
        const history = el('div', { class: 'mt-3' });
        const live = el('button', { type: 'button', class: 'btn btn-sm btn-primary', onclick: async () => {
            live.disabled = true;
            try {
                const fresh = await api(`/devices/${encodeURIComponent(d.sn)}/live`);
                content.replaceChildren(body(fresh));
                note.textContent = `Detail langsung dari ACS Lite, diambil ${when(new Date())}. Nilai perangkat sesuai laporan terakhirnya.`;
            } catch (e) {
                note.textContent = `${e.message} Menampilkan data tersimpan per ${when(d.syncedAt)}.`;
            } finally { live.disabled = false; }
        } }, 'Lihat detail ACS');
        const log = el('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', onclick: async () => {
            if (history.childNodes.length) return history.replaceChildren();
            try {
                const list = await api(`/devices/${encodeURIComponent(d.sn)}/history`);
                const words = { link: 'Dihubungkan', move: 'Dipindahkan', unlink: 'Dilepas' };
                history.replaceChildren(el('ul', { class: 'list-group small' }, list.length ? list.map((h) => el('li', { class: 'list-group-item' },
                    `${words[h.action] || h.action}${h.from_name ? ' dari ' + h.from_name : ''}${h.to_name ? ' ke ' + h.to_name : ''} · ${h.created_at} · ${h.actor}`)) : el('li', { class: 'list-group-item' }, 'Belum ada riwayat.')));
            } catch (e) { history.replaceChildren(el('div', { class: 'text-danger small' }, e.message)); }
        } }, 'Riwayat perangkat');
        const card = el('div', { class: 'border rounded-3 p-3 mb-3' }, note, content,
            el('div', { class: 'd-flex flex-wrap gap-2 mt-3' }, info.ready ? live : null, log,
                info.canLink ? el('a', { class: 'btn btn-sm btn-outline-secondary', href: '/admin/acslite?q=' + encodeURIComponent(d.sn) }, 'Kelola mapping') : null),
            info.ready && !d.missing ? window.acsliteActions(d, { wifi: info.canWifi, reboot: info.canReboot }) : null,
            history);
        // langsung ambil detail supaya perangkat terhubung tampil tanpa menekan tombol
        if (info.ready && !d.missing) live.click();
        return card;
    }

    async function load() {
        const info = await api(`/customers/${encodeURIComponent(cid)}/devices`);
        if (!info.enabled) return;
        item.classList.remove('d-none');
        pane.replaceChildren(...info.devices.map((d) => deviceCard(d, info)));
        if (!info.ready) pane.prepend(el('div', { class: 'alert alert-warning small' }, 'Konfigurasi integrasi belum lengkap; menampilkan data tersimpan.'));
        if (!info.devices.length) {
            pane.append(el('div', { class: 'text-center text-muted py-4' }, el('div', {}, 'Belum ada perangkat ACS Lite yang terhubung ke pelanggan ini.'),
                info.canLink ? el('a', { class: 'btn btn-sm btn-primary mt-2', href: '/admin/acslite' }, 'Hubungkan perangkat') : null));
        }
    }
    // tanpa izin acs.view tab tetap tersembunyi; kegagalan lain ditampilkan
    load().catch((e) => {
        if (e.status === 401 || e.status === 403) return;
        item.classList.remove('d-none');
        pane.replaceChildren(el('div', { class: 'alert alert-danger small' }, e.message));
    });
})();
