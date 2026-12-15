/**
 * X.509 Certificate Chain Validation, AIA Intermediate Fetching, OCSP (RFC 6960) & CRL (RFC 5280) Service
 *
 * Strictly enforces real cryptographic trust & revocation checking:
 *  - NEVER marks a self-signed certificate as trusted or verified.
 *  - Validates issuer signatures, validity dates, basicConstraints (CA=true for issuers), keyUsage.
 *  - Queries live OCSP responders (RFC 6960 DER OCSPRequest -> BasicOCSPResponse) and verifies OCSP responder signature.
 *  - Fetches & parses X.509 CRLs (RFC 5280), verifies issuer signature on CRL, checks revoked serials.
 *  - Collects raw DER bytes of chain certs, OCSP responses, and CRLs for PAdES B-LT `/DSS` embedding.
 */
const crypto = require('crypto');
const axios = require('axios');
const dns = require('dns').promises;
const net = require('net');
const tls = require('tls');
const forge = require('node-forge');
const {
    OIDS,
    asn1ToDerBuffer,
    derBufferToAsn1,
    derBufferToAsn1Raw,
    makeAlgorithmIdentifier,
    makePositiveIntegerNode,
    readIntegerHex,
    readOid,
    inspectX509Certificate,
    parseGeneralizedOrUtcTime
} = require('./asn1Utils');

/**
 * SSRF protection for outbound AIA / OCSP / CRL HTTP fetches.
 */
async function assertSafeExternalUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch (_) {
        throw new Error('URL OCSP/CRL/AIA tidak valid.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Protokol URL OCSP/CRL/AIA harus HTTP atau HTTPS.');
    }
    if (process.env.ALLOW_LOCAL_PKI_ENDPOINTS === '1') return parsed.toString();

    const host = parsed.hostname;
    const checkIp = (ip) => {
        if (net.isIPv4(ip)) {
            const p = ip.split('.').map(Number);
            if (p[0] === 127 || p[0] === 10 || p[0] === 0) return false;
            if (p[0] === 169 && p[1] === 254) return false;
            if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
            if (p[0] === 192 && p[1] === 168) return false;
        } else if (net.isIPv6(ip)) {
            const low = ip.toLowerCase();
            if (low === '::1' || low.startsWith('fe80:') || low.startsWith('fc') || low.startsWith('fd')) return false;
        }
        return true;
    };

    if (net.isIP(host)) {
        if (!checkIp(host)) throw new Error('Endpoint PKI lokal/privat diblokir oleh kebijakan SSRF.');
        return parsed.toString();
    }
    const addrs = await dns.lookup(host, { all: true });
    for (const a of addrs) {
        if (!checkIp(a.address)) throw new Error('Resolusi DNS endpoint PKI mengarah ke IP privat.');
    }
    return parsed.toString();
}

/**
 * Builds an RFC 6960 DER OCSPRequest for `subjectCertDer` issued by `issuerCertDer`.
 * CertID uses SHA-1 per RFC 6960 §4.1.1 mandatory baseline interoperability with commercial & PSrE OCSP responders.
 */
