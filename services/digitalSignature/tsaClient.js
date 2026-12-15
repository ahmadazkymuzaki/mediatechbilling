/**
 * RFC 3161 Time-Stamp Authority (TSA) Client & Cryptographic Token Verifier
 *
 * Implements:
 *  - DER TimeStampReq builder (SHA-256 MessageImprint, 64-bit CSPRNG Nonce, certReq=TRUE)
 *  - HTTP/HTTPS transport (`application/timestamp-query` -> `application/timestamp-reply`)
 *  - Full CMS SignedData + TSTInfo (1.2.840.113549.1.9.16.1.4) cryptographic verification:
 *      * PKIStatusInfo check (status 0 granted / 1 grantedWithMods)
 *      * MessageImprint algorithm & 32-byte digest binding check
 *      * Nonce replay protection check
 *      * CMS messageDigest & RSA/ECDSA signature verification via Node `crypto.verify`
 *      * TSA Signer X.509 validity period & EKU `id-kp-timeStamping` (1.3.6.1.5.5.7.3.8) check
 */
const crypto = require('crypto');
const axios = require('axios');
const forge = require('node-forge');
const tls = require('tls');
const {
    OIDS,
    asn1ToDerBuffer,
    derBufferToAsn1,
    makeOidNode,
    readOid,
    makeAlgorithmIdentifier,
    makePositiveIntegerNode,
    readIntegerHex,
    inspectX509Certificate,
    parseGeneralizedOrUtcTime
} = require('./asn1Utils');

const HASH_OID_TO_NODE = {
    [OIDS.sha1]: 'sha1',
    [OIDS.sha256]: 'sha256',
    [OIDS.sha384]: 'sha384',
    [OIDS.sha512]: 'sha512',
    [OIDS.sha256WithRSAEncryption]: 'sha256',
    [OIDS.sha384WithRSAEncryption]: 'sha384',
    [OIDS.sha512WithRSAEncryption]: 'sha512',
    [OIDS.ecdsaWithSHA256]: 'sha256',
    [OIDS.ecdsaWithSHA384]: 'sha384'
};

/**
 * Builds an RFC 3161 TimeStampReq DER buffer over a 32-byte SHA-256 digest.
 */
function buildTimeStampReq(sha256DigestBuffer, { policyOid = null, certReq = true } = {}) {
    if (!Buffer.isBuffer(sha256DigestBuffer) || sha256DigestBuffer.length !== 32) {
        throw new Error('TSA MessageImprint membutuhkan digest SHA-256 sepanjang 32 byte.');
    }

    const nonceBuf = crypto.randomBytes(8);
    nonceBuf[0] &= 0x7f; // Ensure positive non-zero integer
    if (nonceBuf.every((b) => b === 0)) nonceBuf[7] = 1;

    const versionNode = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, '\x01');
    const messageImprintNode = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SEQUENCE,
        true,
        [
            makeAlgorithmIdentifier(OIDS.sha256, true),
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, sha256DigestBuffer.toString('binary'))
        ]
    );

    const seqItems = [versionNode, messageImprintNode];
    if (policyOid) {
        seqItems.push(makeOidNode(policyOid));
    }
    const nonceNode = makePositiveIntegerNode(nonceBuf);
    seqItems.push(nonceNode);

    if (certReq) {
        seqItems.push(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.BOOLEAN, false, '\xff'));
    }

    const reqAsn1 = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, seqItems);
    return {
        reqDer: asn1ToDerBuffer(reqAsn1),
        nonceHex: readIntegerHex(nonceNode)
    };
}

/**
 * Verifies a raw RFC 3161 TimeStampToken (CMS ContentInfo DER) against expected message digest & optional nonce.
 */
