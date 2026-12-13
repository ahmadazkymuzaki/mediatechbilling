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

test('rute OSRM yang berhenti di jalan mentok otomatis disambung lurus ke titik Sumber dan Tujuan', () => {
    const start = [-7.5400, 109.2200];
    const roadStart = [-7.5403, 109.2202]; // ~40m dari start
    const roadEnd = [-7.5410, 109.2210];
    const end = [-7.5414, 109.2215]; // ~70m dari roadEnd
    const r = resolveLineCoords(JSON.stringify([roadStart, roadEnd]), null, [start, end]);
    assert.deepStrictEqual(r[0], start);
    assert.deepStrictEqual(r[1], roadStart);
    assert.deepStrictEqual(r[2], roadEnd);
    assert.deepStrictEqual(r[3], end);
});
