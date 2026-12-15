/**
 * Managed Local 3-Tier Enterprise PKI, X.509v2 CRL Scheduler & RFC 6960 OCSP Responder
 *
 * Provides a standards-compliant 3-tier PKI hierarchy when an external PSrE certificate
 * has not yet been installed:
 *   Root CA (Self-Signed) -> Issuing CA G1 -> End-Entity Signer (CA:FALSE, digitalSignature+nonRepudiation)
 *   + Delegated OCSP Responders (id-kp-OCSPSigning + id-pkix-ocsp-nocheck)
 *
 * Security Guarantees:
 *  - All private keys (Root CA, Issuing CA, OCSP Responders, Signer PKCS#12) are encrypted at rest
 *    with AES-256-GCM via `encryptKeystoreBuffer` / `decryptKeystoreBuffer`.
 *  - Private keys and passphrases are NEVER logged or exposed via any API.
 *  - Automatic background CRL refresh schedule keeps `nextUpdate` (30-day window) fresh when < 20 days remain.
 *  - When an external PSrE certificate (.p12/.pfx or PSrE API) is active, `isCertificateManagedByLocalPki()`
 *    returns `false` so `digitalSignatureService` uses the PSrE's real AIA/OCSP/CRL infrastructure exclusively.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const forge = require('node-forge');
const { getSetting } = require('../../config/settingsManager');
const logger = require('../../config/logger');
const {
    OIDS,
    asn1ToDerBuffer,
    derBufferToAsn1,
    derBufferToAsn1Raw,
    makeOidNode,
    makeAlgorithmIdentifier,
    readIntegerHex,
    inspectX509Certificate,
    encryptKeystoreBuffer,
    decryptKeystoreBuffer
} = require('./asn1Utils');

const CERT_STORAGE_DIR = path.join(__dirname, '..', '..', 'data', 'certs');
const HIERARCHY_ENC_PATH = path.join(CERT_STORAGE_DIR, 'local-pki-hierarchy.json.enc');
const CRL_CACHE_PATH = path.join(CERT_STORAGE_DIR, 'local-pki-crl-cache.json');

const CRL_VALIDITY_DAYS = 30;
const CRL_REFRESH_THRESHOLD_DAYS = 20;
const OCSP_VALIDITY_DAYS = 7;

let crlSchedulerTimer = null;

/**
 * Resolves the public HTTPS base URL for X.509 CRLDP & AIA (OCSP + caIssuers) extensions.
 * Never hardcodes localhost unless no production domain is configured anywhere.
 */
function resolvePublicPkiBaseUrl(overrideBaseUrl = '') {
    const candidates = [
        overrideBaseUrl,
        process.env.PUBLIC_BASE_URL,
        process.env.APP_PUBLIC_URL,
        process.env.BASE_URL,
        process.env.APP_URL,
        getSetting('digital_signature_public_base_url', ''),
        getSetting('public_base_url', ''),
        getSetting('app_url', ''),
        getSetting('company_website', '')
    ];

    for (const raw of candidates) {
        const trimmed = String(raw || '').trim().replace(/\/+$/, '');
        if (!trimmed) continue;
        const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
        try {
            const u = new URL(withProto);
            if (u.hostname && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1' && u.hostname !== '0.0.0.0') {
                return `${u.origin}/public/pki`;
            }
        } catch (_) {}
    }

    return 'https://mediatechdigital.net/public/pki';
}

function makeRandomPositiveSerialHex() {
    const b = crypto.randomBytes(16);
    b[0] = (b[0] & 0x7f) | 0x01;
    return b.toString('hex').toUpperCase();
}

function computeSpkiKeyId(forgePubKey) {
    const spkiDer = asn1ToDerBuffer(forge.pki.publicKeyToAsn1(forgePubKey));
    const spkiAsn1 = derBufferToAsn1Raw(spkiDer);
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

function encodePositiveAsn1Integer(num) {
    let hex = Math.max(1, Math.floor(Number(num) || 1)).toString(16);
    if (hex.length % 2 !== 0) hex = '0' + hex;
    let buf = Buffer.from(hex, 'hex');
    if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
    return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, buf.toString('binary'));
}

