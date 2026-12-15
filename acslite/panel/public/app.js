/* ACS Lite — antarmuka. Semua teks dari server/perangkat dipasang sebagai text node (tanpa innerHTML). */
(() => {
    'use strict';
    const root = document.getElementById('root');
    const icon = window.icon;
    const RANK = { viewer: 1, operator: 2, admin: 3 };
    const ROLE_LABEL = { viewer: 'Viewer (hanya lihat)', operator: 'Operator (aksi perangkat)', admin: 'Admin (semua)' };
    const ROLE_SHORT = { viewer: 'Viewer', operator: 'Operator', admin: 'Admin' };
    const TYPE_LABEL = { text: 'Teks', dbm: 'Daya optik (dBm)', temp: 'Suhu (°C)', duration: 'Durasi', sum: 'Jumlah' };
    const phone = window.matchMedia('(max-width: 575px)');

    let me = null, shell = null, view = null, timer = null, autoRefresh = false;
    let routeSeq = 0, currentPage = '';
    const filter = { q: '', status: '', page: 1, per: 25, sort: 'lastInform', dir: 'desc' };
    const selected = new Set();
    const expanded = new Set();
    const issueFilter = { level: '', category: '' };
    let forceStats = false;
    let auditQuery = '';

    /* ---------- util ---------- */
    function h(tag, attrs, ...kids) {
        const el = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (v == null || v === false) continue;
            if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
            else if (k === 'class') el.className = v;
            else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') el[k] = v;
            else el.setAttribute(k, v === true ? '' : v);
        }
        el.append(...kids.flat(Infinity).filter(x => x != null && x !== false && x !== '').map(x => x instanceof Node ? x : String(x)));
        return el;
    }
    const can = role => me && RANK[me.role] >= RANK[role];
    const when = v => { const t = new Date(v); return !v || isNaN(t) ? '-' : t.toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }); };
    const ago = v => {
        const s = Math.round((Date.now() - new Date(v).getTime()) / 1000);
        if (!v || isNaN(s)) return 'belum pernah';
        return s < 60 ? 'baru saja' : s < 3600 ? Math.floor(s / 60) + ' menit lalu' : s < 86400 ? Math.floor(s / 3600) + ' jam lalu' : Math.floor(s / 86400) + ' hari lalu';
    };
    const dur = v => { const n = parseInt(v, 10); if (isNaN(n)) return ''; return (n >= 86400 ? Math.floor(n / 86400) + ' hr ' : '') + Math.floor(n % 86400 / 3600) + ' j ' + Math.floor(n % 3600 / 60) + ' m'; };
    const rxClass = v => v == null ? 'mut' : v < -27 || v > -8 ? 'bad' : v < -25 ? 'warn' : 'good';
    const rxText = v => v == null ? '-' : v.toFixed(2) + ' dBm';
    // nilai parameter virtual sesuai tipenya
    const show = (type, v) => v == null || v === '' ? h('span', { class: 'mut' }, '-')
        : type === 'dbm' ? h('span', { class: 'num ' + (v < 0 ? rxClass(v) : '') }, rxText(v))
            : type === 'temp' ? h('span', { class: 'num ' + (v >= 65 ? 'warn' : '') }, v + ' °C')
                : h('span', null, type === 'duration' ? dur(v) : String(v));
    const badge = (kind, text) => h('span', { class: 'badge ' + kind }, text);
    const statusBadge = d => !d.lastInform ? badge('', 'Unknown') : d.online ? badge('ok', 'Online') : badge('bad', 'Offline');

    function toast(message, type) {
        const t = h('div', { class: 'toast ' + (type || 'ok') }, icon(type === 'bad' ? 'offline' : type === 'warn' ? 'alert' : 'check'), h('span', null, message));
        document.getElementById('toasts').append(t);
        setTimeout(() => t.remove(), 5000);
    }
    async function api(path, options = {}) {
        const method = options.method || 'GET';
        let res;
        try {
            res = await fetch('/api' + path, {
                method, cache: 'no-store',
                headers: { 'X-Requested-With': 'panel', ...(autoRefresh || options.idle ? { 'X-Idle': '1' } : {}), ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
                body: options.body ? JSON.stringify(options.body) : undefined
            });
        } catch { throw new Error('Panel tidak bisa dihubungi. Periksa koneksi Anda.'); }
        const data = await res.json().catch(() => ({}));
        if (res.status === 401 && path !== '/login') { showLogin(me ? 'Sesi berakhir, silakan masuk lagi.' : ''); throw new Error('401'); }
        if (!res.ok) throw new Error(data.error || 'Status ' + res.status);
        return data;
    }
    // Jalankan aksi: tombol pemicu menunjukkan proses, kesalahan jadi notifikasi
    const run = fn => async (...a) => {
        const button = a[0] && a[0].currentTarget instanceof HTMLButtonElement ? a[0].currentTarget : null;
        if (button) { if (button.classList.contains('loading')) return; button.classList.add('loading'); button.setAttribute('aria-busy', 'true'); }
        try { await fn(...a); } catch (e) { if (e.message !== '401') toast(e.message, 'bad'); }
        finally { if (button) { button.classList.remove('loading'); button.removeAttribute('aria-busy'); } }
    };

    /* ---------- komponen ---------- */
    const btn = (label, onclick, { kind = '', ic, disabled } = {}) =>
        h('button', { type: 'button', class: 'btn ' + kind, onclick, disabled }, ic ? icon(ic, 16) : null, h('span', null, label));
    const iconBtn = (ic, title, onclick, kind = '', disabled = false) => h('button', { type: 'button', class: 'btn icon ' + kind, onclick, title, 'aria-label': title, disabled }, icon(ic));
    const card = (title, body, tools) => h('section', { class: 'card' }, title ? h('header', null, h('h3', null, title), tools) : null, body);
    const emptyState = (ic, title, hint, action) => h('div', { class: 'empty' }, h('span', { class: 'empty-ic' }, icon(ic, 26)), h('b', null, title), hint ? h('p', null, hint) : null, action);
    const table = (heads, rows, empty) => rows.length ? h('div', { class: 'scroll' }, h('table', { class: 'data stack' },
        h('thead', null, h('tr', null, heads.map(t => h('th', { scope: 'col' }, t)))),
        h('tbody', null, rows))) : empty;
    const td = (label, ...kids) => h('td', { 'data-l': label }, h('div', { class: 'cell' }, ...kids));
    const field = (label, input, hint) => h('label', { class: 'field' }, h('span', null, label), input, hint ? h('small', null, hint) : null);
    const check = (input, label) => h('label', { class: 'check' }, input, h('span', null, label));
    const kv = rows => h('dl', null, rows.map(([k, v]) => [h('dt', null, k), h('dd', null, v === '' || v == null ? '-' : v)]));
    const skeleton = () => h('div', { class: 'skeleton', role: 'status', 'aria-label': 'Memuat' },
        h('div', { class: 'stats' }, [1, 2, 3, 4].map(() => h('div', { class: 'sk sk-card' }))), h('div', { class: 'card pad' }, [1, 2, 3, 4, 5].map(() => h('div', { class: 'sk sk-line' }))));
    const chips = (options, value, onpick, label) => h('div', { class: 'chips', role: 'group', 'aria-label': label }, options.map(([v, text, count]) =>
        h('button', { type: 'button', class: v === value ? 'on' : '', 'aria-pressed': String(v === value), onclick: () => onpick(v) }, text, count == null ? null : h('em', null, count))));

    /* menu aksi melayang */
    let openMenu = null;
    function closeMenu() { if (openMenu) { openMenu.el.remove(); openMenu.anchor.setAttribute('aria-expanded', 'false'); openMenu = null; } }
    function menu(anchor, items) {
        if (openMenu && openMenu.anchor === anchor) return closeMenu();
        closeMenu();
        const el = h('div', { class: 'menu', role: 'menu' }, items.filter(Boolean).map(i => i.head ? h('div', { class: 'menu-head' }, i.head)
            : h('button', { type: 'button', role: 'menuitem', class: i.danger ? 'danger' : '', onclick: () => { closeMenu(); i.run(); } }, icon(i.ic, 16), h('span', null, i.label))));
        (anchor.closest('dialog') || document.body).append(el);
        const a = anchor.getBoundingClientRect(), m = el.getBoundingClientRect();
        el.style.left = Math.max(8, Math.min(a.right - m.width, innerWidth - m.width - 8)) + 'px';
        el.style.top = (a.bottom + m.height + 8 > innerHeight ? Math.max(8, a.top - m.height - 4) : a.bottom + 4) + 'px';
        anchor.setAttribute('aria-expanded', 'true');
        openMenu = { el, anchor };
        const first = el.querySelector('button');
        if (first) first.focus({ preventScroll: true });
    }
    document.addEventListener('click', e => { if (openMenu && !openMenu.el.contains(e.target) && !openMenu.anchor.contains(e.target)) closeMenu(); });
    document.addEventListener('keydown', e => { if (e.key !== 'Escape') return; if (openMenu) closeMenu(); else setNav(false); });
    window.addEventListener('resize', closeMenu);
    window.addEventListener('scroll', closeMenu, { passive: true });

    /* dialog */
    function dialog(title, body, foot, drawer) {
        closeMenu();
        const d = h('dialog', { class: drawer ? 'drawer' : 'modal', 'aria-label': title });
        const close = () => d.close();
        d.append(h('div', { class: 'dlg-head' }, h('h2', null, title), iconBtn('close', 'Tutup', close)),
            h('div', { class: 'dlg-body' }, body));
        if (foot) d.append(h('div', { class: 'dlg-foot' }, foot(close)));
        d.addEventListener('close', () => d.remove());
        d.addEventListener('click', e => { if (e.target === d) close(); }); // klik latar
        document.body.append(d);
        d.showModal();
        return d;
    }
    // dialog berformulir: validasi bawaan browser, Enter mengirim, tombol menunjukkan proses
    function formDialog(title, body, submitLabel, onSubmit, kind = 'primary') {
        closeMenu();
        const submit = h('button', { type: 'submit', class: 'btn ' + kind }, h('span', null, submitLabel));
        const d = h('dialog', { class: 'modal', 'aria-label': title });
        const close = () => d.close();
        d.append(h('form', {
            onsubmit: async e => {
                e.preventDefault();
                if (submit.classList.contains('loading')) return;
                submit.classList.add('loading');
                try { await onSubmit(close); } catch (x) { if (x.message !== '401') toast(x.message, 'bad'); }
                submit.classList.remove('loading');
            }
        }, h('div', { class: 'dlg-head' }, h('h2', null, title), iconBtn('close', 'Tutup', close)),
        h('div', { class: 'dlg-body' }, body), h('div', { class: 'dlg-foot' }, btn('Batal', close), submit)));
        d.addEventListener('close', () => d.remove());
        document.body.append(d);
        d.showModal();
        return d;
    }
    function confirmBox(title, message, okLabel) {
        return new Promise(resolve => {
            let answer = false;
            const d = dialog(title, h('p', null, message), close => [btn('Batal', close), btn(okLabel, () => { answer = true; close(); }, { kind: 'danger solid' })]);
            d.addEventListener('close', () => resolve(answer));
        });
    }

    const catalog = window.Catalog({ h, api, run, toast, btn, iconBtn, card, table, td, field, check, formDialog, dialog, confirmBox, badge, emptyState, kv, can, show, when, icon, reload: () => run(route)() });

    /* ---------- login ---------- */
    function showLogin(message) {
        me = null; shell = null; currentPage = ''; clearInterval(timer); selected.clear(); expanded.clear(); closeMenu();
        document.body.classList.remove('nav-open');
        document.querySelectorAll('dialog').forEach(d => d.remove());
        document.title = 'Masuk — ACS Lite · MediaTech Digital';
        const year = new Date().getFullYear();
        const user = h('input', { id: 'u', autocomplete: 'username', required: true, autocapitalize: 'none', placeholder: 'Masukkan username admin' });
        const pass = h('input', { id: 'p', type: 'password', autocomplete: 'current-password', required: true, placeholder: 'Masukkan kata sandi' });
        const code = h('input', { id: 'c', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, placeholder: 'Kode 6 digit (Google Authenticator)' });
        const peek = h('button', { type: 'button', class: 'login-peek', 'aria-label': 'Tampilkan password', onclick: () => { pass.type = pass.type === 'password' ? 'text' : 'password'; } }, icon('eye', 17));
        const err = h('div', { class: 'form-error', role: 'alert' }, message || '');
        const submit = h('button', { type: 'submit', class: 'btn primary block login-submit' }, h('span', null, 'Masuk ke Dasbor'), icon('right', 16));
        const wrapInput = (ic, input, tail) => h('span', { class: 'login-input' }, h('span', { class: 'login-ic' }, icon(ic, 16)), input, tail || null);
        const hero = h('section', { class: 'login-hero', 'aria-hidden': 'true' },
            h('div', { class: 'login-logo' }, h('span', { class: 'logo' }, icon('router', 20)), h('span', { class: 'login-logo-text' }, 'MediaTech ', h('b', null, 'Digital'))),
            h('div', { class: 'login-copy' },
                h('div', { class: 'login-eyebrow' }, h('span', { class: 'login-bar' }), 'ACS LITE · TR-069 PORTAL'),
                h('h2', null, 'Pusat Kendali Modem & Jaringan ONU', h('span', { class: 'login-dot' }, '.')),
                h('p', null, 'Pantau sinyal optik, kelola konfigurasi WiFi & WAN, autentikasi CWMP, dan pemeliharaan perangkat dalam satu dasbor terpusat.'),
                h('div', { class: 'login-accent' })),
            h('div', { class: 'login-copy-foot' }, `© ${year} MediaTech Digital. Hak cipta dilindungi.`));
        const fCode = field('Kode 2FA', wrapInput('shield', code), 'Diisi bila panel dibuka lewat alamat IP atau domain.');
        const form = h('form', {
            onsubmit: async e => {
                e.preventDefault();
                err.textContent = '';
                submit.classList.add('loading');
                try { me = await api('/login', { method: 'POST', body: { username: user.value, password: pass.value, code: code.value } }); showApp(); }
                catch (x) { err.textContent = x.message; pass.value = ''; code.value = ''; submit.classList.remove('loading'); }
            }
        },
            h('div', { class: 'login-kicker' }, 'ADMINISTRATOR PORTAL'),
            h('h1', null, 'Masuk Akun Admin'),
            h('p', { class: 'login-sub' }, 'Masukkan kredensial administrator untuk mengakses panel pengelolaan ACS Lite.'),
            field('Username', wrapInput('user', user)),
            field('Kata Sandi', wrapInput('key', pass, peek)),
            fCode,
            submit,
            err,
            h('p', { class: 'login-foot' }, `© ${year} MediaTech Digital`));
        root.replaceChildren(h('main', { class: 'login' }, hero, h('section', { class: 'login-pane' }, form)));
        fetch('/api/login-config').then(r => r.ok ? r.json() : null).then(cfg => { if (cfg && cfg.totp === false) fCode.hidden = true; }).catch(() => {});
        user.focus();
    }

    /* ---------- kerangka ---------- */
    async function pageBilling(put) {
        const s = await api('/billing-token');
        const shown = h('div');
        const create = run(async () => {
            if (s.set && !await confirmBox('Buat token baru', 'Token lama langsung tidak berlaku. Billing harus diisi token yang baru.', 'Buat baru')) return;
            const { token } = await api('/billing-token', { method: 'POST' });
            const input = h('input', { value: token, readonly: true, 'aria-label': 'Token integrasi', onclick: e => e.target.select() });
            shown.replaceChildren(h('p', { class: 'hint' }, 'Salin sekarang, token tidak akan ditampilkan lagi. Tempel di Billing: ACS Lite, Pengaturan koneksi.'), input,
                btn('Salin', run(async () => { await navigator.clipboard.writeText(token); toast('Token disalin.'); }), { kind: 'sm', ic: 'check' }));
        });
        const revoke = run(async () => {
            if (!await confirmBox('Cabut token', 'Billing tidak bisa mengambil data sampai diberi token baru.', 'Cabut')) return;
            await api('/billing-token/revoke', { method: 'POST' });
            toast('Token dicabut.');
            run(route)();
        });
        const allow = run(async () => {
            if (!s.write && !await confirmBox('Izinkan Billing mengubah modem', 'Billing bisa mengganti nama dan password WiFi serta me-restart modem atas permintaan pelanggan.', 'Izinkan')) return;
            await api('/billing-token/write', { method: 'POST', body: { allow: !s.write } });
            toast(s.write ? 'Izin dicabut.' : 'Billing diizinkan.');
            run(route)();
        });
        put(card('Token untuk Billing', h('div', { class: 'billing-token' },
            h('p', null, s.set ? 'Token aktif, dibuat ' + when(s.createdAt) + ' oleh ' + s.createdBy + '.' : s.env ? 'Memakai token dari BILLING_API_TOKEN.' : 'Belum ada token.'),
            h('div', { class: 'acts' }, btn(s.set ? 'Buat token baru' : 'Buat token', create, { kind: 'primary', ic: 'plus' }), s.set ? btn('Cabut', revoke, { kind: 'danger', ic: 'trash' }) : null),
            s.set ? h('p', null, s.write ? 'Billing boleh mengganti WiFi dan me-restart modem.' : 'Billing hanya bisa membaca data modem.') : null,
            s.set ? h('div', { class: 'acts' }, btn(s.write ? 'Cabut izin ubah modem' : 'Izinkan ubah WiFi dan restart', allow, { ic: s.write ? 'close' : 'check' })) : null,
            shown)));
    }
    async function pageUpdate(put) {
        const s = await api('/update');
        if (!s.ready) {
            put(card('Pembaruan', emptyState('refresh', 'Tombol pembaruan belum aktif', 'Server ini dipasang dari paket, bukan dari git. Ikuti bagian "Ambil dari GitHub" di panduan.')));
            return;
        }
        const busy = s.pending || (s.status && s.status.state === 'berjalan');
        const checkNow = run(async () => {
            const c = await api('/update/check', { method: 'POST' });
            toast(c.available ? 'Pembaruan tersedia: ' + c.latest : 'Sudah versi terbaru (' + c.latest + ').');
            run(route)();
        });
        const start = run(async () => {
            if (!await confirmBox('Perbarui ACS Lite', 'Layanan berhenti sebentar selama pemasangan dan Anda perlu masuk lagi. Data dicadangkan lebih dulu.', 'Perbarui')) return;
            await api('/update', { method: 'POST' });
            toast('Pembaruan dimulai.');
            run(route)();
        });
        const chk = s.check;
        const checkInfo = chk ? h('p', null,
            badge(chk.available ? 'warn' : 'ok', chk.available ? 'Pembaruan tersedia: ' + chk.latest : 'Sudah versi terbaru (' + chk.latest + ')'),
            chk.available && chk.message ? ' ' + chk.message : '',
            chk.available && chk.date ? ' (' + when(chk.date) + ')' : '',
            ' · dicek ' + when(chk.checkedAt)) : null;
        const shown = put(card('Pembaruan', h('div', { class: 'billing-token' },
            h('p', null, 'Versi terpasang: ' + s.version),
            checkInfo,
            s.status ? h('p', null, s.status.message + ' (' + when(s.status.at) + ')') : null,
            h('div', { class: 'acts' },
                btn('Cek pembaruan', checkNow, { ic: 'search', disabled: busy }),
                btn(busy ? 'Sedang memperbarui' : 'Perbarui sekarang', start, { kind: 'primary', ic: 'refresh', disabled: busy })),
            s.log ? h('pre', { class: 'update-log' }, s.log) : null)));
        // selama pemasangan panel dimulai ulang; muat ulang sampai kembali
        if (busy && shown) setTimeout(() => { if (me && currentPage === 'update') run(route)(); }, 5000);
        if (pageUpdate.last && pageUpdate.last !== s.version) location.reload();
        pageUpdate.last = s.version;
    }
    const acsUrlState = { tab: 'public_ip', q: '', picked: new Set() };
    async function pageAcsUrl(put) {
        const data = await api('/acs-url');
        const c = data.counts || {};
        // bersihkan pilihan yang sudah tidak memenuhi syarat
        const eligible = new Set(data.devices.filter(d => d.movable).map(d => d.sn));
        for (const sn of [...acsUrlState.picked]) if (!eligible.has(sn)) acsUrlState.picked.delete(sn);
        if (acsUrlState.tab === 'public_ip' && !c.public_ip && c.unknown) acsUrlState.tab = 'all';

        const KIND_LABEL = {
            public_ip: ['IP Publik', 'warn'],
            local_other: ['IP Lokal lain', 'warn'],
            domain: ['Domain (dilindungi)', 'neutral'],
            target: ['Sudah lokal', 'ok'],
            unknown: ['Belum diketahui', 'neutral']
        };
        const tabs = [
            ['public_ip', `IP Publik (${c.public_ip || 0})`],
            ['domain', `Domain (${c.domain || 0})`],
            ['local_other', `Lokal lain (${c.local_other || 0})`],
            ['target', `Sudah lokal (${c.target || 0})`],
            ['unknown', `Belum diketahui (${c.unknown || 0})`],
            ['all', `Semua (${c.total || 0})`]
        ];
        const moveBtn = btn('', null, { kind: 'primary', ic: 'refresh' });
        const syncMove = () => {
            const n = acsUrlState.picked.size;
            moveBtn.querySelector('span').textContent = n ? `Pindahkan ke lokal (${n})` : 'Pindahkan ke lokal';
            moveBtn.disabled = !n || !data.target;
        };
        const maxBatch = data.maxBatch || 20;
        const doMove = async serials => {
            if (!serials.length) return;
            const list = serials.slice(0, maxBatch);
            const label = list.length === 1 ? `modem ${list[0]}` : `${list.length} modem terpilih`;
            const ok = await confirmBox('Pindahkan URL ACS ke Lokal',
                `Ubah URL ACS ${label} menjadi ${data.target}? Pastikan modem dapat menjangkau alamat lokal tersebut. Modem yang memakai domain otomatis dilewati.`,
                'Kirim ke modem');
            if (!ok) return;
            const res = await api('/acs-url/move', { method: 'POST', body: { serials: list } });
            const q = (res.results || []).filter(x => x.status === 'queued').length;
            const sk = (res.results || []).filter(x => x.status === 'skipped').length;
            const fl = (res.results || []).filter(x => x.status === 'failed').length;
            for (const sn of list) acsUrlState.picked.delete(sn);
            toast(`Antre: ${q}` + (sk ? `, dilewati: ${sk}` : '') + (fl ? `, gagal: ${fl}` : ''));
            run(route)();
        };
        moveBtn.onclick = run(() => doMove([...acsUrlState.picked]));
        syncMove();

        const readAll = run(async () => {
            const onlyUnknown = (c.unknown || 0) > 0 && (c.unknown || 0) < (c.total || 0);
            const ok = await confirmBox('Baca URL ACS Modem',
                onlyUnknown
                    ? `Kirim permintaan baca ManagementServer.URL ke ${c.unknown} modem yang URL-nya belum diketahui? Hasil muncul setelah modem melapor.`
                    : 'Kirim permintaan baca ManagementServer.URL ke semua modem TR-098? Hasil muncul setelah modem melapor.',
                'Baca sekarang');
            if (!ok) return;
            const r = await api('/acs-url/read', { method: 'POST', body: { onlyUnknown } });
            toast(`Permintaan baca URL masuk antrean untuk ${r.queued} modem.`);
        });

        const search = h('input', { type: 'search', placeholder: 'Cari serial, PPPoE, model, atau URL…', value: acsUrlState.q, 'aria-label': 'Cari modem' });
        const applySearch = () => { if (search.value.trim() === acsUrlState.q) return; acsUrlState.q = search.value.trim(); run(route)(); };
        search.addEventListener('keydown', e => { if (e.key === 'Enter') applySearch(); });
        search.addEventListener('search', applySearch);

        const q = acsUrlState.q.toLowerCase();
        const rows = data.devices.filter(d => (acsUrlState.tab === 'all' || d.kind === acsUrlState.tab)
            && (!q || [d.sn, d.pppoe, d.model, d.url, d.ip].join(' ').toLowerCase().includes(q)));

        const tabBar = h('div', { class: 'chips' }, tabs.map(([id, text]) => h('button', {
            type: 'button', class: 'chip' + (acsUrlState.tab === id ? ' on' : ''),
            onclick: () => { acsUrlState.tab = id; run(route)(); }
        }, text)));

        const movableRows = rows.filter(d => d.movable);
        const pickBatch = movableRows.length ? btn(`Pilih ${Math.min(movableRows.length, maxBatch)} sekaligus`, () => {
            acsUrlState.picked.clear();
            for (const d of movableRows.slice(0, maxBatch)) acsUrlState.picked.add(d.sn);
            run(route)();
        }, { ic: 'check' }) : null;
        const clearPick = acsUrlState.picked.size ? btn('Batal pilih', () => { acsUrlState.picked.clear(); run(route)(); }) : null;

        const body = rows.length ? table(
            ['Pilih', 'Status', 'Serial', 'Model / PPPoE', 'URL ACS Saat Ini', 'Aksi'],
            rows.map(d => {
                const [lbl, tone] = KIND_LABEL[d.kind] || ['-', 'neutral'];
                const cb = h('input', {
                    type: 'checkbox', disabled: !d.movable, checked: acsUrlState.picked.has(d.sn),
                    title: d.kind === 'domain' ? 'URL domain dilindungi, tidak diubah' : d.movable ? 'Pilih ' + d.sn : '',
                    onchange: e => {
                        if (e.target.checked) {
                            if (acsUrlState.picked.size >= maxBatch) { e.target.checked = false; toast(`Maksimal ${maxBatch} modem sekali kirim.`); return; }
                            acsUrlState.picked.add(d.sn);
                        } else acsUrlState.picked.delete(d.sn);
                        syncMove();
                    }
                });
                const act = h('div', { class: 'acts' },
                    btn('Summon', run(() => summonModem(d.sn)), { kind: 'sm', ic: 'activity' }),
                    d.movable
                        ? btn('Uji 1 modem', run(() => doMove([d.sn])), { kind: 'sm', ic: 'refresh' })
                        : d.kind === 'unknown'
                            ? btn('Baca URL', run(async () => { const r = await api('/acs-url/read', { method: 'POST', body: { sn: d.sn } }); toast(r.immediate ? 'Permintaan dikirim ke ' + d.sn : 'Masuk antrean untuk ' + d.sn); }), { kind: 'sm', ic: 'search' })
                            : d.kind === 'domain' ? h('span', { class: 'mut' }, 'Dilindungi') : null);
                return h('tr', null,
                    td('Pilih', cb),
                    td('Status', badge(d.online ? 'ok' : '', d.online ? 'Online' : 'Offline')),
                    td('Serial', h('button', { type: 'button', class: 'link mono', onclick: () => openDevice(d.sn) }, d.sn)),
                    td('Model / PPPoE', h('div', null, d.model || '-', d.pppoe ? h('small', { class: 'mut', style: 'display:block' }, d.pppoe) : null)),
                    td('URL ACS', h('div', null, badge(tone === 'neutral' ? '' : tone, lbl), ' ', h('span', { class: 'mono' }, d.url || '-'))),
                    td('Aksi', act));
            })) : emptyState('router', 'Tidak ada modem di kategori ini',
            acsUrlState.tab === 'public_ip' && c.unknown ? 'Sebagian modem belum melaporkan URL ACS-nya. Tekan "Baca URL ACS" dulu untuk memeriksa.' : 'Ubah filter atau kata kunci pencarian.');

        put(card('Pindah URL ACS ke Lokal', h('div', { class: 'billing-token' },
            h('p', null, 'Alamat lokal tujuan: ', h('b', { class: 'mono' }, data.target || 'Belum terdeteksi (isi ACS_LAN_URL)'),
                ' · Modem dengan URL domain otomatis dilindungi dan tidak akan diubah. Maksimal ', String(maxBatch), ' modem sekali kirim.'),
            h('div', { class: 'acts' },
                btn('Baca URL ACS', readAll, { ic: 'search' }),
                pickBatch,
                clearPick,
                moveBtn),
            tabBar,
            h('div', { class: 'toolbar' }, search),
            body)));
    }
    const crState = { tab: 'rejected', q: '', picked: new Set(), interval: '300' };
    async function pageCrCheck(put) {
        const [data, iv] = await Promise.all([api('/cr-check'), api('/inform-interval')]);
        const c = data.counts || {};
        const eligible = new Set(data.devices.filter(d => d.canReset).map(d => d.sn));
        for (const sn of [...crState.picked]) if (!eligible.has(sn)) crState.picked.delete(sn);
        if (crState.tab === 'rejected' && !c.rejected && (c.ok || c.timeout || c.untested)) crState.tab = 'all';

        const STAT_LABEL = {
            ok: ['Berhasil', 'ok'],
            rejected: ['Ditolak 401', 'warn'],
            timeout: ['Tidak menjawab', 'bad'],
            untested: ['Belum dicek', '']
        };
        const tabs = [
            ['rejected', `Ditolak 401 (${c.rejected || 0})`],
            ['timeout', `Tidak menjawab (${c.timeout || 0})`],
            ['ok', `Berhasil (${c.ok || 0})`],
            ['untested', `Belum dicek (${c.untested || 0})`],
            ['all', `Semua (${c.total || 0})`]
        ];
        const resetBtn = btn('', null, { kind: 'primary', ic: 'key' });
        const syncReset = () => {
            const n = crState.picked.size;
            resetBtn.querySelector('span').textContent = n ? `Reset CR terpilih (${n})` : 'Reset CR terpilih';
            resetBtn.disabled = !n;
        };
        const doReset = async serials => {
            if (!serials.length) return;
            const list = serials.slice(0, data.maxBatch || 20);
            const label = list.length === 1 ? `modem ${list[0]}` : `${list.length} modem terpilih`;
            const ok = await confirmBox('Reset Kredensial Connection Request',
                `Kosongkan ConnectionRequestUsername dan ConnectionRequestPassword pada ${label}? Tidak mengubah URL/login ACS. Efek berlaku setelah modem melapor berkala berikutnya.`,
                'Kirim reset');
            if (!ok) return;
            const res = await api('/cr-check/reset', { method: 'POST', body: { serials: list } });
            const q = (res.results || []).filter(x => x.status === 'queued').length;
            const fl = (res.results || []).filter(x => x.status === 'failed').length;
            for (const sn of list) crState.picked.delete(sn);
            toast(`Reset CR masuk antrean: ${q} modem` + (fl ? `, gagal: ${fl}` : '') + '. Tunggu 1x lapor berkala lalu Summon lagi.');
            run(route)();
        };
        resetBtn.onclick = run(() => doReset([...crState.picked]));
        syncReset();

        const startScan = autoReset => run(async () => {
            if (autoReset && !await confirmBox('Cek & Auto-Reset Semua 401',
                'Pindai semua modem online dan otomatis kosongkan ConnectionRequestUsername/Password pada setiap modem yang menolak 401? Tidak mengubah URL/login ACS.',
                'Mulai sekarang')) return;
            const r = await api('/cr-check/scan', { method: 'POST', body: { autoReset } });
            toast(autoReset ? `Memeriksa & auto-reset ${r.total} modem online…` : `Memeriksa ${r.total} modem online…`);
            run(route)();
        });
        const pending401 = data.devices.filter(d => d.status === 'rejected' && d.canReset && !d.resetAt).length;
        const resetAll401 = run(async () => {
            if (!await confirmBox('Reset Semua Modem 401',
                `Kosongkan ConnectionRequestUsername/Password pada semua ${pending401} modem yang menolak 401? Efek berlaku pada laporan berkala berikutnya.`,
                'Reset semua')) return;
            const r = await api('/cr-check/reset-all', { method: 'POST', body: {} });
            toast(`Reset CR masuk antrean untuk ${r.queued} modem` + (r.failed ? `, gagal: ${r.failed}` : '') + '.');
            run(route)();
        });

        const search = h('input', { type: 'search', placeholder: 'Cari serial, PPPoE, model, IP…', value: crState.q, 'aria-label': 'Cari modem' });
        const applySearch = () => { if (search.value.trim() === crState.q) return; crState.q = search.value.trim(); run(route)(); };
        search.addEventListener('keydown', e => { if (e.key === 'Enter') applySearch(); });
        search.addEventListener('search', applySearch);

        const q = crState.q.toLowerCase();
        const rows = data.devices.filter(d => (crState.tab === 'all' || d.status === crState.tab)
            && (!q || [d.sn, d.pppoe, d.model, d.ip].join(' ').toLowerCase().includes(q)));

        const tabBar = h('div', { class: 'chips' }, tabs.map(([id, text]) => h('button', {
            type: 'button', class: 'chip' + (crState.tab === id ? ' on' : ''),
            onclick: () => { crState.tab = id; run(route)(); }
        }, text)));

        const selectRejected = c.rejected ? btn(`Pilih ${Math.min(c.rejected, data.maxBatch || 20)} yang ditolak 401`, () => {
            crState.picked.clear();
            for (const d of data.devices.filter(x => x.status === 'rejected' && x.canReset).slice(0, data.maxBatch || 20)) crState.picked.add(d.sn);
            crState.tab = 'rejected';
            run(route)();
        }) : null;

        const body = rows.length ? table(
            ['Pilih', 'Modem', 'Serial', 'Model / PPPoE', 'Hasil Summon', 'Aksi'],
            rows.map(d => {
                const [lbl, tone] = STAT_LABEL[d.status] || ['-', ''];
                const cb = h('input', {
                    type: 'checkbox', disabled: !d.canReset, checked: crState.picked.has(d.sn),
                    onchange: e => {
                        if (e.target.checked) {
                            if (crState.picked.size >= (data.maxBatch || 20)) { e.target.checked = false; toast(`Maksimal ${data.maxBatch || 20} modem sekali kirim.`); return; }
                            crState.picked.add(d.sn);
                        } else crState.picked.delete(d.sn);
                        syncReset();
                    }
                });
                const sec = d.ms != null ? ' (' + (d.ms / 1000).toFixed(1) + ' dtk)' : '';
                const act = h('div', { class: 'acts' },
                    btn('Summon', run(async () => { await summonModem(d.sn); run(route)(); }), { kind: 'sm', ic: 'activity' }),
                    d.canReset && d.status === 'rejected' ? btn('Reset CR', run(() => doReset([d.sn])), { kind: 'sm', ic: 'key' }) : null);
                return h('tr', null,
                    td('Pilih', cb),
                    td('Modem', badge(d.online ? 'ok' : '', d.online ? 'Online' : 'Offline')),
                    td('Serial', h('button', { type: 'button', class: 'link mono', onclick: () => openDevice(d.sn) }, d.sn)),
                    td('Model / PPPoE', h('div', null, d.model || '-', d.pppoe ? h('small', { class: 'mut', style: 'display:block' }, d.pppoe) : null)),
                    td('Hasil Summon', h('div', null, badge(tone, lbl + sec), ' ', d.resetAt ? badge('', 'Reset antre') : null)),
                    td('Aksi', act));
            })) : emptyState('activity', 'Tidak ada modem di kategori ini',
            !c.ok && !c.rejected && !c.timeout ? 'Klik "Cek semua modem online" untuk memeriksa modem mana yang menolak 401.' : 'Ubah filter atau kata kunci pencarian.');

        const progress = data.running
            ? h('p', null, badge('warn', `Memeriksa ${data.done} / ${data.total} modem…` + (data.autoReset ? ` · auto-reset 401: ${data.autoQueued} antre` : '')))
            : data.finishedAt ? h('p', { class: 'mut' }, 'Pemeriksaan terakhir: ' + when(data.finishedAt) + (data.autoReset && data.autoQueued ? ` · auto-reset 401: ${data.autoQueued} antre` : '')) : null;

        const ivSelect = h('select', { 'aria-label': 'Jeda lapor berkala', onchange: e => { crState.interval = e.target.value; } }, [
            ['60', '1 menit (60 dtk — sementara saat uji/migrasi)'],
            ['180', '3 menit (180 dtk)'],
            ['300', '5 menit (300 dtk — disarankan)'],
            ['600', '10 menit (600 dtk)'],
            ['900', '15 menit (900 dtk)'],
            ['1800', '30 menit (1800 dtk)'],
            ['3600', '1 jam (3600 dtk)']
        ].map(([v, t]) => h('option', { value: v, selected: v === crState.interval }, t)));
        const applyInterval = run(async () => {
            const sec = Number(crState.interval);
            const ok = await confirmBox('Ubah Periodic Inform Semua Modem',
                `Atur PeriodicInformInterval semua modem TR-098 menjadi ${sec} detik (${Math.round(sec / 60)} menit)? Modem yang sudah memakai nilai ini dilewati; sisanya berubah pada laporan berkala berikutnya.`,
                'Terapkan');
            if (!ok) return;
            const r = await api('/inform-interval', { method: 'POST', body: { seconds: sec } });
            toast(`Antre: ${r.queued} modem, dilewati: ${r.skipped}` + (r.failed ? `, gagal: ${r.failed}` : '') + '.');
            run(route)();
        });
        const ivSummary = [
            ...(iv.buckets || []).map(b => `${b.seconds >= 3600 ? (b.seconds / 3600) + ' jam' : Math.round(b.seconds / 60) + ' mnt'} (${b.seconds} dtk): ${b.count}`),
            iv.unknown ? `Belum diketahui: ${iv.unknown}` : ''
        ].filter(Boolean).join(' · ') || 'Belum ada data modem.';
        const ivCard = card('Jeda Lapor Berkala (Periodic Inform)', h('div', { class: 'billing-token' },
            h('p', null, 'Ubah jarak lapor semua modem TR-098 sekaligus. Disarankan ', h('b', null, '5 menit (300 dtk)'), ' untuk harian, atau ', h('b', null, '1–3 menit'), ' sementara saat migrasi.'),
            h('p', { class: 'mut' }, 'Saat ini: ' + ivSummary),
            h('div', { class: 'acts' }, ivSelect, btn('Terapkan ke semua modem', applyInterval, { kind: 'primary', ic: 'clock' }))));

        const shown = put(h('div', { class: 'stack' },
            card('Connection Request (Summon)', h('div', { class: 'billing-token' },
                h('p', null, 'Cek modem mana yang menolak panggilan Summon (401), lalu reset kredensial Connection Request-nya agar Summon langsung berhasil tanpa menunggu lapor berkala.'),
                progress,
                h('div', { class: 'acts' },
                    btn(data.running ? `Memeriksa (${data.done}/${data.total})…` : 'Cek & auto-reset 401', startScan(true), { kind: 'primary', ic: 'key', disabled: data.running }),
                    btn('Cek saja', startScan(false), { ic: 'activity', disabled: data.running }),
                    pending401 ? btn(`Reset semua 401 (${pending401})`, resetAll401, { ic: 'key' }) : null,
                    selectRejected,
                    resetBtn),
                tabBar,
                h('div', { class: 'toolbar' }, search),
                body)),
            ivCard));
        if (data.running && shown) setTimeout(() => { if (me && currentPage === 'cr') run(route)(); }, 2000);
    }
    const PAGES = [
        ['dashboard', 'Dashboard', 'viewer', pageDashboard, 'dashboard', 'Pantau'],
        ['devices', 'Perangkat', 'viewer', pageDevices, 'router', 'Pantau'],
        ['issues', 'Kendala', 'viewer', pageIssues, 'alert', 'Pantau'],
        ['templates', 'Template', 'viewer', pageTemplates, 'template', 'Konfigurasi'],
        ['params', 'Parameter Virtual', 'viewer', pageParams, 'sliders', 'Konfigurasi'],
        ['vendors', 'Kategori Modem', 'viewer', put => catalog.pageVendors(put), 'tag', 'Multi-vendor'],
        ['models', 'Model Perangkat', 'viewer', put => catalog.pageModels(put), 'box', 'Multi-vendor'],
        ['registry', 'Parameter Perangkat', 'viewer', put => catalog.pageRegistry(put), 'list', 'Multi-vendor'],
        ['users', 'Pengguna', 'admin', pageUsers, 'users', 'Administrasi'],
        ['cwmp', 'Autentikasi CWMP', 'admin', put => window.CwmpAuth({ h, api, run, toast, btn, card, table, td, field, formDialog, confirmBox, badge, emptyState, reload: () => run(route)(), when }).page(put), 'activity', 'Administrasi'],
        ['acsurl', 'URL ACS Modem', 'admin', pageAcsUrl, 'router', 'Administrasi'],
        ['cr', 'Connection Request', 'admin', pageCrCheck, 'activity', 'Administrasi'],
        ['billing', 'Integrasi Billing', 'admin', pageBilling, 'activity', 'Administrasi'],
        ['audit', 'Audit Log', 'admin', pageAudit, 'history', 'Administrasi'],
        ['update', 'Pembaruan', 'admin', pageUpdate, 'refresh', 'Administrasi']
    ];
    const collapsedPref = () => { try { return localStorage.getItem('sidebar') === 'collapsed'; } catch { return false; } };

    function setNav(open) {
        if (!shell) return;
        const was = shell.classList.contains('nav-open');
        shell.classList.toggle('nav-open', open);
        document.body.classList.toggle('nav-open', open);
        const burger = shell.querySelector('.burger');
        burger.setAttribute('aria-expanded', String(open));
        shell.querySelector('.main').inert = open;
        if (open) shell.querySelector('.drawer-close').focus();
        else if (was) burger.focus({ preventScroll: true });
    }
    window.matchMedia('(min-width: 992px)').addEventListener('change', e => { if (e.matches) setNav(false); });
    const profileMenu = e => menu(e.currentTarget, [
        { head: me.username + ' · ' + ROLE_SHORT[me.role] },
        { ic: 'key', label: 'Ganti password', run: () => { setNav(false); changeOwnPassword(); } },
        { ic: 'logout', label: 'Keluar', run: run(async () => { await api('/logout', { method: 'POST' }); showLogin(); }) }
    ]);
    const avatar = () => h('span', { class: 'avatar' }, me.username.slice(0, 1).toUpperCase());

    function showApp() {
        view = h('div', { class: 'content' });
        const allowed = PAGES.filter(p => can(p[2]));
        const groups = [...new Set(allowed.map(p => p[5]))];
        const aside = h('aside', { 'aria-label': 'Navigasi' },
            h('div', { class: 'brand' }, h('span', { class: 'logo' }, icon('router', 20)), h('span', { class: 'label' }, 'ACS Lite'),
                h('button', { type: 'button', class: 'drawer-close', onclick: () => setNav(false), 'aria-label': 'Tutup menu' }, icon('close'))),
            h('nav', { class: 'nav' }, groups.map(g => [h('div', { class: 'group' }, h('span', null, g)),
                allowed.filter(p => p[5] === g).map(p => h('a', { href: '#' + p[0], title: p[1], onclick: () => setNav(false) }, icon(p[4]), h('span', { class: 'label' }, p[1])))])),
            h('button', { type: 'button', class: 'collapse', title: 'Ciutkan atau lebarkan menu', onclick: () => {
                const c = shell.classList.toggle('collapsed');
                try { localStorage.setItem('sidebar', c ? 'collapsed' : 'open'); } catch { /* mode privat */ }
            } }, icon('sidebar'), h('span', { class: 'label' }, 'Ciutkan menu')),
            h('button', { type: 'button', class: 'who', onclick: profileMenu, 'aria-haspopup': 'menu', title: me.username }, avatar(),
                h('span', { class: 'label' }, h('b', null, me.username), h('small', null, ROLE_SHORT[me.role]))));
        const top = h('header', { class: 'topbar' },
            h('button', { type: 'button', class: 'btn icon burger', onclick: () => setNav(true), 'aria-label': 'Buka menu', 'aria-expanded': 'false' }, icon('menu', 20)),
            h('div', { class: 'title' }, h('small', null, 'ACS Lite'), h('h1', { id: 'page-title' })),
            h('div', { class: 'grow' }),
            h('div', { class: 'conn', id: 'conn', role: 'status', title: 'Memeriksa koneksi ACS' }, h('i'), h('span', null, 'Memeriksa…')),
            h('div', { class: 'updated', id: 'updated' }),
            iconBtn('refresh', 'Muat ulang data', run(async () => { forceStats = true; await route(); await checkStatus(); }), 'ghost'),
            h('button', { type: 'button', class: 'profile', onclick: profileMenu, 'aria-label': 'Menu akun', 'aria-haspopup': 'menu' }, avatar()));
        shell = h('div', { class: 'shell' + (collapsedPref() ? ' collapsed' : '') }, aside,
            h('div', { class: 'overlay', onclick: () => setNav(false) }), h('div', { class: 'main' }, top, h('main', null, view)));
        root.replaceChildren(shell);
        currentPage = '';
        route();
        checkStatus();
        clearInterval(timer);
        timer = setInterval(async () => {
            if (document.hidden) return;
            await checkStatus();
            const busy = openMenu || document.querySelector('dialog') || document.body.classList.contains('nav-open') || ['INPUT', 'SELECT'].includes(document.activeElement.tagName);
            if (busy || !['dashboard', 'devices', 'issues'].includes(currentPage)) return;
            autoRefresh = true;
            try { await route(); } finally { autoRefresh = false; }
        }, 30000);
    }

    async function checkStatus() {
        const el = document.getElementById('conn');
        if (!el) return;
        let s;
        try { s = await api('/status', { idle: true }); } catch (e) { if (e.message === '401') return; s = { ok: false, message: e.message }; }
        el.className = 'conn ' + (s.ok ? 'ok' : 'bad');
        el.title = s.ok ? `ACS terhubung (${s.ms} ms)` : s.message;
        el.lastChild.textContent = s.ok ? 'ACS terhubung' : 'ACS terputus';
    }

    async function route() {
        if (!me || !shell) return;
        const name = location.hash.slice(1) || 'dashboard';
        const page = PAGES.find(p => p[0] === name && can(p[2])) || PAGES[0];
        const seq = ++routeSeq;
        const changed = currentPage !== page[0];
        currentPage = page[0];
        shell.querySelectorAll('.nav a').forEach(a => {
            const on = a.getAttribute('href') === '#' + page[0];
            a.classList.toggle('active', on);
            if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
        });
        document.getElementById('page-title').textContent = page[1];
        document.title = page[1] + ' — ACS Lite';
        if (changed) { view.replaceChildren(skeleton()); window.scrollTo(0, 0); }
        // hasil dari halaman yang sudah ditinggalkan diabaikan
        const target = view;
        const put = (...nodes) => {
            if (seq !== routeSeq || target !== view) return false;
            view.replaceChildren(h('h2', { class: 'page-title' }, page[1]), ...nodes.flat().filter(Boolean));
            document.getElementById('updated').textContent = 'Diperbarui ' + new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
            return true;
        };
        try { await page[3](put); }
        catch (e) {
            if (e.message === '401' || seq !== routeSeq) return;
            if (autoRefresh) return; // data lama tetap ditampilkan
            put(card('', emptyState('alert', 'Data tidak bisa dimuat', e.message, btn('Coba lagi', () => { currentPage = ''; route(); }, { kind: 'primary', ic: 'refresh' }))));
        }
    }
    window.addEventListener('hashchange', () => { document.querySelectorAll('dialog').forEach(d => d.close()); closeMenu(); setNav(false); route(); });
    phone.addEventListener('change', () => { if (me && currentPage === 'devices') route(); });

    function changeOwnPassword() {
        const cur = h('input', { type: 'password', autocomplete: 'current-password', required: true });
        const next = h('input', { type: 'password', autocomplete: 'new-password', minlength: 10, maxlength: 128, required: true });
        const again = h('input', { type: 'password', autocomplete: 'new-password', required: true });
        formDialog('Ganti password', [field('Password lama', cur), field('Password baru', next, 'Minimal 10 karakter.'), field('Ulangi password baru', again)], 'Simpan', async close => {
            if (next.value !== again.value) throw new Error('Password baru tidak sama.');
            await api('/me/password', { method: 'POST', body: { current: cur.value, next: next.value } });
            close(); toast('Password diganti.');
        });
    }

    /* ---------- dashboard ---------- */
    const goDevices = status => { filter.status = status; filter.page = 1; filter.q = ''; location.hash = 'devices'; };
    const goIssues = (category, level = '') => { issueFilter.category = category; issueFilter.level = level; location.hash = 'issues'; };
    async function pageDashboard(put) {
        const o = await api(forceStats ? '/overview?fresh=1' : '/overview');
        forceStats = false;
        window.Dashboard({ h, icon, badge, emptyState, btn, card, kv, table, td, when, ago, goDevices, goIssues, openDevice })(put, o);
    }

    /* ---------- perangkat ---------- */
    const STATUS_FILTERS = [['', 'Semua'], ['online', 'Online'], ['offline', 'Offline'], ['unknown', 'Unknown'], ['attention', 'Perlu perhatian']];
    const deviceQuery = () => new URLSearchParams({ q: filter.q, status: filter.status, page: filter.page, per: filter.per, sort: filter.sort, dir: filter.dir });
    const reload = () => run(route)();

    async function summonModem(sn, noteEl) {
        if (noteEl) noteEl.textContent = 'Memanggil modem (Summon)…';
        const r = await api('/devices/' + encodeURIComponent(sn) + '/summon', { method: 'POST' });
        const sec = ((r.ms || 0) / 1000).toFixed(1) + ' dtk';
        const msg = r.answered
            ? `Modem ${sn} menjawab (${sec}).`
            : r.rejected
                ? `Modem ${sn} merespons tapi kredensial Connection Request ditolak (401, ${sec}).`
                : `Modem ${sn} tidak menjawab Connection Request (${sec}).`;
        if (noteEl) noteEl.textContent = msg;
        toast(msg, r.answered ? 'ok' : 'bad');
        return r;
    }

    const rowActions = (d, e) => menu(e.currentTarget, [
        { ic: 'eye', label: 'Lihat detail', run: () => openDevice(d.sn) },
        can('operator') && { ic: 'activity', label: 'Summon (tes panggil)', run: run(() => summonModem(d.sn)) },
        can('operator') && { ic: 'refresh', label: 'Ambil info terbaru', run: run(async () => { await api('/devices/' + encodeURIComponent(d.sn) + '/info', { method: 'POST' }); toast('Permintaan info masuk antrean.'); }) },
        can('operator') && { ic: 'template', label: 'Terapkan template', run: run(() => applyTemplate([d.sn])) },
        can('operator') && { ic: 'power', label: 'Reboot', danger: true, run: () => rebootDialog(d.sn) }
    ]);

    async function pageDevices(put) {
        const r = await api('/devices?' + deviceQuery());
        filter.page = r.page;

        const bulk = h('div', { class: 'bulk' });
        const syncBulk = () => {
            bulk.hidden = !selected.size;
            bulk.replaceChildren(h('b', null, selected.size + ' dipilih'), h('div', { class: 'grow' }),
                btn('Batal', () => { selected.clear(); reload(); }), btn('Terapkan template', run(() => applyTemplate([...selected])), { kind: 'primary', ic: 'template' }));
        };
        syncBulk();
        const pick = d => !can('operator') ? null : h('input', {
            type: 'checkbox', checked: selected.has(d.sn), 'aria-label': 'Pilih ' + d.sn,
            onchange: e => { e.target.checked ? selected.add(d.sn) : selected.delete(d.sn); const tr = e.target.closest('tr'); if (tr) tr.classList.toggle('picked', e.target.checked); syncBulk(); }
        });
        const open = d => h('button', { type: 'button', class: 'link mono', onclick: () => openDevice(d.sn) }, d.sn);

        const search = h('input', { type: 'search', placeholder: 'Cari serial, model, PPPoE, IP, SSID', value: filter.q, 'aria-label': 'Cari perangkat', enterkeyhint: 'search' });
        const apply = () => { if (search.value.trim() === filter.q) return; filter.q = search.value.trim(); filter.page = 1; reload(); };
        search.addEventListener('keydown', e => { if (e.key === 'Enter') apply(); });
        search.addEventListener('search', apply);

        const sortOptions = [['lastInform', 'Terakhir lapor'], ['status', 'Status'], ['sn', 'Serial'], ['model', 'Model'], ...r.columns.map(c => [c.key, c.label])];
        const sortSelect = h('select', { 'aria-label': 'Urutkan', onchange: e => { filter.sort = e.target.value; filter.page = 1; reload(); } },
            sortOptions.map(([v, t]) => h('option', { value: v, selected: v === filter.sort }, 'Urut: ' + t)));
        const toggleDir = () => { filter.dir = filter.dir === 'asc' ? 'desc' : 'asc'; filter.page = 1; reload(); };
        const sortHead = (key, label, cls = '') => h('th', { scope: 'col', class: cls, 'aria-sort': filter.sort === key ? (filter.dir === 'asc' ? 'ascending' : 'descending') : null },
            h('button', { type: 'button', onclick: () => { if (filter.sort === key) filter.dir = filter.dir === 'asc' ? 'desc' : 'asc'; else { filter.sort = key; filter.dir = 'asc'; } filter.page = 1; reload(); } },
                label, filter.sort === key ? icon(filter.dir === 'asc' ? 'up' : 'down', 13) : null));

        const filtered = filter.q || filter.status;
        const empty = emptyState('router', filtered ? 'Tidak ada perangkat yang cocok' : 'Belum ada perangkat',
            filtered ? 'Ubah kata kunci atau filter.' : 'Arahkan ACS URL modem ke server ini.',
            filtered ? btn('Hapus filter', () => { filter.q = ''; filter.status = ''; filter.page = 1; reload(); }) : null);

        let list;
        if (!r.data.length) list = empty;
        else if (phone.matches) {
            list = h('div', { class: 'device-cards' }, r.data.map(d => {
                const main = ['rx_power', 'pppoe_user'].map(k => r.columns.find(c => c.key === k)).filter(Boolean);
                const rest = r.columns.filter(c => !main.includes(c));
                const more = h('div', { class: 'device-more' }, kv([...rest.map(c => [c.label, show(c.type, d.v[c.key])]), ['Terakhir lapor', when(d.lastInform)]]));
                more.hidden = !expanded.has(d.sn);
                const toggle = btn(more.hidden ? 'Info lain' : 'Tutup', () => {
                    more.hidden = !more.hidden;
                    if (more.hidden) expanded.delete(d.sn); else expanded.add(d.sn);
                    toggle.querySelector('span').textContent = more.hidden ? 'Info lain' : 'Tutup';
                    toggle.setAttribute('aria-expanded', String(!more.hidden));
                });
                toggle.setAttribute('aria-expanded', String(!more.hidden));
                return h('article', { class: 'device' },
                    h('div', { class: 'device-top' }, can('operator') ? h('label', { class: 'tap' }, pick(d)) : null,
                        h('div', { class: 'grow' }, open(d), h('small', null, d.model || d.manufacturer || '-')), statusBadge(d)),
                    h('div', { class: 'device-main' }, main.map(c => h('div', null, h('small', null, c.label), h('b', null, show(c.type, d.v[c.key]))))),
                    more,
                    h('div', { class: 'device-foot' }, toggle, btn('Detail', () => openDevice(d.sn), { kind: 'primary' }),
                        h('button', { type: 'button', class: 'btn icon', 'aria-label': 'Aksi ' + d.sn, 'aria-haspopup': 'menu', onclick: e => rowActions(d, e) }, icon('more'))));
            }));
        } else {
            const all = can('operator') ? h('th', { class: 'col-pick' }, h('input', {
                type: 'checkbox', 'aria-label': 'Pilih semua di halaman ini', checked: r.data.every(d => selected.has(d.sn)),
                onchange: e => { r.data.forEach(d => e.target.checked ? selected.add(d.sn) : selected.delete(d.sn)); reload(); }
            })) : null;
            list = h('div', { class: 'scroll' }, h('table', { class: 'data devices' },
                h('thead', null, h('tr', null, all, sortHead('status', 'Status'), sortHead('sn', 'Serial number'), sortHead('model', 'Model', 'col-model'),
                    r.columns.map(c => sortHead(c.key, c.label, 'col-' + c.key)), sortHead('lastInform', 'Terakhir lapor', 'col-last'), h('th', { class: 'col-act' }, h('span', { class: 'sr' }, 'Aksi')))),
                h('tbody', null, r.data.map(d => h('tr', { class: selected.has(d.sn) ? 'picked' : '' },
                    can('operator') ? h('td', { class: 'col-pick' }, pick(d)) : null,
                    h('td', null, statusBadge(d)),
                    h('td', null, open(d), h('small', { class: 'sub-model' }, d.model || d.manufacturer)),
                    h('td', { class: 'col-model' }, d.model || d.manufacturer || '-'),
                    r.columns.map(c => h('td', { class: 'col-' + c.key }, show(c.type, d.v[c.key]))),
                    h('td', { class: 'col-last' }, h('span', { title: when(d.lastInform) }, ago(d.lastInform))),
                    h('td', { class: 'col-act' }, h('button', { type: 'button', class: 'btn icon ghost', 'aria-label': 'Aksi ' + d.sn, 'aria-haspopup': 'menu', title: 'Aksi', onclick: e => rowActions(d, e) }, icon('more')))))
                )));
        }

        const per = h('select', { 'aria-label': 'Baris per halaman', onchange: e => { filter.per = Number(e.target.value); filter.page = 1; reload(); } },
            [10, 25, 50, 100].map(n => h('option', { value: n, selected: n === filter.per }, n + ' / halaman')));
        put(
            h('div', { class: 'toolbar' },
                h('div', { class: 'search' }, icon('search', 16), search),
                h('div', { class: 'sorter' }, sortSelect, iconBtn(filter.dir === 'asc' ? 'up' : 'down', filter.dir === 'asc' ? 'Urutan naik' : 'Urutan turun', toggleDir)),
                btn('Unduh CSV', run(exportCsv), { ic: 'download' })),
            chips(STATUS_FILTERS, filter.status, v => { filter.status = v; filter.page = 1; reload(); }, 'Filter status'),
            bulk,
            card('', h('div', null, list,
                h('div', { class: 'pager' }, h('span', null, `${r.total} perangkat · halaman ${r.page} dari ${r.pages}`), h('div', { class: 'grow' }), per,
                    iconBtn('left', 'Halaman sebelumnya', () => { filter.page--; reload(); }, '', r.page <= 1),
                    iconBtn('right', 'Halaman berikutnya', () => { filter.page++; reload(); }, '', r.page >= r.pages)))));
    }

    async function exportCsv() {
        const e = await api('/export');
        // awalan rumus dinetralkan agar aman dibuka di Excel
        const cell = v => { let t = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(t) && isNaN(Number(t))) t = "'" + t; return '"' + t.replace(/"/g, '""') + '"'; };
        const csv = '﻿' + [e.columns, ...e.rows].map(row => row.map(cell).join(',')).join('\r\n');
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
        const a = h('a', { href: url, download: 'perangkat-' + new Date().toISOString().slice(0, 10) + '.csv' });
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast(e.rows.length + ' perangkat diekspor.');
    }

    /* ---------- detail perangkat ---------- */
    const openDevice = run(async sn => {
        const path = '/devices/' + encodeURIComponent(sn);
        const body = h('div', null, h('div', { class: 'skeleton' }, [1, 2, 3, 4, 5, 6].map(() => h('div', { class: 'sk sk-line' }))));
        const dlg = dialog(sn, body, null, true);
        const note = h('p', { class: 'note', role: 'status' });
        let tab = 'summary', current = null, query = '';
        const secretTile = v => {
            if (!v.has) return h('span', { class: 'mut' }, '-');
            const out = h('span', { class: 'mono' }, '••••••••');
            return h('span', { class: 'secret' }, out, can('admin') ? btn('Lihat', run(async e => {
                const label = e.currentTarget.querySelector('span');
                if (label.textContent === 'Sembunyikan') { out.textContent = '••••••••'; label.textContent = 'Lihat'; return; }
                out.textContent = (await api(path + '/reveal', { method: 'POST', body: { key: v.key } })).value;
                label.textContent = 'Sembunyikan';
            }), { kind: 'sm' }) : null);
        };
        const repaint = () => run(async () => paint(await api(path)))();
        const group = categories => catalog.features(current, x => categories.includes(x.category), repaint);
        const hostList = d => [
            d.hostCount != null && d.hosts.length > Number(d.hostCount) ? h('p', { class: 'callout warn' }, `Menurut modem hanya ${d.hostCount} perangkat; sisanya entri lama yang masih tersimpan.`) : null,
            d.hosts.length ? h('div', { class: 'stack-list' }, d.hosts.map(x => h('div', { class: 'item' },
                h('div', null, h('b', null, x.HostName || 'Tanpa nama'), h('small', { class: 'mono' }, x.MACAddress || '-')),
                h('div', { class: 'item-end' }, h('span', { class: 'mono' }, x.IPAddress || '-'), h('small', null, x.InterfaceType === '802.11' ? 'WiFi' : x.InterfaceType || '-')))))
                : emptyState('wifi', 'Belum ada data perangkat tersambung', 'Tekan "Ambil info terbaru".')
        ];
        const wanList = d => d.wans.length ? h('div', { class: 'stack-list' }, d.wans.map(w => h('div', { class: 'item' },
                h('div', null, h('b', null, w.name || w.kind), ' ', w.management ? badge('warn', 'TR-069') : null,
                    h('small', null, [w.type, w.service, w.vlan && w.vlan !== '0' ? 'VLAN ' + w.vlan : 'tanpa VLAN', w.username && 'user ' + w.username, w.ip && w.ip !== '0.0.0.0' && w.ip].filter(Boolean).join(' · '))),
                h('div', { class: 'item-end' }, badge(w.status === 'Connected' ? 'ok' : w.status ? 'bad' : '', w.status || 'Unknown'),
                    can(w.management ? 'admin' : 'operator') ? btn('Ubah', () => wanDialog(d, w), { kind: 'sm', ic: 'edit' }) : null))))
                : emptyState('router', 'Belum ada data WAN', 'Tekan "Ambil info terbaru".');
        const rawList = d => {
            const list = h('div', { class: 'raw' });
            const search = h('input', { type: 'search', placeholder: 'Cari nama atau nilai parameter', value: query, 'aria-label': 'Cari parameter' });
            const draw = () => {
                query = search.value;
                const q = query.toLowerCase();
                const found = d.parameters.filter(([k, v]) => !q || (k + ' ' + v).toLowerCase().includes(q));
                list.replaceChildren(h('p', { class: 'mut' }, `${found.length} dari ${d.parameters.length} parameter` + (found.length > 300 ? ' (300 pertama; persempit pencarian)' : '')),
                    kv(found.slice(0, 300).map(([k, v]) => [k.replace('InternetGatewayDevice.', ''), v])));
            };
            search.addEventListener('input', draw);
            draw();
            return [search, list];
        };
        const TABS = {
            summary: ['Overview', d => [
                h('div', { class: 'tiles' }, d.virtual.map(v => h('div', { class: 'tile' }, h('span', null, v.label), h('b', null, v.secret ? secretTile(v) : show(v.type, v.value))))),
                h('h4', null, 'Katalog'), kv([['Vendor', d.vendor.name], ['Model', d.modelInfo ? d.modelInfo.name : 'Belum terdaftar'], ['Status dukungan', d.modelInfo ? d.modelInfo.support : '-']])
            ]],
            info: ['Info Perangkat', d => [
                kv([['Manufacturer', d.manufacturer], ['Model', d.model], ['OUI', d.oui], ['Hardware', d.hardware], ['Software', d.software], ['Status PON', d.ponStatus], ['Status PPPoE', d.pppStatus]]),
                h('h4', null, 'Parameter perangkat'), group(['device'])
            ]],
            wifi: ['WiFi', d => [
                can('operator') && d.canWifi ? h('div', { class: 'actions' }, btn('Ubah WiFi', () => wifiDialog(d), { ic: 'wifi' })) : null,
                group(['wifi']), h('h4', null, 'Perangkat tersambung'), hostList(d)
            ]],
            wan: ['WAN', d => [
                can('operator') ? h('div', { class: 'actions' }, btn('Tambah WAN', () => addWanDialog(d), { kind: 'primary', ic: 'plus' })) : null,
                wanList(d), h('h4', null, 'Jaringan'), group(['wan', 'network', 'lan'])
            ]],
            optical: ['Optik & Sinyal', () => group(['optical', 'signal'])],
            perf: ['Performa', () => group(['performance'])],
            all: ['Parameter Lanjutan', d => [
                catalog.features(d, x => (x.custom && x.category === 'custom') || x.category === 'system' || x.category === 'custom', repaint, 'Belum ada parameter custom. Admin menambahkannya di menu Parameter Perangkat.'),
                h('h4', null, 'Semua parameter yang dilaporkan'), rawList(d)
            ]],
            actions: ['Aksi', d => can('operator') ? h('div', { class: 'actions' },
                btn('Ambil info terbaru', run(fetchInfo), { kind: 'primary', ic: 'refresh' }),
                btn('Summon', run(() => summonModem(sn, note)), { ic: 'activity' }),
                btn('Periksa parameter', run(discover), { ic: 'activity' }),
                d.canWifi ? btn('Ubah WiFi', () => wifiDialog(d), { ic: 'wifi' }) : null,
                btn('Terapkan template', run(() => applyTemplate([sn])), { ic: 'template' }),
                btn('Reboot', () => rebootDialog(sn), { kind: 'danger', ic: 'power' }))
                : emptyState('shield', 'Tidak ada aksi', 'Peran Anda hanya bisa melihat.')]
        };
        async function discover() {
            await api(path + '/discover', { method: 'POST' });
            note.textContent = 'Memeriksa parameter…';
            for (let i = 0; i < 36 && dlg.open; i++) {
                await new Promise(x => setTimeout(x, 5000));
                const d = await api(path);
                if (!d.discovery.pending) { note.textContent = 'Pemeriksaan parameter selesai.'; paint(d); return; }
                if (i === 0) paint(d);
            }
            note.textContent = 'Belum selesai; hasil muncul setelah modem melapor.';
        }
        function paint(d) {
            current = d;
            const content = [
                h('div', { class: 'detail-head' }, statusBadge(d), h('span', { class: 'mut' }, 'Terakhir lapor ' + when(d.lastInform))),
                can('operator') ? h('div', { class: 'actions' },
                    btn('Ambil info terbaru', run(fetchInfo), { kind: 'primary', ic: 'refresh' }),
                    btn('Summon', run(() => summonModem(sn, note)), { ic: 'activity' })) : null,
                note,
                catalog.discoveryNote(d, run(discover)),
                h('div', { class: 'tabs', role: 'tablist' }, Object.entries(TABS).map(([key, [label]]) => h('button', {
                    type: 'button', class: key === tab ? 'on' : '', role: 'tab', 'aria-selected': String(key === tab), onclick: () => { tab = key; paint(current); }
                }, label))),
                h('div', { class: 'tab-body', role: 'tabpanel' }, TABS[tab][1](d))
            ];
            const scroll = body.querySelector('.tabs');
            const left = scroll ? scroll.scrollLeft : 0;
            body.replaceChildren(...content.filter(Boolean));
            body.querySelector('.tabs').scrollLeft = left;
        }
        async function fetchInfo() {
            const before = (await api(path)).uptime;
            const r = await api(path + '/info', { method: 'POST' });
            note.textContent = r.immediate ? 'Menunggu modem menjawab…' : 'Modem akan menjawab pada laporan berikutnya…';
            for (let i = 0; i < 24 && dlg.open; i++) {
                await new Promise(x => setTimeout(x, 5000));
                const d = await api(path);
                if (d.uptime !== before) { note.textContent = 'Data terbaru diterima.'; paint(d); return; }
            }
            note.textContent = 'Belum ada jawaban dari modem.';
        }
        try { paint(await api(path)); } catch (e) { dlg.close(); throw e; }
    });

    const PORT_NAMES = ['LAN1', 'LAN2', 'LAN3', 'LAN4', 'SSID1', 'SSID2', 'SSID3', 'SSID4'];
    function portPicker() {
        const boxes = PORT_NAMES.map(name => ({ name, el: h('input', { type: 'checkbox' }) }));
        const ui = h('div', { class: 'port-grid' }, boxes.map(b => h('label', { class: 'port-opt' }, b.el, h('span', null, b.name))));
        return { ui, values: () => boxes.filter(b => b.el.checked).map(b => b.name) };
    }
    function addWanDialog(d) {
        const mode = h('select', null, [['pppoe', 'PPPoE (Router)'], ['dhcp', 'DHCP / IPoE (Router)'], ['bridge', 'Bridge']].map(([v, t]) => h('option', { value: v }, t)));
        const service = h('select', null, [['INTERNET', 'INTERNET'], ['OTHER', 'OTHER'], ['IPTV', 'IPTV']].map(([v, t]) => h('option', { value: v }, t)));
        const vlan = h('input', { type: 'number', min: 0, max: 4094, value: '0', inputmode: 'numeric' });
        const user = h('input', { autocomplete: 'off', maxlength: 64, placeholder: 'Username PPPoE' });
        const pass = h('input', { type: 'password', autocomplete: 'new-password', maxlength: 64, placeholder: 'Password PPPoE' });
        const nat = h('select', null, [['true', 'Aktif'], ['false', 'Nonaktif']].map(([v, t]) => h('option', { value: v }, t)));
        const ports = portPicker();
        const fUser = field('Username PPPoE', user), fPass = field('Password PPPoE', pass), fNat = field('NAT', nat);
        const sync = () => {
            const m = mode.value;
            fUser.hidden = fPass.hidden = m !== 'pppoe';
            user.required = m === 'pppoe';
            fNat.hidden = m === 'bridge';
        };
        mode.onchange = sync;
        sync();
        formDialog('Tambah WAN Baru', [
            h('p', { class: 'mut mono' }, d.sn),
            field('Mode WAN', mode), field('Layanan (ServiceList)', service), field('VLAN ID (0 = tanpa tag / untag)', vlan),
            field('Port Binding (opsional)', ports.ui),
            fUser, fPass, fNat,
            h('p', { class: 'callout warn' }, 'Membuat WAN baru memakai AddObject (butuh mesin engine Node). Setelah terkirim, tunggu beberapa detik lalu tekan "Ambil info terbaru".')
        ], 'Buat WAN', async close => {
            await api('/devices/' + encodeURIComponent(d.sn) + '/wan/add', {
                method: 'POST',
                body: { mode: mode.value, service: service.value, vlan: vlan.value, username: user.value, password: pass.value, nat: nat.value === 'true', ports: ports.values() }
            });
            close(); toast('Permintaan tambah WAN masuk antrean.');
        });
    }
    function wanDialog(d, w) {
        const user = h('input', { value: w.username, autocomplete: 'off', maxlength: 64 });
        const pass = h('input', { type: 'password', autocomplete: 'new-password', maxlength: 64, placeholder: 'Kosongkan bila tidak diubah' });
        const choice = () => h('select', null, [['', 'Tidak diubah'], ['true', 'Aktif'], ['false', 'Nonaktif']].map(([v, t]) => h('option', { value: v }, t)));
        const enable = choice(), nat = choice();
        const vlan = h('input', { type: 'number', min: 0, max: 4094, value: w.vlan, disabled: !w.hasVlan, inputmode: 'numeric' });
        const ports = portPicker();
        const code = h('input', { maxlength: 4, minlength: 4, class: 'mono', autocomplete: 'off', required: w.management });
        formDialog('Ubah WAN', [h('p', { class: 'mut mono' }, d.sn + ' · ' + (w.name || w.kind)),
            w.management ? h('p', { class: 'callout bad' }, 'WAN ini dipakai modem untuk terhubung ke ACS. Bila salah, modem putus dari ACS dan harus diperbaiki di lokasi.') : null,
            w.kind === 'PPPoE' ? [field('Username PPPoE', user), field('Password PPPoE', pass)] : null,
            field('Status WAN', enable), field('NAT', nat), field('VLAN ID (0 = tanpa tag)', vlan),
            field('Ubah Port Binding (biarkan kosong jika tidak diubah)', ports.ui),
            w.management ? field('Ketik 4 karakter terakhir serial', code) : null],
        'Kirim ke modem', async close => {
            const p = ports.values();
            await api('/devices/' + encodeURIComponent(d.sn) + '/wan', { method: 'POST', body: { id: w.id, username: w.kind === 'PPPoE' ? user.value : null, password: pass.value, enable: enable.value, nat: nat.value, vlan: vlan.value, ports: p.length ? p : undefined, confirm: code.value } });
            close(); toast('Perubahan WAN masuk antrean.');
        });
    }
    function wifiDialog(d) {
        const ssid = h('input', { value: d.ssid, maxlength: 32, required: true });
        const pass = h('input', { type: 'password', minlength: 8, maxlength: 63, autocomplete: 'new-password', placeholder: 'Kosongkan bila tidak diubah' });
        formDialog('Ubah WiFi', [h('p', { class: 'mut mono' }, d.sn), field('Nama WiFi (SSID)', ssid), field('Password baru', pass, '8–63 karakter.'),
            h('p', { class: 'callout warn' }, 'Perangkat yang tersambung ke WiFi akan terputus.')], 'Kirim ke modem', async close => {
            await api('/devices/' + encodeURIComponent(d.sn) + '/wifi', { method: 'POST', body: { ssid: ssid.value, password: pass.value } });
            close(); toast('Perubahan WiFi masuk antrean.');
        });
    }
    function rebootDialog(sn) {
        const code = h('input', { maxlength: 4, minlength: 4, class: 'mono', autocomplete: 'off', required: true });
        formDialog('Reboot modem', [h('p', { class: 'callout bad' }, 'Internet pelanggan akan terputus beberapa menit.'),
            field('Ketik 4 karakter terakhir serial ' + sn, code)], 'Reboot', async close => {
            await api('/devices/' + encodeURIComponent(sn) + '/reboot', { method: 'POST', body: { confirm: code.value } });
            close(); toast('Perintah reboot masuk antrean.');
        }, 'danger solid');
    }

    /* ---------- kendala ---------- */
    async function pageIssues(put) {
        const all = await api('/issues');
        const count = (key, value) => all.filter(i => i[key] === value).length;
        const list = all.filter(i => (!issueFilter.level || i.level === issueFilter.level) && (!issueFilter.category || i.category === issueFilter.category));
        const open = i => h('button', { type: 'button', class: 'link mono', onclick: () => openDevice(i.sn) }, i.sn);
        put(
            h('div', { class: 'filters' },
                chips([['', 'Semua prioritas', all.length], ['bad', 'Tinggi', count('level', 'bad')], ['warn', 'Sedang', count('level', 'warn')]], issueFilter.level, v => { issueFilter.level = v; reload(); }, 'Prioritas'),
                chips([['', 'Semua kategori'], ...['Koneksi', 'Redaman', 'Suhu', 'Parameter', 'WAN'].map(c => [c, c, count('category', c)])], issueFilter.category, v => { issueFilter.category = v; reload(); }, 'Kategori')),
            card('', table(['Prioritas', 'Kategori', 'Detail kendala', 'Perangkat', 'PPPoE', 'Terakhir lapor', 'Status'], list.map(i => h('tr', null,
                td('Prioritas', badge(i.level, i.level === 'bad' ? 'Tinggi' : 'Sedang')), td('Kategori', i.category), td('Detail', i.text),
                td('Perangkat', open(i), h('small', null, i.model)), td('PPPoE', i.pppoe || '-'),
                td('Lapor', h('span', { title: when(i.lastInform) }, ago(i.lastInform))), td('Status', badge('', 'Aktif')))),
            emptyState('check', all.length ? 'Tidak ada kendala pada filter ini' : 'Tidak ada kendala', all.length ? 'Pilih filter lain.' : 'Semua perangkat dalam kondisi normal.'))),
            h('p', { class: 'hint' }, 'Daftar dihitung dari data terakhir tiap modem. Kendala hilang sendiri setelah kondisinya normal; riwayat penyelesaian tidak disimpan.'));
    }

    /* ---------- template ---------- */
    async function applyTemplate(serials) {
        const list = await api('/templates');
        if (!list.length) return toast('Belum ada template. Admin membuatnya di menu Template.', 'warn');
        const pick = h('select', null, list.map(t => h('option', { value: t.id }, t.name + (t.model ? ' — ' + t.model : ''))));
        const out = h('div', { class: 'stack-list' });
        let go;
        const allow = h('input', { type: 'checkbox' });
        const preview = run(async () => {
            go.disabled = true;
            const p = await api(`/templates/${pick.value}/preview`, { method: 'POST', body: { serials } });
            out.replaceChildren(...p.items.map(i => h('div', { class: 'item col' }, h('b', { class: 'mono' }, i.sn),
                i.management ? h('small', { class: 'bad' }, 'Mengubah WAN manajemen (TR-069); dilewati kecuali diizinkan admin.') : null,
                i.skip ? h('small', { class: 'warn' }, 'Dilewati: ' + i.skip)
                    : h('div', null, Object.entries(i.values).map(([k, v]) => h('small', null, h('span', { class: 'mut' }, k.replace('InternetGatewayDevice.', '') + ' = '), v))))));
            if (can('admin') && p.items.some(i => i.management)) out.append(check(allow, 'Izinkan mengubah WAN manajemen (berisiko memutus modem)'));
            go.disabled = !p.items.some(i => !i.skip);
        });
        pick.addEventListener('change', preview);
        dialog(`Terapkan template ke ${serials.length} perangkat`, [field('Template', pick), h('h4', null, 'Pratinjau perubahan'), out], close => {
            go = btn('Terapkan', run(async () => {
                go.disabled = true;
                const r = await api(`/templates/${pick.value}/apply`, { method: 'POST', body: { serials, allowManagement: allow.checked } });
                out.replaceChildren(...r.results.map(x => h('div', { class: 'item' }, h('b', { class: 'mono' }, x.sn), h('span', null, x.status))));
                selected.clear();
                if (currentPage === 'devices') reload();
            }), { kind: 'primary', disabled: true });
            return [btn('Tutup', close), go];
        });
        preview();
    }

    const PRESETS = [
        ['Nama WiFi', 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID', 'MediaTech-{{serial4}}'],
        ['Password WiFi', 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase', ''],
        ['VLAN WAN bridge', '{wanlink:bridge}X_CT-COM_WANEponLinkConfig.VLANIDMark', ''],
        ['Mode VLAN (2=tag)', '{wanlink:bridge}X_CT-COM_WANEponLinkConfig.Mode', '2'],
        ['Aktifkan WAN bridge', '{wan:bridge}Enable', 'true'],
        ['Username PPPoE', '{wan:route}Username', '']
    ];
    async function pageTemplates(put) {
        const list = await api('/templates');
        const remove = t => run(async () => {
            if (!await confirmBox('Hapus template', `Template "${t.name}" akan dihapus permanen.`, 'Hapus')) return;
            await api('/templates/' + t.id, { method: 'DELETE' }); toast('Template dihapus.'); reload();
        });
        put(
            can('admin') ? h('div', { class: 'toolbar end' }, btn('Template baru', () => editTemplate(), { kind: 'primary', ic: 'plus' })) : null,
            card('', table(['Nama template', 'Model didukung', 'Parameter', 'Diubah', ...(can('admin') ? ['Aksi'] : [])], list.map(t => h('tr', null,
                td('Nama', h('b', null, t.name), t.description ? h('small', null, t.description) : null),
                td('Model', t.model ? badge('blue', t.model) : badge('', 'Semua model')),
                td('Parameter', t.params.length),
                td('Diubah', h('span', null, when(t.updatedAt)), h('small', null, t.updatedBy || '')),
                can('admin') ? td('Aksi', h('div', { class: 'acts' }, btn('Ubah', () => editTemplate(t), { kind: 'sm', ic: 'edit' }), btn('Hapus', remove(t), { kind: 'sm danger', ic: 'trash' }))) : null)),
            emptyState('template', 'Belum ada template', 'Template berisi sekumpulan parameter yang bisa diterapkan ke banyak modem.', can('admin') ? btn('Buat template', () => editTemplate(), { kind: 'primary', ic: 'plus' }) : null))),
            h('p', { class: 'hint' }, 'Template hanya diterapkan manual (maksimal 20 perangkat). Path WAN memakai {wan:bridge}, {wan:route}, atau {wan:internet}. Gunakan {{serial}} atau {{serial4}} di nilai. WAN baru tidak bisa dibuat lewat acslite.'));
    }
    function editTemplate(t) {
        const name = h('input', { value: t ? t.name : '', minlength: 3, maxlength: 60, required: true });
        const desc = h('input', { value: t ? t.description : '', maxlength: 200 });
        const model = h('input', { value: t ? t.model : '', placeholder: 'Kosong = semua model, mis. F663NV9', maxlength: 60 });
        const rows = h('div');
        const addRow = (path = '', value = '') => {
            const row = h('div', { class: 'prow' }, h('input', { class: 'mono', value: path, placeholder: 'InternetGatewayDevice.…', 'aria-label': 'Path parameter', autocapitalize: 'none' }),
                h('input', { value, placeholder: 'Nilai', 'aria-label': 'Nilai', autocomplete: 'off' }),
                iconBtn('trash', 'Hapus baris', () => row.remove(), 'danger'));
            rows.append(row);
        };
        (t ? t.params : []).forEach(p => addRow(p.path, p.value));
        if (!t) addRow();
        formDialog(t ? 'Ubah template' : 'Template baru', [field('Nama', name), field('Keterangan', desc), field('Filter model', model),
            h('h4', null, 'Parameter'), rows,
            h('div', { class: 'presets' }, btn('Baris', () => addRow(), { kind: 'sm', ic: 'plus' }), PRESETS.map(([label, p, v]) => btn(label, () => addRow(p, v), { kind: 'sm', ic: 'plus' })))],
        'Simpan', async close => {
            const list = [...rows.children].map(r => ({ path: r.children[0].value.trim(), value: r.children[1].value })).filter(p => p.path);
            await api('/templates' + (t ? '/' + t.id : ''), { method: t ? 'PUT' : 'POST', body: { name: name.value, description: desc.value, model: model.value, params: list } });
            close(); toast('Template disimpan.'); reload();
        });
    }

    /* ---------- parameter virtual ---------- */
    async function pageParams(put) {
        const r = await api('/vparams');
        const plain = ({ filled, sample, ...v }) => v;
        const save = async list => { await api('/vparams', { method: 'PUT', body: { list: list.map(plain) } }); toast('Parameter disimpan.'); reload(); };
        const edit = v => {
            const key = h('input', { value: v ? v.key : '', disabled: !!v, maxlength: 30, class: 'mono', placeholder: 'mis. ip_voip', required: true, pattern: '[a-z][a-z0-9_]{1,29}', autocapitalize: 'none' });
            const label = h('input', { value: v ? v.label : '', maxlength: 40, required: true });
            const paths = h('textarea', { rows: 5, class: 'mono', spellcheck: 'false', required: true });
            paths.value = v ? v.paths.join('\n') : '';
            const type = h('select', null, r.types.map(t => h('option', { value: t, selected: v ? v.type === t : t === 'text' }, TYPE_LABEL[t] || t)));
            const listed = h('input', { type: 'checkbox', checked: v ? v.list : false });
            const secret = h('input', { type: 'checkbox', checked: v ? v.secret : false });
            formDialog(v ? 'Ubah parameter' : 'Parameter baru', [field('Kunci', key, 'Huruf kecil, angka, garis bawah.'), field('Label', label),
                field('Path (satu per baris, dicoba berurutan)', paths, '* = nomor apa pun. {wan:route}, {wan:internet}, {wan:bridge}, {wan:tr069} memilih WAN otomatis.'),
                field('Tipe data', type), check(listed, 'Tampilkan sebagai kolom di daftar perangkat'), check(secret, 'Rahasia (hanya admin bisa melihat, tercatat di audit)')],
            'Simpan', async close => {
                const item = { key: key.value.trim(), label: label.value, paths: paths.value.split('\n'), type: type.value, list: listed.checked, secret: secret.checked };
                await save(v ? r.list.map(x => x.key === v.key ? item : x) : [...r.list, item]);
                close();
            });
        };
        const move = (i, step) => run(async () => { const list = [...r.list]; [list[i], list[i + step]] = [list[i + step], list[i]]; await save(list); });
        const remove = v => run(async () => {
            if (!await confirmBox('Hapus parameter', `Parameter "${v.label}" akan dihapus dari panel (data modem tidak berubah).`, 'Hapus')) return;
            await save(r.list.filter(x => x.key !== v.key));
        });
        const reset = run(async () => {
            if (!await confirmBox('Kembalikan bawaan', 'Perubahan parameter virtual Anda akan hilang.', 'Kembalikan')) return;
            await api('/vparams', { method: 'DELETE' }); reload();
        });
        put(
            can('admin') ? h('div', { class: 'toolbar end' }, r.custom ? btn('Kembalikan bawaan', reset) : null, btn('Parameter baru', () => edit(), { kind: 'primary', ic: 'plus' })) : null,
            card('', table(['Nama', 'Path', 'Tipe data', 'Contoh nilai', 'Status', ...(can('admin') ? ['Aksi'] : [])], r.list.map((v, i) => h('tr', null,
                td('Nama', h('b', null, v.label), h('small', { class: 'mono' }, v.key)),
                td('Path', h('span', { class: 'mono path', title: v.paths.join('\n') }, v.paths[0].replace('InternetGatewayDevice.', '')), v.paths.length > 1 ? h('small', null, '+' + (v.paths.length - 1) + ' alternatif') : null),
                td('Tipe', TYPE_LABEL[v.type] || v.type),
                td('Contoh', v.secret ? h('span', { class: 'mut' }, 'tersembunyi') : show(v.type, v.sample)),
                td('Status', h('div', { class: 'tags' }, badge(v.filled ? 'ok' : '', v.filled + '/' + r.devices + ' terisi'), v.list ? badge('blue', 'Kolom') : null, v.secret ? badge('warn', 'Rahasia') : null)),
                can('admin') ? td('Aksi', h('div', { class: 'acts' },
                    iconBtn('up', 'Naikkan', move(i, -1), 'ghost', i === 0),
                    iconBtn('down', 'Turunkan', move(i, 1), 'ghost', i === r.list.length - 1),
                    iconBtn('edit', 'Ubah', () => edit(v)), iconBtn('trash', 'Hapus', remove(v), 'danger'))) : null)), null)));
    }

    /* ---------- pengguna ---------- */
    async function pageUsers(put) {
        const [list, sec] = await Promise.all([api('/users'), api('/settings/security')]);
        const toggle2fa = run(async () => {
            const next = !sec.totp;
            if (!await confirmBox(next ? 'Aktifkan 2FA Login' : 'Nonaktifkan 2FA Login',
                next
                    ? 'Login lewat alamat IP atau domain akan kembali mewajibkan kode 6 digit Google Authenticator.'
                    : 'Login lewat alamat IP atau domain tidak lagi meminta kode 2FA. Pastikan panel tetap memakai password kuat dan dibatasi aksesnya.',
                next ? 'Aktifkan' : 'Nonaktifkan')) return;
            await api('/settings/security', { method: 'PUT', body: { totp: next } });
            toast(next ? '2FA login diaktifkan.' : '2FA login dinonaktifkan.');
            reload();
        });
        const remove = u => run(async () => {
            if (!await confirmBox('Hapus pengguna', `Pengguna "${u.username}" akan dihapus dan sesinya diputus.`, 'Hapus')) return;
            await api('/users/' + u.id, { method: 'DELETE' }); toast('Pengguna dihapus.'); reload();
        });
        put(
            card('Keamanan Login (2FA)', h('div', { class: 'billing-token' },
                h('p', null, 'Status 2FA Google Authenticator: ', badge(sec.totp ? 'ok' : 'warn', sec.totp ? 'Aktif' : 'Nonaktif'),
                    sec.totp ? ' · Wajib saat panel dibuka lewat IP atau domain.' : ' · Login cukup dengan username dan kata sandi.'),
                h('div', { class: 'acts' }, btn(sec.totp ? 'Nonaktifkan 2FA' : 'Aktifkan 2FA', toggle2fa, { kind: sec.totp ? '' : 'primary', ic: 'shield' })))),
            h('div', { class: 'toolbar end' }, btn('Tambah pengguna', () => editUser(), { kind: 'primary', ic: 'plus' })),
            card('', table(['Username', 'Role', 'Tanggal dibuat', 'Aksi'], list.map(u => h('tr', null,
                td('Username', h('div', { class: 'user' }, h('span', { class: 'avatar' }, u.username.slice(0, 1).toUpperCase()), h('b', null, u.username), u.id === me.id ? badge('', 'Anda') : null)),
                td('Role', badge(u.role === 'admin' ? 'blue' : u.role === 'operator' ? 'ok' : '', ROLE_SHORT[u.role])),
                td('Dibuat', h('span', { class: 'mut' }, when(u.createdAt))),
                td('Aksi', h('div', { class: 'acts' }, btn('Ubah', () => editUser(u), { kind: 'sm', ic: 'edit' }), u.id !== me.id ? btn('Hapus', remove(u), { kind: 'sm danger', ic: 'trash' }) : null)))), null)));
    }
    function editUser(u) {
        const name = h('input', { value: u ? u.username : '', disabled: !!u, autocomplete: 'off', required: true, autocapitalize: 'none' });
        const role = h('select', null, Object.entries(ROLE_LABEL).map(([v, t]) => h('option', { value: v, selected: u ? u.role === v : v === 'viewer' }, t)));
        const pass = h('input', { type: 'password', autocomplete: 'new-password', required: !u, minlength: 10, maxlength: 128, placeholder: u ? 'Kosongkan bila tidak direset' : '' });
        formDialog(u ? 'Ubah pengguna' : 'Tambah pengguna', [field('Username', name), field('Role', role), field('Password', pass, 'Minimal 10 karakter.')], 'Simpan', async close => {
            await api('/users' + (u ? '/' + u.id : ''), { method: u ? 'PUT' : 'POST', body: { username: name.value, role: role.value, password: pass.value } });
            if (u && u.id === me.id) me = await api('/me');
            close(); toast('Pengguna disimpan.'); showApp();
        });
    }

    /* ---------- audit ---------- */
    async function pageAudit(put) {
        const all = await api('/audit');
        const timeline = h('div');
        const draw = () => {
            const q = auditQuery.toLowerCase();
            const list = all.filter(a => !q || [a.user, a.action, a.target, a.detail].join(' ').toLowerCase().includes(q));
            const days = new Map();
            list.forEach(a => {
                const day = new Date(a.t).toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
                if (!days.has(day)) days.set(day, []);
                days.get(day).push(a);
            });
            timeline.replaceChildren(...(list.length ? [...days].map(([day, items]) => h('div', { class: 'day' }, h('h4', null, day),
                h('ol', { class: 'timeline' }, items.map(a => h('li', { class: /gagal|hapus|reboot/.test(a.action) ? 'bad' : '' },
                    h('div', null, h('b', null, a.action), a.target ? h('span', { class: 'mono' }, a.target) : null, a.detail ? h('p', null, a.detail) : null),
                    h('div', { class: 'meta' }, h('span', null, a.user), h('time', null, new Date(a.t).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }))))))))
                : [emptyState('history', 'Tidak ada catatan')]));
        };
        const search = h('input', { type: 'search', placeholder: 'Cari aktivitas, pengguna, serial', value: auditQuery, 'aria-label': 'Cari log' });
        search.addEventListener('input', () => { auditQuery = search.value; draw(); });
        draw();
        put(h('div', { class: 'toolbar' }, h('div', { class: 'search' }, icon('search', 16), search), h('span', { class: 'mut' }, '300 kejadian terakhir')),
            card('', h('div', { class: 'pad' }, timeline)));
    }

    api('/me').then(u => { me = u; showApp(); }).catch(e => { if (e.message !== '401') showLogin(e.message); });
})();