function verifyTimeStampToken(tokenDerBuffer, {
    expectedImprintBuffer = null,
    expectedNonceHex = null,
    extraTrustedCaPems = []
} = {}) {
    try {
        if (!Buffer.isBuffer(tokenDerBuffer) || tokenDerBuffer.length < 32) {
            return { valid: false, status: 'INVALID', reason: 'Token timestamp kosong atau rusak.' };
        }

        const contentInfo = derBufferToAsn1(tokenDerBuffer);
        const contentTypeOid = readOid(contentInfo.value && contentInfo.value[0]);
        if (contentTypeOid !== OIDS.signedData) {
            return { valid: false, status: 'INVALID', reason: `ContentInfo OID bukan SignedData (${contentTypeOid || 'unknown'}).` };
        }

        const signedData = contentInfo.value[1].value[0];
        let idx = 0;
        const _sdVersion = signedData.value[idx++];
        const _digestAlgs = signedData.value[idx++];
        const encapContentInfo = signedData.value[idx++];

        let certsNode = null;
        while (idx < signedData.value.length - 1) {
            const node = signedData.value[idx];
            if (node.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && node.type === 0) {
                certsNode = node;
            }
            idx++;
        }
        const signerInfosNode = signedData.value[signedData.value.length - 1];
        if (!signerInfosNode || !Array.isArray(signerInfosNode.value) || signerInfosNode.value.length === 0) {
            return { valid: false, status: 'INVALID', reason: 'TimeStampToken tidak memiliki SignerInfo.' };
        }

        // 1. Parse eContent (TSTInfo)
        const eContentTypeOid = readOid(encapContentInfo.value && encapContentInfo.value[0]);
        if (eContentTypeOid !== OIDS.tstInfo) {
            return { valid: false, status: 'INVALID', reason: `eContentType bukan id-ct-TSTInfo (${eContentTypeOid}).` };
        }
        const eContentWrapper = encapContentInfo.value[1];
        const eContentOctet = eContentWrapper && eContentWrapper.value && eContentWrapper.value[0];
        let tstInfoBytes;
        if (eContentOctet && typeof eContentOctet.value === 'string') {
            tstInfoBytes = Buffer.from(eContentOctet.value, 'binary');
        } else if (eContentOctet && Array.isArray(eContentOctet.value)) {
            // Constructed OCTET STRING fallback
            tstInfoBytes = Buffer.concat(eContentOctet.value.map((c) => Buffer.from(c.value, 'binary')));
        } else {
            return { valid: false, status: 'INVALID', reason: 'TSTInfo payload tidak ditemukan.' };
        }

        const tstInfo = derBufferToAsn1(tstInfoBytes);
        // TSTInfo ::= SEQUENCE { version, policy, messageImprint, serialNumber, genTime, ... }
        const policyOid = readOid(tstInfo.value[1]);
        const msgImprint = tstInfo.value[2];
        const imprintAlgOid = readOid(msgImprint.value[0].value[0]);
        const imprintHashBuf = Buffer.from(msgImprint.value[1].value, 'binary');
        const tsaSerialHex = readIntegerHex(tstInfo.value[3]).toUpperCase();
        const genTimeDate = parseGeneralizedOrUtcTime(tstInfo.value[4]);
        if (!genTimeDate || Number.isNaN(genTimeDate.getTime())) {
            return { valid: false, status: 'INVALID', reason: 'TSTInfo genTime tidak valid.' };
        }

        // Look for optional nonce INTEGER inside remaining TSTInfo fields
        let tokenNonceHex = null;
        for (let i = 5; i < tstInfo.value.length; i++) {
            const f = tstInfo.value[i];
            if (f.tagClass === forge.asn1.Class.UNIVERSAL && f.type === forge.asn1.Type.INTEGER) {
                tokenNonceHex = readIntegerHex(f);
            }
        }

        if (expectedImprintBuffer) {
            if (!imprintHashBuf.equals(expectedImprintBuffer)) {
                return {
                    valid: false,
                    status: 'INVALID',
                    reason: 'MessageImprint pada token TSA tidak cocok dengan hash signature.'
                };
            }
        }

        if (expectedNonceHex && tokenNonceHex && tokenNonceHex !== expectedNonceHex.toLowerCase()) {
            return {
                valid: false,
                status: 'INVALID',
                reason: 'Nonce respons TSA tidak cocok dengan request.'
            };
        }

        // 2. Extract embedded certificates
        const certs = [];
        if (certsNode && Array.isArray(certsNode.value)) {
            for (const cNode of certsNode.value) {
                try {
                    const der = asn1ToDerBuffer(cNode);
                    certs.push(inspectX509Certificate(der));
                } catch (_) {}
            }
        }
        if (certs.length === 0) {
            return { valid: false, status: 'INVALID', reason: 'Sertifikat penandatangan TSA tidak disertakan dalam token.' };
        }

        // 3. Match SignerInfo to TSA certificate & verify CMS signature
        const signerInfo = signerInfosNode.value[0];
        let sIdx = 0;
        const _siVer = signerInfo.value[sIdx++];
        const sidNode = signerInfo.value[sIdx++];
        const digestAlgNode = signerInfo.value[sIdx++];
        const digestOid = readOid(digestAlgNode.value[0]);
        const nodeHashName = HASH_OID_TO_NODE[digestOid] || 'sha256';

        let signedAttrsNode = null;
        if (signerInfo.value[sIdx] && signerInfo.value[sIdx].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && signerInfo.value[sIdx].type === 0) {
            signedAttrsNode = signerInfo.value[sIdx++];
        }
        const _sigAlgNode = signerInfo.value[sIdx++];
        const sigValueNode = signerInfo.value[sIdx++];
        const signatureBytes = Buffer.from(sigValueNode.value, 'binary');

        // Match TSA signer certificate by serialNumber if IssuerAndSerialNumber, or test verify against all embedded certs
        let tsaSignerCert = null;
        if (sidNode.tagClass === forge.asn1.Class.UNIVERSAL && sidNode.type === forge.asn1.Type.SEQUENCE) {
            const sidSerial = readIntegerHex(sidNode.value[1]).toUpperCase();
            tsaSignerCert = certs.find((c) => c.serialNumber.replace(/^0+/, '') === sidSerial.replace(/^0+/, '')) || null;
        }

        let dataToVerify;
        if (signedAttrsNode) {
            // Verify messageDigest attribute equals hash(tstInfoBytes)
            let attrDigest = null;
            for (const attr of signedAttrsNode.value) {
                const aOid = readOid(attr.value && attr.value[0]);
                if (aOid === OIDS.messageDigest) {
                    const valSet = attr.value[1];
                    attrDigest = Buffer.from(valSet.value[0].value, 'binary');
                }
            }
            const computedTstDigest = crypto.createHash(nodeHashName).update(tstInfoBytes).digest();
            if (!attrDigest || !attrDigest.equals(computedTstDigest)) {
                return { valid: false, status: 'INVALID', reason: 'Digest TSTInfo pada SignedAttributes TSA tidak cocok.' };
            }

            // Re-tag IMPLICIT [0] (0xA0) to universal SET (0x31) preserving exact inner bytes as signed by TSA!
            const rawAttrDer = Buffer.from(asn1ToDerBuffer(signedAttrsNode));
            rawAttrDer[0] = 0x31;
            dataToVerify = rawAttrDer;
        } else {
            dataToVerify = tstInfoBytes;
        }

        const candidateCerts = tsaSignerCert ? [tsaSignerCert, ...certs.filter((c) => c !== tsaSignerCert)] : certs;
        let matchedCert = null;
        for (const cand of candidateCerts) {
            try {
                if (crypto.verify(nodeHashName, dataToVerify, cand.x509.publicKey, signatureBytes)) {
                    matchedCert = cand;
                    break;
                }
            } catch (_) {}
        }

        if (!matchedCert) {
            return { valid: false, status: 'INVALID', reason: 'Tanda tangan kriptografis token TSA gagal diverifikasi.' };
        }

        // 4. Check EKU id-kp-timeStamping (RFC 3161 §2.3 requires critical EKU timeStamping on TSA signer cert)
        if (matchedCert.ekuOids.length > 0 && !matchedCert.ekuOids.includes(OIDS.kpTimeStamping)) {
            return { valid: false, status: 'INVALID', reason: 'Sertifikat TSA tidak memiliki Extended Key Usage timeStamping.' };
        }

        // 5. Check TSA signer certificate validity at genTime
        const notBeforeMs = new Date(matchedCert.notBefore).getTime();
        const notAfterMs = new Date(matchedCert.notAfter).getTime();
        const genMs = genTimeDate.getTime();
        if (genMs < notBeforeMs - 60000 || genMs > notAfterMs + 60000) {
            return { valid: false, status: 'INVALID', reason: 'Waktu token TSA berada di luar masa berlaku sertifikat TSA.' };
        }

        // 6. Validate TSA certificate chain up to Root CA (custom trusted CAs + system TLS Root CAs)
        const chainTrusted = verifyTsaCertChain(matchedCert, certs, extraTrustedCaPems);

        return {
            valid: true,
            status: 'VALID',
            genTime: genTimeDate.toISOString(),
            policyOid,
            hashAlgorithm: HASH_OID_TO_NODE[imprintAlgOid] ? HASH_OID_TO_NODE[imprintAlgOid].toUpperCase() : imprintAlgOid,
            messageImprintHex: imprintHashBuf.toString('hex').toUpperCase(),
            nonceHex: tokenNonceHex,
            tsaSerial: tsaSerialHex,
            tsaSubject: matchedCert.subjectDn,
            tsaCommonName: matchedCert.commonName,
            tsaIssuer: matchedCert.issuerDn,
            tsaIssuerCommonName: matchedCert.issuerCommonName,
            tsaCertFingerprint: matchedCert.fingerprintSha256,
            tsaCertNotBefore: matchedCert.notBefore,
            tsaCertNotAfter: matchedCert.notAfter,
            chainTrusted,
            certsDer: certs.map((c) => c.der),
            certsInfo: certs
        };
    } catch (err) {
        return {
            valid: false,
            status: 'INVALID',
            reason: `Gagal mem-parsing/memverifikasi token TSA: ${err.message}`
        };
    }
}