function buildDelegatedOcspResponder(caSubject, caPrivKey, caSki, cn, nowMs) {
    const ocspKeys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
    const ocspSki = computeSpkiKeyId(ocspKeys.publicKey);
    const ocspCert = forge.pki.createCertificate();
    ocspCert.publicKey = ocspKeys.publicKey;
    ocspCert.serialNumber = makeRandomPositiveSerialHex();
    ocspCert.validity.notBefore = new Date(nowMs - 30 * 86400000);
    ocspCert.validity.notAfter = new Date(nowMs + 1825 * 86400000);
    ocspCert.setSubject([
        { name: 'commonName', value: cn },
        { name: 'organizationName', value: caSubject.find((a) => a.name === 'organizationName').value },
        { name: 'countryName', value: 'ID' }
    ]);
    ocspCert.setIssuer(caSubject);
    ocspCert.setExtensions([
        { name: 'basicConstraints', cA: false, critical: true },
        { name: 'keyUsage', digitalSignature: true, critical: true }
    ]);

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
            id: OIDS.ocspNoCheck,
            name: 'ocspNoCheck',
            critical: false,
            value: '\x05\x00' // RFC 6960 §4.2.2.2.1 id-pkix-ocsp-nocheck = NULL
        },
        makeSkiExt(ocspSki),
        makeAkiExt(caSki)
    );
    ocspCert.sign(caPrivKey, forge.md.sha256.create());

    return {
        certPem: forge.pki.certificateToPem(ocspCert),
        privPem: forge.pki.privateKeyToPem(ocspKeys.privateKey),
        skiHex: ocspSki.toString('hex')
    };
}

/**
 * Generates (or rotates) the encrypted 3-Tier Local PKI hierarchy + PKCS#12 signer bundle.
 */
