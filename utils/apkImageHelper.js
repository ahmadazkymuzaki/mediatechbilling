/**
 * MediaTech APK Builder — Cross-Platform Image Processor (Sharp + Pure-Node PNG + Java/CLI Fallback)
 *
 * Solves `Modul pengolah gambar (Sharp) tidak tersedia di server` on Linux VPS CPUs where
 * prebuilt libvips/sharp binaries fail to load (e.g. x86_64-v1 KVM without AVX2).
 *
 * Capabilities:
 *  1. Uses `sharp` when healthy on the host.
 *  2. Built-in pure Node.js PNG decoder + bilinear resizer + PNG encoder (`zlib` core only — zero native deps!).
 *  3. Automatic JPEG/WEBP -> PNG pre-conversion via Java `ImageIO` (JDK 17/21 headless), `ffmpeg`, or `convert` when `sharp` is unavailable.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFile } = require('child_process');

let sharp = null;
try {
    const loadedSharp = require('sharp');
    if (typeof loadedSharp === 'function') {
        sharp = loadedSharp;
    }
} catch (_) {
    sharp = null;
}

let jpegJs = null;
try {
    jpegJs = require('jpeg-js');
} catch (_) {
    jpegJs = null;
}

// =============================================================================
// IEEE 802.3 CRC32 TABLE (Required for valid PNG chunk encoding)
// =============================================================================
const CRC32_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        }
        tbl[n] = c >>> 0;
    }
    return tbl;
})();

function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) {
        c = CRC32_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
}

// =============================================================================
// MAGIC BYTE FORMAT DETECTION
// =============================================================================
function detectImageFormat(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
        buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
        buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A
    ) {
        return 'png';
    }
    // JPEG: FF D8 FF
    if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
        return 'jpeg';
    }
    // WEBP: RIFF .... WEBP
    if (
        buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
        buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
    ) {
        return 'webp';
    }
    return null;
}

// =============================================================================
// PURE NODE.JS PNG DECODER -> RGBA8 PIXELS (Supports Color Types 0, 2, 3, 4, 6)
// =============================================================================
function paethPredictor(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
}

function decodePngToRgba(buf) {
    if (detectImageFormat(buf) !== 'png') {
        throw new Error('Buffer bukan file PNG yang valid.');
    }

    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    let palette = null;
    let trns = null;
    const idatChunks = [];

    while (offset + 8 <= buf.length) {
        const length = buf.readUInt32BE(offset);
        const type = buf.toString('ascii', offset + 4, offset + 8);
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd + 4 > buf.length) break;

        const chunkData = buf.subarray(dataStart, dataEnd);
        if (type === 'IHDR') {
            width = chunkData.readUInt32BE(0);
            height = chunkData.readUInt32BE(4);
            bitDepth = chunkData[8];
            colorType = chunkData[9];
            interlace = chunkData[12];
        } else if (type === 'PLTE') {
            palette = chunkData;
        } else if (type === 'tRNS') {
            trns = chunkData;
        } else if (type === 'IDAT') {
            idatChunks.push(chunkData);
        } else if (type === 'IEND') {
            break;
        }

        offset = dataEnd + 4; // skip 4-byte CRC
    }

    if (!width || !height || idatChunks.length === 0) {
        throw new Error('Struktur PNG tidak lengkap (IHDR/IDAT kosong).');
    }
    if (width > 8192 || height > 8192) {
        throw new Error('Resolusi gambar PNG melebihi batas maksimum (8192x8192 px).');
    }
    if (interlace !== 0) {
        throw new Error('INTERLACED_PNG');
    }

    const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
    const samplesPerPixel = channelsByType[colorType];
    if (!samplesPerPixel) {
        throw new Error(`Tipe warna PNG (${colorType}) tidak didukung.`);
    }
    if (![1, 2, 4, 8, 16].includes(bitDepth)) {
        throw new Error(`Kedalaman bit PNG (${bitDepth}) tidak didukung.`);
    }

    const bitsPerPixel = samplesPerPixel * bitDepth;
    const bytesPerPixelFilter = Math.max(1, Math.ceil(bitsPerPixel / 8));
    const stride = Math.ceil((width * bitsPerPixel) / 8);
    const inflated = zlib.inflateSync(Buffer.concat(idatChunks));

    const expectedMin = height * (1 + stride);
    if (inflated.length < expectedMin) {
        throw new Error('Data piksel PNG terkompresi tidak lengkap atau rusak.');
    }

    const rawScanlines = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) {
        const srcRowOffset = y * (1 + stride);
        const filterType = inflated[srcRowOffset];
        const dstRowOffset = y * stride;
        const prevRowOffset = (y - 1) * stride;

        for (let i = 0; i < stride; i++) {
            const rawByte = inflated[srcRowOffset + 1 + i];
            const a = i >= bytesPerPixelFilter ? rawScanlines[dstRowOffset + i - bytesPerPixelFilter] : 0;
            const b = y > 0 ? rawScanlines[prevRowOffset + i] : 0;
            const c = (y > 0 && i >= bytesPerPixelFilter) ? rawScanlines[prevRowOffset + i - bytesPerPixelFilter] : 0;

            let recon = rawByte;
            if (filterType === 1) recon = (rawByte + a) & 0xFF;
            else if (filterType === 2) recon = (rawByte + b) & 0xFF;
            else if (filterType === 3) recon = (rawByte + ((a + b) >>> 1)) & 0xFF;
            else if (filterType === 4) recon = (rawByte + paethPredictor(a, b, c)) & 0xFF;
            else if (filterType !== 0) throw new Error(`Filter scanline PNG tidak dikenal: ${filterType}`);

            rawScanlines[dstRowOffset + i] = recon;
        }
    }

    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        const rowStart = y * stride;
        for (let x = 0; x < width; x++) {
            const outIdx = (y * width + x) * 4;

            if (colorType === 6) {
                if (bitDepth === 8) {
                    const p = rowStart + x * 4;
                    rgba[outIdx] = rawScanlines[p];
                    rgba[outIdx + 1] = rawScanlines[p + 1];
                    rgba[outIdx + 2] = rawScanlines[p + 2];
                    rgba[outIdx + 3] = rawScanlines[p + 3];
                } else {
                    const p = rowStart + x * 8;
                    rgba[outIdx] = rawScanlines[p];
                    rgba[outIdx + 1] = rawScanlines[p + 2];
                    rgba[outIdx + 2] = rawScanlines[p + 4];
                    rgba[outIdx + 3] = rawScanlines[p + 6];
                }
            } else if (colorType === 2) {
                const step = bitDepth === 16 ? 6 : 3;
                const chStep = bitDepth === 16 ? 2 : 1;
                const p = rowStart + x * step;
                const r = rawScanlines[p];
                const g = rawScanlines[p + chStep];
                const b = rawScanlines[p + chStep * 2];
                let a = 255;
                if (trns && trns.length >= 6) {
                    if (r === trns[1] && g === trns[3] && b === trns[5]) a = 0;
                }
                rgba[outIdx] = r;
                rgba[outIdx + 1] = g;
                rgba[outIdx + 2] = b;
                rgba[outIdx + 3] = a;
            } else if (colorType === 3) {
                if (!palette) throw new Error('PNG tipe palet tidak memiliki chunk PLTE.');
                let idx = 0;
                if (bitDepth === 8) {
                    idx = rawScanlines[rowStart + x];
                } else {
                    const pixelsPerByte = 8 / bitDepth;
                    const byteVal = rawScanlines[rowStart + Math.floor(x / pixelsPerByte)];
                    const shift = (pixelsPerByte - 1 - (x % pixelsPerByte)) * bitDepth;
                    const mask = (1 << bitDepth) - 1;
                    idx = (byteVal >>> shift) & mask;
                }
                const palOff = idx * 3;
                rgba[outIdx] = palette[palOff] || 0;
                rgba[outIdx + 1] = palette[palOff + 1] || 0;
                rgba[outIdx + 2] = palette[palOff + 2] || 0;
                rgba[outIdx + 3] = (trns && idx < trns.length) ? trns[idx] : 255;
            } else if (colorType === 4) {
                const step = bitDepth === 16 ? 4 : 2;
                const aOff = bitDepth === 16 ? 2 : 1;
                const p = rowStart + x * step;
                const lum = rawScanlines[p];
                rgba[outIdx] = lum;
                rgba[outIdx + 1] = lum;
                rgba[outIdx + 2] = lum;
                rgba[outIdx + 3] = rawScanlines[p + aOff];
            } else if (colorType === 0) {
                let lum = 0;
                if (bitDepth === 8) {
                    lum = rawScanlines[rowStart + x];
                } else if (bitDepth === 16) {
                    lum = rawScanlines[rowStart + x * 2];
                } else {
                    const pixelsPerByte = 8 / bitDepth;
                    const byteVal = rawScanlines[rowStart + Math.floor(x / pixelsPerByte)];
                    const shift = (pixelsPerByte - 1 - (x % pixelsPerByte)) * bitDepth;
                    const mask = (1 << bitDepth) - 1;
                    const rawVal = (byteVal >>> shift) & mask;
                    lum = Math.round((rawVal / mask) * 255);
                }
                let a = 255;
                if (trns && trns.length >= 2 && lum === trns[1]) a = 0;
                rgba[outIdx] = lum;
                rgba[outIdx + 1] = lum;
                rgba[outIdx + 2] = lum;
                rgba[outIdx + 3] = a;
            }
        }
    }

    return { width, height, rgba };
}

// =============================================================================
// BILINEAR / AREA-AVERAGED RGBA RESIZER (`contain` or `cover`, optional circle)
// =============================================================================
function resizeRgba(src, srcW, srcH, dstW, dstH, { fit = 'contain', roundMask = false } = {}) {
    const dst = new Uint8Array(dstW * dstH * 4);

    let drawW = dstW;
    let drawH = dstH;
    let offsetX = 0;
    let offsetY = 0;

    if (fit === 'contain') {
        const scale = Math.min(dstW / srcW, dstH / srcH);
        drawW = Math.max(1, Math.round(srcW * scale));
        drawH = Math.max(1, Math.round(srcH * scale));
        offsetX = Math.floor((dstW - drawW) / 2);
        offsetY = Math.floor((dstH - drawH) / 2);
    } else {
        // 'cover'
        const scale = Math.max(dstW / srcW, dstH / srcH);
        drawW = Math.max(1, Math.round(srcW * scale));
        drawH = Math.max(1, Math.round(srcH * scale));
        offsetX = Math.floor((dstW - drawW) / 2);
        offsetY = Math.floor((dstH - drawH) / 2);
    }

    const scaleX = srcW / drawW;
    const scaleY = srcH / drawH;

    // Area-box / bilinear hybrid prevents aliasing when downscaling 512px -> 48px icons!
    const boxHalfX = Math.max(0.5, scaleX * 0.5);
    const boxHalfY = Math.max(0.5, scaleY * 0.5);

    const cx = (dstW - 1) / 2;
    const cy = (dstH - 1) / 2;
    const radius = Math.min(dstW, dstH) / 2;

    for (let dy = 0; dy < dstH; dy++) {
        const relY = dy - offsetY;
        if (relY < 0 || relY >= drawH) continue;

        const centerSy = (relY + 0.5) * scaleY;
        const y0 = Math.max(0, Math.floor(centerSy - boxHalfY));
        const y1 = Math.min(srcH - 1, Math.ceil(centerSy + boxHalfY - 1e-6));

        for (let dx = 0; dx < dstW; dx++) {
            const relX = dx - offsetX;
            if (relX < 0 || relX >= drawW) continue;

            let maskAlpha = 1;
            if (roundMask) {
                const dist = Math.hypot(dx - cx, dy - cy);
                if (dist > radius) continue;
                if (dist > radius - 1) maskAlpha = Math.max(0, radius - dist);
            }

            const centerSx = (relX + 0.5) * scaleX;
            const x0 = Math.max(0, Math.floor(centerSx - boxHalfX));
            const x1 = Math.min(srcW - 1, Math.ceil(centerSx + boxHalfX - 1e-6));

            if (scaleX <= 1.05 && scaleY <= 1.05) {
                // Smooth bilinear upsampling
                const sx = Math.max(0, Math.min(srcW - 1, centerSx - 0.5));
                const sy = Math.max(0, Math.min(srcH - 1, centerSy - 0.5));
                const ix0 = Math.floor(sx);
                const iy0 = Math.floor(sy);
                const ix1 = Math.min(srcW - 1, ix0 + 1);
                const iy1 = Math.min(srcH - 1, iy0 + 1);
                const fx = sx - ix0;
                const fy = sy - iy0;

                const p00 = (iy0 * srcW + ix0) * 4;
                const p10 = (iy0 * srcW + ix1) * 4;
                const p01 = (iy1 * srcW + ix0) * 4;
                const p11 = (iy1 * srcW + ix1) * 4;

                const w00 = (1 - fx) * (1 - fy);
                const w10 = fx * (1 - fy);
                const w01 = (1 - fx) * fy;
                const w11 = fx * fy;

                const outIdx = (dy * dstW + dx) * 4;
                dst[outIdx] = Math.round(src[p00] * w00 + src[p10] * w10 + src[p01] * w01 + src[p11] * w11);
                dst[outIdx + 1] = Math.round(src[p00 + 1] * w00 + src[p10 + 1] * w10 + src[p01 + 1] * w01 + src[p11 + 1] * w11);
                dst[outIdx + 2] = Math.round(src[p00 + 2] * w00 + src[p10 + 2] * w10 + src[p01 + 2] * w01 + src[p11 + 2] * w11);
                dst[outIdx + 3] = Math.round((src[p00 + 3] * w00 + src[p10 + 3] * w10 + src[p01 + 3] * w01 + src[p11 + 3] * w11) * maskAlpha);
            } else {
                // Premultiplied-alpha box averaging for crisp downscaling
                let rSum = 0, gSum = 0, bSum = 0, aSum = 0, count = 0;
                for (let sy = y0; sy <= y1; sy++) {
                    for (let sx = x0; sx <= x1; sx++) {
                        const p = (sy * srcW + sx) * 4;
                        const a = src[p + 3] / 255;
                        rSum += src[p] * a;
                        gSum += src[p + 1] * a;
                        bSum += src[p + 2] * a;
                        aSum += a;
                        count++;
                    }
                }
                if (count > 0 && aSum > 0) {
                    const outIdx = (dy * dstW + dx) * 4;
                    dst[outIdx] = Math.min(255, Math.round(rSum / aSum));
                    dst[outIdx + 1] = Math.min(255, Math.round(gSum / aSum));
                    dst[outIdx + 2] = Math.min(255, Math.round(bSum / aSum));
                    dst[outIdx + 3] = Math.min(255, Math.round((aSum / count) * 255 * maskAlpha));
                }
            }
        }
    }

    return dst;
}

// =============================================================================
// PURE NODE.JS RGBA8 -> PNG ENCODER
// =============================================================================
function makePngChunk(typeStr, dataBuf) {
    const typeBuf = Buffer.from(typeStr, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(dataBuf.length, 0);
    const crcInput = Buffer.concat([typeBuf, dataBuf]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

function encodeRgbaToPng(rgba, width, height) {
    const signature = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;  // 8-bit
    ihdr[9] = 6;  // RGBA
    ihdr[10] = 0; // deflate
    ihdr[11] = 0; // standard filter
    ihdr[12] = 0; // non-interlaced

    const rowBytes = width * 4;
    const raw = Buffer.alloc(height * (1 + rowBytes));
    for (let y = 0; y < height; y++) {
        const dstOff = y * (1 + rowBytes);
        raw[dstOff] = 0; // Filter None
        Buffer.from(rgba.buffer, rgba.byteOffset + y * rowBytes, rowBytes).copy(raw, dstOff + 1);
    }

    const compressed = zlib.deflateSync(raw, { level: 6 });
    return Buffer.concat([
        signature,
        makePngChunk('IHDR', ihdr),
        makePngChunk('IDAT', compressed),
        makePngChunk('IEND', Buffer.alloc(0))
    ]);
}

// =============================================================================
// FALLBACK TRANSCODER FOR JPEG / WEBP / INTERLACED PNG WHEN SHARP IS ABSENT
// =============================================================================
function execFilePromise(bin, args, env = process.env) {
    return new Promise((resolve, reject) => {
        execFile(bin, args, { windowsHide: true, timeout: 25000, env }, (err, stdout, stderr) => {
            if (err) reject(new Error(stderr || err.message));
            else resolve(stdout);
        });
    });
}

async function convertNonPngBufferToPngBuffer(inputBuffer, javaExec = null) {
    const tmpId = `mtb_img_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const tmpDir = os.tmpdir();
    const inPath = path.join(tmpDir, `${tmpId}.img`);
    const outPath = path.join(tmpDir, `${tmpId}.png`);
    const javaScriptPath = path.join(tmpDir, `${tmpId}_Conv.java`);

    fs.writeFileSync(inPath, inputBuffer, { mode: 0o600 });
    try {
        // Option A: Java 17/21 single-file headless ImageIO converter (always installed on APK Builder servers!)
        const javaCandidates = [
            javaExec,
            process.env.APK_BUILDER_JAVA_HOME ? path.join(process.env.APK_BUILDER_JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') : null,
            process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') : null,
            process.platform === 'win32' ? 'java.exe' : 'java'
        ].filter(Boolean);

        const javaSrc = `
import java.io.File;
import java.awt.image.BufferedImage;
import javax.imageio.ImageIO;
public class Conv {
    public static void main(String[] args) throws Exception {
        BufferedImage img = ImageIO.read(new File(args[0]));
        if (img == null) throw new RuntimeException("UNSUPPORTED_FORMAT");
        ImageIO.write(img, "PNG", new File(args[1]));
    }
}
`;
        fs.writeFileSync(javaScriptPath, javaSrc, 'utf8');

        for (const jb of javaCandidates) {
            try {
                await execFilePromise(jb, ['-Djava.awt.headless=true', javaScriptPath, inPath, outPath]);
                if (fs.existsSync(outPath) && fs.statSync(outPath).size > 32) {
                    return fs.readFileSync(outPath);
                }
            } catch (_) {}
        }

        // Option B: ffmpeg CLI (common on Linux VPS)
        try {
            await execFilePromise('ffmpeg', ['-y', '-i', inPath, '-frames:v', '1', outPath]);
            if (fs.existsSync(outPath) && fs.statSync(outPath).size > 32) {
                return fs.readFileSync(outPath);
            }
        } catch (_) {}

        // Option C: ImageMagick convert
        try {
            await execFilePromise('convert', [inPath, `png:${outPath}`]);
            if (fs.existsSync(outPath) && fs.statSync(outPath).size > 32) {
                return fs.readFileSync(outPath);
            }
        } catch (_) {}

        // Option D: Python3 PIL/Pillow
        try {
            await execFilePromise('python3', [
                '-c',
                'import sys; from PIL import Image; Image.open(sys.argv[1]).convert("RGBA").save(sys.argv[2], "PNG")',
                inPath,
                outPath
            ]);
            if (fs.existsSync(outPath) && fs.statSync(outPath).size > 32) {
                return fs.readFileSync(outPath);
            }
        } catch (_) {}

        throw new Error('Server ini tidak memiliki modul Sharp; silakan unggah gambar dalam format PNG standar (.png).');
    } finally {
        for (const p of [inPath, outPath, javaScriptPath]) {
            if (fs.existsSync(p)) {
                try { fs.unlinkSync(p); } catch (_) {}
            }
        }
    }
}

// =============================================================================
// UNIFIED PUBLIC API FOR APK BUILDER
// =============================================================================
async function resizeImageToPngFile(inputBufferOrPath, outputPath, sizePx, { fit = 'contain', roundMask = false, javaExec = null } = {}) {
    const rawBuffer = Buffer.isBuffer(inputBufferOrPath)
        ? inputBufferOrPath
        : fs.readFileSync(inputBufferOrPath);

    const fmt = detectImageFormat(rawBuffer);
    if (!fmt) {
        const err = new Error('File gambar harus berformat PNG, JPG, atau WEBP yang valid.');
        err.statusCode = 400;
        throw err;
    }

    // Tier 1: Native `sharp` if healthy & no custom circle mask needed
    if (sharp && !roundMask) {
        try {
            await sharp(rawBuffer)
                .resize(sizePx, sizePx, {
                    fit: fit === 'cover' ? 'cover' : 'contain',
                    background: { r: 255, g: 255, b: 255, alpha: 0 }
                })
                .png()
                .toFile(outputPath);
            return { engine: 'sharp', format: fmt };
        } catch (_) {
            // Fall through to pure-Node / Java fallback if sharp fails at runtime
        }
    }

    // Tier 2: Pure-Node in-memory PNG & JPEG pipeline (zero subprocesses, ~15ms!)
    let pngBuffer = rawBuffer;
    let decoded = null;
    if (fmt === 'png') {
        try {
            decoded = decodePngToRgba(pngBuffer);
        } catch (pngErr) {
            if (pngErr.message === 'INTERLACED_PNG') {
                pngBuffer = await convertNonPngBufferToPngBuffer(rawBuffer, javaExec);
                decoded = decodePngToRgba(pngBuffer);
            } else {
                throw pngErr;
            }
        }
    } else if (fmt === 'jpeg' && jpegJs) {
        decoded = decodeJpegToRgba(rawBuffer);
    } else {
        pngBuffer = await convertNonPngBufferToPngBuffer(rawBuffer, javaExec);
        decoded = decodePngToRgba(pngBuffer);
    }

    const resizedRgba = resizeRgba(decoded.rgba, decoded.width, decoded.height, sizePx, sizePx, { fit, roundMask });
    const outPng = encodeRgbaToPng(resizedRgba, sizePx, sizePx);
    fs.writeFileSync(outputPath, outPng);
    return { engine: fmt === 'jpeg' && jpegJs ? 'pure-node-jpeg' : 'pure-node-png', format: fmt };
}

// =============================================================================
// PURE-JS JPEG DECODER (WITH EXIF AUTO-ORIENTATION) & ENCODER (`jpeg-js`)
// =============================================================================
function readJpegExifOrientation(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 16 || buf[0] !== 0xFF || buf[1] !== 0xD8) {
        return 1;
    }
    let offset = 2;
    while (offset + 4 < buf.length) {
        if (buf[offset] !== 0xFF) break;
        const marker = buf[offset + 1];
        if (marker === 0xDA || marker === 0xD9) break; // SOS / EOI
        if (marker === 0x00 || marker === 0xFF || (marker >= 0xD0 && marker <= 0xD7)) {
            offset += 2;
            continue;
        }
        const segLen = buf.readUInt16BE(offset + 2);
        if (segLen < 2 || offset + 2 + segLen > buf.length) break;

        if (marker === 0xE1 && segLen >= 14) {
            const exifHeader = buf.toString('ascii', offset + 4, offset + 8);
            if (exifHeader === 'Exif' && buf[offset + 8] === 0 && buf[offset + 9] === 0) {
                const tiffStart = offset + 10;
                const endian = buf.readUInt16BE(tiffStart);
                const le = endian === 0x4949;
                if (!le && endian !== 0x4D4D) return 1;
                const readU16 = (p) => (le ? buf.readUInt16LE(p) : buf.readUInt16BE(p));
                const readU32 = (p) => (le ? buf.readUInt32LE(p) : buf.readUInt32BE(p));

                const ifdRel = readU32(tiffStart + 4);
                const ifdStart = tiffStart + ifdRel;
                if (ifdStart + 2 > offset + 2 + segLen) return 1;
                const entries = readU16(ifdStart);
                for (let i = 0; i < entries; i++) {
                    const entryOff = ifdStart + 2 + i * 12;
                    if (entryOff + 12 > offset + 2 + segLen) break;
                    if (readU16(entryOff) === 0x0112) {
                        const val = readU16(entryOff + 8);
                        return val >= 1 && val <= 8 ? val : 1;
                    }
                }
                return 1;
            }
        }
        offset += 2 + segLen;
    }
    return 1;
}

function applyExifOrientationRgba(rgba, width, height, orientation) {
    if (orientation === 3) {
        const out = new Uint8Array(width * height * 4);
        const total = width * height;
        for (let i = 0; i < total; i++) {
            const srcOff = i * 4;
            const dstOff = (total - 1 - i) * 4;
            out[dstOff] = rgba[srcOff];
            out[dstOff + 1] = rgba[srcOff + 1];
            out[dstOff + 2] = rgba[srcOff + 2];
            out[dstOff + 3] = rgba[srcOff + 3];
        }
        return { width, height, rgba: out };
    }
    if (orientation === 6) {
        // 90 deg clockwise
        const newW = height;
        const newH = width;
        const out = new Uint8Array(newW * newH * 4);
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const srcOff = (y * width + x) * 4;
                const dstX = height - 1 - y;
                const dstY = x;
                const dstOff = (dstY * newW + dstX) * 4;
                out[dstOff] = rgba[srcOff];
                out[dstOff + 1] = rgba[srcOff + 1];
                out[dstOff + 2] = rgba[srcOff + 2];
                out[dstOff + 3] = rgba[srcOff + 3];
            }
        }
        return { width: newW, height: newH, rgba: out };
    }
    if (orientation === 8) {
        // 270 deg clockwise (90 deg CCW)
        const newW = height;
        const newH = width;
        const out = new Uint8Array(newW * newH * 4);
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const srcOff = (y * width + x) * 4;
                const dstX = y;
                const dstY = width - 1 - x;
                const dstOff = (dstY * newW + dstX) * 4;
                out[dstOff] = rgba[srcOff];
                out[dstOff + 1] = rgba[srcOff + 1];
                out[dstOff + 2] = rgba[srcOff + 2];
                out[dstOff + 3] = rgba[srcOff + 3];
            }
        }
        return { width: newW, height: newH, rgba: out };
    }
    return { width, height, rgba };
}

function decodeJpegToRgba(buf) {
    if (!jpegJs) {
        throw new Error('Modul jpeg-js tidak tersedia.');
    }
    const raw = jpegJs.decode(buf, {
        useTArray: true,
        formatAsRGBA: true,
        maxMemoryUsageInMB: 512,
        maxResolutionInMP: 48
    });
    const rgba = raw.data instanceof Uint8Array ? raw.data : new Uint8Array(raw.data);
    const orientation = readJpegExifOrientation(buf);
    return applyExifOrientationRgba(rgba, raw.width, raw.height, orientation);
}

function encodeRgbaToJpeg(rgba, width, height, quality = 88) {
    if (!jpegJs) {
        return encodeRgbaToPng(rgba, width, height);
    }
    const encoded = jpegJs.encode({ data: rgba, width, height }, quality);
    return Buffer.from(encoded.data);
}

/**
 * Decode ANY supported image Buffer (PNG & JPEG natively in pure Node.js in ~15ms; WEBP via CLI fallback)
 * into `{ width, height, rgba }` optionally downscaled to `maxWidth` (preserving aspect ratio).
 * Used by KTP OCRService & PaddleOCR Worker when `sharp` native binary is unavailable on Linux VPS CPUs.
 */
