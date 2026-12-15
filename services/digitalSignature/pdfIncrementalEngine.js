/**
 * ISO 32000-1 / ISO 32000-2 Pure Incremental PDF Signing, DSS (LTV), and DocTimeStamp Engine
 *
 * Key Guarantees:
 *  1. NEVER mutates a single byte of the input PDF buffer -> 100% safe for Multi-Signatures,
 *     PAdES B-LT (`/DSS` incremental revision), and PAdES B-LTA (`/DocTimeStamp` incremental revision)!
 *  2. Supports BOTH classic ASCII `xref` table PDFs (PDF 1.3/1.4/PDFKit) AND modern PDF 1.5–1.7
 *     Cross-Reference Stream (`/Type /XRef` + `/Type /ObjStm`) PDFs uploaded from external tools
 *     (Word, Chrome, Adobe Acrobat, LibreOffice, Canva) using `pdf-lib` as read-only object inspector!
 *  3. Properly preserves existing `/AcroForm` `/Fields` and existing `/Page` `/Annots` (including
 *     indirect array references) instead of overwriting or duplicating dictionary keys.
 *  4. Embeds PAdES `/SubFilter /ETSI.CAdES.detached` for signatures and `/SubFilter /ETSI.RFC3161`
 *     with `/Type /DocTimeStamp` for archival document timestamps.
 */
const crypto = require('crypto');
const zlib = require('zlib');
const { PDFDocument, PDFName, PDFRef, PDFDict, PDFArray } = require('pdf-lib');

const BYTE_RANGE_PLACEHOLDER = '/ByteRange [0 /********** /********** /**********]';

function formatPdfDate(date = new Date()) {
    // Format as WIB (+07'00') per ISO 32000 §7.9.4: (D:YYYYMMDDHHmmSS+07'00')
    const wib = new Date(date.getTime() + 7 * 3600 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `D:${wib.getUTCFullYear()}${pad(wib.getUTCMonth() + 1)}${pad(wib.getUTCDate())}${pad(wib.getUTCHours())}${pad(wib.getUTCMinutes())}${pad(wib.getUTCSeconds())}+07'00'`;
}

function escapePdfLiteralString(str) {
    return String(str || '')
        .replace(/\\/g, '\\\\')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n');
}

function stripTrailingWhitespace(buf) {
    let end = buf.length;
    while (end > 0 && (buf[end - 1] === 0x0a || buf[end - 1] === 0x0d || buf[end - 1] === 0x20)) {
        end--;
    }
    return buf.subarray(0, end);
}

/**
 * Inspects & validates any PDF buffer for magic bytes, malware/JS exploit tags, xref mode,
 * `startxref` offset, Catalog `/Root`, pages, and existing signature count.
 */
async function inspectAndValidatePdf(pdfBuffer, { maxSizeBytes = 25 * 1024 * 1024, rejectDangerousActions = true } = {}) {
    if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length < 64) {
        throw new Error('File PDF kosong atau terlalu kecil.');
    }
    if (pdfBuffer.length > maxSizeBytes) {
        throw new Error(`Ukuran file PDF (${(pdfBuffer.length / (1024 * 1024)).toFixed(2)} MB) melebihi batas maksimal ${(maxSizeBytes / (1024 * 1024)).toFixed(0)} MB.`);
    }

    // Check %PDF- header within first 32 bytes
    const head = pdfBuffer.subarray(0, 32).toString('latin1');
    const headerMatch = head.match(/%PDF-(\d+\.\d+)/);
    if (!headerMatch) {
        throw new Error('Header magic bytes %PDF- tidak valid. File bukan dokumen PDF asli.');
    }

    // Check %%EOF near tail
    const tailStr = pdfBuffer.subarray(Math.max(0, pdfBuffer.length - 2048)).toString('latin1');
    if (!tailStr.includes('%%EOF')) {
        throw new Error('Struktur akhir PDF (%%EOF) tidak ditemukan atau file terpotong.');
    }

    // Security check: block embedded JavaScript / Launch / RichMedia exploit payloads in uploaded PDFs
    const fullLatin1 = pdfBuffer.toString('latin1');
    if (rejectDangerousActions) {
        const dangerousMatch = fullLatin1.match(/\/(JavaScript|JS|Launch|RichMedia|AA|OpenAction)\b/);
        if (dangerousMatch && /\/(JavaScript|JS|Launch)\b/.test(fullLatin1)) {
            throw new Error(`Dokumen PDF ditolak demi keamanan karena mengandung aksi aktif berbahaya (${dangerousMatch[0]}).`);
        }
    }

    // Find last startxref offset
    const startXrefMatches = [...tailStr.matchAll(/startxref[\r\n\s]+(\d+)/g)];
    if (startXrefMatches.length === 0) {
        throw new Error('Offset startxref tidak ditemukan pada dokumen PDF.');
    }
    const lastStartXref = parseInt(startXrefMatches[startXrefMatches.length - 1][1], 10);
    if (!Number.isFinite(lastStartXref) || lastStartXref <= 0 || lastStartXref >= pdfBuffer.length) {
        throw new Error(`Offset startxref PDF tidak valid (${lastStartXref}).`);
    }

    // Determine whether the PDF uses classic ASCII `xref` table or PDF 1.5+ Cross-Reference Stream
    const xrefProbe = pdfBuffer.subarray(lastStartXref, Math.min(pdfBuffer.length, lastStartXref + 64)).toString('latin1').trimStart();
    const usesXrefStream = !xrefProbe.startsWith('xref');

    // Parse object graph safely via pdf-lib (handles compressed XRef streams & ObjStm!)
    let pdfDoc;
    try {
        pdfDoc = await PDFDocument.load(pdfBuffer, {
            updateMetadata: false,
            ignoreEncryption: false
        });
    } catch (err) {
        if (/encrypt/i.test(err.message)) {
            throw new Error('Dokumen PDF terenkripsi / diproteksi password sehingga tidak dapat ditandatangani.');
        }
        throw new Error(`Struktur internal PDF rusak / malformed: ${err.message}`);
    }

    const context = pdfDoc.context;
    const pages = pdfDoc.getPages();
    if (pages.length === 0) {
        throw new Error('Dokumen PDF tidak memiliki halaman.');
    }

    const rootRef = context.trailerInfo.Root;
    if (!(rootRef instanceof PDFRef)) {
        throw new Error('Catalog /Root reference tidak ditemukan di PDF trailer.');
    }
    const rootDict = context.lookup(rootRef, PDFDict);
    const infoRef = context.trailerInfo.Info instanceof PDFRef ? context.trailerInfo.Info : null;
    const idArray = context.trailerInfo.ID instanceof PDFArray ? context.trailerInfo.ID : null;

    const maxObjectNumber = context.largestObjectNumber || 1;

    // Count existing signatures (/Type /Sig or /Type /DocTimeStamp or /SubFilter .../Contents <...>)
    const sigMatches = fullLatin1.match(/\/ByteRange\s*\[\s*\d+\s+\d+\s+\d+\s+\d+\s*\]/g) || [];

    const pageDimensions = pages.map((p, i) => {
        const { width, height } = p.getSize();
        return { pageNumber: i + 1, width, height, ref: p.ref };
    });

    return {
        pdfVersion: headerMatch[1],
        fileSize: pdfBuffer.length,
        sha256: crypto.createHash('sha256').update(pdfBuffer).digest('hex').toUpperCase(),
        pageCount: pages.length,
        pages: pageDimensions,
        existingSignatureCount: sigMatches.length,
        usesXrefStream,
        lastStartXref,
        maxObjectNumber,
        rootRef,
        rootDict,
        infoRef,
        idArray,
        context,
        pdfDoc
    };
}

