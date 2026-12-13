/* Dashboard GIS Integration. Semua teks dinamis lewat esc()/textContent agar tidak ada XSS dari nama objek/berkas. */
(function () {
    'use strict';
    var API = '/api/gis';
    function $(id) { return document.getElementById(id); }
    function esc(s) {
        return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function toast(msg, kind) {
        var el = document.createElement('div');
        el.className = 'alert alert-' + (kind || 'info') + ' shadow-sm py-2 px-3 mb-2';
        el.textContent = msg;
        $('gisToast').appendChild(el);
        setTimeout(function () { el.remove(); }, 6000);
    }
    async function api(path, opts) {
        var r = await fetch(API + path, Object.assign({ credentials: 'same-origin', headers: { 'Accept': 'application/json' } }, opts || {}));
        var j = null;
        try { j = await r.json(); } catch (e) { /* bukan json */ }
        if (!r.ok) { var err = new Error((j && j.message) || ('Gagal (' + r.status + ')')); err.status = r.status; throw err; }
        return j;
    }
    function post(path, body) {
        return api(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, body: JSON.stringify(body || {}) });
    }
    var perms = [];
    function has(p) { return perms.indexOf(p) >= 0; }
    function applyPerms() {
        document.querySelectorAll('[data-perm]').forEach(function (el) { if (!has(el.getAttribute('data-perm'))) el.classList.add('d-none'); });
    }
    function fmtDate(s) { return s ? String(s).replace('T', ' ').slice(0, 16) : '-'; }
    function safeColor(c) { return /^#[0-9a-f]{3,8}$/i.test(c || '') ? c : '#999'; }

    async function loadLayers() {
        var j = await api('/layers');
        $('kpiTotal').textContent = j.total.toLocaleString('id-ID');
        $('kpiTotalNote').textContent = j.total === 0 ? 'kosong - jalankan "Sinkron dari Billing"' : 'di database GIS';
        $('layersBody').innerHTML = j.layers.map(function (l) {
            return '<tr><td><span class="gis-dot" style="background:' + esc(safeColor(l.color)) + '"></span>' + esc(l.layer_name) + '</td><td class="text-end">' + l.count.toLocaleString('id-ID') + '</td></tr>';
        }).join('');
    }
    async function loadJobs() {
        var j = await api('/jobs');
        var s = j.stats;
        $('kpiJobs').textContent = String(s.pending + s.running);
        $('kpiJobsNote').textContent = s.dead ? s.dead + ' gagal permanen' : 'berjalan normal';
        $('jobsStats').textContent = 'Menunggu ' + s.pending + ' | berjalan ' + s.running + ' | selesai ' + s.completed + ' | gagal ' + s.dead;
        var rows = j.jobs.slice(0, 8).map(function (x) {
            return '<tr><td>' + esc(x.operation) + '<div class="gis-note">' + esc(fmtDate(x.created_at)) + '</div></td><td>' + esc(x.status)
                + (x.error_message ? '<div class="gis-note text-danger">' + esc(x.error_message.slice(0, 80)) + '</div>' : '') + '</td><td>' + x.attempts + '/' + x.max_attempts + '</td><td>'
                + (x.status === 'dead' && has('gis.sync') ? '<button class="btn btn-sm btn-outline-warning" data-retry="' + esc(x.job_uuid) + '">Ulangi</button>' : '') + '</td></tr>';
        }).join('');
        $('jobsBody').innerHTML = rows || '<tr><td colspan="4" class="gis-note">Belum ada job.</td></tr>';
    }
    async function loadConflicts() {
        var j = await api('/conflicts');
        $('kpiConflicts').textContent = j.conflicts.length;
        if (!j.conflicts.length) { $('conflictsBox').innerHTML = '<div class="gis-note">Tidak ada konflik. Semua perubahan dari luar sudah selaras.</div>'; return; }
        $('conflictsBox').innerHTML = '<table class="gis-table"><thead><tr><th>#</th><th>Objek</th><th>Sumber</th><th>Beda pada</th><th>Dibuat</th><th></th></tr></thead><tbody>'
            + j.conflicts.map(function (c) {
                return '<tr><td>' + c.id + '</td><td class="gis-mono">' + esc(c.feature_uuid.slice(0, 8)) + '</td><td>' + esc(c.provider) + '</td><td>' + esc((c.conflict_fields || []).join(', '))
                    + '</td><td>' + esc(fmtDate(c.created_at)) + '</td><td><button class="btn btn-sm btn-outline-primary" data-conflict="' + c.id + '">Tinjau</button></td></tr>';
            }).join('') + '</tbody></table>';
    }
    async function loadTokens() {
        if (!has('gis.token.manage')) return;
        var j = await api('/tokens');
        $('kpiTokens').textContent = j.tokens.filter(function (t) { return t.active; }).length;
        if (!$('tkLayers').children.length) {
            $('tkLayers').innerHTML = j.allowed_layers.map(function (l) {
                return '<label class="gis-note"><input type="checkbox" class="form-check-input me-1" value="' + esc(l) + '"' + (j.default_layers.indexOf(l) >= 0 ? ' checked' : '') + '>' + esc(l) + '</label>';
            }).join('');
        }
        var rows = j.tokens.map(function (t) {
            return '<tr><td>' + esc(t.label || '(tanpa nama)') + '<div class="gis-note gis-mono">' + esc(t.token_prefix) + '...</div></td><td>' + esc(t.purpose === 'google_earth' ? 'Earth Pro' : 'Peta web')
                + '</td><td>' + esc(fmtDate(t.expires_at)) + (t.active ? '' : ' <span class="badge text-bg-secondary">nonaktif</span>') + '</td><td>' + t.use_count + 'x</td><td>'
                + (t.active ? '<button class="btn btn-sm btn-outline-danger" data-revoke="' + t.id + '">Cabut</button>' : '') + '</td></tr>';
        }).join('');
        $('tokensBody').innerHTML = rows || '<tr><td colspan="5" class="gis-note">Belum ada tautan.</td></tr>';
    }
    async function refresh() {
        var res = await Promise.allSettled([loadLayers(), loadJobs(), loadConflicts(), loadTokens()]);
        var bad = res.find(function (r) { return r.status === 'rejected'; });
        if (bad) { $('gisBanner').classList.remove('d-none'); $('gisBanner').textContent = 'Sebagian data gagal dimuat: ' + bad.reason.message; }
    }

    $('btnSyncNow').addEventListener('click', async function (e) {
        var b = e.currentTarget;
        b.disabled = true;
        b.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Menyinkron...';
        try {
            var j = await post('/sync/billing', {});
            var l = j.report.layers, c = 0, u = 0;
            Object.keys(l).forEach(function (k) { c += l[k].created; u += l[k].updated; });
            var d = (l.customers || {}).skipped_default || 0;
            toast('Sinkron selesai: ' + c + ' baru, ' + u + ' diperbarui' + (d ? ', ' + d + ' pelanggan dilewati (koordinat default)' : '') + '.', 'success');
            await refresh();
        } catch (err) { toast(err.message, 'danger'); }
        b.disabled = false;
        b.innerHTML = '<i class="bi bi-arrow-repeat"></i> Sinkron dari Billing';
    });
    $('btnQueueSync').addEventListener('click', async function () {
        try {
            var j = await post('/jobs/sync', {});
            toast(j.duplicate ? 'Job serupa sudah di antrean.' : 'Job diantrekan; worker akan menjalankannya.', 'info');
            loadJobs();
        } catch (e) { toast(e.message, 'danger'); }
    });

    var batch = null;
    $('btnPreview').addEventListener('click', async function () {
        var f = $('importFile').files[0];
        if (!f) return toast('Pilih file dulu.', 'warning');
        var fd = new FormData();
        fd.append('file', f);
        var box = $('previewBox');
        box.classList.remove('d-none');
        box.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Menganalisis...';
        try {
            var r = await fetch(API + '/import/preview', { method: 'POST', body: fd, credentials: 'same-origin', headers: { 'Accept': 'application/json' } });
            var j = await r.json();
            if (!r.ok) throw new Error(j.message || 'Gagal');
            batch = j.batch_uuid;
            var s = j.summary;
            var cells = [['Baru', s.new, 'success'], ['Diperbarui', s.update, 'primary'], ['Konflik', s.conflict, 'warning'], ['Duplikat', s.duplicate, 'secondary'], ['Tidak valid', s.invalid, 'danger']];
            box.innerHTML = '<div class="row g-2 text-center mb-2">' + cells.map(function (x) {
                return '<div class="col"><div class="gis-kpi text-' + x[2] + '" style="font-size:1.2rem">' + x[1] + '</div><div class="gis-kpi-label">' + x[0] + '</div></div>';
            }).join('') + '</div>'
                + (j.invalid.length ? '<div class="gis-note text-danger mb-2">Contoh tidak valid: ' + j.invalid.slice(0, 3).map(function (i) { return esc('#' + i.index + ' ' + i.error); }).join('; ') + '</div>' : '')
                + '<div class="gis-note mb-2">Belum ada yang disimpan. Konflik tidak ditimpa, hanya dicatat untuk Anda tinjau.</div>'
                + '<button class="btn btn-sm btn-success me-2" id="btnApply"' + ((s.new + s.update + s.conflict) === 0 ? ' disabled' : '') + '>Terapkan</button><button class="btn btn-sm btn-outline-secondary" id="btnCancel">Batalkan</button>';
            $('btnApply').onclick = async function () {
                try {
                    var a = await post('/import/' + batch + '/apply', {});
                    toast('Diterapkan: ' + a.created + ' baru, ' + a.updated + ' diperbarui, ' + a.conflicts + ' konflik.', 'success');
                    box.classList.add('d-none');
                    $('importFile').value = '';
                    refresh();
                } catch (e) { toast(e.message, 'danger'); }
            };
            $('btnCancel').onclick = async function () {
                try { await post('/import/' + batch + '/cancel', {}); } catch (e) { /* abaikan */ }
                box.classList.add('d-none');
            };
        } catch (e) { box.innerHTML = '<div class="text-danger gis-note">' + esc(e.message) + '</div>'; }
    });

    $('conflictsBox').addEventListener('click', async function (e) {
        var id = e.target.getAttribute && e.target.getAttribute('data-conflict');
        if (!id) return;
        try {
            var c = (await api('/conflicts/' + id)).conflict;
            var d = $('conflictDetail');
            d.classList.remove('d-none');
            var show = function (o) { return esc(JSON.stringify(o, null, 2)); };
            d.innerHTML = '<div class="fw-bold mb-2">Konflik #' + c.id + ' - beda pada: ' + esc(c.fields.join(', ')) + (c.stale ? ' <span class="badge text-bg-warning">data lokal berubah lagi</span>' : '') + '</div>'
                + '<div class="gis-diff"><div><div class="gis-note mb-1">Data saat ini (revisi ' + esc(c.current_revision) + ')</div><pre>' + show(c.local) + '</pre></div>'
                + '<div><div class="gis-note mb-1">Dari file/sumber luar (revisi ' + esc(c.external_revision === null ? 'tidak ada' : c.external_revision) + ')</div><pre>' + show(c.external) + '</pre></div></div>'
                + (has('gis.conflict.resolve')
                    ? '<div class="mt-2 d-flex gap-2 flex-wrap"><button class="btn btn-sm btn-primary" data-decide="keep_local" data-id="' + c.id + '">Pertahankan data saat ini</button>'
                    + '<button class="btn btn-sm btn-outline-danger" data-decide="accept_external" data-id="' + c.id + '">Terima data luar</button>'
                    + '<button class="btn btn-sm btn-outline-secondary" data-decide="ignore" data-id="' + c.id + '">Abaikan</button></div>'
                    : '<div class="gis-note mt-2">Anda tidak memiliki izin menyelesaikan konflik.</div>');
        } catch (err) { toast(err.message, 'danger'); }
    });
    $('conflictDetail').addEventListener('click', async function (e) {
        var dec = e.target.getAttribute && e.target.getAttribute('data-decide');
        if (!dec) return;
        if (dec === 'accept_external' && !confirm('Data saat ini akan diganti dengan data dari luar. Lanjutkan?')) return;
        try {
            await post('/conflicts/' + e.target.getAttribute('data-id') + '/resolve', { decision: dec });
            toast('Keputusan disimpan.', 'success');
            $('conflictDetail').classList.add('d-none');
            refresh();
        } catch (err) { toast(err.message, 'danger'); }
    });
    $('jobsBody').addEventListener('click', async function (e) {
        var u = e.target.getAttribute && e.target.getAttribute('data-retry');
        if (!u) return;
        try { await post('/jobs/' + u + '/retry', {}); toast('Job diulang.', 'info'); loadJobs(); } catch (err) { toast(err.message, 'danger'); }
    });
    $('tokensBody').addEventListener('click', async function (e) {
        var id = e.target.getAttribute && e.target.getAttribute('data-revoke');
        if (!id) return;
        if (!confirm('Cabut tautan ini? Pengguna yang memakainya akan kehilangan akses.')) return;
        try { await api('/tokens/' + id, { method: 'DELETE' }); toast('Tautan dicabut.', 'success'); loadTokens(); } catch (err) { toast(err.message, 'danger'); }
    });
    $('tokenForm').addEventListener('submit', async function (e) {
        e.preventDefault();
        var layers = Array.prototype.map.call($('tkLayers').querySelectorAll('input:checked'), function (i) { return i.value; });
        if (!layers.length) return toast('Pilih minimal satu layer.', 'warning');
        try {
            var j = await post('/tokens', { label: $('tkLabel').value, purpose: $('tkPurpose').value, days: Number($('tkDays').value) || 90, layers: layers });
            var url = j.map_url || j.network_link_url || j.geojson_url;
            var box = $('tokenCreated');
            box.classList.remove('d-none');
            box.innerHTML = '<div class="fw-bold mb-1">' + (j.map_url ? 'Tautan peta dibuat - buka di HP/browser mana pun. ' : '') + 'Salin sekarang, tidak akan ditampilkan lagi.</div><div class="gis-mono mb-2" id="tkUrl"></div><button class="btn btn-sm btn-success" id="tkCopy">Salin</button> <span class="gis-note">' + esc(j.warning) + '</span>';
            $('tkUrl').textContent = url;
            $('tkCopy').onclick = function () {
                navigator.clipboard.writeText(url).then(function () { toast('Tautan disalin.', 'success'); }).catch(function () { toast('Salin manual dari kotak di atas.', 'warning'); });
            };
            loadTokens();
        } catch (err) { toast(err.message, 'danger'); }
    });

    (async function init() {
        try { perms = (await api('/permissions/me')).permissions; } catch (e) {
            $('gisBanner').classList.remove('d-none');
            $('gisBanner').textContent = e.status === 403 ? 'Anda tidak memiliki izin GIS.' : 'Modul GIS tidak dapat dihubungi: ' + e.message;
            return;
        }
        applyPerms();
        await refresh();
        window.__gisTimer = setInterval(function () { if (!document.hidden) loadJobs().catch(function () {}); }, 15000);
        if (window.mtbRegisterPageCleanup) window.mtbRegisterPageCleanup(function () { clearInterval(window.__gisTimer); });
    })();
})();
