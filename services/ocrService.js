const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { fork, spawn } = require('child_process');
const EventEmitter = require('events');
const Tesseract = require('tesseract.js');
const logger = require('../config/logger');
const {
    decodeImageBufferToRgba,
    resizeRgba,
    encodeRgbaToPng,
    encodeRgbaToJpeg
} = require('../utils/apkImageHelper');

let sharp = null;
let sharpLoadError = null;
try {
    sharp = require('sharp');
} catch (err) {
    sharpLoadError = err;
    console.warn('[OCR-SERVICE] Sharp native module unavailable, using pure-Node RGBA KTP preprocessor:', err.message);
}

const PROJECT_ROOT = path.resolve(__dirname, '..');
const PADDLE_WORKER_SCRIPT = path.join(__dirname, 'paddleOcrWorker.js');
const PYTHON_WORKER_SCRIPT = path.join(PROJECT_ROOT, 'scripts', 'paddle_ocr_worker.py');
const HAS_PADDLE_PACKAGE = fs.existsSync(path.join(PROJECT_ROOT, 'node_modules', '@gutenye', 'ocr-common', 'package.json'));

let vision = null;
try {
    vision = require('@google-cloud/vision');
} catch (_) {}

const PRIVATE_TEMP_DIR = path.join(PROJECT_ROOT, 'private_uploads', 'ktp_temp');

// Official Indonesian Kemendagri 2-digit province prefixes (11..96)
const VALID_PROVINCE_CODES = new Set([
    '11', '12', '13', '14', '15', '16', '17', '18', '19',
    '21',
    '31', '32', '33', '34', '35', '36',
    '51', '52', '53',
    '61', '62', '63', '64', '65',
    '71', '72', '73', '74', '75', '76',
    '81', '82',
    '91', '92', '93', '94', '95', '96'
]);

const CACHE_MAX_ENTRIES = 50;
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const GEMINI_RATE_LIMIT_COOLDOWN_MS = 2 * 60 * 1000; // 2 minutes cooldown on 429

/**
 * Mask NIK so full citizen identity numbers NEVER appear in application logs (Section 8).
 */
function maskNik(nik) {
    if (!nik) return '(kosong)';
    const s = String(nik).trim();
    if (s.length < 8) return '***';
    return `${s.slice(0, 4)}********${s.slice(-4)}`;
}

/**
 * Fast integral-image illumination flattening for uneven lighting / camera glare on e-KTP.
 * Preserves smooth anti-aliased strokes for Tesseract 5 LSTM without binary speckle noise.
 */
function flattenIllumination(grayBuf, width, height, windowFraction = 0.06, gain = 1.4) {
    const integral = new Float64Array(width * height);
    for (let y = 0; y < height; y++) {
        let rowSum = 0;
        const rowOff = y * width;
        for (let x = 0; x < width; x++) {
            rowSum += grayBuf[rowOff + x];
            integral[rowOff + x] = y === 0 ? rowSum : integral[rowOff - width + x] + rowSum;
        }
    }

    const out = Buffer.allocUnsafe(width * height);
    const s = Math.max(21, Math.floor(width * windowFraction));
    const half = s >> 1;

    for (let y = 0; y < height; y++) {
        const y1 = Math.max(0, y - half);
        const y2 = Math.min(height - 1, y + half);
        const rowOff = y * width;
        const y1Off = (y1 - 1) * width;
        const y2Off = y2 * width;

        for (let x = 0; x < width; x++) {
            const x1 = Math.max(0, x - half);
            const x2 = Math.min(width - 1, x + half);
            const count = (x2 - x1 + 1) * (y2 - y1 + 1);

            let sum = integral[y2Off + x2];
            if (y1 > 0) sum -= integral[y1Off + x2];
            if (x1 > 0) sum -= integral[y2Off + x1 - 1];
            if (y1 > 0 && x1 > 0) sum += integral[y1Off + x1 - 1];

            const localMean = (sum / count) || 1;
            const ratio = grayBuf[rowOff + x] / localMean;
            if (ratio >= 0.95) {
                out[rowOff + x] = 255;
            } else {
                out[rowOff + x] = Math.max(0, Math.min(255, Math.round(255 * Math.pow(ratio / 0.95, gain * 2.2))));
            }
        }
    }
    return out;
}

/**
 * Ultra-fast separable 3x3 smoothing filter (~4ms on 1100x700) on a 1-channel grayscale buffer
 * (replaces 9-element insertion-sort median when `sharp` is unavailable).
 */
function smooth3x3Gray(gray, width, height) {
    const tmp = new Uint16Array(width * height);
    const out = Buffer.allocUnsafe(width * height);
    for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
            const x0 = x > 0 ? x - 1 : 0;
            const x2 = x + 1 < width ? x + 1 : width - 1;
            tmp[row + x] = gray[row + x0] + (gray[row + x] << 1) + gray[row + x2];
        }
    }
    for (let y = 0; y < height; y++) {
        const y0 = (y > 0 ? y - 1 : 0) * width;
        const y1 = y * width;
        const y2 = (y + 1 < height ? y + 1 : height - 1) * width;
        for (let x = 0; x < width; x++) {
            out[y1 + x] = (tmp[y0 + x] + (tmp[y1 + x] << 1) + tmp[y2 + x] + 8) >> 4;
        }
    }
    return out;
}

function grayBufferToPng(grayBuf, width, height) {
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        const v = grayBuf[i];
        const o = i * 4;
        rgba[o] = v;
        rgba[o + 1] = v;
        rgba[o + 2] = v;
        rgba[o + 3] = 255;
    }
    return encodeRgbaToPng(rgba, width, height);
}

function cropRgbaRect(rgba, srcW, srcH, left, top, cropW, cropH) {
    const safeL = Math.max(0, Math.min(srcW - 1, Math.floor(left)));
    const safeT = Math.max(0, Math.min(srcH - 1, Math.floor(top)));
    const safeW = Math.max(1, Math.min(srcW - safeL, Math.floor(cropW)));
    const safeH = Math.max(1, Math.min(srcH - safeT, Math.floor(cropH)));
    if (safeL === 0 && safeT === 0 && safeW === srcW && safeH === srcH) {
        return { width: srcW, height: srcH, rgba };
    }
    const out = new Uint8Array(safeW * safeH * 4);
    const rowBytes = safeW * 4;
    for (let y = 0; y < safeH; y++) {
        const srcStart = ((safeT + y) * srcW + safeL) * 4;
        out.set(rgba.subarray(srcStart, srcStart + rowBytes), y * rowBytes);
    }
    return { width: safeW, height: safeH, rgba: out };
}

class OCRService {
    constructor() {
        // Persistent Tesseract 5 Worker singleton (initialized once, reused across scans)
        this.tesseractWorker = null;
        this.tesseractInitPromise = null;
        this.tesseractQueue = Promise.resolve();
        this.tesseractInitMs = null;

        // Isolated PaddleOCR v4 Mobile child worker (Sharp-free; auto-falls back from onnxruntime-node -> onnxruntime-web WASM!)
        this.paddleChild = null;
        this.paddleState = 'STOPPED';
        this.paddleWorkerType = null;
        this.paddleRetryAt = 0;
        this.paddleLastError = null;
        this._paddleStarting = null;
        this.paddleInitPromise = null;
        this.paddleQueue = Promise.resolve();
        this.paddleInitMs = null;
        this.paddleBackend = null;
        this.paddlePreferWasm = process.env.PADDLE_ONNX_BACKEND === 'wasm';
        this.paddleDisabledReason = HAS_PADDLE_PACKAGE ? null : 'Paket @gutenye/ocr-common tidak terpasang';
        this.paddlePendingCallbacks = new Map();
        this.paddleReqSeq = 0;

        // Optional Google Vision fallback client
        this.visionClient = null;
        this.visionInitialized = false;

        // Rate-limit circuit breaker for optional Gemini fallback
        this.geminiCooldownUntil = 0;
        this.lastGeminiError = null;

        // SHA-256 deduplication cache (prevents redundant scans of identical KTP file)
        this.resultCache = new Map();

        if (!fs.existsSync(PRIVATE_TEMP_DIR)) {
            try {
                fs.mkdirSync(PRIVATE_TEMP_DIR, { recursive: true });
            } catch (_) {}
        }
    }