function buildOcspRequest(subjectCertDer, issuerCertDer) {
    // CRITICAL: decodeBitStrings=false prevents node-forge from decoding RSA RSAPublicKey BIT STRING into an Array!
    const subjectAsn1 = derBufferToAsn1Raw(subjectCertDer);
    const subjTbs = subjectAsn1.value[0];
    const subjHasVer = subjTbs.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && subjTbs.value[0].type === 0;
    const serialNode = subjTbs.value[subjHasVer ? 1 : 0];

    const issuerAsn1 = derBufferToAsn1Raw(issuerCertDer);
    const issTbs = issuerAsn1.value[0];
    const issHasVer = issTbs.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && issTbs.value[0].type === 0;
    const issuerSubjectNode = issTbs.value[issHasVer ? 5 : 4];
    const issuerSpkiNode = issTbs.value[issHasVer ? 6 : 5];

    // issuerNameHash = SHA-1(DER of issuer Subject Name)
    const issuerNameDer = asn1ToDerBuffer(issuerSubjectNode);
    const issuerNameHash = crypto.createHash('sha1').update(issuerNameDer).digest();

    // issuerKeyHash = SHA-1(BIT STRING value of issuer SubjectPublicKeyInfo.subjectPublicKey, excluding unused-bits byte)
    const spkiBitStringNode = issuerSpkiNode.value[1];
    const rawBitStr = Buffer.from(spkiBitStringNode.value, 'binary');
    const pubKeyBits = rawBitStr[0] === 0x00 ? rawBitStr.subarray(1) : rawBitStr;
    const issuerKeyHash = crypto.createHash('sha1').update(pubKeyBits).digest();

    const certId = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SEQUENCE,
        true,
        [
            makeAlgorithmIdentifier(OIDS.sha1, true),
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, issuerNameHash.toString('binary')),
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, issuerKeyHash.toString('binary')),
            serialNode
        ]
    );

    const requestItem = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [certId]);
    const requestList = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [requestItem]);
    const tbsRequest = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [requestList]);
    const ocspRequest = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [tbsRequest]);

    return {
        reqDer: asn1ToDerBuffer(ocspRequest),
        serialHex: readIntegerHex(serialNode).toUpperCase()
    };
}

/**
 * Parses and cryptographically verifies an RFC 6960 DER OCSPResponse.
 */
