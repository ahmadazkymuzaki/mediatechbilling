/**
 * Public PDF Digital Signature (PAdES) Verification Portal & API
 *
 * Routes:
 *  - GET  /verify-pdf           -> Public PDF cryptographic verifier page
 *  - GET  /verifikasi           -> Friendly Indonesian alias for /verify-pdf
 *  - POST /api/public/verify-pdf -> In-memory cryptographic PAdES verifier (max 25 MB, zero disk write)
 *
 * Security & Honesty Principles:
 *  - Uploaded PDFs are processed strictly in RAM (`multer.memoryStorage()`) and discarded immediately.
 *  - Never fakes PSrE trust: clearly distinguishes between MediaTech Digital's Internal 3-Tier PKI CA,
 *    Official Komdigi PSrE certificates, and External/Unknown CAs.
 *  - Never hides PAdES / LTV / TSA / DSS details even for non-MediaTech PDFs.
 *  - Never exposes private keys, passphrases, or internal server paths.
 */
const express = require('express');
const router = express.Router();
const multer = require('multer');
const { getSetting } = require('../config/settingsManager');
const { createRateLimiter } = require('../middleware/security');
const dsigService = require('../services/digitalSignature/digitalSignatureService');
const localPki = require('../services/digitalSignature/localPkiManager');
const { verifyPdfSignatures } = require('../services/digitalSignature/pdfVerifierService');

const MAX_PUBLIC_PDF_MB = 25;
const MAX_PUBLIC_PDF_BYTES = MAX_PUBLIC_PDF_MB * 1024 * 1024;
const MAX_CONCURRENT_VERIFICATIONS = 4;
let activeVerifications = 0;

const publicVerifyPageLimiter = createRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: 120,
    keyPrefix: 'public_verify_pdf_page',
    message: 'Terlalu banyak permintaan. Silakan coba beberapa saat lagi.'
});

const publicVerifyApiLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 20,
    keyPrefix: 'public_verify_pdf_api',
    message: 'Batas verifikasi tercapai (maks. 20 dokumen/menit). Silakan tunggu 1 menit.'
});

const uploadMemory = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: MAX_PUBLIC_PDF_BYTES,
        files: 1,
        fields: 0,
        parts: 2
    },
    fileFilter: (req, file, cb) => {
        const orig = String(file.originalname || '');
        if (orig.includes('\0') || orig.length > 255) {
            return cb(new Error('Nama berkas tidak valid.'));
        }
        const nameOk = /\.pdf$/i.test(orig);
        const mimeOk = file.mimetype === 'application/pdf' || file.mimetype === 'application/octet-stream';
        if (!nameOk || !mimeOk) {
            return cb(new Error('Hanya berkas berformat PDF (.pdf) yang diperbolehkan.'));
        }
        return cb(null, true);
    }
});

function buildPublicLocalPkiMeta() {
    try {
        const s = localPki.getLocalPkiStatusSummary();
        if (!s || !s.initialized) {
            return { initialized: false };
        }
        return {
            initialized: true,
            rootCommonName: s.rootCommonName || 'MEDIATECH DIGITAL Root CA',
            issuingCommonName: s.issuingCommonName || 'MEDIATECH DIGITAL Issuing CA G1',
            signerCommonName: s.signerCommonName || 'MEDIATECH DIGITAL',
            rootNotAfter: s.rootNotAfter || null,
            issuingNotAfter: s.issuingNotAfter || null,
            endpoints: {
                rootCaCert: '/public/pki/root-ca.cer',
                issuingCaCert: '/public/pki/issuing-ca.cer',
                issuingCrl: '/public/pki/issuing-ca.crl'
            }
        };
    } catch (_) {
        return { initialized: false };
    }
}

function renderPublicVerifyPage(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const company = getSetting('company_header', 'MediaTech Digital');
    const localPkiInfo = buildPublicLocalPkiMeta();
    return res.render('public/verify-pdf', {
        company,
        maxSizeMb: MAX_PUBLIC_PDF_MB,
        localPkiInfo
    });
}

router.get('/verify-pdf', publicVerifyPageLimiter, renderPublicVerifyPage);
router.get('/verifikasi', publicVerifyPageLimiter, renderPublicVerifyPage);

