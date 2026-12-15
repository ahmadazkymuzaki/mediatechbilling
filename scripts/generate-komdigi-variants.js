/**
 * Empirical Hypothesis Variant Generator for Komdigi `verifyPDF` (`cekdokumen.id`) Oracle Testing
 *
 * Generates isolated, single-variable PDF test variants V1..V7 in `test-output/komdigi-variants/`
 * WITHOUT modifying production signing services, and verifies PKI/CRL/OCSP artifacts with OpenSSL 3.5.
 *
 * Variants:
 *  - V1_selfsigned_baseline.pdf          : Control (Self-Signed Signer + DigiCert TSA + /DSS TSA CRLs)
 *  - V2_selfsigned_doctimestamp.pdf      : H4 isolated (V1 + trailing /DocTimeStamp ETSI.RFC3161)
 *  - V3_pki3tier_crl_only.pdf            : H1 isolated (3-Tier PKI Root->Issuing->Signer + Signer CRLs in /DSS, issued AFTER TSA genTime)
 *  - V4_pki3tier_ocsp_and_crl.pdf        : H2 isolated (3-Tier PKI + RFC 6960 BasicOCSPResponse [id-pkix-ocsp-nocheck] + CRLs in /DSS, issued AFTER TSA genTime)
 *  - V5_pki3tier_adbe_revinfo.pdf        : H3 isolated (3-Tier PKI + CMS signedAttr adbe-revocationInfoArchival 1.2.840.113583.1.1.8 + /DSS)
 *  - V6_pki3tier_crl_doctimestamp.pdf    : H1 + H4 (3-Tier PKI + Signer CRLs in /DSS + trailing /DocTimeStamp)
 *  - V7_pki3tier_ocsp_crl_doctimestamp.pdf: H1 + H2 + H4 + H5 (3-Tier PKI + OCSP + CRL + enriched /DSS /VRI + trailing /DocTimeStamp)
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const forge = require('node-forge');
const PDFKitDoc = require('pdfkit');

const {
    OIDS,
    asn1ToDerBuffer,
    derBufferToAsn1,
    makeOidNode,
    makeAlgorithmIdentifier,
    sortAsn1SetElementsCanonically,
    buildSigningCertificateV2Attribute,
    inspectX509Certificate
} = require('../services/digitalSignature/asn1Utils');
const { requestTrustedTimestamp } = require('../services/digitalSignature/tsaClient');
const axios = require('axios');
const tls = require('tls');
const { collectCompleteLtvMaterial, parseAndVerifyOcspResponse } = require('../services/digitalSignature/revocationService');

async function fetchLiveOcspFixed(childInfo, issuerInfo) {
    if (!childInfo || !issuerInfo || !childInfo.ocspUrls || childInfo.ocspUrls.length === 0) return null;
    const subjAsn1 = fromDerRaw(childInfo.der);
    const subjTbs = subjAsn1.value[0];
    const subjHasVer = subjTbs.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && subjTbs.value[0].type === 0;
    const serialNode = subjTbs.value[subjHasVer ? 1 : 0];

    const issAsn1 = fromDerRaw(issuerInfo.der);
    const issTbs = issAsn1.value[0];
    const issHasVer = issTbs.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && issTbs.value[0].type === 0;
    const issSubjectDer = asn1ToDerBuffer(issTbs.value[issHasVer ? 5 : 4]);
    const rawBs = Buffer.from(issTbs.value[issHasVer ? 6 : 5].value[1].value, 'binary');
    const keyBits = rawBs[0] === 0 ? rawBs.subarray(1) : rawBs;

    const certId = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        makeAlgorithmIdentifier(OIDS.sha1, true),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, crypto.createHash('sha1').update(issSubjectDer).digest().toString('binary')),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, crypto.createHash('sha1').update(keyBits).digest().toString('binary')),
        serialNode
    ]);
    const ocspReq = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
                forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [certId])
            ])
        ])
    ]);
    try {
        const res = await axios.post(childInfo.ocspUrls[0], asn1ToDerBuffer(ocspReq), {
            headers: { 'Content-Type': 'application/ocsp-request', 'Accept': 'application/ocsp-response' },
            responseType: 'arraybuffer',
            timeout: 8000
        });
        const buf = Buffer.from(res.data);
        const parsed = parseAndVerifyOcspResponse(buf, issuerInfo, childInfo.serialNumber);
        if (parsed.ok && parsed.status === 'GOOD') return buf;
    } catch (_) {}
    return null;
}

async function fetchDigiCertTsaOcsps(tsaCertsInfo) {
    const out = [];
    const pool = [...(tsaCertsInfo || [])];
    for (const pem of (tls.rootCertificates || [])) {
        try {
            const x = new crypto.X509Certificate(pem);
            if (x.subject.includes('DigiCert Trusted Root G4') && x.subject === x.issuer) {
                pool.push(inspectX509Certificate(x.raw));
            }
        } catch (_) {}
    }
    for (const c of (tsaCertsInfo || [])) {
        if (c.isSelfSigned || c.issuerCommonName.includes('Assured ID')) continue;
        const iss = pool.find((p) => p.fingerprintSha256 !== c.fingerprintSha256 && c.x509.issuer === p.x509.subject && (p.isSelfSigned || !p.issuerCommonName.includes('Assured ID')));
        if (iss) {
            const ocspBuf = await fetchLiveOcspFixed(c, iss);
            if (ocspBuf) out.push(ocspBuf);
        }
    }
    return out;
}
const { buildPadesCmsSignature } = require('../services/digitalSignature/cadesEngine');
const {
    signPdfIncrementally,
    appendDssLtvRevision,
    appendDocumentTimestampRevision
} = require('../services/digitalSignature/pdfIncrementalEngine');
const dsigService = require('../services/digitalSignature/digitalSignatureService');

const OUT_DIR = path.join(__dirname, '..', 'test-output', 'komdigi-variants');
const OPENSSL_BIN = fs.existsSync('C:\\Program Files\\Git\\usr\\bin\\openssl.exe')
    ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'
    : 'openssl';

const OID_CRL_NUMBER = '2.5.29.20';
const OID_OCSP_NOCHECK = '1.3.6.1.5.5.7.48.1.5';
const OID_ADBE_REVOCATION_INFO_ARCHIVAL = '1.2.840.113583.1.1.8';

function makeBasePdf(variantCode) {
    return new Promise((resolve) => {
        const doc = new PDFKitDoc({ size: 'A4', margin: 50 });
        const chunks = [];
        doc.on('data', (c) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.fontSize(15).text('MEDIATECH DIGITAL — DOKUMEN UJI LTV KOMDIGI', { align: 'left' });
        doc.moveDown(0.5);
        doc.fontSize(11).text(`Varian Uji: ${variantCode}`);
        doc.text('Dokumen: Invoice INV-202607-2043');
        doc.text('Tujuan: Pengujian empiris kriteria Long-Term Validation (LTV) pada verifyPDF Komdigi.');
        doc.end();
    });
}

function makeRandomPositiveSerialHex() {
    const b = crypto.randomBytes(16);
    b[0] = (b[0] & 0x7f) | 0x01;
    return b.toString('hex');
}

function fromDerRaw(buf) {
    const bin = Buffer.isBuffer(buf) ? buf.toString('binary') : String(buf);
    return forge.asn1.fromDer(forge.util.createBuffer(bin), { strict: false, parseAllBytes: false, decodeBitStrings: false });
}

function computeSpkiKeyId(forgePubKey) {
    const spkiDer = asn1ToDerBuffer(forge.pki.publicKeyToAsn1(forgePubKey));
    const spkiAsn1 = fromDerRaw(spkiDer);
    const bitStr = Buffer.from(spkiAsn1.value[1].value, 'binary');
    const rawKeyBytes = bitStr[0] === 0x00 ? bitStr.subarray(1) : bitStr;
    return crypto.createHash('sha1').update(rawKeyBytes).digest();
}

function makeSkiExt(keyIdBuf) {
    const oct = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, keyIdBuf.toString('binary'));
    return {
        id: OIDS.subjectKeyIdentifier,
        name: 'subjectKeyIdentifier',
        critical: false,
        value: forge.asn1.toDer(oct).getBytes()
    };
}

function makeAkiExt(issuerKeyIdBuf) {
    const ctx0 = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, false, issuerKeyIdBuf.toString('binary'));
    const seq = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [ctx0]);
    return {
        id: OIDS.authorityKeyIdentifier,
        name: 'authorityKeyIdentifier',
        critical: false,
        value: forge.asn1.toDer(seq).getBytes()
    };
}

function makeCrlDpExt(crlUrl) {
    const uriNode = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 6, false, crlUrl);
    const fullName = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [uriNode]);
    const dpName = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [fullName]);
    const dp = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [dpName]);
    const cdpSeq = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [dp]);
    return {
        id: OIDS.crlDistributionPoints,
        name: 'cRLDistributionPoints',
        critical: false,
        value: forge.asn1.toDer(cdpSeq).getBytes()
    };
}

function makeAiaExt(ocspUrl, caIssuersUrl) {
    const items = [];
    if (ocspUrl) {
        items.push(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
            makeOidNode(OIDS.adOcsp),
            forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 6, false, ocspUrl)
        ]));
    }
    if (caIssuersUrl) {
        items.push(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
            makeOidNode(OIDS.adCaIssuers),
            forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 6, false, caIssuersUrl)
        ]));
    }
    const seq = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, items);
    return {
        id: OIDS.authorityInfoAccess,
        name: 'authorityInfoAccess',
        critical: false,
        value: forge.asn1.toDer(seq).getBytes()
    };
}

function fmtUtcTime(d) {
    return d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z';
}

function fmtGenTime(d) {
    return d.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z';
}

/**
 * Builds a complete 3-tier PKI + Delegated OCSP Responders (with RFC 6960 id-pkix-ocsp-nocheck).
 */