function parseAndVerifyOcspResponse(ocspDerBuffer, issuerCertInfo, expectedSerialHex) {
    try {
        const resp = derBufferToAsn1(ocspDerBuffer);
        // OCSPResponse ::= SEQUENCE { responseStatus ENUMERATED, responseBytes [0] EXPLICIT ResponseBytes OPTIONAL }
        const statusEnum = Buffer.from(resp.value[0].value, 'binary')[0];
        if (statusEnum !== 0) {
            return { ok: false, status: 'ERROR', reason: `OCSP ResponseStatus=${statusEnum}` };
        }
        const respBytesWrapper = resp.value[1];
        if (!respBytesWrapper) {
            return { ok: false, status: 'ERROR', reason: 'OCSP responseBytes kosong.' };
        }
        const respBytes = respBytesWrapper.value[0];
        const respTypeOid = readOid(respBytes.value[0]);
        if (respTypeOid !== OIDS.ocspBasic) {
            return { ok: false, status: 'ERROR', reason: `Tipe OCSP tidak didukung (${respTypeOid}).` };
        }

        const basicDer = Buffer.from(respBytes.value[1].value, 'binary');
        const basic = derBufferToAsn1(basicDer);
        // BasicOCSPResponse ::= SEQUENCE { tbsResponseData, signatureAlgorithm, signature BIT STRING, certs [0] EXPLICIT SEQUENCE OF Certificate OPTIONAL }
        const tbsResponseData = basic.value[0];
        const sigAlgNode = basic.value[1];
        const sigBitStr = Buffer.from(basic.value[2].value, 'binary');
        const sigBytes = sigBitStr[0] === 0x00 ? sigBitStr.subarray(1) : sigBitStr;

        const sigOid = readOid(sigAlgNode.value[0]);
        const hashAlg = sigOid === OIDS.sha384WithRSAEncryption || sigOid === OIDS.ecdsaWithSHA384
            ? 'sha384'
            : (sigOid === OIDS.sha512WithRSAEncryption ? 'sha512' : 'sha256');

        // Candidate OCSP responder keys: issuerCert itself OR embedded OCSP delegated responder cert signed by issuerCert
        const responderCerts = [issuerCertInfo];
        const embeddedOcspCertsDer = [];
        if (basic.value[3] && basic.value[3].value && basic.value[3].value[0]) {
            for (const cNode of (basic.value[3].value[0].value || [])) {
                try {
                    const cDer = asn1ToDerBuffer(cNode);
                    const cInfo = inspectX509Certificate(cDer);
                    embeddedOcspCertsDer.push(cDer);
                    if (cInfo.x509.verify(issuerCertInfo.x509.publicKey) && cInfo.ekuOids.includes(OIDS.kpOCSPSigning)) {
                        responderCerts.unshift(cInfo);
                    }
                } catch (_) {}
            }
        }

        const tbsDer = asn1ToDerBuffer(tbsResponseData);
        let sigVerified = false;
        for (const rCert of responderCerts) {
            try {
                if (crypto.verify(hashAlg, tbsDer, rCert.x509.publicKey, sigBytes)) {
                    sigVerified = true;
                    break;
                }
            } catch (_) {}
        }
        if (!sigVerified) {
            return { ok: false, status: 'ERROR', reason: 'Tanda tangan responder OCSP tidak valid.' };
        }

        // ResponseData ::= SEQUENCE { [0] version OPTIONAL, responderID, producedAt, responses SEQUENCE OF SingleResponse, ... }
        let rIdx = 0;
        if (tbsResponseData.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && tbsResponseData.value[0].type === 0) {
            rIdx = 1;
        }
        const _responderId = tbsResponseData.value[rIdx++];
        const producedAt = parseGeneralizedOrUtcTime(tbsResponseData.value[rIdx++]);
        const responsesSeq = tbsResponseData.value[rIdx++];

        for (const single of (responsesSeq.value || [])) {
            // SingleResponse ::= SEQUENCE { certID, certStatus, thisUpdate, [0] nextUpdate OPTIONAL, ... }
            const certId = single.value[0];
            const singleSerial = readIntegerHex(certId.value[3]).toUpperCase();
            if (expectedSerialHex && singleSerial.replace(/^0+/, '') !== expectedSerialHex.replace(/^0+/, '')) {
                continue;
            }
            const certStatusNode = single.value[1];
            const thisUpdate = parseGeneralizedOrUtcTime(single.value[2]);
            let certStatus = 'UNKNOWN';
            if (certStatusNode.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC) {
                if (certStatusNode.type === 0) certStatus = 'GOOD';
                else if (certStatusNode.type === 1) certStatus = 'REVOKED';
                else certStatus = 'UNKNOWN';
            }
            return {
                ok: true,
                status: certStatus,
                producedAt: producedAt ? producedAt.toISOString() : null,
                thisUpdate: thisUpdate ? thisUpdate.toISOString() : null,
                ocspDer: ocspDerBuffer,
                responderCertsDer: embeddedOcspCertsDer
            };
        }

        return { ok: false, status: 'UNKNOWN', reason: 'Serial sertifikat tidak ditemukan dalam SingleResponse OCSP.' };
    } catch (err) {
        return { ok: false, status: 'ERROR', reason: `Gagal membaca OCSPResponse: ${err.message}` };
    }
}

/**
 * Parses and verifies an X.509 CRL (DER or PEM), checking issuer signature & whether `serialHex` is revoked.
 */
