/**
 * Compatibility wrapper so `archiver('zip', opts)` works on archiver v7 (function export)
 * AND archiver v8 (ESM class exports: ZipArchive / TarArchive / JsonArchive).
 */
const mod = require('archiver');

function archiver(format, options = {}) {
    if (typeof mod === 'function') return mod(format, options);
    if (mod.default && typeof mod.default === 'function') return mod.default(format, options);
    if (format === 'zip' && mod.ZipArchive) return new mod.ZipArchive(options);
    if (format === 'tar' && mod.TarArchive) return new mod.TarArchive(options);
    if (format === 'json' && mod.JsonArchive) return new mod.JsonArchive(options);
    throw new Error(`Format archiver tidak didukung: ${format}`);
}

module.exports = archiver;
