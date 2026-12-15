/**
 * ETSI EN 319 122-1 (CAdES) & ETSI EN 319 142-1 (PAdES) Detached CMS Builder & Verifier
 *
 * Strictly complies with PAdES Baseline B-B & B-T:
 *  1. SubFilter: `/ETSI.CAdES.detached`
 *  2. SignedAttributes (canonical X.690 §11.6 DER SET OF sorting):
 *      - `contentType` (1.2.840.113549.1.9.3) -> `id-data` (1.2.840.113549.1.7.1)
 *      - `messageDigest` (1.2.840.113549.1.9.4) -> 32-byte SHA-256 of PDF ByteRange slices
 *      - `id-aa-signingCertificateV2` (1.2.840.113549.1.9.16.2.47) -> RFC 5035 ESSCertIDv2
 *      - OMITS `signing-time` (1.2.840.113549.1.9.5) per ETSI EN 319 142-1 §5.3 Table 1!
 *  3. UnsignedAttributes (when RFC 3161 TSA succeeds):
 *      - `id-aa-signatureTimeStampToken` (1.2.840.113549.1.9.16.2.14) over SHA-256(SignerInfo.signature)
 */
const crypto = require('crypto');
const forge = require('node-forge');
const {
    OIDS,
    asn1ToDerBuffer,
    derBufferToAsn1,
    makeOidNode,
    readOid,
    makeAlgorithmIdentifier,
    readIntegerHex,
    sortAsn1SetElementsCanonically,
    buildSigningCertificateV2Attribute,
    inspectX509Certificate,
    parseGeneralizedOrUtcTime
} = require('./asn1Utils');
const { requestTrustedTimestamp, verifyTimeStampToken } = require('./tsaClient');

/**
 * Extracts privateKey (Node crypto.KeyObject), leaf certificate DER, and chain certificate DERs from a PKCS#12 buffer.
 */
function extractIdentityFromPkcs12(p12Buffer, passphrase = '') {
    const p12Asn1 = derBufferToAsn1(p12Buffer, false);
    const p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, false, String(passphrase || ''));

    const shroudedBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || [];
    const plainKeyBags = p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] || [];
    const allKeyBags = [...shroudedBags, ...plainKeyBags].filter((b) => b && b.key);
    if (allKeyBags.length === 0) {
        throw new Error('Private key tidak ditemukan di dalam keystore PKCS#12.');
    }

    const forgePrivateKey = allKeyBags[0].key;
    const privateKeyPem = forge.pki.privateKeyToPem(forgePrivateKey);
    const privateKeyObj = crypto.createPrivateKey(privateKeyPem);

    const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
    const allCerts = certBags
        .filter((b) => b && b.cert)
        .map((b) => {
            const der = asn1ToDerBuffer(forge.pki.certificateToAsn1(b.cert));
            return { forgeCert: b.cert, info: inspectX509Certificate(der) };
        });

    if (allCerts.length === 0) {
        throw new Error('Sertifikat X.509 tidak ditemukan di dalam keystore PKCS#12.');
    }

    // Match leaf certificate whose public key matches our private key
    const derivedPubPem = crypto.createPublicKey(privateKeyObj).export({ type: 'spki', format: 'pem' });
    let signerEntry = allCerts.find((c) => {
        try {
            const certPubPem = c.info.x509.publicKey.export({ type: 'spki', format: 'pem' });
            return certPubPem === derivedPubPem;
        } catch (_) {
            return false;
        }
    });
    if (!signerEntry) signerEntry = allCerts[0];

    const chainEntries = allCerts.filter((c) => c.info.fingerprintSha256 !== signerEntry.info.fingerprintSha256);

    return {
        privateKey: privateKeyObj,
        signerCertInfo: signerEntry.info,
        chainCertInfos: chainEntries.map((c) => c.info)
    };
}

/**
 * Builds a PAdES-compliant detached CAdES CMS SignedData DER buffer over `pdfByteRangeContentBuffer` (or precomputed 32-byte SHA-256 digest).
 */
