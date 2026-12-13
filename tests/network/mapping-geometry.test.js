const test = require('node:test');
const assert = require('node:assert');
const { resolveLineCoords } = require('../../utils/mappingGeometry');

const FB = [[-7.5, 109.2], [-7.6, 109.3]];

test('memakai kolom coordinates (Leaflet [lat,lng]) bila valid', () => {
    const r = resolveLineCoords('[[-7.1,109.1],[-7.2,109.2],[-7.3,109.3]]', null, FB);
    assert.deepStrictEqual(r, [[-7.1, 109.1], [-7.2, 109.2], [-7.3, 109.3]]);
});

test('polyline_geojson [lng,lat] dibalik ke [lat,lng]', () => {
    const gj = JSON.stringify({ type: 'LineString', coordinates: [[109.1, -7.1], [109.2, -7.2]] });
    assert.deepStrictEqual(resolveLineCoords(null, gj, FB), [[-7.1, 109.1], [-7.2, 109.2]]);
});

test('JSON rusak atau titik tidak valid jatuh ke garis lurus fallback', () => {
    assert.deepStrictEqual(resolveLineCoords('{rusak', 'x', FB), FB);
    assert.deepStrictEqual(resolveLineCoords('[[999,1],[2,3]]', null, FB), FB);
});

test('tanpa garis valid mengembalikan array kosong', () => {
    assert.deepStrictEqual(resolveLineCoords(null, null, [[null, null], [null, null]]), []);
    assert.deepStrictEqual(resolveLineCoords(null, null, [[0, 0], [-7.5, 109.2]]), []);
});