async function decodeImageBufferToRgba(inputBuffer, { maxWidth = 0 } = {}) {
    const fmt = detectImageFormat(inputBuffer);
    if (!fmt) {
        throw new Error('Format gambar KTP tidak dikenali (gunakan JPG, PNG, atau WEBP).');
    }

    let pngBuffer = inputBuffer;
    let decoded = null;
    if (fmt === 'png') {
        try {
            decoded = decodePngToRgba(pngBuffer);
        } catch (pngErr) {
            if (pngErr.message === 'INTERLACED_PNG') {
                pngBuffer = await convertNonPngBufferToPngBuffer(inputBuffer);
                decoded = decodePngToRgba(pngBuffer);
            } else {
                throw pngErr;
            }
        }
    } else if (fmt === 'jpeg' && jpegJs) {
        decoded = decodeJpegToRgba(inputBuffer);
    } else {
        pngBuffer = await convertNonPngBufferToPngBuffer(inputBuffer);
        decoded = decodePngToRgba(pngBuffer);
    }

    if (maxWidth > 0 && decoded.width > maxWidth) {
        const targetW = maxWidth;
        const targetH = Math.max(1, Math.round((decoded.height * maxWidth) / decoded.width));
        const downscaled = resizeRgba(decoded.rgba, decoded.width, decoded.height, targetW, targetH, { fit: 'cover' });
        return {
            width: targetW,
            height: targetH,
            origWidth: decoded.width,
            origHeight: decoded.height,
            rgba: downscaled
        };
    }

    return {
        width: decoded.width,
        height: decoded.height,
        origWidth: decoded.width,
        origHeight: decoded.height,
        rgba: decoded.rgba
    };
}

module.exports = {
    detectImageFormat,
    decodePngToRgba,
    decodeJpegToRgba,
    resizeRgba,
    encodeRgbaToPng,
    encodeRgbaToJpeg,
    resizeImageToPngFile,
    decodeImageBufferToRgba
};
