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
const http = require('http');
const crypto = require('crypto');
const forge = require('node-forge');
const PDFKitDoc = require('pdfkit');
const { PDFDocument: PdfLibDoc, StandardFonts } = require('pdf-lib');

const { asn1ToDerBuffer, makeOidNode, makeAlgorithmIdentifier, OIDS } = require('../services/digitalSignature/asn1Utils');
const { requestTrustedTimestamp } = require('../services/digitalSignature/tsaClient');
const { buildPadesCmsSignature } = require('../services/digitalSignature/cadesEngine');
const { signPdfIncrementally, appendDssLtvRevision, appendDocumentTimestampRevision } = require('../services/digitalSignature/pdfIncrementalEngine');
const { verifyPdfSignatures } = require('../services/digitalSignature/pdfVerifierService');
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
        // TEST 6: RFC 3161 TSA (Live DigiCert TSA + Timeout + Malformed)
        // =====================================================================
        const liveTsa = await requestTrustedTimestamp(Buffer.from('MediaTech-PAdES-Live-TSA-Test'), {
            tsaUrl: 'http://timestamp.digicert.com',
            timeoutMs: 12000
        });
        const liveTsaReachable = liveTsa.ok;
        record(
            'Test 6a — Live RFC 3161 TSA (DigiCert)',
            liveTsa.ok && liveTsa.status === 'VALID' && liveTsa.chainTrusted,
            liveTsa.ok ? `VALID (${liveTsa.tsaCommonName}, genTime=${liveTsa.genTime}, chainTrusted=${liveTsa.chainTrusted})` : `UNAVAILABLE (${liveTsa.reason})`
        );

        const timeoutTsa = await requestTrustedTimestamp(Buffer.from('Timeout-Test'), {
            tsaUrl: `http://127.0.0.1:${port}/tsa-timeout`,
            timeoutMs: 400
        });
        record(
            'Test 6b — TSA Timeout Honest Status',
            !timeoutTsa.ok && timeoutTsa.status === 'UNAVAILABLE',
            `status=${timeoutTsa.status}, reason="${timeoutTsa.reason}"`
        );

        const badTsa = await requestTrustedTimestamp(Buffer.from('Malformed-Test'), {
            tsaUrl: `http://127.0.0.1:${port}/tsa-malformed`,
            timeoutMs: 2000
        });
        record(
            'Test 6c — Malformed TSA Response Rejected',
            !badTsa.ok && badTsa.status === 'INVALID',
            `status=${badTsa.status}, reason="${badTsa.reason}"`
        );

        // =====================================================================
        // TEST 1: Registration Form PDF Generation + PAdES Signing + Verification
        // =====================================================================
        const custRow = await dsigService.dbGet('SELECT id FROM customers ORDER BY id DESC LIMIT 1');
        if (custRow) {
            const regRes = await registrationFormService.getRegistrationForm(custRow.id, { forceNew: true, actor: 'test-suite' });
            const verReg = await verifyPdfSignatures(regRes.buffer);
            record(
                'Test 1 — Formulir Registrasi Pelanggan PDF',
                verReg.summary.keaslianDokumen === 'Valid' &&
                verReg.signatures[0].subFilter === 'ETSI.CAdES.detached' &&
                verReg.signatures[0].hasSigningCertV2 &&
                verReg.signatures[0].padesLevel.startsWith('PAdES Baseline'),
                `Keaslian=${verReg.summary.keaslianDokumen}, PAdES=${verReg.summary.tingkatPades}, TSA=${verReg.summary.statusTimestamp}, Identitas=${verReg.summary.identitasPenandatangan}`
            );
        } else {
            const sampleReg = await makePdfKitSample('Formulir Pendaftaran Simulasi', 2);
            const signedReg = await dsigService.signPdfDocument(sampleReg, { docType: 'registration', docTitle: 'Test Reg', persistFiles: false });
            record(
                'Test 1 — Formulir Registrasi Pelanggan PDF',
                signedReg.verification.summary.keaslianDokumen === 'Valid' && signedReg.actualPadesLevel.startsWith('PAdES Baseline'),
                `Keaslian=${signedReg.verification.summary.keaslianDokumen}, PAdES=${signedReg.actualPadesLevel}`
            );
        }

        // =====================================================================
        // TEST 2: Invoice Tagihan PDF + PAdES Signing + Verification
        // =====================================================================
        const invRow = await dsigService.dbGet('SELECT i.*, c.name AS customer_name, c.phone AS customer_phone, c.address AS customer_address FROM invoices i LEFT JOIN customers c ON i.customer_id = c.id ORDER BY i.id DESC LIMIT 1');
        const mockInvoice = invRow || {
            id: 99999, customer_id: 1, invoice_number: 'INV-TEST-202612', customer_name: 'Pelanggan Uji',
            amount: 165000, discount: 0, amount_paid: 0, status: 'unpaid', due_date: '2026-12-25', created_at: '2026-12-01'
        };
        const invOut = await invoicePdfService.build([mockInvoice], 'https://mediatechdigital.net');
        const verInv = await verifyPdfSignatures(invOut.buffer);
        record(
            'Test 2 — Invoice Tagihan PDF',
            verInv.summary.keaslianDokumen === 'Valid' &&
            verInv.signatures[0].subFilter === 'ETSI.CAdES.detached' &&
            verInv.signatures[0].padesLevel.startsWith('PAdES Baseline'),
            `File=${invOut.filename}, Keaslian=${verInv.summary.keaslianDokumen}, PAdES=${verInv.summary.tingkatPades}, TSA=${verInv.summary.statusTimestamp}`
        );

        // =====================================================================
        // TEST 3: Upload External PDF (PDF 1.7 Compressed XRef Stream) + Visible Sig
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
        const reVerExt = await verifyPdfSignatures(extSigned.signedBuffer);
        record(
            'Test 3 — Upload External PDF (XRef Stream + Visible Stamp)',
            reVerExt.summary.keaslianDokumen === 'Valid' && reVerExt.pageCount === 2 && reVerExt.signatureCount === 1,
            `Keaslian=${reVerExt.summary.keaslianDokumen}, PAdES=${reVerExt.summary.tingkatPades}, Pages=${reVerExt.pageCount}`
        );

        // =====================================================================
        // TEST 4: Tampered PDF Detection (Byte Modification & Post-EOF Attack)
        // =====================================================================
        const tampered1 = Buffer.from(extSigned.signedBuffer);
        const targetPos = 120; // Inside ByteRange[0..l1]
        tampered1[targetPos] = tampered1[targetPos] ^ 0xff;
        const verTamper1 = await verifyPdfSignatures(tampered1);
        record(
            'Test 4a — Deteksi Perubahan Byte Isi PDF Setelah Signing',
            verTamper1.summary.keaslianDokumen === 'Invalid' && !verTamper1.signatures[0].digestValid,
            `Keaslian=${verTamper1.summary.keaslianDokumen}, Reason="${verTamper1.signatures[0].integrityLabel}"`
        );

        const tampered2 = Buffer.concat([extSigned.signedBuffer, Buffer.from('\n%UNAUTHORIZED_APPENDED_PAYLOAD')]);
        const verTamper2 = await verifyPdfSignatures(tampered2);
        record(
            'Test 4b — Deteksi Penambahan Byte Ilegal Pasca-%%EOF',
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
        // TEST 7: Full PAdES B-LT & B-LTA (CA Chain + TSA + /DSS + /VRI + CRL + /DocTimeStamp)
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
                    tsaConfig: { enabled: true, tsaUrl: 'http://timestamp.digicert.com', timeoutMs: 12000 },
                    extraTrustedCaPems: [pki.rootPem]
                })
            );
            const tsaCertsDer = (stepBT.buildOut.tsaResult && stepBT.buildOut.tsaResult.certsDer) || [];
            const stepBLT = await appendDssLtvRevision(stepBT.signedPdfBuffer, {
                certsDer: [pki.validLeaf.der, pki.rootDer, ...tsaCertsDer],
                crlsDer: [pki.crlDer],
                ocspsDer: [],
                signatureCmsDer: stepBT.cmsDer
            });

            // Verify B-LT completely OFFLINE (`checkLiveRevocation: false`)!
            const verBLT = await verifyPdfSignatures(stepBLT.pdfBuffer, {
                trustedCaPems: [pki.rootPem],
                checkLiveRevocation: false
            });
            record(
                'Test 7a — PAdES Baseline B-LT & Offline LTV (/DSS + CRL + /VRI)',
                verBLT.summary.keaslianDokumen === 'Valid' &&
                verBLT.summary.identitasPenandatangan === 'Valid' &&
                verBLT.summary.ltvStatus === 'Valid' &&
                verBLT.summary.tingkatPades === 'PAdES Baseline B-LT',
                `Keaslian=${verBLT.summary.keaslianDokumen}, Identitas=${verBLT.summary.identitasPenandatangan}, LTV=${verBLT.summary.ltvStatus}, PAdES=${verBLT.summary.tingkatPades}`
            );

            // Upgrade B-LT -> B-LTA with Archival `/DocTimeStamp` (`/SubFilter /ETSI.RFC3161`)
            const stepBLTA = await appendDocumentTimestampRevision(stepBLT.pdfBuffer, (slices) =>
                requestTrustedTimestamp(slices, { tsaUrl: 'http://timestamp.digicert.com', timeoutMs: 12000 })
            );
            const verBLTA = await verifyPdfSignatures(stepBLTA.signedPdfBuffer, {
                trustedCaPems: [pki.rootPem],
                checkLiveRevocation: false
            });
            record(
                'Test 7b — PAdES Baseline B-LTA (Incremental /DocTimeStamp ETSI.RFC3161)',
                verBLTA.summary.keaslianDokumen === 'Valid' &&
                verBLTA.docTimestampCount === 1 &&
                verBLTA.summary.tingkatPades === 'PAdES Baseline B-LTA',
                `DocTimestamps=${verBLTA.docTimestampCount}, PAdES=${verBLTA.summary.tingkatPades}, LTV=${verBLTA.summary.ltvStatus}`
            );

            // =================================================================
            // TEST 8: Multiple Signatures (Sign PDF Twice Sequentially)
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
                'Test 8 — Multiple Sequential Signatures (Incremental Revision Preservation)',
                verMulti.signatureCount === 2 &&
                verMulti.signatures[0].integrityValid &&
                verMulti.signatures[1].integrityValid &&
                verMulti.summary.keaslianDokumen === 'Valid',
                `SignatureCount=${verMulti.signatureCount}, Sig#1=${verMulti.signatures[0].documentAuthentic}, Sig#2=${verMulti.signatures[1].documentAuthentic}`
            );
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