async function buildPadesCmsSignature({
    contentBuffer = null,
    contentSha256 = null,
    privateKey,
    signerCertDer,
    chainCertsDer = [],
    tsaConfig = null,
    extraTrustedCaPems = []
}) {
    const documentDigest = contentSha256
        ? Buffer.from(contentSha256)
        : crypto.createHash('sha256').update(contentBuffer).digest();

    if (documentDigest.length !== 32) {
        throw new Error('Digest dokumen harus berupa SHA-256 (32 byte).');
    }

    const signerInfoMeta = inspectX509Certificate(signerCertDer);
    const certAsn1 = derBufferToAsn1(signerCertDer);
    const tbs = certAsn1.value[0];
    const hasExplicitVer = tbs.value[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && tbs.value[0].type === 0;
    const serialNode = tbs.value[hasExplicitVer ? 1 : 0];
    const issuerNode = tbs.value[hasExplicitVer ? 3 : 2];

    // 1. Build PAdES Baseline SignedAttributes (NO signing-time per ETSI EN 319 142-1 §5.3!)
    const attrContentType = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        makeOidNode(OIDS.contentType),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [makeOidNode(OIDS.data)])
    ]);

    const attrMessageDigest = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        makeOidNode(OIDS.messageDigest),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, documentDigest.toString('binary'))
        ])
    ]);

    const attrSigningCertV2 = buildSigningCertificateV2Attribute(signerCertDer);

    // X.690 §11.6 canonical DER SET OF ordering!
    const sortedAttrs = sortAsn1SetElementsCanonically([
        attrContentType,
        attrMessageDigest,
        attrSigningCertV2
    ]);

    // Universal SET (0x31) used as exact input to cryptographic signature
    const universalSetForSigning = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SET,
        true,
        sortedAttrs
    );
    const derSetToSign = asn1ToDerBuffer(universalSetForSigning);

    // 2. Cryptographically sign DER SET using RSA-SHA256 or ECDSA-SHA256
    const keyType = privateKey.asymmetricKeyType || 'rsa';
    const signatureBytes = crypto.sign('sha256', derSetToSign, privateKey);
    const sigAlgId = keyType === 'ec'
        ? makeAlgorithmIdentifier(OIDS.ecdsaWithSHA256, false)
        : makeAlgorithmIdentifier(OIDS.sha256WithRSAEncryption, true);

    // 3. Optional PAdES B-T: Request RFC 3161 Signature Timestamp over SHA-256(signatureBytes)
    let tsaResult = null;
    let unsignedAttrsContextNode = null;
    if (tsaConfig && tsaConfig.enabled && tsaConfig.tsaUrl) {
        tsaResult = await requestTrustedTimestamp(signatureBytes, {
            tsaUrl: tsaConfig.tsaUrl,
            username: tsaConfig.username || '',
            password: tsaConfig.password || '',
            timeoutMs: tsaConfig.timeoutMs || 12000,
            extraTrustedCaPems
        });

        if (tsaResult.ok && tsaResult.tokenDer) {
            const tokenAsn1 = derBufferToAsn1(tsaResult.tokenDer);
            const attrSigTs = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
                makeOidNode(OIDS.signatureTimeStampToken),
                forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [tokenAsn1])
            ]);
            // [1] IMPLICIT SET OF Attribute
            unsignedAttrsContextNode = forge.asn1.create(
                forge.asn1.Class.CONTEXT_SPECIFIC,
                1,
                true,
                [attrSigTs]
            );
        }
    }

    // 4. Assemble SignerInfo
    const issuerAndSerial = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SEQUENCE,
        true,
        [issuerNode, serialNode]
    );

    // [0] IMPLICIT SET OF Attribute (same exact sortedAttrs order as universalSetForSigning!)
    const signedAttrsContextNode = forge.asn1.create(
        forge.asn1.Class.CONTEXT_SPECIFIC,
        0,
        true,
        sortedAttrs
    );

    const signerInfoFields = [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, '\x01'),
        issuerAndSerial,
        makeAlgorithmIdentifier(OIDS.sha256, false), // RFC 5754 §2: parameters absent for SHA-2
        signedAttrsContextNode,
        sigAlgId,
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, signatureBytes.toString('binary'))
    ];
    if (unsignedAttrsContextNode) {
        signerInfoFields.push(unsignedAttrsContextNode);
    }

    const signerInfoNode = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, signerInfoFields);

    // 5. Deduplicate & embed certificate chain ([0] IMPLICIT CertificateSet)
    const seenFp = new Set([signerInfoMeta.fingerprintSha256]);
    const certAsn1Nodes = [certAsn1];
    for (const extraDer of chainCertsDer) {
        try {
            const info = inspectX509Certificate(extraDer);
            if (!seenFp.has(info.fingerprintSha256)) {
                seenFp.add(info.fingerprintSha256);
                certAsn1Nodes.push(derBufferToAsn1(extraDer));
            }
        } catch (_) {}
    }

    const certsContextNode = forge.asn1.create(
        forge.asn1.Class.CONTEXT_SPECIFIC,
        0,
        true,
        certAsn1Nodes
    );

    // 6. Assemble CMS SignedData & ContentInfo
    const digestAlgsSet = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SET,
        true,
        [makeAlgorithmIdentifier(OIDS.sha256, false)] // RFC 5754 §2: parameters absent for SHA-2
    );
    const encapContentInfo = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SEQUENCE,
        true,
        [makeOidNode(OIDS.data)] // Detached: eContent omitted
    );
    const signerInfosSet = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SET,
        true,
        [signerInfoNode]
    );

    const signedDataNode = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SEQUENCE,
        true,
        [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, '\x01'),
            digestAlgsSet,
            encapContentInfo,
            certsContextNode,
            signerInfosSet
        ]
    );

    const contentInfoNode = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.SEQUENCE,
        true,
        [
            makeOidNode(OIDS.signedData),
            forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [signedDataNode])
        ]
    );

    return {
        cmsDer: asn1ToDerBuffer(contentInfoNode),
        signatureBytes,
        documentDigestHex: documentDigest.toString('hex').toUpperCase(),
        signatureAlgorithm: keyType === 'ec' ? 'ECDSA-SHA256' : 'RSA-SHA256',
        hashAlgorithm: 'SHA-256',
        tsaResult
    };
}