/**
 * Serializes any `pdf-lib` PDFObject (`PDFDict`, `PDFArray`, `PDFRef`, `PDFName`, etc.) to PDF syntax string.
 */
function pdfLibObjectToString(obj) {
    if (!obj) return 'null';
    return obj.toString();
}

/**
 * Appends a set of incremental objects (`[{ objNum, bodyBuffer }]`) to `origPdfBuffer`
 * and writes a matching incremental `xref` table OR `/Type /XRef` stream pointing `/Prev` to `meta.lastStartXref`.
 */
function writeIncrementalRevision(origPdfBuffer, meta, objectsToWrite) {
    // IMPORTANT: Keep origPdfBuffer 100% untouched byte-for-byte! Only ensure a newline separator right after it.
    const needsLeadingLf = origPdfBuffer[origPdfBuffer.length - 1] !== 0x0a && origPdfBuffer[origPdfBuffer.length - 1] !== 0x0d;
    const chunks = [origPdfBuffer];
    let cursor = origPdfBuffer.length;

    if (needsLeadingLf) {
        const lf = Buffer.from('\n', 'latin1');
        chunks.push(lf);
        cursor += lf.length;
    }

    // Sort objects by object number ascending (required for clean xref subsections)
    const sorted = [...objectsToWrite].sort((a, b) => a.objNum - b.objNum);
    const offsets = new Map();
    let maxObjNum = meta.maxObjectNumber;

    for (const item of sorted) {
        if (item.objNum > maxObjNum) maxObjNum = item.objNum;
        offsets.set(item.objNum, cursor);
        const header = Buffer.from(`${item.objNum} 0 obj\n`, 'latin1');
        const footer = Buffer.from('\nendobj\n', 'latin1');
        chunks.push(header, item.bodyBuffer, footer);
        cursor += header.length + item.bodyBuffer.length + footer.length;
    }

    if (!meta.usesXrefStream) {
        // Classic ASCII xref table + trailer
        const xrefOffset = cursor;
        const xrefLines = ['xref\n', '0 1\n', '0000000000 65535 f \n'];
        for (const item of sorted) {
            const offStr = String(offsets.get(item.objNum)).padStart(10, '0');
            xrefLines.push(`${item.objNum} 1\n`, `${offStr} 00000 n \n`);
        }

        const newSize = maxObjNum + 1;
        const rootRefStr = `${meta.rootRef.objectNumber} ${meta.rootRef.generationNumber || 0} R`;
        const infoPart = meta.infoRef ? `/Info ${meta.infoRef.objectNumber} ${meta.infoRef.generationNumber || 0} R\n` : '';
        const idPart = meta.idArray ? `/ID ${pdfLibObjectToString(meta.idArray)}\n` : '';

        const trailerStr =
            xrefLines.join('') +
            'trailer\n<<\n' +
            `/Size ${newSize}\n` +
            `/Root ${rootRefStr}\n` +
            infoPart +
            idPart +
            `/Prev ${meta.lastStartXref}\n` +
            '>>\n' +
            `startxref\n${xrefOffset}\n%%EOF\n`;

        chunks.push(Buffer.from(trailerStr, 'latin1'));
        return Buffer.concat(chunks);
    }

    // PDF 1.5+ Cross-Reference Stream (/Type /XRef) incremental revision
    const xrefObjNum = maxObjNum + 1;
    const xrefOffset = cursor;
    offsets.set(xrefObjNum, xrefOffset);

    const allEntries = [...sorted.map((s) => s.objNum), xrefObjNum].sort((a, b) => a - b);
    // Build /Index pairs [start count ...] and binary entries (/W [1 4 2] -> 7 bytes per entry)
    const indexNums = [0, 1];
    const entryBuffers = [Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff])]; // obj 0 free

    let i = 0;
    while (i < allEntries.length) {
        const startObj = allEntries[i];
        let count = 1;
        while (i + count < allEntries.length && allEntries[i + count] === startObj + count) {
            count++;
        }
        indexNums.push(startObj, count);
        for (let k = 0; k < count; k++) {
            const objN = startObj + k;
            const off = offsets.get(objN);
            const rec = Buffer.alloc(7);
            rec[0] = 1; // type 1: uncompressed object at byte offset
            rec.writeUInt32BE(off, 1);
            rec.writeUInt16BE(0, 5); // gen 0
            entryBuffers.push(rec);
        }
        i += count;
    }

    const rawXrefStream = Buffer.concat(entryBuffers);
    const compressedXref = zlib.deflateSync(rawXrefStream);
    const newSize = xrefObjNum + 1;
    const rootRefStr = `${meta.rootRef.objectNumber} ${meta.rootRef.generationNumber || 0} R`;
    const infoPart = meta.infoRef ? `/Info ${meta.infoRef.objectNumber} ${meta.infoRef.generationNumber || 0} R\n` : '';
    const idPart = meta.idArray ? `/ID ${pdfLibObjectToString(meta.idArray)}\n` : '';

    const xrefDictHeader = Buffer.from(
        `${xrefObjNum} 0 obj\n<<\n` +
        '/Type /XRef\n' +
        `/Size ${newSize}\n` +
        `/Root ${rootRefStr}\n` +
        infoPart +
        idPart +
        `/Prev ${meta.lastStartXref}\n` +
        `/Index [${indexNums.join(' ')}]\n` +
        '/W [1 4 2]\n' +
        '/Filter /FlateDecode\n' +
        `/Length ${compressedXref.length}\n` +
        '>>\nstream\n',
        'latin1'
    );
    const xrefDictFooter = Buffer.from(
        `\nendstream\nendobj\nstartxref\n${xrefOffset}\n%%EOF\n`,
        'latin1'
    );

    chunks.push(xrefDictHeader, compressedXref, xrefDictFooter);
    return Buffer.concat(chunks);
}

