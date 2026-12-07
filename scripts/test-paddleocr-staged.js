const fs = require('fs'), path = require('path');
const svc = require('../services/ocrService');
const dir = path.join(__dirname, '..', 'private_uploads', 'ktp');
const f = fs.existsSync(dir) ? fs.readdirSync(dir).filter(x => /\.(jpe?g|png)$/i.test(x))[0] : null;
let fail = 0; const ok = (n, c) => { console.log((c ? 'PASS ' : 'FAIL ') + n); if (!c) fail++; };
(async () => {
  // T1/T2 race: scan concurrently with warmup must not throw "not connected"
  const warm = svc.warmup();
  ok('T2 state STARTING/READY during warmup', ['STARTING','READY'].includes(svc.paddleState));
  if (!f) { console.log('no sample KTP'); process.exit(1); }
  const img = path.join(dir, f);
  const r1 = await svc.scanKTP(img, { forceRescan: true });
  await warm;
  ok('T3 scan returns NIK 16 digits (' + r1.engineUsed + ')', /^\d{16}$/.test(r1.nik || ''));
  ok('T3 no external AI used', !/gemini/i.test(r1.engineUsed || ''));
  // T4 kill worker, expect auto reconnect
  svc.paddleChild.kill();
  await new Promise(r => setTimeout(r, 300));
  const r2 = await svc.scanKTP(img, { forceRescan: true });
  ok('T4 scan after kill succeeds (' + r2.engineUsed + ')', /^\d{16}$/.test(r2.nik || ''));
  await svc.warmup();
  ok('T4 worker back to READY', svc.paddleState === 'READY');
  // T5 shutdown
  await svc.shutdownPaddleWorker();
  await new Promise(r => setTimeout(r, 800));
  ok('T5 stopped', svc.paddleState === 'STOPPED' && !svc.paddleChild);
  console.log(fail ? 'FAILED' : 'ALL PASS');
  setTimeout(() => process.exit(fail ? 1 : 0), 300);
})();