function generateAndPersistLocalPkiHierarchy({
    commonName = 'MEDIATECH DIGITAL',
    organization = 'MEDIATECH DIGITAL',
    publicBaseUrl = ''
} = {}) {
    fs.mkdirSync(CERT_STORAGE_DIR, { recursive: true });
    const pkiUrl = resolvePublicPkiBaseUrl(publicBaseUrl);
    const cleanCn = String(commonName || 'MEDIATECH DIGITAL').trim();
    const cleanOrg = String(organization || cleanCn).trim();
    const now = Date.now();

    // 1. Root CA (10 years)
    const rootKeys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
    const rootSki = computeSpkiKeyId(rootKeys.publicKey);
    const rootCert = forge.pki.createCertificate();
    rootCert.publicKey = rootKeys.publicKey;
    rootCert.serialNumber = makeRandomPositiveSerialHex();
    rootCert.validity.notBefore = new Date(now - 30 * 86400000);
    rootCert.validity.notAfter = new Date(now + 3650 * 86400000);
    const rootSubject = [
        { name: 'commonName', value: `${cleanOrg} Root CA` },
        { name: 'organizationName', value: cleanOrg },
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

    // 2. Issuing CA G1 (5 years)
    const issuingKeys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
    const issuingSki = computeSpkiKeyId(issuingKeys.publicKey);
    const issuingCert = forge.pki.createCertificate();
    issuingCert.publicKey = issuingKeys.publicKey;
    issuingCert.serialNumber = makeRandomPositiveSerialHex();
    issuingCert.validity.notBefore = new Date(now - 14 * 86400000);
    issuingCert.validity.notAfter = new Date(now + 1825 * 86400000);
    const issuingSubject = [
        { name: 'commonName', value: `${cleanOrg} Issuing CA G1` },
        { name: 'organizationName', value: cleanOrg },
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
        makeCrlDpExt(`${pkiUrl}/root-ca.crl`),
        makeAiaExt(`${pkiUrl}/ocsp/root`, `${pkiUrl}/root-ca.cer`)
    );
    issuingCert.sign(rootKeys.privateKey, forge.md.sha256.create());

    // 3. End-Entity Signer Certificate (3 years, CA:FALSE, critical digitalSignature + nonRepudiation)
    const signerKeys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
    const signerSki = computeSpkiKeyId(signerKeys.publicKey);
    const signerCert = forge.pki.createCertificate();
    signerCert.publicKey = signerKeys.publicKey;
    signerCert.serialNumber = makeRandomPositiveSerialHex();
    signerCert.validity.notBefore = new Date(now - 2 * 86400000);
    signerCert.validity.notAfter = new Date(now + 1095 * 86400000);
    const signerSubject = [
        { name: 'commonName', value: cleanCn },
        { name: 'organizationName', value: cleanOrg },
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
        makeCrlDpExt(`${pkiUrl}/issuing-ca.crl`),
        makeAiaExt(`${pkiUrl}/ocsp/issuing`, `${pkiUrl}/issuing-ca.cer`)
    );
    signerCert.sign(issuingKeys.privateKey, forge.md.sha256.create());

    // 4. Delegated OCSP Responders
    const rootOcsp = buildDelegatedOcspResponder(rootSubject, rootKeys.privateKey, rootSki, `${cleanOrg} Root OCSP Responder`, now);
    const issuingOcsp = buildDelegatedOcspResponder(issuingSubject, issuingKeys.privateKey, issuingSki, `${cleanOrg} Issuing OCSP Responder`, now);

    const p12Passphrase = crypto.randomBytes(24).toString('hex');
    const p12Asn1 = forge.pkcs12.toPkcs12Asn1(
        signerKeys.privateKey,
        [signerCert, issuingCert, rootCert],
        p12Passphrase,
        { algorithm: '3des', friendlyName: `${cleanCn} (Local 3-Tier PKI)` }
    );
    const p12Buffer = asn1ToDerBuffer(p12Asn1);

    const payload = {
        version: 1,
        createdAt: new Date(now).toISOString(),
        publicPkiUrl: pkiUrl,
        crlNumber: 1,
        root: {
            certPem: forge.pki.certificateToPem(rootCert),
            privPem: forge.pki.privateKeyToPem(rootKeys.privateKey),
            skiHex: rootSki.toString('hex'),
            ocspResponder: rootOcsp
        },
        issuing: {
            certPem: forge.pki.certificateToPem(issuingCert),
            privPem: forge.pki.privateKeyToPem(issuingKeys.privateKey),
            skiHex: issuingSki.toString('hex'),
            ocspResponder: issuingOcsp
        },
        signer: {
            certPem: forge.pki.certificateToPem(signerCert),
            skiHex: signerSki.toString('hex')
        }
    };

    const encryptedHierarchy = encryptKeystoreBuffer(Buffer.from(JSON.stringify(payload), 'utf8'));
    fs.writeFileSync(HIERARCHY_ENC_PATH, encryptedHierarchy, { mode: 0o600 });

    const hydrated = hydrateHierarchy(payload);
    refreshCachedCrlsSync(hydrated, []);

    return {
        p12Buffer,
        p12Passphrase,
        publicPkiUrl: pkiUrl,
        rootCertInfo: hydrated.root.certInfo,
        issuingCertInfo: hydrated.issuing.certInfo,
        signerCertInfo: hydrated.signer.certInfo
    };
}

function hydrateHierarchy(data) {
    if (!data || !data.root || !data.issuing) return null;
    const rootCertInfo = inspectX509Certificate(data.root.certPem);
    const issuingCertInfo = inspectX509Certificate(data.issuing.certPem);
    const signerCertInfo = inspectX509Certificate(data.signer.certPem);
    const rootOcspInfo = inspectX509Certificate(data.root.ocspResponder.certPem);
    const issuingOcspInfo = inspectX509Certificate(data.issuing.ocspResponder.certPem);

    return {
        raw: data,
        publicPkiUrl: data.publicPkiUrl,
        crlNumber: Number(data.crlNumber) || 1,
        root: {
            certInfo: rootCertInfo,
            der: rootCertInfo.der,
            pem: data.root.certPem,
            privateKeyObj: crypto.createPrivateKey(data.root.privPem),
            ski: Buffer.from(data.root.skiHex, 'hex'),
            ocspResponder: {
                certInfo: rootOcspInfo,
                der: rootOcspInfo.der,
                pem: data.root.ocspResponder.certPem,
                privateKeyObj: crypto.createPrivateKey(data.root.ocspResponder.privPem)
            }
        },
        issuing: {
            certInfo: issuingCertInfo,
            der: issuingCertInfo.der,
            pem: data.issuing.certPem,
            privateKeyObj: crypto.createPrivateKey(data.issuing.privPem),
            ski: Buffer.from(data.issuing.skiHex, 'hex'),
            ocspResponder: {
                certInfo: issuingOcspInfo,
                der: issuingOcspInfo.der,
                pem: data.issuing.ocspResponder.certPem,
                privateKeyObj: crypto.createPrivateKey(data.issuing.ocspResponder.privPem)
            }
        },
        signer: {
            certInfo: signerCertInfo,
            der: signerCertInfo.der,
            pem: data.signer.certPem
        }
    };
}

function loadLocalPkiHierarchy() {
    if (!fs.existsSync(HIERARCHY_ENC_PATH)) return null;
    try {
        const enc = fs.readFileSync(HIERARCHY_ENC_PATH);
        const plain = decryptKeystoreBuffer(enc);
        const parsed = JSON.parse(plain.toString('utf8'));
        return hydrateHierarchy(parsed);
    } catch (err) {
        logger.error('[LOCAL-PKI] Failed to decrypt local PKI hierarchy:', err.message);
        return null;
    }
}

/**
 * Checks if a given signer certificate was issued by our managed Local 3-Tier Issuing CA.
 * Returns `false` for all external / PSrE certificates so PSrE OCSP/CRL paths remain untouched.
 */
function isCertificateManagedByLocalPki(signerCertInfo) {
    if (!signerCertInfo || signerCertInfo.isSelfSigned || signerCertInfo.isPsreIssued) return false;
    const h = loadLocalPkiHierarchy();
    if (!h) return false;
    try {
        return signerCertInfo.x509.issuer === h.issuing.certInfo.x509.subject &&
            signerCertInfo.x509.verify(h.issuing.certInfo.x509.publicKey);
    } catch (_) {
        return false;
    }
}

/**
 * Signs an X.509 v2 CRL (`AKI` + `cRLNumber`) for `caTier` (`root` or `issuing`).
 */
function signCrlForCa(caTierEntry, {
    issuedAt = new Date(),
    validDays = CRL_VALIDITY_DAYS,
    crlNumber = 1,
    revokedItems = [] // [{ serialHex, revokedAt }]
} = {}) {
    const issuerAsn1 = derBufferToAsn1(caTierEntry.der);
    const tbsCert = issuerAsn1.value[0];
    const hasVer = tbsCert.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && tbsCert.value[0].type === 0;
    const issuerSubjectNode = tbsCert.value[hasVer ? 5 : 4];

    const nextUpdate = new Date(issuedAt.getTime() + validDays * 86400000);

    const akiValSeq = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, false, caTierEntry.ski.toString('binary'))
    ]);
    const akiExtSeq = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        makeOidNode(OIDS.authorityKeyIdentifier),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, forge.asn1.toDer(akiValSeq).getBytes())
    ]);
    const crlNumInt = encodePositiveAsn1Integer(crlNumber);
    const crlNumExtSeq = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        makeOidNode(OIDS.crlNumber),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, forge.asn1.toDer(crlNumInt).getBytes())
    ]);
    const crlExtsWrapper = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [akiExtSeq, crlNumExtSeq])
    ]);

    const tbsFields = [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, '\x01'), // v2
        makeAlgorithmIdentifier(OIDS.sha256WithRSAEncryption, true),
        issuerSubjectNode,
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTCTIME, false, fmtUtcTime(issuedAt)),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTCTIME, false, fmtUtcTime(nextUpdate))
    ];

    if (Array.isArray(revokedItems) && revokedItems.length > 0) {
        const revEntries = revokedItems.map((item) => {
            let sHex = String(item.serialHex || '').replace(/[^0-9a-fA-F]/g, '');
            if (sHex.length % 2 !== 0) sHex = '0' + sHex;
            let sBuf = Buffer.from(sHex || '01', 'hex');
            if (sBuf[0] & 0x80) sBuf = Buffer.concat([Buffer.from([0x00]), sBuf]);
            const revDate = item.revokedAt ? new Date(item.revokedAt) : issuedAt;
            return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
                forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, sBuf.toString('binary')),
                forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTCTIME, false, fmtUtcTime(revDate))
            ]);
        });
        tbsFields.push(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, revEntries));
    }

    tbsFields.push(crlExtsWrapper);

    const tbsCertList = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, tbsFields);
    const tbsDer = asn1ToDerBuffer(tbsCertList);
    const sig = crypto.sign('sha256', tbsDer, caTierEntry.privateKeyObj);

    const crlAsn1 = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        tbsCertList,
        makeAlgorithmIdentifier(OIDS.sha256WithRSAEncryption, true),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.BITSTRING, false, '\x00' + sig.toString('binary'))
    ]);

    return {
        crlDer: asn1ToDerBuffer(crlAsn1),
        thisUpdate: issuedAt.toISOString(),
        nextUpdate: nextUpdate.toISOString(),
        crlNumber
    };
}

