const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openGisDb } = require('../../services/gis/db');
const { JobQueue } = require('../../services/gis/queueService');

const ROOT = path.join(__dirname, '../..');
const tmpDb = () => path.join(os.tmpdir(), `gis-proc-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.sqlite`);
const rm = (f) => ['', '-wal', '-shm'].forEach((s) => { try { fs.unlinkSync(f + s); } catch (e) { /* tidak ada */ } });

test('antar PROSES: 4 proses mengklaim dari file yang sama, tiap job tepat satu kali', async () => {
    const file = tmpDb();
    const g = await openGisDb(file); const q = new JobQueue(g);
    for (let i = 0; i < 400; i++) await q.enqueue({ operation: 'billing_sync', idempotencyKey: `p${i}` });
    await g.close();
    const GO = Date.now() + 2500;
    const code = `
        const GO = ${GO};
        const { openGisDb } = require(${JSON.stringify(path.join(ROOT, 'services/gis/db'))});
        const { JobQueue } = require(${JSON.stringify(path.join(ROOT, 'services/gis/queueService'))});
        (async () => { const g = await openGisDb(${JSON.stringify(file)}); const q = new JobQueue(g); const mine = [];
          while (Date.now() < GO) await new Promise((r) => setTimeout(r, 5)); // semua proses mulai berebut bersamaan
          for (;;) { const j = await q.claim(); if (!j) break; mine.push(j.job_uuid); }
          console.log(JSON.stringify(mine)); await g.close(); })().catch((e) => { console.error(e.message); process.exit(1); });`;
    const run = () => new Promise((resolve, reject) => {
        const p = spawn(process.execPath, ['-e', code], { cwd: ROOT }); let out = ''; let err = '';
        p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
        p.on('close', (c) => (c === 0 ? resolve(JSON.parse(out)) : reject(new Error(err || `exit ${c}`))));
    });
    const results = await Promise.all([run(), run(), run(), run()]);
    const all = results.flat();
    assert.equal(all.length, 400, 'semua job terambil');
    assert.equal(new Set(all).size, 400, 'tidak ada job yang diambil dua proses');
    assert.ok(results.filter((r) => r.length > 0).length >= 2, 'beban terbagi antar proses');
    rm(file);
});

test('workers/gisWorker.js: proses terpisah menjalankan job lalu berhenti rapi saat SIGTERM/stdin tertutup', async () => {
    const file = tmpDb();
    const g = await openGisDb(file); const q = new JobQueue(g);
    await q.enqueue({ operation: 'maintenance', idempotencyKey: 'm1' });
    await g.close();
    const p = spawn(process.execPath, ['workers/gisWorker.js'], { cwd: ROOT, env: { ...process.env, GIS_DATABASE_PATH: file, GIS_WORKER_POLL_MS: '1000', GIS_SYNC_INTERVAL_MINUTES: '0' } });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    await new Promise((r) => setTimeout(r, 2500));
    const g2 = await openGisDb(file);
    const done = await g2.get(`SELECT status FROM gis_sync_jobs WHERE idempotency_key = 'm1'`);
    await g2.close();
    p.kill(); // Windows: terminasi langsung; di Linux SIGTERM ditangani rapi
    await new Promise((r) => p.on('close', r));
    assert.match(out, /berjalan/);
    assert.equal(done.status, 'completed', 'job diproses oleh proses worker terpisah');
    rm(file);
});
