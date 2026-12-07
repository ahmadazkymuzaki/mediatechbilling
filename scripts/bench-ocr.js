// usage: OCR_WORKER_MODE=node node scripts/bench-ocr.js ktp.jpeg   (3 scans, prints engine + timings)
const svc = require('../services/ocrService');
(async () => {
  const img = process.argv[2];
  if (!img) { console.log('usage: node scripts/bench-ocr.js <image>'); process.exit(1); }
  await svc.warmup();
  const st = svc.getEngineStatus();
  console.log('worker:', st.paddleState, st.paddleWorkerType, st.paddleBackend);
  for (let i = 1; i <= 3; i++) {
    const t0 = Date.now();
    const r = await svc.scanKTP(img, { forceRescan: true });
    console.log(`scan ${i}: ${Date.now() - t0}ms engine=${r.engineUsed} fields=${r.validation && r.validation.extractedFieldCount}/14 timings=${JSON.stringify(r.timings)}`);
  }
  await svc.shutdownPaddleWorker();
  setTimeout(() => process.exit(0), 300);
})();
