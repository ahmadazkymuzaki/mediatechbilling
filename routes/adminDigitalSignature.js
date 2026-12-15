/**
 * Enterprise Digital Signature, Verification & Certificate Management Routes
 *
 * Mounted at:
 *  - `/admin/digital-signature`
 *  - `/admin/settings/digital-signature` (via settings alias)
 */
const express = require('express');
const multer = require('multer');
const bcrypt = require('bcrypt');
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const secretManager = require('../config/secretManager');
const { getSetting, getSettingsWithCache } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const { resolveTrustedClientIp } = require('../utils/ipSecurityUtils');
const { timingSafeEqualStr } = require('../utils/securityConfig');
const dsigService = require('../services/digitalSignature/digitalSignatureService');
const { inspectAndValidatePdf } = require('../services/digitalSignature/pdfIncrementalEngine');

const router = express.Router();

// Simple per-IP in-memory rate limiter for heavy cryptographic upload/sign/verify endpoints
const rateBuckets = new Map();
function dsigRateLimit(maxPerMinute = 20) {
    return (req, res, next) => {
        const ip = resolveTrustedClientIp(req) || 'unknown';
        const now = Date.now();
        const key = `${ip}:${req.path}`;
        const entry = rateBuckets.get(key) || { count: 0, resetAt: now + 60000 };
        if (now > entry.resetAt) {
            entry.count = 0;
            entry.resetAt = now + 60000;
        }
        entry.count++;
        rateBuckets.set(key, entry);
        if (entry.count > maxPerMinute) {
            return res.status(429).json({
                success: false,
                message: 'Terlalu banyak permintaan dalam 1 menit. Mohon tunggu sebentar.'
            });
        }
        return next();
    };
}

// Multer memory upload (strictly capped; magic bytes checked in handler)
const pdfUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024 }
});

const certUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 }
});

function buildActor(req) {
    return {
        id: req.session?.adminId || null,
        username: req.session?.adminUser || 'admin',
        role: req.session?.adminRole || 'Administrator',
        ip: resolveTrustedClientIp(req) || '',
        userAgent: req.headers['user-agent'] || ''
    };
}

function commonViewLocals(req, pageKey, title) {
    return {
        title,
        page: pageKey,
        settings: getSettingsWithCache() || {},
        appSettings: getSettingsWithCache() || {},
        versionInfo: getVersionInfo(),
        versionBadge: getVersionBadge(),
        adminUser: req.session?.adminUser || 'admin',
        adminRole: req.session?.adminRole || 'Administrator'
    };
}

/**
 * Verifies explicit signer re-authentication (Admin password OR PSrE Passphrase when external PSrE is used).
 */
async function authenticateSignerSession(req, adminPassword) {
    if (!adminPassword || String(adminPassword).length < 1) {
        return { ok: false, message: 'Password konfirmasi penandatangan wajib diisi.' };
    }
    const adminId = req.session?.adminId;
    const adminUser = req.session?.adminUser;

    let adminRow = null;
    if (adminId) {
        adminRow = await dsigService.dbGet('SELECT * FROM admins WHERE id = ? LIMIT 1', [adminId]);
    }
    if (!adminRow && adminUser) {
        adminRow = await dsigService.dbGet('SELECT * FROM admins WHERE LOWER(username) = LOWER(?) LIMIT 1', [adminUser]);
    }

    if (adminRow && adminRow.password) {
        const stored = String(adminRow.password);
        const valid = (stored.startsWith('$2a$') || stored.startsWith('$2b$') || stored.startsWith('$2y$'))
            ? await bcrypt.compare(String(adminPassword), stored)
            : timingSafeEqualStr(stored, String(adminPassword));
        if (!valid) {
            return { ok: false, message: 'Password akun Administrator tidak sesuai.' };
        }
        return { ok: true, method: 'admin_password_reauth' };
    }

    // Env superadmin fallback if no DB row exists
    const envPass = process.env.ADMIN_PASSWORD || '';
    if (envPass && timingSafeEqualStr(envPass, String(adminPassword))) {
        return { ok: true, method: 'env_admin_reauth' };
    }

    return { ok: false, message: 'Verifikasi kredensial penandatangan gagal.' };
}

