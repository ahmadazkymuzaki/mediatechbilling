/**
 * Mandatory Enterprise Digital Signature & PAdES Cryptographic Test Suite
 *
 * Covers Tests 1–8 from Master Prompt:
 *  - Test 1: Registration Form PDF generation + PAdES signing + verification
 *  - Test 2: Invoice PDF generation + PAdES signing + content revision hash + verification
 *  - Test 3: External PDF (PDF 1.7 XRef Stream via pdf-lib) + visible signature + re-verification
 *  - Test 4: Post-signing tampering detection (byte mutation & incremental content stream attack)
 *  - Test 5: Invalid certificates (Expired cert, Self-signed/Unknown CA, Revoked cert via signed X.509 CRL)
 *  - Test 6: RFC 3161 Electronic Timestamp (Live TSA success, TSA timeout fallback, malformed TSA rejection)
 *  - Test 7: Long-Term Validation (/DSS + /VRI + CRL + /DocTimeStamp -> offline PAdES B-LT & B-LTA verification)
 *  - Test 8: Multiple Sequential Signatures (Signature #1 remains 100% valid after Signature #2)
 */
process.env.ALLOW_LOCAL_PKI_ENDPOINTS = '1';
process.env.NO_PROXY = '127.0.0.1,localhost';
process.env.no_proxy = '127.0.0.1,localhost';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const http = require('http');
const crypto = require('crypto');
const forge = require('node-forge');
const PDFKitDoc = require('pdfkit');
const { PDFDocument: PdfLibDoc, StandardFonts } = require('pdf-lib');

const { asn1ToDerBuffer, makeOidNode, makeAlgorithmIdentifier, inspectX509Certificate, OIDS } = require('../services/digitalSignature/asn1Utils');
const { collectCompleteLtvMaterial, buildOcspRequest, parseAndVerifyOcspResponse, parseAndVerifyCrl } = require('../services/digitalSignature/revocationService');
const { requestTrustedTimestamp } = require('../services/digitalSignature/tsaClient');
const { buildPadesCmsSignature, extractIdentityFromPkcs12 } = require('../services/digitalSignature/cadesEngine');
const { signPdfIncrementally, appendDssLtvRevision, appendDocumentTimestampRevision } = require('../services/digitalSignature/pdfIncrementalEngine');
const { verifyPdfSignatures, extractRawPdfSignatures, extractDssMaterial, trimDerPaddingZeros } = require('../services/digitalSignature/pdfVerifierService');
const { generateLocalTestingPkcs12 } = require('../services/digitalSignature/psreProviderRegistry');
const localPki = require('../services/digitalSignature/localPkiManager');
const dsigService = require('../services/digitalSignature/digitalSignatureService');
const invoicePdfService = require('../services/invoicePdfService');
const registrationFormService = require('../services/registrationFormService');

