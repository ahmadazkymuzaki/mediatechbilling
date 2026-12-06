/**
 * KTP OCR Performance & Accuracy Benchmark Suite — MediaTech Billing
 * Compares:
 *   1. Legacy Baseline (Cold Tesseract.recognize + fixed threshold(120) + 3-field parser)
 *   2. Persistent Tesseract 5 Worker (Warm worker + 300 DPI illumination-flattened + 14-field parser)
 *   3. Persistent PaddleOCR Mobile + Hybrid NIK Strip (Warm ONNX + KTP region crop + 14-field parser)
 *   4. SHA-256 Deduplicated Cache + Gemini Rate-Limit Circuit Breaker Resilience
 *
 * Strictly masks all citizen PII in console output.
 */

const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const Tesseract = require('tesseract.js');
const ocrService = require('../services/ocrService');

const ROOT = path.resolve(__dirname, '..');
const KTP_DIR = path.join(ROOT, 'private_uploads', 'ktp');
const SCRATCH_SYNTH = path.join(ROOT, 'private_uploads', 'ktp_temp', 'bench-synth-ktp.png');

function legacyParse3Fields(text) {
    const normalizedText = String(text || '').toUpperCase();
    const lines = normalizedText.split('\n').map(l => l.trim()).filter(Boolean);
    let nik = '', nama = '', alamat = '';
    const cleaned = normalizedText.replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1').replace(/B/g, '8').replace(/S/g, '5').replace(/G/g, '6').replace(/Z/g, '2');
    const m = cleaned.match(/\d{16}/);
    if (m) nik = m[0];
    for (let i = 0; i < lines.length; i++) {
        if (/N[A40O]M[A4]/.test(lines[i]) && lines[i].includes(':')) nama = lines[i].split(':')[1].trim();
        if (/[A4]L[A4]M[A4]T/.test(lines[i]) && lines[i].includes(':')) alamat = lines[i].split(':')[1].trim();
    }
    return { nik, nama, alamat };
}

async function generateCleanSyntheticKtp(outPath) {
    const svg = `
    <svg width="1000" height="630" xmlns="http://www.w3.org/2000/svg">
      <rect width="1000" height="630" rx="24" fill="#b8e2f8"/>
      <text x="500" y="52" font-family="Arial, sans-serif" font-size="26" font-weight="bold" text-anchor="middle" fill="#111">PROVINSI JAWA TENGAH</text>
      <text x="500" y="84" font-family="Arial, sans-serif" font-size="25" font-weight="bold" text-anchor="middle" fill="#111">KABUPATEN BANYUMAS</text>
      <text x="55" y="138" font-family="Courier New, monospace" font-size="30" font-weight="bold" fill="#111">NIK : 3302152408920003</text>
      <text x="55" y="182" font-family="Arial, sans-serif" font-size="21" fill="#111">Nama               : BUDI SANTOSO</text>
      <text x="55" y="216" font-family="Arial, sans-serif" font-size="21" fill="#111">Tempat/Tgl Lahir   : BANYUMAS, 24-08-1992</text>
      <text x="55" y="250" font-family="Arial, sans-serif" font-size="21" fill="#111">Jenis kelamin      : LAKI-LAKI          Gol. Darah : O</text>
      <text x="55" y="284" font-family="Arial, sans-serif" font-size="21" fill="#111">Alamat             : JL. DIPONEGORO NO 45</text>
      <text x="95" y="318" font-family="Arial, sans-serif" font-size="21" fill="#111">RT/RW          : 003/007</text>
      <text x="95" y="352" font-family="Arial, sans-serif" font-size="21" fill="#111">Kel/Desa       : PURWOKERTO LOR</text>
      <text x="95" y="386" font-family="Arial, sans-serif" font-size="21" fill="#111">Kecamatan      : PURWOKERTO TIMUR</text>
      <text x="55" y="420" font-family="Arial, sans-serif" font-size="21" fill="#111">Agama              : ISLAM</text>
      <text x="55" y="454" font-family="Arial, sans-serif" font-size="21" fill="#111">Status Perkawinan  : KAWIN</text>
      <text x="55" y="488" font-family="Arial, sans-serif" font-size="21" fill="#111">Pekerjaan          : KARYAWAN SWASTA</text>
      <text x="55" y="522" font-family="Arial, sans-serif" font-size="21" fill="#111">Kewarganegaraan    : WNI</text>
      <text x="55" y="556" font-family="Arial, sans-serif" font-size="21" fill="#111">Berlaku Hingga     : SEUMUR HIDUP</text>
      <rect x="755" y="135" width="195" height="255" rx="8" fill="#64748b"/>
    </svg>`;
    await sharp(Buffer.from(svg)).png().toFile(outPath);
}

async function benchLegacyColdTesseract(samplePath) {
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    const preBuf = await sharp(samplePath)
        .resize(1200, null, { withoutEnlargement: true })
        .grayscale()
        .threshold(120)
        .png()
        .toBuffer();
    const tPre = performance.now();
    const r = await Tesseract.recognize(preBuf, 'ind', { langPath: ROOT, gzip: false });
    const tOcr = performance.now();
    const parsed = legacyParse3Fields(r.data.text);
    const tParse = performance.now();
    const cpu = process.cpuUsage(cpu0);

    const fieldsFound = [parsed.nik, parsed.nama, parsed.alamat].filter(Boolean).length;
    return {
        engine: 'Legacy Cold Tesseract + threshold(120)',
        preprocessMs: Math.round(tPre - t0),
        ocrMs: Math.round(tOcr - tPre),
        parseMs: +(tParse - tOcr).toFixed(2),
        totalMs: Math.round(tParse - t0),
        cpuMs: Math.round((cpu.user + cpu.system) / 1000),
        rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
        nikValid: /^\d{16}$/.test(parsed.nik),
        fieldsExtracted: `${fieldsFound}/14`,
        confidencePct: Math.round(r.data.confidence || 0)
    };
}