function buildThreeTierPki(publicBaseUrl = 'https://mediatechdigital.net/public/pki') {
    const now = Date.now();

    // 1. Root CA
    const rootKeys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
    const rootSki = computeSpkiKeyId(rootKeys.publicKey);
    const rootCert = forge.pki.createCertificate();
    rootCert.publicKey = rootKeys.publicKey;
    rootCert.serialNumber = makeRandomPositiveSerialHex();
    rootCert.validity.notBefore = new Date(now - 60 * 86400000);
    rootCert.validity.notAfter = new Date(now + 3650 * 86400000);
    const rootSubject = [
        { name: 'commonName', value: 'MediaTech Digital Root CA' },
        { name: 'organizationName', value: 'MEDIATECH DIGITAL' },
        { name: 'countryName', value: 'ID' }
    ];
    rootCert.setSubject(rootSubject);
    rootCert.setIssuer(rootSubject);
    rootCert.setExtensions([
        { name: 'basicConstraints', cA: true, critical: true },
        { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true }
    ]);
    rootCert.extensions.push(makeSkiExt(rootSki), makeAkiExt(rootSki));
    rootCert.sign(rootKeys.privateKey, forge.md.sha256.create());

    // 2. Issuing CA
    const issuingKeys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
    const issuingSki = computeSpkiKeyId(issuingKeys.publicKey);
    const issuingCert = forge.pki.createCertificate();
    issuingCert.publicKey = issuingKeys.publicKey;
    issuingCert.serialNumber = makeRandomPositiveSerialHex();
    issuingCert.validity.notBefore = new Date(now - 30 * 86400000);
    issuingCert.validity.notAfter = new Date(now + 1825 * 86400000);
    const issuingSubject = [
        { name: 'commonName', value: 'MediaTech Digital Issuing CA G1' },
        { name: 'organizationName', value: 'MEDIATECH DIGITAL' },
        { name: 'countryName', value: 'ID' }
    ];
    issuingCert.setSubject(issuingSubject);
    issuingCert.setIssuer(rootSubject);
    issuingCert.setExtensions([
        { name: 'basicConstraints', cA: true, pathLenConstraint: 0, critical: true },
        { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true }
    ]);
    issuingCert.extensions.push(
        makeSkiExt(issuingSki),
        makeAkiExt(rootSki),
        makeCrlDpExt(`${publicBaseUrl}/root-ca.crl`),
        makeAiaExt(`${publicBaseUrl}/ocsp/root`, `${publicBaseUrl}/root-ca.cer`)
    );
    issuingCert.sign(rootKeys.privateKey, forge.md.sha256.create());

    // 3. End-Entity Signer Certificate (CN=MEDIATECH DIGITAL)
    const signerKeys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
    const signerSki = computeSpkiKeyId(signerKeys.publicKey);
    const signerCert = forge.pki.createCertificate();
    signerCert.publicKey = signerKeys.publicKey;
    signerCert.serialNumber = makeRandomPositiveSerialHex();
    signerCert.validity.notBefore = new Date(now - 7 * 86400000);
    signerCert.validity.notAfter = new Date(now + 730 * 86400000);
    const signerSubject = [
        { name: 'commonName', value: 'MEDIATECH DIGITAL' },
        { name: 'organizationName', value: 'MEDIATECH DIGITAL' },
        { name: 'countryName', value: 'ID' }
    ];
    signerCert.setSubject(signerSubject);
    signerCert.setIssuer(issuingSubject);
    signerCert.setExtensions([
        { name: 'basicConstraints', cA: false, critical: true },
        { name: 'keyUsage', digitalSignature: true, nonRepudiation: true, critical: true }
    ]);
    signerCert.extensions.push(
        makeSkiExt(signerSki),
        makeAkiExt(issuingSki),
        makeCrlDpExt(`${publicBaseUrl}/issuing-ca.crl`),
        makeAiaExt(`${publicBaseUrl}/ocsp/issuing`, `${publicBaseUrl}/issuing-ca.cer`)
    );
    signerCert.sign(issuingKeys.privateKey, forge.md.sha256.create());

    // 4. Delegated OCSP Responders (for Root CA & Issuing CA) with id-kp-OCSPSigning + id-pkix-ocsp-nocheck!
    function buildDelegatedOcspResponder(caCert, caPrivKey, caSubject, caSki, cn) {
        const ocspKeys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
        const ocspSki = computeSpkiKeyId(ocspKeys.publicKey);
        const ocspCert = forge.pki.createCertificate();
        ocspCert.publicKey = ocspKeys.publicKey;
        ocspCert.serialNumber = makeRandomPositiveSerialHex();
        ocspCert.validity.notBefore = new Date(now - 30 * 86400000);
        ocspCert.validity.notAfter = new Date(now + 1095 * 86400000);
        ocspCert.setSubject([
            { name: 'commonName', value: cn },
            { name: 'organizationName', value: 'MEDIATECH DIGITAL' },
            { name: 'countryName', value: 'ID' }
        ]);
        ocspCert.setIssuer(caSubject);
        ocspCert.setExtensions([
            { name: 'basicConstraints', cA: false, critical: true },
            { name: 'keyUsage', digitalSignature: true, critical: true },
            { name: 'extKeyUsage', serverAuth: false, codeSigning: false, emailProtection: false, timeStamping: false }
        ]);
        // Replace extKeyUsage cleanly with pure id-kp-OCSPSigning (1.3.6.1.5.5.7.3.9)
        ocspCert.extensions = ocspCert.extensions.filter((e) => e.name !== 'extKeyUsage');
        const ekuSeq = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
            makeOidNode(OIDS.kpOCSPSigning)
        ]);
        ocspCert.extensions.push(
            {
                id: OIDS.extendedKeyUsage,
                name: 'extKeyUsage',
                critical: false,
                value: forge.asn1.toDer(ekuSeq).getBytes()
            },
            {
                id: OID_OCSP_NOCHECK,
                name: 'ocspNoCheck',
                critical: false,
                value: '\x05\x00' // ASN.1 NULL per RFC 6960 §4.2.2.2.1
            },
            makeSkiExt(ocspSki),
            makeAkiExt(caSki)
        );
        ocspCert.sign(caPrivKey, forge.md.sha256.create());
        return {
            cert: ocspCert,
            der: asn1ToDerBuffer(forge.pki.certificateToAsn1(ocspCert)),
            pem: forge.pki.certificateToPem(ocspCert),
            privateKeyObj: crypto.createPrivateKey(forge.pki.privateKeyToPem(ocspKeys.privateKey)),
            ski: ocspSki
        };
    }

    const rootOcspResponder = buildDelegatedOcspResponder(
        rootCert, rootKeys.privateKey, rootSubject, rootSki, 'MediaTech Root OCSP Responder'
    );
    const issuingOcspResponder = buildDelegatedOcspResponder(
        issuingCert, issuingKeys.privateKey, issuingSubject, issuingSki, 'MediaTech Issuing OCSP Responder'
    );

    return {
        root: {
            cert: rootCert,
            der: asn1ToDerBuffer(forge.pki.certificateToAsn1(rootCert)),
            pem: forge.pki.certificateToPem(rootCert),
            privateKeyObj: crypto.createPrivateKey(forge.pki.privateKeyToPem(rootKeys.privateKey)),
            ski: rootSki,
            ocspResponder: rootOcspResponder
        },
        issuing: {
            cert: issuingCert,
            der: asn1ToDerBuffer(forge.pki.certificateToAsn1(issuingCert)),
            pem: forge.pki.certificateToPem(issuingCert),
            privateKeyObj: crypto.createPrivateKey(forge.pki.privateKeyToPem(issuingKeys.privateKey)),
            ski: issuingSki,
            ocspResponder: issuingOcspResponder
        },
        signer: {
            cert: signerCert,
            der: asn1ToDerBuffer(forge.pki.certificateToAsn1(signerCert)),
            pem: forge.pki.certificateToPem(signerCert),
            privateKeyObj: crypto.createPrivateKey(forge.pki.privateKeyToPem(signerKeys.privateKey)),
            ski: signerSki
        }
    };
}

