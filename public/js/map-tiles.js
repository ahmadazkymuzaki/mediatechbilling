/**
 * Penyelaras sumber peta dasar untuk seluruh halaman peta admin/teknisi.
 * - Basemap Carto lama kini meminta API key (tampil watermark "API KEY REQUIRED"),
 *   jadi diganti ke satu sumber yang sama dengan Peta Terpusat.
 * - Secara default nama tempat, logo bisnis, dan transit disembunyikan agar peta fokus
 *   pada pelanggan dan jaringan. Pengguna bisa menyalakannya (disimpan di browser).
 * - Mode gelap memakai filter CSS pada tile yang sama.
 * Untuk mengganti penyedia, ubah ROAD, SUBS, dan CLEAN di sini saja.
 */
(function () {
    'use strict';
    if (window.__MTB_TILES_PATCHED__ || !window.L || !L.tileLayer) return;
    window.__MTB_TILES_PATCHED__ = true;

    var ROAD = 'https://{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}';
    var SUBS = ['mt0', 'mt1', 'mt2', 'mt3'];
    var CLEAN = '&apistyle=' + encodeURIComponent('s.t:2|p.v:off,s.t:4|p.v:off'); // POI & transit mati
    var KEY = 'mtb_map_labels';

    function labelsOn() {
        try { return window.localStorage.getItem(KEY) === '1'; } catch (e) { return false; }
    }

    function transform(url) {
        if (typeof url !== 'string') return url;
        if (/basemaps\.cartocdn\.com/.test(url)) url = ROAD;
        else if (/^http:\/\/\{s\}\.google\.com/.test(url)) url = url.replace(/^http:/, 'https:');
        if (/google\.com\/vt\//.test(url) && !labelsOn()) {
            if (/lyrs=m(&|$)/.test(url) && url.indexOf('apistyle=') === -1) url += CLEAN;
            else if (/lyrs=y(&|$)/.test(url)) url = url.replace(/lyrs=y(&|$)/, 'lyrs=s$1'); // satelit tanpa label
        }
        return url;
    }

    var style = document.createElement('style');
    style.textContent = '.mtb-tiles-dark{filter:invert(1) hue-rotate(180deg) brightness(.92) contrast(.9) saturate(.8);}';
    document.head.appendChild(style);

    var original = L.tileLayer;
    var patched = function (url, options) {
        var opts = Object.assign({}, options);
        var raw = url;
        if (typeof url === 'string') {
            if (/basemaps\.cartocdn\.com/.test(url)) {
                var dark = /dark_all/.test(url);
                opts.subdomains = SUBS;
                opts.maxZoom = Math.min(opts.maxZoom || 20, 20);
                opts.attribution = '\u00a9 Google Maps';
                if (dark) opts.className = ((opts.className || '') + ' mtb-tiles-dark').trim();
            }
            url = transform(url);
        }
        var layer = original.call(L, url, opts);
        layer._mtbRawUrl = raw;
        return layer;
    };
    Object.keys(original).forEach(function (k) { patched[k] = original[k]; });
    L.tileLayer = patched;

    window.MTBTiles = {
        labels: labelsOn,
        setLabels: function (on) {
            try { window.localStorage.setItem(KEY, on ? '1' : '0'); } catch (e) { /* abaikan */ }
        },
        refresh: function (layer) {
            if (!layer || !layer._mtbRawUrl) return;
            var nextUrl = transform(layer._mtbRawUrl);
            layer.setUrl(nextUrl, false);
            if (layer._map && typeof layer.redraw === 'function') layer.redraw();
        },
        transform: transform
    };
})();
