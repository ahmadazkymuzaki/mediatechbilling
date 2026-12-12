const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { openGisDb } = require('../../services/gis/db');
const { GisRepository } = require('../../services/gis/repository');
const { JobQueue, PermanentJobError, backoffSeconds } = require('../../services/gis/queueService');
const { GisWorker } = require('../../services/gis/worker');
const { notifyBillingChange } = require('../../services/gis/outbox');
const conflictService = require('../../services/gis/conflictService');
const importService = require('../../services/gis/importService');
const { createGisRouter } = require('../../routes/gisApi');

const pt = (lng, lat) => ({ type: 'Point', coordinates: [lng, lat] });
async function fresh() { const g = await openGisDb(':memory:'); const repo = new GisRepository(g); return { g, repo, q: new JobQueue(g) }; }
const quiet = { error() {}, log() {} };

test('enqueue idempoten: kunci sama tidak menggandakan job', async () => {
    const { g, q } = await fresh();
    const a = await q.enqueue({ operation: 'billing_sync', idempotencyKey: 'k1' });
    const b = await q.enqueue({ operation: 'billing_sync', idempotencyKey: 'k1' });
    assert.equal(a.duplicate, false); assert.equal(b.duplicate, true); assert.equal(a.job_uuid, b.job_uuid);
    assert.equal((await g.all('SELECT * FROM gis_sync_jobs')).length, 1);
    await assert.rejects(() => q.enqueue({ operation: 'a b; drop' }), /operation/);
    await g.close();
});

test('klaim atomik: banyak worker paralel, setiap job diambil tepat satu kali', async () => {
    const { g, q } = await fresh();
    for (let i = 0; i < 20; i++) await q.enqueue({ operation: 'billing_sync', idempotencyKey: `j${i}` });
    const claimed = [];
    await Promise.all(Array.from({ length: 8 }, async () => { for (;;) { const j = await q.claim(); if (!j) break; claimed.push(j.job_uuid); } }));
    assert.equal(claimed.length, 20); assert.equal(new Set(claimed).size, 20, 'tidak ada job ganda');
    assert.equal((await q.stats()).running, 20);
    await g.close();
});

test('job tertunda (delay/backoff) tidak diklaim sebelum waktunya', async () => {
    const { g, q } = await fresh();
    await q.enqueue({ operation: 'billing_sync', delaySeconds: 3600, idempotencyKey: 'later' });
    assert.equal(await q.claim(), null);
    await g.close();
});

test('retry dengan backoff lalu dead-letter setelah max_attempts; error permanen langsung dead', async () => {
    const { g, q } = await fresh();
    await q.enqueue({ operation: 'billing_sync', maxAttempts: 3, idempotencyKey: 'r' });
    for (let attempt = 1; attempt <= 3; attempt++) {
        await g.run(`UPDATE gis_sync_jobs SET available_at = datetime('now','-1 second') WHERE status='pending'`);
        const j = await q.claim(); assert.equal(j.attempts, attempt);
        const r = await q.fail(j, new Error('gagal sementara'));
        assert.equal(r.dead, attempt === 3);
        if (attempt < 3) { const row = await g.get('SELECT * FROM gis_sync_jobs WHERE id=?', [j.id]); assert.equal(row.status, 'pending'); assert.ok(row.available_at > new Date().toISOString().slice(0, 19).replace('T', ' ')); assert.equal(await q.claim(), null, 'menunggu backoff'); }
    }
    assert.equal((await q.stats()).dead, 1);
    // pengiriman ulang manual
    const dead = (await q.list({ status: 'dead' }))[0];
    assert.equal(await q.retryDead(dead.job_uuid), true); assert.equal(await q.retryDead(dead.job_uuid), false);
    await q.enqueue({ operation: 'x', idempotencyKey: 'p' });
    const j2 = await q.claim(); const j3 = j2.operation === 'x' ? j2 : await q.claim();
    assert.equal((await q.fail(j3, new PermanentJobError('tidak bisa'))).dead, true);
    await g.close();
});

test('backoff naik eksponensial dan dibatasi 1 jam', () => {
    assert.ok(backoffSeconds(1) >= 25 && backoffSeconds(1) <= 35);
    assert.ok(backoffSeconds(3) > backoffSeconds(1) * 2);
    assert.ok(backoffSeconds(50) <= 3600 * 1.15);
});

test('worker crash: job running dengan lock kedaluwarsa dipulihkan', async () => {
    const { g, q } = await fresh();
    await q.enqueue({ operation: 'billing_sync', idempotencyKey: 's' });
    const j = await q.claim();
    assert.equal(await q.recoverStale(600), 0, 'lock masih baru');
    await g.run(`UPDATE gis_sync_jobs SET locked_at = datetime('now','-1 hour') WHERE id = ?`, [j.id]);
    assert.equal(await q.recoverStale(600), 1);
    assert.equal((await g.get('SELECT status FROM gis_sync_jobs WHERE id=?', [j.id])).status, 'pending');
    await g.close();
});

