/**
 * MediaTech Sharp-Free & AVX2-Safe Isolated PaddleOCR v4 Mobile Worker (`child_process.fork`).
 *
 * Why custom backend registration on `@gutenye/ocr-common` instead of `@gutenye/ocr-node`?
 * 1. `@gutenye/ocr-node` hardcodes `import sharp from 'sharp'` at module load time, causing
 *    PaddleOCR to fail immediately on Linux KVM VPS CPUs where prebuilt `sharp` cannot load!
 *    Here we register `PureImageRaw` powered by `utils/apkImageHelper.js` (`jpeg-js` + pure-Node PNG),
 *    so PaddleOCR v4 Mobile runs with ZERO dependency on `sharp`!
 * 2. Dual ONNX Runtime backend:
 *    - Tier 1 (`node`): `onnxruntime-node` native C++ CPU backend (~0.9-1.5s per KTP).
 *    - Tier 2 (`wasm`): `onnxruntime-web` pure WebAssembly backend (~1.8-3.0s per KTP, 100% immune
 *      to missing AVX2/x86_64-v2 instructions or glibc mismatches on any Linux VPS!).
 */
const fs = require('fs');
const {
    decodeImageBufferToRgba,
    resizeRgba,
    encodeRgbaToPng
} = require('../utils/apkImageHelper');

let sharp = null;
if (process.env.PADDLE_DISABLE_SHARP !== '1') {
    try {
        const loaded = require('sharp');
        if (typeof loaded === 'function') sharp = loaded;
    } catch (_) {
        sharp = null;
    }
}

let enginePromise = null;
let activeBackend = null;

async function createOnnxSessionAdapter(preferredMode) {
    const forceWasm = preferredMode === 'wasm' || process.env.PADDLE_ONNX_BACKEND === 'wasm';

    if (!forceWasm) {
        try {
            const ortNode = require('onnxruntime-node');
            if (ortNode && ortNode.InferenceSession) {
                activeBackend = 'onnxruntime-node';
                return {
                    backend: activeBackend,
                    InferenceSession: {
                        async create(modelPath, onnxOptions = {}) {
                            return ortNode.InferenceSession.create(modelPath, {
                                intraOpNumThreads: 2,
                                interOpNumThreads: 1,
                                ...onnxOptions
                            });
                        }
                    }
                };
            }
        } catch (_) {
            // Fall through to pure WebAssembly ONNX Runtime
        }
    }

    const ortWeb = require('onnxruntime-web');
    if (ortWeb.env && ortWeb.env.wasm) {
        ortWeb.env.wasm.numThreads = 1;
        ortWeb.env.wasm.proxy = false;
        try {
            const nodePath = require('path');
            ortWeb.env.wasm.wasmPaths = require('url').pathToFileURL(nodePath.dirname(require.resolve('onnxruntime-web')) + nodePath.sep).href;
        } catch (_) {}
    }
    try {
        ortWeb.env.logLevel = 'error';
    } catch (_) {}

    activeBackend = 'onnxruntime-web-wasm';
    return {
        backend: activeBackend,
        InferenceSession: {
            async create(modelPath, onnxOptions = {}) {
                const rawBuf = Buffer.isBuffer(modelPath)
                    ? modelPath
                    : await fs.promises.readFile(modelPath);
                const modelBytes = new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
                return ortWeb.InferenceSession.create(modelBytes, {
                    executionProviders: ['wasm'],
                    ...onnxOptions
                });
            }
        }
    };
}

async function getEngine() {
    if (enginePromise) return enginePromise;

    enginePromise = (async () => {
        const ocrCommon = await import('@gutenye/ocr-common');
        const splitMod = await import('@gutenye/ocr-common/splitIntoLineImages');
        const modelsMod = await import('@gutenye/ocr-models/node');

        const BaseOcr = ocrCommon.default || ocrCommon.Ocr;
        const { registerBackend, ImageRawBase, FileUtilsBase } = ocrCommon;
        const { splitIntoLineImages } = splitMod;
        const defaultModels = modelsMod.default || modelsMod;

        class PureFileUtils extends FileUtilsBase {
            static async read(filePath) {
                return fs.promises.readFile(filePath, 'utf8');
            }
        }

        class PureImageRaw extends ImageRawBase {
            static async open(target) {
                if (sharp) {
                    try {
                        const { data, info } = await sharp(target)
                            .rotate()
                            .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
                            .ensureAlpha(1)
                            .raw()
                            .toBuffer({ resolveWithObject: true });
                        return new PureImageRaw({
                            data,
                            width: info.width,
                            height: info.height
                        });
                    } catch (_) {
                        sharp = null;
                    }
                }

                const buf = Buffer.isBuffer(target)
                    ? target
                    : await fs.promises.readFile(target);
                const dec = await decodeImageBufferToRgba(buf, { maxWidth: 1024 });
                return new PureImageRaw({
                    data: dec.rgba,
                    width: dec.width,
                    height: dec.height
                });
            }

            constructor({ data, width, height }) {
                // Copy pixel buffer so Emscripten/OpenCV WASM heap views never mutate or detach
                const copy = new Uint8Array(width * height * 4);
                if (data && data.length >= copy.length) {
                    copy.set(data.subarray ? data.subarray(0, copy.length) : data.slice(0, copy.length));
                } else if (data) {
                    copy.set(data);
                }
                super({ data: copy, width, height });
            }

            async resize(size = {}) {
                let targetW = size.width ? Math.max(1, Math.round(size.width)) : 0;
                let targetH = size.height ? Math.max(1, Math.round(size.height)) : 0;

                if (!targetW && !targetH) return this;
                if (!targetW) {
                    targetW = Math.max(1, Math.round(this.width * (targetH / Math.max(1, this.height))));
                } else if (!targetH) {
                    targetH = Math.max(1, Math.round(this.height * (targetW / Math.max(1, this.width))));
                }

                if (targetW === this.width && targetH === this.height) {
                    return this;
                }

                const resized = resizeRgba(this.data, this.width, this.height, targetW, targetH, {
                    fit: 'contain'
                });
                this.data = resized;
                this.width = targetW;
                this.height = targetH;
                return this;
            }

            async write(outPath) {
                const png = encodeRgbaToPng(this.data, this.width, this.height);
                await fs.promises.writeFile(outPath, png);
            }

            async drawBox() {
                return this;
            }
        }

        const { InferenceSession } = await createOnnxSessionAdapter(process.env.PADDLE_ONNX_BACKEND);

        registerBackend({
            FileUtils: PureFileUtils,
            ImageRaw: PureImageRaw,
            InferenceSession,
            splitIntoLineImages,
            defaultModels
        });

        return BaseOcr.create();
    })();

    return enginePromise;
}

process.on('disconnect', () => process.exit(0));
process.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'shutdown') process.exit(0);
    const { id, type, imagePath } = msg;

    try {
        if (type === 'init') {
            const t0 = Date.now();
            await getEngine();
            if (process.send) {
                process.send({
                    id,
                    ok: true,
                    backend: activeBackend,
                    sharpUsed: Boolean(sharp),
                    initMs: Date.now() - t0
                });
            }
            return;
        }

        if (type === 'detect') {
            const engine = await getEngine();
            const rawRes = await engine.detect(imagePath);
            const boxes = Array.isArray(rawRes) ? rawRes : (rawRes?.texts || []);
            if (process.send) {
                process.send({
                    id,
                    ok: true,
                    backend: activeBackend,
                    boxes
                });
            }
        }
    } catch (err) {
        if (process.send) {
            process.send({
                id,
                ok: false,
                backend: activeBackend,
                error: err?.message || String(err)
            });
        }
    }
});