/**
 * Builds an RFC 5280 X.509 v2 CRL signed by `issuerEntry` at `issuedAtDate` (with AKI and CRLNumber).
 */
function buildSignedX509Crl(issuerEntry, issuedAtDate, validDays = 14) {
    const issuerAsn1 = derBufferToAsn1(issuerEntry.der);
    const tbsCert = issuerAsn1.value[0];
    const hasVer = tbsCert.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && tbsCert.value[0].type === 0;
    const issuerSubjectNode = tbsCert.value[hasVer ? 5 : 4];

    const nextUpdateDate = new Date(issuedAtDate.getTime() + validDays * 86400000);

    // X.509 v2 CRL Extensions: AKI + cRLNumber(1)
    const akiValSeq = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, false, issuerEntry.ski.toString('binary'))
    ]);
    const akiExtSeq = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        makeOidNode(OIDS.authorityKeyIdentifier),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, forge.asn1.toDer(akiValSeq).getBytes())
    ]);

    const crlNumInt = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, '\x01');
    const crlNumExtSeq = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        makeOidNode(OID_CRL_NUMBER),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, forge.asn1.toDer(crlNumInt).getBytes())
    ]);

    const crlExtsWrapper = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [akiExtSeq, crlNumExtSeq])
    ]);

    const tbsCertList = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, '\x01'), // v2 (1)
        makeAlgorithmIdentifier(OIDS.sha256WithRSAEncryption, true),
        issuerSubjectNode,
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTCTIME, false, fmtUtcTime(issuedAtDate)),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTCTIME, false, fmtUtcTime(nextUpdateDate)),
        crlExtsWrapper
    ]);

    const tbsDer = asn1ToDerBuffer(tbsCertList);
    const sig = crypto.sign('sha256', tbsDer, issuerEntry.privateKeyObj);

    const crlAsn1 = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        tbsCertList,
        makeAlgorithmIdentifier(OIDS.sha256WithRSAEncryption, true),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.BITSTRING, false, '\x00' + sig.toString('binary'))
    ]);

    return asn1ToDerBuffer(crlAsn1);
}