/* ==========================================================================
   UI PAGES
   ========================================================================== */

// GET /admin/digital-signature — Main Workspace & Signed Documents History
router.get('/', async (req, res) => {
    try {
        await dsigService.ensureReady();
        const [stats, capabilities, signerCerts, providers, recentDocs] = await Promise.all([
            dsigService.getDashboardStats(),
            dsigService.getCapabilitiesMatrix(),
            dsigService.listCertificates({ role: 'signer' }),
            dsigService.dbAll('SELECT provider_code, provider_name, provider_type, is_enabled, is_default, connection_status, tsa_status, default_pades_level, max_pdf_size_mb FROM digital_signature_providers ORDER BY is_default DESC, id ASC'),
            dsigService.listSignedDocuments({
                search: String(req.query.q || '').trim(),
                docType: String(req.query.doc_type || '').trim(),
                status: String(req.query.status || '').trim(),
                padesLevel: String(req.query.pades || '').trim(),
                dateFrom: String(req.query.from || '').trim(),
                dateTo: String(req.query.to || '').trim(),
                limit: 50,
                offset: 0
            })
        ]);

        res.render('admin/digital-signature/index', {
            ...commonViewLocals(req, 'digital-signature', 'Digital Signature Center'),
            stats,
            capabilities,
            signerCerts,
            providers,
            documents: recentDocs.rows,
            totalDocuments: recentDocs.total,
            filters: {
                q: req.query.q || '',
                doc_type: req.query.doc_type || '',
                status: req.query.status || '',
                pades: req.query.pades || '',
                from: req.query.from || '',
                to: req.query.to || ''
            }
        });
    } catch (err) {
        res.status(500).render('error', { message: 'Gagal memuat halaman Digital Signature: ' + err.message });
    }
});

// GET /admin/digital-signature/verify — Independent Cryptographic PDF Verifier Page
router.get('/verify', async (req, res) => {
    try {
        await dsigService.ensureReady();
        const recentValidations = await dsigService.dbAll(
            `SELECT id, filename, file_sha256, signature_count, document_authentic, signer_identity_status,
                    timestamp_status, ltv_status, pades_level, chain_status, verified_by, verified_at
             FROM digital_signature_validations
             ORDER BY id DESC LIMIT 15`
        );

        res.render('admin/digital-signature/verify', {
            ...commonViewLocals(req, 'digital-signature-verify', 'Verifikasi Dokumen PDF (PAdES)'),
            recentValidations
        });
    } catch (err) {
        res.status(500).render('error', { message: 'Gagal memuat halaman Verifikasi PDF: ' + err.message });
    }
});

// GET /admin/digital-signature/settings (also mounted at /admin/settings/digital-signature)
async function renderSettingsPage(req, res) {
    try {
        await dsigService.ensureReady();
        const [providers, allCerts, capabilities, auditLogs] = await Promise.all([
            dsigService.dbAll('SELECT * FROM digital_signature_providers ORDER BY id ASC'),
            dsigService.listCertificates(),
            dsigService.getCapabilitiesMatrix(),
            dsigService.dbAll('SELECT * FROM digital_signature_audit_logs ORDER BY id DESC LIMIT 40')
        ]);

        const hasSec = (k, envK) => Boolean((envK && process.env[envK]) || (secretManager.resolveSecret && secretManager.resolveSecret(k)));
        const secretPresence = {
            psreApiKeySet: hasSec('digital_signature.psre_api_key', 'PSRE_API_KEY'),
            psreClientSecretSet: hasSec('digital_signature.psre_client_secret', 'PSRE_CLIENT_SECRET'),
            psrePassphraseSet: hasSec('digital_signature.psre_passphrase', 'PSRE_PASSPHRASE'),
            tsaPasswordSet: hasSec('digital_signature.tsa_password', 'TSA_AUTH_PASSWORD'),
            keystorePassphraseSet: hasSec('digital_signature.keystore_passphrase', 'PDF_SIGN_P12_PASSPHRASE')
        };

        res.render('admin/digital-signature/settings', {
            ...commonViewLocals(req, 'digital-signature-settings', 'Pengaturan Sertifikat Digital, PSrE & TSA'),
            providers,
            signerCerts: allCerts.filter((c) => c.certRole === 'signer'),
            trustedCaCerts: allCerts.filter((c) => c.isTrustedCa),
            capabilities,
            localPki: dsigService.getLocalPkiStatus(),
            secretPresence,
            auditLogs
        });
    } catch (err) {
        res.status(500).render('error', { message: 'Gagal memuat pengaturan Digital Signature: ' + err.message });
    }
}

