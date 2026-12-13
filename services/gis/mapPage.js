/**
 * Halaman peta web bersama untuk tim lapangan (/gis/peta/:token).
 * - Dilindungi token `google_maps` (baca-saja). Token tidak valid = 404 seragam.
 * - Skrip tidak inline (CSP ketat); konfigurasi dikirim sebagai JSON non-eksekusi.
 * - API key Google Maps dibaca dari environment server saat permintaan, tidak pernah ada di repo.
 *   Tanpa key halaman tetap berfungsi memakai Leaflet + OpenStreetMap.
 */
const { xmlEsc } = require('./formats/common');

const KEY_RE = /^[A-Za-z0-9_-]{20,80}$/;

function googleKey(env = process.env) {
    const k = String(env.GOOGLE_MAPS_API_KEY || '').trim();
    return KEY_RE.test(k) ? k : '';
}

/** JSON aman untuk ditanam di HTML (mencegah penutupan tag/komentar). */
function safeJson(obj) {
    return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function cspHeader() {
    return [
        "default-src 'none'",
        "script-src 'self' https://maps.googleapis.com https://maps.gstatic.com https://unpkg.com",
        "style-src 'self' 'unsafe-inline' https://unpkg.com https://fonts.googleapis.com",
        "img-src 'self' data: blob: https:",
        "font-src 'self' https://fonts.gstatic.com data:",
        "connect-src 'self' https://maps.googleapis.com https://*.googleapis.com https://*.gstatic.com",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'none'"
    ].join('; ');
}

function renderMapPage({ token, layers, apiKey = '', title = 'Peta Jaringan MediaTech' }) {
    const cfg = {
        token,
        title,
        googleKey: apiKey,
        layers: layers.map((l) => ({ code: l.layer_code, name: l.layer_name, color: /^#[0-9a-f]{3,8}$/i.test(l.color || '') ? l.color : '#3b82f6' }))
    };
    return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${xmlEsc(title)}</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<link rel="stylesheet" href="/css/gis-public-map.css">
</head>
<body>
<div id="bar">
  <div class="row1">
    <div class="brand">${xmlEsc(title)}</div>
    <button id="btnLocate" type="button" title="Lokasi saya" aria-label="Lokasi saya">&#9737;</button>
    <button id="btnReload" type="button" title="Muat ulang" aria-label="Muat ulang">&#8635;</button>
  </div>
  <div class="row2">
    <input id="q" type="search" placeholder="Cari nama / kode (mis. ODP-12)" autocomplete="off" maxlength="60">
    <div id="results" hidden></div>
  </div>
  <div id="chips"></div>
</div>
<div id="map"></div>
<div id="status" aria-live="polite">Memuat...</div>
<script type="application/json" id="gis-cfg">${safeJson(cfg)}</script>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script src="/js/gis-public-map.js"></script>
</body>
</html>`;
}

module.exports = { renderMapPage, googleKey, safeJson, cspHeader, KEY_RE };