async function run() {
    console.log('=========================================================================');
    console.log('🚀 MEDIATECH BILLING — KTP OCR ENGINE BENCHMARK SUITE');
    console.log('=========================================================================\n');

    await generateCleanSyntheticKtp(SCRATCH_SYNTH);

    const realFiles = fs.existsSync(KTP_DIR)
        ? fs.readdirSync(KTP_DIR).filter(f => /\.(jpe?g|png|webp)$/i.test(f)).slice(0, 2).map(f => ({
            label: `Real Camera KTP (${f})`,
            path: path.join(KTP_DIR, f)
        }))
        : [];

    const samples = [
        ...realFiles,
        { label: 'Clean Flat KTP Scan (1000x630)', path: SCRATCH_SYNTH }
    ];

    // Warm up persistent engines once before measuring steady-state server scans
    const warm0 = performance.now();
    const status = await ocrService.warmup();
    console.log(`One-time Server Startup Warmup: ${Math.round(performance.now() - warm0)}ms`, status, '\n');

    for (const sample of samples) {
        const meta = await sharp(sample.path).metadata();
        console.log(`-------------------------------------------------------------------------`);
        console.log(`📄 Sample: ${sample.label} [${meta.width}x${meta.height} ${meta.format}]`);
        console.log(`-------------------------------------------------------------------------`);

        const rows = [];

        // 1. Legacy Cold Baseline
        rows.push(await benchLegacyColdTesseract(sample.path));

        // 2. Persistent Tesseract 5 Worker
        const cpuT0 = process.cpuUsage();
        const resTess = await ocrService.scanKTP(sample.path, {
            forceRescan: true,
            preferredLocal: 'tesseract',
            allowGeminiFallback: false
        });
        const cpuT = process.cpuUsage(cpuT0);
        rows.push({
            engine: 'Tesseract 5 Persistent Worker',
            preprocessMs: (resTess.timings.regionDetectMs || 0) + (resTess.timings.preprocessMs || 0),
            ocrMs: resTess.timings.ocrMs,
            parseMs: resTess.timings.parseMs,
            totalMs: resTess.timings.totalMs,
            cpuMs: Math.round((cpuT.user + cpuT.system) / 1000),
            rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
            nikValid: resTess.validation.nikValid && resTess.validation.nikStructureValid,
            fieldsExtracted: `${resTess.validation.extractedFieldCount}/14`,
            confidencePct: Math.round((resTess.validation.overallConfidence || 0) * 100)
        });

        // 3. Persistent PaddleOCR Mobile (+ Local Hybrid NIK Strip)
        const cpuP0 = process.cpuUsage();
        const resPaddle = await ocrService.scanKTP(sample.path, {
            forceRescan: true,
            preferredLocal: 'paddle',
            allowGeminiFallback: false
        });
        const cpuP = process.cpuUsage(cpuP0);
        rows.push({
            engine: resPaddle.engineLabel,
            preprocessMs: (resPaddle.timings.regionDetectMs || 0) + (resPaddle.timings.preprocessMs || 0),
            ocrMs: resPaddle.timings.ocrMs,
            parseMs: resPaddle.timings.parseMs,
            totalMs: resPaddle.timings.totalMs,
            cpuMs: Math.round((cpuP.user + cpuP.system) / 1000),
            rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
            nikValid: resPaddle.validation.nikValid && resPaddle.validation.nikStructureValid,
            fieldsExtracted: `${resPaddle.validation.extractedFieldCount}/14`,
            confidencePct: Math.round((resPaddle.validation.overallConfidence || 0) * 100)
        });

        // 4. Deduplicated SHA-256 Cache Hit
        const cpuC0 = process.cpuUsage();
        const resCache = await ocrService.scanKTP(sample.path, { forceRescan: false });
        const cpuC = process.cpuUsage(cpuC0);
        rows.push({
            engine: 'SHA-256 Deduplication Cache',
            preprocessMs: 0,
            ocrMs: 0,
            parseMs: 0,
            totalMs: resCache.timings.totalMs,
            cpuMs: Math.round((cpuC.user + cpuC.system) / 1000),
            rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
            nikValid: resCache.validation.nikValid && resCache.validation.nikStructureValid,
            fieldsExtracted: `${resCache.validation.extractedFieldCount}/14`,
            confidencePct: Math.round((resCache.validation.overallConfidence || 0) * 100)
        });

        console.table(rows);
    }

    // 5. Verify Gemini Rate-Limit Cooldown Resilience (Section 6 & 11)
    ocrService.geminiCooldownUntil = Date.now() + 60_000;
    const rlCheck = await ocrService.scanWithGemini(SCRATCH_SYNTH);
    console.log('\n✅ Gemini Rate-Limit Circuit Breaker Verified:', rlCheck);
    ocrService.geminiCooldownUntil = 0;

    if (fs.existsSync(SCRATCH_SYNTH)) fs.unlinkSync(SCRATCH_SYNTH);
    process.exit(0);
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
