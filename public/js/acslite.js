/* Halaman Integrasi ACS Lite. Semua teks dari server dimasukkan lewat textContent. */
(() => {
    'use strict';
    const root = document.getElementById('acslite');
    const canLink = root.dataset.link === '1';
    const $ = (id) => document.getElementById(id);
    const state = { q: '', filter: '', page: 1, pages: 1 };

    function el(tag, props = {}, ...kids) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(props)) {
            if (k === 'onclick') node.addEventListener('click', v); else if (v !== null && v !== undefined) node.setAttribute(k, v);
        }
        node.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
        return node;
    }
    async function api(path, options = {}) {
        const r = await fetch('/admin/acslite/api' + path, {
            ...options, headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
            body: options.body ? JSON.stringify(options.body) : undefined
        });
        const j = await r.json().catch(() => null);
        if (!j || !j.success) throw new Error((j && j.message) || 'Permintaan gagal (' + r.status + ').');
        return j.data;
    }
    const when = (v) => (v ? new Date(v).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '-');
    const badge = (kind, textValue) => el('span', { class: `badge bg-${kind}-subtle text-${kind}-emphasis` }, textValue);
    const run = (fn) => async (...args) => { try { await fn(...args); } catch (e) { alert(e.message); } };

    const modal = () => bootstrap.Modal.getOrCreateInstance($('modal'));
    function openModal(title, ...body) {
        $('modalTitle').textContent = title;
        $('modalBody').replaceChildren(...body);
        modal().show();
    }

    async function loadStatus() {
        const s = await api('/status');
        const c = s.cache || {};
        const parts = [];
        if (s.health) parts.push(badge(s.health.acs ? 'success' : 'warning', s.health.acs ? 'Terhubung' : 'Panel hidup, ACS tidak menjawab'), ` Respons ${s.health.ms} ms · ${s.host}`);
        else if (s.error) parts.push(badge('danger', 'Terputus'), ' ' + s.error);
        else parts.push(badge('secondary', 'Tidak aktif'));
        parts.push(` · Data tersimpan: ${c.total || 0} perangkat, ${c.linked || 0} terhubung · Diperbarui: ${when(c.synced_at)}`);
        if (s.sync.lastError) parts.push(el('div', { class: 'text-danger mt-1' }, `Sinkron terakhir gagal (${when(s.sync.lastError.at)}): ${s.sync.lastError.message}`));
        $('status').replaceChildren(...parts);
    }

    async function loadRows() {
        const d = await api('/devices?' + new URLSearchParams({ q: state.q, filter: state.filter, page: state.page }));
        state.page = d.page;
        state.pages = d.pages;
        $('rows').replaceChildren(...d.items.map((r) => el('tr', {},
            el('td', {}, el('code', {}, r.sn), r.missing ? el('div', { class: 'small text-danger' }, 'tidak ada lagi di ACS') : null),
            el('td', {}, r.model || '-', el('div', { class: 'small text-muted' }, r.vendor || '')),
            el('td', {}, r.pppoe || '-'),
            // status adalah keadaan saat sinkron terakhir, bukan waktu nyata
            el('td', {}, !r.seen ? badge('secondary', 'Unknown') : r.online ? badge('success', 'Online') : badge('danger', 'Offline'), el('div', { class: 'small text-muted' }, 'per ' + when(r.synced_at))),
            el('td', {}, r.rx === null ? '-' : r.rx + ' dBm'),
            el('td', {}, r.customer_id ? el('a', { href: '/admin/billing/customers/' + encodeURIComponent(r.customer_id) }, r.customer_name) : badge('secondary', 'Belum terhubung')),
            el('td', { class: 'text-end text-nowrap' },
                canLink ? el('button', { class: 'btn btn-sm btn-outline-primary me-1', onclick: () => pick(r) }, r.customer_id ? 'Pindahkan' : 'Hubungkan') : null,
                canLink && r.customer_id ? el('button', { class: 'btn btn-sm btn-outline-danger me-1', onclick: run(() => remove(r)) }, 'Lepas') : null,
                el('button', { class: 'btn btn-sm btn-outline-secondary', onclick: run(() => showHistory(r)) }, 'Riwayat'))
        )));
        if (!d.items.length) $('rows').replaceChildren(el('tr', {}, el('td', { colspan: '7', class: 'text-center text-muted py-4' }, 'Belum ada perangkat. Tekan Sinkronkan.')));
        $('count').textContent = `${d.total} perangkat · halaman ${d.page} dari ${d.pages}`;
        $('prev').disabled = d.page <= 1;
        $('next').disabled = d.page >= d.pages;
    }
    const refresh = async () => { await Promise.all([loadRows(), loadStatus()]); };

    function pick(device) {
        const input = el('input', { type: 'search', class: 'form-control mb-2', placeholder: 'Ketik nama, nomor HP, atau PPPoE', 'aria-label': 'Cari pelanggan' });
        const results = el('div', { class: 'list-group' });
        let timer = null;
        input.addEventListener('input', () => {
            clearTimeout(timer);
            timer = setTimeout(run(async () => {
                if (input.value.trim().length < 2) return results.replaceChildren();
                const list = await api('/customers/search?' + new URLSearchParams({ q: input.value.trim() }));
                results.replaceChildren(...list.map((c) => el('button', { type: 'button', class: 'list-group-item list-group-item-action', onclick: run(async () => {
                    const move = !!device.customer_id;
                    const question = move ? `Pindahkan ${device.sn} dari ${device.customer_name} ke ${c.name}?` : `Hubungkan ${device.sn} ke ${c.name}?`;
                    if (!confirm(question)) return;
                    await api(`/devices/${encodeURIComponent(device.sn)}/link`, { method: 'POST', body: { customerId: c.id, move } });
                    modal().hide();
                    await refresh();
                }) }, el('b', {}, c.name), el('div', { class: 'small text-muted' }, [c.pppoe_username, c.phone].filter(Boolean).join(' · ')))));
                if (!list.length) results.replaceChildren(el('div', { class: 'text-muted small' }, 'Tidak ada pelanggan yang cocok.'));
            }), 300);
        });
        openModal(`${device.customer_id ? 'Pindahkan' : 'Hubungkan'} ${device.sn}`, el('p', { class: 'small text-muted' }, 'PPPoE perangkat: ' + (device.pppoe || '-')), input, results);
    }

    async function remove(device) {
        if (!confirm(`Lepas ${device.sn} dari ${device.customer_name}?`)) return;
        await api(`/devices/${encodeURIComponent(device.sn)}/link`, { method: 'DELETE' });
        await refresh();
    }

    async function showHistory(device) {
        const list = await api(`/devices/${encodeURIComponent(device.sn)}/history`);
        const words = { link: 'Dihubungkan', move: 'Dipindahkan', unlink: 'Dilepas' };
        openModal('Riwayat ' + device.sn, list.length ? el('ul', { class: 'list-group' }, list.map((h) => el('li', { class: 'list-group-item' },
            el('b', {}, words[h.action] || h.action), ` ${h.from_name ? 'dari ' + h.from_name : ''} ${h.to_name ? 'ke ' + h.to_name : ''}`,
            el('div', { class: 'small text-muted' }, `${h.created_at} · ${h.actor} · ${h.source}`)))) : el('p', { class: 'text-muted' }, 'Belum ada riwayat.'));
    }

    async function autoPreview() {
        const p = await api('/auto');
        const close = () => $('auto').replaceChildren();
        const line = (m, extra) => el('li', {}, el('code', {}, m.sn), ' → ', m.candidates.map((c) => c.name).join(', '), el('span', { class: 'text-muted' }, ` (${extra})`));
        $('auto').replaceChildren(el('div', { class: 'card border-primary mb-3' }, el('div', { class: 'card-body' },
            el('h6', { class: 'fw-bold' }, `${p.matched.length} cocok · ${p.ambiguous.length} perlu keputusan · ${p.unmatched} tanpa kandidat`),
            p.matched.length ? el('details', {}, el('summary', {}, 'Lihat yang akan dihubungkan'), el('ul', { class: 'small' }, p.matched.map((m) => line(m, m.source)))) : null,
            p.ambiguous.length ? el('details', {}, el('summary', {}, 'Perlu keputusan admin (hubungkan manual)'), el('ul', { class: 'small' }, p.ambiguous.map((m) => line(m, m.reason)))) : null,
            el('div', { class: 'mt-2' },
                p.matched.length ? el('button', { class: 'btn btn-sm btn-primary me-2', onclick: run(async () => {
                    if (!confirm(`Hubungkan ${p.matched.length} perangkat ke pelanggan?`)) return;
                    const r = await api('/auto', { method: 'POST', body: { pairs: p.matched.map((m) => ({ sn: m.sn, customerId: m.customerId })) } });
                    close();
                    await refresh();
                    alert(`${r.linked} terhubung, ${r.skipped} dilewati.`);
                }) }, 'Hubungkan semua yang cocok') : null,
                el('button', { class: 'btn btn-sm btn-outline-secondary', onclick: close }, 'Tutup')))));
    }

    async function migrationAudit() {
        const button = $('btnAudit');
        button.disabled = true;
        $('audit').replaceChildren(el('div', { class: 'text-muted small' }, 'Membaca GenieACS…'));
        try {
            const r = await api('/migration-audit');
            const t = r.total;
            $('audit').replaceChildren(
                el('p', { class: 'small mb-2' }, `${t.devices} perangkat · ${t.active24h} aktif 24 jam · username diketahui ${t.usernameKnown} · Unknown ${t.usernameUnknown} · sudah tampil di ACS Lite ${t.inAcsLite}${r.truncated ? ' · hasil terpotong' : ''}`),
                el('div', { class: 'table-responsive' }, el('table', { class: 'table table-sm align-middle small mb-0' },
                    el('thead', {}, el('tr', {}, ...['Vendor / model', 'Data model', 'Username ONU', 'Alamat ACS', 'User Connection Request', 'Perangkat', 'Aktif 24 jam', 'Di ACS Lite'].map((h) => el('th', {}, h)))),
                    el('tbody', {}, ...r.groups.map((g) => el('tr', {},
                        el('td', {}, g.model, el('div', { class: 'text-muted' }, g.vendor)),
                        el('td', {}, g.dataModel),
                        el('td', {}, g.username ? el('code', {}, g.username) : badge('warning', 'Unknown')),
                        el('td', {}, g.acsHost || badge('secondary', 'Unknown')),
                        el('td', {}, g.connectionRequestUser ? 'Ada' : 'Unknown'),
                        el('td', { title: 'Contoh serial: ' + g.samples.join(', ') }, String(g.devices)),
                        el('td', {}, String(g.active24h)),
                        el('td', {}, String(g.inAcsLite))
                    ))))));
        } catch (e) {
            $('audit').replaceChildren(el('div', { class: 'text-danger small' }, e.message));
        } finally { button.disabled = false; }
    }
    $('btnAudit')?.addEventListener('click', migrationAudit);

    let timer = null;
    $('q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run(() => { state.q = $('q').value.trim(); state.page = 1; return loadRows(); }), 300); });
    $('filter').addEventListener('change', run(() => { state.filter = $('filter').value; state.page = 1; return loadRows(); }));
    $('prev').addEventListener('click', run(() => { state.page--; return loadRows(); }));
    $('next').addEventListener('click', run(() => { state.page++; return loadRows(); }));
    $('btnSync')?.addEventListener('click', run(async () => {
        $('btnSync').disabled = true;
        try { await api('/sync', { method: 'POST' }); } finally { $('btnSync').disabled = false; await refresh(); }
    }));
    $('btnAuto')?.addEventListener('click', run(autoPreview));
    // dibuka dari detail pelanggan: ?q=<serial>
    state.q = new URLSearchParams(location.search).get('q') || '';
    $('q').value = state.q;
    run(refresh)();
})();
