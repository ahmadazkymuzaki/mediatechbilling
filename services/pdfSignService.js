/**
 * Tanda tangan digital PDF (PAdES/CMS terpisah, SHA-256) dengan sertifikat self-signed.
 *
 * Tujuan: tanda tangan terdeteksi oleh verifikator PDF (mis. https://tte.komdigi.go.id/verifyPDF).
 * Sertifikat self-signed => penerbit "tidak terpercaya", tetapi keberadaan & integritas tanda tangan terbaca.
 *
 * Keamanan:
 *  - Kunci privat TIDAK ada di kode / repo. Disimpan sebagai PKCS#12 di data/certs/ (di-ignore git).
 *  - Passphrase dari env PDF_SIGN_P12_PASSPHRASE; bila tidak diset, dibuat acak sekali dan disimpan
 *    di data/certs/pdf-signing.pass (izin file 0600 bila didukung OS).
 *  - Jika penandatanganan gagal, pemanggil menerima PDF asli tanpa tanda tangan (tidak merusak unduhan).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const forge = require('node-forge');
const { plainAddPlaceholder } = require('@signpdf/placeholder-plain');
const { P12Signer } = require('@signpdf/signer-p12');
const signpdfModule = require('@signpdf/signpdf');
const logger = require('../config/logger');

const signpdf = signpdfModule.default || signpdfModule;
const CERT_DIR = path.join(__dirname, '..', 'data', 'certs');
const P12_PATH = path.join(CERT_DIR, 'pdf-signing.p12');
const PASS_PATH = path.join(CERT_DIR, 'pdf-signing.pass');
const SIGNATURE_LENGTH = 8192;

let identityCache = null;

function isSigningEnabled() {
    return String(process.env.PDF_SIGNING_ENABLED || 'true').toLowerCase() !== 'false';
}

function getPassphrase() {
    if (process.env.PDF_SIGN_P12_PASSPHRASE) return process.env.PDF_SIGN_P12_PASSPHRASE;
    if (fs.existsSync(PASS_PATH)) return fs.readFileSync(PASS_PATH, 'utf8').trim();
    const pass = crypto.randomBytes(24).toString('hex');
    fs.mkdirSync(CERT_DIR, { recursive: true });
    fs.writeFileSync(PASS_PATH, pass, { mode: 0o600 });
    return pass;
}

function createSelfSignedP12(commonName, passphrase) {
    const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01' + crypto.randomBytes(8).toString('hex');
    cert.validity.notBefore = new Date(Date.now() - 24 * 3600 * 1000);
    cert.validity.notAfter = new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000);
    const attrs = [
        { name: 'commonName', value: commonName },
        { name: 'organizationName', value: commonName },
        { name: 'countryName', value: 'ID' }
    ];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, nonRepudiation: true, critical: true }
    ]);
    cert.sign(keys.privateKey, forge.md.sha256.create());

    const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], passphrase, {
        algorithm: '3des',
        friendlyName: 'pdf-signing'
    });
    return Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), 'binary');
}

function loadIdentity(commonName) {
    if (identityCache) return identityCache;
    const passphrase = getPassphrase();
    if (!fs.existsSync(P12_PATH)) {
        fs.mkdirSync(CERT_DIR, { recursive: true });
        const p12 = createSelfSignedP12(commonName || 'MediaTech Digital', passphrase);
        fs.writeFileSync(P12_PATH, p12, { mode: 0o600, flag: 'wx' });
        logger.info('[PDF-SIGN] Sertifikat self-signed baru dibuat di data/certs/');
    }
    identityCache = { p12: fs.readFileSync(P12_PATH), passphrase };
    return identityCache;
}

function isAlreadySigned(buffer) {
    return buffer.includes('/ByteRange') && buffer.includes('/Type /Sig');
}

/**
 * Tandatangani PDF. Mengembalikan Buffer baru; bila gagal/nonaktif mengembalikan buffer asli.
 * @param {Buffer} pdfBuffer
 * @param {{reason?:string, name?:string, location?:string, contactInfo?:string, commonName?:string}} opts
 */
async function signPdfBufferAsync(pdfBuffer, opts = {}) {
    if (!isSigningEnabled() || !Buffer.isBuffer(pdfBuffer)) return pdfBuffer;
    try {
        if (isAlreadySigned(pdfBuffer)) return pdfBuffer;
        const { p12, passphrase } = loadIdentity(opts.commonName);
        const withPlaceholder = plainAddPlaceholder({
            pdfBuffer,
            reason: opts.reason || 'Formulir Pendaftaran Pelanggan',
            contactInfo: opts.contactInfo || '-',
            name: opts.name || 'MediaTech Digital',
            location: opts.location || 'Indonesia',
            signatureLength: SIGNATURE_LENGTH
        });
        const signer = new P12Signer(p12, { passphrase });
        return await signpdf.sign(withPlaceholder, signer);
    } catch (err) {
        logger.error('[PDF-SIGN] Gagal menandatangani PDF, memakai PDF tanpa tanda tangan: ' + err.message);
        return pdfBuffer;
    }
}

module.exports = { signPdfBufferAsync, isAlreadySigned, isSigningEnabled };