/**
 * Builds an RFC 6960 DER OCSPResponse (BasicOCSPResponse, status=GOOD) signed by `issuerEntry.ocspResponder`
 * at `producedAtDate` (strictly AFTER signature timestamp genTime!).
 */
function buildSignedOcspGoodResponse(subjectDer, issuerEntry, producedAtDate, validDays = 7) {
    const subjAsn1 = fromDerRaw(subjectDer);
    const subjTbs = subjAsn1.value[0];
    const subjHasVer = subjTbs.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && subjTbs.value[0].type === 0;
    const serialNode = subjTbs.value[subjHasVer ? 1 : 0];

    const issAsn1 = fromDerRaw(issuerEntry.der);
    const issTbs = issAsn1.value[0];
    const issHasVer = issTbs.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && issTbs.value[0].type === 0;
    const issSubjectNode = issTbs.value[issHasVer ? 5 : 4];
    const issSpkiNode = issTbs.value[issHasVer ? 6 : 5];

    const issuerNameHash = crypto.createHash('sha1').update(asn1ToDerBuffer(issSubjectNode)).digest();
    const rawBitStr = Buffer.from(issSpkiNode.value[1].value, 'binary');
    const pubKeyBits = rawBitStr[0] === 0x00 ? rawBitStr.subarray(1) : rawBitStr;
    const issuerKeyHash = crypto.createHash('sha1').update(pubKeyBits).digest();

    const certId = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        makeAlgorithmIdentifier(OIDS.sha1, true),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, issuerNameHash.toString('binary')),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, issuerKeyHash.toString('binary')),
        serialNode
    ]);

    const nextUpdateDate = new Date(producedAtDate.getTime() + validDays * 86400000);
    const singleResponse = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        certId,
        forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, false, ''), // good [0] IMPLICIT NULL (80 00)
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.GENERALIZEDTIME, false, fmtGenTime(producedAtDate)),
        forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.GENERALIZEDTIME, false, fmtGenTime(nextUpdateDate))
        ])
    ]);

    const respCertAsn1 = derBufferToAsn1(issuerEntry.ocspResponder.der);
    const respTbs = respCertAsn1.value[0];
    const respHasVer = respTbs.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && respTbs.value[0].type === 0;
    const responderSubjectNode = respTbs.value[respHasVer ? 5 : 4];

    // ResponderID ::= CHOICE { byName [1] EXPLICIT Name, byKey [2] EXPLICIT KeyHash }
    const responderIdByName = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 1, true, [responderSubjectNode]);

    const responseData = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        responderIdByName,
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.GENERALIZEDTIME, false, fmtGenTime(producedAtDate)),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [singleResponse])
    ]);

    const tbsRespDer = asn1ToDerBuffer(responseData);
    const sig = crypto.sign('sha256', tbsRespDer, issuerEntry.ocspResponder.privateKeyObj);

    const basicOcspResp = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        responseData,
        makeAlgorithmIdentifier(OIDS.sha256WithRSAEncryption, true),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.BITSTRING, false, '\x00' + sig.toString('binary')),
        forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [respCertAsn1])
        ])
    ]);

    const basicDer = asn1ToDerBuffer(basicOcspResp);
    const ocspResponse = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.ENUMERATED, false, '\x00'), // successful (0)
        forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
                makeOidNode(OIDS.ocspBasic),
                forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, basicDer.toString('binary'))
            ])
        ])
    ]);

    return asn1ToDerBuffer(ocspResponse);
}