function verifyTsaCertChain(leafInfo, embeddedInfos, extraTrustedCaPems = []) {
    try {
        const trustAnchors = [];
        for (const pem of extraTrustedCaPems) {
            try { trustAnchors.push(new crypto.X509Certificate(pem)); } catch (_) {}
        }
        for (const sysPem of (tls.rootCertificates || [])) {
            try { trustAnchors.push(new crypto.X509Certificate(sysPem)); } catch (_) {}
        }

        let current = leafInfo.x509;
        const visited = new Set([leafInfo.fingerprintSha256]);

        for (let depth = 0; depth < 8; depth++) {
            // Check if current is directly issued by any trust anchor (or IS a trust anchor)
            for (const root of trustAnchors) {
                if (current.fingerprint256 === root.fingerprint256) return true;
                if (current.issuer === root.subject) {
                    try {
                        if (current.verify(root.publicKey)) return true;
                    } catch (_) {}
                }
            }
            // Otherwise find intermediate in embeddedInfos
            let nextCert = null;
            for (const cand of embeddedInfos) {
                if (visited.has(cand.fingerprintSha256)) continue;
                if (current.issuer === cand.x509.subject) {
                    try {
                        if (current.verify(cand.x509.publicKey)) {
                            nextCert = cand;
                            break;
                        }
                    } catch (_) {}
                }
            }
            if (!nextCert) return false;
            visited.add(nextCert.fingerprintSha256);
            current = nextCert.x509;
        }
        return false;
    } catch (_) {
        return false;
    }
}

