/**
 * Enterprise PDF Digital Signature Bridge (`pdfSignService.js`)
 *
 * Upgraded from legacy `@signpdf` (`adbe.pkcs7.detached` without ESSCertIDv2 / TSA / DSS)
 * to MediaTech Billing's ETSI EN 319 142-1 PAdES Engine (`services/digitalSignature/`):
 *  - `/SubFilter /ETSI.CAdES.detached` + RFC 5035 `SigningCertificateV2` (`ESSCertIDv2`)
 *  - Omit forbidden CMS `signing-time` attribute per ETSI EN 319 142-1 §5.3 (uses PDF `/M`)
 *  - RFC 3161 Trusted Electronic Timestamp (`id-aa-signatureTimeStampToken`) -> PAdES B-T
 *  - Incremental `/DSS` + `/VRI` + OCSP/CRL -> PAdES B-LT
 *  - Incremental `/DocTimeStamp` (`/SubFilter /ETSI.RFC3161`) -> PAdES B-LTA
 *  - Mandatory post-sign cryptographic verification
 */
const logger = require('../config/logger');
const digitalSignatureService = require('./digitalSignature/digitalSignatureService');
const { extractRawPdfSignatures } = require('./digitalSignature/pdfVerifierService');

function isSigningEnabled() {
    return String(process.env.PDF_SIGNING_ENABLED || 'true').toLowerCase() !== 'false';
}

function isAlreadySigned(buffer) {
    if (!Buffer.isBuffer(buffer)) return false;
    return extractRawPdfSignatures(buffer).length > 0;
}

function hasPadesSignature(buffer) {
    if (!Buffer.isBuffer(buffer)) return false;
    const sigs = extractRawPdfSignatures(buffer);
    return sigs.some((s) => s.subFilter === 'ETSI.CAdES.detached');
}

/**
 * Signs a PDF buffer using the centralized Enterprise Digital Signature Service.
 * Preserves backward compatibility with existing callers (`registrationFormService`, `invoicePdfService`).
 *
 * @param {Buffer} pdfBuffer
 * @param {object} opts
 * @returns {Promise<Buffer>}
 */
async function signPdfBufferAsync(pdfBuffer, opts = {}) {
    if (!isSigningEnabled() || !Buffer.isBuffer(pdfBuffer)) return pdfBuffer;

    try {
        if (!opts.allowMultipleSignatures && isAlreadySigned(pdfBuffer)) {
            return pdfBuffer;
        }

        const result = await digitalSignatureService.signPdfDocument(pdfBuffer, {
            docType: opts.docType || 'system_pdf',
            docTitle: opts.docTitle || opts.reason || 'Dokumen Resmi MediaTech Digital',
            docNumber: opts.docNumber || '',
            originalFilename: opts.filename || 'document.pdf',
            customerId: opts.customerId || null,
            invoiceId: opts.invoiceId || null,
            registrationArchiveId: opts.registrationArchiveId || null,
            reason: opts.reason || 'Dokumen Resmi MediaTech Digital',
            location: opts.location || 'Indonesia',
            contactInfo: opts.contactInfo || '-',
            visualPage: opts.visualPage || 1,
            visualRect: opts.visualRect || null,
            requestedPadesLevel: opts.requestedPadesLevel || null,
            enableTsa: opts.enableTsa !== false,
            enableLtv: opts.enableLtv !== false,
            consentConfirmed: true,
            authMethod: opts.authMethod || 'system_automated',
            actor: opts.actor || { username: 'system' },
            persistFiles: Boolean(opts.persistFiles)
        });

        return result.signedBuffer;
    } catch (err) {
        if (opts.strict) {
            throw err;
        }
        logger.error('[PDF-SIGN] Gagal menandatangani PDF secara kriptografis: ' + err.message);
        return pdfBuffer;
    }
}

module.exports = {
    signPdfBufferAsync,
    isAlreadySigned,
    hasPadesSignature,
    isSigningEnabled
};
