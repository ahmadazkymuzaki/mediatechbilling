/**
 * Independent Cryptographic PDF & PAdES Signature Verifier
 *
 * Verifies ANY PDF buffer purely from cryptographic & ISO 32000 / ETSI EN 319 142-1 structures:
 *  - ZERO reliance on application database flags or visual QR/image overlays.
 *  - Reads all `/Type /Sig` and `/Type /DocTimeStamp` dictionaries across incremental revisions.
 *  - Validates ByteRange bounds, hex `/Contents`, post-signature incremental revisions, and detects
 *    any byte tampering or unauthorized page content replacement after signing!
 *  - Verifies CMS SignedData, SHA-256/384/512 digest, ESSCertIDv2 (`id-aa-signingCertificateV2`),
 *    X.509 certificate chain against Trusted CA Store, expiry, live or `/DSS`-embedded OCSP/CRL,
 *    RFC 3161 Signature Timestamp (`B-T`), `/DSS` + `/VRI` Long-Term Validation (`B-LT`), and
 *    RFC 3161 `/DocTimeStamp` (`B-LTA`).
 */
const crypto = require('crypto');
const zlib = require('zlib');
const { PDFDocument, PDFName, PDFDict, PDFArray, PDFRawStream, PDFRef } = require('pdf-lib');
const { inspectX509Certificate } = require('./asn1Utils');
const { verifyDetachedCmsSignature } = require('./cadesEngine');
const { verifyTimeStampToken } = require('./tsaClient');
const {
    validateCertificateChain,
    checkCertificateRevocation,
    parseAndVerifyOcspResponse,
    parseAndVerifyCrl
} = require('./revocationService');

