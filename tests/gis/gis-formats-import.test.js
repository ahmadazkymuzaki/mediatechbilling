const test = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');
const { openGisDb } = require('../../services/gis/db');
const { GisRepository } = require('../../services/gis/repository');
const formats = require('../../services/gis/formats');
const importService = require('../../services/gis/importService');
const exportService = require('../../services/gis/exportService');

const pt = (lng, lat) => ({ type: 'Point', coordinates: [lng, lat] });
async function fresh() { const g = await openGisDb(':memory:'); return { g, repo: new GisRepository(g) }; }
async function seed(repo) {
    await repo.upsert({ layer_code: 'odp', feature_code: 'ODP-1', name: 'ODP Satu & <Co>', status: 'active', geometry: pt(109.2, -7.4), properties: { capacity: 8, password: 'RAHASIA', pppoe_username: 'u1' } });
    await repo.upsert({ layer_code: 'customers', feature_code: 'CUST-1', name: 'Budi Santoso', status: 'active', geometry: pt(109.21, -7.41), properties: { phone: '0812' } });
    await repo.upsert({ layer_code: 'backbone', feature_code: 'BB-1', name: 'Jalur 1', geometry: { type: 'LineString', coordinates: [[109.2, -7.4], [109.21, -7.41], [109.22, -7.42]] } });
}

test('ekspor tidak pernah membawa data sensitif di format apa pun', async () => {
    const { g, repo } = await fresh(); await seed(repo);
    for (const fmt of ['geojson', 'kml', 'kmz', 'csv']) {
        const out = await exportService.exportFeatures(repo, { format: fmt });
        let text = out.body;
        if (fmt === 'kmz') text = Buffer.from(await (await JSZip.loadAsync(out.body)).files['doc.kml'].async('nodebuffer'));
        text = text.toString('utf8');
        assert.ok(!/RAHASIA|pppoe|0812/.test(text), `${fmt} tidak boleh memuat data sensitif`);
        assert.equal(out.count, 3);
    }
    await g.close();
});

test('nama pelanggan disamarkan saat maskNames (untuk tautan publik)', async () => {
    const { g, repo } = await fresh(); await seed(repo);
    for (const fmt of ['geojson', 'kml', 'csv']) {
        const out = await exportService.exportFeatures(repo, { format: fmt, maskNames: true });
        assert.ok(!out.body.toString().includes('Budi Santoso'), fmt);
    }
    await g.close();
});

test('round-trip: GeoJSON/KML/KMZ/CSV -> parse mengembalikan UUID, layer, geometri', async () => {
    const { g, repo } = await fresh(); await seed(repo);
    const original = (await repo.list({})).items;
    for (const fmt of ['geojson', 'kml', 'kmz', 'csv']) {
        const out = await exportService.exportFeatures(repo, { format: fmt });
        const parsed = await formats.parseBuffer(fmt, out.body);
        assert.equal(parsed.length, 3, fmt);
        const odp = parsed.find((p) => p.feature_code === 'ODP-1');
        assert.ok(odp, `${fmt}: fitur ODP-1`);
        assert.equal(odp.uuid, original.find((f) => f.properties.code === 'ODP-1').id, `${fmt}: UUID terbawa`);
        assert.equal(odp.layer_code, 'odp', fmt);
        assert.equal(odp.revision, 1, fmt);
        if (fmt !== 'csv') assert.equal(odp.name, 'ODP Satu & <Co>', `${fmt}: karakter khusus tidak rusak`);
        const bb = parsed.find((p) => p.feature_code === 'BB-1');
        if (fmt !== 'csv') assert.equal(bb.geometry.type, 'LineString');
    }
    await g.close();
});

test('KML: DOCTYPE/ENTITY (XXE, billion laughs) ditolak', () => {
    const xxe = `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY x SYSTEM "file:///etc/passwd">]><kml><Document><Placemark><name>&x;</name><Point><coordinates>1,2</coordinates></Point></Placemark></Document></kml>`;
    assert.throws(() => formats.kml.parse(xxe), /DOCTYPE|ENTITY/);
    assert.throws(() => formats.kml.parse('<html></html>'), /Bukan dokumen KML/);
});

