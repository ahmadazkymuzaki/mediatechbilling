/**
 * PSrE (Penyelenggara Sertifikasi Elektronik Komdigi) & Keystore Provider Abstraction Layer
 *
 * Supported Providers:
 *  - `local_pkcs12`: Encrypted-at-rest PKCS#12 (.p12/.pfx) X.509 certificate signer
 *                    (supports official Enterprise CA / PSrE-issued PKCS#12 OR clearly-marked
 *                    local testing certificate — NEVER claims a self-signed cert is PSrE!).
 *  - `bsre`: BSrE - BSSN (`/api/sign/pdf`, `/api/user/status/{nik}`)
 *  - `peruri`: Peruri Sign Enterprise Gateway
 *  - `privy`: PrivyID Enterprise Signing API
 *  - `vida`: VIDA Sign API
 *  - `tilaka`: Tilaka Enterprise TTE API
 *  - `generic_rest`: Generic REST HSM / PSrE Signing Gateway
 *
 * Security Rules:
 *  - NEVER stores PSrE private keys or passphrases in plaintext in DB or code.
 *  - NEVER simulates or fakes official PSrE signing when API credentials are not configured.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const FormData = require('form-data');
const forge = require('node-forge');
const secretManager = require('../../config/secretManager');
const {
    inspectX509Certificate,
    encryptKeystoreBuffer,
    decryptKeystoreBuffer
} = require('./asn1Utils');
const { extractIdentityFromPkcs12 } = require('./cadesEngine');

const CERT_STORAGE_DIR = path.join(__dirname, '..', '..', 'data', 'certs');

function getSecretOrEnv(settingKey, envName) {
    if (secretManager.resolveSecret) {
        const resolved = secretManager.resolveSecret(settingKey);
        if (resolved) return resolved;
    }
    if (envName && process.env[envName]) return process.env[envName];
    return '';
}

/**
 * Generates an encrypted local testing PKCS#12 certificate ONLY for non-PSrE local testing/fallback,
 * clearly marked with OU="LOCAL SELF-SIGNED TESTING CERTIFICATE (NON-PSRE)".
 */
function generateLocalTestingPkcs12(commonName = 'MediaTech Digital', orgName = 'MediaTech Digital', passphrase = '') {
    const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01' + crypto.randomBytes(12).toString('hex');
    cert.validity.notBefore = new Date(Date.now() - 5 * 60 * 1000);
    cert.validity.notAfter = new Date(Date.now() + 5 * 365 * 24 * 3600 * 1000);

    const attrs = [
        { name: 'commonName', value: commonName },
        { name: 'organizationName', value: orgName },
        { shortName: 'OU', value: 'Digital Document Signing (Self-Signed Non-PSrE)' },
        { name: 'countryName', value: 'ID' }
    ];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([
        { name: 'basicConstraints', cA: false, critical: true },
        { name: 'keyUsage', digitalSignature: true, nonRepudiation: true, critical: true },
        { name: 'extKeyUsage', emailProtection: true },
        { name: 'subjectKeyIdentifier' },
        { name: 'authorityKeyIdentifier', keyIdentifier: true }
    ]);
    cert.sign(keys.privateKey, forge.md.sha256.create());

    const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], passphrase, {
        algorithm: '3des',
        friendlyName: 'mediatech-local-signer'
    });
    const p12Der = Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), 'binary');
    return p12Der;
}

/**
 * Local Encrypted PKCS#12 Provider (CA-issued P12 or clearly-flagged Self-Signed Dev P12)
 */
class LocalPkcs12Provider {
    constructor(providerRow) {
        this.provider = providerRow;
    }

    async testConnection(activeCertRow) {
        if (!activeCertRow || !activeCertRow.encrypted_keystore_path) {
            return {
                connected: false,
                status: 'NOT_CONFIGURED',
                message: 'Belum ada sertifikat PKCS#12 (.p12/.pfx) penandatangan yang aktif.'
            };
        }
        const absPath = path.resolve(path.join(__dirname, '..', '..'), activeCertRow.encrypted_keystore_path);
        if (!absPath.startsWith(path.resolve(CERT_STORAGE_DIR)) || !fs.existsSync(absPath)) {
            return {
                connected: false,
                status: 'DISCONNECTED',
                message: 'File keystore terenkripsi tidak ditemukan di penyimpanan aman server.'
            };
        }

        try {
            const identity = this.loadSignerIdentity(activeCertRow);
            const now = Date.now();
            const exp = new Date(identity.signerCertInfo.notAfter).getTime();
            if (now > exp) {
                return {
                    connected: true,
                    status: 'CERT_EXPIRED',
                    message: `Sertifikat "${identity.signerCertInfo.commonName}" telah kedaluwarsa pada ${identity.signerCertInfo.notAfter}.`
                };
            }
            return {
                connected: true,
                status: 'CERT_ACTIVE',
                isSelfSigned: identity.signerCertInfo.isSelfSigned,
                isPsreIssued: identity.signerCertInfo.isPsreIssued,
                message: identity.signerCertInfo.isSelfSigned
                    ? `Keystore lokal aktif (${identity.signerCertInfo.commonName}) — Mode Self-Signed (Identitas tidak terverifikasi di Komdigi sampai sertifikat CA/PSrE diunggah).`
                    : `Keystore X.509 aktif (${identity.signerCertInfo.commonName}, Issuer: ${identity.signerCertInfo.issuerCommonName}).`
            };
        } catch (err) {
            return {
                connected: false,
                status: 'DISCONNECTED',
                message: `Gagal membuka keystore PKCS#12: ${err.message}`
            };
        }
    }