/**
 * Builds CMS signature WITH Adobe `adbe-revocationInfoArchival` (1.2.840.113583.1.1.8) in `signedAttrs` (for V5 / H3).
 */
async function buildPadesCmsWithAdbeRevInfo({
    contentBuffer,
    privateKey,
    signerCertDer,
    chainCertsDer,
    crlsDer,
    ocspsDer,
    tsaUrl = 'http://timestamp.digicert.com'
}) {
    const docDigest = crypto.createHash('sha256').update(contentBuffer).digest();
    const certAsn1 = derBufferToAsn1(signerCertDer);
    const tbs = certAsn1.value[0];
    const hasExplicitVer = tbs.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && tbs.value[0].type === 0;
    const serialNode = tbs.value[hasExplicitVer ? 1 : 0];
    const issuerNode = tbs.value[hasExplicitVer ? 3 : 2];

    const attrContentType = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        makeOidNode(OIDS.contentType),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [makeOidNode(OIDS.data)])
    ]);
    const attrMessageDigest = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        makeOidNode(OIDS.messageDigest),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, docDigest.toString('binary'))
        ])
    ]);
    const attrSigningCertV2 = buildSigningCertificateV2Attribute(signerCertDer);

    // RevocationInfoArchival ::= SEQUENCE { crl [0] EXPLICIT SEQUENCE OF CertificateList OPTIONAL, ocsp [1] EXPLICIT SEQUENCE OF OCSPResponse OPTIONAL }
    const revArchFields = [];
    if (crlsDer && crlsDer.length > 0) {
        revArchFields.push(forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, crlsDer.map((d) => derBufferToAsn1(d)))
        ]));
    }
    if (ocspsDer && ocspsDer.length > 0) {
        revArchFields.push(forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 1, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, ocspsDer.map((d) => derBufferToAsn1(d)))
        ]));
    }
    const attrAdbeRevInfo = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        makeOidNode(OID_ADBE_REVOCATION_INFO_ARCHIVAL),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, revArchFields)
        ])
    ]);

    const sortedAttrs = sortAsn1SetElementsCanonically([
        attrContentType,
        attrMessageDigest,
        attrSigningCertV2,
        attrAdbeRevInfo
    ]);
    const derSetToSign = asn1ToDerBuffer(
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, sortedAttrs)
    );
    const signatureBytes = crypto.sign('sha256', derSetToSign, privateKey);

    const tsaResult = await requestTrustedTimestamp(signatureBytes, { tsaUrl, timeoutMs: 15000 });
    if (!tsaResult.ok) throw new Error('TSA failed in V5: ' + tsaResult.reason);

    const unsignedAttrsContextNode = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 1, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
            makeOidNode(OIDS.signatureTimeStampToken),
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [derBufferToAsn1(tsaResult.tokenDer)])
        ])
    ]);

    const signerInfoNode = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, '\x01'),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [issuerNode, serialNode]),
        makeAlgorithmIdentifier(OIDS.sha256, false),
        forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, sortedAttrs),
        makeAlgorithmIdentifier(OIDS.sha256WithRSAEncryption, true),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, signatureBytes.toString('binary')),
        unsignedAttrsContextNode
    ]);

    const certNodes = [certAsn1, ...chainCertsDer.map((d) => derBufferToAsn1(d))];
    const signedDataNode = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, '\x01'),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [makeAlgorithmIdentifier(OIDS.sha256, false)]),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [makeOidNode(OIDS.data)]),
        forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, certNodes),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [signerInfoNode])
    ]);
    const contentInfoNode = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        makeOidNode(OIDS.signedData),
        forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [signedDataNode])
    ]);

    return { cmsDer: asn1ToDerBuffer(contentInfoNode), tsaResult };
}

