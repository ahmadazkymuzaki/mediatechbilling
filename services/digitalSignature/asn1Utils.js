/**
 * ASN.1 DER, X.509 Extension, ESSCertIDv2 (RFC 5035), and Keystore Encryption Utilities
 * Strict X.690 DER compliance for ETSI EN 319 122-1 (CAdES) & ETSI EN 319 142-1 (PAdES).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const forge = require('node-forge');

const OIDS = {
    data: '1.2.840.113549.1.7.1',
    signedData: '1.2.840.113549.1.7.2',
    contentType: '1.2.840.113549.1.9.3',
    messageDigest: '1.2.840.113549.1.9.4',
    signingTime: '1.2.840.113549.1.9.5',
    counterSignature: '1.2.840.113549.1.9.6',
    signingCertificate: '1.2.840.113549.1.9.16.2.12',
    signatureTimeStampToken: '1.2.840.113549.1.9.16.2.14',
    signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
    tstInfo: '1.2.840.113549.1.9.16.1.4',
    sha1: '1.3.14.3.2.26',
    sha256: '2.16.840.1.101.3.4.2.1',
    sha384: '2.16.840.1.101.3.4.2.2',
    sha512: '2.16.840.1.101.3.4.2.3',
    rsaEncryption: '1.2.840.113549.1.1.1',
    sha256WithRSAEncryption: '1.2.840.113549.1.1.11',
    sha384WithRSAEncryption: '1.2.840.113549.1.1.12',
    sha512WithRSAEncryption: '1.2.840.113549.1.1.13',
    ecdsaWithSHA256: '1.2.840.10045.4.3.2',
    ecdsaWithSHA384: '1.2.840.10045.4.3.3',
    kpTimeStamping: '1.3.6.1.5.5.7.3.8',
    kpOCSPSigning: '1.3.6.1.5.5.7.3.9',
    authorityInfoAccess: '1.3.6.1.5.5.7.1.1',
    adOcsp: '1.3.6.1.5.5.7.48.1',
    adCaIssuers: '1.3.6.1.5.5.7.48.2',
    ocspBasic: '1.3.6.1.5.5.7.48.1.1',
    ocspNonce: '1.3.6.1.5.5.7.48.1.2',
    ocspNoCheck: '1.3.6.1.5.5.7.48.1.5',
    crlNumber: '2.5.29.20',
    crlDistributionPoints: '2.5.29.31',
    keyUsage: '2.5.29.15',
    extendedKeyUsage: '2.5.29.37',
    basicConstraints: '2.5.29.19',
    subjectKeyIdentifier: '2.5.29.14',
    authorityKeyIdentifier: '2.5.29.35'
};

function asn1ToDerBuffer(asn1Node) {
    return Buffer.from(forge.asn1.toDer(asn1Node).getBytes(), 'binary');
}

function derBufferToAsn1(buf, strict = false) {
    const bin = Buffer.isBuffer(buf) ? buf.toString('binary') : String(buf);
    return forge.asn1.fromDer(forge.util.createBuffer(bin), { strict, parseAllBytes: false });
}

function derBufferToAsn1Raw(buf, strict = false) {
    const bin = Buffer.isBuffer(buf) ? buf.toString('binary') : String(buf);
    return forge.asn1.fromDer(forge.util.createBuffer(bin), { strict, parseAllBytes: false, decodeBitStrings: false });
}

function makeOidNode(oidStr) {
    return forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OID,
        false,
        forge.asn1.oidToDer(oidStr).getBytes()
    );
}

function readOid(asn1Node) {
    if (!asn1Node || asn1Node.type !== forge.asn1.Type.OID) return null;
    return forge.asn1.derToOid(asn1Node.value);
}

function makeNullNode() {
    return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, '');
}

function makeAlgorithmIdentifier(oidStr, includeNull = true) {
    const items = [makeOidNode(oidStr)];
    if (includeNull) items.push(makeNullNode());
    return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, items);
}

/**
 * Encodes a positive integer buffer as canonical ASN.1 DER INTEGER (adds leading 0x00 if MSB >= 0x80).
 */
function makePositiveIntegerNode(buf) {
    let bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'hex');
    while (bytes.length > 1 && bytes[0] === 0x00 && (bytes[1] & 0x80) === 0) {
        bytes = bytes.subarray(1);
    }
    if (bytes.length === 0) bytes = Buffer.from([0x00]);
    if (bytes[0] & 0x80) {
        bytes = Buffer.concat([Buffer.from([0x00]), bytes]);
    }
    return forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.INTEGER,
        false,
        bytes.toString('binary')
    );
}

