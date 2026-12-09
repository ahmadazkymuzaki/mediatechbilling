/*
 * AdmFilter — komponen filter collapsible reusable untuk halaman Admin.
 * Tidak menyimpan/mengubah state filter: hanya membaca nilai kontrol di dalam panel,
 * menampilkan jumlah filter aktif + chip, dan membuka/menutup panel (hanya tampilan).
 *
 * Markup (lihat docs/ADMIN_FILTER_REDESIGN.md):
 *   [data-adm-filter] > [data-adm-filter-toggle] (+ [data-adm-filter-label], [data-adm-filter-count])
 *                     > [data-adm-filter-chips]
 *                     > [data-adm-filter-panel] > kontrol (select/input) di dalam .adm-field
 *   Opsional: data-label="..." pada kontrol/.adm-field untuk nama chip;
 *             data-adm-filter-reset pada tombol reset (handler reset tetap milik halaman).
 */
(function () {
    'use strict';
    var $ = window.jQuery;
    var instances = [];

    function all(root, sel) { return Array.prototype.slice.call(root.querySelectorAll(sel)); }

    // data-adm-defaults="empty" pada root: nilai kosong dianggap default (untuk halaman yang merender nilai filter dari server/query string)
    function emptyMode(el) { var r = el.closest('[data-adm-filter]'); return !!(r && r.getAttribute('data-adm-defaults') === 'empty'); }
    function defaults(el) {
        if (emptyMode(el)) {
            if (el.tagName === 'SELECT') {
                var has = all(el, 'option').some(function (o) { return o.value === ''; });
                return [has || !el.options.length ? '' : el.options[0].value];
            }
            return [''];
        }
        if (el.tagName === 'SELECT') {
            var d = all(el, 'option').filter(function (o) { return o.defaultSelected; }).map(function (o) { return o.value; });
            if (!d.length && !el.multiple && el.options.length) d = [el.options[0].value];
            return d;
        }
        return [el.defaultValue || ''];
    }
    function current(el) {
        if (el.tagName === 'SELECT') return all(el, 'option').filter(function (o) { return o.selected; }).map(function (o) { return o.value; });
        return [el.value || ''];
    }
    function same(a, b) { return a.length === b.length && a.every(function (v, i) { return v === b[i]; }); }
    function isActive(el) {
        var c = current(el);
        if (el.multiple) return c.length > 0;
        return !same(c, defaults(el));
    }
    function labelOf(el) {
        var host = el.closest('[data-label]');
        if (host) return host.getAttribute('data-label');
        var f = el.closest('.adm-field');
        var l = f && f.querySelector('label');
        return l ? l.textContent.replace(/\s+/g, ' ').trim() : (el.id || 'Filter');
    }
    function textOf(el) {
        if (el.tagName === 'SELECT') {
            var sel = all(el, 'option').filter(function (o) { return o.selected && o.value !== ''; });
            if (el.multiple && sel.length > 1) return sel.length + ' dipilih';
            return sel.map(function (o) { return o.textContent.trim(); }).join(', ');
        }
        return el.value;
    }
    function fire(el) {
        if ($) { $(el).trigger('change'); }
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    function restore(el) {
        if (el.tagName === 'SELECT') {
            var d = defaults(el);
            all(el, 'option').forEach(function (o) { o.selected = d.indexOf(o.value) !== -1; });
        } else { el.value = el.defaultValue || ''; }
        fire(el);
    }

    function Panel(root) {
        var self = this;
        this.root = root;
        this.panel = root.querySelector('[data-adm-filter-panel]');
        this.toggle = root.querySelector('[data-adm-filter-toggle]');
        this.labelEl = root.querySelector('[data-adm-filter-label]');
        this.countEl = root.querySelector('[data-adm-filter-count]');
        this.chips = root.querySelector('[data-adm-filter-chips]');
        if (!this.panel) return;
        this.set(root.getAttribute('data-adm-filter') === 'open');
        if (this.toggle) this.toggle.addEventListener('click', function () { self.set(!self.isOpen()); });
        var rf = function () { self.refresh(); };
        if ($) { $(this.panel).on('change input', rf); } else { this.panel.addEventListener('change', rf); this.panel.addEventListener('input', rf); }
        if ($) { $(document).on('draw.dt xhr.dt', rf); }
        all(root, '[data-adm-filter-reset]').forEach(function (b) {
            b.addEventListener('click', function () { setTimeout(rf, 60); setTimeout(rf, 600); });
        });
        if (this.chips) this.chips.addEventListener('click', function (e) {
            var b = e.target.closest('[data-chip-idx]');
            if (!b) return;
            var el = self.controls()[+b.getAttribute('data-chip-idx')];
            if (el) { restore(el); self.refresh(); self.submitIfNeeded(); }
        });
        all(root, '[data-adm-filter-clear]').forEach(function (b) {
            b.addEventListener('click', function () {
                self.controls().forEach(restore);
                all(root, '.adm-search input').forEach(function (i) { i.value = ''; });
                self.refresh(); self.submitIfNeeded();
            });
        });
        [0, 400, 1200].forEach(function (t) { setTimeout(rf, t); });
    }
    Panel.prototype.controls = function () {
        return all(this.panel, 'select, input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not(.select2-search__field), textarea').filter(function (e) { return !e.closest('[data-adm-ignore]') && !e.hasAttribute('data-adm-ignore'); });
    };
    Panel.prototype.submitIfNeeded = function () {
        if (!this.root.hasAttribute('data-adm-submit')) return;
        var f = this.root.tagName === 'FORM' ? this.root : this.root.querySelector('form') || this.root.closest('form');
        if (f && f.requestSubmit) f.requestSubmit(); else if (f) f.submit();
    };
    Panel.prototype.isOpen = function () { return this.panel.classList.contains('is-open'); };
    Panel.prototype.set = function (open) {
        this.panel.classList.toggle('is-open', open);
        if (this.toggle) this.toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (this.labelEl) this.labelEl.textContent = open ? 'Sembunyikan Filter' : 'Tampilkan Filter';
    };
    Panel.prototype.refresh = function () {
        var ctl = this.controls(), n = 0, html = '';
        ctl.forEach(function (el, i) {
            if (!isActive(el)) return;
            n++;
            var t = textOf(el);
            html += '<span class="adm-chip"><span class="adm-chip-k">' + esc(labelOf(el)) + ':</span> ' + esc(t || '—') +
                '<button type="button" class="adm-chip-x" data-chip-idx="' + i + '" aria-label="Hapus filter ' + esc(labelOf(el)) + '"><i class="bi bi-x"></i></button></span>';
        });
        if (this.countEl) { this.countEl.textContent = n; this.countEl.hidden = n === 0; }
        if (this.chips) { this.chips.innerHTML = html; this.chips.hidden = n === 0; }
        this.root.classList.toggle('has-active', n > 0);
        return n;
    };
    function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

    function init() {
        all(document, '[data-adm-filter]').forEach(function (r) { if (!r.__adm) { r.__adm = new Panel(r); instances.push(r.__adm); } });
    }
    window.AdmFilter = { init: init, refresh: function () { instances.forEach(function (p) { p.refresh && p.refresh(); }); } };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