router.post('/api/public/verify-pdf', publicVerifyApiLimiter, (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');

    if (activeVerifications >= MAX_CONCURRENT_VERIFICATIONS) {
        return res.status(503).json({
            success: false,
            message: 'Server verifikasi sedang sibuk memproses dokumen lain. Silakan coba beberapa detik lagi.'
        });
    }

    uploadMemory.single('pdf_file')(req, res, async (uploadErr) => {
        if (uploadErr) {
            const msg = uploadErr.code === 'LIMIT_FILE_SIZE'
                ? `Ukuran berkas melebihi batas maksimal ${MAX_PUBLIC_PDF_MB} MB.`
                : (uploadErr.message || 'Gagal memproses berkas unggahan.');
            return res.status(400).json({ success: false, message: msg });
        }

        if (!req.file || !req.file.buffer || req.file.buffer.length < 64) {
            return res.status(400).json({ success: false, message: 'Berkas PDF kosong atau terlalu kecil untuk menjadi dokumen PDF yang valid.' });
        }

        const pdfBuffer = req.file.buffer;
        const headerStr = pdfBuffer.subarray(0, 16).toString('latin1');
        if (!/^%PDF-\d\.\d/.test(headerStr)) {
            return res.status(400).json({ success: false, message: 'Berkas yang diunggah bukan dokumen PDF yang valid (header %PDF-x.y tidak ditemukan).' });
        }
        const tailStr = pdfBuffer.subarray(Math.max(0, pdfBuffer.length - 1024)).toString('latin1');
        if (!tailStr.includes('%%EOF')) {
            return res.status(400).json({ success: false, message: 'Struktur berkas PDF tidak lengkap atau terpotong (penanda %%EOF tidak ditemukan).' });
        }

        activeVerifications++;
        try {
            await dsigService.ensureReady();
            const dbTrustedCas = await dsigService.getTrustedCaPems();
            const localHierarchy = localPki.loadLocalPkiHierarchy();
            const localRootPem = localHierarchy && localHierarchy.root ? localHierarchy.root.pem : null;
            const localRootFp = localHierarchy && localHierarchy.root && localHierarchy.root.certInfo
                ? String(localHierarchy.root.certInfo.fingerprintSha256 || '').toUpperCase()
                : null;

            const combinedTrustedCas = [...dbTrustedCas];
            if (localRootPem) combinedTrustedCas.push(localRootPem);

            const verification = await verifyPdfSignatures(pdfBuffer, {
                trustedCaPems: combinedTrustedCas,
                allowSystemRootCas: false,
                checkLiveRevocation: false
            });

            // Classify each signature's issuer origin honestly
            const enrichedSignatures = (verification.signatures || []).map((sig) => {
                const chainsToLocalPki = Boolean(
                    localRootFp &&
                    sig.integrityValid &&
                    sig.chainStatus === 'Valid' &&
                    Array.isArray(sig.signerChain) &&
                    sig.signerChain.some((c) => String(c.fingerprintSha256 || '').toUpperCase() === localRootFp)
                );

                let issuerCategory = 'EXTERNAL_UNKNOWN';
                let issuerBadge = 'Bukan dari CA MediaTech Digital';
                let issuerNote = 'Sertifikat penandatangan tidak berinduk ke CA MediaTech Digital maupun PSrE yang terdaftar.';

                if (!sig.integrityValid) {
                    issuerCategory = 'INVALID_INTEGRITY';
                    issuerBadge = 'Tanda Tangan Rusak / Dimodifikasi';
                    issuerNote = sig.errorReason || 'Dokumen berubah setelah ditandatangani atau struktur tanda tangan rusak.';
                } else if (sig.isPsreIssued && sig.identityStatus === 'Valid') {
                    issuerCategory = 'PSRE_KOMDIGI';
                    issuerBadge = 'Sertifikat PSrE Resmi (Komdigi)';
                    issuerNote = 'Diterbitkan oleh Penyelenggara Sertifikasi Elektronik (PSrE) yang terdaftar pada Trust Store.';
                } else if (chainsToLocalPki) {
                    issuerCategory = 'MEDIATECH_LOCAL_CA';
                    issuerBadge = 'CA Resmi MediaTech Digital';
                    issuerNote = 'Ditandatangani menggunakan hierarki 3-Tier PKI internal MediaTech Digital (Root CA → Issuing CA → Signer) dengan bukti revokasi OCSP/CRL. Sertifikat ini adalah CA internal perusahaan (non-PSrE Komdigi).';
                } else if (sig.identityStatus === 'Valid') {
                    issuerCategory = 'TRUSTED_CA';
                    issuerBadge = 'CA Terpercaya';
                    issuerNote = 'Rantai sertifikat terverifikasi pada Trust Store MediaTech Digital.';
                }

                return {
                    ...sig,
                    issuerCategory,
                    issuerBadge,
                    issuerNote,
                    isMediaTechCa: chainsToLocalPki
                };
            });

            // Optional non-sensitive document archive match by exact SHA-256 (informational only)
            let archiveMatch = null;
            if (verification.fileSha256 && verification.summary.keaslianDokumen === 'Valid') {
                const docRow = await dsigService.dbGet(
                    `SELECT doc_type, doc_number, doc_title, created_at
                     FROM digital_signature_documents
                     WHERE signed_sha256 = ?
                     LIMIT 1`,
                    [verification.fileSha256]
                );
                if (docRow) {
                    archiveMatch = {
                        matched: true,
                        docType: docRow.doc_type,
                        docNumber: docRow.doc_number,
                        docTitle: docRow.doc_title,
                        issuedAt: docRow.created_at
                    };
                }
            }

            // Compute honest overall banner verdict
            let overallVerdict = 'NO_SIGNATURE';
            let overallHeadline = 'Tidak Ada Tanda Tangan Digital';
            let overallSubtitle = 'Dokumen PDF ini tidak mengandung tanda tangan elektronik kriptografis (PAdES / CMS).';

            if (enrichedSignatures.length > 0) {
                const allIntegrityOk = verification.summary.keaslianDokumen === 'Valid';
                const allMediaTech = allIntegrityOk && enrichedSignatures.every((s) => s.issuerCategory === 'MEDIATECH_LOCAL_CA');
                const allPsre = allIntegrityOk && enrichedSignatures.every((s) => s.issuerCategory === 'PSRE_KOMDIGI');
                const allTrusted = allIntegrityOk && enrichedSignatures.every((s) =>
                    s.issuerCategory === 'MEDIATECH_LOCAL_CA' || s.issuerCategory === 'PSRE_KOMDIGI' || s.issuerCategory === 'TRUSTED_CA'
                );

                if (!allIntegrityOk) {
                    overallVerdict = 'TAMPERED';
                    overallHeadline = 'Tanda Tangan Tidak Sah / Dokumen Dimodifikasi';
                    overallSubtitle = 'Integritas kriptografis gagal: isi dokumen telah diubah sejak ditandatangani atau struktur tanda tangan rusak.';
                } else if (allPsre) {
                    overallVerdict = 'VALID_PSRE';
                    overallHeadline = 'Dokumen Asli & Terverifikasi PSrE';
                    overallSubtitle = 'Dokumen utuh sejak ditandatangani dan sertifikat berinduk ke PSrE resmi.';
                } else if (allMediaTech) {
                    overallVerdict = 'VALID_MEDIATECH';
                    overallHeadline = 'Dokumen Asli — Terverifikasi CA MediaTech Digital';
                    overallSubtitle = 'Keutuhan kriptografis valid dan sertifikat berinduk langsung ke Root CA 3-Tier MediaTech Digital.';
                } else if (allTrusted) {
                    overallVerdict = 'VALID_TRUSTED';
                    overallHeadline = 'Dokumen Asli & Rantai Sertifikat Terverifikasi';
                    overallSubtitle = 'Dokumen utuh sejak ditandatangani dan berinduk ke CA yang dipercaya sistem.';
                } else {
                    overallVerdict = 'VALID_EXTERNAL';
                    overallHeadline = 'Dokumen Utuh — Bukan dari CA MediaTech Digital';
                    overallSubtitle = 'Integritas kriptografis valid (belum dimodifikasi), namun sertifikat penandatangan berasal dari penerbit luar yang tidak berinduk ke CA MediaTech Digital.';
                }
            }

            const safeFilename = String(req.file.originalname || 'dokumen.pdf')
                .replace(/[\r\n<>"]/g, '')
                .slice(0, 180);

            return res.json({
                success: true,
                data: {
                    filename: safeFilename,
                    fileSize: verification.fileSize,
                    pageCount: verification.pageCount,
                    fileSha256: verification.fileSha256,
                    signatureCount: enrichedSignatures.length,
                    docTimestampCount: verification.docTimestampCount || 0,
                    overallVerdict,
                    overallHeadline,
                    overallSubtitle,
                    summary: verification.summary,
                    dss: verification.dss,
                    signatures: enrichedSignatures,
                    docTimestamps: verification.docTimestamps || [],
                    archiveMatch
                }
            });
        } catch (err) {
            return res.status(500).json({
                success: false,
                message: 'Gagal melakukan pemeriksaan kriptografis pada dokumen PDF.'
            });
        } finally {
            activeVerifications = Math.max(0, activeVerifications - 1);
        }
    });
});

module.exports = router;