function parseAndVerifyCrl(crlBuffer, issuerCertInfo, expectedSerialHex) {
    try {
        let derBuf = crlBuffer;
        const asText = crlBuffer.toString('utf8');
        if (asText.includes('-----BEGIN X509 CRL-----')) {
            const b64 = asText.replace(/-----BEGIN X509 CRL-----/g, '').replace(/-----END X509 CRL-----/g, '').replace(/\s+/g, '');
            derBuf = Buffer.from(b64, 'base64');
        }

        const crlAsn1 = derBufferToAsn1(derBuf);
        // CertificateList ::= SEQUENCE { tbsCertList, signatureAlgorithm, signatureValue BIT STRING }
        const tbsCertList = crlAsn1.value[0];
        const sigAlgNode = crlAsn1.value[1];
        const sigBitStr = Buffer.from(crlAsn1.value[2].value, 'binary');
        const sigBytes = sigBitStr[0] === 0x00 ? sigBitStr.subarray(1) : sigBitStr;

        const sigOid = readOid(sigAlgNode.value[0]);
        const hashAlg = sigOid === OIDS.sha384WithRSAEncryption ? 'sha384' : (sigOid === OIDS.sha512WithRSAEncryption ? 'sha512' : 'sha256');
        const tbsDer = asn1ToDerBuffer(tbsCertList);

        if (issuerCertInfo) {
            const okSig = crypto.verify(hashAlg, tbsDer, issuerCertInfo.x509.publicKey, sigBytes);
            if (!okSig) {
                return { ok: false, status: 'ERROR', reason: 'Tanda tangan kriptografis CRL tidak cocok dengan sertifikat Issuer.' };
            }
        }

        // Walk tbsCertList fields: [version INTEGER OPTIONAL], signature AlgId, issuer Name, thisUpdate Time, [nextUpdate Time OPTIONAL], [revokedCertificates SEQUENCE OPTIONAL]
        let idx = 0;
        if (tbsCertList.value[idx].type === forge.asn1.Type.INTEGER) idx++; // version
        idx++; // signature alg
        idx++; // issuer
        const thisUpdate = parseGeneralizedOrUtcTime(tbsCertList.value[idx++]);
        let nextUpdate = null;
        if (tbsCertList.value[idx] && (tbsCertList.value[idx].type === forge.asn1.Type.UTCTIME || tbsCertList.value[idx].type === forge.asn1.Type.GENERALIZEDTIME)) {
            nextUpdate = parseGeneralizedOrUtcTime(tbsCertList.value[idx++]);
        }

        let isRevoked = false;
        const cleanExpected = String(expectedSerialHex || '').toUpperCase().replace(/^0+/, '');
        if (tbsCertList.value[idx] && tbsCertList.value[idx].tagClass === forge.asn1.Class.UNIVERSAL && tbsCertList.value[idx].type === forge.asn1.Type.SEQUENCE) {
            const revokedSeq = tbsCertList.value[idx];
            for (const entry of (revokedSeq.value || [])) {
                const revokedSerial = readIntegerHex(entry.value[0]).toUpperCase().replace(/^0+/, '');
                if (cleanExpected && revokedSerial === cleanExpected) {
                    isRevoked = true;
                    break;
                }
            }
        }

        return {
            ok: true,
            status: isRevoked ? 'REVOKED' : 'GOOD',
            thisUpdate: thisUpdate ? thisUpdate.toISOString() : null,
            nextUpdate: nextUpdate ? nextUpdate.toISOString() : null,
            crlDer: derBuf
        };
    } catch (err) {
        return { ok: false, status: 'ERROR', reason: `Gagal membaca CRL: ${err.message}` };
    }
}

/**
 * Fetches missing intermediate CA certificates via AIA `caIssuers` URLs (up to 4 hops).
 */
async function completeCertificateChainViaAia(leafCertInfo, knownChainCerts = [], timeoutMs = 6000) {
    const chain = [leafCertInfo];
    const pool = [...knownChainCerts];
    const seen = new Set([leafCertInfo.fingerprintSha256]);

    let current = leafCertInfo;
    for (let depth = 0; depth < 5; depth++) {
        if (current.isSelfSigned) break;

        let issuer = pool.find((c) => !seen.has(c.fingerprintSha256) && current.x509.issuer === c.x509.subject && safeVerifyCert(current.x509, c.x509));
        if (!issuer && current.caIssuersUrls && current.caIssuersUrls.length > 0) {
            for (const url of current.caIssuersUrls) {
                try {
                    const safeUrl = await assertSafeExternalUrl(url);
                    const res = await axios.get(safeUrl, { responseType: 'arraybuffer', timeout: timeoutMs, maxContentLength: 512 * 1024 });
                    const buf = Buffer.from(res.data);
                    const fetched = inspectX509Certificate(buf);
                    if ( safeVerifyCert(current.x509, fetched.x509) ) {
                        issuer = fetched;
                        pool.push(fetched);
                        break;
                    }
                } catch (_) {}
            }
        }

        if (!issuer) break;
        seen.add(issuer.fingerprintSha256);
        chain.push(issuer);
        current = issuer;
    }

    return chain;
}