/**
 * Cryptographically parses & verifies a detached CMS / CAdES signature from PDF `/Contents`.
 */
function verifyDetachedCmsSignature(cmsDerBuffer, signedPdfBytesBuffer, { extraTrustedCaPems = [] } = {}) {
    try {
        const contentInfo = derBufferToAsn1(cmsDerBuffer);
        const topOid = readOid(contentInfo.value && contentInfo.value[0]);
        if (topOid !== OIDS.signedData) {
            return { cmsValid: false, digestValid: false, reason: `CMS ContentInfo OID tidak valid (${topOid}).` };
        }

        const signedData = contentInfo.value[1].value[0];
        let idx = 0;
        const _ver = signedData.value[idx++];
        const _digAlgs = signedData.value[idx++];
        const _encap = signedData.value[idx++];

        let certsNode = null;
        while (idx < signedData.value.length - 1) {
            const n = signedData.value[idx];
            if (n.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && n.type === 0) certsNode = n;
            idx++;
        }
        const signerInfosNode = signedData.value[signedData.value.length - 1];
        if (!signerInfosNode || !Array.isArray(signerInfosNode.value) || signerInfosNode.value.length === 0) {
            return { cmsValid: false, digestValid: false, reason: 'CMS tidak memiliki SignerInfo.' };
        }

        const embeddedCerts = [];
        if (certsNode && Array.isArray(certsNode.value)) {
            for (const cNode of certsNode.value) {
                try {
                    embeddedCerts.push(inspectX509Certificate(asn1ToDerBuffer(cNode)));
                } catch (_) {}
            }
        }
        if (embeddedCerts.length === 0) {
            return { cmsValid: false, digestValid: false, reason: 'Tidak ada sertifikat X.509 di dalam CMS.' };
        }

        const signerInfo = signerInfosNode.value[0];
        let sIdx = 0;
        const _siVer = signerInfo.value[sIdx++];
        const sidNode = signerInfo.value[sIdx++];
        const digestAlgNode = signerInfo.value[sIdx++];
        const digestOid = readOid(digestAlgNode.value[0]);
        const hashName = digestOid === OIDS.sha384 ? 'sha384' : (digestOid === OIDS.sha512 ? 'sha512' : (digestOid === OIDS.sha1 ? 'sha1' : 'sha256'));

        let signedAttrsNode = null;
        if (signerInfo.value[sIdx] && signerInfo.value[sIdx].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && signerInfo.value[sIdx].type === 0) {
            signedAttrsNode = signerInfo.value[sIdx++];
        }
        const sigAlgNode = signerInfo.value[sIdx++];
        const sigAlgOid = readOid(sigAlgNode.value[0]);
        const sigValueNode = signerInfo.value[sIdx++];
        const signatureBytes = Buffer.from(sigValueNode.value, 'binary');

        let unsignedAttrsNode = null;
        if (signerInfo.value[sIdx] && signerInfo.value[sIdx].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && signerInfo.value[sIdx].type === 1) {
            unsignedAttrsNode = signerInfo.value[sIdx++];
        }

        // Match signer certificate
        let signerCert = null;
        if (sidNode.tagClass === forge.asn1.Class.UNIVERSAL && sidNode.type === forge.asn1.Type.SEQUENCE) {
            const sidSerial = readIntegerHex(sidNode.value[1]).toUpperCase().replace(/^0+/, '');
            signerCert = embeddedCerts.find((c) => c.serialNumber.replace(/^0+/, '') === sidSerial) || null;
        }

        // Compute actual PDF ByteRange digest
        const actualDocDigest = crypto.createHash(hashName).update(signedPdfBytesBuffer).digest();

        let embeddedDigest = null;
        let hasSigningCertV2 = false;
        let signingCertV2Matches = false;
        let hasForbiddenSigningTimeAttr = false;
        let cmsSigningTime = null;

        if (signedAttrsNode) {
            for (const attr of (signedAttrsNode.value || [])) {
                const aOid = readOid(attr.value && attr.value[0]);
                const valSet = attr.value && attr.value[1];
                if (aOid === OIDS.messageDigest && valSet && valSet.value[0]) {
                    embeddedDigest = Buffer.from(valSet.value[0].value, 'binary');
                } else if (aOid === OIDS.signingCertificateV2 && valSet && valSet.value[0]) {
                    hasSigningCertV2 = true;
                    try {
                        const scSeq = valSet.value[0];
                        const certsSeq = scSeq.value[0];
                        const essCert = certsSeq.value[0];
                        // ESSCertIDv2: first item is either AlgorithmIdentifier (SEQUENCE) or certHash (OCTET STRING)
                        const hashNode = essCert.value[0].type === forge.asn1.Type.OCTETSTRING ? essCert.value[0] : essCert.value[1];
                        const certHashInAttr = Buffer.from(hashNode.value, 'binary');
                        if (signerCert) {
                            const expectedCertHash = crypto.createHash('sha256').update(signerCert.der).digest();
                            signingCertV2Matches = certHashInAttr.equals(expectedCertHash);
                        }
                    } catch (_) {}
                } else if (aOid === OIDS.signingCertificate) {
                    hasSigningCertV2 = true;
                    signingCertV2Matches = true;
                } else if (aOid === OIDS.signingTime && valSet && valSet.value[0]) {
                    hasForbiddenSigningTimeAttr = true;
                    const dt = parseGeneralizedOrUtcTime(valSet.value[0]);
                    if (dt) cmsSigningTime = dt.toISOString();
                }
            }
        }

        const digestValid = signedAttrsNode
            ? Boolean(embeddedDigest && embeddedDigest.equals(actualDocDigest))
            : true;

        // Verify cryptographic signature over SignedAttributes (re-tagged 0xA0 -> 0x31 preserving exact encoded bytes!)
        let dataToVerify;
        if (signedAttrsNode) {
            const rawAttrDer = Buffer.from(asn1ToDerBuffer(signedAttrsNode));
            rawAttrDer[0] = 0x31;
            dataToVerify = rawAttrDer;
        } else {
            dataToVerify = signedPdfBytesBuffer;
        }

        const candidates = signerCert ? [signerCert, ...embeddedCerts.filter((c) => c !== signerCert)] : embeddedCerts;
        let matchedSigner = null;
        for (const cand of candidates) {
            try {
                if (crypto.verify(hashName, dataToVerify, cand.x509.publicKey, signatureBytes)) {
                    matchedSigner = cand;
                    break;
                }
            } catch (_) {}
        }

        const cmsValid = Boolean(matchedSigner && digestValid);
        if (matchedSigner && !signerCert) signerCert = matchedSigner;
        if (hasSigningCertV2 && !signingCertV2Matches && signerCert && signedAttrsNode) {
            // Re-check against matchedSigner if sid lookup hadn't resolved earlier
            try {
                const attr = signedAttrsNode.value.find((a) => readOid(a.value[0]) === OIDS.signingCertificateV2);
                const essCert = attr.value[1].value[0].value[0].value[0];
                const hashNode = essCert.value[0].type === forge.asn1.Type.OCTETSTRING ? essCert.value[0] : essCert.value[1];
                signingCertV2Matches = Buffer.from(hashNode.value, 'binary').equals(crypto.createHash('sha256').update(signerCert.der).digest());
            } catch (_) {}
        }

        // Check UnsignedAttributes for RFC 3161 Signature Timestamp (`id-aa-signatureTimeStampToken`)
        let signatureTimestamp = { present: false, status: 'UNAVAILABLE' };
        if (unsignedAttrsNode && Array.isArray(unsignedAttrsNode.value)) {
            for (const uAttr of unsignedAttrsNode.value) {
                const uOid = readOid(uAttr.value && uAttr.value[0]);
                if (uOid === OIDS.signatureTimeStampToken && uAttr.value[1] && uAttr.value[1].value[0]) {
                    const tsTokenDer = asn1ToDerBuffer(uAttr.value[1].value[0]);
                    const expectedSigHash = crypto.createHash('sha256').update(signatureBytes).digest();
                    const tsVer = verifyTimeStampToken(tsTokenDer, {
                        expectedImprintBuffer: expectedSigHash,
                        extraTrustedCaPems
                    });
                    signatureTimestamp = {
                        present: true,
                        tokenDer: tsTokenDer,
                        ...tsVer
                    };
                    break;
                }
            }
        }

        return {
            cmsValid,
            signatureCryptoValid: Boolean(matchedSigner),
            digestValid,
            hashAlgorithm: hashName.toUpperCase(),
            signatureAlgorithmOid: sigAlgOid,
            signatureAlgorithm: sigAlgOid === OIDS.ecdsaWithSHA256 ? 'ECDSA-SHA256' : 'RSA-' + hashName.toUpperCase(),
            actualDocDigestHex: actualDocDigest.toString('hex').toUpperCase(),
            embeddedDigestHex: embeddedDigest ? embeddedDigest.toString('hex').toUpperCase() : null,
            signerCert: signerCert || embeddedCerts[0],
            intermediateCerts: embeddedCerts.filter((c) => c !== (signerCert || embeddedCerts[0])),
            allEmbeddedCerts: embeddedCerts,
            hasSigningCertV2,
            signingCertV2Matches,
            hasForbiddenSigningTimeAttr,
            cmsSigningTime,
            signatureTimestamp,
            reason: !matchedSigner
                ? 'Verifikasi kriptografis CMS SignerInfo gagal.'
                : (!digestValid ? 'Digest ByteRange PDF tidak cocok dengan messageDigest CMS (dokumen telah diubah).' : null)
        };
    } catch (err) {
        return {
            cmsValid: false,
            signatureCryptoValid: false,
            digestValid: false,
            reason: `Struktur ASN.1 CMS /Contents rusak: ${err.message}`
        };
    }
}

module.exports = {
    extractIdentityFromPkcs12,
    buildPadesCmsSignature,
    verifyDetachedCmsSignature
};
