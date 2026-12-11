const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'absen-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.ATTENDANCE_PHOTO_DIR = path.join(dir, 'photos');

let technician = { id: 7, name: 'Uji', role: 'technician', area_ids: [] };
require('../../routes/technicianAuth').technicianAuth = (req, _res, next) => { req.technician = technician; next(); };

const express = require('express');
const sharp = require('sharp');
const { dbRun, dbGet, dbAll } = require('../../services/dbService');
const face = require('../../services/faceVerifyService');
const { localDate } = require('../../utils/billingPeriod');

// Foto contoh bawaan library: sample1 berisi tiga orang, dipotong per wajah
const demo = path.join(path.dirname(require.resolve('@vladmandic/face-api/package.json')), 'demo');
const dataUrl = (buffer) => `data:image/jpeg;base64,${buffer.toString('base64')}`;

let server;
let base;
let people;
const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, ...(await r.json()) }));

async function cropFaces() {
    const tf = require('@tensorflow/tfjs');
    await face.analyze(dataUrl(await sharp({ create: { width: 64, height: 64, channels: 3, background: '#fff' } }).jpeg().toBuffer())).catch(() => {});
    const faceapi = require('@vladmandic/face-api/dist/face-api.node-wasm.js');
    const file = path.join(demo, 'sample1.jpg');
    const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const input = tf.tensor3d(new Uint8Array(data), [info.height, info.width, 3], 'int32');
    const found = await faceapi.detectAllFaces(input, new faceapi.TinyFaceDetectorOptions({ inputSize: 416 }));
    input.dispose();
    return Promise.all(found.map(({ box }) => {
        const pad = Math.round(box.width * 0.5);
        const left = Math.max(0, Math.round(box.x) - pad);
        const top = Math.max(0, Math.round(box.y) - pad);
        return sharp(file).extract({ left, top, width: Math.min(info.width - left, Math.round(box.width) + 2 * pad), height: Math.min(info.height - top, Math.round(box.height) + 2 * pad) })
            .resize(400).jpeg().toBuffer().then(dataUrl);
    }));
}

test.before(async () => {
    await dbRun('CREATE TABLE IF NOT EXISTS hris_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT, description TEXT)');
    await dbRun('CREATE TABLE IF NOT EXISTS attendances (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, date DATE, clock_in DATETIME, clock_out DATETIME, photo_in VARCHAR, lat_in VARCHAR, lng_in VARCHAR, status VARCHAR)');
    await dbRun("INSERT INTO hris_settings VALUES ('office_latitude','-6.2',''), ('office_longitude','106.8',''), ('max_attendance_radius','100','')");
    await face.ensureSchema();
    people = await cropFaces();
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use('/employee', require('../../routes/employee'));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}/employee`;
});
test.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await new Promise((r) => setTimeout(r, 1000));
});

const here = { lat: -6.2, lng: 106.8 };

test('absen memakai ID dari sesi, tanggal WIB, dan foto di folder privat', async () => {
    const result = await post('/api/clock-in', { user_id: 999, base64Photo: people[0], ...here });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.faceVerified, false); // belum didaftarkan: perilaku lama
    const row = await dbGet('SELECT * FROM attendances');
    assert.strictEqual(row.user_id, 7);
    assert.strictEqual(row.date, localDate(new Date()));
    assert.ok(fs.existsSync(path.join(process.env.ATTENDANCE_PHOTO_DIR, row.photo_in)));
    assert.strictEqual((await fetch(`${base}/photo/${row.photo_in}`)).status, 200);
    technician = { ...technician, id: 8 };
    assert.strictEqual((await fetch(`${base}/photo/${row.photo_in}`)).status, 404); // bukan miliknya
});

test('di luar radius ditolak', async () => {
    const result = await post('/api/clock-in', { base64Photo: people[0], lat: -6.3, lng: 106.8 });
    assert.strictEqual(result.status, 403);
});

test('teknisi terdaftar: wajah lain, tanpa tantangan, dan tanpa menoleh ditolak', async () => {
    technician = { ...technician, id: 9 };
    await face.enroll(9, [people[0]], 'admin');
    const other = (await face.analyze(people[1]));
    assert.ok(other.descriptor.length === 128);

    const noChallenge = await post('/api/clock-in', { base64Photo: people[0], turnPhoto: people[0], challengeId: 'x', ...here });
    assert.strictEqual(noChallenge.status, 409);

    const wrong = await post('/api/clock-in', { base64Photo: people[1], turnPhoto: people[1], challengeId: (await post('/api/face-challenge', {})).challenge.id, ...here });
    assert.strictEqual(wrong.success, false);

    const still = await post('/api/clock-in', { base64Photo: people[0], turnPhoto: people[0], challengeId: (await post('/api/face-challenge', {})).challenge.id, ...here });
    assert.strictEqual(still.success, false);
    assert.strictEqual((await dbAll('SELECT * FROM attendances WHERE user_id = 9')).length, 0);
});

// Tidak ada foto contoh orang yang sama sambil menoleh, jadi sudut kepala disimulasikan; wajahnya tetap dicocokkan sungguhan
test('lolos verifikasi bila wajah cocok dan menoleh sesuai perintah, masuk dan pulang', async () => {
    technician = { ...technician, id: 9 };
    const real = face.analyze;
    let direction;
    let shot = 0;
    face.analyze = async (photo) => {
        const result = await real(photo);
        return { ...result, yaw: shot++ % 2 === 0 ? 0 : (direction === 'left' ? 0.5 : -0.5) };
    };
    try {
        for (const url of ['/api/clock-in', '/api/clock-out']) {
            const { challenge } = await post('/api/face-challenge', {});
            direction = challenge.direction;
            const result = await post(url, { base64Photo: people[0], turnPhoto: people[0], challengeId: challenge.id, ...here });
            assert.strictEqual(result.success, true, result.message);
            assert.strictEqual(result.faceVerified, true);
        }
    } finally {
        face.analyze = real;
    }
    const checks = await dbAll('SELECT type, distance FROM attendance_face_checks ORDER BY id');
    assert.deepStrictEqual(checks.map((c) => c.type), ['in', 'out']);
    assert.ok(checks.every((c) => c.distance <= face.MATCH_FRONT));
});
