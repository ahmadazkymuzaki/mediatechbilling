const test = require('node:test');
const assert = require('node:assert/strict');
const { openGisDb } = require('../../services/gis/db');
const { GisRepository, GisError } = require('../../services/gis/repository');
const geo = require('../../services/gis/geometry');

const pt = (lng, lat) => ({ type: 'Point', coordinates: [lng, lat] });
async function fresh() { const g = await openGisDb(':memory:'); return { g, repo: new GisRepository(g) }; }

test('migrasi aman dijalankan berulang dan membuat semua tabel + RTree', async () => {
    const g = await openGisDb(':memory:');
    await g.migrate(); await g.migrate();
    const names = (await g.all(`SELECT name FROM sqlite_master WHERE type IN ('table')`)).map((r) => r.name);
    for (const t of ['gis_features', 'gis_geometries', 'gis_layers', 'gis_feature_relations', 'gis_external_mappings', 'gis_sync_connections',
        'gis_sync_jobs', 'gis_sync_logs', 'gis_sync_conflicts', 'gis_import_batches', 'gis_export_batches', 'gis_tombstones', 'gis_feature_rtree']) {
        assert.ok(names.includes(t), `tabel ${t} harus ada`);
    }
    assert.ok((await g.all('SELECT * FROM gis_layers')).length >= 10);
    await g.close();
});

test('validasi geometri: rentang WGS84, urutan, ring, jumlah koordinat', () => {
    assert.ok(geo.validateGeometry(pt(109.2, -7.4)).ok);
    assert.equal(geo.validateGeometry(pt(109.2, -97)).ok, false, 'lat di luar rentang');
    assert.equal(geo.validateGeometry(pt(200, 0)).ok, false, 'lng di luar rentang');
    assert.equal(geo.validateGeometry({ type: 'Point', coordinates: ['a', 'b'] }).ok, false);
    assert.equal(geo.validateGeometry({ type: 'LineString', coordinates: [[1, 1]] }).ok, false);
    assert.equal(geo.validateGeometry({ type: 'LineString', coordinates: [[1, 1], [1, 1]] }).ok, false, 'titik sama semua');
    assert.ok(geo.validateGeometry({ type: 'LineString', coordinates: [[109, -7], [109.1, -7.1]] }).ok);
    assert.equal(geo.validateGeometry({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1]]] }).ok, false, 'ring tidak tertutup');
    assert.ok(geo.validateGeometry({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }).ok);
    assert.equal(geo.validateGeometry({ type: 'GeometryCollection', geometries: [] }).ok, false);
    assert.equal(geo.validateGeometry(null).ok, false);
    const big = { type: 'LineString', coordinates: Array.from({ length: geo.MAX_COORDS + 1 }, (_, i) => [i / 1e6, 0]) };
    assert.equal(geo.validateGeometry(big).ok, false);
});

test('panjang kabel dihitung dari geometri (haversine)', () => {
    const l = geo.lengthOf({ type: 'LineString', coordinates: [[109, -7], [109.01, -7]] });
    assert.ok(l.meters > 1090 && l.meters < 1120, `~1.1 km, dapat ${l.meters}`);
    assert.equal(geo.lengthOf(pt(1, 1)).meters, 0);
});

test('upsert: UUID permanen, revisi naik hanya saat ada perubahan, audit tercatat', async () => {
    const { g, repo } = await fresh();
    const a = await repo.upsert({ source_type: 'odp', source_id: '7', layer_code: 'odp', name: 'ODP A', geometry: pt(109.2, -7.4) });
    assert.equal(a.action, 'created'); assert.equal(a.revision, 1);
    const same = await repo.upsert({ source_type: 'odp', source_id: '7', layer_code: 'odp', name: 'ODP A', geometry: pt(109.2, -7.4) });
    assert.equal(same.action, 'unchanged'); assert.equal(same.uuid, a.uuid); assert.equal(same.revision, 1);
    const upd = await repo.upsert({ source_type: 'odp', source_id: '7', layer_code: 'odp', name: 'ODP A2', geometry: pt(109.21, -7.4) });
    assert.equal(upd.action, 'updated'); assert.equal(upd.uuid, a.uuid); assert.equal(upd.revision, 2);
    assert.ok((await g.all(`SELECT * FROM gis_audit_logs WHERE feature_uuid=?`, [a.uuid])).length >= 2);
    await g.close();
});