router.get('/settings', renderSettingsPage);

/* ==========================================================================
   REST API ENDPOINTS
   ========================================================================== */

// POST /api/inspect — Validate uploaded PDF & return metadata, page count, dimensions, existing sigs
router.post('/api/inspect', dsigRateLimit(30), pdfUpload.single('pdf_file'), async (req, res) => {
    try {
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ success: false, message: 'Pilih file PDF terlebih dahulu.' });
        }
        const provider = await dsigService.getDefaultProvider();
        const maxBytes = Math.max(1, Number((provider && provider.max_pdf_size_mb) || 25)) * 1024 * 1024;

        const meta = await inspectAndValidatePdf(req.file.buffer, {
            maxSizeBytes: maxBytes,
            rejectDangerousActions: true
        });

        res.json({
            success: true,
            data: {
                filename: req.file.originalname,
                fileSize: meta.fileSize,
                pdfVersion: meta.pdfVersion,
                sha256: meta.sha256,
                pageCount: meta.pageCount,
                pages: meta.pages.map((p) => ({ pageNumber: p.pageNumber, width: p.width, height: p.height })),
                existingSignatureCount: meta.existingSignatureCount,
                usesXrefStream: meta.usesXrefStream
            }
        });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// POST /api/sign — Full Multi-Step Authenticated Cryptographic Signing
router.post('/api/sign', dsigRateLimit(15), pdfUpload.single('pdf_file'), async (req, res) => {
    try {
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ success: false, message: 'File dokumen PDF wajib diunggah.' });
        }

        const mime = String(req.file.mimetype || '').toLowerCase();
        if (mime && mime !== 'application/pdf' && mime !== 'application/x-pdf' && mime !== 'application/octet-stream') {
            return res.status(400).json({ success: false, message: `MIME type tidak diizinkan (${mime}). Hanya file PDF yang diterima.` });
        }

        const consentConfirmed = req.body.consent_confirmed === 'true' || req.body.consent_confirmed === true || req.body.consent_confirmed === '1';
        if (!consentConfirmed) {
            return res.status(400).json({
                success: false,
                message: 'Anda wajib mencentang persetujuan eksplisit penandatanganan dokumen sebelum proses kriptografi dijalankan.'
            });
        }

        const authCheck = await authenticateSignerSession(req, req.body.admin_password);
        if (!authCheck.ok) {
            await dsigService.appendAuditLog({
                action: 'SIGN_AUTH_FAILED',
                actorId: req.session?.adminId,
                actorUsername: req.session?.adminUser || 'admin',
                ipAddress: resolveTrustedClientIp(req),
                status: 'DENIED',
                summary: `Autentikasi ulang penandatangan gagal untuk file "${req.file.originalname}"`
            });
            return res.status(401).json({ success: false, message: authCheck.message });
        }

        let visualRect = null;
        if (req.body.visual_mode === 'visible' && req.body.visual_rect) {
            try {
                const parsed = typeof req.body.visual_rect === 'string' ? JSON.parse(req.body.visual_rect) : req.body.visual_rect;
                if (Array.isArray(parsed) && parsed.length === 4 && parsed.every((n) => Number.isFinite(Number(n)))) {
                    visualRect = parsed.map(Number);
                }
            } catch (_) {}
        }

        const requestedLevel = String(req.body.pades_level || 'B-LT').toUpperCase();
        const caps = await dsigService.getCapabilitiesMatrix();
        if (caps.levels[requestedLevel] && !caps.levels[requestedLevel].supported) {
            return res.status(400).json({
                success: false,
                message: `Tingkat PAdES ${requestedLevel} belum dapat diklaim: ${caps.levels[requestedLevel].reason}`
            });
        }

        const actor = buildActor(req);
        const result = await dsigService.signPdfDocument(req.file.buffer, {
            docType: 'uploaded_pdf',
            docTitle: String(req.body.doc_title || req.file.originalname).trim().slice(0, 200),
            docNumber: String(req.body.doc_number || '').trim().slice(0, 120),
            originalFilename: req.file.originalname,
            providerCode: req.body.provider_code || null,
            certificateId: req.body.certificate_id ? Number(req.body.certificate_id) : null,
            keystorePassphrase: req.body.keystore_passphrase || null,
            psreNik: String(req.body.psre_nik || '').trim(),
            psrePassphrase: String(req.body.psre_passphrase || ''),
            requestedPadesLevel: requestedLevel,
            enableTsa: req.body.enable_tsa !== 'false',
            enableLtv: req.body.enable_ltv !== 'false',
            reason: String(req.body.reason || 'Dokumen Resmi MediaTech Digital').trim().slice(0, 220),
            location: String(req.body.location || 'Indonesia').trim().slice(0, 120),
            notes: String(req.body.notes || '').trim().slice(0, 500),
            visualPage: Number(req.body.visual_page) || 1,
            visualRect,
            consentConfirmed: true,
            authMethod: authCheck.method,
            actor,
            persistFiles: true
        });

        res.json({
            success: true,
            message: `Dokumen berhasil ditandatangani secara kriptografis (${result.actualPadesLevel}).`,
            data: {
                documentId: result.documentId,
                docUid: result.docUid,
                verifyCode: result.verifyCode,
                signedFilename: result.signedFilename,
                downloadUrl: `/admin/digital-signature/documents/${result.documentId}/download`,
                detailUrl: `/admin/digital-signature/api/documents/${result.documentId}`,
                originalSha256: result.originalSha256,
                signedSha256: result.signedSha256,
                actualPadesLevel: result.actualPadesLevel,
                signature: result.signature,
                summary: result.verification.summary,
                dss: result.verification.dss
            }
        });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// POST /api/verify — Independent Cryptographic PDF Verification