/**
 * Signs an RFC 6960 DER `BasicOCSPResponse` using `caTierEntry.ocspResponder` (`id-kp-OCSPSigning` + `id-pkix-ocsp-nocheck`).
 */
function signOcspResponseForCertId({
    caTierEntry,
    certIdAsn1Node,
    status = 'GOOD', // 'GOOD' | 'REVOKED' | 'UNKNOWN'
    revokedAt = null,
    producedAt = new Date(),
    validDays = OCSP_VALIDITY_DAYS
}) {
    const nextUpdate = new Date(producedAt.getTime() + validDays * 86400000);
    let certStatusNode;
    if (status === 'GOOD') {
        certStatusNode = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, false, ''); // [0] IMPLICIT NULL
    } else if (status === 'REVOKED') {
        const revTime = revokedAt ? new Date(revokedAt) : producedAt;
        // RevokedInfo ::= SEQUENCE { revocationTime GeneralizedTime, revocationReason [0] EXPLICIT CRLReason OPTIONAL }
        certStatusNode = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 1, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.GENERALIZEDTIME, false, fmtGenTime(revTime))
        ]);
    } else {
        certStatusNode = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 2, false, ''); // [2] IMPLICIT NULL (unknown)
    }

    const singleResponse = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        certIdAsn1Node,
        certStatusNode,
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.GENERALIZEDTIME, false, fmtGenTime(producedAt)),
        forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.GENERALIZEDTIME, false, fmtGenTime(nextUpdate))
        ])
    ]);

    const respCertAsn1 = derBufferToAsn1(caTierEntry.ocspResponder.der);
    const respTbs = respCertAsn1.value[0];
    const respHasVer = respTbs.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && respTbs.value[0].type === 0;
    const responderSubjectNode = respTbs.value[respHasVer ? 5 : 4];
    const responderIdByName = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 1, true, [responderSubjectNode]);

    const responseData = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        responderIdByName,
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.GENERALIZEDTIME, false, fmtGenTime(producedAt)),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [singleResponse])
    ]);

    const tbsDer = asn1ToDerBuffer(responseData);
    const sig = crypto.sign('sha256', tbsDer, caTierEntry.ocspResponder.privateKeyObj);

    const basicOcspResp = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        responseData,
        makeAlgorithmIdentifier(OIDS.sha256WithRSAEncryption, true),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.BITSTRING, false, '\x00' + sig.toString('binary')),
        forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [respCertAsn1])
        ])
    ]);

    const basicDer = asn1ToDerBuffer(basicOcspResp);
    const ocspResp = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.ENUMERATED, false, '\x00'),
        forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
                makeOidNode(OIDS.ocspBasic),
                forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, basicDer.toString('binary'))
            ])
        ])
    ]);

    return asn1ToDerBuffer(ocspResp);
}