test('revisi tidak cocok -> REVISION_CONFLICT, data tidak berubah', async () => {
    const { g, repo } = await fresh();
    const a = await repo.upsert({ layer_code: 'odp', name: 'X', feature_code: 'X1', geometry: pt(1, 1) });
    await assert.rejects(() => repo.upsert({ uuid: a.uuid, layer_code: 'odp', name: 'Y', geometry: pt(1, 1) }, { expectedRevision: 99 }), (e) => e.code === 'REVISION_CONFLICT' && e.status === 409);
    assert.equal((await repo.get(a.uuid)).properties.name, 'X');
    await g.close();
});

test('geometri tidak valid ditolak dan tidak menyisakan data setengah jadi', async () => {
    const { g, repo } = await fresh();
    await assert.rejects(() => repo.upsertMany([
        { layer_code: 'odp', name: 'ok', feature_code: 'o1', geometry: pt(1, 1) },
        { layer_code: 'odp', name: 'bad', feature_code: 'o2', geometry: pt(1, 999) }
    ]), GisError);
    assert.equal((await repo.counts()).total, 0, 'transaksi dibatalkan seluruhnya');
    await g.close();
});

test('bbox memakai RTree dan paginasi kursor konsisten', async () => {
    const { g, repo } = await fresh();
    for (let i = 0; i < 25; i++) await repo.upsert({ layer_code: 'customers', feature_code: `C${i}`, name: `C${i}`, geometry: pt(109 + i * 0.01, -7.4) });
    const inBox = await repo.list({ bbox: { west: 109.0, south: -7.5, east: 109.095, north: -7.3 }, limit: 100 });
    assert.equal(inBox.items.length, 10);
    assert.equal((await repo.list({ bbox: { w: 109.0, s: -7.5, e: 109.095, n: -7.3 } })).items.length, 10, 'bentuk {w,s,e,n} dari parseBbox juga bekerja');
    await assert.rejects(() => repo.list({ bbox: { foo: 1 } }), (e) => e.status === 400);
    const p1 = await repo.list({ limit: 10 });
    assert.equal(p1.items.length, 10); assert.ok(p1.next_cursor);
    const p2 = await repo.list({ limit: 10, cursor: p1.next_cursor });
    const p3 = await repo.list({ limit: 10, cursor: p2.next_cursor });
    assert.equal(p3.items.length, 5); assert.equal(p3.next_cursor, null);
    const ids = new Set([...p1.items, ...p2.items, ...p3.items].map((f) => f.id));
    assert.equal(ids.size, 25, 'tidak ada duplikat/loncat antar halaman');
    await g.close();
});

test('soft delete: hilang dari daftar + RTree, tombstone & audit tercatat', async () => {
    const { g, repo } = await fresh();
    const a = await repo.upsert({ layer_code: 'poles', feature_code: 'P1', name: 'Tiang', geometry: pt(109, -7) });
    await repo.softDelete(a.uuid, { actor: 'tester' });
    assert.equal(await repo.get(a.uuid), null);
    assert.equal((await repo.list({ bbox: { west: 108, south: -8, east: 110, north: -6 } })).items.length, 0);
    assert.equal((await g.all('SELECT * FROM gis_tombstones')).length, 1);
    await assert.rejects(() => repo.softDelete(a.uuid), (e) => e.status === 404);
    await g.close();
});

test('baris GIS tidak menyimpan kunci sensitif dari properti ekspor (safeProps)', () => {
    const { safeProps } = require('../../services/gis/formats/common');
    const out = safeProps({ ok: 1, password: 'x', pppoe_username: 'u', phone: '08', alamat: 'jl', api_key: 'k', nested: { a: 1 }, ip_address: '1.1.1.1', capacity: 8 });
    assert.deepEqual(Object.keys(out).sort(), ['capacity', 'ok']);
});

test('regresi: NaN/null/boolean/string kosong BUKAN koordinat valid (tidak boleh menjadi 0,0)', () => {
    for (const bad of [[NaN, NaN], [null, null], [true, false], ['', ''], [Infinity, 1], [undefined, 1]]) {
        assert.equal(geo.validateGeometry({ type: 'Point', coordinates: bad }).ok, false, JSON.stringify(bad));
    }
    assert.ok(geo.validateGeometry({ type: 'Point', coordinates: ['109.2', '-7.4'] }).ok, 'string angka tetap diterima & dinormalkan');
    assert.deepEqual(geo.validateGeometry({ type: 'Point', coordinates: ['109.2', '-7.4'] }).geometry.coordinates, [109.2, -7.4]);
});