    loadSignerIdentity(certRow, explicitPassphrase = null) {
        const absPath = path.resolve(path.join(__dirname, '..', '..'), certRow.encrypted_keystore_path);
        if (!absPath.startsWith(path.resolve(CERT_STORAGE_DIR))) {
            throw new Error('Path keystore berada di luar direktori sertifikat aman.');
        }
        const encBuf = fs.readFileSync(absPath);
        const p12Buf = decryptKeystoreBuffer(encBuf);

        // Try explicit passphrase -> managed secret passphrase -> legacy pass file -> empty string
        const legacyPassFile = path.join(CERT_STORAGE_DIR, 'pdf-signing.pass');
        const managedPass = secretManager.resolveSecret ? secretManager.resolveSecret('digital_signature.keystore_passphrase') : '';
        const candidates = [
            explicitPassphrase,
            managedPass || null,
            process.env.PDF_SIGN_P12_PASSPHRASE || null,
            fs.existsSync(legacyPassFile) ? fs.readFileSync(legacyPassFile, 'utf8').trim() : null,
            ''
        ].filter((v) => v !== null && v !== undefined);

        let lastErr = null;
        for (const pass of candidates) {
            try {
                return extractIdentityFromPkcs12(p12Buf, pass);
            } catch (e) {
                lastErr = e;
            }
        }
        throw new Error(`Passphrase keystore PKCS#12 tidak cocok atau file rusak (${lastErr ? lastErr.message : 'unknown'}).`);
    }
}

/**
 * Indonesian PSrE REST Provider Adapter (BSrE BSSN, Peruri, PrivyID, VIDA, Tilaka, Custom HSM Gateway)
 *
 * Never fakes signing: if endpoint or credentials are missing/unreachable, returns honest status & blocks fake PSrE claims.
 */
class ExternalPsreRestProvider {
    constructor(providerRow) {
        this.provider = providerRow;
        this.code = providerRow.provider_code;
    }

    getCredentials() {
        const apiKey = getSecretOrEnv('digital_signature.psre_api_key', 'PSRE_API_KEY');
        const clientSecret = getSecretOrEnv('digital_signature.psre_client_secret', 'PSRE_CLIENT_SECRET');
        const passphrase = getSecretOrEnv('digital_signature.psre_passphrase', 'PSRE_PASSPHRASE');
        const clientId = this.provider.api_client_id || process.env.PSRE_CLIENT_ID || '';
        const baseUrl = (this.provider.api_base_url || '').trim().replace(/\/$/, '');
        return { baseUrl, clientId, apiKey, clientSecret, passphrase };
    }