/**
 * Requests a trusted RFC 3161 Timestamp Token from a remote TSA and cryptographically verifies it.
 * NEVER fabricates a local clock fallback if TSA fails or times out!
 */
async function requestTrustedTimestamp(dataToHashBuffer, {
    tsaUrl,
    username = '',
    password = '',
    timeoutMs = 12000,
    policyOid = null,
    extraTrustedCaPems = [],
    isAlreadyHashed = false
} = {}) {
    if (!tsaUrl || !/^https?:\/\//i.test(String(tsaUrl).trim())) {
        return {
            ok: false,
            status: 'UNAVAILABLE',
            reason: 'Endpoint TSA belum dikonfigurasi.',
            tsaUrl: tsaUrl || null
        };
    }

    const cleanUrl = String(tsaUrl).trim();
    const imprint = isAlreadyHashed
        ? dataToHashBuffer
        : crypto.createHash('sha256').update(dataToHashBuffer).digest();

    const { reqDer, nonceHex } = buildTimeStampReq(imprint, { policyOid, certReq: true });

    const headers = {
        'Content-Type': 'application/timestamp-query',
        'Accept': 'application/timestamp-reply',
        'User-Agent': 'MediaTech-Billing-PAdES/2.1'
    };
    const axiosCfg = {
        method: 'POST',
        url: cleanUrl,
        data: reqDer,
        headers,
        responseType: 'arraybuffer',
        timeout: timeoutMs,
        maxContentLength: 2 * 1024 * 1024,
        validateStatus: (s) => s >= 200 && s < 300
    };
    if (username && password) {
        axiosCfg.auth = { username, password };
    }

    let respDer;
    try {
        const res = await axios(axiosCfg);
        respDer = Buffer.from(res.data);
    } catch (netErr) {
        const isTimeout = netErr.code === 'ECONNABORTED' || /timeout/i.test(netErr.message);
        return {
            ok: false,
            status: 'UNAVAILABLE',
            tsaUrl: cleanUrl,
            reason: isTimeout
                ? `Koneksi ke server TSA timeout (${timeoutMs}ms).`
                : `Gagal menghubungi server TSA: ${netErr.message}`
        };
    }

    // Parse TimeStampResp ::= SEQUENCE { status PKIStatusInfo, timeStampToken TimeStampToken OPTIONAL }
    try {
        const tsResp = derBufferToAsn1(respDer);
        if (!tsResp || tsResp.type !== forge.asn1.Type.SEQUENCE || !Array.isArray(tsResp.value) || tsResp.value.length < 1) {
            return { ok: false, status: 'INVALID', tsaUrl: cleanUrl, reason: 'Respons TSA bukan ASN.1 TimeStampResp yang valid.' };
        }
        const pkiStatusInfo = tsResp.value[0];
        const statusCode = parseInt(readIntegerHex(pkiStatusInfo.value[0]) || '99', 16);
        if (statusCode !== 0 && statusCode !== 1) {
            let statusMsg = `PKIStatus=${statusCode}`;
            if (pkiStatusInfo.value[1] && Array.isArray(pkiStatusInfo.value[1].value)) {
                statusMsg += ': ' + pkiStatusInfo.value[1].value.map((v) => v.value).join(' ');
            }
            return { ok: false, status: 'INVALID', tsaUrl: cleanUrl, reason: `TSA menolak permintaan timestamp (${statusMsg}).` };
        }

        if (!tsResp.value[1]) {
            return { ok: false, status: 'INVALID', tsaUrl: cleanUrl, reason: 'Respons TSA berstatus granted namun tidak menyertakan TimeStampToken.' };
        }

        const tokenDer = asn1ToDerBuffer(tsResp.value[1]);
        const verified = verifyTimeStampToken(tokenDer, {
            expectedImprintBuffer: imprint,
            expectedNonceHex: nonceHex,
            extraTrustedCaPems
        });

        if (!verified.valid) {
            return {
                ok: false,
                status: 'INVALID',
                tsaUrl: cleanUrl,
                reason: verified.reason
            };
        }

        return {
            ok: true,
            status: 'VALID',
            tsaUrl: cleanUrl,
            tokenDer,
            ...verified
        };
    } catch (parseErr) {
        return {
            ok: false,
            status: 'INVALID',
            tsaUrl: cleanUrl,
            reason: `Respons TSA rusak / tidak sesuai RFC 3161: ${parseErr.message}`
        };
    }
}

module.exports = {
    buildTimeStampReq,
    verifyTimeStampToken,
    requestTrustedTimestamp
};