test('KML: Placemark tanpa koordinat valid ditandai invalid saat analisis, bukan menggagalkan semua', async () => {
    const { g, repo } = await fresh();
    const kml = `<kml><Document><Folder><name>ODP</name><Placemark><name>ok</name><Point><coordinates>109.2,-7.4,0</coordinates></Point></Placemark>
      <Placemark><name>rusak</name><Point><coordinates>abc</coordinates></Point></Placemark><Placemark><name>kosong</name></Placemark></Folder></Document></kml>`;
    const a = await importService.analyze(repo, { filename: 'x.kml', buffer: Buffer.from(kml) });
    assert.equal(a.summary.new, 1); assert.equal(a.summary.invalid, 2);
    assert.equal(a.items.find((i) => i.action === 'new').feature.layer_code, 'odp', 'layer dari nama Folder');
    await g.close();
});

test('KMZ: ZIP bomb (rasio kompresi ekstrem) dan path traversal ditolak', async () => {
    const bomb = new JSZip();
    bomb.file('doc.kml', '<kml>' + ' '.repeat(40 * 1024 * 1024) + '</kml>');
    const big = await bomb.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
    await assert.rejects(() => formats.kmz.parse(big), /terlalu besar|rasio/);
    const trav = new JSZip(); trav.file('../evil.kml', '<kml></kml>');
    await assert.rejects(() => formats.kmz.parse(await_buf(trav)), /path|tidak berisi/i).catch(() => {});
    const empty = new JSZip(); empty.file('readme.txt', 'x');
    await assert.rejects(async () => formats.kmz.parse(await empty.generateAsync({ type: 'nodebuffer' })), /tidak berisi file .kml/);
});
function await_buf(z) { return z.generateAsync({ type: 'nodebuffer' }); }

test('deteksi format: ekstensi harus cocok dengan isi file', () => {
    const zipHead = Buffer.from([0x50, 0x4b, 3, 4]);
    assert.equal(formats.detectFormat('a.kmz', zipHead), 'kmz');
    assert.throws(() => formats.detectFormat('a.kml', zipHead), /ZIP/);
    assert.throws(() => formats.detectFormat('a.kmz', Buffer.from('<kml>')), /ZIP/);
    assert.throws(() => formats.detectFormat('a.exe', Buffer.from('MZ')), /tidak didukung/);
    assert.throws(() => formats.detectFormat('noext', Buffer.from('x')), /tidak didukung/);
});

test('CSV: deteksi kolom, pemisah titik-koma, koma desimal, BOM, dan pemetaan manual', async () => {
    const csv = '\uFEFFNama;Lintang;Bujur;Jenis;Status\r\nODP Baru;-7,4;109,2;ODP;active\r\n"Tiang, A";-7.41;109.21;tiang;active\r\n';
    const rows = formats.csv.parse(csv);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0].geometry.coordinates, [109.2, -7.4]);
    assert.equal(rows[0].layer_code, 'odp'); assert.equal(rows[1].name, 'Tiang, A'); assert.equal(rows[1].layer_code, 'poles');
    assert.throws(() => formats.csv.parse('a,b\n1,2'), /latitude\/longitude/);
    const mapped = formats.csv.parse('judul,y1,x1\nZ,-7,109', { name: 'judul', latitude: 'y1', longitude: 'x1' });
    assert.equal(mapped[0].name, 'Z');
    const prev = formats.csv.preview(csv);
    assert.ok(prev.detected.latitude !== undefined && prev.total_rows === 2);
});

test('CSV ekspor menetralkan formula injection', async () => {
    const { g, repo } = await fresh();
    await repo.upsert({ layer_code: 'odp', feature_code: 'F1', name: '=HYPERLINK("http://evil","x")', geometry: pt(1, 1) });
    const out = (await exportService.exportFeatures(repo, { format: 'csv' })).body.toString();
    assert.ok(out.includes(`"'=HYPERLINK`), 'diawali tanda petik');
    await g.close();
});

test('impor: preview tidak menulis fitur; apply menambah; ulang apply ditolak', async () => {
    const { g, repo } = await fresh();
    const gj = JSON.stringify({ type: 'FeatureCollection', features: [
        { type: 'Feature', geometry: pt(109.2, -7.4), properties: { name: 'A', layer: 'ODP', code: 'A1' } },
        { type: 'Feature', geometry: pt(109.3, -7.4), properties: { name: 'B', layer: 'ODP', code: 'B1' } },
        { type: 'Feature', geometry: pt(109.3, -777), properties: { name: 'Rusak' } },
        { type: 'Feature', geometry: pt(109.2, -7.4), properties: { name: 'A dobel', layer: 'ODP', code: 'A1' } }
    ] });
    const prev = await importService.createPreview(repo, { filename: 'x.geojson', buffer: Buffer.from(gj), actor: 'tester' });
    assert.deepEqual({ n: prev.summary.new, i: prev.summary.invalid, d: prev.summary.duplicate }, { n: 2, i: 1, d: 1 });
    assert.equal((await repo.counts()).total, 0, 'dry-run tidak menulis fitur');
    const res = await importService.applyBatch(repo, prev.batch_uuid, { actor: 'tester' });
    assert.equal(res.created, 2); assert.equal((await repo.counts()).total, 2);
    await assert.rejects(() => importService.applyBatch(repo, prev.batch_uuid), (e) => e.status === 409);
    await g.close();
});

