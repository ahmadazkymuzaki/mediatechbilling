/* Halaman Audit Customer ACS Lite. Semua teks dari server dimasukkan lewat textContent. */
(() => {
    'use strict';
    const root = document.getElementById('audit');
    const canLink = root.dataset.link === '1';
    const $ = (id) => document.getElementById(id);
    const state = { q: '', status: '', area: '', odp: '', sort: 'name', dir: 'asc', page: 1 };
    const STATUS = {
        CONNECTED: ['success', 'Terhubung'], NOT_REGISTERED: ['danger', 'Belum terdaftar'], SERIAL_MISMATCH: ['warning', 'SN tidak cocok'],
        DEVICE_UNMATCHED: ['info', 'Tanpa customer'], DUPLICATE_DEVICE: ['danger', 'Perangkat duplikat'], INACTIVE_CUSTOMER: ['secondary', 'Customer nonaktif'], UNKNOWN: ['secondary', 'Belum pasti']
    };
    const FILTERS = [['', 'Semua status'], ['NOT_CONNECTED', 'Belum terhubung'], ...Object.entries(STATUS).map(([k, v]) => [k, v[1]])];

    function el(tag, props = {}, ...kids) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(props)) {
            if (k === 'onclick') node.addEventListener('click', v); else if (v !== null && v !== undefined && v !== false) node.setAttribute(k, v);
        }
        node.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
        return node;
    }
    async function api(path, body) {
        const r = await fetch('/admin/acslite/api' + path, {
            method: body ? 'POST' : 'GET', headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined
        });
        const j = await r.json().catch(() => null);
        if (!j || !j.success) throw new Error((j && j.message) || 'Permintaan gagal (' + r.status + ').');
        return j.data;
    }
    const when = (v) => (v ? new Date(v).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '-');
    const badge = (status) => {
        const [kind, label] = STATUS[status] || ['secondary', status || '-'];
        return el('span', { class: `badge bg-${kind}-subtle text-${kind}-emphasis`, title: status }, label);
    };
    const run = (fn) => async (...args) => { try { await fn(...args); } catch (e) { alert(e.message); } };
    const modal = () => bootstrap.Modal.getOrCreateInstance($('modal'));
    const query = () => new URLSearchParams(Object.entries(state).filter(([, v]) => v !== ''));

    async function loadSummary() {
        const s = await api('/audit/summary');
        $('coverage').textContent = s.coverage.toLocaleString('id-ID') + '%';
        $('coverageBar').style.width = Math.min(s.coverage, 100) + '%';
        $('runInfo').textContent = `Audit terakhir berhasil: ${when(s.lastOk)}`;
        const box = $('source');
        const bad = s.state !== 'ok';
        box.className = bad ? 'alert alert-warning py-2 small' : 'd-none';
        box.textContent = bad ? `${s.state}: ${s.message} Hasil yang tampil adalah audit terakhir (${when(s.lastOk)}); status tidak diubah.` : '';
        const stat = (label, value, filter) => {
            const tag = filter === undefined ? 'div' : 'button';
            return el(tag, { class: 'aud-stat' + (filter && state.status === filter ? ' active' : ''), type: tag === 'button' ? 'button' : null,
                onclick: filter === undefined ? () => {} : run(async () => { state.status = $('status').value = state.status === filter ? '' : filter; state.page = 1; await refresh(); }) },
            el('b', {}, String(value)), el('span', { class: 'small text-muted' }, label));
        };
        $('stats').replaceChildren(
            stat('Total customer aktif', s.active), stat('Terhubung', s.connected, 'CONNECTED'), stat('Belum terhubung', s.notConnected, 'NOT_CONNECTED'),
            stat('SN tidak cocok', s.mismatch, 'SERIAL_MISMATCH'), stat('Perangkat tanpa customer', s.unmatchedDevices, 'DEVICE_UNMATCHED'),
            stat('Perangkat duplikat', s.duplicate, 'DUPLICATE_DEVICE'), stat('Customer nonaktif', s.inactive, 'INACTIVE_CUSTOMER'), stat('Audit belum selesai', s.pending));
        for (const [id, list] of [['area', s.areas], ['odp', s.odps]]) {
            if ($(id).options.length === 1) $(id).append(...list.map((x) => el('option', { value: x.id }, x.name)));
        }
    }

    async function loadRows() {
        const d = await api('/audit/rows?' + query());
        state.page = d.page;
        const start = (d.page - 1) * d.size;
        $('rows').replaceChildren(...d.items.map((r, i) => el('tr', {},
            el('td', {}, String(start + i + 1)),
            el('td', {}, r.customer_id ? String(r.customer_id) : '-'),
            el('td', {}, r.customer_id ? el('a', { href: '/admin/billing/customers/' + encodeURIComponent(r.customer_id) }, r.name || '(terhapus)') : '-',
                r.odp || r.area ? el('div', { class: 'small text-muted' }, [r.area, r.odp].filter(Boolean).join(' · ')) : null),
            el('td', {}, r.pppoe_username || '-'),
            el('td', {}, r.phone || '-'),
            el('td', {}, r.billing_sn ? el('code', {}, r.billing_sn) : '-'),
            el('td', {}, r.acs_sn ? el('code', {}, r.acs_sn) : '-'),
            el('td', {}, r.model || '-'),
            el('td', {}, r.acs_sn ? el('code', {}, r.acs_sn) : '-'),
            el('td', {}, badge(r.status)),
            el('td', {}, when(r.last_inform)),
            el('td', {}, when(r.checked_at)),
            el('td', { class: 'text-end' }, el('button', { class: 'btn btn-sm btn-outline-primary', onclick: run(() => open(r.key)) }, 'Detail')))));
        if (!d.items.length) $('rows').replaceChildren(el('tr', {}, el('td', { colspan: '13', class: 'text-center text-muted py-4' }, 'Tidak ada data audit yang cocok.')));
        $('count').textContent = `${d.total} baris · halaman ${d.page} dari ${d.pages}`;
        $('prev').disabled = d.page <= 1;
        $('next').disabled = d.page >= d.pages;
        if (canLink) {
            $('expXlsx').href = '/admin/acslite/audit/export?' + query();
            $('expCsv').href = '/admin/acslite/audit/export?format=csv&' + query();
        }
    }
    const refresh = async () => { await Promise.all([loadSummary(), loadRows()]); };

    const pairs = (list) => el('dl', { class: 'row small mb-0' }, list.flatMap(([k, v]) => [el('dt', { class: 'col-sm-4 text-muted fw-normal' }, k), el('dd', { class: 'col-sm-8 mb-1' }, v || '-')]));

    /** Langkah konfirmasi di dalam modal: admin melihat kedua sisi sebelum relasi diubah. */
    function confirmLink(row, customer, device) {
        const billing = String(customer.billingSn || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
        const mismatch = billing.length > 0 && !billing.includes(device.sn.toUpperCase());
        const move = !!device.ownerId && device.ownerId !== customer.id;
        const ticks = [];
        const tick = (label) => {
            const input = el('input', { type: 'checkbox', class: 'form-check-input', id: 'tick' + ticks.length });
            ticks.push(input);
            return el('div', { class: 'form-check mb-2' }, input, el('label', { class: 'form-check-label small', for: input.id }, label));
        };
        const save = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, 'Hubungkan');
        const box = el('div', {},
            pairs([['Customer', `${customer.name} (ID ${customer.id})`], ['SN di Billing', customer.billingSn], ['SN perangkat', device.sn], ['Pemilik sekarang', move ? device.ownerName : 'Belum ada']]),
            el('hr'),
            tick('Saya sudah memastikan perangkat ini milik customer tersebut.'),
            mismatch ? tick('Serial number di Billing berbeda; tetap hubungkan.') : null,
            move ? tick(`Pindahkan dari ${device.ownerName}.`) : null,
            el('div', { class: 'd-flex gap-2' }, save, el('button', { type: 'button', class: 'btn btn-outline-secondary btn-sm', onclick: run(() => open(row.key)) }, 'Batal')));
        const check = () => { save.disabled = !ticks.every((t) => t.checked); };
        box.addEventListener('change', check);
        check();
        save.addEventListener('click', run(async () => {
            save.disabled = true;
            try {
                await api('/audit/link', { customerId: customer.id, sn: device.sn, move, confirmMismatch: mismatch });
            } finally { check(); }
            modal().hide();
            await refresh();
        }));
        $('modalBody').replaceChildren(box);
    }

    function search(placeholder, load, label) {
        const input = el('input', { type: 'search', class: 'form-control form-control-sm mb-2', placeholder, 'aria-label': placeholder });
        const results = el('div', { class: 'list-group' });
        let timer = null;
        input.addEventListener('input', () => {
            clearTimeout(timer);
            timer = setTimeout(run(async () => {
                if (input.value.trim().length < 2) return results.replaceChildren();
                const list = await load(input.value.trim());
                results.replaceChildren(...list.map((item) => label(item)));
            }), 300);
        });
        return el('div', {}, input, results);
    }

    async function open(key) {
        const { row, devices, history } = await api('/audit/detail?' + new URLSearchParams({ key }));
        const customer = row.customer_id ? { id: row.customer_id, name: row.name, billingSn: row.billing_sn } : null;
        const option = (text, onclick) => el('button', { type: 'button', class: 'list-group-item list-group-item-action small', onclick }, text);

        const cards = devices.map((d) => el('div', { class: 'border rounded p-2 mb-2' },
            el('div', { class: 'd-flex flex-wrap align-items-center gap-2 mb-2' },
                el('code', {}, d.sn),
                !row.billing_sn ? null : row.billing_sn.toUpperCase().split(', ').includes(d.sn.toUpperCase())
                    ? el('span', { class: 'badge bg-success-subtle text-success-emphasis' }, 'SN cocok dengan Billing')
                    : el('span', { class: 'badge bg-warning-subtle text-warning-emphasis' }, 'SN beda dari Billing'),
                d.missing ? el('span', { class: 'badge bg-danger-subtle text-danger-emphasis' }, 'tidak ada lagi di ACS') : null,
                canLink && customer && d.owner_id !== customer.id && !d.missing ? el('button', { type: 'button', class: 'btn btn-sm btn-primary ms-auto',
                    onclick: () => confirmLink(row, customer, { sn: d.sn, ownerId: d.owner_id, ownerName: d.owner_name }) }, 'Hubungkan') : null,
                canLink && customer && d.owner_id === customer.id ? el('button', { type: 'button', class: 'btn btn-sm btn-outline-danger ms-auto', onclick: run(async () => {
                    if (!confirm(`Lepas ${d.sn} dari ${row.name}? Data pelanggan dan modem tidak diubah.`)) return;
                    await api('/audit/unlink', { customerId: customer.id, sn: d.sn });
                    modal().hide();
                    await refresh();
                }) }, 'Lepas relasi') : null),
            pairs([['Terhubung ke', d.owner_name], ['Model', [d.vendor, d.model].filter(Boolean).join(' ')], ['MAC', d.mac], ['PPPoE', d.pppoe], ['Wi-Fi', d.ssid],
                ['RX', d.rx === null ? '' : d.rx + ' dBm'], ['IP WAN', d.wan_ip], ['Firmware', d.software], ['Last Inform', when(d.last_inform)], ['Data tersimpan per', when(d.synced_at)]])));

        let manual = null;
        if (canLink && customer) {
            manual = search('Cari serial number lain', (q) => api('/devices?' + new URLSearchParams({ q })).then((r) => r.items.filter((d) => !d.missing).slice(0, 10)),
                (d) => option(`${d.sn} · ${d.model || '-'} · ${d.customer_name || 'belum terhubung'}`, () => confirmLink(row, customer, { sn: d.sn, ownerId: d.customer_id, ownerName: d.customer_name })));
        } else if (canLink && row.acs_sn) {
            manual = search('Cari customer: nama, nomor HP, atau PPPoE', (q) => api('/customers/search?' + new URLSearchParams({ q })),
                (c) => option(`${c.name} · ${c.phone || '-'} · ${c.pppoe_username || '-'}`, run(async () => {
                    const audited = await api('/audit/rows?' + new URLSearchParams({ q: c.id, size: 100 }));
                    const own = audited.items.find((r) => r.customer_id === c.id);
                    confirmLink(row, { id: c.id, name: c.name, billingSn: own ? own.billing_sn : '' }, { sn: row.acs_sn });
                })));
        }

        $('modalTitle').textContent = customer ? row.name : `Perangkat ${row.sn}`;
        $('modalBody').replaceChildren(
            el('div', { class: 'd-flex flex-wrap gap-2 align-items-center mb-1' }, badge(row.status), el('span', { class: 'small text-muted' }, `sejak ${when(row.changed_at)}`)),
            el('p', { class: 'small mb-3' }, row.reason || ''),
            el('h6', {}, 'Data modem tersimpan'),
            ...(cards.length ? cards : [el('p', { class: 'small text-muted' }, 'Belum ada perangkat yang bisa ditampilkan.')]),
            manual ? el('div', { class: 'mb-3' }, el('h6', {}, 'Hubungkan manual'), manual) : '',
            el('h6', {}, 'Riwayat audit'),
            history.length ? el('div', { class: 'table-responsive' }, el('table', { class: 'table table-sm small mb-0' },
                el('thead', {}, el('tr', {}, ['Waktu', 'Status', 'SN', 'Sumber'].map((h) => el('th', {}, h)))),
                el('tbody', {}, history.map((h) => el('tr', {},
                    el('td', {}, when(h.created_at)),
                    el('td', {}, `${h.status_before || '-'} → ${h.status_after || 'selesai'}`),
                    el('td', {}, `${h.sn_before || '-'} → ${h.sn_after || '-'}`),
                    el('td', {}, h.source === 'audit' ? 'otomatis' : h.actor || h.source)))))) : el('p', { class: 'small text-muted mb-0' }, 'Belum ada perubahan.'));
        modal().show();
    }

    $('status').append(...FILTERS.map(([value, label]) => el('option', { value }, label)));
    let timer = null;
    $('q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run(async () => { state.q = $('q').value.trim(); state.page = 1; await loadRows(); }), 300); });
    for (const id of ['status', 'area', 'odp']) $(id).addEventListener('change', run(async () => { state[id] = $(id).value; state.page = 1; await refresh(); }));
    root.querySelectorAll('[data-sort]').forEach((b) => b.addEventListener('click', run(async () => {
        state.dir = state.sort === b.dataset.sort && state.dir === 'asc' ? 'desc' : 'asc';
        state.sort = b.dataset.sort;
        state.page = 1;
        await loadRows();
    })));
    $('prev').addEventListener('click', run(async () => { state.page--; await loadRows(); }));
    $('next').addEventListener('click', run(async () => { state.page++; await loadRows(); }));
    if ($('btnRun')) $('btnRun').addEventListener('click', run(async () => {
        $('btnRun').disabled = true;
        try {
            const r = await api('/audit/run', {});
            await refresh();
            if (r.state !== 'ok') alert(`Audit ditunda (${r.state}): ${r.message}`);
        } finally { $('btnRun').disabled = false; }
    }));
    run(refresh)();
})();