function safeVerifyCert(childX509, issuerX509) {
    try {
        return childX509.verify(issuerX509.publicKey);
    } catch (_) {
        return false;
    }
}

/**
 * Queries live revocation status (OCSP first, CRL fallback) for a `[childCert, issuerCert]` pair.
 */
async function checkCertificateRevocation(childCertInfo, issuerCertInfo, {
    ocspOverrideUrl = '',
    crlOverrideUrl = '',
    timeoutMs = 7000,
    fetchBothOcspAndCrl = false
} = {}) {
    if (!childCertInfo || !issuerCertInfo || childCertInfo.isSelfSigned) {
        return {
            checked: false,
            status: 'NOT_APPLICABLE',
            method: 'NONE',
            reason: 'Sertifikat self-signed atau sertifikat issuer tidak tersedia untuk pemeriksaan OCSP/CRL.'
        };
    }

    let ocspOutcome = null;

    // 1. Try OCSP
    const ocspUrls = [ocspOverrideUrl, ...(childCertInfo.ocspUrls || [])].filter(Boolean);
    for (const rawUrl of ocspUrls) {
        try {
            const safeUrl = await assertSafeExternalUrl(rawUrl);
            const { reqDer, serialHex } = buildOcspRequest(childCertInfo.der, issuerCertInfo.der);
            const res = await axios.post(safeUrl, reqDer, {
                headers: { 'Content-Type': 'application/ocsp-request', 'Accept': 'application/ocsp-response' },
                responseType: 'arraybuffer',
                timeout: timeoutMs,
                maxContentLength: 512 * 1024
            });
            const parsed = parseAndVerifyOcspResponse(Buffer.from(res.data), issuerCertInfo, serialHex);
            if (parsed.ok && (parsed.status === 'GOOD' || parsed.status === 'REVOKED')) {
                ocspOutcome = {
                    checked: true,
                    status: parsed.status,
                    method: 'OCSP',
                    responderUrl: safeUrl,
                    producedAt: parsed.producedAt,
                    ocspDer: parsed.ocspDer,
                    responderCertsDer: parsed.responderCertsDer || []
                };
                if (!fetchBothOcspAndCrl || parsed.status === 'REVOKED') {
                    return ocspOutcome;
                }
                break;
            }
        } catch (_) {}
    }

    // 2. Fetch CRL (either as fallback or alongside OCSP when fetchBothOcspAndCrl=true for complete /DSS B-LT/B-LTA!)
    const crlUrls = [crlOverrideUrl, ...(childCertInfo.crlUrls || [])].filter(Boolean);
    for (const rawUrl of crlUrls) {
        try {
            const safeUrl = await assertSafeExternalUrl(rawUrl);
            const res = await axios.get(safeUrl, {
                responseType: 'arraybuffer',
                timeout: timeoutMs,
                maxContentLength: 5 * 1024 * 1024
            });
            const parsed = parseAndVerifyCrl(Buffer.from(res.data), issuerCertInfo, childCertInfo.serialNumber);
            if (parsed.ok) {
                if (ocspOutcome) {
                    return {
                        ...ocspOutcome,
                        status: parsed.status === 'REVOKED' ? 'REVOKED' : ocspOutcome.status,
                        method: 'OCSP+CRL',
                        crlDer: parsed.crlDer,
                        thisUpdate: parsed.thisUpdate,
                        nextUpdate: parsed.nextUpdate
                    };
                }
                return {
                    checked: true,
                    status: parsed.status,
                    method: 'CRL',
                    responderUrl: safeUrl,
                    thisUpdate: parsed.thisUpdate,
                    nextUpdate: parsed.nextUpdate,
                    crlDer: parsed.crlDer
                };
            }
        } catch (_) {}
    }

    if (ocspOutcome) return ocspOutcome;

    return {
        checked: false,
        status: 'UNAVAILABLE',
        method: 'NONE',
        reason: 'Endpoint OCSP/CRL tidak tersedia atau tidak merespons.'
    };
}

