/* Peta web bersama MediaTech (baca-saja). Semua teks dinamis di-escape; tidak ada eval/innerHTML dari data mentah. */
(function () {
    'use strict';
    var cfg = JSON.parse(document.getElementById('gis-cfg').textContent);
    var API = '/api/gis/google-maps/geojson';
    var REFRESH_MS = 5 * 60 * 1000;
    var DEFAULT_CENTER = [-7.43, 109.24];
    var $ = function (id) { return document.getElementById(id); };
    var esc = function (s) {
        return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    };
    var layerMeta = {};
    cfg.layers.forEach(function (l) { layerMeta[l.code] = l; });

    var state = { features: [], visible: {}, renderer: null, timer: null, loading: false };
    cfg.layers.forEach(function (l) { state.visible[l.code] = l.code !== 'customers'; });

    function setStatus(msg, isErr) {
        var el = $('status');
        el.textContent = msg;
        el.className = isErr ? 'err' : '';
    }

    // ---------- data ----------
    function normalize(f) {
        var g = f.geometry, p = f.properties || {};
        if (!g) return null;
        var o = { id: f.id, props: p, layer: p.layer || 'imported', type: g.type };
        if (g.type === 'Point') o.pos = [g.coordinates[1], g.coordinates[0]];
        else if (g.type === 'LineString') o.path = g.coordinates.map(function (c) { return [c[1], c[0]]; });
        else if (g.type === 'MultiLineString') o.path = g.coordinates[0].map(function (c) { return [c[1], c[0]]; });
        else return null;
        return o;
    }
    async function loadAll() {
        var all = [], cursor = 0, pages = 0;
        do {
            var url = API + '?limit=2000' + (cursor ? '&cursor=' + cursor : '');
            var r = await fetch(url, { headers: { 'Authorization': 'Bearer ' + cfg.token, 'Accept': 'application/json' }, cache: 'no-store' });
            if (r.status === 401 || r.status === 403) { var e = new Error('Tautan sudah tidak berlaku. Minta tautan baru ke admin.'); e.fatal = true; throw e; }
            if (!r.ok) throw new Error('Gagal memuat data (' + r.status + ')');
            var j = await r.json();
            j.features.forEach(function (f) { var n = normalize(f); if (n) all.push(n); });
            cursor = j.next_cursor; pages++;
        } while (cursor && pages < 40);
        return all;
    }

    // ---------- info popup ----------
    function infoHtml(f) {
        var p = f.props, meta = layerMeta[f.layer] || { name: f.layer, color: '#64748b' };
        var rows = [];
        if (p.code) rows.push(['Kode', p.code]);
        if (p.status) rows.push(['Status', p.status]);
        if (p.capacity !== undefined && p.capacity !== null) rows.push(['Kapasitas', p.capacity + ' port']);
        if (p.available_ports !== undefined && p.available_ports !== null) rows.push(['Port kosong', p.available_ports]);
        if (p.length_m) rows.push(['Panjang', Number(p.length_m) >= 1000 ? (Number(p.length_m) / 1000).toFixed(2) + ' km' : Math.round(p.length_m) + ' m']);
        if (p.from || p.to) rows.push(['Rute', (p.from || '?') + ' > ' + (p.to || '?')]);
        var pt = f.pos || (f.path && f.path[Math.floor(f.path.length / 2)]);
        var nav = typeof p.navigate_url === 'string' && p.navigate_url.indexOf('https://www.google.com/maps/') === 0 ? p.navigate_url : '';
        if (!nav && pt) nav = 'https://www.google.com/maps/dir/?api=1&destination=' + pt[0].toFixed(6) + ',' + pt[1].toFixed(6) + '&travelmode=driving';
        return '<div class="info"><h3>' + esc(p.name || '(tanpa nama)') + '</h3><span class="tag" style="background:' + esc(meta.color) + '">' + esc(meta.name) + '</span>'
            + '<dl>' + rows.map(function (r) { return '<dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + '</dd>'; }).join('') + '</dl>'
            + '<div class="acts">' + (nav ? '<a href="' + esc(nav) + '" target="_blank" rel="noopener noreferrer">Navigasi</a>' : '')
            + (pt ? '<button type="button" data-copy="' + esc(pt[0].toFixed(6) + ',' + pt[1].toFixed(6)) + '">Salin koordinat</button>' : '') + '</div></div>';
    }
    document.addEventListener('click', function (e) {
        var t = e.target.closest && e.target.closest('[data-copy]');
        if (!t) return;
        var txt = t.getAttribute('data-copy');
        (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject()).then(function () { t.textContent = 'Tersalin'; }, function () { t.textContent = txt; });
    });

    // Titik untuk zoom awal: abaikan titik default Jakarta dan outlier >30 km dari median (data koordinat belum rapi)
    function viewPoints(feats) {
        var pts = [];
        feats.forEach(function (f) { if (f.pos) pts.push(f.pos); else if (f.path) f.path.forEach(function (c) { pts.push(c); }); });
        pts = pts.filter(function (p) { return !(Math.abs(p[0] + 6.2088) < 0.002 && Math.abs(p[1] - 106.8456) < 0.002) || pts.length < 3; });
        if (pts.length < 3) return pts;
        var med = function (a) { var b = a.slice().sort(function (x, y) { return x - y; }); return b[Math.floor(b.length / 2)]; };
        var mLat = med(pts.map(function (p) { return p[0]; })), mLng = med(pts.map(function (p) { return p[1]; }));
        var kx = 111.32 * Math.cos(mLat * Math.PI / 180), ky = 110.57;
        var near = pts.filter(function (p) { return Math.hypot((p[0] - mLat) * ky, (p[1] - mLng) * kx) <= 30; });
        return near.length ? near : pts;
    }

    // ---------- renderer Leaflet + OpenStreetMap (tanpa API key) ----------
    function leafletRenderer() {
        var map = L.map('map', { preferCanvas: true, zoomControl: false }).setView(DEFAULT_CENTER, 11);
        L.control.zoom({ position: 'bottomright' }).addTo(map);
        // referrerPolicy 'origin': kebijakan tile OpenStreetMap mewajibkan Referer; hanya domain yang dikirim (token di path tidak ikut).
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, referrerPolicy: 'origin', attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors' }).addTo(map);
        var groups = {}, me = null;
        function group(code) { if (!groups[code]) groups[code] = L.layerGroup(); return groups[code]; }
        return {
            name: 'OpenStreetMap',
            clear: function () { Object.keys(groups).forEach(function (k) { groups[k].clearLayers(); }); },
            add: function (f) {
                var color = (layerMeta[f.layer] || {}).color || '#3b82f6', o;
                if (f.pos) {
                    var big = f.layer === 'odc' || f.layer === 'pop' || f.layer === 'olt';
                    o = L.circleMarker(f.pos, { radius: big ? 9 : 6, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1 });
                } else {
                    o = L.polyline(f.path, { color: color, weight: 3, opacity: .85 });
                }
                o.bindPopup(function () { return infoHtml(f); }, { maxWidth: 280 });
                f._o = o; group(f.layer).addLayer(o);
            },
            setVisible: function (code, on) { var g = group(code); if (on) g.addTo(map); else map.removeLayer(g); },
            fit: function (feats) {
                var pts = viewPoints(feats);
                if (pts.length) map.fitBounds(L.latLngBounds(pts), { paddingTopLeft: [40, 150], paddingBottomRight: [40, 50], maxZoom: 17 });
            },
            focus: function (f) { var c = f.pos || f.path[Math.floor(f.path.length / 2)]; map.setView(c, Math.max(map.getZoom(), 17)); if (f._o) f._o.openPopup(f.pos ? undefined : c); },
            locate: function (pos) {
                if (me) map.removeLayer(me);
                me = L.marker(pos, { icon: L.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }) }).addTo(map);
                map.setView(pos, Math.max(map.getZoom(), 16));
            }
        };
    }

    // ---------- renderer Google Maps (bila ada API key di server) ----------
    function googleRenderer() {
        var gm = window.google.maps;
        var map = new gm.Map($('map'), { center: { lat: DEFAULT_CENTER[0], lng: DEFAULT_CENTER[1] }, zoom: 11, mapTypeId: 'roadmap', streetViewControl: false, fullscreenControl: false, mapTypeControl: true, gestureHandling: 'greedy', clickableIcons: false });
        var info = new gm.InfoWindow(), items = {}, me = null;
        return {
            name: 'Google Maps',
            clear: function () { Object.keys(items).forEach(function (k) { items[k].forEach(function (o) { o.setMap(null); }); }); items = {}; },
            add: function (f) {
                var color = (layerMeta[f.layer] || {}).color || '#3b82f6', o;
                if (f.pos) {
                    var big = f.layer === 'odc' || f.layer === 'pop' || f.layer === 'olt';
                    o = new gm.Marker({ position: { lat: f.pos[0], lng: f.pos[1] }, icon: { path: gm.SymbolPath.CIRCLE, scale: big ? 8 : 6, fillColor: color, fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2 }, optimized: true });
                } else {
                    o = new gm.Polyline({ path: f.path.map(function (c) { return { lat: c[0], lng: c[1] }; }), strokeColor: color, strokeOpacity: .85, strokeWeight: 3 });
                }
                o.addListener('click', function (ev) { info.setContent(infoHtml(f)); if (f.pos) info.open({ map: map, anchor: o }); else { info.setPosition(ev.latLng); info.open({ map: map }); } });
                f._o = o; (items[f.layer] = items[f.layer] || []).push(o);
            },
            setVisible: function (code, on) { (items[code] || []).forEach(function (o) { o.setMap(on ? map : null); }); },
            fit: function (feats) {
                var b = new gm.LatLngBounds(), n = 0;
                feats.forEach(function (f) { if (f.pos) { b.extend({ lat: f.pos[0], lng: f.pos[1] }); n++; } else if (f.path) f.path.forEach(function (c) { b.extend({ lat: c[0], lng: c[1] }); n++; }); });
                if (n) map.fitBounds(b, 60);
            },
            focus: function (f) {
                var c = f.pos || f.path[Math.floor(f.path.length / 2)];
                map.panTo({ lat: c[0], lng: c[1] }); map.setZoom(Math.max(map.getZoom(), 17));
                info.setContent(infoHtml(f));
                if (f.pos && f._o) info.open({ map: map, anchor: f._o }); else { info.setPosition({ lat: c[0], lng: c[1] }); info.open({ map: map }); }
            },
            locate: function (pos) {
                if (me) me.setMap(null);
                me = new gm.Marker({ map: map, position: { lat: pos[0], lng: pos[1] }, icon: { path: gm.SymbolPath.CIRCLE, scale: 8, fillColor: '#2563eb', fillOpacity: 1, strokeColor: '#fff', strokeWeight: 3 } });
                map.panTo({ lat: pos[0], lng: pos[1] }); map.setZoom(Math.max(map.getZoom(), 16));
            }
        };
    }

    // ---------- UI ----------
    function buildChips() {
        var counts = {};
        state.features.forEach(function (f) { counts[f.layer] = (counts[f.layer] || 0) + 1; });
        $('chips').innerHTML = cfg.layers.filter(function (l) { return counts[l.code]; }).map(function (l) {
            return '<button type="button" class="chip' + (state.visible[l.code] ? '' : ' off') + '" data-layer="' + esc(l.code) + '"><i style="background:' + esc(l.color) + '"></i>' + esc(l.name) + ' <small>' + counts[l.code] + '</small></button>';
        }).join('');
    }
    $('chips').addEventListener('click', function (e) {
        var b = e.target.closest('[data-layer]');
        if (!b) return;
        var code = b.getAttribute('data-layer');
        state.visible[code] = !state.visible[code];
        b.classList.toggle('off', !state.visible[code]);
        state.renderer.setVisible(code, state.visible[code]);
    });

    var searchTimer = null;
    $('q').addEventListener('input', function () {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(function () {
            var q = $('q').value.trim().toLowerCase(), box = $('results');
            if (q.length < 2) { box.hidden = true; return; }
            var hits = state.features.filter(function (f) {
                return ((f.props.name || '') + ' ' + (f.props.code || '')).toLowerCase().indexOf(q) >= 0;
            }).slice(0, 8);
            box.innerHTML = hits.length ? hits.map(function (f, i) {
                return '<button type="button" data-hit="' + i + '">' + esc(f.props.name || f.props.code) + '<small>' + esc((layerMeta[f.layer] || {}).name || f.layer) + (f.props.code ? ' - ' + esc(f.props.code) : '') + '</small></button>';
            }).join('') : '<div class="none">Tidak ditemukan</div>';
            box.hidden = false;
            box._hits = hits;
        }, 150);
    });
    $('results').addEventListener('click', function (e) {
        var b = e.target.closest('[data-hit]');
        if (!b) return;
        var f = $('results')._hits[Number(b.getAttribute('data-hit'))];
        $('results').hidden = true;
        if (f) { if (!state.visible[f.layer]) { state.visible[f.layer] = true; state.renderer.setVisible(f.layer, true); buildChips(); } state.renderer.focus(f); }
    });
    $('btnLocate').addEventListener('click', function () {
        if (!navigator.geolocation) return setStatus('Perangkat tidak mendukung lokasi.', true);
        setStatus('Mencari lokasi...');
        navigator.geolocation.getCurrentPosition(function (p) { state.renderer.locate([p.coords.latitude, p.coords.longitude]); setStatus('Lokasi ditemukan.'); },
            function () { setStatus('Lokasi tidak diizinkan/tersedia.', true); }, { enableHighAccuracy: true, timeout: 12000 });
    });

    async function refresh(first) {
        if (state.loading) return;
        state.loading = true;
        try {
            if (first) setStatus('Memuat data...');
            var feats = await loadAll();
            state.features = feats;
            state.renderer.clear();
            feats.forEach(function (f) { state.renderer.add(f); });
            cfg.layers.forEach(function (l) { state.renderer.setVisible(l.code, !!state.visible[l.code]); });
            buildChips();
            if (first) state.renderer.fit(feats.filter(function (f) { return state.visible[f.layer]; }));
            var now = new Date();
            setStatus(feats.length + ' objek | ' + state.renderer.name + ' | ' + ('0' + now.getHours()).slice(-2) + ':' + ('0' + now.getMinutes()).slice(-2));
        } catch (e) {
            setStatus(e.message || 'Gagal memuat.', true);
            if (e.fatal && state.timer) { clearInterval(state.timer); state.timer = null; }
        }
        state.loading = false;
    }
    $('btnReload').addEventListener('click', function () { refresh(false); });

    function start(renderer) {
        state.renderer = renderer;
        refresh(true);
        state.timer = setInterval(function () { if (!document.hidden) refresh(false); }, REFRESH_MS);
    }

    // ---------- pilih penampil ----------
    function useLeaflet() { start(leafletRenderer()); }
    if (cfg.googleKey) {
        var failed = false;
        // Google memanggil ini bila API key ditolak (salah/dibatasi/belum ditagihkan): beralih bersih ke OpenStreetMap
        window.gm_authFailure = function () {
            if (failed) return;
            failed = true;
            if (state.timer) { clearInterval(state.timer); state.timer = null; }
            state.renderer = null; state.loading = false;
            $('map').innerHTML = ''; $('map').removeAttribute('style');
            useLeaflet();
        };
        window.__gisMapReady = function () {
            if (failed || state.renderer) return;
            try { start(googleRenderer()); } catch (e) { failed = true; useLeaflet(); }
        };
        var s = document.createElement('script');
        s.src = 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(cfg.googleKey) + '&callback=__gisMapReady&loading=async&v=weekly';
        s.async = true;
        s.onerror = function () { if (!state.renderer) { failed = true; useLeaflet(); } };
        document.head.appendChild(s);
        // jaring pengaman: bila Google tidak memuat dalam 8 detik, pakai OSM
        setTimeout(function () { if (!state.renderer && !failed) { failed = true; useLeaflet(); } }, 8000);
    } else {
        useLeaflet();
    }
})();