function verifyPkiWithOpenSsl(pki, rootCrlDer, issuingCrlDer, issuingOcspDer, signerOcspDer) {
    const tmpDir = path.join(OUT_DIR, '_openssl_check');
    fs.mkdirSync(tmpDir, { recursive: true });
    const fRoot = path.join(tmpDir, 'root.pem');
    const fIss = path.join(tmpDir, 'issuing.pem');
    const fSig = path.join(tmpDir, 'signer.pem');
    const fChain = path.join(tmpDir, 'chain.pem');
    const fRootCrl = path.join(tmpDir, 'root.crl');
    const fIssCrl = path.join(tmpDir, 'issuing.crl');
    const fIssOcsp = path.join(tmpDir, 'issuing_ocsp.der');
    const fSigOcsp = path.join(tmpDir, 'signer_ocsp.der');

    fs.writeFileSync(fRoot, pki.root.pem);
    fs.writeFileSync(fIss, pki.issuing.pem);
    fs.writeFileSync(fSig, pki.signer.pem);
    fs.writeFileSync(fChain, pki.issuing.pem + '\n' + pki.root.pem);
    fs.writeFileSync(fRootCrl, rootCrlDer);
    fs.writeFileSync(fIssCrl, issuingCrlDer);
    fs.writeFileSync(fIssOcsp, issuingOcspDer);
    fs.writeFileSync(fSigOcsp, signerOcspDer);

    // 1. Verify 3-tier cert chain
    const outChain = execFileSync(OPENSSL_BIN, ['verify', '-CAfile', fRoot, '-untrusted', fIss, fSig], { encoding: 'utf8' });
    // 2. Verify CRLs
    execFileSync(OPENSSL_BIN, ['crl', '-inform', 'DER', '-in', fRootCrl, '-CAfile', fRoot, '-noout'], { encoding: 'utf8' });
    execFileSync(OPENSSL_BIN, ['crl', '-inform', 'DER', '-in', fIssCrl, '-CAfile', fChain, '-noout'], { encoding: 'utf8' });
    // 3. Verify RFC 6960 OCSP Responses
    const outOcsp1 = execFileSync(OPENSSL_BIN, ['ocsp', '-respin', fIssOcsp, '-issuer', fRoot, '-CAfile', fRoot, '-no_nonce'], { encoding: 'utf8' });
    const outOcsp2 = execFileSync(OPENSSL_BIN, ['ocsp', '-respin', fSigOcsp, '-issuer', fIss, '-CAfile', fChain, '-no_nonce'], { encoding: 'utf8' });

    console.log('[OpenSSL 3.5 Verification OK]:', outChain.trim(), '|', outOcsp1.trim(), '|', outOcsp2.trim());
    fs.rmSync(tmpDir, { recursive: true, force: true });
}

