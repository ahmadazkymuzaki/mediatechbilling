/**
 * Isolated Child Process Worker for `@gutenye/ocr-node` (PaddleOCR Mobile ONNX Runtime).
 *
 * Why isolated via `child_process.fork()`?
 * On virtualized Linux KVM/QEMU VPS CPUs that lack `AVX2` / `x86_64-v2` instructions,
 * loading or running `onnxruntime-node` C++ native bindings triggers an OS-level `SIGILL`
 * (Illegal Instruction) or `SIGSEGV`. Running inside a dedicated child process guarantees
 * that if the host CPU does not support ONNX native instructions, ONLY this child exits
 * while the main Express server stays 100% online and falls back cleanly to Tesseract 5!
 */
let enginePromise = null;

async function getEngine() {
    if (enginePromise) return enginePromise;
    enginePromise = (async () => {
        const mod = require('@gutenye/ocr-node');
        const PaddleOcr = mod.default || mod;
        return PaddleOcr.create();
    })();
    return enginePromise;
}

process.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const { id, type, imagePath } = msg;

    try {
        if (type === 'init') {
            const t0 = Date.now();
            await getEngine();
            if (process.send) {
                process.send({ id, ok: true, initMs: Date.now() - t0 });
            }
            return;
        }

        if (type === 'detect') {
            const engine = await getEngine();
            const rawRes = await engine.detect(imagePath);
            const boxes = Array.isArray(rawRes) ? rawRes : (rawRes?.texts || []);
            if (process.send) {
                process.send({ id, ok: true, boxes });
            }
        }
    } catch (err) {
        if (process.send) {
            process.send({ id, ok: false, error: err?.message || String(err) });
        }
    }
});
