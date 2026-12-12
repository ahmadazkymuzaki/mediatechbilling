/** Adapter KMZ (ZIP berisi doc.kml). Dilindungi dari ZIP bomb dan path traversal. */
const JSZip = require('jszip');
const kml = require('./kml');

const LIMITS = { maxEntries: 200, maxKmlBytes: 30 * 1024 * 1024, maxRatio: 200 };

async function parse(buffer) {
    const zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
    const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
    if (names.length > LIMITS.maxEntries) throw new Error('KMZ ditolak: terlalu banyak entri');
    // Nama berbahaya tidak pernah ditulis ke disk, tapi tetap ditolak sebagai tanda arsip tidak wajar
    if (names.some((n) => n.includes('..') || n.startsWith('/') || /^[a-zA-Z]:/.test(n))) throw new Error('KMZ ditolak: path entri tidak valid');
    const kmlName = names.find((n) => /(^|\/)doc\.kml$/i.test(n)) || names.find((n) => /\.kml$/i.test(n));
    if (!kmlName) throw new Error('KMZ tidak berisi file .kml');
    const entry = zip.files[kmlName];
    const size = entry._data && entry._data.uncompressedSize;
    const csize = (entry._data && entry._data.compressedSize) || 1;
    if (size > LIMITS.maxKmlBytes) throw new Error('KMZ ditolak: isi KML terlalu besar setelah diekstrak');
    if (size / Math.max(csize, 1) > LIMITS.maxRatio) throw new Error('KMZ ditolak: rasio kompresi tidak wajar');
    const text = await entry.async('string');
    if (text.length > LIMITS.maxKmlBytes) throw new Error('KMZ ditolak: isi KML terlalu besar');
    return kml.parse(text);
}

async function build(features, opts) {
    const zip = new JSZip();
    zip.file('doc.kml', kml.build(features, opts));
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

module.exports = { parse, build, LIMITS };