async function main() {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    await dsigService.ensureReady();

    const pki = buildThreeTierPki('https://mediatechdigital.net/public/pki');

    // Pre-fetch DigiCert TSA chain + CRLs once so we also have them ready, and verify PKI artifacts via OpenSSL
    const sampleRevDate = new Date();
    const preRootCrl = buildSignedX509Crl(pki.root, sampleRevDate);
    const preIssCrl = buildSignedX509Crl(pki.issuing, sampleRevDate);
    const preIssOcsp = buildSignedOcspGoodResponse(pki.issuing.der, pki.root, sampleRevDate);
    const preSigOcsp = buildSignedOcspGoodResponse(pki.signer.der, pki.issuing, sampleRevDate);
    verifyPkiWithOpenSsl(pki, preRootCrl, preIssCrl, preIssOcsp, preSigOcsp);

    // =========================================================================
    // V1: Self-Signed Baseline (current production output)
    // =========================================================================
    const baseV1 = await makeBasePdf('V1_selfsigned_baseline');
    const resV1 = await dsigService.signPdfDocument(baseV1, {
        docType: 'invoice',
        docTitle: 'V1 Baseline',
        reason: 'Invoice INV-202607-2043',
        location: 'Indonesia',
        persistFiles: false
    });
    fs.writeFileSync(path.join(OUT_DIR, 'V1_selfsigned_baseline.pdf'), resV1.signedBuffer);
    console.log('Generated V1_selfsigned_baseline.pdf');

    // =========================================================================
    // V2: H4 Isolated — Self-Signed + /DSS + trailing /DocTimeStamp (B-LTA)
    // =========================================================================
    const baseV2 = await makeBasePdf('V2_selfsigned_doctimestamp');
    const resV2Init = await dsigService.signPdfDocument(baseV2, {
        docType: 'invoice',
        docTitle: 'V2 SelfSigned + DocTimeStamp',
        reason: 'Invoice INV-202607-2043',
        location: 'Indonesia',
        persistFiles: false
    });
    const resV2 = await appendDocumentTimestampRevision(resV2Init.signedBuffer, (slices) =>
        requestTrustedTimestamp(slices, { tsaUrl: 'http://timestamp.digicert.com', timeoutMs: 15000 })
    );
    fs.writeFileSync(path.join(OUT_DIR, 'V2_selfsigned_doctimestamp.pdf'), resV2.signedPdfBuffer);
    console.log('Generated V2_selfsigned_doctimestamp.pdf');

    // Helper for 3-Tier PKI Signing + Fresh Post-TSA Revocation Material
    async function signWith3Tier({ variantName, includeCrl, includeOcsp, includeDocTs, placeholderHexLength = 65536 }) {
        const base = await makeBasePdf(variantName);
        const stepSig = await signPdfIncrementally(
            base,
            {
                subFilter: 'ETSI.CAdES.detached',
                sigType: 'Sig',
                signerName: 'MEDIATECH DIGITAL',
                signerOrg: 'MEDIATECH DIGITAL',
                reason: 'Invoice INV-202607-2043',
                location: 'Indonesia',
                placeholderHexLength
            },
            (slices) => buildPadesCmsSignature({
                contentBuffer: slices,
                privateKey: pki.signer.privateKeyObj,
                signerCertDer: pki.signer.der,
                chainCertsDer: [pki.issuing.der, pki.root.der],
                tsaConfig: { enabled: true, tsaUrl: 'http://timestamp.digicert.com', timeoutMs: 15000 },
                extraTrustedCaPems: [pki.root.pem]
            })
        );

        const tsaRes = stepSig.buildOut.tsaResult;
        if (!tsaRes || !tsaRes.ok) throw new Error(`TSA failed in ${variantName}: ${tsaRes && tsaRes.reason}`);

        // CRITICAL (1c): Generate Signer & Issuing CA revocation proof STRICTLY AFTER TSA genTime (+3s)!
        const tsaDate = new Date(tsaRes.genTime);
        const freshRevDate = new Date(Math.max(Date.now(), tsaDate.getTime()) + 3000);

        const tsaLtv = await collectCompleteLtvMaterial(tsaRes.certsInfo || [], { includeSystemRoots: true });
        const digiCertOcsps = includeOcsp ? await fetchDigiCertTsaOcsps(tsaRes.certsInfo || []) : [];

        const dssCerts = [
            pki.signer.der,
            pki.issuing.der,
            pki.root.der,
            ...(includeOcsp ? [pki.issuing.ocspResponder.der, pki.root.ocspResponder.der] : []),
            ...tsaLtv.certsDer
        ];
        const dssCrls = [
            ...(includeCrl ? [buildSignedX509Crl(pki.issuing, freshRevDate), buildSignedX509Crl(pki.root, freshRevDate)] : []),
            ...tsaLtv.crlsDer
        ];
        const dssOcsps = [
            ...(includeOcsp ? [
                buildSignedOcspGoodResponse(pki.signer.der, pki.issuing, freshRevDate),
                buildSignedOcspGoodResponse(pki.issuing.der, pki.root, freshRevDate),
                ...digiCertOcsps
            ] : []),
            ...tsaLtv.ocspsDer
        ];

        const stepDss = await appendDssLtvRevision(stepSig.signedPdfBuffer, {
            certsDer: dssCerts,
            ocspsDer: dssOcsps,
            crlsDer: dssCrls,
            rawContentsBuffer: stepSig.rawContentsBuffer,
            signatureCmsDer: stepSig.cmsDer,
            tsaTokenDer: tsaRes.tokenDer
        });

        let finalBuf = stepDss.pdfBuffer;
        if (includeDocTs) {
            const stepDocTs = await appendDocumentTimestampRevision(finalBuf, (slices) =>
                requestTrustedTimestamp(slices, { tsaUrl: 'http://timestamp.digicert.com', timeoutMs: 15000 })
            );
            finalBuf = stepDocTs.signedPdfBuffer;
        }

        fs.writeFileSync(path.join(OUT_DIR, `${variantName}.pdf`), finalBuf);
        console.log(`Generated ${variantName}.pdf (Certs=${stepDss.certCount}, OCSPs=${stepDss.ocspCount}, CRLs=${stepDss.crlCount}, DocTS=${includeDocTs})`);
    }

    // V3: H1 Isolated — 3-Tier PKI + CRLs only in /DSS (no OCSP, no DocTimeStamp)
    await signWith3Tier({ variantName: 'V3_pki3tier_crl_only', includeCrl: true, includeOcsp: false, includeDocTs: false });

    // V4: H2 Isolated — 3-Tier PKI + OCSP + CRLs in /DSS (no DocTimeStamp)
    await signWith3Tier({ variantName: 'V4_pki3tier_ocsp_and_crl', includeCrl: true, includeOcsp: true, includeDocTs: false });

    // V5: H3 Isolated — 3-Tier PKI + Adobe adbe-revocationInfoArchival in CMS signedAttrs + /DSS
    {
        const baseV5 = await makeBasePdf('V5_pki3tier_adbe_revinfo');
        const nowRev = new Date();
        const crlsForCms = [buildSignedX509Crl(pki.issuing, nowRev), buildSignedX509Crl(pki.root, nowRev)];
        const ocspsForCms = [
            buildSignedOcspGoodResponse(pki.signer.der, pki.issuing, nowRev),
            buildSignedOcspGoodResponse(pki.issuing.der, pki.root, nowRev)
        ];
        const stepV5 = await signPdfIncrementally(
            baseV5,
            {
                subFilter: 'ETSI.CAdES.detached',
                sigType: 'Sig',
                signerName: 'MEDIATECH DIGITAL',
                signerOrg: 'MEDIATECH DIGITAL',
                reason: 'Invoice INV-202607-2043',
                location: 'Indonesia',
                placeholderHexLength: 98304 // 48 KB binary capacity for embedded OCSP/CRL inside CMS
            },
            (slices) => buildPadesCmsWithAdbeRevInfo({
                contentBuffer: slices,
                privateKey: pki.signer.privateKeyObj,
                signerCertDer: pki.signer.der,
                chainCertsDer: [pki.issuing.der, pki.root.der],
                crlsDer: crlsForCms,
                ocspsDer: ocspsForCms
            })
        );
        const tsaRes = stepV5.buildOut.tsaResult;
        const freshRevDate = new Date(Math.max(Date.now(), new Date(tsaRes.genTime).getTime()) + 3000);
        const tsaLtv = await collectCompleteLtvMaterial(tsaRes.certsInfo || [], { includeSystemRoots: true });
        const stepV5Dss = await appendDssLtvRevision(stepV5.signedPdfBuffer, {
            certsDer: [pki.signer.der, pki.issuing.der, pki.root.der, pki.issuing.ocspResponder.der, pki.root.ocspResponder.der, ...tsaLtv.certsDer],
            ocspsDer: [
                buildSignedOcspGoodResponse(pki.signer.der, pki.issuing, freshRevDate),
                buildSignedOcspGoodResponse(pki.issuing.der, pki.root, freshRevDate),
                ...tsaLtv.ocspsDer
            ],
            crlsDer: [buildSignedX509Crl(pki.issuing, freshRevDate), buildSignedX509Crl(pki.root, freshRevDate), ...tsaLtv.crlsDer],
            rawContentsBuffer: stepV5.rawContentsBuffer,
            signatureCmsDer: stepV5.cmsDer,
            tsaTokenDer: tsaRes.tokenDer
        });
        fs.writeFileSync(path.join(OUT_DIR, 'V5_pki3tier_adbe_revinfo.pdf'), stepV5Dss.pdfBuffer);
        console.log('Generated V5_pki3tier_adbe_revinfo.pdf');
    }

    // V6: H1 + H4 — 3-Tier PKI + CRLs in /DSS + trailing /DocTimeStamp (B-LTA)
    await signWith3Tier({ variantName: 'V6_pki3tier_crl_doctimestamp', includeCrl: true, includeOcsp: false, includeDocTs: true });

    // V7: H1 + H2 + H4 + H5 — 3-Tier PKI + OCSP + CRLs in /DSS + trailing /DocTimeStamp (B-LTA)
    await signWith3Tier({ variantName: 'V7_pki3tier_ocsp_crl_doctimestamp', includeCrl: true, includeOcsp: true, includeDocTs: true });

    console.log('\nALL 7 VARIANTS GENERATED IN:', OUT_DIR);
    process.exit(0);
}

main().catch((err) => {
    console.error('Variant generation failed:', err);
    process.exit(1);
});
