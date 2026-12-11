/**
 * Verifikasi wajah untuk absensi. Seluruhnya diproses di server ini (face-api + TensorFlow WASM);
 * foto wajah tidak dikirim ke layanan luar. Yang disimpan untuk pencocokan hanya vektor wajah, bukan fotonya.
 */
const path = require('path');
const crypto = require('crypto');
const dbService = require('./dbService');
const logger = require('../config/logger');

const MATCH_FRONT = 0.5;      // jarak maksimum foto lurus (orang sama ~0,4; orang berbeda >= 0,54)
const MATCH_TURNED = 0.6;     // foto menoleh wajar sedikit lebih jauh
const MAX_FRONT_YAW = 0.3;
const MIN_TURN = 0.25;
const CHALLENGE_MS = 2 * 60 * 1000;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

const fail = (message, status = 422) => Object.assign(new Error(message), { status });

let engine = null;
function load() {
    if (!engine) {
        engine = (async () => {
            const tf = require('@tensorflow/tfjs');
            const wasm = require('@tensorflow/tfjs-backend-wasm');
            const faceapi = require('@vladmandic/face-api/dist/face-api.node-wasm.js');
            wasm.setWasmPaths(path.join(path.dirname(require.resolve('@tensorflow/tfjs-backend-wasm/package.json')), 'dist') + path.sep);
            await tf.setBackend('wasm');
            await tf.ready();
            const models = path.join(path.dirname(require.resolve('@vladmandic/face-api/package.json')), 'model');
            await faceapi.nets.tinyFaceDetector.loadFromDisk(models);
            await faceapi.nets.faceLandmark68Net.loadFromDisk(models);
            await faceapi.nets.faceRecognitionNet.loadFromDisk(models);
            return { tf, faceapi };
        })().catch((error) => {
            engine = null;
            logger.error(`[FACE] Mesin pengenal wajah gagal dimuat: ${error.message}`);
            throw fail('Pengenalan wajah belum bisa dijalankan di server. Hubungi admin.', 503);
        });
    }
    return engine;
}

/** data URL JPEG/PNG -> Buffer; menolak format lain dan ukuran berlebihan. */
function decodePhoto(dataUrl) {
    const match = /^data:image\/(?:jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!match) throw fail('Format foto tidak valid.', 400);
    const buffer = Buffer.from(match[1], 'base64');
    if (buffer.length > MAX_IMAGE_BYTES) throw fail('Ukuran foto terlalu besar.', 413);
    return buffer;
}

/** Tepat satu wajah -> { descriptor, yaw }. yaw positif = kepala menoleh ke kiri orang tersebut. */
async function analyze(dataUrl) {
    const buffer = decodePhoto(dataUrl);
    const { tf, faceapi } = await load();
    let pixels;
    try {
        pixels = await require('sharp')(buffer, { limitInputPixels: 25e6 })
            .rotate().resize(640, 640, { fit: 'inside', withoutEnlargement: true })
            .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    } catch (_) {
        throw fail('Foto tidak bisa dibaca.', 400);
    }
    const input = tf.tensor3d(new Uint8Array(pixels.data), [pixels.info.height, pixels.info.width, 3], 'int32');
    let faces;
    try {
        faces = await faceapi.detectAllFaces(input, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.5 }))
            .withFaceLandmarks().withFaceDescriptors();
    } finally {
        input.dispose();
    }
    if (!faces.length) throw fail('Wajah tidak terdeteksi. Cari tempat yang lebih terang dan hadapkan wajah ke kamera.');
    if (faces.length > 1) throw fail('Terdeteksi lebih dari satu wajah. Pastikan hanya Anda yang ada di kamera.');
    const points = faces[0].landmarks.positions;
    const left = points[30].x - points[0].x;
    const right = points[16].x - points[30].x;
    return { descriptor: Array.from(faces[0].descriptor), yaw: (left - right) / (left + right) };
}

const distance = (a, b) => Math.sqrt(a.reduce((sum, value, i) => sum + (value - b[i]) ** 2, 0));
const closest = (enrolled, descriptor) => Math.min(...enrolled.map((item) => distance(item, descriptor)));