function readIntegerHex(asn1Node) {
    if (!asn1Node || typeof asn1Node.value !== 'string') return '';
    let b = Buffer.from(asn1Node.value, 'binary');
    while (b.length > 1 && b[0] === 0x00) b = b.subarray(1);
    return b.toString('hex').toLowerCase();
}

/**
 * X.690 §11.6: Elements of SET OF MUST be sorted in ascending lexicographical order of their DER encodings.
 * Without this, Java BouncyCastle / EU DSS / Komdigi verifyPDF rejects SignedAttributes hash!
 */
function sortAsn1SetElementsCanonically(elements) {
    return [...elements]
        .map((el) => ({ el, der: asn1ToDerBuffer(el) }))
        .sort((a, b) => Buffer.compare(a.der, b.der))
        .map((item) => item.el);
}

/**
 * Builds RFC 5035 SigningCertificateV2 Attribute (id-aa-signingCertificateV2, 1.2.840.113549.1.9.16.2.47).
 * Note: In RFC 5035, hashAlgorithm DEFAULTs to id-sha256. Per X.690 DER §11.5, DEFAULT values MUST be omitted!
 */
function buildSigningCertificateV2Attribute(certDerBuffer) {
    const certAsn1 = derBufferToAsn1(certDerBuffer);
    const tbs = certAsn1.value[0];
    const hasExplicitVersion = tbs.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && tbs.value[0].type === 0;
    const serialNode = tbs.value[hasExplicitVersion ? 1 : 0];
    const issuerNode = tbs.value[hasExplicitVersion ? 3 : 2];

    const certHash = crypto.createHash('sha256').update(certDerBuffer).digest();

    // GeneralName ::= directoryName [4] EXPLICIT Name
    const generalNameDir = forge.asn1.create(
        forge.asn1.Class.CONTEXT_SPECIFIC,
        4,
        true,
        [issuerNode]
    );
    const generalNames = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SEQUENCE,
        true,
        [generalNameDir]
    );
    const issuerSerial = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SEQUENCE,
        true,
        [generalNames, serialNode]
    );

    // ESSCertIDv2 ::= SEQUENCE { hashAlgorithm DEFAULT sha-256 (OMITTED in DER), certHash OCTET STRING, issuerSerial IssuerSerial }
    const essCertIdV2 = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SEQUENCE,
        true,
        [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, certHash.toString('binary')),
            issuerSerial
        ]
    );

    const certsSeq = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SEQUENCE,
        true,
        [essCertIdV2]
    );

    const signingCertV2 = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SEQUENCE,
        true,
        [certsSeq]
    );

    return forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SEQUENCE,
        true,
        [
            makeOidNode(OIDS.signingCertificateV2),
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [signingCertV2])
        ]
    );
}

/**
 * Extracts AIA (OCSP, caIssuers), CRL Distribution Points, KeyUsage, EKU, DN, Fingerprints from PEM/DER X.509 Certificate.
 */