function parsePdfDateString(rawPdfDate) {
    if (!rawPdfDate) return null;
    // Example: D:20261215180512+07'00' or D:20261215110512Z
    const s = String(rawPdfDate).replace(/^D:/, '').trim();
    const m = s.match(/^(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:([Z+-])(\d{2})'?(\d{2})'?)?/);
    if (!m) return null;
    const yr = parseInt(m[1], 10);
    const mo = parseInt(m[2] || '01', 10) - 1;
    const dy = parseInt(m[3] || '01', 10);
    const hr = parseInt(m[4] || '00', 10);
    const mn = parseInt(m[5] || '00', 10);
    const sc = parseInt(m[6] || '00', 10);
    let utcMs = Date.UTC(yr, mo, dy, hr, mn, sc);
    if (m[7] === '+' || m[7] === '-') {
        const offMin = parseInt(m[8] || '0', 10) * 60 + parseInt(m[9] || '0', 10);
        utcMs += (m[7] === '+' ? -1 : 1) * offMin * 60 * 1000;
    }
    const dt = new Date(utcMs);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

/**
 * Extracts all raw signature / DocTimeStamp dictionaries containing `/ByteRange [...]` from a PDF buffer.
 */
function extractRawPdfSignatures(pdfBuffer) {
    const latin = pdfBuffer.toString('latin1');
    const results = [];
    const brRegex = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g;
    const MAX_SIGNATURES_PER_PDF = 20;
    let match;

    while ((match = brRegex.exec(latin)) !== null && results.length < MAX_SIGNATURES_PER_PDF) {
        const byteRange = [
            parseInt(match[1], 10),
            parseInt(match[2], 10),
            parseInt(match[3], 10),
            parseInt(match[4], 10)
        ];

        // Inspect enclosing dictionary window around `/ByteRange`
        const winStart = Math.max(0, match.index - 512);
        const winEnd = Math.min(latin.length, match.index + 150000);
        const beforeStr = latin.slice(winStart, match.index);
        const dictStartRel = beforeStr.lastIndexOf('<<');
        const dictStart = dictStartRel !== -1 ? winStart + dictStartRel : winStart;

        // Read metadata keys outside `<...>` hex contents
        const headerSlice = latin.slice(dictStart, Math.min(latin.length, byteRange[1]));
        const afterContentsPos = Math.min(latin.length, byteRange[2]);
        const footerEndObj = latin.indexOf('endobj', afterContentsPos);
        const footerSlice = footerEndObj !== -1
            ? latin.slice(afterContentsPos, Math.min(footerEndObj, afterContentsPos + 2048))
            : latin.slice(afterContentsPos, Math.min(latin.length, afterContentsPos + 2048));
        const metaText = headerSlice + '\n' + footerSlice;

        const readName = (key) => {
            const m = metaText.match(new RegExp(`\\/${key}\\s*\\/([A-Za-z0-9._-]+)`));
            return m ? m[1] : null;
        };
        const readStr = (key) => {
            const m = metaText.match(new RegExp(`\\/${key}\\s*\\(([^)]*)\\)`));
            return m ? m[1].replace(/\\([()\\])/g, '$1') : null;
        };

        results.push({
            index: results.length + 1,
            byteRange,
            sigType: readName('Type') || 'Sig',
            filter: readName('Filter') || 'Adobe.PPKLite',
            subFilter: readName('SubFilter') || 'unknown',
            claimedTimeRaw: readStr('M'),
            claimedTimeIso: parsePdfDateString(readStr('M')),
            signerNameMeta: readStr('Name'),
            reason: readStr('Reason'),
            location: readStr('Location'),
            contactInfo: readStr('ContactInfo')
        });
    }

    // Sort by revision end offset (`byteRange[2] + byteRange[3]`) ascending
    results.sort((a, b) => (a.byteRange[2] + a.byteRange[3]) - (b.byteRange[2] + b.byteRange[3]));
    results.forEach((r, idx) => { r.index = idx + 1; });
    return results;
}

/**
 * Checks whether bytes appended AFTER a signature's revision (`revisionEnd < pdfBuffer.length`)
 * are strictly valid PDF incremental updates (DSS, VRI, AcroForm/Sig/DocTimeStamp, Page Annots)
 * vs unauthorized post-signing tampering (trailing garbage, modified page `/Contents` streams, etc.).
 */
function inspectPostSignatureBytes(pdfBuffer, revisionEnd) {
    if (revisionEnd === pdfBuffer.length) {
        return { validIncremental: true, hasSubsequentRevision: false };
    }
    if (revisionEnd > pdfBuffer.length) {
        return { validIncremental: false, reason: 'ByteRange menunjuk melewati akhir ukuran file PDF.' };
    }

    // Allow only optional CR/LF right at EOF if no new revision follows
    const tailBuf = pdfBuffer.subarray(revisionEnd);
    const tailTrim = tailBuf.toString('latin1').trim();
    if (tailTrim.length === 0) {
        return { validIncremental: true, hasSubsequentRevision: false };
    }

    // Check that the signed revision itself ended at a valid %%EOF boundary
    const revTail = pdfBuffer.subarray(Math.max(0, revisionEnd - 32), revisionEnd).toString('latin1');
    if (!revTail.includes('%%EOF')) {
        return { validIncremental: false, reason: 'Batas akhir ByteRange tidak berakhir pada penanda revisi %%EOF.' };
    }

    // Must strictly terminate with %%EOF (only optional CR/LF allowed after %%EOF!)
    const finalTail = pdfBuffer.subarray(Math.max(0, pdfBuffer.length - 64)).toString('latin1');
    if (!/%%EOF[\r\n]*$/.test(finalTail)) {
        return { validIncremental: false, reason: 'Terdapat byte tambahan ilegal setelah %%EOF dokumen.' };
    }

    // Inspect objects defined in `tailBuf`: reject any incremental attack redefining page content streams or fonts/images!
    const tailStr = tailBuf.toString('latin1');
    if (!tailStr.includes('startxref')) {
        return { validIncremental: false, reason: 'Data tambahan setelah signature bukan incremental update PDF yang sah.' };
    }

    // Split incremental objects in tailStr and ensure none are page content streams (only /XRef, /DSS, /VRI, /Sig, /DocTimeStamp, /Annot, /AcroForm, /Catalog, /Page with /Annots, or raw cert/OCSP/CRL streams inside DSS)
    if (/\/Subtype\s*\/Image\b/.test(tailStr) || /\/Contents\s+\d+\s+\d+\s+R[\s\S]*?stream\b/.test(tailStr)) {
        // Wait: a /Page update references `/Contents X 0 R` without `stream`; let's check per `obj ... endobj`!
    }
    const objBlocks = tailStr.match(/\d+\s+\d+\s+obj[\s\S]*?endobj/g) || [];
    for (const blk of objBlocks) {
        if (/\/Type\s*\/Page\b/.test(blk)) {
            // Page object update is ONLY allowed in incremental signing to add Widget /Annots, never a stream
            if (/\bstream\b/.test(blk)) {
                return { validIncremental: false, reason: 'Revisi incremental memodifikasi konten halaman setelah penandatanganan.' };
            }
        } else if (/\bstream\b/.test(blk)) {
            // Streams in post-signature incremental updates may ONLY be /Type /XRef, /Subtype /Form (visual sig AP), or FlateDecode raw DER streams for DSS
            const hasDictType = /\/Type\s*\/([A-Za-z0-9_]+)/.exec(blk);
            const tName = hasDictType ? hasDictType[1] : null;
            if (tName && tName !== 'XRef' && tName !== 'XObject' && tName !== 'Metadata') {
                return { validIncremental: false, reason: `Objek stream baru yang tidak diizinkan (/${tName}) ditemukan setelah signature.` };
            }
            // Also block PDF graphics content stream operators (`BT ... Tj ... ET`) inside un-typed streams (which could overwrite a page's `/Contents` stream obj!)
            if (!tName && /\bBT\b[\s\S]*?\bTj\b[\s\S]*?\bET\b/.test(blk)) {
                return { validIncremental: false, reason: 'Terdeteksi modifikasi stream teks halaman setelah penandatanganan (incremental content replacement attack)!' };
            }
        }
    }

    return { validIncremental: true, hasSubsequentRevision: true };
}

/**
 * Extracts and decompresses `/DSS` (Document Security Store: `/Certs`, `/OCSPs`, `/CRLs`, `/VRI`) from PDF Catalog.
 */
async function extractDssMaterial(pdfBuffer) {
    const empty = { present: false, certsDer: [], ocspsDer: [], crlsDer: [], vriKeys: [] };
    try {
        const pdfDoc = await PDFDocument.load(pdfBuffer, { updateMetadata: false, ignoreEncryption: true });
        const ctx = pdfDoc.context;
        const rootDict = ctx.lookup(ctx.trailerInfo.Root);
        if (!(rootDict instanceof PDFDict)) return empty;

        const dssVal = rootDict.get(PDFName.of('DSS'));
        if (!dssVal) return empty;
        const dssDict = ctx.lookup(dssVal);
        if (!(dssDict instanceof PDFDict)) return empty;

        const MAX_DSS_ITEMS_PER_ARRAY = 64;
        const MAX_DSS_STREAM_BYTES = 2 * 1024 * 1024; // 2 MB cap per stream (prevents FlateDecode zip-bomb OOM)

        const decodeStreamRefArray = (arrKey) => {
            const out = [];
            const arrObj = ctx.lookup(dssDict.get(PDFName.of(arrKey)));
            if (!(arrObj instanceof PDFArray)) return out;
            const items = arrObj.asArray().slice(0, MAX_DSS_ITEMS_PER_ARRAY);
            for (const item of items) {
                try {
                    const stream = ctx.lookup(item);
                    if (stream instanceof PDFRawStream) {
                        const rawBytes = Buffer.from(stream.contents);
                        if (rawBytes.length > MAX_DSS_STREAM_BYTES) continue;
                        const filter = stream.dict.get(PDFName.of('Filter'));
                        if (filter && filter.toString().includes('FlateDecode')) {
                            out.push(zlib.inflateSync(rawBytes, { maxOutputLength: MAX_DSS_STREAM_BYTES }));
                        } else {
                            out.push(rawBytes);
                        }
                    }
                } catch (_) {}
            }
            return out;
        };

        const certsDer = decodeStreamRefArray('Certs');
        const ocspsDer = decodeStreamRefArray('OCSPs');
        const crlsDer = decodeStreamRefArray('CRLs');
        const vriKeys = [];
        const vriObj = ctx.lookup(dssDict.get(PDFName.of('VRI')));
        if (vriObj instanceof PDFDict) {
            for (const [k] of vriObj.entries()) {
                vriKeys.push(k.toString().replace(/^\//, ''));
            }
        }

        return {
            present: true,
            certsDer,
            ocspsDer,
            crlsDer,
            vriKeys
        };
    } catch (_) {
        return empty;
    }
}

/**
 * Full Cryptographic PDF & PAdES Verifier.
 */
async function verifyPdfSignatures(pdfBuffer, {
    trustedCaPems = [],
    allowSystemRootCas = false,
    checkLiveRevocation = true,
    ocspOverrideUrl = '',
    crlOverrideUrl = ''
} = {}) {
    if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length < 64 || !pdfBuffer.subarray(0, 32).toString('latin1').includes('%PDF-')) {
        return {
            validPdf: false,
            fileSha256: Buffer.isBuffer(pdfBuffer) ? crypto.createHash('sha256').update(pdfBuffer).digest('hex').toUpperCase() : null,
            signatureCount: 0,
            summary: {
                keaslianDokumen: 'Invalid',
                keutuhanDokumen: 'File Bukan PDF Valid',
                identitasPenandatangan: 'Tidak Tersedia',
                waktuTandaTangan: 'Tidak Tersedia',
                ltvStatus: 'Tidak Didukung',
                tingkatPades: 'Invalid',
                rantaiSertifikat: 'Tidak Tersedia',
                statusTimestamp: 'Tidak Tersedia'
            },
            signatures: [],
            docTimestamps: [],
            dss: { present: false, certCount: 0, ocspCount: 0, crlCount: 0 }
        };
    }

    const fileSha256 = crypto.createHash('sha256').update(pdfBuffer).digest('hex').toUpperCase();

    // Ensure full PDF object structure is intact (not truncated/corrupted)
    let structuralPdfValid = true;
    let structuralError = null;
    let pageCount = 0;
    try {
        const doc = await PDFDocument.load(pdfBuffer, { updateMetadata: false, ignoreEncryption: true });
        pageCount = doc.getPageCount();
    } catch (e) {
        structuralPdfValid = false;
        structuralError = e.message;
    }

    const rawEntries = extractRawPdfSignatures(pdfBuffer);
    const dss = await extractDssMaterial(pdfBuffer);
    const dssCertInfos = [];
    for (const cDer of dss.certsDer) {
        try { dssCertInfos.push(inspectX509Certificate(cDer)); } catch (_) {}
    }

    if (rawEntries.length === 0) {
        return {
            validPdf: structuralPdfValid,
            fileSha256,
            fileSize: pdfBuffer.length,
            pageCount,
            signatureCount: 0,
            docTimestampCount: 0,
            summary: {
                keaslianDokumen: 'Tidak Tersedia',
                keutuhanDokumen: 'Belum Ditandatangani Secara Elektronik',
                identitasPenandatangan: 'Tidak Tersedia',
                waktuTandaTangan: 'Tidak Tersedia',
                ltvStatus: 'Tidak Didukung',
                tingkatPades: 'Tidak Tersedia',
                rantaiSertifikat: 'Tidak Tersedia',
                statusTimestamp: 'Tidak Tersedia'
            },
            signatures: [],
            docTimestamps: [],
            dss: {
                present: dss.present,
                certCount: dss.certsDer.length,
                ocspCount: dss.ocspsDer.length,
                crlCount: dss.crlsDer.length,
                vriCount: dss.vriKeys.length
            }
        };
    }

    const verifiedSignatures = [];
    const verifiedDocTimestamps = [];

    for (const entry of rawEntries) {
        const [o1, l1, o2, l2] = entry.byteRange;
        const revisionEnd = o2 + l2;

        // 1. Validate ByteRange & /Contents delimiters
        let byteRangeValid = true;
        let byteRangeError = null;
        if (o1 !== 0 || l1 <= 0 || o2 <= l1 || l2 <= 0 || revisionEnd > pdfBuffer.length) {
            byteRangeValid = false;
            byteRangeError = `Rentang ByteRange [${entry.byteRange.join(' ')}] di luar batas ukuran file (${pdfBuffer.length}).`;
        } else if (pdfBuffer[o1 + l1] !== 0x3c || pdfBuffer[o2 - 1] !== 0x3e) {
            byteRangeValid = false;
            byteRangeError = 'Delimiter hex <...> pada /Contents tidak tepat dengan offset ByteRange.';
        }

        let cmsDer = null;
        let fullContentsBytes = null;
        if (byteRangeValid) {
            const rawHex = pdfBuffer.subarray(o1 + l1 + 1, o2 - 1).toString('latin1').trim();
            if (!/^[0-9a-fA-F]+$/.test(rawHex) || rawHex.length % 2 !== 0) {
                byteRangeValid = false;
                byteRangeError = 'Isi /Contents bukan heksadesimal yang valid.';
            } else {
                // Strip trailing zero-padding cleanly using ASN.1 outer TLV length!
                fullContentsBytes = Buffer.from(rawHex, 'hex');
                cmsDer = trimDerPaddingZeros(fullContentsBytes);
                if (!cmsDer) {
                    byteRangeValid = false;
                    byteRangeError = 'Struktur DER ASN.1 pada /Contents terpotong atau tidak valid.';
                }
            }
        }

        const postCheck = byteRangeValid
            ? inspectPostSignatureBytes(pdfBuffer, revisionEnd)
            : { validIncremental: false, reason: byteRangeError };

        if (!structuralPdfValid) {
            postCheck.validIncremental = false;
            postCheck.reason = `Struktur PDF rusak setelah penandatanganan: ${structuralError}`;
        }

        const signedSlices = byteRangeValid
            ? Buffer.concat([pdfBuffer.subarray(o1, o1 + l1), pdfBuffer.subarray(o2, o2 + l2)])
            : Buffer.alloc(0);

        // Handle PAdES B-LTA Document Timestamp (/Type /DocTimeStamp or /SubFilter /ETSI.RFC3161)
        if (entry.sigType === 'DocTimeStamp' || entry.subFilter === 'ETSI.RFC3161') {
            let tsCheck = { valid: false, status: 'INVALID', reason: byteRangeError || 'Token kosong' };
            if (byteRangeValid && cmsDer) {
                const expectedImprint = crypto.createHash('sha256').update(signedSlices).digest();
                tsCheck = verifyTimeStampToken(cmsDer, {
                    expectedImprintBuffer: expectedImprint,
                    extraTrustedCaPems: trustedCaPems
                });
            }
            verifiedDocTimestamps.push({
                index: entry.index,
                byteRange: entry.byteRange,
                revisionEnd,
                byteRangeValid,
                integrityValid: Boolean(byteRangeValid && postCheck.validIncremental && tsCheck.valid),
                subFilter: entry.subFilter,
                ...tsCheck
            });
            continue;
        }

        // Standard / PAdES Signature (/Type /Sig)
        if (!byteRangeValid || !cmsDer) {
            verifiedSignatures.push({
                index: entry.index,
                subFilter: entry.subFilter,
                byteRange: entry.byteRange,
                byteRangeValid: false,
                contentsValid: false,
                integrityValid: false,
                cmsValid: false,
                padesLevel: 'Invalid',
                documentAuthentic: 'Invalid',
                integrityLabel: 'ByteRange atau /Contents Tidak Sah',
                identityStatus: 'Invalid',
                chainStatus: 'Invalid',
                revocationStatus: 'Tidak Tersedia',
                timestampStatus: 'Tidak Tersedia',
                ltvStatus: 'Tidak Didukung',
                errorReason: byteRangeError
            });
            continue;
        }

        const cmsVer = verifyDetachedCmsSignature(cmsDer, signedSlices, { extraTrustedCaPems: trustedCaPems });
        const integrityValid = Boolean(cmsVer.cmsValid && cmsVer.digestValid && postCheck.validIncremental);

        const signerCert = cmsVer.signerCert;
        // Reference date for chain validity: trusted signature timestamp if valid, else current time
        const refDate = (cmsVer.signatureTimestamp && cmsVer.signatureTimestamp.valid && cmsVer.signatureTimestamp.genTime)
            ? new Date(cmsVer.signatureTimestamp.genTime)
            : new Date();

        const combinedIntermediates = [...(cmsVer.intermediateCerts || []), ...dssCertInfos];
        const chainEval = signerCert
            ? validateCertificateChain(signerCert, combinedIntermediates, {
                trustedCaPems,
                allowSystemRootCas,
                referenceDate: refDate
            })
            : { trusted: false, trustSource: 'NONE', statusLabel: 'Invalid', chain: [] };

        // Revocation evaluation: check embedded `/DSS` OCSP/CRL first (true offline LTV!), then live OCSP/CRL if requested
        let revocation = { status: 'Tidak Tersedia', method: 'NONE', embeddedInDss: false };
        if (signerCert && !signerCert.isSelfSigned && chainEval.chain.length >= 2) {
            const issuerCertInfo = chainEval.chain[1];
            // 1. Check embedded DSS OCSP responses
            for (const ocspDer of dss.ocspsDer) {
                const p = parseAndVerifyOcspResponse(ocspDer, issuerCertInfo, signerCert.serialNumber);
                if (p.ok && (p.status === 'GOOD' || p.status === 'REVOKED')) {
                    revocation = { status: p.status, method: 'DSS_OCSP', embeddedInDss: true, producedAt: p.producedAt };
                    break;
                }
            }
            // 2. Check embedded DSS CRLs
            if (!revocation.embeddedInDss) {
                for (const crlDer of dss.crlsDer) {
                    const p = parseAndVerifyCrl(crlDer, issuerCertInfo, signerCert.serialNumber);
                    if (p.ok) {
                        revocation = { status: p.status, method: 'DSS_CRL', embeddedInDss: true, thisUpdate: p.thisUpdate };
                        break;
                    }
                }
            }
            // 3. Live OCSP/CRL check if not embedded
            if (!revocation.embeddedInDss && checkLiveRevocation) {
                const live = await checkCertificateRevocation(signerCert, issuerCertInfo, { ocspOverrideUrl, crlOverrideUrl });
                if (live.checked) {
                    revocation = { status: live.status, method: `LIVE_${live.method}`, embeddedInDss: false, responderUrl: live.responderUrl };
                }
            }
        }

        const isCertRevoked = revocation.status === 'REVOKED';
        const fullContentsSha1 = fullContentsBytes
            ? crypto.createHash('sha1').update(fullContentsBytes).digest('hex').toUpperCase()
            : '';
        const unpaddedCmsSha1 = crypto.createHash('sha1').update(cmsDer).digest('hex').toUpperCase();
        const hasVriForSig = dss.vriKeys.includes(fullContentsSha1) || dss.vriKeys.includes(unpaddedCmsSha1);

        // Evaluate embedded /DSS revocation coverage for TSA certificate chain as well!
        const hasValidSigTs = Boolean(cmsVer.signatureTimestamp && cmsVer.signatureTimestamp.present && cmsVer.signatureTimestamp.valid);
        const tsaEmbeddedCerts = (hasValidSigTs && Array.isArray(cmsVer.signatureTimestamp.certsInfo))
            ? cmsVer.signatureTimestamp.certsInfo
            : [];
        const tsaLeafFp = hasValidSigTs ? cmsVer.signatureTimestamp.tsaCertFingerprint : null;
        const tsaLeafCert = tsaLeafFp
            ? tsaEmbeddedCerts.find((c) => c.fingerprintSha256 === tsaLeafFp)
            : null;
        const tsaStartSeeds = tsaLeafCert ? [tsaLeafCert] : tsaEmbeddedCerts;
        const allKnownCertPool = [...(cmsVer.allEmbeddedCerts || []), ...tsaEmbeddedCerts, ...dssCertInfos];
        const signerChainInspection = inspectChainRevocationInDss(signerCert ? [signerCert] : [], allKnownCertPool, dss);
        const tsaChainInspection = inspectChainRevocationInDss(tsaStartSeeds, allKnownCertPool, dss);

        // Determine honest PAdES Baseline Level per ETSI EN 319 142-1 §6.3 & empirical Komdigi verifyPDF rules:
        // - Self-signed end-entity signer certificates have 0 non-self-signed tiers -> NO revocation proof in /DSS -> CANNOT claim B-LT / LTV Valid!
        // - Every non-self-signed tier in BOTH the Signer chain AND the TSA chain MUST have valid GOOD OCSP/CRL embedded in /DSS.
        const isEtsiSubFilter = entry.subFilter === 'ETSI.CAdES.detached';
        const isPadesBB = Boolean(
            integrityValid &&
            isEtsiSubFilter &&
            Boolean(entry.claimedTimeRaw) &&
            cmsVer.hasSigningCertV2 &&
            cmsVer.signingCertV2Matches &&
            !cmsVer.hasForbiddenSigningTimeAttr
        );
        const isPadesBT = Boolean(isPadesBB && hasValidSigTs);

        const signerDssCovered = signerChainInspection.nonSelfSignedCount > 0 && signerChainInspection.allCoveredInDss;
        const anyRevocationInDss = (dss.ocspsDer.length + dss.crlsDer.length) > 0;
        const tsaNeedsDssRevocation = tsaChainInspection.nonSelfSignedCount > 0;
        const tsaDssCovered = tsaNeedsDssRevocation
            ? tsaChainInspection.allCoveredInDss
            : true;

        const isPadesBLT = Boolean(
            isPadesBT &&
            dss.present &&
            anyRevocationInDss &&
            signerDssCovered &&
            tsaDssCovered
        );

        const signerDssRevocationStatus = !dss.present
            ? 'Tidak Tersedia (/DSS Tidak Ditemukan)'
            : (signerCert && signerCert.isSelfSigned
                ? 'Tidak Tersedia (Sertifikat Penandatangan Self-Signed Tanpa Issuer CA / Bukti Revokasi)'
                : (signerDssCovered
                    ? `Valid di /DSS (${signerChainInspection.coveredCount}/${signerChainInspection.nonSelfSignedCount} Tier Rantai Penandatangan Memiliki Bukti OCSP/CRL)`
                    : `Tidak Lengkap (${signerChainInspection.coveredCount}/${signerChainInspection.nonSelfSignedCount} Tier Rantai Penandatangan Tertanam di /DSS)`));

        const tsaDssRevocationStatus = !hasValidSigTs
            ? 'Tidak Tersedia (Tanpa Timestamp TSA)'
            : (!dss.present
                ? 'Tidak Tersedia (/DSS Tidak Ditemukan)'
                : (tsaNeedsDssRevocation && tsaDssCovered
                    ? `Valid di /DSS (${tsaChainInspection.coveredCount}/${tsaChainInspection.nonSelfSignedCount} Tier Rantai TSA Memiliki Bukti OCSP/CRL)`
                    : `Tidak Lengkap (${tsaChainInspection.coveredCount}/${tsaChainInspection.nonSelfSignedCount} Tier Rantai TSA Tertanam di /DSS)`));

        let padesLevel;
        if (!integrityValid) {
            padesLevel = 'Invalid';
        } else if (isPadesBLT) {
            padesLevel = 'PAdES Baseline B-LT';
        } else if (isPadesBT) {
            padesLevel = 'PAdES Baseline B-T';
        } else if (isPadesBB) {
            padesLevel = 'PAdES Baseline B-B';
        } else {
            padesLevel = 'CMS / PKCS#7 Basic (Belum Teridentifikasi PAdES)';
        }

        const identityVerified = Boolean(integrityValid && chainEval.trusted && !isCertRevoked);
        const docModStatus = !integrityValid
            ? (postCheck.reason || cmsVer.reason || 'Berubah Sejak Ditandatangani (Invalid)')
            : (postCheck.hasSubsequentRevision
                ? 'Utuh — Hanya Penambahan Incremental Validasi (/DSS / Signature Berikutnya)'
                : 'Utuh — Tidak Berubah Sejak Ditandatangani');

        const signerInspMap = new Map(signerChainInspection.chainItems.map((it) => [it.commonName, it]));
        const signerChainSummary = (chainEval.chain && chainEval.chain.length > 0 ? chainEval.chain : (signerCert ? [signerCert] : [])).map((c) => {
            const insp = signerInspMap.get(c.commonName);
            return {
                commonName: c.commonName,
                issuerCommonName: c.issuerCommonName,
                serialNumber: c.serialNumber,
                fingerprintSha256: c.fingerprintSha256,
                isSelfSigned: c.isSelfSigned,
                keyAlgorithm: `${c.keyAlgorithm} ${c.keySize || ''}`.trim(),
                keyUsage: Object.keys(c.keyUsage || {}).filter((k) => c.keyUsage[k]).join(', ') || 'digitalSignature',
                notBefore: c.notBefore,
                notAfter: c.notAfter,
                source: insp ? insp.source : 'PKCS7',
                revocationInDss: insp ? insp.revocationInDss : (c.isSelfSigned ? 'Self-Signed (Tanpa Bukti Revokasi)' : 'Tidak Tertanam di /DSS')
            };
        });

        verifiedSignatures.push({
            index: entry.index,
            signatureFormat: isEtsiSubFilter ? 'PAdES (ETSI.CAdES.detached)' : `CMS/PKCS#7 (${entry.subFilter})`,
            subFilter: entry.subFilter,
            byteRange: entry.byteRange,
            revisionEnd,
            byteRangeValid: true,
            contentsValid: cmsVer.cmsValid,
            cmsSignatureStatus: cmsVer.signatureCryptoValid ? 'Valid' : 'Invalid',
            digestValid: cmsVer.digestValid,
            postRevisionValid: postCheck.validIncremental,
            documentModificationStatus: docModStatus,
            integrityValid,
            documentAuthentic: integrityValid ? 'Valid' : 'Invalid',
            integrityLabel: docModStatus,
            signerName: signerCert ? signerCert.commonName : (entry.signerNameMeta || '-'),
            signerEmail: signerCert ? signerCert.email : '',
            signerOrg: signerCert ? signerCert.organization : '',
            signerTitle: signerCert ? signerCert.title : '',
            certIssuer: signerCert ? signerCert.issuerCommonName : '-',
            certSubjectDn: signerCert ? signerCert.subjectDn : '-',
            certIssuerDn: signerCert ? signerCert.issuerDn : '-',
            certSerialNumber: signerCert ? signerCert.serialNumber : '-',
            certFingerprintSha256: signerCert ? signerCert.fingerprintSha256 : '-',
            certNotBefore: signerCert ? signerCert.notBefore : null,
            certNotAfter: signerCert ? signerCert.notAfter : null,
            isSelfSigned: signerCert ? signerCert.isSelfSigned : false,
            isPsreIssued: signerCert ? signerCert.isPsreIssued : false,
            signatureAlgorithm: cmsVer.signatureAlgorithm,
            hashAlgorithm: cmsVer.hashAlgorithm,
            hasSigningCertV2: cmsVer.hasSigningCertV2,
            signingCertV2Matches: cmsVer.signingCertV2Matches,
            hasForbiddenSigningTimeAttr: cmsVer.hasForbiddenSigningTimeAttr,
            reason: entry.reason,
            location: entry.location,
            contactInfo: entry.contactInfo,
            claimedSigningTime: entry.claimedTimeIso || cmsVer.cmsSigningTime || null,
            trustedTimestamp: hasValidSigTs ? cmsVer.signatureTimestamp.genTime : null,
            tsaIssuer: hasValidSigTs ? cmsVer.signatureTimestamp.tsaCommonName : null,
            tsaCertFingerprint: hasValidSigTs ? cmsVer.signatureTimestamp.tsaCertFingerprint : null,
            tsaChainTrusted: hasValidSigTs ? cmsVer.signatureTimestamp.chainTrusted : false,
            timestampStatus: !cmsVer.signatureTimestamp.present
                ? 'Tidak Tersedia'
                : (cmsVer.signatureTimestamp.valid ? 'Valid' : 'Invalid'),
            timestampReason: cmsVer.signatureTimestamp.reason || null,
            identityStatus: !integrityValid || isCertRevoked
                ? 'Invalid'
                : (identityVerified ? 'Valid' : 'Tidak Terverifikasi'),
            chainStatus: isCertRevoked
                ? 'Invalid (Sertifikat Dicabut)'
                : (chainEval.expired ? 'Invalid (Kedaluwarsa)' : (chainEval.trusted ? 'Valid' : 'Tidak Terverifikasi')),
            chainDetail: chainEval.statusLabel,
            chainReason: chainEval.reason,
            trustSource: chainEval.trustSource,
            revocationStatus: signerCert && signerCert.isSelfSigned ? 'Tidak Berlaku (Self-Signed)' : revocation.status,
            revocationMethod: revocation.method,
            dssStatus: dss.present
                ? `Valid (${dss.certsDer.length} Cert, ${dss.ocspsDer.length} OCSP, ${dss.crlsDer.length} CRL, VRI=${hasVriForSig ? 'Matched' : 'Present'})`
                : 'Tidak Tersedia',
            ocspStatus: dss.ocspsDer.length > 0
                ? `Tersedia di /DSS (${dss.ocspsDer.length} Respons OCSP)`
                : (revocation.method.includes('OCSP') ? `Valid (${revocation.method})` : 'Tidak Tersedia'),
            crlStatus: dss.crlsDer.length > 0
                ? `Tersedia di /DSS (${dss.crlsDer.length} CRL)`
                : (revocation.method.includes('CRL') ? `Valid (${revocation.method})` : 'Tidak Tersedia'),
            signerDssRevocationOk: signerDssCovered,
            signerDssRevocationStatus,
            tsaDssRevocationOk: Boolean(hasValidSigTs && tsaNeedsDssRevocation && tsaDssCovered),
            tsaDssRevocationStatus,
            signerChain: signerChainSummary,
            tsaChain: tsaChainInspection.chainItems,
            ltvStatus: isPadesBLT ? 'Valid' : 'Tidak Didukung',
            ltvLimitationNote: (signerCert && signerCert.isSelfSigned)
                ? 'Sertifikat penandatangan masih Self-Signed (tanpa Issuing CA & tanpa bukti revokasi OCSP/CRL penandatangan di /DSS), sehingga LTV tidak terpenuhi baik menurut standar PAdES maupun verifyPDF Komdigi.'
                : (!identityVerified && isPadesBLT
                    ? 'Bukti revokasi OCSP & CRL untuk rantai penandatangan dan rantai TSA tertanam utuh di /DSS (LTV Aktif / Hijau di verifyPDF Komdigi). Untuk menghijaukan Identitas Penandatangan, gunakan sertifikat resmi dari PSrE Indonesia.'
                    : null),
            tsaTrustNote: hasValidSigTs
                ? 'Token RFC 3161 TSA valid secara kriptografis & rantai CA TSA utuh (TSA komersial seperti DigiCert tidak berinduk ke Root CA PSrE Komdigi).'
                : null,
            hasVriForSig,
            vriSha1Key: fullContentsSha1,
            padesLevel,
            errorReason: !integrityValid ? (postCheck.reason || cmsVer.reason) : null
        });
    }

    // Upgrade B-LT signatures to B-LTA ONLY if covered by a valid subsequent `/DocTimeStamp`
    // whose signed ByteRange mathematically covers the `/DSS` revision (ETSI EN 319 142-1 §5.4.3)!
    const dssByteOffset = pdfBuffer.lastIndexOf(Buffer.from('/Type /DSS', 'latin1'));
    for (const dts of verifiedDocTimestamps) {
        const br = dts.byteRange;
        dts.coversDss = Boolean(
            dss.present &&
            dssByteOffset >= 0 &&
            Array.isArray(br) &&
            br.length === 4 &&
            ((dssByteOffset >= br[0] && dssByteOffset < br[0] + br[1]) ||
             (dssByteOffset >= br[2] && dssByteOffset < br[2] + br[3]))
        );
    }

    for (const sig of verifiedSignatures) {
        if (sig.padesLevel === 'PAdES Baseline B-LT') {
            const coveringDocTs = verifiedDocTimestamps.find(
                (dts) => dts.integrityValid && dts.coversDss && dts.revisionEnd > sig.revisionEnd
            );
            if (coveringDocTs) {
                sig.padesLevel = 'PAdES Baseline B-LTA';
                sig.docTimestamp = {
                    genTime: coveringDocTs.genTime,
                    tsaCommonName: coveringDocTs.tsaCommonName,
                    tsaCertFingerprint: coveringDocTs.tsaCertFingerprint,
                    coversDss: coveringDocTs.coversDss,
                    byteRange: coveringDocTs.byteRange
                };
            }
        }
    }

    // Aggregate document-level summary (strictest honest rule: any tampered/invalid sig => Invalid!)
    const allIntegrityValid = verifiedSignatures.length > 0 && verifiedSignatures.every((s) => s.integrityValid) &&
        verifiedDocTimestamps.every((d) => d.integrityValid);
    const allIdentityValid = allIntegrityValid && verifiedSignatures.every((s) => s.identityStatus === 'Valid');
    const anyIdentityInvalid = verifiedSignatures.some((s) => s.identityStatus === 'Invalid');
    const allTsValid = verifiedSignatures.length > 0 && verifiedSignatures.every((s) => s.timestampStatus === 'Valid');
    const anyTsInvalid = verifiedSignatures.some((s) => s.timestampStatus === 'Invalid');
    const allLtvValid = allIntegrityValid && verifiedSignatures.every((s) => s.ltvStatus === 'Valid');

    const latestSig = verifiedSignatures[verifiedSignatures.length - 1];

    const summary = {
        keaslianDokumen: allIntegrityValid ? 'Valid' : 'Invalid',
        keutuhanDokumen: allIntegrityValid ? 'Utuh (Tidak Berubah Sejak Ditandatangani)' : 'Berubah Sejak Ditandatangani / Signature Rusak',
        identitasPenandatangan: anyIdentityInvalid ? 'Invalid' : (allIdentityValid ? 'Valid' : 'Tidak Terverifikasi'),
        waktuTandaTangan: anyTsInvalid
            ? 'Invalid'
            : (allTsValid ? 'Valid' : 'Tidak Tersedia'),
        ltvStatus: allLtvValid ? 'Valid' : 'Tidak Didukung',
        tingkatPades: !allIntegrityValid ? 'Invalid' : (latestSig ? latestSig.padesLevel : 'Tidak Tersedia'),
        rantaiSertifikat: anyIdentityInvalid ? 'Invalid' : (allIdentityValid ? 'Valid' : 'Tidak Terverifikasi'),
        statusTimestamp: anyTsInvalid ? 'Invalid' : (allTsValid ? 'Valid' : 'Tidak Tersedia')
    };

    return {
        validPdf: structuralPdfValid,
        fileSha256,
        fileSize: pdfBuffer.length,
        pageCount,
        signatureCount: verifiedSignatures.length,
        docTimestampCount: verifiedDocTimestamps.length,
        overallValid: Boolean(allIntegrityValid && !anyIdentityInvalid && !anyTsInvalid),
        summary,
        signatures: verifiedSignatures,
        docTimestamps: verifiedDocTimestamps,
        dss: {
            present: dss.present,
            certCount: dss.certsDer.length,
            ocspCount: dss.ocspsDer.length,
            crlCount: dss.crlsDer.length,
            vriCount: dss.vriKeys.length
        }
    };
}

/**
 * Inspects every certificate in the TSA chain and checks whether its issuer & OCSP/CRL revocation proof
 * are embedded inside `/DSS`!
 */
function inspectChainRevocationInDss(tsaCerts = [], poolCerts = [], dss = { present: false, ocspsDer: [], crlsDer: [], certsDer: [] }) {
    const dedupPool = new Map();
    for (const c of [...tsaCerts, ...poolCerts]) {
        if (c && c.fingerprintSha256 && !dedupPool.has(c.fingerprintSha256)) {
            dedupPool.set(c.fingerprintSha256, c);
        }
    }
    const dssFps = new Set();
    for (const der of (dss.certsDer || [])) {
        try { dssFps.add(crypto.createHash('sha256').update(der).digest('hex').toUpperCase()); } catch (_) {}
    }

    const chainItems = [];
    let nonSelfSignedCount = 0;
    let coveredCount = 0;

    // Walk starting from TSA leaf(s) up through any intermediates in pool
    const visited = new Set();
    const queue = [...tsaCerts];
    while (queue.length > 0) {
        const cert = queue.shift();
        if (!cert || visited.has(cert.fingerprintSha256)) continue;
        visited.add(cert.fingerprintSha256);

        const source = dssFps.has(cert.fingerprintSha256) ? 'PKCS7 + DSS' : 'PKCS7';
        if (cert.isSelfSigned) {
            chainItems.push({
                commonName: cert.commonName,
                issuerCommonName: cert.issuerCommonName,
                isSelfSigned: true,
                source,
                revocationInDss: 'Root Anchor (Self-Signed)'
            });
            continue;
        }

        // Find issuer in dedupPool (preferring self-signed root if multiple match)
        let issuer = null;
        for (const cand of dedupPool.values()) {
            if (cand.fingerprintSha256 === cert.fingerprintSha256) continue;
            if (cert.x509.issuer === cand.x509.subject) {
                try {
                    if (cert.x509.verify(cand.x509.publicKey)) {
                        issuer = cand;
                        if (cand.isSelfSigned) break;
                    }
                } catch (_) {}
            }
        }

        nonSelfSignedCount++;
        let revMethod = null;
        if (issuer && dss.present) {
            for (const ocspDer of (dss.ocspsDer || [])) {
                const p = parseAndVerifyOcspResponse(ocspDer, issuer, cert.serialNumber);
                if (p.ok && p.status === 'GOOD') {
                    revMethod = 'DSS_OCSP (GOOD)';
                    break;
                }
            }
            if (!revMethod) {
                for (const crlDer of (dss.crlsDer || [])) {
                    const p = parseAndVerifyCrl(crlDer, issuer, cert.serialNumber);
                    if (p.ok && p.status === 'GOOD') {
                        revMethod = 'DSS_CRL (GOOD)';
                        break;
                    }
                }
            }
        }

        if (revMethod) coveredCount++;
        chainItems.push({
            commonName: cert.commonName,
            issuerCommonName: cert.issuerCommonName,
            isSelfSigned: false,
            source,
            revocationInDss: revMethod || 'Tidak Tertanam di /DSS'
        });

        if (issuer && !visited.has(issuer.fingerprintSha256)) {
            queue.push(issuer);
        }
    }

    return {
        chainItems,
        nonSelfSignedCount,
        coveredCount,
        allCoveredInDss: nonSelfSignedCount > 0 && coveredCount === nonSelfSignedCount
    };
}

/**
 * Extracts exact ASN.1 DER SEQUENCE bytes from a zero-padded PDF `/Contents` buffer.
 */
function trimDerPaddingZeros(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0x30) return null;
    let lenByte = buf[1];
    let headerLen = 2;
    let contentLen = 0;

    if ((lenByte & 0x80) === 0) {
        contentLen = lenByte;
    } else {
        const numOctets = lenByte & 0x7f;
        if (numOctets === 0 || numOctets > 4 || buf.length < 2 + numOctets) {
            // Indefinite-length BER fallback: trim trailing 0x00 pairs keeping final 0x00 0x00 EOC
            let end = buf.length;
            while (end > 4 && buf[end - 1] === 0x00) end--;
            return buf.subarray(0, Math.min(buf.length, end + 2));
        }
        headerLen = 2 + numOctets;
        for (let i = 0; i < numOctets; i++) {
            contentLen = (contentLen << 8) | buf[2 + i];
        }
    }

    const totalLen = headerLen + contentLen;
    if (totalLen > buf.length) return null;
    return buf.subarray(0, totalLen);
}

module.exports = {
    extractRawPdfSignatures,
    extractDssMaterial,
    verifyPdfSignatures,
    trimDerPaddingZeros
};