function buildCertIdNode(subjectCertDer, issuerCertDer) {
    const subjAsn1 = derBufferToAsn1Raw(subjectCertDer);
    const subjTbs = subjAsn1.value[0];
    const subjHasVer = subjTbs.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && subjTbs.value[0].type === 0;
    const serialNode = subjTbs.value[subjHasVer ? 1 : 0];

    const issAsn1 = derBufferToAsn1Raw(issuerCertDer);
    const issTbs = issAsn1.value[0];
    const issHasVer = issTbs.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && issTbs.value[0].type === 0;
    const issSubjectDer = asn1ToDerBuffer(issTbs.value[issHasVer ? 5 : 4]);
    const rawBs = Buffer.from(issTbs.value[issHasVer ? 6 : 5].value[1].value, 'binary');
    const pubKeyBits = rawBs[0] === 0x00 ? rawBs.subarray(1) : rawBs;

    const issuerNameHash = crypto.createHash('sha1').update(issSubjectDer).digest();
    const issuerKeyHash = crypto.createHash('sha1').update(pubKeyBits).digest();

    return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        makeAlgorithmIdentifier(OIDS.sha1, true),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, issuerNameHash.toString('binary')),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, issuerKeyHash.toString('binary')),
        serialNode
    ]);
}

/**
 * Generates fresh post-timestamp OCSP + CRL LTV validation bundle for a Local 3-Tier PKI signature.
 * Ensures `producedAt` / `thisUpdate` is strictly AFTER `tsaGenTime` (`ETSI EN 319 102-1 §5.2.5`).
 */
