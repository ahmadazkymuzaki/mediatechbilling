/* Helper bersama halaman ACS. Frontend hanya memanggil API Billing (/admin/acs/api/*). */
(function () {
    const root = document.querySelector('.acs-page');
    const A = '/admin/acs/api';
    const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const dash = (v) => (v === null || v === undefined || v === '' ? '<span class="text-muted">—</span>' : esc(v));

    async function api(path, opts) {
        opts = opts || {};
        const init = { method: opts.method || 'GET', headers: { Accept: 'application/json' }, credentials: 'same-origin' };
        if (opts.body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
        const r = await fetch(A + path, init);
        let j = null; try { j = await r.json(); } catch (_) { /* bukan JSON */ }
        if (!r.ok || !j || j.success === false) throw new Error((j && j.message) || ('HTTP ' + r.status));
        return j;
    }
    function toast(msg, type) {
        const box = document.getElementById('acsToasts'); if (!box) return alert(msg);
        const el = document.createElement('div');
        el.className = 'toast align-items-center text-bg-' + (type || 'dark') + ' border-0';
        el.innerHTML = '<div class="d-flex"><div class="toast-body">' + esc(msg) + '</div><button class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button></div>';
        box.appendChild(el); new bootstrap.Toast(el, { delay: 5000 }).show();
        el.addEventListener('hidden.bs.toast', () => el.remove());
    }
    const state = (el, kind, msg) => { el.innerHTML = '<div class="acs-' + kind + '">' + esc(msg) + '</div>'; };
    const kv = (rows) => '<dl class="acs-kv">' + rows.map((r) => '<dt>' + esc(r[0]) + '</dt><dd>' + dash(r[1]) + '</dd>').join('') + '</dl>';
    function table(cols, rows, empty) {
        if (!rows || !rows.length) return '<div class="acs-empty">' + esc(empty || 'Tidak ada data') + '</div>';
        return '<table class="acs-table"><thead><tr>' + cols.map((c) => '<th>' + esc(c[0]) + '</th>').join('') + '</tr></thead><tbody>' +
            rows.map((r) => '<tr>' + cols.map((c) => '<td>' + (c[2] ? c[1](r) : dash(c[1](r))) + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
    }
    function ago(ts) {
        if (!ts) return null; const t = new Date(ts).getTime(); if (!Number.isFinite(t)) return null;
        const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
        if (s < 60) return s + ' dtk lalu'; if (s < 3600) return Math.floor(s / 60) + ' mnt lalu';
        if (s < 86400) return Math.floor(s / 3600) + ' jam lalu'; return Math.floor(s / 86400) + ' hari lalu';
    }
    const dot = (on) => '<span class="acs-dot ' + (on === true ? 'on' : on === false ? 'off' : '') + '"></span>' + (on === true ? 'Online' : on === false ? 'Offline' : 'Tidak diketahui');
    const perms = (() => { try { return JSON.parse(root.dataset.perms || '{}'); } catch (_) { return {}; } })();
    const statusBadge = (s) => '<span class="badge text-bg-' + ({ success: 'success', failed: 'danger', timeout: 'warning', running: 'info', pending: 'secondary' }[s] || 'secondary') + '">' + esc(s) + '</span>';
    window.ACS = { api, esc, dash, toast, state, kv, table, ago, dot, perms, statusBadge, root };
})();