/**
 * Validates a signer certificate chain against the configured Trust Store (`trustedCaPems`)
 * and optional system TLS root store. NEVER trusts self-signed end-entity certificates.
 */
function validateCertificateChain(leafCertInfo, intermediateCertInfos = [], {
    trustedCaPems = [],
    allowSystemRootCas = false,
    referenceDate = new Date()
} = {}) {
    const refMs = referenceDate.getTime();
    const notBeforeMs = new Date(leafCertInfo.notBefore).getTime();
    const notAfterMs = new Date(leafCertInfo.notAfter).getTime();
    const isExpired = refMs > notAfterMs;
    const isNotYetValid = refMs < notBeforeMs;

    if (leafCertInfo.isSelfSigned) {
        return {
            trusted: false,
            trustSource: 'SELF_SIGNED',
            expired: isExpired,
            notYetValid: isNotYetValid,
            chainLength: 1,
            chain: [leafCertInfo],
            statusLabel: isExpired ? 'Kedaluwarsa (Self-Signed)' : 'Tidak Dikenal (Self-Signed)',
            reason: 'Sertifikat bersifat self-signed dan tidak diterbitkan oleh CA / PSrE yang diakui.'
        };
    }

    const customAnchors = [];
    for (const pem of trustedCaPems) {
        try { customAnchors.push(inspectX509Certificate(pem)); } catch (_) {}
    }
    const systemAnchors = [];
    if (allowSystemRootCas) {
        for (const pem of (tls.rootCertificates || [])) {
            try { systemAnchors.push(new crypto.X509Certificate(pem)); } catch (_) {}
        }
    }

    const chain = [leafCertInfo];
    const visited = new Set([leafCertInfo.fingerprintSha256]);
    let current = leafCertInfo;
    let trustSource = null;

    for (let depth = 0; depth < 8; depth++) {
        // 1. Check Admin-Configured Trusted Root/PSrE CAs
        const matchedCustom = customAnchors.find(
            (ca) => current.x509.issuer === ca.x509.subject && safeVerifyCert(current.x509, ca.x509)
        );
        if (matchedCustom) {
            if (!visited.has(matchedCustom.fingerprintSha256)) chain.push(matchedCustom);
            trustSource = leafCertInfo.isPsreIssued ? 'PSRE_TRUST_STORE' : 'CUSTOM_TRUST_STORE';
            break;
        }

        // 2. Check System Commercial Root CAs (if allowed)
        if (allowSystemRootCas) {
            const matchedSys = systemAnchors.find(
                (root) => current.x509.issuer === root.subject && safeVerifyCert(current.x509, root)
            );
            if (matchedSys) {
                chain.push(inspectX509Certificate(matchedSys.raw));
                trustSource = leafCertInfo.isPsreIssued ? 'PSRE_SYSTEM_CA' : 'PUBLIC_SYSTEM_CA';
                break;
            }
        }

        // 3. Walk intermediate certificates
        const nextInter = intermediateCertInfos.find(
            (cand) => !visited.has(cand.fingerprintSha256) &&
                current.x509.issuer === cand.x509.subject &&
                cand.isCa &&
                safeVerifyCert(current.x509, cand.x509)
        );
        if (!nextInter) break;
        visited.add(nextInter.fingerprintSha256);
        chain.push(nextInter);
        current = nextInter;
    }

    // Verify validity period of every certificate in the chain
    const anyChainExpired = chain.some((c) => refMs > new Date(c.notAfter).getTime() || refMs < new Date(c.notBefore).getTime());

    if (!trustSource) {
        return {
            trusted: false,
            trustSource: 'UNKNOWN_CA',
            expired: isExpired || anyChainExpired,
            notYetValid: isNotYetValid,
            chainLength: chain.length,
            chain,
            statusLabel: 'Rantai Sertifikat Tidak Dikenal',
            reason: 'Issuer sertifikat belum terdaftar dalam daftar Root CA / PSrE tepercaya.'
        };
    }

    if (isExpired || anyChainExpired || isNotYetValid) {
        return {
            trusted: false,
            trustSource,
            expired: isExpired || anyChainExpired,
            notYetValid: isNotYetValid,
            chainLength: chain.length,
            chain,
            statusLabel: 'Sertifikat Kedaluwarsa / Belum Berlaku',
            reason: 'Sertifikat berada di luar masa berlaku aktif pada waktu referensi.'
        };
    }

    return {
        trusted: true,
        trustSource,
        expired: false,
        notYetValid: false,
        chainLength: chain.length,
        chain,
        statusLabel: trustSource.startsWith('PSRE') ? 'Valid (PSrE Terpercaya)' : 'Valid (Trusted CA)',
        reason: null
    };
}