function generateFreshLocalPkiLtvBundle(signerCertDer, {
    afterTimestampIso = null,
    revokedIssuingSerials = []
} = {}) {
    const h = loadLocalPkiHierarchy();
    if (!h) return null;

    const tsMs = afterTimestampIso ? new Date(afterTimestampIso).getTime() : Date.now();
    const freshDate = new Date(Math.max(Date.now(), Number.isFinite(tsMs) ? tsMs : Date.now()) + 2000);
    const crlNum = (h.crlNumber || 1) + 1;

    const rootCrl = signCrlForCa(h.root, { issuedAt: freshDate, crlNumber: crlNum, revokedItems: [] });
    const issuingCrl = signCrlForCa(h.issuing, { issuedAt: freshDate, crlNumber: crlNum, revokedItems: revokedIssuingSerials });

    const signerCertId = buildCertIdNode(signerCertDer, h.issuing.der);
    const issuingCertId = buildCertIdNode(h.issuing.der, h.root.der);

    const signerOcspDer = signOcspResponseForCertId({
        caTierEntry: h.issuing,
        certIdAsn1Node: signerCertId,
        status: 'GOOD',
        producedAt: freshDate
    });
    const issuingOcspDer = signOcspResponseForCertId({
        caTierEntry: h.root,
        certIdAsn1Node: issuingCertId,
        status: 'GOOD',
        producedAt: freshDate
    });

    return {
        certsDer: [
            signerCertDer,
            h.issuing.der,
            h.root.der,
            h.issuing.ocspResponder.der,
            h.root.ocspResponder.der
        ],
        ocspsDer: [signerOcspDer, issuingOcspDer],
        crlsDer: [issuingCrl.crlDer, rootCrl.crlDer],
        issuedAt: freshDate.toISOString()
    };
}