    isConfigured() {
        const { baseUrl, clientId, apiKey, clientSecret } = this.getCredentials();
        if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) return false;
        return Boolean(apiKey || (clientId && clientSecret));
    }

    buildAuthHeaders() {
        const { clientId, apiKey, clientSecret } = this.getCredentials();
        const scheme = (this.provider.auth_scheme || 'bearer').toLowerCase();
        const headers = { 'User-Agent': 'MediaTech-Billing-PSrE-Adapter/2.1' };
        if (scheme === 'basic' && clientId && (clientSecret || apiKey)) {
            const b64 = Buffer.from(`${clientId}:${clientSecret || apiKey}`).toString('base64');
            headers.Authorization = `Basic ${b64}`;
        } else if (apiKey) {
            headers.Authorization = `Bearer ${apiKey}`;
            headers['X-API-Key'] = apiKey;
        }
        return headers;
    }

    async testConnection() {
        if (!this.isConfigured()) {
            return {
                connected: false,
                status: 'NOT_CONFIGURED',
                message: `Integrasi ${this.provider.provider_name} belum dikonfigurasi (API Endpoint & Kredensial PSrE belum diisi).`
            };
        }

        const { baseUrl } = this.getCredentials();
        const cfg = safeParseJson(this.provider.config_json);
        const healthPath = cfg.healthPath || (this.code === 'bsre' ? '/api/v2/status' : '/health');

        try {
            const res = await axios.get(`${baseUrl}${healthPath}`, {
                headers: this.buildAuthHeaders(),
                timeout: 8000,
                validateStatus: (s) => s < 500
            });
            if (res.status === 401 || res.status === 403) {
                return {
                    connected: false,
                    status: 'DISCONNECTED',
                    message: `Endpoint PSrE merespons HTTP ${res.status} (Kredensial API tidak valid / ditolak).`
                };
            }
            return {
                connected: true,
                status: 'CONNECTED',
                message: `Terhubung ke gateway ${this.provider.provider_name} (HTTP ${res.status}).`
            };
        } catch (err) {
            return {
                connected: false,
                status: 'DISCONNECTED',
                message: `Gagal terhubung ke endpoint PSrE (${baseUrl}): ${err.message}`
            };
        }
    }

    /**
     * Sends PDF to official PSrE signing endpoint (e.g. BSrE `/api/sign/pdf` or REST gateway) and returns signed PDF buffer.
     */
    async signPdfViaPsre(pdfBuffer, {
        nik = '',
        signerPassphrase = '',
        reason = '',
        location = 'Indonesia',
        visualRect = null,
        pageNumber = 1
    } = {}) {
        if (!this.isConfigured()) {
            throw new Error(`Provider PSrE "${this.provider.provider_name}" belum dikonfigurasi. Lengkapi API Endpoint & kredensial resmi PSrE terlebih dahulu.`);
        }

        const { baseUrl, passphrase: defaultPassphrase } = this.getCredentials();
        const cfg = safeParseJson(this.provider.config_json);
        const signPath = cfg.signPdfPath || (this.code === 'bsre' ? '/api/sign/pdf' : '/api/v1/sign/pdf');
        const effectivePass = signerPassphrase || defaultPassphrase;

        if (this.code === 'bsre' && (!nik || !effectivePass)) {
            throw new Error('Penandatanganan BSrE membutuhkan NIK penandatangan terdaftar dan Passphrase TTE.');
        }

        const fd = new FormData();
        fd.append('file', pdfBuffer, { filename: 'document.pdf', contentType: 'application/pdf' });
        if (nik) fd.append('nik', String(nik));
        if (effectivePass) fd.append('passphrase', String(effectivePass));
        fd.append('tampilan', Array.isArray(visualRect) ? 'visible' : 'invisible');
        if (Array.isArray(visualRect) && visualRect.length === 4) {
            fd.append('page', String(pageNumber || 1));
            fd.append('xAxis', String(Math.round(visualRect[0])));
            fd.append('yAxis', String(Math.round(visualRect[1])));
            fd.append('width', String(Math.round(visualRect[2] - visualRect[0])));
            fd.append('height', String(Math.round(visualRect[3] - visualRect[1])));
        }
        if (reason) fd.append('reason', reason);
        if (location) fd.append('location', location);

        const res = await axios.post(`${baseUrl}${signPath}`, fd, {
            headers: {
                ...this.buildAuthHeaders(),
                ...fd.getHeaders()
            },
            responseType: 'arraybuffer',
            timeout: 30000,
            maxContentLength: 50 * 1024 * 1024
        });

        const outBuf = Buffer.from(res.data);
        if (!outBuf.subarray(0, 16).toString('latin1').includes('%PDF-')) {
            throw new Error('Respons dari gateway PSrE bukan dokumen PDF bertanda tangan yang valid.');
        }
        return outBuf;
    }
}

function safeParseJson(str) {
    if (!str) return {};
    try { return JSON.parse(str) || {}; } catch (_) { return {}; }
}

function createProviderAdapter(providerRow) {
    if (!providerRow || providerRow.provider_code === 'local_pkcs12' || providerRow.provider_type === 'local_keystore') {
        return new LocalPkcs12Provider(providerRow || { provider_code: 'local_pkcs12' });
    }
    return new ExternalPsreRestProvider(providerRow);
}

/**
 * Saves a PKCS#12 buffer encrypted with AES-256-GCM in `data/certs/` and returns metadata.
 */
function storeEncryptedPkcs12(p12Buffer, passphrase = '', filenamePrefix = 'signer') {
    const extracted = extractIdentityFromPkcs12(p12Buffer, passphrase);
    fs.mkdirSync(CERT_STORAGE_DIR, { recursive: true });
    const encBuf = encryptKeystoreBuffer(p12Buffer);
    const safeName = `${filenamePrefix}-${extracted.signerCertInfo.fingerprintSha256.slice(0, 16).toLowerCase()}.p12.enc`;
    const absPath = path.join(CERT_STORAGE_DIR, safeName);
    fs.writeFileSync(absPath, encBuf, { mode: 0o600 });
    const relPath = path.relative(path.join(__dirname, '..', '..'), absPath).replace(/\\/g, '/');

    return {
        relPath,
        signerCertInfo: extracted.signerCertInfo,
        chainCertInfos: extracted.chainCertInfos
    };
}

module.exports = {
    CERT_STORAGE_DIR,
    generateLocalTestingPkcs12,
    LocalPkcs12Provider,
    ExternalPsreRestProvider,
    createProviderAdapter,
    storeEncryptedPkcs12,
    getSecretOrEnv
};
