const svc = require('../services/ocrService');
(async () => {
    const t0 = Date.now();
    await svc.warmup();
    const s = svc.getEngineStatus();
    console.log(JSON.stringify({ ...s, warmupMs: Date.now() - t0 }, null, 2));
    await svc.shutdownPaddleWorker();
    setTimeout(() => process.exit(s.paddleReady ? 0 : 1), 500);
})();