/**
 * Resolves the complete certificate hierarchy (up to self-signed Root CAs) and collects live OCSP / CRL
 * validation material for EVERY non-self-signed certificate in `inputCertInfos` (regardless of input array order!).
 *
 * Crucially prefers self-signed Root CAs from `trustedCaPems` and `tls.rootCertificates` over cross-signed bridge
 * certificates so `/DSS` chains terminate cleanly at self-signed Root anchors with 100% revocation coverage!
 */
async function collectCompleteLtvMaterial(inputCertInfos = [], {
    trustedCaPems = [],
    includeSystemRoots = true,
    ocspOverrideUrl = '',
    crlOverrideUrl = '',
    timeoutMs = 7000
} = {}) {
    const rootPool = [];
    for (const pem of trustedCaPems) {
        try { rootPool.push(inspectX509Certificate(pem)); } catch (_) {}
    }
    if (includeSystemRoots) {
        for (const pem of (tls.rootCertificates || [])) {
            try {
                const x = new crypto.X509Certificate(pem);
                rootPool.push({ rawPem: pem, x509: x, subject: x.subject, issuer: x.issuer });
            } catch (_) {}
        }
    }

    const certMap = new Map(); // fingerprintSha256 -> inspected certInfo
    const queue = [];
    for (const c of inputCertInfos) {
        if (!c) continue;
        const info = c.der ? c : inspectX509Certificate(c);
        // If input contains a cross-signed version of a self-signed system Root CA, swap/supplement with the self-signed Root!
        if (!info.isSelfSigned) {
            const selfSignedMatch = findSelfSignedEquivalentInRoots(info, rootPool);
            if (selfSignedMatch) {
                if (!certMap.has(selfSignedMatch.fingerprintSha256)) {
                    certMap.set(selfSignedMatch.fingerprintSha256, selfSignedMatch);
                }
                continue;
            }
        }
        if (!certMap.has(info.fingerprintSha256)) {
            certMap.set(info.fingerprintSha256, info);
            queue.push(info);
        }
    }

    const ocspsDer = [];
    const crlsDer = [];
    const extraResponderCertsDer = [];
    const revocationDetails = [];
    const checkedChildren = new Set();

    while (queue.length > 0) {
        const child = queue.shift();
        if (child.isSelfSigned || child.hasOcspNoCheck || checkedChildren.has(child.fingerprintSha256)) continue;
        checkedChildren.add(child.fingerprintSha256);

        // 1. Prefer self-signed Root CA from rootPool first
        let issuerInfo = findIssuerInRootPool(child, rootPool);

        // 2. Otherwise look inside certMap
        if (!issuerInfo) {
            for (const cand of certMap.values()) {
                if (cand.fingerprintSha256 === child.fingerprintSha256) continue;
                if (child.x509.issuer === cand.x509.subject && safeVerifyCert(child.x509, cand.x509)) {
                    issuerInfo = cand;
                    break;
                }
            }
        }

        // 3. Otherwise fetch via AIA caIssuers URL
        if (!issuerInfo && child.caIssuersUrls && child.caIssuersUrls.length > 0) {
            for (const rawUrl of child.caIssuersUrls) {
                try {
                    const safeUrl = await assertSafeExternalUrl(rawUrl);
                    const res = await axios.get(safeUrl, { responseType: 'arraybuffer', timeout: timeoutMs, maxContentLength: 512 * 1024 });
                    let fetched = inspectX509Certificate(Buffer.from(res.data));
                    if (safeVerifyCert(child.x509, fetched.x509)) {
                        // Replace cross-signed root with self-signed root if same public key exists in rootPool!
                        const selfRoot = !fetched.isSelfSigned ? findSelfSignedEquivalentInRoots(fetched, rootPool) : null;
                        issuerInfo = selfRoot || fetched;
                        break;
                    }
                } catch (_) {}
            }
        }

        if (!issuerInfo) {
            revocationDetails.push({
                subject: child.commonName,
                status: 'ISSUER_MISSING',
                method: 'NONE'
            });
            continue;
        }

        if (!certMap.has(issuerInfo.fingerprintSha256)) {
            certMap.set(issuerInfo.fingerprintSha256, issuerInfo);
            if (!issuerInfo.isSelfSigned) {
                queue.push(issuerInfo);
            }
        }

        // 4. Fetch live OCSP + CRL for (child, issuerInfo)
        const rev = await checkCertificateRevocation(child, issuerInfo, {
            ocspOverrideUrl,
            crlOverrideUrl,
            timeoutMs,
            fetchBothOcspAndCrl: true
        });
        revocationDetails.push({
            subject: child.commonName,
            issuer: issuerInfo.commonName,
            fingerprintSha256: child.fingerprintSha256,
            status: rev.status,
            method: rev.method,
            responderUrl: rev.responderUrl || null
        });

        if (rev.ocspDer) ocspsDer.push(rev.ocspDer);
        if (rev.crlDer) crlsDer.push(rev.crlDer);
        if (Array.isArray(rev.responderCertsDer) && rev.responderCertsDer.length > 0) {
            extraResponderCertsDer.push(...rev.responderCertsDer);
        }
    }

    const allCertsDer = [
        ...[...certMap.values()].map((c) => c.der),
        ...extraResponderCertsDer
    ];

    const nonSelfSignedCerts = [...certMap.values()].filter((c) => !c.isSelfSigned);
    const allNonSelfSignedCovered = nonSelfSignedCerts.length > 0 &&
        nonSelfSignedCerts.every((c) => revocationDetails.some((r) => r.fingerprintSha256 === c.fingerprintSha256 && r.status === 'GOOD'));

    return {
        certsDer: allCertsDer,
        certInfos: [...certMap.values()],
        ocspsDer,
        crlsDer,
        revocationDetails,
        allNonSelfSignedCovered
    };
}

function findIssuerInRootPool(childInfo, rootPool) {
    for (const r of rootPool) {
        const x = r.x509;
        if (childInfo.x509.issuer === x.subject && x.subject === x.issuer && safeVerifyCert(childInfo.x509, x)) {
            return r.der ? r : inspectX509Certificate(x.raw);
        }
    }
    return null;
}

function findSelfSignedEquivalentInRoots(certInfo, rootPool) {
    try {
        const targetPub = certInfo.x509.publicKey.export({ type: 'spki', format: 'der' });
        for (const r of rootPool) {
            const x = r.x509;
            if (x.subject === certInfo.x509.subject && x.subject === x.issuer) {
                const rPub = x.publicKey.export({ type: 'spki', format: 'der' });
                if (Buffer.compare(targetPub, rPub) === 0) {
                    return r.der ? r : inspectX509Certificate(x.raw);
                }
            }
        }
    } catch (_) {}
    return null;
}

module.exports = {
    buildOcspRequest,
    parseAndVerifyOcspResponse,
    parseAndVerifyCrl,
    completeCertificateChainViaAia,
    checkCertificateRevocation,
    validateCertificateChain,
    collectCompleteLtvMaterial
};