test('worker menjalankan handler, mencatat log, dan retry saat handler gagal', async () => {
    const { g, repo, q } = await fresh();
    let calls = 0;
    const handlers = { ok: async () => ({ processed: 3 }), boom: async () => { calls++; throw new Error('meledak'); } };
    const w = new GisWorker(repo, { handlers, log: quiet, syncIntervalMinutes: 0, maintenanceHours: 0 });
    await q.enqueue({ operation: 'ok', idempotencyKey: 'a' }); await q.enqueue({ operation: 'boom', idempotencyKey: 'b' }); await q.enqueue({ operation: 'tidak_ada', idempotencyKey: 'c' });
    while (await w.runOnce());
    const st = await q.stats();
    assert.equal(st.completed, 1); assert.equal(st.pending, 1, 'boom dijadwalkan ulang'); assert.equal(st.dead, 1, 'handler tak dikenal = permanen');
    assert.equal(calls, 1);
    const logs = await g.all('SELECT status FROM gis_sync_logs ORDER BY id');
    assert.deepEqual(logs.map((l) => l.status).sort(), ['completed', 'dead', 'retry']);
    await g.close();
});

test('worker periodik: satu job per jendela waktu walau dipanggil berkali-kali (banyak worker)', async () => {
    const { g, repo } = await fresh();
    const w1 = new GisWorker(repo, { log: quiet, syncIntervalMinutes: 15, maintenanceHours: 24 });
    const w2 = new GisWorker(repo, { log: quiet, syncIntervalMinutes: 15, maintenanceHours: 24 });
    await w1.schedulePeriodic(); await w2.schedulePeriodic(); await w1.schedulePeriodic();
    assert.equal((await g.all(`SELECT * FROM gis_sync_jobs WHERE operation='billing_sync'`)).length, 1);
    assert.equal((await g.all(`SELECT * FROM gis_sync_jobs WHERE operation='maintenance'`)).length, 1);
    await g.close();
});

test('worker start/stop rapi dan mengosongkan antrean', async () => {
    const { g, repo, q } = await fresh();
    const done = [];
    const w = new GisWorker(repo, { handlers: { t: async (j) => { done.push(j.job_uuid); return {}; } }, pollMs: 20, log: quiet, syncIntervalMinutes: 0, maintenanceHours: 0 });
    for (let i = 0; i < 5; i++) await q.enqueue({ operation: 't', idempotencyKey: `t${i}` });
    w.start(); await new Promise((r) => setTimeout(r, 300)); await w.stop();
    assert.equal(done.length, 5);
    await g.close();
});

test('outbox: perubahan beruntun digabung menjadi satu job, layer tak dikenal diabaikan, error tidak melempar', async () => {
    const { g, q } = await fresh();
    for (let i = 0; i < 10; i++) await notifyBillingChange(q, 'odp');
    await notifyBillingChange(q, 'poles');
    assert.deepEqual(await notifyBillingChange(q, 'users; DROP'), { skipped: true });
    assert.equal((await g.all('SELECT * FROM gis_sync_jobs')).length, 2);
    await g.close();
    const r = await notifyBillingChange({ enqueue: async () => { throw new Error('db mati'); } }, 'odp');
    assert.equal(r.error, 'db mati');
});

test('handler maintenance hanya membuang log/job/token lama, fitur & audit aman', async () => {
    const { g, repo } = await fresh();
    await repo.upsert({ layer_code: 'odp', feature_code: 'A', name: 'A', geometry: pt(1, 1) });
    await g.run(`INSERT INTO gis_sync_logs(job_uuid, status, created_at) VALUES ('x','completed', datetime('now','-40 days')), ('y','completed', datetime('now'))`);
    const { handlers } = require('../../services/gis/jobHandlers');
    const r = await handlers.maintenance({}, { repo });
    assert.equal(r.logs, 1);
    assert.equal((await repo.counts()).total, 1);
    assert.ok((await g.all('SELECT * FROM gis_audit_logs')).length >= 1);
    await g.close();
});

async function makeConflict(repo) {
    await repo.upsert({ layer_code: 'odp', feature_code: 'ODP-1', name: 'Asli', status: 'active', geometry: pt(109.2, -7.4) });
    const cur = (await repo.list({ layer: 'odp' })).items[0];
    await repo.upsert({ uuid: cur.id, layer_code: 'odp', feature_code: 'ODP-1', name: 'Diubah lokal', status: 'active', geometry: pt(109.2, -7.4) });
    const stale = JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: pt(109.5, -7.5), properties: { uuid: cur.id, revision: 1, layer: 'ODP', code: 'ODP-1', name: 'Dari Earth' } }] });
    const prev = await importService.createPreview(repo, { filename: 'x.geojson', buffer: Buffer.from(stale) });
    await importService.applyBatch(repo, prev.batch_uuid);
    return cur.id;
}