/**
 * Builds a clean vector PDF Form XObject appearance stream (`/AP << /N ... >>`) for visible digital signatures.
 */
function buildVisualSignatureAppearanceObjects({
    apObjNum,
    fontBoldObjNum,
    fontRegularObjNum,
    rect,
    signerName,
    signerTitle,
    signerOrg,
    reason,
    docNumber,
    signedAtLabel
}) {
    const w = Math.max(120, Math.round(rect[2] - rect[0]));
    const h = Math.max(48, Math.round(rect[3] - rect[1]));

    const clean = (s, maxLen = 42) => escapePdfLiteralString(String(s || '').replace(/[^\x20-\x7E]/g, ' ').trim().slice(0, maxLen));

    const l1 = clean(signerOrg || 'MEDIATECH DIGITAL', 38);
    const l2 = clean(signerName || 'Authorized Signer', 36);
    const l3 = clean([signerTitle, docNumber].filter(Boolean).join(' | ') || reason || 'Ditandatangani Secara Elektronik', 44);
    const l4 = clean(`TTE PAdES: ${signedAtLabel}`, 44);

    // Crisp Enterprise Badge Vector Drawing
    const streamCommands = [
        'q',
        '0.96 0.98 1.00 rg',
        '0.15 0.39 0.92 RG',
        '1 w',
        `0.5 0.5 ${w - 1} ${h - 1} re B`,
        '0.15 0.39 0.92 rg',
        `0 0 5 ${h} re f`,
        'BT',
        `/F1 7.5 Tf 0.15 0.39 0.92 rg 12 ${h - 14} Td (DITANDATANGANI SECARA ELEKTRONIK - ${l1}) Tj`,
        'ET',
        'BT',
        `/F1 10 Tf 0.06 0.09 0.16 rg 12 ${h - 28} Td (${l2}) Tj`,
        'ET',
        'BT',
        `/F2 7.5 Tf 0.28 0.34 0.42 rg 12 ${h - 40} Td (${l3}) Tj`,
        'ET',
        'BT',
        `/F2 7 Tf 0.39 0.45 0.55 rg 12 ${Math.max(6, h - 51)} Td (${l4}) Tj`,
        'ET',
        'Q'
    ].join('\n');

    const streamBuf = Buffer.from(streamCommands, 'latin1');
    const fontBoldObj = {
        objNum: fontBoldObjNum,
        bodyBuffer: Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>', 'latin1')
    };
    const fontRegularObj = {
        objNum: fontRegularObjNum,
        bodyBuffer: Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', 'latin1')
    };
    const apObj = {
        objNum: apObjNum,
        bodyBuffer: Buffer.concat([
            Buffer.from(
                `<< /Type /XObject /Subtype /Form /FormType 1 /BBox [0 0 ${w} ${h}] /Matrix [1 0 0 1 0 0] ` +
                `/Resources << /Font << /F1 ${fontBoldObjNum} 0 R /F2 ${fontRegularObjNum} 0 R >> >> ` +
                `/Length ${streamBuf.length} >>\nstream\n`,
                'latin1'
            ),
            streamBuf,
            Buffer.from('\nendstream', 'latin1')
        ])
    };

    return [fontBoldObj, fontRegularObj, apObj];
}

