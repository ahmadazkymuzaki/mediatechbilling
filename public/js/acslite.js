/* Halaman Integrasi ACS Lite. Semua teks dari server dimasukkan lewat textContent. */
(() => {
    'use strict';
    const root = document.getElementById('acslite');
    const canLink = root.dataset.link === '1';
    const rights = { wifi: root.dataset.wifi === '1', reboot: root.dataset.reboot === '1' };
    const $ = (id) => document.getElementById(id);
    const state = { q: '', filter: '', status: '', page: 1, pages: 1 };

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
    const note = (textValue) => el('div', { class: 'small text-muted' }, textValue);
    // status adalah keadaan saat sinkron terakhir; offline di ACS belum tentu internet mati
    function statusCell(r) {
        if (!r.seen) return [badge('secondary', 'Unknown'), note('per ' + when(r.synced_at))];
        if (r.online) return [badge('success', 'Online'), note('per ' + when(r.synced_at))];
        if (r.newer_sn) return [badge('warning', 'Diganti?'), note('ada modem lebih baru: ' + r.newer_sn)];
        if (r.session === true) return [badge('info', 'Aktif (PPPoE)'), note('tidak melapor ke ACS sejak ' + when(r.last_inform))];
        return [badge('danger', 'Offline'), note('per ' + when(r.synced_at))];
    }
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
        const d = await api('/devices?' + new URLSearchParams({ q: state.q, filter: state.filter, status: state.status, page: state.page }));
        if (d.counts) {
            $('statusFilter').options[1].textContent = `Online (${d.counts.online})`;
            $('statusFilter').options[2].textContent = `Down / offline (${d.counts.offline})`;
        }
        state.page = d.page;
        state.pages = d.pages;
        $('rows').replaceChildren(...d.items.map((r) => el('tr', {},
            el('td', {}, el('code', {}, r.sn), r.missing ? el('div', { class: 'small text-danger' }, 'tidak ada lagi di ACS') : null),
            el('td', {}, r.model || '-', el('div', { class: 'small text-muted' }, r.vendor || '')),
            el('td', {}, r.pppoe || '-'),
            el('td', {}, statusCell(r)),
            el('td', {}, r.rx === null ? '-' : r.rx + ' dBm'),
            el('td', {}, r.customer_id ? el('a', { href: '/admin/billing/customers/' + encodeURIComponent(r.customer_id) }, r.customer_name) : badge('secondary', 'Belum terhubung')),
            el('td', { class: 'text-end text-nowrap' },
                rights.reboot && !r.missing ? el('button', { class: 'btn btn-sm btn-outline-success me-1', title: 'Panggil modem sekarang', onclick: (ev) => summon(r, ev.currentTarget) }, 'Summon') : null,
                (rights.wifi || rights.reboot) && !r.missing ? el('button', { class: 'btn btn-sm btn-primary me-1', onclick: () => openModal('Aksi modem ' + r.sn, el('p', { class: 'small text-muted mb-0' }, r.customer_name || 'Belum terhubung ke pelanggan'), window.acsliteActions(r, rights)) }, 'Aksi') : null,
                canLink ? el('button', { class: 'btn btn-sm btn-outline-primary me-1', onclick: () => pick(r) }, r.customer_id ? 'Pindahkan' : 'Hubungkan') : null,
                canLink && r.customer_id ? el('button', { class: 'btn btn-sm btn-outline-danger me-1', onclick: run(() => remove(r)) }, 'Lepas') : null,
                el('button', { class: 'btn btn-sm btn-outline-secondary', onclick: run(() => showHistory(r)) }, 'Riwayat'),
                canLink && (!r.online || r.missing) ? el('button', { class: 'btn btn-sm btn-outline-danger ms-1', title: 'Hapus modem lama dari daftar Billing', onclick: run(() => destroy(r)) }, el('i', { class: 'bi bi-trash' }), ' Hapus') : null)
        )));
        if (!d.items.length) $('rows').replaceChildren(el('tr', {}, el('td', { colspan: '7', class: 'text-center text-muted py-4' }, 'Belum ada perangkat. Tekan Sinkronkan.')));
        $('count').textContent = `${d.total} perangkat · halaman ${d.page} dari ${d.pages}`;
        $('prev').disabled = d.page <= 1;
        $('next').disabled = d.page >= d.pages;
    }
    const refresh = async () => { await Promise.all([loadRows(), loadStatus()]); };

    async function summon(device, button) {
        button.disabled = true;
        button.replaceChildren(el('span', { class: 'spinner-border spinner-border-sm' }), ' Memanggil…');
        try {
            const r = await api(`/devices/${encodeURIComponent(device.sn)}/summon`, { method: 'POST', body: {} });
            const verdict = r.newerSn ? ['warning', 'Kemungkinan modem lama (sudah diganti)']
                : r.active === true ? ['success', 'Modem AKTIF'] : r.active === false ? ['danger', 'Modem TIDAK AKTIF'] : ['warning', 'Belum bisa dipastikan'];
            openModal('Summon ' + (device.customer_name || device.sn),
                el('div', { class: `alert alert-${verdict[0]} fw-semibold` }, verdict[1]),
                el('ul', { class: 'small mb-0' },
                    el('li', {}, r.answered ? 'Modem menjawab panggilan dan melapor sekarang.' : r.rejected ? 'Ada jawaban dari alamat modem, tetapi panggilan ditolak (username/password panggilan tidak cocok).' : 'Modem tidak menjawab panggilan.'),
                    el('li', {}, r.pppoe === true ? 'Sesi PPPoE aktif di MikroTik.' : r.pppoe === false ? 'Tidak ada sesi PPPoE di MikroTik.' : 'Sesi PPPoE tidak bisa diperiksa.'),
                    r.newerSn ? el('li', {}, `Ada modem lain yang lebih baru untuk pelanggan/PPPoE ini (${r.newerSn}), jadi sesi PPPoE itu kemungkinan milik modem baru. Modem ini bisa dihapus.`) : null,
                    el('li', {}, 'Laporan terakhir ke ACS: ' + when(r.lastInform))));
            await loadRows();
        } catch (e) { alert(e.message); } finally {
            button.disabled = false;
            button.replaceChildren('Summon');
        }
    }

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

    async function destroy(device) {
        const lines = [`Hapus modem ${device.sn}${device.customer_name ? ' milik ' + device.customer_name : ''} dari Billing?`, '',
            device.customer_name ? '• Tautan ke pelanggan ikut dilepas.' : null,
            '• Modem tidak muncul lagi saat sinkron, kecuali melapor lagi ke ACS.',
            '• Data di panel ACS Lite tidak berubah.',
            device.session === true && !device.newer_sn ? '\nPERHATIAN: sesi PPPoE pelanggan ini masih aktif. Pastikan modem ini memang sudah diganti.' : null];
        if (!confirm(lines.filter((x) => x !== null).join('\n'))) return;
        await api(`/devices/${encodeURIComponent(device.sn)}`, { method: 'DELETE' });
        await refresh();
    }

    async function showHistory(device) {
        const list = await api(`/devices/${encodeURIComponent(device.sn)}/history`);
        const words = { link: 'Dihubungkan', move: 'Dipindahkan', unlink: 'Dilepas', remove: 'Dihapus dari Billing' };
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

    const form = $('config');
    if (form) {
        const values = () => ({ url: $('cfgUrl').value.trim(), token: $('cfgToken').value.trim(), ca: $('cfgCa').value.trim(), customerControl: $('cfgControl').checked, syncIntervalMin: $('cfgInterval').value, enabled: $('cfgEnabled').checked });
        const say = (message, kind) => { $('cfgResult').textContent = message; $('cfgResult').className = 'small text-' + (kind || 'muted'); };
        const attempt = (fn) => async (e) => {
            e.preventDefault();
            if (!form.reportValidity()) return;
            try { await fn(); } catch (error) { say(error.message, 'danger'); }
        };
        form.addEventListener('submit', attempt(async () => {
            await api('/config', { method: 'POST', body: values() });
            location.reload(); // menu dan peringatan mengikuti pengaturan baru
        }));
        $('cfgTest').addEventListener('click', attempt(async () => {
            say('Menghubungi ACS Lite…');
            const r = await api('/config/test', { method: 'POST', body: values() });
            say(r.acs ? `Terhubung. ${r.devices} perangkat.` : 'Panel menjawab, tetapi mesin ACS tidak.', r.acs ? 'success' : 'warning');
        }));
        run(async () => {
            const c = await api('/config');
            $('cfgUrl').value = c.url;
            $('cfgCa').value = c.ca || '';
            $('cfgControl').checked = !!c.customerControl;
            $('cfgInterval').value = c.syncIntervalMin;
            $('cfgEnabled').checked = c.enabled || !c.url;
            if (c.tokenSet) { $('cfgToken').placeholder = 'tersimpan'; $('cfgTokenHint').textContent = 'Kosongkan bila tidak diganti.'; }
        })();
    }

    let timer = null;
    $('q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run(() => { state.q = $('q').value.trim(); state.page = 1; return loadRows(); }), 300); });
    $('filter').addEventListener('change', run(() => { state.filter = $('filter').value; state.page = 1; return loadRows(); }));
    $('statusFilter').addEventListener('change', run(() => { state.status = $('statusFilter').value; state.page = 1; return loadRows(); }));
    if ($('urlCard')) {
        const say = (message, kind = 'muted') => { $('urlResult').textContent = message; $('urlResult').className = `mb-2 text-${kind}`; };
        const STATE = { waiting: ['warning', 'menunggu laporan'], ok: ['success', 'berhasil'], lost: ['danger', 'tidak kembali'], rejected: ['danger', 'ditolak modem'] };
        const send = async (button, fn) => {
            button.disabled = true;
            say('Mengirim…');
            try { say(await fn(), 'success'); await load(); } catch (e) { say(e.message, 'danger'); button.disabled = false; }
        };
        const move = (button, sn, question) => {
            if (!confirm(question)) return;
            send(button, async () => {
                const r = await api('/acs-url/move', { method: 'POST', body: sn ? { sn } : {} });
                return `${r.queued} modem masuk antrean, ${r.skipped} dilewati. Tunggu sampai statusnya "berhasil".`;
            });
        };
        async function load() {
            const o = await api('/acs-url');
            $('urlSummary').textContent = `Tujuan: ${o.target} · sudah lokal: ${o.local} · masih alamat lain: ${o.other} (siap dipindah: ${o.readyCount}) · belum diketahui: ${o.unknown} · berhasil dipindah: ${o.moved}` +
                (o.slow ? ` · ${o.slow} belum bisa karena jeda lapor di atas 15 menit` : '');
            const button = $('urlMove'), n = Math.min(o.batch, o.readyCount);
            button.textContent = o.moved ? `Pindahkan ${n} modem berikutnya` : 'Pindahkan 1 modem uji';
            button.disabled = !!o.blocked || !o.readyCount;
            button.onclick = () => move(button, '', `Ubah URL ACS ${n} modem ke ${o.target}? Modem yang tidak bisa menjangkau alamat itu harus dibuka manual.`);
            if (o.blocked) say(o.blocked, 'danger');
            const cell = (...kids) => el('td', {}, ...kids);
            const moves = o.moves.map((m) => el('tr', {},
                cell(m.name || m.sn), cell(m.old_url), cell(badge(...STATE[m.state])),
                cell(m.state === 'lost' || m.state === 'rejected' ? el('button', { class: 'btn btn-sm btn-outline-secondary', onclick: run(async () => {
                    if (!confirm(`Tandai ${m.name || m.sn} sudah ditangani?`)) return;
                    await api('/acs-url/dismiss', { method: 'POST', body: { sn: m.sn } });
                    say('');
                    await load();
                }) }, 'Sudah ditangani') : null)));
            // satu per satu: admin bisa memilih sendiri modem uji yang dekat dengannya
            const ready = o.blocked ? [] : o.ready.map((r) => el('tr', {},
                cell(r.name || r.sn), cell(r.url), cell(badge('secondary', 'siap')),
                cell(el('button', { class: 'btn btn-sm btn-outline-primary', onclick: (ev) => move(ev.currentTarget, r.sn, `Ubah URL ACS modem ${r.name || r.sn} ke ${o.target}?`) }, 'Pindahkan ini'))));
            $('urlRows').replaceChildren(...moves, ...ready);
        }
        $('urlCard').addEventListener('toggle', () => { if ($('urlCard').open) load().catch((e) => { $('urlSummary').textContent = e.message; }); });
        $('urlRead').addEventListener('click', () => send($('urlRead'), async () => {
            const r = await api('/acs-url/read', { method: 'POST', body: {} });
            $('urlRead').disabled = false;
            return `${r.queued} modem diminta melaporkan URL-nya. Hasil muncul setelah mereka melapor dan Anda menekan Sinkronkan.`;
        }));
    }

    $('intervalForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const seconds = Number($('intervalSeconds').value), button = e.target.querySelector('button'), out = $('intervalResult');
        if (!confirm(`Ubah jeda lapor SEMUA modem menjadi ${seconds} detik?`)) return;
        button.disabled = true;
        out.className = 'col-12 small text-muted';
        out.textContent = 'Memasukkan ke antrean… jangan tutup halaman ini.';
        try {
            const r = await api('/inform-interval', { method: 'POST', body: { seconds } });
            out.className = 'col-12 small text-success';
            out.textContent = `${r.queued} modem masuk antrean, ${r.skipped} dilewati (sudah sama atau tidak didukung), ${r.failed} gagal.`;
        } catch (err) { out.className = 'col-12 small text-danger'; out.textContent = err.message; }
        button.disabled = false;
    });

    if ($('alerts')) {
        const result = (message, bad) => { $('alertResult').textContent = message; $('alertResult').className = 'small ' + (bad ? 'text-danger' : 'text-success'); };
        const show = (a) => {
            $('alertChat').value = a.chatId;
            $('alertMinutes').value = a.minutes;
            $('alertEnabled').checked = a.enabled;
            $('alertState').textContent = a.enabled ? 'aktif' : 'mati';
            $('alertState').className = `badge ms-1 bg-${a.enabled ? 'success' : 'secondary'}-subtle text-${a.enabled ? 'success' : 'secondary'}-emphasis`;
            $('alertToken').textContent = a.tokenSet ? 'Memakai token bot dari Pengaturan > Telegram.' : 'Token bot belum diisi: isi dulu di Pengaturan > Telegram.';
        };
        const form = () => ({ chatId: $('alertChat').value.trim(), minutes: Number($('alertMinutes').value), enabled: $('alertEnabled').checked });
        $('alerts').addEventListener('submit', async (e) => {
            e.preventDefault();
            try { show(await api('/alerts', { method: 'POST', body: form() })); result('Tersimpan.'); } catch (err) { result(err.message, true); }
        });
        $('alertTest').addEventListener('click', async () => {
            result('Mengirim…');
            try { await api('/alerts/test', { method: 'POST', body: form() }); result('Pesan tes terkirim. Cek Telegram.'); } catch (err) { result(err.message, true); }
        });
        run(async () => show(await api('/alerts')))();
    }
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
