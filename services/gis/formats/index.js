/** Deteksi format + parse/build terpusat. */
const geojson = require('./geojson');
const kml = require('./kml');
const kmz = require('./kmz');
const csv = require('./csv');

const EXT = { '.kml': 'kml', '.kmz': 'kmz', '.geojson': 'geojson', '.json': 'geojson', '.csv': 'csv' };
const CONTENT_TYPE = { kml: 'application/vnd.google-earth.kml+xml', kmz: 'application/vnd.google-earth.kmz', geojson: 'application/geo+json', csv: 'text/csv; charset=utf-8' };
const EXTENSION_OF = { kml: 'kml', kmz: 'kmz', geojson: 'geojson', csv: 'csv' };

/** Format ditentukan dari ekstensi DAN isi file (magic bytes); keduanya harus konsisten. */
function detectFormat(filename, buffer) {
    const m = String(filename || '').toLowerCase().match(/\.[a-z0-9]+$/);
    const byExt = m ? EXT[m[0]] : null;
    if (!byExt) throw new Error('Ekstensi file tidak didukung (gunakan .kml, .kmz, .geojson, .json, atau .csv)');
    const head = buffer.slice(0, 4);
    const isZip = head[0] === 0x50 && head[1] === 0x4b;
    if (byExt === 'kmz' && !isZip) throw new Error('File .kmz bukan arsip ZIP yang valid');
    if (byExt !== 'kmz' && isZip) throw new Error('Isi file adalah ZIP; ganti ekstensi menjadi .kmz');
    return byExt;
}

async function parseBuffer(format, buffer, { mapping = {} } = {}) {
    if (format === 'kmz') return kmz.parse(buffer);
    const text = buffer.toString('utf8');
    if (format === 'kml') return kml.parse(text);
    if (format === 'geojson') return geojson.parse(text);
    if (format === 'csv') return csv.parse(text, mapping);
    throw new Error('Format tidak didukung: ' + format);
}

module.exports = { detectFormat, parseBuffer, CONTENT_TYPE, EXTENSION_OF, geojson, kml, kmz, csv };