test('resolver: accept_external menerapkan data luar (revisi naik, audit), konflik tertutup, tidak bisa diputuskan dua kali', async () => {
    const { g, repo } = await fresh(); const uuid = await makeConflict(repo);
    const list = await conflictService.listConflicts(repo);
    assert.equal(list.length, 1); assert.ok(list[0].conflict_fields.includes('name'));
    const detail = await conflictService.getConflict(repo, list[0].id);
    assert.equal(detail.local.name, 'Diubah lokal'); assert.equal(detail.external.name, 'Dari Earth'); assert.equal(detail.stale, false);
    const r = await conflictService.resolveConflict(repo, list[0].id, 'accept_external', 'admin1');
    assert.equal(r.result, 'updated');
    const f = await repo.get(uuid);
    assert.equal(f.properties.name, 'Dari Earth'); assert.equal(f.properties.revision, 3); assert.deepEqual(f.geometry.coordinates, [109.5, -7.5]);
    assert.equal((await conflictService.listConflicts(repo)).length, 0);
    await assert.rejects(() => conflictService.resolveConflict(repo, list[0].id, 'keep_local'), (e) => e.status === 409);
    assert.ok((await g.all(`SELECT * FROM gis_audit_logs WHERE action='conflict.resolved'`)).length === 1);
    await g.close();
});

test('resolver: keep_local & ignore tidak mengubah data; keputusan tidak valid ditolak; konflik tak ada = 404', async () => {
    const { g, repo } = await fresh(); const uuid = await makeConflict(repo);
    const c = (await conflictService.listConflicts(repo))[0];
    await assert.rejects(() => conflictService.resolveConflict(repo, c.id, 'hapus_semua'), (e) => e.status === 400);
    await assert.rejects(() => conflictService.resolveConflict(repo, 9999, 'keep_local'), (e) => e.status === 404);
    await conflictService.resolveConflict(repo, c.id, 'keep_local', 'a');
    const f = await repo.get(uuid);
    assert.equal(f.properties.name, 'Diubah lokal'); assert.equal(f.properties.revision, 2);
    assert.equal((await conflictService.listConflicts(repo, { status: 'kept_local' })).length, 1);
    await g.close();
});

test('resolver: fitur yang dihapus sejak konflik -> gagal dan konflik tetap terbuka', async () => {
    const { g, repo } = await fresh(); const uuid = await makeConflict(repo);
    const c = (await conflictService.listConflicts(repo))[0];
    await repo.softDelete(uuid);
    await assert.rejects(() => conflictService.resolveConflict(repo, c.id, 'accept_external'), (e) => e.status === 404);
    assert.equal((await conflictService.listConflicts(repo)).length, 1, 'transaksi dibatalkan, konflik masih open');
    await g.close();
});

function start(router) { const app = express(); app.use('/api/gis', router); return new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); }); }
function call(srv, method, p, body) {
    return new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const rq = http.request({ host: '127.0.0.1', port: srv.address().port, path: p, method, agent: false, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
            const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(c).toString() || 'null') }));
        }); rq.on('error', reject); if (data) rq.write(data); rq.end();
    });
}

test('API: konflik & job (daftar, detail, resolve, sync idempoten, retry), 401 tanpa login', async () => {
    const { g, repo } = await fresh(); await makeConflict(repo);
    const srv = await start(createGisRouter({ assumeRole: 'super_admin',  getRepo: async () => repo }));
    const c = (await call(srv, 'GET', '/api/gis/conflicts')).json.conflicts[0];
    assert.equal((await call(srv, 'GET', `/api/gis/conflicts/${c.id}`)).json.conflict.external.name, 'Dari Earth');
    assert.equal((await call(srv, 'GET', '/api/gis/conflicts/abc')).status, 404);
    assert.equal((await call(srv, 'POST', `/api/gis/conflicts/${c.id}/resolve`, { decision: 'x' })).status, 400);
    assert.equal((await call(srv, 'POST', `/api/gis/conflicts/${c.id}/resolve`, { decision: 'keep_local' })).status, 200);
    assert.equal((await call(srv, 'POST', `/api/gis/conflicts/${c.id}/resolve`, { decision: 'keep_local' })).status, 409);
    const j1 = await call(srv, 'POST', '/api/gis/jobs/sync', { layers: ['odp', 'evil'] });
    const j2 = await call(srv, 'POST', '/api/gis/jobs/sync', { layers: ['odp'] });
    assert.equal(j1.status, 202); assert.equal(j2.status, 200); assert.equal(j2.json.duplicate, true);
    const jobs = (await call(srv, 'GET', '/api/gis/jobs')).json;
    assert.equal(jobs.stats.pending, 1);
    assert.equal((await call(srv, 'POST', '/api/gis/jobs/bukan-uuid/retry')).status, 400);
    assert.equal((await call(srv, 'POST', `/api/gis/jobs/${jobs.jobs[0].job_uuid}/retry`)).status, 404, 'hanya dead yang bisa di-retry');
    await new Promise((r) => srv.close(r));
    const locked = await start(createGisRouter({ assumeRole: 'super_admin',  auth: (q, s) => s.status(401).json({}), getRepo: async () => repo }));
    for (const [m, p] of [['GET', '/api/gis/jobs'], ['POST', '/api/gis/jobs/sync'], ['GET', '/api/gis/conflicts/1'], ['POST', '/api/gis/conflicts/1/resolve']]) assert.equal((await call(locked, m, p)).status, 401, p);
    await new Promise((r) => locked.close(r));
    await g.close();
});