router.post('/api/verify', dsigRateLimit(25), pdfUpload.single('pdf_file'), async (req, res) => {
    try {
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ success: false, message: 'Unggah file PDF yang ingin diverifikasi.' });
        }
        const actor = buildActor(req);
        const report = await dsigService.verifyUploadedPdf(req.file.buffer, {
            filename: req.file.originalname,
            checkLiveRevocation: req.body.check_live_revocation !== 'false',
            actor
        });

        res.json({
            success: true,
            data: {
                ...report,
                filename: req.file.originalname,
                reportDownloadUrl: `/admin/digital-signature/api/validations/${report.validationId}/report`
            }
        });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// GET /api/validations/:id/report — Download Verification Report (PDF or JSON)
router.get('/api/validations/:id/report', async (req, res) => {
    try {
        await dsigService.ensureReady();
        const row = await dsigService.dbGet('SELECT * FROM digital_signature_validations WHERE id = ?', [Number(req.params.id)]);
        if (!row) return res.status(404).json({ success: false, message: 'Laporan verifikasi tidak ditemukan.' });

        const report = JSON.parse(row.report_json);
        if (req.query.format === 'json') {
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Content-Disposition', `attachment; filename="Verification-Report-${row.id}.json"`);
            return res.send(JSON.stringify({ id: row.id, filename: row.filename, verifiedAt: row.verified_at, ...report }, null, 2));
        }

        // Generate clean PDF Verification Audit Report
        const doc = new PDFDocument({ size: 'A4', margin: 42 });
        const chunks = [];
        doc.on('data', (c) => chunks.push(c));
        doc.font('Helvetica-Bold').fontSize(15).fillColor('#0F172A').text('LAPORAN VERIFIKASI TANDA TANGAN ELEKTRONIK PDF (PAdES)');
        doc.moveDown(0.3);
        doc.font('Helvetica').fontSize(9).fillColor('#475569')
            .text(`${getSetting('company_header', 'MediaTech Digital')}  |  ID Pemeriksaan: #${row.id}  |  Waktu Periksa: ${row.verified_at} WIB`);
        doc.moveDown(0.8);

        doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#0F172A').text('1. Ringkasan Dokumen & Kriptografi');
        doc.moveDown(0.3);
        const s = report.summary || {};
        const kv = [
            ['Nama File', row.filename || '-'],
            ['SHA-256 Dokumen', row.file_sha256 || '-'],
            ['Jumlah Signature', `${report.signatureCount || 0} Signature, ${report.docTimestampCount || 0} Document Timestamp`],
            ['Keaslian Dokumen', s.keaslianDokumen || '-'],
            ['Keutuhan Dokumen', s.keutuhanDokumen || '-'],
            ['Identitas Penandatangan', s.identitasPenandatangan || '-'],
            ['Waktu Tanda Tangan', s.waktuTandaTangan || '-'],
            ['Status Timestamp TSA', s.statusTimestamp || '-'],
            ['Validasi Jangka Panjang (LTV)', s.ltvStatus || '-'],
            ['Tingkat PAdES Aktual', s.tingkatPades || '-'],
            ['Rantai Sertifikat', s.rantaiSertifikat || '-'],
            ['Document Security Store (DSS)', report.dss && report.dss.present ? `Tersedia (${report.dss.certCount} Cert, ${report.dss.ocspCount} OCSP, ${report.dss.crlCount} CRL)` : 'Tidak Tersedia']
        ];
        doc.font('Helvetica').fontSize(9);
        for (const [k, v] of kv) {
            doc.font('Helvetica-Bold').fillColor('#334155').text(`${k}: `, { continued: true });
            doc.font('Helvetica').fillColor('#0F172A').text(String(v));
        }

        if (Array.isArray(report.signatures) && report.signatures.length > 0) {
            doc.moveDown(0.8);
            doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#0F172A').text('2. Rincian Setiap Tanda Tangan (Signature)');
            for (const sig of report.signatures) {
                doc.moveDown(0.4);
                doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#1D4ED8').text(`Signature #${sig.index} — ${sig.padesLevel}`);
                doc.font('Helvetica').fontSize(8.5).fillColor('#1E293B');
                doc.text(`Penandatangan: ${sig.signerName || '-'} (${sig.signerOrg || '-'})`);
                doc.text(`Issuer Sertifikat: ${sig.certIssuer || '-'} ${sig.isSelfSigned ? '[SELF-SIGNED]' : ''}`);
                doc.text(`Fingerprint SHA-256: ${sig.certFingerprintSha256 || '-'}`);
                doc.text(`SubFilter & Algoritma: /${sig.subFilter} | ${sig.signatureAlgorithm || '-'} | Digest: ${sig.hashAlgorithm || '-'}`);
                doc.text(`ByteRange: [${(sig.byteRange || []).join(' ')}] | ESSCertIDv2: ${sig.hasSigningCertV2 ? 'Ya' : 'Tidak'}`);
                doc.text(`Waktu Klaim (/M): ${sig.claimedSigningTime || '-'} | Trusted Timestamp TSA: ${sig.trustedTimestamp ? sig.trustedTimestamp + ' (' + sig.tsaIssuer + ')' : 'Tidak Tersedia'}`);
                doc.text(`Status Rantai: ${sig.chainStatus} | Revokasi OCSP/CRL: ${sig.revocationStatus} (${sig.revocationMethod}) | LTV: ${sig.ltvStatus}`);
            }
        }

        doc.end();
        await new Promise((r) => doc.on('end', r));
        const pdfOut = Buffer.concat(chunks);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="Laporan-Verifikasi-TTE-${row.id}.pdf"`);
        return res.send(pdfOut);
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// GET /api/documents/:id — Document & Signature Cryptographic Inspection Detail
router.get('/api/documents/:id', async (req, res) => {
    try {
        const detail = await dsigService.getDocumentDetail(req.params.id);
        if (!detail) return res.status(404).json({ success: false, message: 'Dokumen tidak ditemukan.' });
        res.json({ success: true, data: detail });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// GET /documents/:id/download — Secure Signed PDF Download & Optional Live Re-verify
router.get('/documents/:id/download', async (req, res) => {
    try {
        const detail = await dsigService.getDocumentDetail(req.params.id);
        if (!detail || !detail.document) {
            return res.status(404).type('text').send('Dokumen bertanda tangan tidak ditemukan.');
        }
        const absPath = dsigService.getSignedFileAbsolutePath(detail.document);
        if (!absPath) {
            return res.status(404).type('text').send('File PDF bertanda tangan tidak tersedia pada penyimpanan arsip.');
        }
        const filename = detail.document.signed_filename || 'signed-document.pdf';
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/"/g, '')}"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return fs.createReadStream(absPath).pipe(res);
    } catch (err) {
        res.status(500).type('text').send('Gagal mengunduh dokumen.');
    }
});

// POST /api/documents/:id/reverify — Re-verify stored signed PDF against current Trust Store & OCSP/CRL
router.post('/api/documents/:id/reverify', async (req, res) => {
    try {
        const detail = await dsigService.getDocumentDetail(req.params.id);
        if (!detail || !detail.document) return res.status(404).json({ success: false, message: 'Dokumen tidak ditemukan.' });
        const absPath = dsigService.getSignedFileAbsolutePath(detail.document);
        if (!absPath) return res.status(404).json({ success: false, message: 'File PDF arsip tidak tersedia di disk.' });

        const buf = fs.readFileSync(absPath);
        const report = await dsigService.verifyUploadedPdf(buf, {
            filename: detail.document.signed_filename,
            checkLiveRevocation: true,
            actor: buildActor(req)
        });
        res.json({ success: true, data: report });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

/* ==========================================================================
   SETTINGS, CERTIFICATE & PSrE MANAGEMENT API
   ========================================================================== */

// POST /api/settings/provider — Update PSrE / TSA / LTV Configuration
router.post('/api/settings/provider', async (req, res) => {
    try {
        await dsigService.ensureReady();
        const b = req.body || {};
        const code = String(b.provider_code || 'local_pkcs12').trim();
        const existing = await dsigService.dbGet('SELECT * FROM digital_signature_providers WHERE provider_code = ?', [code]);
        if (!existing) return res.status(404).json({ success: false, message: 'Provider tidak ditemukan.' });

        const setAsDefault = b.is_default === true || b.is_default === 'true' || b.is_default === '1';
        if (setAsDefault) {
            await dsigService.dbRun('UPDATE digital_signature_providers SET is_default = 0');
        }

        await dsigService.dbRun(
            `UPDATE digital_signature_providers
             SET is_enabled = ?,
                 is_default = ?,
                 api_base_url = ?,
                 api_client_id = ?,
                 auth_scheme = ?,
                 tsa_url = ?,
                 tsa_username = ?,
                 ocsp_override_url = ?,
                 crl_override_url = ?,
                 default_pades_level = ?,
                 ltv_enabled = ?,
                 require_tsa = ?,
                 max_pdf_size_mb = ?,
                 retention_days = ?,
                 default_reason = ?,
                 default_location = ?,
                 updated_at = datetime('now', '+7 hours')
             WHERE provider_code = ?`,
            [
                (b.is_enabled === true || b.is_enabled === 'true' || b.is_enabled === '1' || setAsDefault) ? 1 : 0,
                setAsDefault ? 1 : existing.is_default,
                String(b.api_base_url || '').trim() || null,
                String(b.api_client_id || '').trim() || null,
                String(b.auth_scheme || 'bearer').trim(),
                String(b.tsa_url || '').trim() || null,
                String(b.tsa_username || '').trim() || null,
                String(b.ocsp_override_url || '').trim() || null,
                String(b.crl_override_url || '').trim() || null,
                ['B-B', 'B-T', 'B-LT', 'B-LTA'].includes(String(b.default_pades_level || '').toUpperCase())
                    ? String(b.default_pades_level).toUpperCase()
                    : 'B-LT',
                (b.ltv_enabled === false || b.ltv_enabled === 'false') ? 0 : 1,
                (b.require_tsa === true || b.require_tsa === 'true' || b.require_tsa === '1') ? 1 : 0,
                Math.min(100, Math.max(1, Number(b.max_pdf_size_mb) || 25)),
                Math.max(30, Number(b.retention_days) || 3650),
                String(b.default_reason || 'Dokumen Resmi MediaTech Digital').trim().slice(0, 200),
                String(b.default_location || 'Indonesia').trim().slice(0, 120),
                code
            ]
        );

        // Save secrets strictly through secretManager (never plaintext in DB!)
        const secretFields = [
            ['psre_api_key', 'digital_signature.psre_api_key'],
            ['psre_client_secret', 'digital_signature.psre_client_secret'],
            ['psre_passphrase', 'digital_signature.psre_passphrase'],
            ['tsa_password', 'digital_signature.tsa_password']
        ];
        for (const [bodyKey, managedKey] of secretFields) {
            if (typeof b[bodyKey] === 'string' && b[bodyKey].trim() !== '' && !secretManager.isMaskedSecretValue(b[bodyKey])) {
                secretManager.updateManagedSecret(managedKey, b[bodyKey].trim());
            }
        }

        const actor = buildActor(req);
        await dsigService.appendAuditLog({
            action: 'UPDATE_PROVIDER_SETTINGS',
            providerCode: code,
            actorId: actor.id,
            actorUsername: actor.username,
            ipAddress: actor.ip,
            summary: `Memperbarui konfigurasi provider Digital Signature "${existing.provider_name}"`
        });

        res.json({ success: true, message: 'Pengaturan provider Digital Signature & TSA berhasil disimpan.' });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// POST /api/settings/test-connection — Live Test PSrE & RFC 3161 TSA Connection
router.post('/api/settings/test-connection', dsigRateLimit(10), async (req, res) => {
    try {
        const code = String(req.body?.provider_code || 'local_pkcs12').trim();
        const out = await dsigService.testProviderAndTsaConnection(code, buildActor(req));
        res.json({ success: true, data: out });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// POST /api/certificates/regenerate-self-signed — Regenerate X.509v3 Compliant Local Self-Signed Signer Certificate
router.post('/api/certificates/regenerate-self-signed', dsigRateLimit(5), async (req, res) => {
    try {
        const cert = await dsigService.regenerateLocalSelfSignedSigner({
            commonName: String(req.body?.common_name || '').trim(),
            organization: String(req.body?.organization || '').trim(),
            signerTitle: String(req.body?.signer_title || '').trim(),
            actor: buildActor(req)
        });
        res.json({
            success: true,
            message: `Sertifikat Self-Signed X.509v3 baru ("${cert.commonName}") berhasil dibuat & diaktifkan.`,
            data: cert
        });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// POST /api/certificates/import-p12 — Upload & Encrypt PKCS#12 (.p12 / .pfx) Signer Certificate
router.post('/api/certificates/import-p12', dsigRateLimit(10), certUpload.single('p12_file'), async (req, res) => {
    try {
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ success: false, message: 'Pilih file sertifikat PKCS#12 (.p12 / .pfx).' });
        }
        const cert = await dsigService.importPkcs12Signer({
            p12Buffer: req.file.buffer,
            passphrase: String(req.body.passphrase || ''),
            label: String(req.body.label || '').trim(),
            signerTitle: String(req.body.signer_title || '').trim(),
            setAsDefault: req.body.set_default !== 'false',
            trustBundledCa: req.body.trust_bundled_ca === 'true' || req.body.trust_bundled_ca === '1',
            actor: buildActor(req)
        });
        res.json({
            success: true,
            message: `Sertifikat penandatangan "${cert.commonName}" berhasil dienkripsi dan disimpan.`,
            data: cert
        });
    } catch (err) {
        res.status(400).json({ success: false, message: 'Gagal mengimpor PKCS#12: ' + err.message });
    }
});

// POST /api/certificates/import-ca — Upload Trusted Root / Intermediate / PSrE CA (.pem / .crt / .cer)
router.post('/api/certificates/import-ca', dsigRateLimit(10), certUpload.single('ca_file'), async (req, res) => {
    try {
        const buf = (req.file && req.file.buffer)
            ? req.file.buffer
            : (req.body.pem_text ? Buffer.from(String(req.body.pem_text).trim(), 'utf8') : null);
        if (!buf) {
            return res.status(400).json({ success: false, message: 'Unggah file sertifikat CA (.pem/.crt/.cer) atau tempel teks PEM.' });
        }
        const cert = await dsigService.importTrustedCaCertificate({
            pemOrDerBuffer: buf,
            label: String(req.body.label || '').trim(),
            certRole: String(req.body.cert_role || 'root_ca').trim(),
            actor: buildActor(req)
        });
        res.json({
            success: true,
            message: `Sertifikat CA tepercaya "${cert.commonName}" berhasil ditambahkan ke Trust Store.`,
            data: cert
        });
    } catch (err) {
        res.status(400).json({ success: false, message: 'Gagal mengimpor sertifikat CA: ' + err.message });
    }
});

// POST /api/certificates/:id/set-default — Activate Default Signer Certificate
router.post('/api/certificates/:id/set-default', async (req, res) => {
    try {
        const id = Number(req.params.id);
        const row = await dsigService.dbGet(`SELECT * FROM digital_signature_certificates WHERE id = ? AND cert_role = 'signer'`, [id]);
        if (!row) return res.status(404).json({ success: false, message: 'Sertifikat penandatangan tidak ditemukan.' });

        await dsigService.dbRun(`UPDATE digital_signature_certificates SET is_default = 0 WHERE cert_role = 'signer'`);
        await dsigService.dbRun(`UPDATE digital_signature_certificates SET is_default = 1, is_active = 1 WHERE id = ?`, [id]);

        const actor = buildActor(req);
        await dsigService.appendAuditLog({
            action: 'SET_DEFAULT_SIGNER_CERT',
            certificateId: id,
            actorId: actor.id,
            actorUsername: actor.username,
            ipAddress: actor.ip,
            summary: `Mengatur sertifikat default penandatangan ke "${row.common_name}"`
        });
        res.json({ success: true, message: `Sertifikat "${row.common_name}" dijadikan penandatangan utama.` });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// DELETE /api/certificates/:id — Deactivate / Remove Certificate from Active Pool
router.delete('/api/certificates/:id', async (req, res) => {
    try {
        const id = Number(req.params.id);
        const row = await dsigService.dbGet(`SELECT * FROM digital_signature_certificates WHERE id = ?`, [id]);
        if (!row) return res.status(404).json({ success: false, message: 'Sertifikat tidak ditemukan.' });

        await dsigService.dbRun(`UPDATE digital_signature_certificates SET is_active = 0, is_default = 0 WHERE id = ?`, [id]);
        const actor = buildActor(req);
        await dsigService.appendAuditLog({
            action: 'DEACTIVATE_CERTIFICATE',
            certificateId: id,
            actorId: actor.id,
            actorUsername: actor.username,
            ipAddress: actor.ip,
            summary: `Menonaktifkan sertifikat "${row.common_name}" (${row.cert_role})`
        });
        res.json({ success: true, message: 'Sertifikat berhasil dinonaktifkan.' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST /api/local-pki/rotate — Generate / Rotate Local 3-Tier PKI (Root -> Issuing -> Signer + CRL/OCSP)
router.post('/api/local-pki/rotate', dsigRateLimit(5), async (req, res) => {
    try {
        const b = req.body || {};
        const out = await dsigService.rotateLocalThreeTierPki({
            commonName: String(b.common_name || '').trim(),
            organization: String(b.organization || '').trim(),
            publicBaseUrl: String(b.public_base_url || '').trim(),
            signerTitle: String(b.signer_title || '').trim(),
            actor: buildActor(req)
        });
        res.json({
            success: true,
            message: `Hierarki PKI Lokal 3-Tier (${out.certificate.commonName} ← ${out.localPki.issuingCommonName} ← ${out.localPki.rootCommonName}) berhasil dibuat & dienkripsi.`,
            data: out
        });
    } catch (err) {
        res.status(400).json({ success: false, message: 'Gagal membuat PKI 3-Tier: ' + err.message });
    }
});

// POST /api/local-pki/refresh-crl — Immediately re-sign X.509v2 Root & Issuing CRLs (30-day window)
router.post('/api/local-pki/refresh-crl', dsigRateLimit(10), async (req, res) => {
    try {
        const out = await dsigService.refreshLocalPkiCrlsNow({ actor: buildActor(req) });
        res.json({
            success: true,
            message: `CRL #${out.crlNumber} berhasil diperbarui (berlaku s/d ${out.nextUpdate.slice(0, 10)}).`,
            data: out
        });
    } catch (err) {
        res.status(400).json({ success: false, message: 'Gagal memperbarui CRL: ' + err.message });
    }
});

module.exports = { router, renderSettingsPage };