function refreshCachedCrlsSync(hydratedOrNull = null, revokedIssuingSerials = []) {
    const h = hydratedOrNull || loadLocalPkiHierarchy();
    if (!h) return null;

    const nextNum = (h.crlNumber || 1) + 1;
    const now = new Date();
    const rootCrl = signCrlForCa(h.root, { issuedAt: now, crlNumber: nextNum, revokedItems: [] });
    const issuingCrl = signCrlForCa(h.issuing, { issuedAt: now, crlNumber: nextNum, revokedItems: revokedIssuingSerials });

    // Persist incremented crlNumber in encrypted hierarchy
    h.raw.crlNumber = nextNum;
    h.crlNumber = nextNum;
    fs.writeFileSync(HIERARCHY_ENC_PATH, encryptKeystoreBuffer(Buffer.from(JSON.stringify(h.raw), 'utf8')), { mode: 0o600 });

    const cachePayload = {
        updatedAt: now.toISOString(),
        nextUpdate: issuingCrl.nextUpdate,
        crlNumber: nextNum,
        rootCrlBase64: rootCrl.crlDer.toString('base64'),
        issuingCrlBase64: issuingCrl.crlDer.toString('base64')
    };
    fs.writeFileSync(CRL_CACHE_PATH, JSON.stringify(cachePayload, null, 2));
    return {
        updatedAt: cachePayload.updatedAt,
        nextUpdate: cachePayload.nextUpdate,
        crlNumber: nextNum,
        rootCrlDer: rootCrl.crlDer,
        issuingCrlDer: issuingCrl.crlDer
    };
}

function getPublicCrlDer(tier = 'issuing', revokedIssuingSerials = []) {
    const h = loadLocalPkiHierarchy();
    if (!h) return null;

    if (fs.existsSync(CRL_CACHE_PATH)) {
        try {
            const cache = JSON.parse(fs.readFileSync(CRL_CACHE_PATH, 'utf8'));
            const remainingMs = new Date(cache.nextUpdate).getTime() - Date.now();
            if (remainingMs > CRL_REFRESH_THRESHOLD_DAYS * 86400000) {
                return Buffer.from(tier === 'root' ? cache.rootCrlBase64 : cache.issuingCrlBase64, 'base64');
            }
        } catch (_) {}
    }

    const refreshed = refreshCachedCrlsSync(h, revokedIssuingSerials);
    return tier === 'root' ? refreshed.rootCrlDer : refreshed.issuingCrlDer;
}

/**
 * Handles a public read-only RFC 6960 OCSPRequest DER (`POST /public/pki/ocsp/:tier`).
 */
function handlePublicOcspRequest(tier, reqDerBuffer, { knownSerials = new Set(), revokedSerials = new Map() } = {}) {
    const buildErrorResp = (codeByte) => asn1ToDerBuffer(
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.ENUMERATED, false, String.fromCharCode(codeByte))
        ])
    );

    if (!Buffer.isBuffer(reqDerBuffer) || reqDerBuffer.length < 20 || reqDerBuffer.length > 8192) {
        return buildErrorResp(1); // malformedRequest (1)
    }

    const h = loadLocalPkiHierarchy();
    if (!h) return buildErrorResp(2); // internalError (2)

    const caEntry = tier === 'root' ? h.root : h.issuing;

    try {
        const reqAsn1 = derBufferToAsn1Raw(reqDerBuffer);
        // OCSPRequest ::= SEQUENCE { tbsRequest TBSRequest, optionalSignature [0] EXPLICIT Signature OPTIONAL }
        const tbsReq = reqAsn1.value[0];
        let idx = 0;
        if (tbsReq.value[idx] && tbsReq.value[idx].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC) idx++; // version [0]
        if (tbsReq.value[idx] && tbsReq.value[idx].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC) idx++; // requestorName [1]
        const requestList = tbsReq.value[idx];
        const firstReq = requestList && requestList.value && requestList.value[0];
        const certIdNode = firstReq && firstReq.value && firstReq.value[0];
        if (!certIdNode || !Array.isArray(certIdNode.value) || certIdNode.value.length < 4) {
            return buildErrorResp(1);
        }

        const reqNameHash = Buffer.from(certIdNode.value[1].value, 'binary');
        const reqKeyHash = Buffer.from(certIdNode.value[2].value, 'binary');
        const reqSerialHex = readIntegerHex(certIdNode.value[3]).toUpperCase().replace(/^0+/, '');

        // Verify CertID issuer hashes match this CA tier
        const probeCertId = buildCertIdNode(tier === 'root' ? h.issuing.der : h.signer.der, caEntry.der);
        const expNameHash = Buffer.from(probeCertId.value[1].value, 'binary');
        const expKeyHash = Buffer.from(probeCertId.value[2].value, 'binary');
        if (!reqNameHash.equals(expNameHash) || !reqKeyHash.equals(expKeyHash)) {
            return buildErrorResp(6); // unauthorized (6)
        }

        let status = 'UNKNOWN';
        let revokedAt = null;
        if (revokedSerials.has(reqSerialHex)) {
            status = 'REVOKED';
            revokedAt = revokedSerials.get(reqSerialHex);
        } else if (tier === 'root') {
            const issSerial = h.issuing.certInfo.serialNumber.toUpperCase().replace(/^0+/, '');
            if (reqSerialHex === issSerial) status = 'GOOD';
        } else {
            const sigSerial = h.signer.certInfo.serialNumber.toUpperCase().replace(/^0+/, '');
            if (reqSerialHex === sigSerial || knownSerials.has(reqSerialHex)) status = 'GOOD';
        }

        return signOcspResponseForCertId({
            caTierEntry: caEntry,
            certIdAsn1Node: certIdNode,
            status,
            revokedAt,
            producedAt: new Date()
        });
    } catch (_) {
        return buildErrorResp(1);
    }
}