let schema = null;
function ensureSchema() {
    if (!schema) {
        schema = (async () => {
            await dbService.dbRun(`CREATE TABLE IF NOT EXISTS employee_faces (
                technician_id INTEGER PRIMARY KEY,
                descriptors TEXT NOT NULL,
                enrolled_by TEXT,
                updated_at TEXT NOT NULL DEFAULT (datetime('now','+7 hours'))
            )`);
            await dbService.dbRun(`CREATE TABLE IF NOT EXISTS attendance_face_checks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                attendance_id INTEGER NOT NULL,
                type TEXT NOT NULL,
                distance REAL NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now','+7 hours'))
            )`);
        })().catch((error) => { schema = null; throw error; });
    }
    return schema;
}

async function descriptorsOf(technicianId) {
    await ensureSchema();
    const row = await dbService.dbGet('SELECT descriptors FROM employee_faces WHERE technician_id = ?', [technicianId]);
    return row ? JSON.parse(row.descriptors) : null;
}

async function enroll(technicianId, photos, actor) {
    await ensureSchema();
    if (!Array.isArray(photos) || photos.length < 1 || photos.length > 3) throw fail('Kirim 1 sampai 3 foto wajah.', 400);
    const descriptors = [];
    for (const photo of photos) descriptors.push((await analyze(photo)).descriptor);
    if (descriptors.some((d) => distance(d, descriptors[0]) > MATCH_TURNED)) throw fail('Foto-foto tersebut tampak bukan orang yang sama.');
    await dbService.dbRun(`INSERT INTO employee_faces (technician_id, descriptors, enrolled_by) VALUES (?, ?, ?)
        ON CONFLICT(technician_id) DO UPDATE SET descriptors = excluded.descriptors, enrolled_by = excluded.enrolled_by, updated_at = datetime('now','+7 hours')`,
        [technicianId, JSON.stringify(descriptors), actor || null]);
}

async function remove(technicianId) {
    await ensureSchema();
    await dbService.dbRun('DELETE FROM employee_faces WHERE technician_id = ?', [technicianId]);
}

// Tantangan menoleh: arahnya acak, sekali pakai, dan kedaluwarsa.
const challenges = new Map();
function createChallenge(technicianId) {
    const challenge = { id: crypto.randomUUID(), direction: crypto.randomInt(2) ? 'left' : 'right', expires: Date.now() + CHALLENGE_MS };
    challenges.set(Number(technicianId), challenge);
    return { id: challenge.id, direction: challenge.direction };
}

/** Lempar error bila tidak lolos; hasilnya jarak wajah foto lurus terhadap data terdaftar. */
async function verify(technicianId, { photo, turnPhoto, challengeId }) {
    const enrolled = await descriptorsOf(technicianId);
    if (!enrolled) return null;
    const challenge = challenges.get(Number(technicianId));
    challenges.delete(Number(technicianId));
    if (!challenge || challenge.id !== challengeId || challenge.expires < Date.now()) throw fail('Verifikasi kedaluwarsa. Ulangi absen.', 409);
    const front = await module.exports.analyze(photo);
    if (Math.abs(front.yaw) > MAX_FRONT_YAW) throw fail('Foto pertama harus menghadap lurus ke kamera.');
    const score = closest(enrolled, front.descriptor);
    if (score > MATCH_FRONT) throw fail('Wajah tidak cocok dengan data teknisi ini.', 403);
    const turned = await module.exports.analyze(turnPhoto);
    if ((turned.yaw - front.yaw) * (challenge.direction === 'left' ? 1 : -1) < MIN_TURN) {
        throw fail(`Gerakan menoleh ke ${challenge.direction === 'left' ? 'kiri' : 'kanan'} tidak terdeteksi. Ulangi absen.`);
    }
    if (closest(enrolled, turned.descriptor) > MATCH_TURNED) throw fail('Wajah tidak cocok dengan data teknisi ini.', 403);
    return Math.round(score * 1000) / 1000;
}

module.exports = { analyze, enroll, remove, descriptorsOf, createChallenge, verify, ensureSchema, MATCH_FRONT };