function makePdfKitSample(text = 'MediaTech Billing Sample Contract', pages = 1) {
    return new Promise((resolve) => {
        const doc = new PDFKitDoc({ size: 'A4', bufferPages: true });
        const chunks = [];
        doc.on('data', (c) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        for (let i = 0; i < pages; i++) {
            if (i > 0) doc.addPage();
            doc.fontSize(14).text(`${text} — Halaman ${i + 1}`, 50, 70);
            doc.link(50, 100, 150, 20, 'https://mediatechdigital.net');
        }
        doc.end();
    });
}

async function makeExternalXrefStreamPdf() {
    const pdfDoc = await PdfLibDoc.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const p1 = pdfDoc.addPage([595.28, 841.89]);
    p1.drawText('External Uploaded PDF 1.7 (Compressed XRef Stream)', { x: 50, y: 760, size: 14, font });
    const p2 = pdfDoc.addPage([595.28, 841.89]);
    p2.drawText('Halaman Kedua untuk Area Tanda Tangan Visual', { x: 50, y: 760, size: 13, font });
    const bytes = await pdfDoc.save({ useObjectStreams: true });
    return Buffer.from(bytes);
}

/**
 * Generates a realistic 2-tier X.509 PKI (Root CA -> Signer Cert & Revoked Signer Cert) + signed X.509 CRL!
 */
function buildTestPkiWithCrl(crlUrl) {
    // 1. Root CA
    const rootKeys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
    const rootCert = forge.pki.createCertificate();
    rootCert.publicKey = rootKeys.publicKey;
    rootCert.serialNumber = '0100';
    rootCert.validity.notBefore = new Date(Date.now() - 86400000);
    rootCert.validity.notAfter = new Date(Date.now() + 3650 * 86400000);
    const rootAttrs = [
        { name: 'commonName', value: 'MediaTech Test Root CA (Non-Production)' },
        { name: 'organizationName', value: 'MediaTech PKI Lab' },
        { name: 'countryName', value: 'ID' }
    ];
    rootCert.setSubject(rootAttrs);
    rootCert.setIssuer(rootAttrs);
    rootCert.setExtensions([
        { name: 'basicConstraints', cA: true, critical: true },
        { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true, critical: true },
        { name: 'subjectKeyIdentifier' }
    ]);
    rootCert.sign(rootKeys.privateKey, forge.md.sha256.create());

    const makeLeaf = ({ cn, serial, notBefore, notAfter }) => {
        const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
        const cert = forge.pki.createCertificate();
        cert.publicKey = keys.publicKey;
        cert.serialNumber = serial;
        cert.validity.notBefore = notBefore;
        cert.validity.notAfter = notAfter;
        cert.setSubject([
            { name: 'commonName', value: cn },
            { name: 'organizationName', value: 'PT MediaTech Digital Indonesia' },
            { name: 'countryName', value: 'ID' }
        ]);
        cert.setIssuer(rootAttrs);

        // Encode CRLDistributionPoints DER manually for clean X.509 v3 extension
        const uriNode = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 6, false, crlUrl);
        const fullName = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [uriNode]);
        const dpName = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [fullName]);
        const dp = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [dpName]);
        const cdpSeq = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [dp]);

        cert.setExtensions([
            { name: 'basicConstraints', cA: false, critical: true },
            { name: 'keyUsage', digitalSignature: true, nonRepudiation: true, critical: true }
        ]);
        cert.extensions.push({
            id: OIDS.crlDistributionPoints,
            name: 'cRLDistributionPoints',
            critical: false,
            value: forge.asn1.toDer(cdpSeq).getBytes()
        });
        cert.sign(rootKeys.privateKey, forge.md.sha256.create());

        return {
            privateKeyObj: crypto.createPrivateKey(forge.pki.privateKeyToPem(keys.privateKey)),
            der: asn1ToDerBuffer(forge.pki.certificateToAsn1(cert)),
            pem: forge.pki.certificateToPem(cert),
            forgeKey: keys.privateKey,
            forgeCert: cert
        };
    };

    const validLeaf = makeLeaf({
        cn: 'Direktur Operasional MediaTech',
        serial: '0201',
        notBefore: new Date(Date.now() - 86400000),
        notAfter: new Date(Date.now() + 365 * 86400000)
    });

    const revokedLeaf = makeLeaf({
        cn: 'Revoked Signer Account',
        serial: '0299',
        notBefore: new Date(Date.now() - 86400000),
        notAfter: new Date(Date.now() + 365 * 86400000)
    });

    const expiredLeaf = makeLeaf({
        cn: 'Expired Signer Account',
        serial: '0288',
        notBefore: new Date(Date.now() - 400 * 86400000),
        notAfter: new Date(Date.now() - 10 * 86400000)
    });

    // Build authentic signed X.509 v2 CRL revoking serial 0x0299!
    const rootAsn1 = forge.pki.certificateToAsn1(rootCert);
    const rootSubjectNode = rootAsn1.value[0].value[5];
    const now = new Date();
    const nextUpd = new Date(Date.now() + 7 * 86400000);
    const fmtUtc = (d) => d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z';

    const revokedEntry = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, Buffer.from('0299', 'hex').toString('binary')),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTCTIME, false, fmtUtc(now))
    ]);

    const tbsCertList = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, '\x01'),
        makeAlgorithmIdentifier(OIDS.sha256WithRSAEncryption, true),
        rootSubjectNode,
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTCTIME, false, fmtUtc(now)),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTCTIME, false, fmtUtc(nextUpd)),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [revokedEntry])
    ]);

    const tbsDer = asn1ToDerBuffer(tbsCertList);
    const rootPrivObj = crypto.createPrivateKey(forge.pki.privateKeyToPem(rootKeys.privateKey));
    const crlSig = crypto.sign('sha256', tbsDer, rootPrivObj);

    const crlAsn1 = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        tbsCertList,
        makeAlgorithmIdentifier(OIDS.sha256WithRSAEncryption, true),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.BITSTRING, false, '\x00' + crlSig.toString('binary'))
    ]);

    return {
        rootPem: forge.pki.certificateToPem(rootCert),
        rootDer: asn1ToDerBuffer(rootAsn1),
        validLeaf,
        revokedLeaf,
        expiredLeaf,
        crlDer: asn1ToDerBuffer(crlAsn1)
    };
}