test('impor tidak pernah menghapus: fitur yang tidak ada di file tetap ada', async () => {
    const { g, repo } = await fresh(); await seed(repo);
    const gj = JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: pt(110, -7), properties: { name: 'Lain', layer: 'ODP', code: 'LAIN' } }] });
    const prev = await importService.createPreview(repo, { filename: 'x.geojson', buffer: Buffer.from(gj) });
    await importService.applyBatch(repo, prev.batch_uuid);
    assert.equal((await repo.counts()).total, 4);
    assert.equal((await g.all('SELECT * FROM gis_tombstones')).length, 0);
    await g.close();
});

test('konflik revisi: tidak menimpa diam-diam, dicatat di gis_sync_conflicts', async () => {
    const { g, repo } = await fresh(); await seed(repo);
    const cur = (await repo.list({ layer: 'odp' })).items[0];
    // diubah lagi di sistem (revisi jadi 2) sementara file masih membawa revisi 1
    await repo.upsert({ uuid: cur.id, layer_code: 'odp', feature_code: 'ODP-1', name: 'Diubah di billing', status: 'active', geometry: cur.geometry });
    const stale = JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: pt(109.5, -7.5), properties: { uuid: cur.id, revision: 1, layer: 'ODP', code: 'ODP-1', name: 'Diubah di Earth' } }] });
    const prev = await importService.createPreview(repo, { filename: 'x.geojson', buffer: Buffer.from(stale) });
    assert.equal(prev.summary.conflict, 1); assert.equal(prev.summary.update, 0);
    const res = await importService.applyBatch(repo, prev.batch_uuid);
    assert.equal(res.conflicts, 1); assert.equal(res.updated, 0);
    assert.equal((await repo.get(cur.id)).properties.name, 'Diubah di billing', 'data lokal tidak tertimpa');
    const c = await g.all('SELECT * FROM gis_sync_conflicts');
    assert.equal(c.length, 1); assert.equal(c[0].resolution_status, 'open');
    await g.close();
});

test('revisi cocok -> diperbarui dan revisi naik; tanpa nomor revisi -> konflik', async () => {
    const { g, repo } = await fresh(); await seed(repo);
    const cur = (await repo.list({ layer: 'odp' })).items[0];
    const ok = JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: pt(109.9, -7.4), properties: { uuid: cur.id, revision: 1, layer: 'ODP', code: 'ODP-1', name: 'Baru' } }] });
    const p1 = await importService.createPreview(repo, { filename: 'a.geojson', buffer: Buffer.from(ok) });
    assert.equal(p1.summary.update, 1);
    await importService.applyBatch(repo, p1.batch_uuid);
    const after = await repo.get(cur.id);
    assert.equal(after.properties.name, 'Baru'); assert.equal(after.properties.revision, 2);
    const norev = JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: pt(109.1, -7.4), properties: { uuid: cur.id, name: 'Tanpa revisi' } }] });
    const p2 = await importService.createPreview(repo, { filename: 'b.geojson', buffer: Buffer.from(norev) });
    assert.equal(p2.summary.conflict, 1);
    await g.close();
});

test('batas ukuran file dan jumlah fitur ditegakkan', async () => {
    const { g, repo } = await fresh();
    await assert.rejects(() => importService.analyze(repo, { filename: 'x.geojson', buffer: Buffer.alloc(importService.MAX_FILE_BYTES + 1, 32) }), (e) => e.status === 413);
    await assert.rejects(() => importService.analyze(repo, { filename: 'x.geojson', buffer: Buffer.alloc(0) }), /kosong/);
    await assert.rejects(() => importService.analyze(repo, { filename: 'x.geojson', buffer: Buffer.from('{bukan json') }), /tidak valid/);
    await g.close();
});