/**
 * Clones a `pdf-lib` PDFDict entries as a PDF dictionary body string while overriding/setting specified keys.
 */
function serializeUpdatedPdfDict(pdfDict, overridesMap) {
    const lines = ['<<'];
    const overriddenKeys = new Set(Object.keys(overridesMap).map((k) => (k.startsWith('/') ? k : '/' + k)));
    for (const [keyName, valObj] of pdfDict.entries()) {
        const kStr = keyName.toString();
        if (overriddenKeys.has(kStr)) continue;
        lines.push(`${kStr} ${pdfLibObjectToString(valObj)}`);
    }
    for (const [rawKey, rawValStr] of Object.entries(overridesMap)) {
        const kStr = rawKey.startsWith('/') ? rawKey : '/' + rawKey;
        if (rawValStr !== null && rawValStr !== undefined) {
            lines.push(`${kStr} ${rawValStr}`);
        }
    }
    lines.push('>>');
    return Buffer.from(lines.join('\n'), 'latin1');
}

/**
 * Appends a PAdES Signature Dictionary + AcroForm Widget placeholder as a pure incremental PDF update,
 * computes the exact `/ByteRange`, calls `cmsBuilderFn(signedBytesBuffer)`, and injects `<CMS_HEX>`!
 */
async function signPdfIncrementally(pdfBuffer, {
    subFilter = 'ETSI.CAdES.detached',
    sigType = 'Sig',
    signerName = 'MediaTech Digital',
    signerTitle = '',
    signerOrg = 'MediaTech Digital',
    reason = 'Dokumen Resmi MediaTech Digital',
    location = 'Indonesia',
    contactInfo = '-',
    docNumber = '',
    signingDate = new Date(),
    pageNumber = 1,
    visualRect = null, // [x1, y1, x2, y2] in PDF points, or null for invisible signature
    placeholderHexLength = 65536 // 32 KB binary capacity
}, cmsBuilderFn) {
    const meta = await inspectAndValidatePdf(pdfBuffer, { rejectDangerousActions: false });
    const pageIdx = Math.min(Math.max(1, Number(pageNumber) || 1), meta.pageCount) - 1;
    const targetPage = meta.pages[pageIdx];
    const pageRef = targetPage.ref;
    const pageDict = meta.context.lookup(pageRef, PDFDict);

    let nextObj = meta.maxObjectNumber + 1;
    const sigObjNum = nextObj++;
    const widgetObjNum = nextObj++;

    const incrementalObjects = [];

    // Optional visible appearance stream
    let apEntryStr = '';
    const hasVisual = Array.isArray(visualRect) && visualRect.length === 4 &&
        (Math.abs(visualRect[2] - visualRect[0]) > 5) && (Math.abs(visualRect[3] - visualRect[1]) > 5);
    const rectArr = hasVisual ? visualRect.map((n) => Number(n).toFixed(2)) : ['0', '0', '0', '0'];

    if (hasVisual && sigType === 'Sig') {
        const fontBoldObjNum = nextObj++;
        const fontRegObjNum = nextObj++;
        const apObjNum = nextObj++;
        const signedAtLabel = new Date(signingDate.getTime() + 7 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' WIB';
        const apObjs = buildVisualSignatureAppearanceObjects({
            apObjNum,
            fontBoldObjNum,
            fontRegularObjNum: fontRegObjNum,
            rect: visualRect.map(Number),
            signerName,
            signerTitle,
            signerOrg,
            reason,
            docNumber,
            signedAtLabel
        });
        incrementalObjects.push(...apObjs);
        apEntryStr = `/AP << /N ${apObjNum} 0 R >>\n`;
    }

    // 1. Signature Dictionary Object (/Type /Sig or /Type /DocTimeStamp)
    const hexZeros = '0'.repeat(placeholderHexLength);
    const sigDictLines = [
        '<<',
        `/Type /${sigType}`,
        '/Filter /Adobe.PPKLite',
        `/SubFilter /${subFilter}`,
        BYTE_RANGE_PLACEHOLDER,
        `/Contents <${hexZeros}>`
    ];
    if (sigType === 'Sig') {
        sigDictLines.push(
            `/M (${formatPdfDate(signingDate)})`,
            `/Name (${escapePdfLiteralString(signerName)})`,
            `/Reason (${escapePdfLiteralString(reason)})`,
            `/Location (${escapePdfLiteralString(location)})`,
            `/ContactInfo (${escapePdfLiteralString(contactInfo)})`
        );
    }
    sigDictLines.push('>>');
    incrementalObjects.push({
        objNum: sigObjNum,
        bodyBuffer: Buffer.from(sigDictLines.join('\n'), 'latin1')
    });

    // 2. Signature Field + Widget Annotation
    const fieldIdx = meta.existingSignatureCount + 1;
    const fieldName = sigType === 'DocTimeStamp' ? `DocTimeStamp${fieldIdx}` : `Signature${fieldIdx}`;
    const widgetBody = Buffer.from(
        '<<\n' +
        '/Type /Annot\n' +
        '/Subtype /Widget\n' +
        '/FT /Sig\n' +
        `/Rect [${rectArr.join(' ')}]\n` +
        `/V ${sigObjNum} 0 R\n` +
        `/T (${escapePdfLiteralString(fieldName)})\n` +
        '/F 132\n' + // Print (4) + Locked (128)
        `/P ${pageRef.objectNumber} ${pageRef.generationNumber || 0} R\n` +
        apEntryStr +
        '>>',
        'latin1'
    );
    incrementalObjects.push({ objNum: widgetObjNum, bodyBuffer: widgetBody });

    // 3. Update Target Page `/Annots` preserving ALL existing annotations (even indirect `/Annots X 0 R`!)
    const existingAnnotsVal = pageDict.get(PDFName.of('Annots'));
    let existingAnnotRefsStr = '';
    if (existingAnnotsVal) {
        const resolvedAnnots = meta.context.lookup(existingAnnotsVal);
        if (resolvedAnnots instanceof PDFArray) {
            existingAnnotRefsStr = resolvedAnnots.asArray().map((el) => pdfLibObjectToString(el)).join(' ');
        }
    }
    const newAnnotsStr = `[${existingAnnotRefsStr ? existingAnnotRefsStr + ' ' : ''}${widgetObjNum} 0 R]`;
    incrementalObjects.push({
        objNum: pageRef.objectNumber,
        bodyBuffer: serializeUpdatedPdfDict(pageDict, { '/Annots': newAnnotsStr })
    });

    // 4. Update or Create `/AcroForm` preserving ALL existing `/Fields` (multi-signature safe!)
    // Also declare ISO 32000-1 §7.7.2 /Version /1.7 & ETSI EN 319 142-1 Annex A.1 /Extensions /ESIC on Catalog /Root!
    const padesCatalogOverrides = {};
    if (parseFloat(meta.pdfVersion) < 1.7 && !meta.rootDict.get(PDFName.of('Version'))) {
        padesCatalogOverrides['/Version'] = '/1.7';
    }
    if (!meta.rootDict.get(PDFName.of('Extensions'))) {
        padesCatalogOverrides['/Extensions'] = '<< /ADBE << /BaseVersion /1.7 /ExtensionLevel 8 >> /ESIC << /BaseVersion /1.7 /ExtensionLevel 5 >> >>';
    }

    const existingAcroVal = meta.rootDict.get(PDFName.of('AcroForm'));
    if (existingAcroVal instanceof PDFRef) {
        const acroDict = meta.context.lookup(existingAcroVal, PDFDict);
        const existingFieldsVal = acroDict.get(PDFName.of('Fields'));
        let existingFieldItems = '';
        if (existingFieldsVal) {
            const resolvedFields = meta.context.lookup(existingFieldsVal);
            if (resolvedFields instanceof PDFArray) {
                existingFieldItems = resolvedFields.asArray().map((el) => pdfLibObjectToString(el)).join(' ');
            }
        }
        const updatedAcroBody = serializeUpdatedPdfDict(acroDict, {
            '/SigFlags': '3',
            '/Fields': `[${existingFieldItems ? existingFieldItems + ' ' : ''}${widgetObjNum} 0 R]`
        });
        incrementalObjects.push({
            objNum: existingAcroVal.objectNumber,
            bodyBuffer: updatedAcroBody
        });
        if (Object.keys(padesCatalogOverrides).length > 0) {
            incrementalObjects.push({
                objNum: meta.rootRef.objectNumber,
                bodyBuffer: serializeUpdatedPdfDict(meta.rootDict, padesCatalogOverrides)
            });
        }
    } else if (existingAcroVal instanceof PDFDict) {
        const acroObjNum = nextObj++;
        const existingFieldsVal = existingAcroVal.get(PDFName.of('Fields'));
        let existingFieldItems = '';
        if (existingFieldsVal) {
            const resolvedFields = meta.context.lookup(existingFieldsVal);
            if (resolvedFields instanceof PDFArray) {
                existingFieldItems = resolvedFields.asArray().map((el) => pdfLibObjectToString(el)).join(' ');
            }
        }
        const updatedAcroBody = serializeUpdatedPdfDict(existingAcroVal, {
            '/SigFlags': '3',
            '/Fields': `[${existingFieldItems ? existingFieldItems + ' ' : ''}${widgetObjNum} 0 R]`
        });
        incrementalObjects.push({ objNum: acroObjNum, bodyBuffer: updatedAcroBody });
        incrementalObjects.push({
            objNum: meta.rootRef.objectNumber,
            bodyBuffer: serializeUpdatedPdfDict(meta.rootDict, { ...padesCatalogOverrides, '/AcroForm': `${acroObjNum} 0 R` })
        });
    } else {
        const acroObjNum = nextObj++;
        incrementalObjects.push({
            objNum: acroObjNum,
            bodyBuffer: Buffer.from(`<<\n/Type /AcroForm\n/SigFlags 3\n/Fields [${widgetObjNum} 0 R]\n>>`, 'latin1')
        });
        incrementalObjects.push({
            objNum: meta.rootRef.objectNumber,
            bodyBuffer: serializeUpdatedPdfDict(meta.rootDict, { ...padesCatalogOverrides, '/AcroForm': `${acroObjNum} 0 R` })
        });
    }

    // 5. Write incremental PDF with placeholder
    const pdfWithPlaceholder = writeIncrementalRevision(pdfBuffer, meta, incrementalObjects);

    // 6. Locate the LAST ByteRange placeholder (the one we just appended!)
    const placeholderBuf = Buffer.from(BYTE_RANGE_PLACEHOLDER, 'latin1');
    const brPos = pdfWithPlaceholder.lastIndexOf(placeholderBuf);
    if (brPos === -1) {
        throw new Error('Internal Error: ByteRange placeholder tidak ditemukan setelah penulisan revisi PDF.');
    }
    const brEnd = brPos + placeholderBuf.length;
    const contentsTagPos = pdfWithPlaceholder.indexOf(Buffer.from('/Contents <', 'latin1'), brEnd);
    const ltPos = pdfWithPlaceholder.indexOf(0x3c, contentsTagPos); // '<'
    const gtPos = pdfWithPlaceholder.indexOf(0x3e, ltPos);          // '>'
    if (ltPos === -1 || gtPos === -1) {
        throw new Error('Internal Error: Delimiter /Contents <...> tidak ditemukan.');
    }

    const byteRange = [0, ltPos, gtPos + 1, pdfWithPlaceholder.length - (gtPos + 1)];
    const actualBrStr = `/ByteRange [${byteRange.join(' ')}]`;
    if (actualBrStr.length > BYTE_RANGE_PLACEHOLDER.length) {
        throw new Error('Internal Error: Panjang teks ByteRange melebihi ruang placeholder.');
    }
    const paddedBrStr = actualBrStr + ' '.repeat(BYTE_RANGE_PLACEHOLDER.length - actualBrStr.length);

    // Replace ByteRange placeholder in-place (exact same byte length -> zero xref offset shift!)
    const workingPdf = Buffer.from(pdfWithPlaceholder);
    workingPdf.write(paddedBrStr, brPos, paddedBrStr.length, 'latin1');

    // Extract the exact two signed slices (excluding `<...>`!)
    const signedSlicesBuffer = Buffer.concat([
        workingPdf.subarray(byteRange[0], byteRange[0] + byteRange[1]),
        workingPdf.subarray(byteRange[2], byteRange[2] + byteRange[3])
    ]);

    // 7. Invoke cryptographic CMS / RFC3161 builder
    const buildOut = await cmsBuilderFn(signedSlicesBuffer, byteRange);
    const cmsDer = Buffer.isBuffer(buildOut) ? buildOut : buildOut.cmsDer;

    const hexCapacity = gtPos - ltPos - 1;
    if (cmsDer.length * 2 > hexCapacity) {
        throw new Error(`Ukuran CMS signature (${cmsDer.length} bytes) melebihi kapasitas kontainer (${hexCapacity / 2} bytes).`);
    }

    const cmsHex = cmsDer.toString('hex').toUpperCase();
    const paddedCmsHex = cmsHex + '0'.repeat(hexCapacity - cmsHex.length);
    workingPdf.write(paddedCmsHex, ltPos + 1, hexCapacity, 'latin1');
    const rawContentsBuffer = Buffer.from(paddedCmsHex, 'hex');

    return {
        signedPdfBuffer: workingPdf,
        byteRange,
        fieldName,
        cmsDer,
        rawContentsBuffer,
        buildOut
    };
}

/**
 * Appends a PAdES B-LT Document Security Store (`/DSS`) incremental revision to a signed PDF
 * without invalidating any existing signatures!
 */
async function appendDssLtvRevision(signedPdfBuffer, {
    certsDer = [],
    ocspsDer = [],
    crlsDer = [],
    rawContentsBuffer = null,
    signatureCmsDer = null,
    tsaTokenDer = null
}) {
    if (certsDer.length === 0 && ocspsDer.length === 0 && crlsDer.length === 0) {
        return { pdfBuffer: signedPdfBuffer, dssEmbedded: false };
    }

    const meta = await inspectAndValidatePdf(signedPdfBuffer, { rejectDangerousActions: false });
    let nextObj = meta.maxObjectNumber + 1;
    const incrementalObjects = [];

    const makeStreamObj = (rawDer) => {
        const objNum = nextObj++;
        const compressed = zlib.deflateSync(rawDer);
        const body = Buffer.concat([
            Buffer.from(`<< /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`, 'latin1'),
            compressed,
            Buffer.from('\nendstream', 'latin1')
        ]);
        incrementalObjects.push({ objNum, bodyBuffer: body });
        return `${objNum} 0 R`;
    };

    // Deduplicate DER buffers by SHA-256
    const dedup = (arr) => {
        const map = new Map();
        for (const b of arr) {
            if (Buffer.isBuffer(b) && b.length > 0) {
                map.set(crypto.createHash('sha256').update(b).digest('hex'), b);
            }
        }
        return [...map.values()];
    };

    const certRefs = dedup(certsDer).map(makeStreamObj);
    const ocspRefs = dedup(ocspsDer).map(makeStreamObj);
    const crlRefs = dedup(crlsDer).map(makeStreamObj);

    // Merge with any existing /DSS arrays if the document already had a /DSS from an earlier signature!
    let prevCertRefs = [];
    let prevOcspRefs = [];
    let prevCrlRefs = [];
    let prevVriEntries = [];

    const existingDssVal = meta.rootDict.get(PDFName.of('DSS'));
    if (existingDssVal) {
        const dssDict = meta.context.lookup(existingDssVal);
        if (dssDict instanceof PDFDict) {
            const readArr = (k) => {
                const a = meta.context.lookup(dssDict.get(PDFName.of(k)));
                return a instanceof PDFArray ? a.asArray().map((x) => pdfLibObjectToString(x)) : [];
            };
            prevCertRefs = readArr('Certs');
            prevOcspRefs = readArr('OCSPs');
            prevCrlRefs = readArr('CRLs');
            const oldVri = meta.context.lookup(dssDict.get(PDFName.of('VRI')));
            if (oldVri instanceof PDFDict) {
                for (const [k, v] of oldVri.entries()) {
                    prevVriEntries.push(`${k.toString()} ${pdfLibObjectToString(v)}`);
                }
            }
        }
    }

    const allCertRefs = [...prevCertRefs, ...certRefs];
    const allOcspRefs = [...prevOcspRefs, ...ocspRefs];
    const allCrlRefs = [...prevCrlRefs, ...crlRefs];

    // VRI key per ETSI EN 319 142-1 §5.4.2.2 & ISO 32000-2 §12.8.4.3:
    // Uppercase hex SHA-1 of the FULL decoded /Contents byte string of the signature dictionary!
    const sigVriSource = Buffer.isBuffer(rawContentsBuffer) && rawContentsBuffer.length > 0
        ? rawContentsBuffer
        : signatureCmsDer;

    const buildVriObject = () => {
        const vriSubParts = ['<<', '/Type /VRI'];
        if (certRefs.length > 0) vriSubParts.push(`/Cert [${certRefs.join(' ')}]`);
        if (ocspRefs.length > 0) vriSubParts.push(`/OCSP [${ocspRefs.join(' ')}]`);
        if (crlRefs.length > 0) vriSubParts.push(`/CRL [${crlRefs.join(' ')}]`);
        vriSubParts.push(`/TU (${formatPdfDate(new Date())})`, '>>');
        const vriObjNum = nextObj++;
        incrementalObjects.push({
            objNum: vriObjNum,
            bodyBuffer: Buffer.from(vriSubParts.join('\n'), 'latin1')
        });
        return vriObjNum;
    };

    const addedVriKeys = [];
    if (Buffer.isBuffer(sigVriSource) && sigVriSource.length > 0) {
        const vriKey = crypto.createHash('sha1').update(sigVriSource).digest('hex').toUpperCase();
        const vriObjNum = buildVriObject();
        prevVriEntries = prevVriEntries.filter((e) => !e.startsWith(`/${vriKey} `));
        prevVriEntries.push(`/${vriKey} ${vriObjNum} 0 R`);
        addedVriKeys.push(vriKey);
    }

    // Also add VRI entry for embedded RFC 3161 Signature Timestamp token (ISO 32000-2 §12.8.4.3)
    if (Buffer.isBuffer(tsaTokenDer) && tsaTokenDer.length > 0) {
        const tsVriKey = crypto.createHash('sha1').update(tsaTokenDer).digest('hex').toUpperCase();
        if (!addedVriKeys.includes(tsVriKey)) {
            const tsVriObjNum = buildVriObject();
            prevVriEntries = prevVriEntries.filter((e) => !e.startsWith(`/${tsVriKey} `));
            prevVriEntries.push(`/${tsVriKey} ${tsVriObjNum} 0 R`);
            addedVriKeys.push(tsVriKey);
        }
    }

    const dssParts = ['<<', '/Type /DSS'];
    if (allCertRefs.length > 0) dssParts.push(`/Certs [${allCertRefs.join(' ')}]`);
    if (allOcspRefs.length > 0) dssParts.push(`/OCSPs [${allOcspRefs.join(' ')}]`);
    if (allCrlRefs.length > 0) dssParts.push(`/CRLs [${allCrlRefs.join(' ')}]`);
    if (prevVriEntries.length > 0) dssParts.push(`/VRI <<\n${prevVriEntries.join('\n')}\n>>`);
    dssParts.push('>>');

    const dssObjNum = nextObj++;
    incrementalObjects.push({
        objNum: dssObjNum,
        bodyBuffer: Buffer.from(dssParts.join('\n'), 'latin1')
    });

    // Incrementally update Catalog /Root with `/DSS <dssObjNum> 0 R` (preserving /Version /1.7 & /Extensions /ESIC)
    const rootOverrides = { '/DSS': `${dssObjNum} 0 R` };
    if (parseFloat(meta.pdfVersion) < 1.7 && !meta.rootDict.get(PDFName.of('Version'))) {
        rootOverrides['/Version'] = '/1.7';
    }
    if (!meta.rootDict.get(PDFName.of('Extensions'))) {
        rootOverrides['/Extensions'] = '<< /ADBE << /BaseVersion /1.7 /ExtensionLevel 8 >> /ESIC << /BaseVersion /1.7 /ExtensionLevel 5 >> >>';
    }
    incrementalObjects.push({
        objNum: meta.rootRef.objectNumber,
        bodyBuffer: serializeUpdatedPdfDict(meta.rootDict, rootOverrides)
    });

    const outPdf = writeIncrementalRevision(signedPdfBuffer, meta, incrementalObjects);
    return {
        pdfBuffer: outPdf,
        dssEmbedded: true,
        certCount: allCertRefs.length,
        ocspCount: allOcspRefs.length,
        crlCount: allCrlRefs.length,
        vriKeys: addedVriKeys
    };
}

/**
 * Appends a PAdES B-LTA Archival Document Timestamp (`/Type /DocTimeStamp`, `/SubFilter /ETSI.RFC3161`)
 * as a pure incremental revision protecting all preceding signatures and `/DSS` LTV material!
 */
async function appendDocumentTimestampRevision(pdfBuffer, requestTsaFn) {
    return signPdfIncrementally(
        pdfBuffer,
        {
            subFilter: 'ETSI.RFC3161',
            sigType: 'DocTimeStamp',
            visualRect: null,
            placeholderHexLength: 32768
        },
        async (signedSlicesBuffer) => {
            const tsaOut = await requestTsaFn(signedSlicesBuffer);
            if (!tsaOut || !tsaOut.ok || !Buffer.isBuffer(tsaOut.tokenDer)) {
                throw new Error((tsaOut && tsaOut.reason) || 'Gagal memperoleh RFC 3161 Document Timestamp dari TSA.');
            }
            return { cmsDer: tsaOut.tokenDer, tsaResult: tsaOut };
        }
    );
}

module.exports = {
    formatPdfDate,
    stripTrailingWhitespace,
    inspectAndValidatePdf,
    signPdfIncrementally,
    appendDssLtvRevision,
    appendDocumentTimestampRevision
};