async function runSuite() {
    const results = [];
    const record = (name, passed, detail) => {
        results.push({ name, passed, detail });
        console.log(`${passed ? '✅ PASS' : '❌ FAIL'} | ${name} -> ${detail}`);
        if (!passed) throw new Error(`Test failed: ${name} (${detail})`);
    };

    await dsigService.ensureReady();

    // Start local HTTP mock server for CRL, malformed TSA, & slow/timeout TSA tests
    let crlPayload = Buffer.alloc(0);
    const mockServer = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            if (req.url === '/ca.crl') {
                res.writeHead(200, { 'Content-Type': 'application/pkix-crl' });
                return res.end(crlPayload);
            }
            if (req.url === '/tsa-malformed') {
                res.writeHead(200, { 'Content-Type': 'application/timestamp-reply' });
                return res.end(Buffer.from('NOT_VALID_ASN1_DER_DATA'));
            }
            if (req.url === '/tsa-timeout') {
                return setTimeout(() => { res.writeHead(504); res.end(); }, 3000);
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
    const port = mockServer.address().port;
    const pki = buildTestPkiWithCrl(`http://127.0.0.1:${port}/ca.crl`);
    crlPayload = pki.crlDer;

    try {
        // =====================================================================
        // TEST D (Test 6): RFC 3161 TSA (Live DigiCert TSA + Timeout + Malformed)
        // =====================================================================
        const liveTsa = await requestTrustedTimestamp(Buffer.from('MediaTech-PAdES-Live-TSA-Test'), {
            tsaUrl: 'http://timestamp.digicert.com',
            timeoutMs: 15000
        });
        const liveTsaReachable = liveTsa.ok;
        record(
            'TEST D1 — Live RFC 3161 TSA (DigiCert)',
            liveTsa.ok && liveTsa.status === 'VALID' && liveTsa.chainTrusted,
            liveTsa.ok ? `VALID (${liveTsa.tsaCommonName}, genTime=${liveTsa.genTime}, chainTrusted=${liveTsa.chainTrusted})` : `UNAVAILABLE (${liveTsa.reason})`
        );

        const timeoutTsa = await requestTrustedTimestamp(Buffer.from('Timeout-Test'), {
            tsaUrl: `http://127.0.0.1:${port}/tsa-timeout`,
            timeoutMs: 400
        });
        record(
            'TEST D2 — TSA Timeout Honest Status (UNAVAILABLE)',
            !timeoutTsa.ok && timeoutTsa.status === 'UNAVAILABLE',
            `status=${timeoutTsa.status}, reason="${timeoutTsa.reason}"`
        );

        const badTsa = await requestTrustedTimestamp(Buffer.from('Malformed-Test'), {
            tsaUrl: `http://127.0.0.1:${port}/tsa-malformed`,
            timeoutMs: 2000
        });
        record(
            'TEST D3 — Malformed TSA Response Rejected (INVALID)',
            !badTsa.ok && badTsa.status === 'INVALID',
            `status=${badTsa.status}, reason="${badTsa.reason}"`
        );

        // =====================================================================
        // TEST A — PAdES Baseline B-T (MediaTech Cert + DigiCert TSA, No DSS)
        // =====================================================================
        if (liveTsaReachable) {
            const sampleBT = await makePdfKitSample('Dokumen Uji Khusus PAdES Baseline B-T', 1);
            const signedBT = await dsigService.signPdfDocument(sampleBT, {
                docType: 'uploaded_pdf',
                docTitle: 'Test A — PAdES B-T',
                requestedPadesLevel: 'B-T',
                enableTsa: true,
                enableLtv: false,
                persistFiles: false
            });
            const verBT = await verifyPdfSignatures(signedBT.signedBuffer, { checkLiveRevocation: false });
            const pdfLatin1BT = signedBT.signedBuffer.toString('latin1');
            const hasPdf17AndEsic = pdfLatin1BT.includes('/Version /1.7') && pdfLatin1BT.includes('/ESIC') && pdfLatin1BT.includes('/ExtensionLevel 5');
            const sigBT = verBT.signatures[0];
            record(
                'TEST A — PAdES Baseline B-T (ETSI.CAdES.detached + ESSCertIDv2 + RFC 3161 signature-time-stamp)',
                verBT.summary.keaslianDokumen === 'Valid' &&
                verBT.summary.statusTimestamp === 'Valid' &&
                verBT.summary.tingkatPades === 'PAdES Baseline B-T' &&
                !verBT.dss.present &&
                sigBT.hasSigningCertV2 &&
                sigBT.signingCertV2Matches &&
                !sigBT.hasForbiddenSigningTimeAttr &&
                hasPdf17AndEsic,
                `PAdES=${verBT.summary.tingkatPades}, SubFilter=/${sigBT.subFilter}, TSA=${sigBT.tsaIssuer} (${sigBT.trustedTimestamp}), Catalog=/Version 1.7 + /ESIC=${hasPdf17AndEsic}`
            );
        }

        // =====================================================================
        // TEST B1 (Test 1): Formulir Registrasi Pelanggan PDF -> PAdES Baseline B-LT
        // =====================================================================
        const custRow = await dsigService.dbGet('SELECT id FROM customers ORDER BY id DESC LIMIT 1');
        let regBufferForEvidence = null;
        if (custRow) {
            const regRes = await registrationFormService.getRegistrationForm(custRow.id, { forceNew: true, actor: 'test-suite' });
            regBufferForEvidence = regRes.buffer;
            const verReg = await verifyPdfSignatures(regRes.buffer, { checkLiveRevocation: false });
            const sigReg = verReg.signatures[0];
            record(
                'TEST B1 — Formulir Registrasi Pelanggan PDF (PAdES B-LT + Offline /DSS + /VRI)',
                verReg.summary.keaslianDokumen === 'Valid' &&
                sigReg.subFilter === 'ETSI.CAdES.detached' &&
                sigReg.hasSigningCertV2 &&
                (!liveTsaReachable || (
                    verReg.summary.tingkatPades === 'PAdES Baseline B-LT' &&
                    verReg.summary.ltvStatus === 'Valid' &&
                    verReg.dss.present &&
                    (verReg.dss.ocspCount + verReg.dss.crlCount) > 0 &&
                    sigReg.hasVriForSig
                )),
                `Keaslian=${verReg.summary.keaslianDokumen}, PAdES=${verReg.summary.tingkatPades}, LTV=${verReg.summary.ltvStatus}, DSS=[Certs=${verReg.dss.certCount}, OCSPs=${verReg.dss.ocspCount}, CRLs=${verReg.dss.crlCount}, VRI=${verReg.dss.vriCount}], VRI_Key=${sigReg.vriSha1Key}`
            );
        } else {
            const sampleReg = await makePdfKitSample('Formulir Pendaftaran Simulasi', 2);
            const signedReg = await dsigService.signPdfDocument(sampleReg, { docType: 'registration', docTitle: 'Test Reg', persistFiles: false });
            regBufferForEvidence = signedReg.signedBuffer;
            const verReg = await verifyPdfSignatures(signedReg.signedBuffer, { checkLiveRevocation: false });
            const sigReg = verReg.signatures[0];
            record(
                'TEST B1 — Formulir Registrasi Pelanggan PDF (PAdES B-LT + Offline /DSS + /VRI)',
                verReg.summary.keaslianDokumen === 'Valid' &&
                (!liveTsaReachable || (verReg.summary.tingkatPades === 'PAdES Baseline B-LT' && verReg.summary.ltvStatus === 'Valid' && sigReg.hasVriForSig)),
                `Keaslian=${verReg.summary.keaslianDokumen}, PAdES=${verReg.summary.tingkatPades}, LTV=${verReg.summary.ltvStatus}, DSS=[Certs=${verReg.dss.certCount}, OCSPs=${verReg.dss.ocspCount}, CRLs=${verReg.dss.crlCount}]`
            );
        }

        // =====================================================================
        // TEST B2 (Test 2): Invoice Tagihan PDF -> PAdES Baseline B-LT
        // =====================================================================
        const invRow = await dsigService.dbGet('SELECT i.*, c.name AS customer_name, c.phone AS customer_phone, c.address AS customer_address FROM invoices i LEFT JOIN customers c ON i.customer_id = c.id ORDER BY i.id DESC LIMIT 1');
        const mockInvoice = invRow || {
            id: 99999, customer_id: 1, invoice_number: 'INV-TEST-202612', customer_name: 'Pelanggan Uji',
            amount: 165000, discount: 0, amount_paid: 0, status: 'unpaid', due_date: '2026-12-25', created_at: '2026-12-01'
        };
        const invOut = await invoicePdfService.build([mockInvoice], 'https://mediatechdigital.net');
        const verInv = await verifyPdfSignatures(invOut.buffer, { checkLiveRevocation: false });
        record(
            'TEST B2 — Invoice Tagihan PDF (PAdES B-LT + Offline /DSS)',
            verInv.summary.keaslianDokumen === 'Valid' &&
            verInv.signatures[0].subFilter === 'ETSI.CAdES.detached' &&
            (!liveTsaReachable || (verInv.summary.tingkatPades === 'PAdES Baseline B-LT' && verInv.summary.ltvStatus === 'Valid')),
            `File=${invOut.filename}, Keaslian=${verInv.summary.keaslianDokumen}, PAdES=${verInv.summary.tingkatPades}, LTV=${verInv.summary.ltvStatus}, TSA=${verInv.summary.statusTimestamp}`
        );

        // =====================================================================
        // TEST B3 (Test 3): Upload External PDF (PDF 1.7 Compressed XRef Stream) + Visible Sig + Re-open Offline
        // =====================================================================
        const extPdf = await makeExternalXrefStreamPdf();
        const extSigned = await dsigService.signPdfDocument(extPdf, {
            docType: 'uploaded_pdf',
            docTitle: 'Kontrak Eksternal PDF 1.7',
            docNumber: 'EXT/2026/003',
            originalFilename: 'external-xref-stream.pdf',
            visualPage: 2,
            visualRect: [330, 80, 550, 152],
            persistFiles: true
        });
        const reVerExt = await verifyPdfSignatures(extSigned.signedBuffer, { checkLiveRevocation: false });
        record(
            'TEST B3 — Upload External PDF (XRef Stream + Visible Stamp + Offline Re-Verification)',
            reVerExt.summary.keaslianDokumen === 'Valid' &&
            reVerExt.pageCount === 2 &&
            reVerExt.signatureCount === 1 &&
            (!liveTsaReachable || (reVerExt.summary.tingkatPades === 'PAdES Baseline B-LT' && reVerExt.summary.ltvStatus === 'Valid')),
            `Keaslian=${reVerExt.summary.keaslianDokumen}, PAdES=${reVerExt.summary.tingkatPades}, LTV=${reVerExt.summary.ltvStatus}, Pages=${reVerExt.pageCount}`
        );

        // =====================================================================
        // TEST C (Test 4): Tampered PDF Detection (Byte Modification & Post-EOF Attack)
        // =====================================================================
        const tampered1 = Buffer.from(extSigned.signedBuffer);
        const targetPos = 120; // Inside ByteRange[0..l1]
        tampered1[targetPos] = tampered1[targetPos] ^ 0xff;
        const verTamper1 = await verifyPdfSignatures(tampered1);
        record(
            'TEST C1 — Deteksi Perubahan Byte Isi PDF Setelah Signing',
            verTamper1.summary.keaslianDokumen === 'Invalid' && !verTamper1.signatures[0].digestValid,
            `Keaslian=${verTamper1.summary.keaslianDokumen}, Reason="${verTamper1.signatures[0].integrityLabel}"`
        );

        const tampered2 = Buffer.concat([extSigned.signedBuffer, Buffer.from('\n%UNAUTHORIZED_APPENDED_PAYLOAD')]);
        const verTamper2 = await verifyPdfSignatures(tampered2);
        record(
            'TEST C2 — Deteksi Penambahan Byte Ilegal Pasca-%%EOF',
            verTamper2.summary.keaslianDokumen === 'Invalid',
            `Keaslian=${verTamper2.summary.keaslianDokumen}, Reason="${verTamper2.signatures[0].integrityLabel}"`
        );

        // =====================================================================
        // TEST 5: Invalid Certificates (Self-Signed/Unknown, Expired, Revoked)
        // =====================================================================
        // 5a: Self-signed / Unknown CA must NEVER report Identitas = Valid
        record(
            'Test 5a — Sertifikat Self-Signed / Unknown CA Tidak Dianggap Terverifikasi',
            reVerExt.summary.identitasPenandatangan === 'Tidak Terverifikasi',
            `Identitas=${reVerExt.summary.identitasPenandatangan}, Rantai=${reVerExt.summary.rantaiSertifikat}`
        );

        // 5b: Expired certificate signature verification
        const basePdf5 = await makePdfKitSample('Dokumen Uji Sertifikat Expired');
        const expSign = await signPdfIncrementally(basePdf5, { subFilter: 'ETSI.CAdES.detached' }, (slices) =>
            buildPadesCmsSignature({
                contentBuffer: slices,
                privateKey: pki.expiredLeaf.privateKeyObj,
                signerCertDer: pki.expiredLeaf.der,
                chainCertsDer: [pki.rootDer]
            })
        );
        const verExpired = await verifyPdfSignatures(expSign.signedPdfBuffer, { trustedCaPems: [pki.rootPem] });
        record(
            'Test 5b — Sertifikat Kedaluwarsa Terdeteksi Invalid',
            verExpired.signatures[0].identityStatus === 'Tidak Terverifikasi' || verExpired.signatures[0].chainStatus.includes('Kedaluwarsa'),
            `ChainStatus="${verExpired.signatures[0].chainStatus}", Identity="${verExpired.signatures[0].identityStatus}"`
        );

        // 5c: Revoked certificate via live signed X.509 CRL
        const revSign = await signPdfIncrementally(basePdf5, { subFilter: 'ETSI.CAdES.detached' }, (slices) =>
            buildPadesCmsSignature({
                contentBuffer: slices,
                privateKey: pki.revokedLeaf.privateKeyObj,
                signerCertDer: pki.revokedLeaf.der,
                chainCertsDer: [pki.rootDer]
            })
        );
        const verRevoked = await verifyPdfSignatures(revSign.signedPdfBuffer, {
            trustedCaPems: [pki.rootPem],
            checkLiveRevocation: true
        });
        record(
            'Test 5c — Sertifikat Dicabut (CRL Revoked) Terdeteksi Invalid',
            verRevoked.summary.identitasPenandatangan === 'Invalid' && verRevoked.signatures[0].revocationStatus === 'REVOKED',
            `Identity=${verRevoked.summary.identitasPenandatangan}, Revocation=${verRevoked.signatures[0].revocationStatus} (${verRevoked.signatures[0].revocationMethod})`
        );

        // =====================================================================
        // TEST B4 & B5 (Test 7): Full 2-Tier CA PKI PAdES B-LT & B-LTA + Offline Verification
        // =====================================================================
        if (liveTsaReachable) {
            const ltvBase = await makeExternalXrefStreamPdf();
            const stepBT = await signPdfIncrementally(
                ltvBase,
                { subFilter: 'ETSI.CAdES.detached', signerName: 'Direktur Operasional MediaTech', visualPage: 1, visualRect: [330, 80, 550, 152] },
                (slices) => buildPadesCmsSignature({
                    contentBuffer: slices,
                    privateKey: pki.validLeaf.privateKeyObj,
                    signerCertDer: pki.validLeaf.der,
                    chainCertsDer: [pki.rootDer],
                    tsaConfig: { enabled: true, tsaUrl: 'http://timestamp.digicert.com', timeoutMs: 15000 },
                    extraTrustedCaPems: [pki.rootPem]
                })
            );
            const tsaCertInfos = (stepBT.buildOut.tsaResult && stepBT.buildOut.tsaResult.certsInfo) || [];
            const ltvMat = await collectCompleteLtvMaterial(
                [inspectX509Certificate(pki.validLeaf.der), inspectX509Certificate(pki.rootDer), ...tsaCertInfos],
                { trustedCaPems: [pki.rootPem], allowSystemRootCas: true }
            );
            const stepBLT = await appendDssLtvRevision(stepBT.signedPdfBuffer, {
                certsDer: ltvMat.certsDer,
                crlsDer: ltvMat.crlsDer,
                ocspsDer: ltvMat.ocspsDer,
                rawContentsBuffer: stepBT.rawContentsBuffer,
                signatureCmsDer: stepBT.cmsDer,
                tsaTokenDer: stepBT.buildOut.tsaResult ? stepBT.buildOut.tsaResult.tokenDer : null
            });

            // Verify B-LT completely OFFLINE (`checkLiveRevocation: false`)!
            const verBLT = await verifyPdfSignatures(stepBLT.pdfBuffer, {
                trustedCaPems: [pki.rootPem],
                checkLiveRevocation: false
            });
            record(
                'TEST B4 — 2-Tier CA PKI PAdES Baseline B-LT & Offline LTV (/DSS + OCSP + CRL + /VRI)',
                verBLT.summary.keaslianDokumen === 'Valid' &&
                verBLT.summary.identitasPenandatangan === 'Valid' &&
                verBLT.summary.ltvStatus === 'Valid' &&
                verBLT.summary.tingkatPades === 'PAdES Baseline B-LT' &&
                verBLT.signatures[0].hasVriForSig,
                `Keaslian=${verBLT.summary.keaslianDokumen}, Identitas=${verBLT.summary.identitasPenandatangan}, LTV=${verBLT.summary.ltvStatus}, PAdES=${verBLT.summary.tingkatPades}, DSS=[Certs=${verBLT.dss.certCount}, OCSPs=${verBLT.dss.ocspCount}, CRLs=${verBLT.dss.crlCount}, VRI=${verBLT.dss.vriCount}]`
            );

            // Upgrade B-LT -> B-LTA with Archival `/DocTimeStamp` (`/SubFilter /ETSI.RFC3161`)
            const stepBLTA = await appendDocumentTimestampRevision(stepBLT.pdfBuffer, (slices) =>
                requestTrustedTimestamp(slices, { tsaUrl: 'http://timestamp.digicert.com', timeoutMs: 15000 })
            );
            const verBLTA = await verifyPdfSignatures(stepBLTA.signedPdfBuffer, {
                trustedCaPems: [pki.rootPem],
                checkLiveRevocation: false
            });
            record(
                'TEST B5 — PAdES Baseline B-LTA (Incremental /DocTimeStamp ETSI.RFC3161 covering /DSS)',
                verBLTA.summary.keaslianDokumen === 'Valid' &&
                verBLTA.docTimestampCount === 1 &&
                verBLTA.docTimestamps[0].coversDss === true &&
                verBLTA.summary.tingkatPades === 'PAdES Baseline B-LTA',
                `DocTimestamps=${verBLTA.docTimestampCount}, CoversDSS=${verBLTA.docTimestamps[0].coversDss}, PAdES=${verBLTA.summary.tingkatPades}, LTV=${verBLTA.summary.ltvStatus}`
            );

            // =================================================================
            // TEST E (Test 8): Multiple Signatures (Sign PDF Twice Sequentially)
            // =================================================================
            const multiBase = await makeExternalXrefStreamPdf();
            const sig1 = await signPdfIncrementally(
                multiBase,
                { subFilter: 'ETSI.CAdES.detached', signerName: 'Penandatangan Pertama', reason: 'Persetujuan Teknis', visualPage: 1, visualRect: [50, 80, 260, 150] },
                (slices) => buildPadesCmsSignature({
                    contentBuffer: slices,
                    privateKey: pki.validLeaf.privateKeyObj,
                    signerCertDer: pki.validLeaf.der,
                    chainCertsDer: [pki.rootDer]
                })
            );
            const sig2 = await signPdfIncrementally(
                sig1.signedPdfBuffer,
                { subFilter: 'ETSI.CAdES.detached', signerName: 'Penandatangan Kedua', reason: 'Pengesahan Direktur', visualPage: 1, visualRect: [320, 80, 540, 150] },
                (slices) => buildPadesCmsSignature({
                    contentBuffer: slices,
                    privateKey: pki.validLeaf.privateKeyObj,
                    signerCertDer: pki.validLeaf.der,
                    chainCertsDer: [pki.rootDer]
                })
            );
            const verMulti = await verifyPdfSignatures(sig2.signedPdfBuffer, { trustedCaPems: [pki.rootPem] });
            record(
                'TEST E — Multiple Sequential Signatures (Incremental Revision Preservation)',
                verMulti.signatureCount === 2 &&
                verMulti.signatures[0].integrityValid &&
                verMulti.signatures[1].integrityValid &&
                verMulti.summary.keaslianDokumen === 'Valid',
                `SignatureCount=${verMulti.signatureCount}, Sig#1=${verMulti.signatures[0].documentAuthentic}, Sig#2=${verMulti.signatures[1].documentAuthentic}`
            );

            // =================================================================
            // TEST F1 — Local 3-Tier PKI Extensions (CRLDP + AIA) & Public CRL/OCSP Responder
            // =================================================================
            const h = localPki.loadLocalPkiHierarchy();
            const activeRow = await dsigService.getDefaultSignerCertificate();
            const activeInfo = inspectX509Certificate(activeRow.pem_cert);
            const issCrlDer = localPki.getPublicCrlDer('issuing', []);
            const crlParsed = parseAndVerifyCrl(issCrlDer, h.issuing.certInfo, activeInfo.serialNumber);
            const ocspReqGood = buildOcspRequest(activeInfo.der, h.issuing.der);
            const ocspRespGoodDer = localPki.handlePublicOcspRequest('issuing', ocspReqGood.reqDer, {
                knownSerials: new Set([activeInfo.serialNumber.replace(/^0+/, '')]),
                revokedSerials: new Map()
            });
            const ocspGoodParsed = parseAndVerifyOcspResponse(ocspRespGoodDer, h.issuing.certInfo, activeInfo.serialNumber);
            const ocspRespRevDer = localPki.handlePublicOcspRequest('issuing', ocspReqGood.reqDer, {
                knownSerials: new Set(),
                revokedSerials: new Map([[activeInfo.serialNumber.replace(/^0+/, ''), new Date().toISOString()]])
            });
            const ocspRevParsed = parseAndVerifyOcspResponse(ocspRespRevDer, h.issuing.certInfo, activeInfo.serialNumber);
            record(
                'TEST F1 — Local 3-Tier PKI Extensions (CRLDP/AIA) + Public CRL & RFC 6960 OCSP Responder',
                Boolean(h) &&
                !activeInfo.isSelfSigned &&
                !activeInfo.isCa &&
                activeInfo.keyUsage.digitalSignature &&
                activeInfo.keyUsage.nonRepudiation &&
                activeInfo.crlUrls.length > 0 &&
                activeInfo.ocspUrls.length > 0 &&
                activeInfo.caIssuersUrls.length > 0 &&
                crlParsed.ok && crlParsed.status === 'GOOD' &&
                ocspGoodParsed.ok && ocspGoodParsed.status === 'GOOD' &&
                ocspRevParsed.ok && ocspRevParsed.status === 'REVOKED',
                `Signer=${activeInfo.commonName}, Issuer=${activeInfo.issuerCommonName}, CRLDP=${activeInfo.crlUrls[0]}, OCSP=${activeInfo.ocspUrls[0]}, CRL=GOOD, OCSP_Good=GOOD, OCSP_Revoked=REVOKED`
            );

            // =================================================================
            // TEST F2 — Honest Self-Signed LTV Rejection (Parity with Komdigi verifyPDF)
            // =================================================================
            const ssPass = 'test-ss-pass';
            const ssP12 = generateLocalTestingPkcs12('SelfSigned Legacy Test', 'MediaTech Test', ssPass);
            const ssId = extractIdentityFromPkcs12(ssP12, ssPass);
            const ssBase = await makePdfKitSample('Dokumen Uji Self-Signed Tanpa LTV');
            const ssSig = await signPdfIncrementally(
                ssBase,
                { subFilter: 'ETSI.CAdES.detached', signerName: 'SelfSigned Legacy Test' },
                (slices) => buildPadesCmsSignature({
                    contentBuffer: slices,
                    privateKey: ssId.privateKey,
                    signerCertDer: ssId.signerCertInfo.der,
                    tsaConfig: { enabled: true, tsaUrl: 'http://timestamp.digicert.com', timeoutMs: 15000 }
                })
            );
            const ssTsaLtv = await collectCompleteLtvMaterial(ssSig.buildOut.tsaResult.certsInfo || [], { includeSystemRoots: true });
            const ssWithDss = await appendDssLtvRevision(ssSig.signedPdfBuffer, {
                certsDer: [ssId.signerCertInfo.der, ...ssTsaLtv.certsDer],
                ocspsDer: ssTsaLtv.ocspsDer,
                crlsDer: ssTsaLtv.crlsDer,
                rawContentsBuffer: ssSig.rawContentsBuffer,
                tsaTokenDer: ssSig.buildOut.tsaResult.tokenDer
            });
            const verSs = await verifyPdfSignatures(ssWithDss.pdfBuffer, { checkLiveRevocation: false });
            record(
                'TEST F2 — Honest Self-Signed LTV Rejection (Tidak Mengklaim LTV Valid Tanpa Revokasi Signer)',
                verSs.summary.keaslianDokumen === 'Valid' &&
                verSs.summary.statusTimestamp === 'Valid' &&
                verSs.summary.ltvStatus === 'Tidak Didukung' &&
                verSs.summary.tingkatPades === 'PAdES Baseline B-T' &&
                !verSs.signatures[0].signerDssRevocationOk &&
                verSs.signatures[0].tsaDssRevocationOk,
                `PAdES=${verSs.summary.tingkatPades}, LTV=${verSs.summary.ltvStatus}, SignerDssOk=${verSs.signatures[0].signerDssRevocationOk}, TsaDssOk=${verSs.signatures[0].tsaDssRevocationOk}`
            );

            // =================================================================
            // TEST F3 — Dual Chain /DSS Coverage (Signer OCSP+CRL & Live DigiCert OCSP+CRL)
            // =================================================================
            if (regBufferForEvidence) {
                const verDual = await verifyPdfSignatures(regBufferForEvidence, { checkLiveRevocation: false });
                const s0 = verDual.signatures[0];
                record(
                    'TEST F3 — Dual Chain /DSS Coverage (Signer 3-Tier OCSP+CRL & DigiCert TSA OCSP+CRL)',
                    s0.signerDssRevocationOk &&
                    s0.tsaDssRevocationOk &&
                    verDual.dss.ocspCount >= 3 &&
                    verDual.dss.crlCount >= 3 &&
                    s0.hasVriForSig &&
                    verDual.summary.ltvStatus === 'Valid',
                    `DSS=[Certs=${verDual.dss.certCount}, OCSPs=${verDual.dss.ocspCount}, CRLs=${verDual.dss.crlCount}, VRI=${verDual.dss.vriCount}], SignerDss="${s0.signerDssRevocationStatus}"`
                );

                // =============================================================
                // TEST F4 — Independent External OpenSSL 3.5 Verification
                // =============================================================
                const opensslBin = fs.existsSync('C:\\Program Files\\Git\\usr\\bin\\openssl.exe')
                    ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'
                    : null;
                if (opensslBin) {
                    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtech-pades-ossl-'));
                    try {
                        const rawSigs = extractRawPdfSignatures(regBufferForEvidence);
                        const [o1, l1, o2, l2] = rawSigs[0].byteRange;
                        const signedContent = Buffer.concat([
                            regBufferForEvidence.subarray(o1, o1 + l1),
                            regBufferForEvidence.subarray(o2, o2 + l2)
                        ]);
                        const hexStr = regBufferForEvidence.subarray(o1 + l1 + 1, o2 - 1).toString('latin1').trim();
                        const cmsDer = trimDerPaddingZeros(Buffer.from(hexStr, 'hex'));

                        const fContent = path.join(tmpDir, 'signed_slices.bin');
                        const fCms = path.join(tmpDir, 'sig.cms');
                        const fRoot = path.join(tmpDir, 'root.pem');
                        const fChain = path.join(tmpDir, 'chain.pem');
                        const fIssCrl = path.join(tmpDir, 'issuing.crl');
                        const fOcsp = path.join(tmpDir, 'signer_ocsp.der');
                        const fIss = path.join(tmpDir, 'issuing.pem');

                        fs.writeFileSync(fContent, signedContent);
                        fs.writeFileSync(fCms, cmsDer);
                        fs.writeFileSync(fRoot, h.root.pem);
                        fs.writeFileSync(fIss, h.issuing.pem);
                        fs.writeFileSync(fChain, h.issuing.pem + '\n' + h.root.pem);

                        const dssMat = await extractDssMaterial(regBufferForEvidence);
                        fs.writeFileSync(fIssCrl, dssMat.crlsDer[0]);
                        fs.writeFileSync(fOcsp, dssMat.ocspsDer[0]);

                        // 1. OpenSSL CMS detached signature cryptographic verification
                        execFileSync(opensslBin, [
                            'cms', '-verify', '-binary', '-inform', 'DER',
                            '-in', fCms, '-content', fContent,
                            '-CAfile', fChain, '-out', path.join(tmpDir, 'verified.out')
                        ], { stdio: 'pipe' });

                        // 2. OpenSSL CRL verification on embedded /DSS CRL
                        execFileSync(opensslBin, [
                            'crl', '-inform', 'DER', '-in', fIssCrl, '-CAfile', fChain, '-noout'
                        ], { stdio: 'pipe' });

                        // 3. OpenSSL OCSP verification on embedded /DSS OCSP response
                        const ocspOut = execFileSync(opensslBin, [
                            'ocsp', '-respin', fOcsp, '-issuer', fIss, '-CAfile', fChain, '-no_nonce'
                        ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

                        record(
                            'TEST F4 — Independent External OpenSSL 3.5 Verification (CMS + /DSS CRL + /DSS OCSP)',
                            true,
                            `openssl cms -verify=OK, openssl crl=OK, openssl ocsp=OK (${ocspOut.trim() || 'Response verify OK'})`
                        );
                    } finally {
                        fs.rmSync(tmpDir, { recursive: true, force: true });
                    }
                }
            }

            // Print cryptographic structure evidence block from Registration PDF (regBufferForEvidence)
            if (regBufferForEvidence) {
                const evVer = await verifyPdfSignatures(regBufferForEvidence, { checkLiveRevocation: false });
                const evSig = evVer.signatures[0];
                const rawStr = regBufferForEvidence.toString('latin1');
                const dssMatch = rawStr.match(/\/Type\s*\/DSS[\s\S]{0,260}>>/);
                const vriMatches = rawStr.match(/\/[0-9A-F]{40}\s+\d+\s+0\s+R/g) || [];
                console.log('\n--- BUKTI STRUKTUR PDF & CMS FINAL (FORMULIR REGISTRASI PAdES B-LT) ---');
                console.log('Catalog /Version & /ESIC :', rawStr.includes('/Version /1.7') && rawStr.includes('/ESIC'));
                console.log('Signature Format         :', evSig.signatureFormat, '| ByteRange:', JSON.stringify(evSig.byteRange));
                console.log('PAdES Profile Detected   :', evSig.padesLevel, '| LTV Status:', evSig.ltvStatus);
                console.log('Signer /DSS Revocation   :', evSig.signerDssRevocationStatus);
                console.log('TSA /DSS Revocation      :', evSig.tsaDssRevocationStatus);
                console.log('ESSCertIDv2 (1.2.840.113549.1.9.16.2.47):', evSig.hasSigningCertV2, '| Matched:', evSig.signingCertV2Matches);
                console.log('Signature Timestamp TSA  :', evSig.timestampStatus, '|', evSig.trustedTimestamp, '|', evSig.tsaIssuer);
                console.log('DSS Dictionary Snippet   :', dssMatch ? dssMatch[0].replace(/\s+/g, ' ') : 'N/A');
                console.log('VRI SHA-1 Entries        :', vriMatches.join(' | '));
                console.log('Expected Sig VRI Key     :', evSig.vriSha1Key, '| Matched in /VRI:', evSig.hasVriForSig);
                console.log('Signer Chain in /DSS     :', JSON.stringify(evSig.signerChain));
                console.log('TSA Chain in /DSS        :', JSON.stringify(evSig.tsaChain));
                console.log('-----------------------------------------------------------------------');
            }
        }

        console.log(`\n🎉 SEMUA ${results.length}/${results.length} PENGUJIAN KRIPTOGRAFI PAdES BERHASIL LULUS!`);
    } finally {
        mockServer.close();
    }
}

runSuite().catch((err) => {
    console.error('\n❌ TEST SUITE FAILED:', err);
    process.exit(1);
});