function getLocalPkiStatusSummary() {
    const h = loadLocalPkiHierarchy();
    if (!h) {
        return { initialized: false, publicPkiUrl: resolvePublicPkiBaseUrl() };
    }
    let crlMeta = null;
    if (fs.existsSync(CRL_CACHE_PATH)) {
        try {
            const c = JSON.parse(fs.readFileSync(CRL_CACHE_PATH, 'utf8'));
            crlMeta = { updatedAt: c.updatedAt, nextUpdate: c.nextUpdate, crlNumber: c.crlNumber };
        } catch (_) {}
    }
    return {
        initialized: true,
        publicPkiUrl: h.publicPkiUrl,
        rootCommonName: h.root.certInfo.commonName,
        rootNotAfter: h.root.certInfo.notAfter,
        issuingCommonName: h.issuing.certInfo.commonName,
        issuingNotAfter: h.issuing.certInfo.notAfter,
        signerCommonName: h.signer.certInfo.commonName,
        signerNotAfter: h.signer.certInfo.notAfter,
        crl: crlMeta,
        endpoints: {
            rootCaCert: `${h.publicPkiUrl}/root-ca.cer`,
            issuingCaCert: `${h.publicPkiUrl}/issuing-ca.cer`,
            rootCrl: `${h.publicPkiUrl}/root-ca.crl`,
            issuingCrl: `${h.publicPkiUrl}/issuing-ca.crl`,
            rootOcsp: `${h.publicPkiUrl}/ocsp/root`,
            issuingOcsp: `${h.publicPkiUrl}/ocsp/issuing`
        }
    };
}

function startCrlAutoRefreshScheduler(getRevokedSerialsFn) {
    if (crlSchedulerTimer) return;
    // Check every 12 hours; .unref() ensures CLI/test processes exit without hanging
    crlSchedulerTimer = setInterval(async () => {
        try {
            const h = loadLocalPkiHierarchy();
            if (!h) return;
            const revItems = typeof getRevokedSerialsFn === 'function' ? await getRevokedSerialsFn() : [];
            getPublicCrlDer('issuing', revItems);
        } catch (err) {
            logger.warn('[LOCAL-PKI] Scheduled CRL refresh check failed:', err.message);
        }
    }, 12 * 3600 * 1000);
    if (typeof crlSchedulerTimer.unref === 'function') {
        crlSchedulerTimer.unref();
    }
}

module.exports = {
    resolvePublicPkiBaseUrl,
    generateAndPersistLocalPkiHierarchy,
    loadLocalPkiHierarchy,
    isCertificateManagedByLocalPki,
    generateFreshLocalPkiLtvBundle,
    refreshCachedCrlsSync,
    getPublicCrlDer,
    handlePublicOcspRequest,
    getLocalPkiStatusSummary,
    startCrlAutoRefreshScheduler
};