function inspectX509Certificate(pemOrDer) {
    const derBuf = Buffer.isBuffer(pemOrDer)
        ? pemOrDer
        : Buffer.from(
            forge.asn1.toDer(forge.pki.certificateToAsn1(forge.pki.certificateFromPem(String(pemOrDer)))).getBytes(),
            'binary'
        );

    const x509 = new crypto.X509Certificate(derBuf);
    const pem = x509.toString();
    const fingerprintSha256 = crypto.createHash('sha256').update(derBuf).digest('hex').toUpperCase();
    const fingerprintSha1 = crypto.createHash('sha1').update(derBuf).digest('hex').toUpperCase();

    let forgeCert = null;
    try {
        forgeCert = forge.pki.certificateFromAsn1(derBufferToAsn1(derBuf));
    } catch (_) {}

    const getAttr = (fields, shortOrName) => {
        if (!fields) return '';
        const found = fields.find((a) => a.shortName === shortOrName || a.name === shortOrName);
        return found ? String(found.value || '') : '';
    };

    const subjectFields = forgeCert ? forgeCert.subject.attributes : [];
    const issuerFields = forgeCert ? forgeCert.issuer.attributes : [];

    // Parse AIA & CRL URLs directly from ASN.1 extensions so it works on all Node & OpenSSL versions
    const ocspUrls = [];
    const caIssuersUrls = [];
    const crlUrls = [];
    const ekuOids = [];
    let isCa = Boolean(x509.ca);
    let hasOcspNoCheck = false;
    let keyUsageFlags = {};

    if (forgeCert && Array.isArray(forgeCert.extensions)) {
        for (const ext of forgeCert.extensions) {
            try {
                if (ext.id === OIDS.authorityInfoAccess && ext.value) {
                    const aiaSeq = derBufferToAsn1(Buffer.from(ext.value, 'binary'));
                    for (const desc of (aiaSeq.value || [])) {
                        const methodOid = readOid(desc.value && desc.value[0]);
                        const locNode = desc.value && desc.value[1];
                        // uniformResourceIdentifier is [6] IMPLICIT IA5String
                        if (locNode && locNode.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && locNode.type === 6) {
                            const uri = Buffer.from(locNode.value, 'binary').toString('utf8').trim();
                            if (/^https?:\/\//i.test(uri)) {
                                if (methodOid === OIDS.adOcsp) ocspUrls.push(uri);
                                else if (methodOid === OIDS.adCaIssuers) caIssuersUrls.push(uri);
                            }
                        }
                    }
                } else if (ext.id === OIDS.crlDistributionPoints && ext.value) {
                    const crlSeq = derBufferToAsn1(Buffer.from(ext.value, 'binary'));
                    const collectUris = (node) => {
                        if (!node) return;
                        if (node.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && node.type === 6 && typeof node.value === 'string') {
                            const uri = Buffer.from(node.value, 'binary').toString('utf8').trim();
                            if (/^https?:\/\//i.test(uri)) crlUrls.push(uri);
                        }
                        if (Array.isArray(node.value)) node.value.forEach(collectUris);
                    };
                    collectUris(crlSeq);
                } else if (ext.id === OIDS.extendedKeyUsage && ext.value) {
                    const ekuSeq = derBufferToAsn1(Buffer.from(ext.value, 'binary'));
                    for (const oidNode of (ekuSeq.value || [])) {
                        const oid = readOid(oidNode);
                        if (oid) ekuOids.push(oid);
                    }
                } else if (ext.id === OIDS.keyUsage) {
                    keyUsageFlags = {
                        digitalSignature: Boolean(ext.digitalSignature),
                        nonRepudiation: Boolean(ext.nonRepudiation || ext.contentCommitment),
                        keyCertSign: Boolean(ext.keyCertSign),
                        cRLSign: Boolean(ext.cRLSign)
                    };
                } else if (ext.id === OIDS.basicConstraints) {
                    if (typeof ext.cA === 'boolean') isCa = ext.cA;
                } else if (ext.id === OIDS.ocspNoCheck) {
                    hasOcspNoCheck = true;
                }
            } catch (_) {}
        }
    }

    // Fallback: parse x509.infoAccess text if present
    if (x509.infoAccess) {
        for (const line of String(x509.infoAccess).split(/\r?\n/)) {
            const mOcsp = line.match(/OCSP\s*-\s*URI:(https?:\/\/\S+)/i);
            if (mOcsp && !ocspUrls.includes(mOcsp[1])) ocspUrls.push(mOcsp[1]);
            const mCa = line.match(/CA Issuers\s*-\s*URI:(https?:\/\/\S+)/i);
            if (mCa && !caIssuersUrls.includes(mCa[1])) caIssuersUrls.push(mCa[1]);
        }
    }

    let isSelfSigned = false;
    try {
        isSelfSigned = (x509.subject === x509.issuer) && x509.verify(x509.publicKey);
    } catch (_) {
        isSelfSigned = (x509.subject === x509.issuer);
    }

    const pubKeyDetails = x509.publicKey.asymmetricKeyDetails || {};
    const keyAlgorithm = (x509.publicKey.asymmetricKeyType || 'rsa').toUpperCase();
    const keySize = pubKeyDetails.modulusLength || (pubKeyDetails.namedCurve ? 256 : null);

    // Detect official Indonesian PSrE / Komdigi issuers by Issuer Organization / OID / CN
    const issuerStr = `${x509.issuer} ${getAttr(issuerFields, 'O')} ${getAttr(issuerFields, 'CN')}`;
    const isPsreIssued = !isSelfSigned && /(BSrE|BSSN|Balai Sertifikasi Elektronik|Peruri|Privy|PrivyID|VIDA|Indonesia Digital Identity|Tilaka|Djelas|TekenAja|Xignature|Kominfo|Komdigi|Root CA Indonesia)/i.test(issuerStr);

    return {
        x509,
        der: derBuf,
        pem,
        commonName: getAttr(subjectFields, 'CN') || x509.subject,
        email: getAttr(subjectFields, 'E') || getAttr(subjectFields, 'emailAddress') || '',
        title: getAttr(subjectFields, 'T') || getAttr(subjectFields, 'title') || '',
        organization: getAttr(subjectFields, 'O') || '',
        organizationalUnit: getAttr(subjectFields, 'OU') || '',
        country: getAttr(subjectFields, 'C') || '',
        subjectDn: x509.subject.replace(/\n/g, ', '),
        issuerDn: x509.issuer.replace(/\n/g, ', '),
        issuerCommonName: getAttr(issuerFields, 'CN') || x509.issuer.replace(/\n/g, ', '),
        serialNumber: String(x509.serialNumber || '').toUpperCase(),
        fingerprintSha256,
        fingerprintSha1,
        notBefore: new Date(x509.validFrom).toISOString(),
        notAfter: new Date(x509.validTo).toISOString(),
        isSelfSigned,
        isCa,
        hasOcspNoCheck,
        isPsreIssued,
        keyAlgorithm,
        keySize,
        keyUsage: keyUsageFlags,
        ekuOids,
        ocspUrls,
        caIssuersUrls,
        crlUrls
    };
}

/**
 * AES-256-GCM encryption at rest for PKCS#12 / keystores so raw private keys never sit unprotected on disk.
 */
function getMasterEncryptionKey() {
    const keyDir = path.join(__dirname, '..', '..', 'data', 'certs');
    const keyFile = path.join(keyDir, '.keystore-master.key');
    const envSecret = process.env.DIGITAL_SIGNATURE_MASTER_KEY || process.env.SESSION_SECRET;
    if (envSecret && envSecret.length >= 32) {
        return crypto.createHash('sha256').update(envSecret).digest();
    }
    if (fs.existsSync(keyFile)) {
        const storedHex = fs.readFileSync(keyFile, 'utf8').trim();
        return crypto.createHash('sha256').update(storedHex).digest();
    }
    fs.mkdirSync(keyDir, { recursive: true });
    const hexSeed = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(keyFile, hexSeed, { mode: 0o600 });
    return crypto.createHash('sha256').update(hexSeed).digest();
}

function encryptKeystoreBuffer(plainBuffer) {
    const key = getMasterEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(plainBuffer), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from('MTBK1'), iv, tag, enc]);
}