    /**
     * Convert UPPERCASE KTP name/place strings to clean Title Case for registration form.
     */
    toTitleCase(str) {
        if (!str) return '';
        const trimmed = String(str).trim();
        if (!trimmed) return '';
        return trimmed
            .toLowerCase()
            .split(/\s+/)
            .map(word => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ');
    }

    maskNik(nik) {
        return maskNik(nik);
    }

    /**
     * Diagnostic & readiness status of OCR engines.
     */
    getEngineStatus() {
        return {
            paddleAvailable: Boolean((HAS_PADDLE_PACKAGE || this._resolvePythonOcr()) && !this.paddleDisabledReason),
            paddleReady: Boolean(this.paddleState === 'READY' && this.paddleChild && this.paddleChild.connected),
            paddleState: this.paddleState,
            paddleWorkerType: this.paddleWorkerType,
            paddleLastError: this.paddleLastError,
            pythonInterpreter: this._resolvePythonOcr(),
            paddleBackend: this.paddleBackend,
            paddleDisabledReason: this.paddleDisabledReason,
            paddleInitMs: this.paddleInitMs,
            tesseractReady: Boolean(this.tesseractWorker),
            tesseractInitMs: this.tesseractInitMs,
            sharpAvailable: Boolean(sharp),
            pureNodePreprocessorReady: true,
            trainedDataLocal: fs.existsSync(path.join(PROJECT_ROOT, 'ind.traineddata')),
            cacheSize: this.resultCache.size,
            geminiRateLimited: Date.now() < this.geminiCooldownUntil,
            geminiCooldownRemainingSec: Math.max(0, Math.ceil((this.geminiCooldownUntil - Date.now()) / 1000))
        };
    }

    /**
     * Warm up persistent local OCR engines once in background so the first scan has zero cold-start.
     * PaddleOCR runs in an isolated child process so non-AVX2 VPS CPUs NEVER crash Express!
     */
    async warmup() {
        const tasks = [this.getPersistentTesseractWorker().catch(() => null)];
        if ((HAS_PADDLE_PACKAGE || this._resolvePythonOcr()) && !this.paddleDisabledReason) {
            tasks.push(this._ensurePaddleChildReady().catch(() => null));
        }
        await Promise.all(tasks);
        return this.getEngineStatus();
    }

    /**
     * Get or initialize the persistent Tesseract 5 worker (loads local ind.traineddata once).
     */
    async getPersistentTesseractWorker() {
        if (this.tesseractWorker) return this.tesseractWorker;
        if (this.tesseractInitPromise) return this.tesseractInitPromise;

        this.tesseractInitPromise = (async () => {
            const t0 = performance.now();
            const hasEng = fs.existsSync(path.join(PROJECT_ROOT, 'eng.traineddata'));
            const langs = hasEng ? 'ind+eng' : 'ind';

            const worker = await Tesseract.createWorker(langs, 1, {
                langPath: PROJECT_ROOT,
                gzip: false,
                cacheMethod: 'readOnly'
            });

            await worker.setParameters({
                tessedit_pageseg_mode: Tesseract.PSM.SINGLE_BLOCK,
                preserve_interword_spaces: '1',
                user_defined_dpi: '300'
            });

            this.tesseractWorker = worker;
            this.tesseractInitMs = Math.round(performance.now() - t0);
            logger.info(`[OCR] Persistent Tesseract 5 worker initialized once (${langs}) in ${this.tesseractInitMs}ms`);
            return worker;
        })().catch((err) => {
            this.tesseractInitPromise = null;
            this.tesseractWorker = null;
            logger.error(`[OCR] Failed to initialize persistent Tesseract worker: ${err.message}`);
            throw err;
        });

        return this.tesseractInitPromise;
    }

    /**
     * Run a job exclusively on the persistent Tesseract 5 worker without recreating it.
     */
    _runOnTesseract(fn) {
        const next = this.tesseractQueue.then(() => fn());
        this.tesseractQueue = next.catch(() => {});
        return next;
    }

    /**
     * Resolve dedicated Python OCR interpreter (NEVER system python unless OCR_PYTHON_PATH is explicit).
     */
    _resolvePythonOcr() {
        if (process.env.OCR_WORKER_MODE === 'node') return null;
        if (!fs.existsSync(PYTHON_WORKER_SCRIPT)) return null;
        const candidates = [
            process.env.OCR_PYTHON_PATH,
            path.join(PROJECT_ROOT, '.venv-ocr', 'bin', 'python'),
            path.join(PROJECT_ROOT, '.venv-ocr', 'Scripts', 'python.exe')
        ].filter(Boolean);
        for (const c of candidates) {
            if (fs.existsSync(c)) return c;
        }
        return null;
    }

    _spawnPythonChannel(pythonPath) {
        const proc = spawn(pythonPath, ['-u', PYTHON_WORKER_SCRIPT], {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            cwd: PROJECT_ROOT,
            env: {
                ...process.env,
                PYTHONUNBUFFERED: '1',
                PYTHONIOENCODING: 'utf-8',
                OCR_MODEL_DIR: process.env.OCR_MODEL_DIR || path.join(PROJECT_ROOT, 'data', 'ocr_models'),
                OCR_PROJECT_ROOT: PROJECT_ROOT
            }
        });
        const ch = new EventEmitter();
        ch.connected = true;
        ch.stderr = proc.stderr;
        ch.send = (obj) => {
            if (!ch.connected || !proc.stdin.writable) return false;
            proc.stdin.write(JSON.stringify(obj) + '\n');
            return true;
        };
        ch.kill = () => { ch.connected = false; try { proc.kill('SIGKILL'); } catch (_) {} };
        let buf = '';
        proc.stdout.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            let idx;
            while ((idx = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, idx).trim();
                buf = buf.slice(idx + 1);
                if (!line) continue;
                try { ch.emit('message', JSON.parse(line)); } catch (_) { /* ignore non-JSON noise */ }
            }
        });
        proc.stdin.on('error', () => {});
        proc.on('exit', (code, signal) => { ch.connected = false; ch.emit('exit', code, signal); });
        proc.on('error', (err) => { ch.connected = false; ch.emit('error', err); });
        return ch;
    }

    /**
     * Worker lifecycle: STOPPED -> STARTING -> READY | ERROR.
     * Callers only get `true` when state === READY (never merely because the child is forked).
     * Order: Python .venv-ocr worker (if present) -> Node ONNX native -> Node ONNX WASM.
     */
    async _ensurePaddleChildReady() {
        if (process.env.OCR_WORKER_MODE === 'tesseract') return false;
        if (this.paddleDisabledReason || !fs.existsSync(PADDLE_WORKER_SCRIPT)) {
            if (!this._resolvePythonOcr()) return false;
        }
        if (this.paddleState === 'READY' && this.paddleChild && this.paddleChild.connected) {
            return true;
        }
        if (this.paddleInitPromise) {
            return this.paddleInitPromise;
        }
        if (Date.now() < this.paddleRetryAt) {
            return false;
        }

        this.paddleState = 'STARTING';
        const spawnWorker = (kind, mode) => new Promise((resolve) => {
            const t0 = performance.now();
            let settled = false;
            let stderrTail = '';
            let child;
            try {
                if (kind === 'python') {
                    child = this._spawnPythonChannel(this._resolvePythonOcr());
                } else {
                    child = fork(PADDLE_WORKER_SCRIPT, [], {
                        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
                        windowsHide: true,
                        env: { ...process.env, PADDLE_ONNX_BACKEND: mode }
                    });
                }
            } catch (err) {
                return resolve({ ok: false, reason: err.message });
            }
            this._paddleStarting = child;
            if (child.stderr) {
                child.stderr.on('data', (chunk) => {
                    stderrTail = (stderrTail + chunk.toString()).slice(-400);
                });
            }
            const settle = (r) => { if (!settled) { settled = true; resolve(r); } };

            child.on('message', (msg) => {
                if (!msg || typeof msg !== 'object') return;
                const pending = this.paddlePendingCallbacks.get(msg.id);
                if (!pending || pending.child !== child) return;
                clearTimeout(pending.timer);
                this.paddlePendingCallbacks.delete(msg.id);
                if (msg.ok) pending.resolve(msg);
                else pending.reject(new Error(msg.error || 'PaddleOCR worker error'));
            });
            const onGone = (reason) => {
                if (this.paddleChild === child) {
                    this.paddleChild = null;
                    this.paddleState = 'ERROR';
                }
                for (const [id, p] of this.paddlePendingCallbacks.entries()) {
                    if (p.child === child) {
                        clearTimeout(p.timer);
                        p.reject(new Error(reason));
                        this.paddlePendingCallbacks.delete(id);
                    }
                }
                settle({ ok: false, reason });
            };
            child.on('exit', (code, signal) => {
                onGone(`OCR worker ${kind}/${mode} exited (code=${code}, signal=${signal || 'none'})${stderrTail ? ': ' + stderrTail.trim() : ''}`);
            });
            child.on('error', (err) => onGone(err.message));

            this._sendPaddleWorkerRequest({ type: 'init' }, kind === 'python' ? 120000 : 30000, child)
                .then((res) => {
                    this.paddleChild = child;
                    this.paddleState = 'READY';
                    this.paddleWorkerType = kind === 'python' ? 'python-venv' : (res.backend || mode);
                    this.paddleInitMs = res.initMs || Math.round(performance.now() - t0);
                    this.paddleBackend = res.backend || res.engine || mode;
                    logger.info(`[OCR] PaddleOCR worker READY (${this.paddleWorkerType}) in ${this.paddleInitMs}ms`);
                    settle({ ok: true });
                })
                .catch((err) => {
                    try { child.kill(); } catch (_) {}
                    settle({ ok: false, reason: err.message + (stderrTail ? ' | ' + stderrTail.trim() : '') });
                });
        });

        this.paddleInitPromise = (async () => {
            const reasons = [];
            if (this._resolvePythonOcr()) {
                const r = await spawnWorker('python', 'python');
                if (r.ok) return true;
                reasons.push(r.reason);
                logger.warn(`[OCR] Python OCR worker gagal (${r.reason}); mencoba worker Node.`);
            }
            if (HAS_PADDLE_PACKAGE && fs.existsSync(PADDLE_WORKER_SCRIPT)) {
                if (!this.paddlePreferWasm) {
                    const r = await spawnWorker('node', 'auto');
                    if (r.ok) return true;
                    reasons.push(r.reason);
                    this.paddlePreferWasm = true;
                    logger.warn(`[OCR] PaddleOCR native ONNX gagal (${r.reason}); beralih ke WebAssembly.`);
                }
                const w = await spawnWorker('node', 'wasm');
                if (w.ok) return true;
                reasons.push(w.reason);
            }
            this.paddleState = 'ERROR';
            this.paddleRetryAt = Date.now() + 60000; // bounded backoff, never permanently disabled
            this.paddleLastError = reasons.join(' || ').slice(0, 600);
            logger.warn(`[OCR] PaddleOCR tidak dapat dimulai (${this.paddleLastError}); memakai Persistent Tesseract 5, coba lagi dalam 60 dtk.`);
            return false;
        })().finally(() => {
            this.paddleInitPromise = null;
        });

        return this.paddleInitPromise;
    }

    _sendPaddleWorkerRequest(payload, timeoutMs = 20000, child = this.paddleChild) {
        return new Promise((resolve, reject) => {
            if (!child || !child.connected) {
                return reject(new Error('PaddleOCR worker not connected'));
            }
            const id = ++this.paddleReqSeq;
            const timer = setTimeout(() => {
                this.paddlePendingCallbacks.delete(id);
                try { child.kill(); } catch (_) {}
                if (this.paddleChild === child) {
                    this.paddleChild = null;
                    this.paddleState = 'ERROR';
                }
                reject(new Error('PaddleOCR worker timeout'));
            }, timeoutMs);
            this.paddlePendingCallbacks.set(id, { resolve, reject, timer, child });
            const ok = child.send({ ...payload, id });
            if (ok === false) {
                clearTimeout(timer);
                this.paddlePendingCallbacks.delete(id);
                reject(new Error('PaddleOCR worker not connected'));
            }
        });
    }

    /** Detect with automatic reconnect: one retry after the worker is respawned. */
    async _detectOnPaddle(imagePath) {
        for (let attempt = 0; attempt < 2; attempt++) {
            const ready = await this._ensurePaddleChildReady();
            if (!ready) throw new Error('PaddleOCR worker belum READY');
            try {
                return await this._sendPaddleWorkerRequest({ type: 'detect', imagePath }, 30000);
            } catch (err) {
                if (attempt === 0 && /not connected|exited|timeout/i.test(err.message)) continue;
                throw err;
            }
        }
        return null;
    }

    async shutdownPaddleWorker() {
        this.paddleState = 'STOPPED';
        const c = this.paddleChild || this._paddleStarting;
        this.paddleChild = null;
        if (c) {
            try { c.send({ type: 'shutdown', id: -1 }); } catch (_) {}
            setTimeout(() => { try { c.kill(); } catch (_) {} }, 300).unref();
        }
    }

    /**
     * Run a job exclusively on the persistent PaddleOCR Mobile ONNX session.
     */
    _runOnPaddle(fn) {
        const next = this.paddleQueue.then(() => fn());
        this.paddleQueue = next.catch(() => {});
        return next;
    }

    /**
     * Lazy initialization of Google Vision Client (legacy optional cloud fallback).
     */
    async initVisionClient() {
        if (this.visionInitialized || !vision) return this.visionClient;
        try {
            const { getSetting } = require('../config/settingsManager');
            const keyPath = getSetting('google_vision_key_path');
            if (keyPath && fs.existsSync(keyPath)) {
                this.visionClient = new vision.ImageAnnotatorClient({ keyFilename: keyPath });
            } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS && fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
                this.visionClient = new vision.ImageAnnotatorClient();
            } else {
                this.visionClient = null;
            }
            this.visionInitialized = true;
        } catch (e) {
            logger.warn('[OCR] Google Vision client initialization skipped: ' + e.message);
            this.visionClient = null;
            this.visionInitialized = true;
        }
        return this.visionClient;
    }

    /**
     * Detect Indonesian e-KTP card bounding box & subtle skew angle on a fast 200px thumbnail.
     * Reuses `decodedCtx` when `sharp` is unavailable so the image is decoded AT MOST ONCE per scan!
     */
    async detectKtpRegion(inputBuffer, decodedCtx = null) {
        let origW = 0;
        let origH = 0;
        let data = null;
        let w = 0;
        let h = 0;
        let ch = 4;

        if (sharp) {
            const meta = await sharp(inputBuffer).rotate().metadata();
            origW = meta.width || 0;
            origH = meta.height || 0;
            if (!origW || !origH) {
                return { left: 0, top: 0, width: origW, height: origH, origW, origH, cropped: false, skewDeg: 0 };
            }
            const sampleW = 200;
            const rawRes = await sharp(inputBuffer)
                .rotate()
                .resize(sampleW, null, { fit: 'inside', withoutEnlargement: true })
                .raw()
                .toBuffer({ resolveWithObject: true });
            data = rawRes.data;
            w = rawRes.info.width;
            h = rawRes.info.height;
            ch = rawRes.info.channels;
        } else {
            try {
                if (decodedCtx && decodedCtx.rgba && decodedCtx.width > 0 && decodedCtx.height > 0) {
                    origW = decodedCtx.width;
                    origH = decodedCtx.height;
                    if (origW > 200) {
                        w = 200;
                        h = Math.max(1, Math.round((origH * 200) / origW));
                        data = resizeRgba(decodedCtx.rgba, origW, origH, w, h, { fit: 'cover' });
                    } else {
                        w = origW;
                        h = origH;
                        data = decodedCtx.rgba;
                    }
                    ch = 4;
                } else {
                    const dec = await decodeImageBufferToRgba(inputBuffer, { maxWidth: 200 });
                    origW = dec.origWidth || dec.width;
                    origH = dec.origHeight || dec.height;
                    w = dec.width;
                    h = dec.height;
                    ch = 4;
                    data = dec.rgba;
                }
            } catch (_) {
                return { cropped: false, skewDeg: 0 };
            }
        }

        const rowCounts = new Int32Array(h);
        const colCounts = new Int32Array(w);
        const colTopY = new Int32Array(w).fill(-1);
        let totalCyan = 0;

        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const idx = (y * w + x) * ch;
                const r = data[idx];
                const g = data[idx + 1];
                const b = data[idx + 2];
                // Indonesian e-KTP cyan/sky-blue background signature
                if (b > 110 && (b - r) > 13 && (g - r) > 4) {
                    rowCounts[y]++;
                    colCounts[x]++;
                    totalCyan++;
                    if (colTopY[x] === -1) colTopY[x] = y;
                }
            }
        }

        const cyanRatio = totalCyan / (w * h);
        // Estimate mild card tilt from top cyan edge across middle 50% columns
        let skewDeg = 0;
        if (cyanRatio >= 0.05) {
            const xStart = Math.floor(w * 0.25);
            const xEnd = Math.floor(w * 0.75);
            let n = 0, sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
            for (let x = xStart; x <= xEnd; x++) {
                if (colTopY[x] >= 0 && colCounts[x] >= Math.max(4, Math.floor(h * 0.08))) {
                    n++;
                    sumX += x;
                    sumY += colTopY[x];
                    sumXY += x * colTopY[x];
                    sumXX += x * x;
                }
            }
            if (n >= 12) {
                const denom = n * sumXX - sumX * sumX;
                if (Math.abs(denom) > 1e-6) {
                    const slope = (n * sumXY - sumX * sumY) / denom;
                    const deg = -(Math.atan(slope) * 180) / Math.PI;
                    if (Math.abs(deg) >= 1.5 && Math.abs(deg) <= 10) {
                        skewDeg = +deg.toFixed(2);
                    }
                }
            }
        }

        const aspect = origW / origH;
        // If image is already tightly framed around landscape KTP (~1.38..1.82) and mostly cyan, keep full frame
        if (aspect >= 1.38 && aspect <= 1.82 && cyanRatio >= 0.32) {
            return { left: 0, top: 0, width: origW, height: origH, origW, origH, cropped: false, skewDeg };
        }

        if (cyanRatio < 0.04) {
            return { left: 0, top: 0, width: origW, height: origH, origW, origH, cropped: false, skewDeg: 0 };
        }

        const rowThresh = Math.max(7, Math.floor(w * 0.11));
        const colThresh = Math.max(5, Math.floor(h * 0.07));

        let yMin = 0, yMax = h - 1, xMin = 0, xMax = w - 1;
        for (let y = 0; y < h; y++) { if (rowCounts[y] >= rowThresh) { yMin = y; break; } }
        for (let y = h - 1; y >= 0; y--) { if (rowCounts[y] >= rowThresh) { yMax = y; break; } }
        for (let x = 0; x < w; x++) { if (colCounts[x] >= colThresh) { xMin = x; break; } }
        for (let x = w - 1; x >= 0; x--) { if (colCounts[x] >= colThresh) { xMax = x; break; } }

        // Generous safety margins (especially left 7% so leftmost 'Nama'/'Alamat' labels are NEVER clipped)
        const boxW = Math.max(1, xMax - xMin + 1);
        const boxH = Math.max(1, yMax - yMin + 1);
        xMin = Math.max(0, xMin - Math.round(boxW * 0.07));
        xMax = Math.min(w - 1, xMax + Math.round(boxW * 0.05));
        yMin = Math.max(0, yMin - Math.round(boxH * 0.08));
        yMax = Math.min(h - 1, yMax + Math.round(boxH * 0.08));

        const scaleX = origW / w;
        const scaleY = origH / h;
        const left = Math.max(0, Math.floor(xMin * scaleX));
        const top = Math.max(0, Math.floor(yMin * scaleY));
        const width = Math.min(origW - left, Math.ceil((xMax - xMin + 1) * scaleX));
        const height = Math.min(origH - top, Math.ceil((yMax - yMin + 1) * scaleY));

        if (width < origW * 0.25 || height < origH * 0.15) {
            return { left: 0, top: 0, width: origW, height: origH, origW, origH, cropped: false, skewDeg };
        }

        // Only crop if we actually remove meaningful background (>15% area reduction)
        const areaRatio = (width * height) / (origW * origH);
        if (areaRatio > 0.88) {
            return { left: 0, top: 0, width: origW, height: origH, origW, origH, cropped: false, skewDeg };
        }

        return { left, top, width, height, origW, origH, cropped: true, skewDeg };
    }

    /**
     * Build optimized buffer for Persistent Tesseract 5:
     * Orientation fix -> KTP region crop -> Deskew -> Blue channel extraction -> Smooth denoise -> Illumination flattening -> 300 DPI PNG.
     */
    async buildTesseractPreprocessedBuffer(inputBuffer, region, options = {}, decodedCtx = null) {
        const targetWidth = options.targetWidth || 1150;

        if (!sharp) {
            try {
                const dec = decodedCtx || await decodeImageBufferToRgba(inputBuffer, { maxWidth: 1280 });
                let workW = dec.width;
                let workH = dec.height;
                let workRgba = dec.rgba;

                if (region && region.cropped && region.width > 0 && region.height > 0) {
                    const textWidth = options.leftTextOnly
                        ? Math.max(200, Math.round(region.width * 0.78))
                        : region.width;
                    const cropped = cropRgbaRect(workRgba, workW, workH, region.left, region.top, textWidth, region.height);
                    workW = cropped.width;
                    workH = cropped.height;
                    workRgba = cropped.rgba;
                }

                if (workW > targetWidth) {
                    const nextH = Math.max(1, Math.round((workH * targetWidth) / workW));
                    workRgba = resizeRgba(workRgba, workW, workH, targetWidth, nextH, { fit: 'cover' });
                    workW = targetWidth;
                    workH = nextH;
                }

                // Extract Blue channel -> Fast 3x3 smooth -> Illumination flattening -> PNG (~35ms total!)
                const blueGray = Buffer.allocUnsafe(workW * workH);
                for (let i = 0; i < workW * workH; i++) {
                    blueGray[i] = workRgba[i * 4 + 2];
                }
                const denoised = smooth3x3Gray(blueGray, workW, workH);
                const flattened = flattenIllumination(denoised, workW, workH, 0.06, 1.4);
                return grayBufferToPng(flattened, workW, workH);
            } catch (_) {
                return inputBuffer;
            }
        }

        let pipe = sharp(inputBuffer).rotate();
        if (region && region.cropped) {
            const textWidth = options.leftTextOnly
                ? Math.max(200, Math.round(region.width * 0.78))
                : region.width;
            pipe = pipe.extract({
                left: region.left,
                top: region.top,
                width: Math.min(region.origW - region.left, textWidth),
                height: region.height
            });
        }
        if (region && region.skewDeg && Math.abs(region.skewDeg) >= 1.5) {
            pipe = pipe.rotate(region.skewDeg, { background: '#ffffff' });
        }

        const { data, info } = await pipe
            .resize(targetWidth, null, { withoutEnlargement: true })
            .extractChannel('blue')
            .median(3)
            .raw()
            .toBuffer({ resolveWithObject: true });

        const flattened = flattenIllumination(data, info.width, info.height, 0.06, 1.4);
        return sharp(flattened, { raw: { width: info.width, height: info.height, channels: 1 } })
            .withMetadata({ density: 300 })
            .png({ compressionLevel: 1 })
            .toBuffer();
    }

    /**
     * Build optimized temporary JPEG for PaddleOCR v4 Mobile (non-destructive natural contrast at <= 960px).
     */
    async buildPaddlePreprocessedFile(inputBuffer, region, decodedCtx = null) {
        const tmpFile = path.join(
            PRIVATE_TEMP_DIR,
            `ocr-pre-${Date.now()}-${crypto.randomBytes(5).toString('hex')}.jpg`
        );

        if (!sharp) {
            try {
                const dec = decodedCtx || await decodeImageBufferToRgba(inputBuffer, { maxWidth: 1280 });
                let workW = dec.width;
                let workH = dec.height;
                let workRgba = dec.rgba;

                if (region && region.cropped && region.width > 0 && region.height > 0) {
                    const cropped = cropRgbaRect(workRgba, workW, workH, region.left, region.top, region.width, region.height);
                    workW = cropped.width;
                    workH = cropped.height;
                    workRgba = cropped.rgba;
                }

                if (workW > 960) {
                    const nextH = Math.max(1, Math.round((workH * 960) / workW));
                    workRgba = resizeRgba(workRgba, workW, workH, 960, nextH, { fit: 'cover' });
                    workW = 960;
                    workH = nextH;
                }

                const jpgBuf = encodeRgbaToJpeg(workRgba, workW, workH, 90);
                fs.writeFileSync(tmpFile, jpgBuf);
                return tmpFile;
            } catch (_) {
                fs.writeFileSync(tmpFile, inputBuffer);
                return tmpFile;
            }
        }

        let pipe = sharp(inputBuffer).rotate();
        if (region && region.cropped) {
            pipe = pipe.extract({
                left: region.left,
                top: region.top,
                width: region.width,
                height: region.height
            });
        }
        if (region && region.skewDeg && Math.abs(region.skewDeg) >= 1.5) {
            pipe = pipe.rotate(region.skewDeg, { background: '#ffffff' });
        }

        await pipe
            .resize(960, null, { withoutEnlargement: true })
            .normalise({ lower: 1, upper: 99 })
            .sharpen({ sigma: 0.65 })
            .jpeg({ quality: 90 })
            .toFile(tmpFile);

        return tmpFile;
    }

    /**
     * Build privacy-redacted cropped KTP image buffer for optional Gemini fallback:
     * Masks out the citizen portrait photo & signature on the right side (x: 74%..98%, y: 19%..87%).
     */
    async buildPrivacySafeFallbackBuffer(inputBuffer, region, decodedCtx = null) {
        if (!sharp) {
            try {
                const dec = decodedCtx || await decodeImageBufferToRgba(inputBuffer, { maxWidth: 1280 });
                let w = dec.width;
                let h = dec.height;
                let rgba = dec.rgba;

                if (region && region.cropped && region.width > 0 && region.height > 0) {
                    const cropped = cropRgbaRect(rgba, w, h, region.left, region.top, region.width, region.height);
                    w = cropped.width;
                    h = cropped.height;
                    rgba = cropped.rgba;
                } else {
                    rgba = new Uint8Array(rgba);
                }

                if (w > 900) {
                    const nextH = Math.max(1, Math.round((h * 900) / w));
                    rgba = resizeRgba(rgba, w, h, 900, nextH, { fit: 'cover' });
                    w = 900;
                    h = nextH;
                }

                const maskX0 = Math.round(w * 0.74);
                const maskX1 = Math.min(w, w - Math.round(w * 0.02));
                const maskY0 = Math.round(h * 0.19);
                const maskY1 = Math.min(h, maskY0 + Math.round(h * 0.68));
                for (let y = maskY0; y < maskY1; y++) {
                    for (let x = maskX0; x < maskX1; x++) {
                        const o = (y * w + x) * 4;
                        rgba[o] = 203;
                        rgba[o + 1] = 213;
                        rgba[o + 2] = 225;
                        rgba[o + 3] = 255;
                    }
                }
                return encodeRgbaToJpeg(rgba, w, h, 82);
            } catch (_) {
                return inputBuffer;
            }
        }

        let pipe = sharp(inputBuffer).rotate();
        if (region && region.cropped) {
            pipe = pipe.extract({
                left: region.left,
                top: region.top,
                width: region.width,
                height: region.height
            });
        }

        const resized = await pipe
            .resize(900, null, { withoutEnlargement: true })
            .jpeg({ quality: 82 })
            .toBuffer({ resolveWithObject: true });

        const w = resized.info.width;
        const h = resized.info.height;
        const maskX = Math.round(w * 0.74);
        const maskY = Math.round(h * 0.19);
        const maskW = Math.max(10, w - maskX - Math.round(w * 0.02));
        const maskH = Math.max(10, Math.round(h * 0.68));

        const svgMask = Buffer.from(
            `<svg width="${w}" height="${h}"><rect x="${maskX}" y="${maskY}" width="${maskW}" height="${maskH}" rx="8" fill="#cbd5e1"/></svg>`
        );

        return sharp(resized.data)
            .composite([{ input: svgMask, top: 0, left: 0 }])
            .jpeg({ quality: 82 })
            .toBuffer();
    }

    /**
     * Legacy helper kept for backward compatibility if any external script calls preprocessImage(path).
     */
    async preprocessImage(inputPath) {
        const inputBuffer = fs.readFileSync(inputPath);
        const region = await this.detectKtpRegion(inputBuffer);
        const ext = path.extname(inputPath) || '.png';
        const outputPath = inputPath.replace(ext, '-processed.png');
        const outBuf = await this.buildTesseractPreprocessedBuffer(inputBuffer, region);
        fs.writeFileSync(outputPath, outBuf);
        return outputPath;
    }

    /**
     * Run Persistent Tesseract 5 OCR on an input buffer + detected KTP region.
     */
    async scanWithPersistentTesseract(inputBuffer, region, decodedCtx = null) {
        const tPre0 = performance.now();
        const preBuf = await this.buildTesseractPreprocessedBuffer(inputBuffer, region, { leftTextOnly: true }, decodedCtx);
        const preprocessMs = Math.round(performance.now() - tPre0);

        const worker = await this.getPersistentTesseractWorker();
        const tOcr0 = performance.now();
        let ocrResult;
        try {
            ocrResult = await this._runOnTesseract(async () => {
                await worker.setParameters({
                    tessedit_pageseg_mode: Tesseract.PSM.SINGLE_BLOCK,
                    preserve_interword_spaces: '1',
                    user_defined_dpi: '300'
                });
                return worker.recognize(preBuf);
            });
        } catch (err) {
            // Self-heal worker once if WASM state broke
            this.tesseractWorker = null;
            this.tesseractInitPromise = null;
            const freshWorker = await this.getPersistentTesseractWorker();
            ocrResult = await this._runOnTesseract(() => freshWorker.recognize(preBuf));
        }
        const ocrMs = Math.round(performance.now() - tOcr0);

        const tParse0 = performance.now();
        const rawText = ocrResult?.data?.text || '';
        const rawConf = (ocrResult?.data?.confidence || 0) / 100;
        const parsed = this.parseIndonesianKTP({ text: rawText, defaultConfidence: rawConf });
        const parseMs = +(performance.now() - tParse0).toFixed(2);

        return {
            ...parsed,
            rawText,
            engineUsed: 'local-tesseract-persistent',
            engineLabel: 'Tesseract 5 Persistent (Lokal)',
            timings: {
                preprocessMs,
                ocrMs,
                parseMs,
                totalMs: Math.round(preprocessMs + ocrMs + parseMs)
            }
        };
    }

    /**
     * Focused ~200ms NIK strip check using Persistent Tesseract 5 when NIK digits are slightly blurred.
     */
    async verifyNikStripWithTesseract(inputBuffer, region, decodedCtx = null) {
        try {
            let pngBuf = null;
            if (sharp) {
                let pipe = sharp(inputBuffer).rotate();
                const baseW = region.cropped ? region.width : region.origW;
                const baseH = region.cropped ? region.height : region.origH;
                const baseL = region.cropped ? region.left : 0;
                const baseT = region.cropped ? region.top : 0;

                const stripTop = baseT + Math.round(baseH * 0.11);
                const stripH = Math.max(40, Math.round(baseH * 0.22));
                const stripW = Math.max(120, Math.round(baseW * 0.78));

                const { data, info } = await pipe
                    .extract({
                        left: baseL,
                        top: Math.min(region.origH - 40, stripTop),
                        width: Math.min(region.origW - baseL, stripW),
                        height: Math.min(region.origH - Math.min(region.origH - 40, stripTop), stripH)
                    })
                    .resize(1100, null, { withoutEnlargement: true })
                    .extractChannel('blue')
                    .median(3)
                    .raw()
                    .toBuffer({ resolveWithObject: true });

                const flat = flattenIllumination(data, info.width, info.height, 0.08, 1.45);
                pngBuf = await sharp(flat, { raw: { width: info.width, height: info.height, channels: 1 } })
                    .withMetadata({ density: 300 })
                    .png({ compressionLevel: 1 })
                    .toBuffer();
            } else {
                const dec = decodedCtx || await decodeImageBufferToRgba(inputBuffer, { maxWidth: 1280 });
                const baseW = region?.cropped ? region.width : dec.width;
                const baseH = region?.cropped ? region.height : dec.height;
                const baseL = region?.cropped ? region.left : 0;
                const baseT = region?.cropped ? region.top : 0;
                const stripTop = baseT + Math.round(baseH * 0.11);
                const stripH = Math.max(40, Math.round(baseH * 0.22));
                const stripW = Math.max(120, Math.round(baseW * 0.78));

                const cropped = cropRgbaRect(dec.rgba, dec.width, dec.height, baseL, stripTop, stripW, stripH);
                let w = cropped.width;
                let h = cropped.height;
                let rgba = cropped.rgba;
                if (w > 1100) {
                    const nextH = Math.max(1, Math.round((h * 1100) / w));
                    rgba = resizeRgba(rgba, w, h, 1100, nextH, { fit: 'cover' });
                    w = 1100;
                    h = nextH;
                }
                const blueGray = Buffer.allocUnsafe(w * h);
                for (let i = 0; i < w * h; i++) blueGray[i] = rgba[i * 4 + 2];
                const denoised = smooth3x3Gray(blueGray, w, h);
                const flat = flattenIllumination(denoised, w, h, 0.08, 1.45);
                pngBuf = grayBufferToPng(flat, w, h);
            }

            const worker = await this.getPersistentTesseractWorker();
            const res = await this._runOnTesseract(async () => {
                await worker.setParameters({
                    tessedit_pageseg_mode: Tesseract.PSM.SINGLE_BLOCK,
                    user_defined_dpi: '300'
                });
                return worker.recognize(pngBuf);
            });
            return this.extractValidatedNik(res?.data?.text || '');
        } catch (_) {
            return null;
        }
    }

    /**
     * Run Persistent PaddleOCR v4 Mobile (ONNX Node or ONNX WebAssembly) on an input buffer + detected KTP region.
     */
    async scanWithPaddleMobile(inputBuffer, region, decodedCtx = null) {
        const ready = await this._ensurePaddleChildReady();
        if (!ready) return null;

        let tmpPath = null;
        try {
            const tPre0 = performance.now();
            tmpPath = await this.buildPaddlePreprocessedFile(inputBuffer, region, decodedCtx);
            const preprocessMs = Math.round(performance.now() - tPre0);

            const tOcr0 = performance.now();
            const workerRes = await this._runOnPaddle(() =>
                this._detectOnPaddle(tmpPath)
            );
            const ocrMs = Math.round(performance.now() - tOcr0);

            const boxes = Array.isArray(workerRes?.boxes) ? workerRes.boxes : [];
            const tParse0 = performance.now();
            const parsed = this.parseIndonesianKTP({ boxes });
            const parseMs = +(performance.now() - tParse0).toFixed(2);

            const rawText = boxes.map(b => b.text).join('\n');
            const isWasm = String(workerRes?.backend || this.paddleBackend || '').includes('wasm');
            const isPy = this.paddleWorkerType === 'python-venv';
            return {
                ...parsed,
                rawText,
                engineUsed: isPy ? 'local-paddleocr-python' : (isWasm ? 'local-paddleocr-wasm' : 'local-paddleocr-mobile'),
                engineLabel: isPy ? 'PaddleOCR Python (Lokal)' : (isWasm ? 'PaddleOCR Mobile WASM (Lokal)' : 'PaddleOCR Mobile (Lokal)'),
                timings: {
                    preprocessMs,
                    ocrMs,
                    parseMs,
                    totalMs: Math.round(preprocessMs + ocrMs + parseMs)
                }
            };
        } finally {
            if (tmpPath && fs.existsSync(tmpPath)) {
                try { fs.unlinkSync(tmpPath); } catch (_) {}
            }
        }
    }

    /**
     * Validate and extract a 16-digit Indonesian NIK as a strict STRING (never Number!).
     * Strips the 'NIK' label FIRST so the 'I' in 'NIK' is never converted into a leading digit '1'!
     */
    extractValidatedNik(rawStr, provinceHint = '') {
        if (!rawStr) return { nik: '', valid: false, reason: 'empty' };

        const normalizeDigits = (s) => s
            .replace(/O|Q|D/g, '0')
            .replace(/I|L|\|/g, '1')
            .replace(/Z/g, '2')
            .replace(/S/g, '5')
            .replace(/G/g, '6')
            .replace(/B/g, '8')
            .replace(/[^0-9]/g, '');

        const expectedProvPrefix = this._provinceNameToPrefix(provinceHint);
        const candidates = [];

        const addCandidatesFromDigits = (digitRun) => {
            if (!digitRun || digitRun.length < 16) return;
            if (digitRun.length === 16) {
                if (!candidates.includes(digitRun)) candidates.push(digitRun);
                return;
            }
            for (let i = 0; i <= digitRun.length - 16; i++) {
                const sub = digitRun.slice(i, i + 16);
                if (!candidates.includes(sub)) candidates.push(sub);
            }
        };

        // Check strictly LINE-BY-LINE so digits from NIK never concatenate with birth date / RT-RW on lower lines!
        for (const singleLine of String(rawStr).split(/\r?\n/)) {
            const strippedLine = singleLine
                .toUpperCase()
                .replace(/N[I1L|]K(?![A-Z])/g, ' ')
                .replace(/^[\s:ï¼š;=\-._]+/, ' ');

            for (const tok of strippedLine.split(/[\s:ï¼š;,\-]+/)) {
                const realDigitCount = (tok.match(/\d/g) || []).length;
                if (tok.length >= 14 && realDigitCount >= 10) {
                    addCandidatesFromDigits(normalizeDigits(tok));
                }
            }
            if ((strippedLine.match(/\d/g) || []).length >= 12) {
                addCandidatesFromDigits(normalizeDigits(strippedLine));
            }
        }

        // 1. Prefer candidate that matches printed PROVINSI code AND full NIK structure
        if (expectedProvPrefix) {
            for (const cand of candidates) {
                if (cand.startsWith(expectedProvPrefix)) {
                    const v = this.validateNikStructure(cand);
                    if (v.structureValid) return { nik: cand, ...v };
                }
            }
        }

        // 2. Prefer candidate with valid province + birth date + non-zero serial structure
        for (const cand of candidates) {
            const v = this.validateNikStructure(cand);
            if (v.structureValid) return { nik: cand, ...v };
        }

        // 3. Fallback to any 16-digit candidate
        if (candidates.length > 0) {
            const v = this.validateNikStructure(candidates[0]);
            return { nik: candidates[0], ...v };
        }

        return { nik: '', valid: false, reason: 'not_found' };
    }

    _provinceNameToPrefix(provName) {
        if (!provName) return '';
        const u = String(provName).toUpperCase();
        const map = [
            ['ACEH', '11'], ['SUMATERA UTARA', '12'], ['SUMATERA BARAT', '13'], ['RIAU', '14'],
            ['JAMBI', '15'], ['SUMATERA SELATAN', '16'], ['BENGKULU', '17'], ['LAMPUNG', '18'],
            ['BANGKA BELITUNG', '19'], ['KEPULAUAN RIAU', '21'],
            ['JAKARTA', '31'], ['JAWA BARAT', '32'], ['JAWA TENGAH', '33'],
            ['YOGYAKARTA', '34'], ['JAWA TIMUR', '35'], ['BANTEN', '36'],
            ['BALI', '51'], ['NUSA TENGGARA BARAT', '52'], ['NUSA TENGGARA TIMUR', '53'],
            ['KALIMANTAN BARAT', '61'], ['KALIMANTAN TENGAH', '62'], ['KALIMANTAN SELATAN', '63'],
            ['KALIMANTAN TIMUR', '64'], ['KALIMANTAN UTARA', '65'],
            ['SULAWESI UTARA', '71'], ['SULAWESI TENGAH', '72'], ['SULAWESI SELATAN', '73'],
            ['SULAWESI TENGGARA', '74'], ['GORONTALO', '75'], ['SULAWESI BARAT', '76'],
            ['MALUKU UTARA', '82'], ['MALUKU', '81'],
            ['PAPUA BARAT', '92'], ['PAPUA', '91']
        ];
        for (const [name, code] of map) {
            if (u.includes(name)) return code;
        }
        return '';
    }

    /**
     * Validate 16-digit Indonesian NIK structure (province code, DD birth/gender code, MM month code).
     */
    validateNikStructure(nikStr) {
        const s = String(nikStr || '').trim();
        if (!/^\d{16}$/.test(s)) {
            return { valid: false, structureValid: false, reason: 'NIK harus tepat 16 digit angka' };
        }
        const prov = s.slice(0, 2);
        const ddRaw = parseInt(s.slice(6, 8), 10);
        const mm = parseInt(s.slice(8, 10), 10);
        const yy = parseInt(s.slice(10, 12), 10);
        const serial = s.slice(12, 16);

        const isFemaleFromNik = ddRaw > 40;
        const dd = isFemaleFromNik ? ddRaw - 40 : ddRaw;

        const provOk = VALID_PROVINCE_CODES.has(prov);
        const dayOk = dd >= 1 && dd <= 31;
        const monthOk = mm >= 1 && mm <= 12;
        const serialOk = serial !== '0000';

        const structureValid = provOk && dayOk && monthOk && serialOk;
        return {
            valid: true, // 16 digits
            structureValid,
            inferredGender: dayOk ? (isFemaleFromNik ? 'PEREMPUAN' : 'LAKI-LAKI') : null,
            inferredDay: dayOk ? String(dd).padStart(2, '0') : null,
            inferredMonth: monthOk ? String(mm).padStart(2, '0') : null,
            inferredYear2: String(yy).padStart(2, '0'),
            reason: structureValid ? 'ok' : 'Kode wilayah/tanggal pada NIK perlu diperiksa kembali'
        };
    }

    /**
     * Validate DD-MM-YYYY date string.
     */
    validateDateDDMMYYYY(dateStr) {
        if (!dateStr) return { valid: false, normalized: '' };
        const m = String(dateStr).trim().match(/(\d{2})[\-\/.](\d{2})[\-\/.](\d{4})/);
        if (!m) return { valid: false, normalized: '' };
        const day = parseInt(m[1], 10);
        const month = parseInt(m[2], 10);
        const year = parseInt(m[3], 10);
        const currentYear = new Date().getFullYear();
        if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1910 || year > currentYear) {
            return { valid: false, normalized: '' };
        }
        const dt = new Date(year, month - 1, day);
        if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) {
            return { valid: false, normalized: '' };
        }
        return {
            valid: true,
            normalized: `${String(day).padStart(2, '0')}-${String(month).padStart(2, '0')}-${year}`
        };
    }

    /**
     * Merge spatial PaddleOCR boxes that sit on the same horizontal KTP text line (sorted top-to-bottom, left-to-right).
     */
    _groupBoxesIntoRows(boxes) {
        if (!Array.isArray(boxes) || boxes.length === 0) return [];

        const items = boxes
            .filter(b => b && typeof b.text === 'string' && b.text.trim().length > 0)
            .map((b) => {
                const pts = Array.isArray(b.box) && b.box.length >= 4 ? b.box : [[0, 0], [100, 0], [100, 20], [0, 20]];
                const yTop = Math.min(pts[0][1], pts[1][1]);
                const yBot = Math.max(pts[2][1], pts[3][1]);
                const xLeft = Math.min(pts[0][0], pts[3][0]);
                const xRight = Math.max(pts[1][0], pts[2][0]);
                return {
                    text: b.text.trim(),
                    conf: typeof b.mean === 'number' ? b.mean : 0.75,
                    yCenter: (yTop + yBot) / 2,
                    height: Math.max(8, yBot - yTop),
                    xLeft,
                    xRight
                };
            })
            .sort((a, b) => a.yCenter - b.yCenter);

        const rows = [];
        for (const item of items) {
            const last = rows[rows.length - 1];
            const tol = last ? Math.max(11, Math.min(last.height, item.height) * 0.55) : 12;
            if (last && Math.abs(item.yCenter - last.yCenter) <= tol) {
                last.parts.push(item);
                last.yCenter = last.parts.reduce((s, p) => s + p.yCenter, 0) / last.parts.length;
            } else {
                rows.push({ yCenter: item.yCenter, height: item.height, parts: [item] });
            }
        }

        return rows.map((r) => {
            r.parts.sort((a, b) => a.xLeft - b.xLeft);
            const joined = r.parts.map(p => p.text).join(' ');
            const avgConf = r.parts.reduce((s, p) => s + p.conf, 0) / r.parts.length;
            return {
                raw: joined,
                upper: joined.toUpperCase(),
                conf: +avgConf.toFixed(3),
                xLeft: r.parts[0].xLeft,
                yCenter: Math.round(r.yCenter)
            };
        });
    }

    /**
     * Strip Mixed-Case Indonesian KTP label prefixes while preserving ALL-CAPS citizen identity values.
     */
    _extractUppercaseValueFromRow(rawLine, labelRegex) {
        if (!rawLine) return '';
        let cleaned = String(rawLine).trim();

        if (labelRegex) {
            cleaned = cleaned.replace(labelRegex, '').trim();
        }
        cleaned = cleaned.replace(/^[\s:ï¼š;=\-._]+/, '').trim();

        // If leading Mixed-Case label fragment remains (e.g. "Na AHMAD SUBARDJO" or "Amat KARANGBANAR"),
        // strip leading tokens that contain lowercase letters when followed by ALL-CAPS value tokens!
        const tokens = cleaned.split(/\s+/).filter(Boolean);
        if (tokens.length >= 2) {
            let firstCapsIdx = tokens.findIndex(t => /^[A-Z0-9'.,\/\-]{2,}$/.test(t) && /[A-Z0-9]/.test(t));
            if (firstCapsIdx > 0) {
                const prefixTokens = tokens.slice(0, firstCapsIdx);
                const prefixHasLower = prefixTokens.some(t => /[a-z]/.test(t));
                if (prefixHasLower) {
                    cleaned = tokens.slice(firstCapsIdx).join(' ');
                }
            }
        }

        return cleaned.replace(/^[\s:ï¼š;=\-._]+/, '').trim();
    }

    /**
     * Comprehensive Indonesian KTP Parser & Validator (14 Standard Fields + Confidence & Ambiguity).
     * Never fabricates unreadable values; strictly preserves NIK as 16-digit string.
     */
    parseIndonesianKTP({ boxes = null, text = '', defaultConfidence = 0.72 } = {}) {
        const rows = boxes && boxes.length > 0
            ? this._groupBoxesIntoRows(boxes)
            : String(text || '')
                .split(/\r?\n/)
                .map((l, idx) => ({
                    raw: l.trim(),
                    upper: l.trim().toUpperCase(),
                    conf: defaultConfidence,
                    xLeft: 0,
                    yCenter: idx * 24
                }))
                .filter(r => r.raw.length > 0);

        const fields = {
            provinsi: '',
            kabupaten_kota: '',
            nik: '',
            nama: '',
            tempat_lahir: '',
            tanggal_lahir: '',
            jenis_kelamin: '',
            golongan_darah: '',
            alamat: '',
            rt_rw: '',
            kel_desa: '',
            kecamatan: '',
            agama: '',
            status_perkawinan: '',
            pekerjaan: '',
            kewarganegaraan: ''
        };

        const fieldConfidence = {};
        const rowIndices = {};

        // 1. Header Provinsi & Kabupaten/Kota + NIK row
        for (let i = 0; i < rows.length; i++) {
            const u = rows[i].upper;
            if (!fields.provinsi && /PROVINSI/.test(u)) {
                fields.provinsi = u.replace(/^.*PROVINSI\s*/, '').replace(/[^A-Z\s]/g, '').trim();
                rowIndices.provinsi = i;
                continue;
            }
            if (!fields.kabupaten_kota && /^(KABUPATEN|KOTA)\b/.test(u)) {
                fields.kabupaten_kota = u.replace(/[^A-Z\s]/g, '').trim();
                rowIndices.kabupaten_kota = i;
                continue;
            }
            if (!fields.nik && (/NIK|N1K/.test(u) || /\d{12,16}/.test(u.replace(/\s+/g, '')))) {
                if (rowIndices.nik === undefined) rowIndices.nik = i;
                const nikCheck = this.extractValidatedNik(rows[i].raw, fields.provinsi);
                if (nikCheck.nik) {
                    fields.nik = nikCheck.nik;
                    fieldConfidence.nik = rows[i].conf;
                }
            }
        }

        // Fallback full-text NIK scan if not matched on dedicated row
        if (!fields.nik) {
            const nikCheck = this.extractValidatedNik(rows.map(r => r.raw).join('\n'), fields.provinsi);
            if (nikCheck.nik) {
                fields.nik = nikCheck.nik;
                fieldConfidence.nik = defaultConfidence * 0.9;
            }
        }

        const nikValidation = this.validateNikStructure(fields.nik);

        // 2. Label-driven extraction across all rows
        for (let i = 0; i < rows.length; i++) {
            if (i === rowIndices.provinsi || i === rowIndices.kabupaten_kota || i === rowIndices.nik) continue;
            const raw = rows[i].raw;
            const u = rows[i].upper;

            // Tempat / Tgl Lahir (anchored by DD-MM-YYYY or label)
            const dateMatch = u.match(/(\d{2}[\-\/.]\d{2}[\-\/.]\d{4})/);
            if (!fields.tanggal_lahir && (dateMatch || /TEMPAT|TGL|LAHIR/.test(u)) && !/KEWARGANEGARAAN|BERLAKU/.test(u)) {
                if (dateMatch) {
                    const dv = this.validateDateDDMMYYYY(dateMatch[1]);
                    if (dv.valid) {
                        fields.tanggal_lahir = dv.normalized;
                        fieldConfidence.tanggal_lahir = rows[i].conf;
                    }
                }
                const beforeDate = dateMatch ? raw.slice(0, raw.toUpperCase().indexOf(dateMatch[1])) : raw;
                let place = this._extractUppercaseValueFromRow(
                    beforeDate,
                    /^(?:Tempat\s*\/?\s*Tgl\.?\s*Lahir|Tempat\s*Lahir|Tgl\s*Lahir|Tmp\w*\s*Lahir)/i
                );
                place = place.replace(/[,.:;\-]+$/, '').replace(/[^A-Za-z\s.\-']/g, '').trim().toUpperCase();
                if (place.length >= 2) {
                    fields.tempat_lahir = place;
                    fieldConfidence.tempat_lahir = rows[i].conf;
                }
                rowIndices.lahir = i;
                continue;
            }

            // Jenis Kelamin & Golongan Darah (same horizontal line on Indonesian KTP)
            if (!fields.jenis_kelamin && (/KELAMIN|LAKI|PEREMPUAN|WANITA|PRIA/.test(u))) {
                if (/PEREMPUAN|WANITA/.test(u)) {
                    fields.jenis_kelamin = 'PEREMPUAN';
                    fieldConfidence.jenis_kelamin = rows[i].conf;
                } else if (/LAKI/.test(u)) {
                    fields.jenis_kelamin = 'LAKI-LAKI';
                    fieldConfidence.jenis_kelamin = rows[i].conf;
                }
                const golMatch = u.match(/GOL[.\s]*DAR\w*\s*[:ï¼š\-]?\s*(AB|A|B|O|\-)(?:\+|\-)?(?:\s|$)/);
                if (golMatch) {
                    fields.golongan_darah = golMatch[1];
                    fieldConfidence.golongan_darah = rows[i].conf;
                } else if (/GOL[.\s]*DAR\w*\s*$/.test(u)) {
                    fields.golongan_darah = '-';
                    fieldConfidence.golongan_darah = +(rows[i].conf * 0.85).toFixed(3);
                }
                rowIndices.jk = i;
                continue;
            }

            // RT / RW
            const rtrwMatch = u.match(/(\d{2,3})\s*[\/|\\]\s*(\d{2,3})/);
            if (!fields.rt_rw && (/RT\s*\/?\s*RW|RTRW/.test(u) || (rtrwMatch && i > (rowIndices.nik ?? -1)))) {
                if (rtrwMatch) {
                    fields.rt_rw = `${rtrwMatch[1].padStart(3, '0')}/${rtrwMatch[2].padStart(3, '0')}`;
                    fieldConfidence.rt_rw = rows[i].conf;
                }
                rowIndices.rt_rw = i;
                continue;
            }

            // Kel/Desa
            if (!fields.kel_desa && (/KEL\s*\/?\s*DESA|KELURAHAN|DESA/.test(u))) {
                const val = this._extractUppercaseValueFromRow(raw, /^(?:Kel\s*\/?\s*Desa|Kelurahan|Desa)/i)
                    .replace(/[^A-Za-z0-9\s.\-']/g, '')
                    .trim()
                    .toUpperCase();
                if (val.length >= 2) {
                    fields.kel_desa = val;
                    fieldConfidence.kel_desa = rows[i].conf;
                }
                rowIndices.kel_desa = i;
                continue;
            }

            // Kecamatan (including OCR 'rn' -> 'm': Kecarnatan)
            if (!fields.kecamatan && (/KECAMATAN|KECARNATAN|^KEC\b/.test(u))) {
                const val = this._extractUppercaseValueFromRow(raw, /^(?:Kecamatan|Kecarnatan|Kec\.?)/i)
                    .replace(/[^A-Za-z0-9\s.\-']/g, '')
                    .trim()
                    .toUpperCase();
                if (val.length >= 2) {
                    fields.kecamatan = val;
                    fieldConfidence.kecamatan = rows[i].conf;
                }
                rowIndices.kecamatan = i;
                continue;
            }

            // Agama
            const agamaMatch = u.match(/\b(ISLAM|KRISTEN|KATOLIK|KATHOLIK|HINDU|BUDDHA|BUDHA|KONGHUCU|KHONGHUCU|KEPERCAYAAN)\b/);
            if (!fields.agama && (/AGAMA|AGARNA/.test(u) || agamaMatch)) {
                if (agamaMatch) {
                    const mapAgama = { KATHOLIK: 'KATOLIK', BUDHA: 'BUDDHA', KHONGHUCU: 'KONGHUCU' };
                    fields.agama = mapAgama[agamaMatch[1]] || agamaMatch[1];
                    fieldConfidence.agama = rows[i].conf;
                }
                rowIndices.agama = i;
                continue;
            }

            // Status Perkawinan
            if (!fields.status_perkawinan && (/PERKAWINAN|BELUM\s+KAWIN|CERAI\s+HIDUP|CERAI\s+MATI|\bKAWIN\b/.test(u))) {
                if (/BELUM\s+KAWIN/.test(u)) fields.status_perkawinan = 'BELUM KAWIN';
                else if (/CERAI\s+HIDUP/.test(u)) fields.status_perkawinan = 'CERAI HIDUP';
                else if (/CERAI\s+MATI/.test(u)) fields.status_perkawinan = 'CERAI MATI';
                else if (/\bKAWIN\b/.test(u)) fields.status_perkawinan = 'KAWIN';
                if (fields.status_perkawinan) fieldConfidence.status_perkawinan = rows[i].conf;
                rowIndices.status_perkawinan = i;
                continue;
            }

            // Kewarganegaraan
            if (!fields.kewarganegaraan && (/KEWARGANEGARAAN|\bWNI\b|\bWNA\b/.test(u))) {
                if (/\bWNA\b/.test(u)) fields.kewarganegaraan = 'WNA';
                else if (/\bWNI\b/.test(u)) fields.kewarganegaraan = 'WNI';
                if (fields.kewarganegaraan) fieldConfidence.kewarganegaraan = rows[i].conf;
                rowIndices.kewarganegaraan = i;
                continue;
            }

            // Berlaku Hingga (mark index so it's never mistaken for another field)
            if (/BERLAKU|SEUMUR\s+HIDUP/.test(u)) {
                rowIndices.berlaku = i;
                continue;
            }

            // Pekerjaan (explicit label or common Indonesian KTP occupations)
            if (!fields.pekerjaan && (/PEKERJAAN|PEKERJA|WIRASWASTA|KARYAWAN|PELAJAR|MAHASISWA|MENGURUS\s+RUMAH|BURUH|PETANI|PEDAGANG|PNS|TNI|POLRI|GURU|PENSIUNAN|BELUM\s*\/?\s*TIDAK\s+BEKERJA/.test(u))) {
                let job = this._extractUppercaseValueFromRow(raw, /^(?:Pekerjaan|Pekerja\w*)/i)
                    .replace(/\b\d{2}[\-\/.]\d{2}[\-\/.]\d{4}\b/g, '') // strip right-side card issue date if merged
                    .replace(/[^A-Z\s\/.\-]/gi, '')
                    .trim()
                    .toUpperCase();
                if (job.length >= 3) {
                    fields.pekerjaan = job;
                    fieldConfidence.pekerjaan = rows[i].conf;
                    rowIndices.pekerjaan = i;
                    continue;
                }
            }

            // Nama (explicit label Nama / Narna)
            if (!fields.nama && (/^(?:N[A4O0]M[A4]|NARNA)\b/.test(u))) {
                let nm = this._extractUppercaseValueFromRow(raw, /^(?:Nama|Narna|N[a4o0]m[a4])/i)
                    .replace(/[^A-Za-z\s'.,\-]/g, '')
                    .trim()
                    .toUpperCase();
                if ((!nm || nm.length < 2) && rows[i + 1] && i + 1 !== rowIndices.lahir) {
                    nm = rows[i + 1].upper.replace(/[^A-Z\s'.,\-]/g, '').trim();
                }
                if (nm.length >= 2) {
                    fields.nama = nm;
                    fieldConfidence.nama = rows[i].conf;
                    rowIndices.nama = i;
                    continue;
                }
            }

            // Alamat (explicit label Alamat / Alarnat)
            if (!fields.alamat && (/^(?:[A4]L[A4]M[A4]T|ALARNAT)\b/.test(u))) {
                const al = this._extractUppercaseValueFromRow(raw, /^(?:Alamat|Alarnat|[A4]l[a4]m[a4]t)/i)
                    .replace(/^[:ï¼š\-.\s]+/, '')
                    .trim()
                    .toUpperCase();
                if (al.length >= 2) {
                    fields.alamat = al;
                    fieldConfidence.alamat = rows[i].conf;
                    rowIndices.alamat = i;
                    continue;
                }
            }
        }

        // 3. Positional Topology Recovery for partially faded KTP labels (never invents text; only uses real unclaimed ALL-CAPS rows)
        const claimedRows = new Set(Object.values(rowIndices));

        // 3a. Nama sits strictly between NIK row and Tempat/Tgl Lahir row on every Indonesian KTP
        if (!fields.nama && rowIndices.nik !== undefined) {
            const upperBound = rowIndices.lahir !== undefined ? rowIndices.lahir : Math.min(rows.length, rowIndices.nik + 3);
            for (let i = rowIndices.nik + 1; i < upperBound; i++) {
                if (claimedRows.has(i)) continue;
                const cand = this._extractUppercaseValueFromRow(rows[i].raw, /^(?:Nama|Narna|Na\w?)/i)
                    .replace(/[^A-Za-z\s'.,\-]/g, '')
                    .trim()
                    .toUpperCase();
                if (cand.length >= 3 && /^[A-Z][A-Z\s'.,\-]+$/.test(cand) && !/PROVINSI|KABUPATEN|KOTA|LAHIR|KELAMIN/.test(cand)) {
                    fields.nama = cand;
                    fieldConfidence.nama = +(rows[i].conf * 0.92).toFixed(3);
                    rowIndices.nama = i;
                    claimedRows.add(i);
                    break;
                }
            }
        }

        // 3b. Alamat sits strictly between Jenis Kelamin row and RT/RW (or Kel/Desa) row
        if (!fields.alamat) {
            const afterJk = rowIndices.jk !== undefined ? rowIndices.jk + 1 : (rowIndices.lahir !== undefined ? rowIndices.lahir + 2 : -1);
            const beforeRt = rowIndices.rt_rw !== undefined ? rowIndices.rt_rw : (rowIndices.kel_desa !== undefined ? rowIndices.kel_desa : -1);
            if (afterJk >= 0 && beforeRt > afterJk && beforeRt - afterJk <= 2) {
                for (let i = afterJk; i < beforeRt; i++) {
                    if (claimedRows.has(i)) continue;
                    const cand = this._extractUppercaseValueFromRow(rows[i].raw, /^(?:Alamat|Alarnat|A\w{1,5}t)/i)
                        .replace(/^[:ï¼š\-.\s]+/, '')
                        .trim()
                        .toUpperCase();
                    if (cand.length >= 3) {
                        fields.alamat = cand;
                        fieldConfidence.alamat = +(rows[i].conf * 0.92).toFixed(3);
                        rowIndices.alamat = i;
                        claimedRows.add(i);
                        break;
                    }
                }
            }
        }

        // 3c. Kecamatan sits strictly between Kel/Desa row and Agama row
        if (!fields.kecamatan && rowIndices.kel_desa !== undefined && rowIndices.agama !== undefined && rowIndices.agama - rowIndices.kel_desa === 2) {
            const mid = rowIndices.kel_desa + 1;
            if (!claimedRows.has(mid)) {
                const cand = this._extractUppercaseValueFromRow(rows[mid].raw, /^(?:Kecamatan|Kecarnatan|Kec\w*)/i)
                    .replace(/[^A-Za-z0-9\s.\-']/g, '')
                    .trim()
                    .toUpperCase();
                if (cand.length >= 3) {
                    fields.kecamatan = cand;
                    fieldConfidence.kecamatan = +(rows[mid].conf * 0.92).toFixed(3);
                    rowIndices.kecamatan = mid;
                    claimedRows.add(mid);
                }
            }
        }

        // 3d. Pekerjaan sits strictly between Status Perkawinan row and Kewarganegaraan row
        if (!fields.pekerjaan && rowIndices.status_perkawinan !== undefined && rowIndices.kewarganegaraan !== undefined && rowIndices.kewarganegaraan - rowIndices.status_perkawinan === 2) {
            const mid = rowIndices.status_perkawinan + 1;
            if (!claimedRows.has(mid)) {
                const cand = this._extractUppercaseValueFromRow(rows[mid].raw, /^(?:Pekerjaan|P\w{4,9}n)/i)
                    .replace(/\b\d{2}[\-\/.]\d{2}[\-\/.]\d{4}\b/g, '')
                    .replace(/[^A-Z\s\/.\-]/gi, '')
                    .trim()
                    .toUpperCase();
                if (cand.length >= 3) {
                    fields.pekerjaan = cand;
                    fieldConfidence.pekerjaan = +(rows[mid].conf * 0.92).toFixed(3);
                    rowIndices.pekerjaan = mid;
                    claimedRows.add(mid);
                }
            }
        }

        // 4. Cross-validate gender & birth date with NIK (never overwrites readable values silently; flags ambiguity if mismatch)
        const ambiguousFields = [];
        if (!fields.nik || !nikValidation.valid) {
            ambiguousFields.push('nik');
        } else if (!nikValidation.structureValid) {
            ambiguousFields.push('nik');
        }

        if (!fields.nama || fields.nama.length < 3 || (fieldConfidence.nama && fieldConfidence.nama < 0.65)) {
            ambiguousFields.push('nama');
        }

        if (fields.tanggal_lahir && nikValidation.valid && nikValidation.inferredDay && nikValidation.inferredMonth) {
            const [dStr, mStr] = fields.tanggal_lahir.split('-');
            if (dStr !== nikValidation.inferredDay || mStr !== nikValidation.inferredMonth) {
                ambiguousFields.push('tanggal_lahir');
            }
        }

        if (fields.jenis_kelamin && nikValidation.valid && nikValidation.inferredGender) {
            if (fields.jenis_kelamin !== nikValidation.inferredGender) {
                ambiguousFields.push('jenis_kelamin');
            }
        }

        if (!fields.alamat && !fields.kel_desa) {
            ambiguousFields.push('alamat');
        }

        // Compose clean full address for customer registration form (#address)
        const addrParts = [];
        if (fields.alamat) addrParts.push(this.toTitleCase(fields.alamat));
        if (fields.rt_rw) addrParts.push(`RT/RW ${fields.rt_rw}`);
        if (fields.kel_desa) addrParts.push(`Desa/Kel. ${this.toTitleCase(fields.kel_desa)}`);
        if (fields.kecamatan) addrParts.push(`Kec. ${this.toTitleCase(fields.kecamatan)}`);
        if (fields.kabupaten_kota) addrParts.push(this.toTitleCase(fields.kabupaten_kota));
        const alamatLengkap = addrParts.join(', ');

        const namaFormatted = fields.nama ? this.toTitleCase(fields.nama) : '';

        // Overall confidence across core registration fields + detected fields
        const confValues = Object.values(fieldConfidence);
        const avgConf = confValues.length > 0
            ? +(confValues.reduce((a, b) => a + b, 0) / confValues.length).toFixed(3)
            : 0;

        const extractedCount = [
            fields.nik, fields.nama, fields.tempat_lahir, fields.tanggal_lahir,
            fields.jenis_kelamin, fields.golongan_darah, fields.alamat, fields.rt_rw,
            fields.kel_desa, fields.kecamatan, fields.agama, fields.status_perkawinan,
            fields.pekerjaan, fields.kewarganegaraan
        ].filter(Boolean).length;

        const coreComplete = Boolean(
            fields.nik &&
            nikValidation.valid &&
            fields.nama &&
            fields.nama.length >= 3 &&
            (fields.alamat || fields.kel_desa) &&
            avgConf >= 0.68
        );

        return {
            // Backward-compatible top-level keys expected by existing callers
            nik: String(fields.nik || ''), // STRICTLY string
            nama: namaFormatted,
            alamat: alamatLengkap || (fields.alamat ? this.toTitleCase(fields.alamat) : ''),
            // Rich 14-field Indonesian KTP breakdown
            fields: {
                nik: String(fields.nik || ''),
                nama: namaFormatted,
                nama_raw: fields.nama,
                tempat_lahir: fields.tempat_lahir ? this.toTitleCase(fields.tempat_lahir) : '',
                tanggal_lahir: fields.tanggal_lahir,
                jenis_kelamin: fields.jenis_kelamin,
                golongan_darah: fields.golongan_darah,
                alamat: fields.alamat ? this.toTitleCase(fields.alamat) : '',
                rt_rw: fields.rt_rw,
                kel_desa: fields.kel_desa ? this.toTitleCase(fields.kel_desa) : '',
                kecamatan: fields.kecamatan ? this.toTitleCase(fields.kecamatan) : '',
                kabupaten_kota: fields.kabupaten_kota ? this.toTitleCase(fields.kabupaten_kota) : '',
                provinsi: fields.provinsi ? this.toTitleCase(fields.provinsi) : '',
                agama: fields.agama,
                status_perkawinan: fields.status_perkawinan,
                pekerjaan: fields.pekerjaan ? this.toTitleCase(fields.pekerjaan) : '',
                kewarganegaraan: fields.kewarganegaraan,
                alamat_lengkap: alamatLengkap
            },
            validation: {
                nikValid: nikValidation.valid,
                nikStructureValid: Boolean(nikValidation.structureValid),
                nikNote: nikValidation.reason,
                tanggalLahirValid: Boolean(fields.tanggal_lahir),
                jenisKelaminValid: fields.jenis_kelamin === 'LAKI-LAKI' || fields.jenis_kelamin === 'PEREMPUAN',
                coreComplete,
                extractedFieldCount: extractedCount,
                ambiguousFields: Array.from(new Set(ambiguousFields)),
                fieldConfidence,
                overallConfidence: avgConf
            }
        };
    }

    /**
     * Backward-compatible wrapper for parseKTPText(text).
     */
    parseKTPText(text) {
        return this.parseIndonesianKTP({ text });
    }

    /**
     * Optional Gemini Flash fallback ONLY for missing/ambiguous fields (Section 2.C, 6, 8).
     * Never overwrites valid local fields; sends privacy-masked cropped KTP; respects rate-limit cooldown.
     */
    async scanWithGemini(filePathOrBuffer, region = null, decodedCtx = null) {
        if (Date.now() < this.geminiCooldownUntil) {
            return { rateLimited: true, cooldownRemainingSec: Math.ceil((this.geminiCooldownUntil - Date.now()) / 1000) };
        }

        const { getSetting } = require('../config/settingsManager');
        const geminiKey = getSetting('bot_ai.gemini_key') || process.env.GEMINI_API_KEY;
        if (!geminiKey) return null;

        try {
            const { GoogleGenerativeAI } = require('@google/generative-ai');
            const genAI = new GoogleGenerativeAI(geminiKey);
            const model = genAI.getGenerativeModel({ model: 'gemini-flash-latest' });

            const rawBuf = Buffer.isBuffer(filePathOrBuffer) ? filePathOrBuffer : fs.readFileSync(filePathOrBuffer);
            const safeImageBuffer = await this.buildPrivacySafeFallbackBuffer(rawBuf, region, decodedCtx);

            const imagePart = {
                inlineData: {
                    data: safeImageBuffer.toString('base64'),
                    mimeType: 'image/jpeg'
                }
            };

            const prompt = `Extract legible text from this Indonesian KTP card into strict JSON.
CRITICAL RULES:
1. NEVER guess, invent, or autocomplete unreadable digits or characters. Use "" if a field is blurry or unreadable.
2. Keep "nik" strictly as a 16-digit string if all 16 digits are clearly visible, otherwise "".
3. Return ONLY raw JSON without markdown:
{
  "nik": "",
  "nama": "",
  "tempat_lahir": "",
  "tanggal_lahir": "DD-MM-YYYY or empty",
  "jenis_kelamin": "LAKI-LAKI or PEREMPUAN or empty",
  "golongan_darah": "",
  "alamat": "",
  "rt_rw": "",
  "kel_desa": "",
  "kecamatan": "",
  "agama": "",
  "status_perkawinan": "",
  "pekerjaan": "",
  "kewarganegaraan": ""
}`;

            const result = await model.generateContent([prompt, imagePart]);
            const response = await result.response;
            const text = response.text();
            const jsonMatch = text.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
                return { data: JSON.parse(jsonMatch[0]), rateLimited: false };
            }
        } catch (err) {
            const msg = String(err?.message || err || '');
            this.lastGeminiError = msg;
            if (/429|quota|rate[\s_-]?limit|too many requests|resource_exhausted/i.test(msg)) {
                this.geminiCooldownUntil = Date.now() + GEMINI_RATE_LIMIT_COOLDOWN_MS;
                logger.warn(`[OCR] Gemini rate limit detected; activating ${GEMINI_RATE_LIMIT_COOLDOWN_MS / 1000}s local-only cooldown.`);
                return { rateLimited: true, error: 'Gemini terkena batas kuota/rate limit' };
            }
            logger.warn(`[OCR] Optional Gemini fallback failed: ${msg}`);
        }
        return null;
    }

    /**
     * Merge optional fallback fields WITHOUT overwriting valid local OCR fields (Section 10).
     */
    _mergeFallbackFields(localResult, geminiFields) {
        if (!geminiFields || typeof geminiFields !== 'object') return localResult;

        const merged = JSON.parse(JSON.stringify(localResult));
        const f = merged.fields;

        // Only fill NIK if local NIK was invalid AND Gemini returned a valid 16-digit NIK
        if (!merged.validation.nikValid && geminiFields.nik) {
            const nv = this.validateNikStructure(String(geminiFields.nik).replace(/\D/g, ''));
            if (nv.valid) {
                f.nik = String(geminiFields.nik).replace(/\D/g, '');
                merged.nik = f.nik;
                merged.validation.nikValid = true;
                merged.validation.nikStructureValid = Boolean(nv.structureValid);
                merged.validation.ambiguousFields = merged.validation.ambiguousFields.filter(k => k !== 'nik');
            }
        }

        const textFieldMap = [
            ['nama', v => this.toTitleCase(v)],
            ['tempat_lahir', v => this.toTitleCase(v)],
            ['alamat', v => this.toTitleCase(v)],
            ['rt_rw', v => String(v).trim()],
            ['kel_desa', v => this.toTitleCase(v)],
            ['kecamatan', v => this.toTitleCase(v)],
            ['agama', v => String(v).trim().toUpperCase()],
            ['status_perkawinan', v => String(v).trim().toUpperCase()],
            ['pekerjaan', v => this.toTitleCase(v)],
            ['kewarganegaraan', v => String(v).trim().toUpperCase()],
            ['golongan_darah', v => String(v).trim().toUpperCase()]
        ];

        for (const [key, fmt] of textFieldMap) {
            if (!f[key] && geminiFields[key] && String(geminiFields[key]).trim().length > 0) {
                f[key] = fmt(geminiFields[key]);
                merged.validation.ambiguousFields = merged.validation.ambiguousFields.filter(k => k !== key);
            }
        }

        if (!f.tanggal_lahir && geminiFields.tanggal_lahir) {
            const dv = this.validateDateDDMMYYYY(geminiFields.tanggal_lahir);
            if (dv.valid) {
                f.tanggal_lahir = dv.normalized;
                merged.validation.tanggalLahirValid = true;
            }
        }

        if (!f.jenis_kelamin && geminiFields.jenis_kelamin) {
            const jkUp = String(geminiFields.jenis_kelamin).toUpperCase();
            if (jkUp === 'LAKI-LAKI' || jkUp === 'PEREMPUAN') {
                f.jenis_kelamin = jkUp;
                merged.validation.jenisKelaminValid = true;
            }
        }

        // Recompute top-level registration fields
        merged.nama = f.nama || merged.nama;
        const addrParts = [];
        if (f.alamat) addrParts.push(f.alamat);
        if (f.rt_rw) addrParts.push(`RT/RW ${f.rt_rw}`);
        if (f.kel_desa) addrParts.push(`Desa/Kel. ${f.kel_desa}`);
        if (f.kecamatan) addrParts.push(`Kec. ${f.kecamatan}`);
        if (f.kabupaten_kota) addrParts.push(f.kabupaten_kota);
        if (addrParts.length > 0) {
            f.alamat_lengkap = addrParts.join(', ');
            merged.alamat = f.alamat_lengkap;
        }

        return merged;
    }

    /**
     * Primary KTP OCR Pipeline:
     * 1. SHA-256 cache check (unless forceRescan)
     * 2. Smart KTP region & orientation preprocessing
     * 3. Local-first OCR (PaddleOCR Mobile ONNX + Persistent Tesseract 5 Worker)
     * 4. 14-field Indonesian KTP parsing & validation
     * 5. Optional privacy-safe Gemini fallback ONLY when local result is incomplete/ambiguous
     */
    async scanKTP(filePath, options = {}) {
        const totalStart = performance.now();
        const forceRescan = Boolean(options.forceRescan);
        const preferredLocal = options.preferredLocal || 'auto'; // 'auto' | 'tesseract' | 'paddle'
        const allowGeminiFallback = options.allowGeminiFallback === true;

        try {
            const inputBuffer = fs.readFileSync(filePath);
            const fileHash = crypto.createHash('sha256').update(inputBuffer).digest('hex');

            // 1. Return deduplicated cached result if exact same image was already scanned
            if (!forceRescan && this.resultCache.has(fileHash)) {
                const cached = this.resultCache.get(fileHash);
                if (Date.now() - cached.timestamp < CACHE_TTL_MS) {
                    logger.info(`[OCR] Returning cached local OCR result (hash=${fileHash.slice(0, 10)}, nik=${maskNik(cached.result.nik)})`);
                    return {
                        ...cached.result,
                        fromCache: true,
                        timings: {
                            ...cached.result.timings,
                            totalMs: Math.round(performance.now() - totalStart)
                        }
                    };
                }
                this.resultCache.delete(fileHash);
            }

            // 2. Decode image ONCE in pure Node.js when Sharp is absent (~15ms via jpeg-js / pure-Node PNG), then detect KTP region
            const tReg0 = performance.now();
            let decodedCtx = null;
            if (!sharp) {
                try {
                    decodedCtx = await decodeImageBufferToRgba(inputBuffer, { maxWidth: 1280 });
                } catch (_) {
                    decodedCtx = null;
                }
            }
            const region = await this.detectKtpRegion(inputBuffer, decodedCtx);
            const regionMs = Math.round(performance.now() - tReg0);

            // 3. Execute Local-First PaddleOCR Mobile Primary Pipeline:
            //    - Primary: PaddleOCR v4 Mobile (Native ONNX or WebAssembly ONNX â€” Sharp-free, ~1.1-2.5s, ~94% accuracy!)
            //    - Micro-assist: Focused 200ms Tesseract 5 NIK strip check ONLY if NIK digits need disambiguation
            //    - Fallback: Persistent Tesseract 5 full-page ONLY if PaddleOCR is unavailable or returned < 2 fields
            let result = null;
            const canUsePaddle = Boolean(HAS_PADDLE_PACKAGE && !this.paddleDisabledReason);

            if (preferredLocal !== 'tesseract' && canUsePaddle) {
                try {
                    result = await this.scanWithPaddleMobile(inputBuffer, region, decodedCtx);
                } catch (paddleErr) {
                    logger.warn(`[OCR] PaddleOCR Mobile error, falling back to Persistent Tesseract 5: ${paddleErr.message}`);
                    result = null;
                }

                if (result && !result.validation.nikValid) {
                    const nikStrip = await this.verifyNikStripWithTesseract(inputBuffer, region, decodedCtx);
                    if (nikStrip && nikStrip.valid) {
                        const hadNik = Boolean(result.fields.nik);
                        result.nik = nikStrip.nik;
                        result.fields.nik = nikStrip.nik;
                        result.validation.nikValid = true;
                        result.validation.nikStructureValid = Boolean(nikStrip.structureValid);
                        result.validation.ambiguousFields = result.validation.ambiguousFields.filter(f => f !== 'nik');
                        if (!hadNik) result.validation.extractedFieldCount += 1;
                        result.validation.coreComplete = Boolean(
                            result.validation.nikValid &&
                            result.fields.nama &&
                            result.fields.nama.length >= 3 &&
                            (result.fields.alamat || result.fields.kel_desa)
                        );
                        result.engineUsed = 'local-hybrid-paddle-tesseract';
                        result.engineLabel = 'PaddleOCR Mobile + Tesseract 5 (Lokal)';
                    }
                }

                if (!result || (result.validation.extractedFieldCount < 2 && !result.validation.nikValid)) {
                    const tessBackup = await this.scanWithPersistentTesseract(inputBuffer, region, decodedCtx);
                    if (!result || tessBackup.validation.extractedFieldCount > result.validation.extractedFieldCount) {
                        result = tessBackup;
                    }
                }
            } else {
                result = await this.scanWithPersistentTesseract(inputBuffer, region, decodedCtx);
            }

            result.timings.regionDetectMs = regionMs;
            result.fallbackUsed = false;
            result.fallbackStatus = 'not_needed';

            // 4. Intelligent Optional Fallback (ONLY if local OCR is incomplete on core fields, bounded by 8.5s timeout so Nginx never hits 504!)
            const needsAssist = !result.validation.coreComplete;
            if (needsAssist && allowGeminiFallback) {
                const tGem0 = performance.now();
                const gemRes = await Promise.race([
                    this.scanWithGemini(inputBuffer, region, decodedCtx),
                    new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 8500))
                ]);
                const gemMs = Math.round(performance.now() - tGem0);
                result.timings.fallbackMs = gemMs;

                if (gemRes && gemRes.timedOut) {
                    result.fallbackStatus = 'timeout_skipped';
                } else if (gemRes && gemRes.rateLimited) {
                    result.fallbackStatus = 'rate_limited';
                    result.warning = 'Sebagian field kurang jelas pada foto KTP (AI cadangan sedang terkena batas kuota). Silakan periksa field yang ditandai.';
                } else if (gemRes && gemRes.data) {
                    result = this._mergeFallbackFields(result, gemRes.data);
                    result.fallbackUsed = true;
                    result.fallbackStatus = 'assisted';
                    result.engineUsed = `${result.engineUsed}+gemini-assist`;
                    result.engineLabel = 'OCR Lokal + Bantuan Gemini';
                } else {
                    // Optional legacy Google Vision fallback if configured
                    const visionClient = await this.initVisionClient();
                    if (visionClient) {
                        try {
                            const [vRes] = await visionClient.textDetection(inputBuffer);
                            const vText = vRes?.fullTextAnnotation?.text || '';
                            if (vText) {
                                const vParsed = this.parseIndonesianKTP({ text: vText });
                                result = this._mergeFallbackFields(result, vParsed.fields);
                                result.fallbackUsed = true;
                                result.fallbackStatus = 'vision_assisted';
                                result.engineLabel = 'OCR Lokal + Google Vision';
                            }
                        } catch (_) {}
                    }
                }
            }

            result.timings.totalMs = Math.round(performance.now() - totalStart);
            result.fromCache = false;

            if (!result.nik && !result.nama) {
                result.warning = result.warning || 'NIK atau Nama belum terbaca jelas. Pastikan foto KTP cukup terang, fokus, dan tidak tertutup pantulan cahaya.';
            } else if (result.validation.ambiguousFields.length > 0 && !result.warning) {
                result.warning = `Mohon periksa kembali field berikut: ${result.validation.ambiguousFields.join(', ').toUpperCase()}.`;
            }

            // Privacy-safe log (NEVER logs full NIK!)
            logger.info(
                `[OCR] KTP scan selesai via ${result.engineUsed} dalam ${result.timings.totalMs}ms ` +
                `[pre=${result.timings.preprocessMs ?? '-'} ocr=${result.timings.ocrMs ?? '-'} region=${result.timings.regionDetectMs ?? '-'}] ` +
                `(NIK=${maskNik(result.nik)}, fields=${result.validation.extractedFieldCount}/14, conf=${Math.round((result.validation.overallConfidence || 0) * 100)}%)`
            );

            // Cache valid/partial scan results in bounded LRU map
            if (result.nik || result.nama) {
                if (this.resultCache.size >= CACHE_MAX_ENTRIES) {
                    const oldestKey = this.resultCache.keys().next().value;
                    this.resultCache.delete(oldestKey);
                }
                this.resultCache.set(fileHash, { timestamp: Date.now(), result });
            }

            return result;
        } catch (error) {
            logger.error(`[OCR] Critical Scan Error: ${error.message}`);
            return {
                nik: '',
                nama: '',
                alamat: '',
                fields: {},
                validation: { nikValid: false, ambiguousFields: ['nik', 'nama', 'alamat'], overallConfidence: 0, extractedFieldCount: 0 },
                engineUsed: 'error',
                engineLabel: 'Gagal Memproses',
                error: error.message,
                timings: { totalMs: Math.round(performance.now() - totalStart) }
            };
        }
    }
}

const ocrServiceInstance = new OCRService();
for (const sig of ['SIGINT', 'SIGTERM', 'exit']) {
    process.once(sig, () => { try { ocrServiceInstance.shutdownPaddleWorker(); } catch (_) {} });
}
module.exports = ocrServiceInstance;