function decryptKeystoreBuffer(encBuffer) {
    if (!Buffer.isBuffer(encBuffer) || encBuffer.length < 33 || encBuffer.subarray(0, 5).toString('ascii') !== 'MTBK1') {
        // Legacy unencrypted file fallback
        return encBuffer;
    }
    const key = getMasterEncryptionKey();
    const iv = encBuffer.subarray(5, 17);
    const tag = encBuffer.subarray(17, 33);
    const ciphertext = encBuffer.subarray(33);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function parseGeneralizedOrUtcTime(asn1Node) {
    if (!asn1Node || typeof asn1Node.value !== 'string') return null;
    const s = asn1Node.value.trim();
    if (asn1Node.type === forge.asn1.Type.UTCTIME) {
        // YYMMDDHHMMSSZ
        const m = s.match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(Z|[+-]\d{4})?$/);
        if (!m) return null;
        const yr = parseInt(m[1], 10);
        const fullYr = yr >= 50 ? 1900 + yr : 2000 + yr;
        return new Date(Date.UTC(fullYr, parseInt(m[2], 10) - 1, parseInt(m[3], 10), parseInt(m[4], 10), parseInt(m[5], 10), parseInt(m[6] || '0', 10)));
    }
    // GeneralizedTime: YYYYMMDDHHMMSS(.fff)?Z
    const m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(?:\.(\d+))?(Z|[+-]\d{4})?$/);
    if (!m) return null;
    const ms = m[7] ? Math.round(parseFloat('0.' + m[7]) * 1000) : 0;
    return new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10), parseInt(m[4], 10), parseInt(m[5], 10), parseInt(m[6] || '0', 10), ms));
}

module.exports = {
    OIDS,
    asn1ToDerBuffer,
    derBufferToAsn1,
    derBufferToAsn1Raw,
    makeOidNode,
    readOid,
    makeNullNode,
    makeAlgorithmIdentifier,
    makePositiveIntegerNode,
    readIntegerHex,
    sortAsn1SetElementsCanonically,
    buildSigningCertificateV2Attribute,
    inspectX509Certificate,
    encryptKeystoreBuffer,
    decryptKeystoreBuffer,
    parseGeneralizedOrUtcTime
};
