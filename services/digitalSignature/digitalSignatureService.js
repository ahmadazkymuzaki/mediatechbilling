/**
 * Enterprise Digital Signature Orchestrator Service — MediaTech Billing
 *
 * Unifies:
 *  - Certificate & Trusted CA Inventory (encrypted PKCS#12 keystores + Root/PSrE CA trust store)
 *  - PSrE Provider Abstraction (BSrE, Peruri, PrivyID, VIDA, Tilaka, Custom HSM, Local X.509)
 *  - RFC 3161 Trusted Timestamping (TSA)
 *  - ETSI EN 319 142-1 PAdES Baseline B-B, B-T, B-LT (/DSS + OCSP/CRL + /VRI), and B-LTA (/DocTimeStamp)
 *  - Mandatory post-sign cryptographic verification (never stores invalid output as valid!)
 *  - Tamper-evident SHA-256 hash-chained audit logging
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const billingManager = require('../../config/billing');
const secretManager = require('../../config/secretManager');
const { getSetting, updateSetting } = require('../../config/settingsManager');
const logger = require('../../config/logger');
const { runDigitalSignatureMigration } = require('../../migrations/digital_signature_schema');
const { inspectX509Certificate } = require('./asn1Utils');
const localPki = require('./localPkiManager');
const { buildPadesCmsSignature } = require('./cadesEngine');
const { requestTrustedTimestamp } = require('./tsaClient');
const {
    completeCertificateChainViaAia,
    checkCertificateRevocation,
    validateCertificateChain,
    collectCompleteLtvMaterial
} = require('./revocationService');
const {
    inspectAndValidatePdf,
    signPdfIncrementally,
    appendDssLtvRevision,
    appendDocumentTimestampRevision
} = require('./pdfIncrementalEngine');
const { verifyPdfSignatures } = require('./pdfVerifierService');
const {
    CERT_STORAGE_DIR,
    generateLocalTestingPkcs12,
    createProviderAdapter,
    storeEncryptedPkcs12,
    getSecretOrEnv
} = require('./psreProviderRegistry');

const STORAGE_ROOT = path.join(__dirname, '..', '..', 'private_uploads', 'digital-signatures');
const ORIGINALS_DIR = path.join(STORAGE_ROOT, 'originals');
const SIGNED_DIR = path.join(STORAGE_ROOT, 'signed');

const dbGet = (sql, params = []) => new Promise((resolve, reject) => {
    billingManager.db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
});
const dbAll = (sql, params = []) => new Promise((resolve, reject) => {
    billingManager.db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
});
const dbRun = (sql, params = []) => new Promise((resolve, reject) => {
    billingManager.db.run(sql, params, function (err) {
        if (err) return reject(err);
        resolve(this);
    });
});

let initPromise = null;

function generateVerifyCode16() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(16);
    let out = '';
    for (let i = 0; i < 16; i++) out += alphabet[bytes[i] % alphabet.length];
    return out;
}

async function ensureReady() {
    if (!initPromise) {
        initPromise = (async () => {
            fs.mkdirSync(ORIGINALS_DIR, { recursive: true });
            fs.mkdirSync(SIGNED_DIR, { recursive: true });
            fs.mkdirSync(CERT_STORAGE_DIR, { recursive: true });
            await runDigitalSignatureMigration();
            await ensureBootstrapSignerCertificate();
            localPki.startCrlAutoRefreshScheduler(getRevokedLocalCertificateSerials);
        })().catch((err) => {
            initPromise = null;
            throw err;
        });
    }
    return initPromise;
}

/**
 * Ensures at least one signer certificate exists in `digital_signature_certificates`
 * (migrating existing `data/certs/pdf-signing.p12` if present, or creating a clearly-marked local testing keystore).
 */
async function ensureBootstrapSignerCertificate() {
    const existingDefault = await dbGet(`SELECT * FROM digital_signature_certificates WHERE cert_role = 'signer' AND is_active = 1 AND is_default = 1 LIMIT 1`)
        || await dbGet(`SELECT * FROM digital_signature_certificates WHERE cert_role = 'signer' AND is_active = 1 ORDER BY id DESC LIMIT 1`);

    // Preserve any active non-self-signed certificate (either an external/PSrE .p12/.pfx or an already-provisioned Local 3-Tier PKI)
    if (existingDefault && !existingDefault.is_self_signed) {
        if (!localPki.loadLocalPkiHierarchy() && !existingDefault.is_psre_issued) {
            // External corporate/custom CA cert is already active; do not touch it.
        }
        return;
    }

    // Either no active signer exists OR the active default is a legacy 1-tier self-signed cert (which lacks an Issuing CA + CRL/OCSP for LTV).
    // Provision a standards-compliant Local 3-Tier PKI (Root CA -> Issuing CA G1 -> Signer + Delegated OCSP Responders) without adding Root CA to the verified PSrE Trust Store!
    const companyName = String(
        (existingDefault && existingDefault.common_name) ||
        getSetting('company_header', 'MEDIATECH DIGITAL') ||
        'MEDIATECH DIGITAL'
    ).trim();
    const orgName = String(
        (existingDefault && existingDefault.organization) ||
        companyName
    ).trim();

    const gen = localPki.generateAndPersistLocalPkiHierarchy({
        commonName: companyName,
        organization: orgName
    });

    const stored = storeEncryptedPkcs12(gen.p12Buffer, gen.p12Passphrase, 'local-3tier-signer');
    if (gen.p12Passphrase && secretManager.updateManagedSecret) {
        try { secretManager.updateManagedSecret('digital_signature.keystore_passphrase', gen.p12Passphrase); } catch (_) {}
    }

    if (existingDefault && existingDefault.is_self_signed) {
        await dbRun(`UPDATE digital_signature_certificates SET is_default = 0 WHERE cert_role = 'signer'`);
    }

    const info = stored.signerCertInfo;
    const chainPem = stored.chainCertInfos.map((c) => c.pem).join('\n');
    await dbRun(
        `INSERT OR IGNORE INTO digital_signature_certificates (
            provider_code, cert_role, label, common_name, signer_email, signer_title,
            organization, organizational_unit, country, subject_dn, issuer_dn, serial_number,
            fingerprint_sha256, fingerprint_sha1, key_algorithm, key_size, not_before, not_after,
            is_self_signed, is_trusted_ca, is_psre_issued, ocsp_url, crl_url, ca_issuers_url,
            pem_cert, chain_pem, encrypted_keystore_path, is_active, is_default, created_by
        ) VALUES (?, 'signer', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?, 1, 1, 'system')`,
        [
            'local_pkcs12',
            `${info.commonName} (Local 3-Tier PKI — Non-PSrE)`,
            info.commonName,
            info.email,
            info.title,
            info.organization || orgName,
            info.organizationalUnit,
            info.country || 'ID',
            info.subjectDn,
            info.issuerDn,
            info.serialNumber,
            info.fingerprintSha256,
            info.fingerprintSha1,
            info.keyAlgorithm,
            info.keySize,
            info.notBefore,
            info.notAfter,
            info.ocspUrls[0] || null,
            info.crlUrls[0] || null,
            info.caIssuersUrls[0] || null,
            info.pem,
            chainPem || null,
            stored.relPath
        ]
    );
}

/**
 * Tamper-evident hash-chained audit logger.
 */
async function appendAuditLog({
    action,
    documentId = null,
    certificateId = null,
    providerCode = null,
    actorId = 'system',
    actorUsername = 'system',
    actorRole = 'Admin',
    ipAddress = '',
    userAgent = '',
    status = 'SUCCESS',
    summary,
    metadata = null
}) {
    await ensureReady();
    const prev = await dbGet('SELECT entry_hash FROM digital_signature_audit_logs ORDER BY id DESC LIMIT 1');
    const prevHash = (prev && prev.entry_hash) || 'GENESIS_MEDIATECH_DSIG_0000000000000000';
    const metaStr = metadata ? JSON.stringify(metadata) : null;
    const timestampSeed = new Date().toISOString();
    const payload = [prevHash, action, documentId || '', certificateId || '', providerCode || '', actorUsername, status, summary, metaStr || '', timestampSeed].join('|');
    const entryHash = crypto.createHash('sha256').update(payload).digest('hex').toUpperCase();

    await dbRun(
        `INSERT INTO digital_signature_audit_logs
         (action, document_id, certificate_id, provider_code, actor_id, actor_username, actor_role, ip_address, user_agent, status, summary, metadata_json, prev_hash, entry_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [action, documentId, certificateId, providerCode, String(actorId || ''), String(actorUsername || ''), actorRole, ipAddress, userAgent, status, summary, metaStr, prevHash, entryHash]
    );
}

async function getTrustedCaPems() {
    await ensureReady();
    const rows = await dbAll(`SELECT pem_cert FROM digital_signature_certificates WHERE is_trusted_ca = 1 AND is_active = 1`);
    return rows.map((r) => r.pem_cert).filter(Boolean);
}

async function getDefaultProvider() {
    await ensureReady();
    let row = await dbGet(`SELECT * FROM digital_signature_providers WHERE is_default = 1 LIMIT 1`);
    if (!row) row = await dbGet(`SELECT * FROM digital_signature_providers WHERE provider_code = 'local_pkcs12' LIMIT 1`);
    return row;
}

async function getDefaultSignerCertificate() {
    await ensureReady();
    let cert = await dbGet(`SELECT * FROM digital_signature_certificates WHERE cert_role = 'signer' AND is_active = 1 AND is_default = 1 LIMIT 1`);
    if (!cert) cert = await dbGet(`SELECT * FROM digital_signature_certificates WHERE cert_role = 'signer' AND is_active = 1 ORDER BY id DESC LIMIT 1`);
    return cert;
}

/**
 * Sanitizes certificate row for safe frontend/API exposure (never leaks filesystem keystore path).
 */
function sanitizeCertificateRow(row) {
    if (!row) return null;
    const now = Date.now();
    const expMs = new Date(row.not_after).getTime();
    const startMs = new Date(row.not_before).getTime();
    let computedStatus = 'ACTIVE';
    if (!row.is_active) computedStatus = 'DISABLED';
    else if (row.revocation_status === 'REVOKED') computedStatus = 'REVOKED';
    else if (now > expMs) computedStatus = 'EXPIRED';
    else if (now < startMs) computedStatus = 'NOT_YET_VALID';

    return {
        id: row.id,
        providerCode: row.provider_code,
        certRole: row.cert_role,
        label: row.label,
        commonName: row.common_name,
        email: row.signer_email,
        title: row.signer_title,
        organization: row.organization,
        organizationalUnit: row.organizational_unit,
        country: row.country,
        subjectDn: row.subject_dn,
        issuerDn: row.issuer_dn,
        serialNumber: row.serial_number,
        fingerprintSha256: row.fingerprint_sha256,
        fingerprintSha1: row.fingerprint_sha1,
        keyAlgorithm: row.key_algorithm,
        keySize: row.key_size,
        notBefore: row.not_before,
        notAfter: row.not_after,
        isSelfSigned: Boolean(row.is_self_signed),
        isTrustedCa: Boolean(row.is_trusted_ca),
        isPsreIssued: Boolean(row.is_psre_issued),
        ocspUrl: row.ocsp_url,
        crlUrl: row.crl_url,
        caIssuersUrl: row.ca_issuers_url,
        revocationStatus: row.revocation_status,
        isDefault: Boolean(row.is_default),
        isActive: Boolean(row.is_active),
        status: computedStatus,
        createdAt: row.created_at
    };
}

async function listCertificates({ role = null } = {}) {
    await ensureReady();
    const rows = role
        ? await dbAll(`SELECT * FROM digital_signature_certificates WHERE cert_role = ? ORDER BY is_default DESC, id DESC`, [role])
        : await dbAll(`SELECT * FROM digital_signature_certificates ORDER BY cert_role ASC, is_default DESC, id DESC`);
    return rows.map(sanitizeCertificateRow);
}

async function importPkcs12Signer({
    p12Buffer,
    passphrase = '',
    label = '',
    signerTitle = '',
    setAsDefault = true,
    trustBundledCa = false,
    actor = {}
}) {
    await ensureReady();
    const stored = storeEncryptedPkcs12(p12Buffer, passphrase, 'imported-signer');
    const info = stored.signerCertInfo;

    if (passphrase && setAsDefault && secretManager.updateManagedSecret) {
        secretManager.updateManagedSecret('digital_signature.keystore_passphrase', passphrase);
    }

    if (setAsDefault) {
        await dbRun(`UPDATE digital_signature_certificates SET is_default = 0 WHERE cert_role = 'signer'`);
    }

    const chainPem = stored.chainCertInfos.map((c) => c.pem).join('\n');
    const finalLabel = label || (info.isSelfSigned ? `${info.commonName} (Self-Signed)` : `${info.commonName} (${info.issuerCommonName})`);

    await dbRun(
        `INSERT INTO digital_signature_certificates (
            provider_code, cert_role, label, common_name, signer_email, signer_title,
            organization, organizational_unit, country, subject_dn, issuer_dn, serial_number,
            fingerprint_sha256, fingerprint_sha1, key_algorithm, key_size, not_before, not_after,
            is_self_signed, is_trusted_ca, is_psre_issued, ocsp_url, crl_url, ca_issuers_url,
            pem_cert, chain_pem, encrypted_keystore_path, is_active, is_default, created_by
        ) VALUES ('local_pkcs12', 'signer', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(fingerprint_sha256) DO UPDATE SET
            label = excluded.label,
            signer_title = COALESCE(NULLIF(excluded.signer_title, ''), digital_signature_certificates.signer_title),
            chain_pem = COALESCE(excluded.chain_pem, digital_signature_certificates.chain_pem),
            encrypted_keystore_path = excluded.encrypted_keystore_path,
            is_active = 1,
            is_default = excluded.is_default,
            updated_at = datetime('now', '+7 hours')`,
        [
            finalLabel,
            info.commonName,
            info.email,
            signerTitle || info.title || '',
            info.organization,
            info.organizationalUnit,
            info.country || 'ID',
            info.subjectDn,
            info.issuerDn,
            info.serialNumber,
            info.fingerprintSha256,
            info.fingerprintSha1,
            info.keyAlgorithm,
            info.keySize,
            info.notBefore,
            info.notAfter,
            info.isSelfSigned ? 1 : 0,
            info.isPsreIssued ? 1 : 0,
            info.ocspUrls[0] || null,
            info.crlUrls[0] || null,
            info.caIssuersUrls[0] || null,
            info.pem,
            chainPem || null,
            stored.relPath,
            setAsDefault ? 1 : 0,
            actor.username || 'admin'
        ]
    );

    // Optionally register bundled CA certificates into Trust Store ONLY when explicitly authorized by Admin
    if (trustBundledCa && stored.chainCertInfos.length > 0) {
        for (const caInfo of stored.chainCertInfos) {
            if (caInfo.isCa) {
                await importTrustedCaCertificate({
                    pemOrDerBuffer: caInfo.der,
                    label: `${caInfo.commonName} (Bundled CA)`,
                    certRole: caInfo.isSelfSigned ? 'root_ca' : 'intermediate_ca',
                    actor
                });
            }
        }
    }

    const row = await dbGet(`SELECT * FROM digital_signature_certificates WHERE fingerprint_sha256 = ?`, [info.fingerprintSha256]);
    await appendAuditLog({
        action: 'IMPORT_PKCS12_SIGNER',
        certificateId: row ? row.id : null,
        providerCode: 'local_pkcs12',
        actorId: actor.id,
        actorUsername: actor.username || 'admin',
        ipAddress: actor.ip || '',
        summary: `Mengimpor sertifikat penandatangan X.509 "${info.commonName}" (SHA-256: ${info.fingerprintSha256.slice(0, 16)}...)`,
        metadata: { commonName: info.commonName, issuer: info.issuerCommonName, isSelfSigned: info.isSelfSigned, notAfter: info.notAfter }
    });

    return sanitizeCertificateRow(row);
}

async function importTrustedCaCertificate({
    pemOrDerBuffer,
    label = '',
    certRole = 'root_ca',
    actor = {}
}) {
    await ensureReady();
    const info = inspectX509Certificate(pemOrDerBuffer);
    if (!info.isCa) {
        throw new Error('Sertifikat yang diunggah bukan sertifikat Otoritas Sertifikasi (BasicConstraints CA=false).');
    }

    const role = ['root_ca', 'intermediate_ca', 'tsa_ca'].includes(certRole)
        ? certRole
        : (info.isSelfSigned ? 'root_ca' : 'intermediate_ca');

    await dbRun(
        `INSERT INTO digital_signature_certificates (
            provider_code, cert_role, label, common_name, organization, organizational_unit, country,
            subject_dn, issuer_dn, serial_number, fingerprint_sha256, fingerprint_sha1,
            key_algorithm, key_size, not_before, not_after, is_self_signed, is_trusted_ca, is_psre_issued,
            ocsp_url, crl_url, ca_issuers_url, pem_cert, is_active, is_default, created_by
        ) VALUES ('trust_store', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 1, 0, ?)
        ON CONFLICT(fingerprint_sha256) DO UPDATE SET
            cert_role = excluded.cert_role,
            label = excluded.label,
            is_trusted_ca = 1,
            is_active = 1,
            updated_at = datetime('now', '+7 hours')`,
        [
            role,
            label || `${info.commonName} (${role.toUpperCase()})`,
            info.commonName,
            info.organization,
            info.organizationalUnit,
            info.country,
            info.subjectDn,
            info.issuerDn,
            info.serialNumber,
            info.fingerprintSha256,
            info.fingerprintSha1,
            info.keyAlgorithm,
            info.keySize,
            info.notBefore,
            info.notAfter,
            info.isSelfSigned ? 1 : 0,
            info.isPsreIssued ? 1 : 0,
            info.ocspUrls[0] || null,
            info.crlUrls[0] || null,
            info.caIssuersUrls[0] || null,
            info.pem,
            actor.username || 'admin'
        ]
    );

    const row = await dbGet(`SELECT * FROM digital_signature_certificates WHERE fingerprint_sha256 = ?`, [info.fingerprintSha256]);
    await appendAuditLog({
        action: 'IMPORT_TRUSTED_CA',
        certificateId: row ? row.id : null,
        actorId: actor.id,
        actorUsername: actor.username || 'admin',
        ipAddress: actor.ip || '',
        summary: `Menambahkan sertifikat CA tepercaya "${info.commonName}" (${role})`,
        metadata: { fingerprintSha256: info.fingerprintSha256, role }
    });

    return sanitizeCertificateRow(row);
}

/**
 * Evaluates what PAdES levels are realistically supported right now based on active certificate, chain, OCSP/CRL, and TSA!
 */
async function getCapabilitiesMatrix() {
    await ensureReady();
    const provider = await getDefaultProvider();
    const certRow = await getDefaultSignerCertificate();
    const trustedCaPems = await getTrustedCaPems();

    const hasCert = Boolean(certRow);
    const isSelfSigned = certRow ? Boolean(certRow.is_self_signed) : true;
    const hasTsaConfigured = Boolean(provider && provider.tsa_url && /^https?:\/\//i.test(provider.tsa_url));

    let chainTrusted = false;
    let isManagedLocal3Tier = false;
    let hasRevocationEndpoints = false;
    if (certRow && !isSelfSigned) {
        const leafInfo = inspectX509Certificate(certRow.pem_cert);
        const interInfos = parsePemBundle(certRow.chain_pem);
        const chainEval = validateCertificateChain(leafInfo, interInfos, { trustedCaPems, allowSystemRootCas: true });
        chainTrusted = chainEval.trusted;
        isManagedLocal3Tier = localPki.isCertificateManagedByLocalPki(leafInfo);
        hasRevocationEndpoints = Boolean(
            isManagedLocal3Tier ||
            provider.ocsp_override_url ||
            provider.crl_override_url ||
            leafInfo.ocspUrls.length > 0 ||
            leafInfo.crlUrls.length > 0
        );
    }

    const canSatisfyLtv = Boolean(hasCert && hasTsaConfigured && !isSelfSigned && (isManagedLocal3Tier || (chainTrusted && hasRevocationEndpoints)));

    return {
        provider: provider ? provider.provider_code : 'local_pkcs12',
        providerName: provider ? provider.provider_name : 'Local PKCS#12',
        activeCertificate: sanitizeCertificateRow(certRow),
        localPki: localPki.getLocalPkiStatusSummary(),
        tsaUrl: provider ? provider.tsa_url : null,
        levels: {
            'B-B': {
                supported: hasCert,
                reason: hasCert ? 'Didukung penuh (CAdES-BES + ESSCertIDv2 / ETSI.CAdES.detached).' : 'Sertifikat penandatangan belum tersedia.'
            },
            'B-T': {
                supported: hasCert && hasTsaConfigured,
                reason: !hasTsaConfigured
                    ? 'Membutuhkan endpoint RFC 3161 TSA aktif.'
                    : 'Didukung (RFC 3161 Signature Timestamp dari TSA).'
            },
            'B-LT': {
                supported: canSatisfyLtv,
                reason: !hasTsaConfigured
                    ? 'Membutuhkan endpoint RFC 3161 TSA aktif.'
                    : (isSelfSigned
                        ? 'Sertifikat Self-Signed tidak memiliki Issuing CA & bukti revokasi OCSP/CRL; gunakan Local 3-Tier PKI atau sertifikat PSrE.'
                        : (isManagedLocal3Tier
                            ? 'Didukung penuh (/DSS + Local 3-Tier PKI OCSP/CRL + TSA OCSP/CRL + /VRI — LTV Hijau di verifyPDF Komdigi; Identitas tetap Non-PSrE).'
                            : (!chainTrusted
                                ? 'Rantai sertifikat belum lengkap / Root CA belum ditambahkan ke Trust Store.'
                                : (!hasRevocationEndpoints ? 'Sertifikat tidak memiliki endpoint OCSP atau CRL.' : 'Didukung penuh (/DSS + Certificate Chain + OCSP/CRL + /VRI).'))))
            },
            'B-LTA': {
                supported: canSatisfyLtv,
                reason: !hasTsaConfigured
                    ? 'Membutuhkan endpoint RFC 3161 TSA aktif.'
                    : (!canSatisfyLtv
                        ? 'Membutuhkan persyaratan PAdES B-LT terlebih dahulu.'
                        : 'Didukung penuh (PAdES B-LT + Incremental /DocTimeStamp ETSI.RFC3161).')
            }
        }
    };
}

function parsePemBundle(pemText) {
    if (!pemText) return [];
    const blocks = String(pemText).match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
    const out = [];
    for (const b of blocks) {
        try { out.push(inspectX509Certificate(b)); } catch (_) {}
    }
    return out;
}

/**
 * Tests live connectivity to the selected PSrE/Keystore provider AND the RFC 3161 TSA server.
 */
async function testProviderAndTsaConnection(providerCode, actor = {}) {
    await ensureReady();
    const provider = await dbGet(`SELECT * FROM digital_signature_providers WHERE provider_code = ?`, [providerCode]);
    if (!provider) throw new Error('Provider tidak ditemukan.');

    const adapter = createProviderAdapter(provider);
    const certRow = await getDefaultSignerCertificate();
    const provCheck = await adapter.testConnection(certRow);

    let tsaCheck = { ok: false, status: 'TSA_UNAVAILABLE', reason: 'Endpoint TSA belum diisi.' };
    if (provider.tsa_url && /^https?:\/\//i.test(provider.tsa_url)) {
        const tsaPass = getSecretOrEnv('digital_signature.tsa_password', 'TSA_AUTH_PASSWORD');
        const trustedCaPems = await getTrustedCaPems();
        const probeRes = await requestTrustedTimestamp(Buffer.from('MediaTech-TSA-HealthCheck-' + Date.now()), {
            tsaUrl: provider.tsa_url,
            username: provider.tsa_username || '',
            password: tsaPass,
            timeoutMs: 10000,
            extraTrustedCaPems: trustedCaPems
        });
        tsaCheck = probeRes.ok
            ? {
                ok: true,
                status: 'TSA_ACTIVE',
                genTime: probeRes.genTime,
                tsaIssuer: probeRes.tsaCommonName,
                chainTrusted: probeRes.chainTrusted,
                message: `TSA aktif (${probeRes.tsaCommonName}, Waktu: ${probeRes.genTime}).`
            }
            : {
                ok: false,
                status: 'TSA_UNAVAILABLE',
                reason: probeRes.reason
            };
    }

    await dbRun(
        `UPDATE digital_signature_providers
         SET connection_status = ?, tsa_status = ?, last_checked_at = datetime('now', '+7 hours'), last_error = ?, updated_at = datetime('now', '+7 hours')
         WHERE provider_code = ?`,
        [
            provCheck.status,
            tsaCheck.status,
            provCheck.connected ? (tsaCheck.ok ? null : tsaCheck.reason) : provCheck.message,
            providerCode
        ]
    );

    await appendAuditLog({
        action: 'TEST_CONNECTION',
        providerCode,
        actorId: actor.id,
        actorUsername: actor.username || 'admin',
        ipAddress: actor.ip || '',
        status: provCheck.connected ? 'SUCCESS' : 'WARNING',
        summary: `Test koneksi ${provider.provider_name}: ${provCheck.status}, TSA: ${tsaCheck.status}`,
        metadata: { providerCheck: provCheck, tsaCheck }
    });

    return { providerCheck: provCheck, tsaCheck };
}

/**
 * Core Enterprise PDF Signing Pipeline (PAdES B-B -> B-T -> B-LT -> B-LTA + Post-Sign Verification + Persistence)
 */
async function signPdfDocument(pdfBuffer, {
    docType = 'uploaded_pdf',
    docTitle = 'Dokumen PDF',
    docNumber = '',
    originalFilename = 'document.pdf',
    customerId = null,
    invoiceId = null,
    registrationArchiveId = null,
    providerCode = null,
    certificateId = null,
    keystorePassphrase = null,
    psreNik = '',
    psrePassphrase = '',
    requestedPadesLevel = null, // 'B-B' | 'B-T' | 'B-LT' | 'B-LTA'
    enableTsa = true,
    enableLtv = true,
    reason = '',
    location = '',
    contactInfo = '',
    notes = '',
    visualPage = 1,
    visualRect = null, // [x1, y1, x2, y2] or null
    consentConfirmed = false,
    authMethod = 'admin_session',
    actor = {},
    persistFiles = true
} = {}) {
    await ensureReady();

    const provider = providerCode
        ? await dbGet(`SELECT * FROM digital_signature_providers WHERE provider_code = ?`, [providerCode])
        : await getDefaultProvider();
    if (!provider) throw new Error('Provider Digital Signature tidak ditemukan.');

    const maxBytes = Math.max(1, Number(provider.max_pdf_size_mb || 25)) * 1024 * 1024;
    const pdfMeta = await inspectAndValidatePdf(pdfBuffer, {
        maxSizeBytes: maxBytes,
        rejectDangerousActions: docType === 'uploaded_pdf'
    });

    const targetLevel = (requestedPadesLevel || provider.default_pades_level || 'B-LT').toUpperCase();
    const wantTsa = enableTsa !== false && ['B-T', 'B-LT', 'B-LTA'].includes(targetLevel);
    const wantLtv = enableLtv !== false && ['B-LT', 'B-LTA'].includes(targetLevel);
    const wantDocTs = wantTsa && wantLtv && targetLevel === 'B-LTA';

    const effectiveReason = reason || provider.default_reason || 'Dokumen Resmi MediaTech Digital';
    const effectiveLocation = location || provider.default_location || 'Indonesia';
    const trustedCaPems = await getTrustedCaPems();
    const signingDate = new Date();

    let workingSignedBuffer = null;
    let certInfo = null;
    let certRow = null;
    let sigByteRange = [0, 0, 0, 0];
    let sigFieldName = 'Signature1';
    let sigTsaResult = null;
    let docTsaResult = null;
    let dssAdded = false;
    let sigAlgLabel = 'RSA-SHA256';
    let chainStatusLabel = 'UNTRUSTED';
    let revocationStatusLabel = 'UNKNOWN';

    const adapter = createProviderAdapter(provider);

    if (provider.provider_code === 'local_pkcs12' || provider.provider_type === 'local_keystore') {
        certRow = certificateId
            ? await dbGet(`SELECT * FROM digital_signature_certificates WHERE id = ? AND cert_role = 'signer' AND is_active = 1`, [certificateId])
            : await getDefaultSignerCertificate();
        if (!certRow) {
            throw new Error('Tidak ada sertifikat penandatangan X.509 yang aktif.');
        }

        const identity = adapter.loadSignerIdentity(certRow, keystorePassphrase);
        certInfo = identity.signerCertInfo;

        // Enforce certificate validity before signing!
        const nowMs = signingDate.getTime();
        if (nowMs > new Date(certInfo.notAfter).getTime()) {
            throw new Error(`Sertifikat penandatangan "${certInfo.commonName}" telah kedaluwarsa pada ${certInfo.notAfter}.`);
        }
        if (nowMs < new Date(certInfo.notBefore).getTime()) {
            throw new Error(`Sertifikat penandatangan "${certInfo.commonName}" belum memasuki masa berlaku (${certInfo.notBefore}).`);
        }

        // Complete chain via bundled PEMs + Trust Store + AIA caIssuers
        const extraChainInfos = [
            ...identity.chainCertInfos,
            ...parsePemBundle(certRow.chain_pem),
            ...parsePemBundle(trustedCaPems.join('\n'))
        ];
        const fullChain = await completeCertificateChainViaAia(certInfo, extraChainInfos);
        const chainEval = validateCertificateChain(certInfo, fullChain.slice(1), {
            trustedCaPems,
            allowSystemRootCas: true,
            referenceDate: signingDate
        });
        chainStatusLabel = chainEval.trusted ? 'VALID' : (certInfo.isSelfSigned ? 'SELF_SIGNED' : 'UNTRUSTED');

        // Pre-sign revocation check & chain resolution
        const isManagedLocalPki = localPki.isCertificateManagedByLocalPki(certInfo);
        const collectedOcsps = [];
        const collectedCrls = [];
        const collectedDssCerts = fullChain.map((c) => c.der);

        if (certRow.revocation_status === 'REVOKED') {
            throw new Error(`Penandatanganan dibatalkan: Sertifikat "${certInfo.commonName}" berstatus DICABUT (REVOKED)!`);
        }

        if (!isManagedLocalPki && !certInfo.isSelfSigned && fullChain.length >= 2) {
            const rev = await checkCertificateRevocation(certInfo, fullChain[1], {
                ocspOverrideUrl: provider.ocsp_override_url || certRow.ocsp_url || '',
                crlOverrideUrl: provider.crl_override_url || certRow.crl_url || ''
            });
            revocationStatusLabel = rev.status;
            if (rev.status === 'REVOKED') {
                await dbRun(`UPDATE digital_signature_certificates SET revocation_status = 'REVOKED', revocation_checked_at = datetime('now', '+7 hours') WHERE id = ?`, [certRow.id]);
                throw new Error(`Penandatanganan dibatalkan: Sertifikat "${certInfo.commonName}" berstatus DICABUT (REVOKED) oleh CA!`);
            }
        } else if (isManagedLocalPki) {
            revocationStatusLabel = 'GOOD';
        }

        const tsaPassword = getSecretOrEnv('digital_signature.tsa_password', 'TSA_AUTH_PASSWORD');
        const tsaConfig = (wantTsa && provider.tsa_url)
            ? {
                enabled: true,
                tsaUrl: provider.tsa_url,
                username: provider.tsa_username || '',
                password: tsaPassword,
                timeoutMs: 12000
            }
            : { enabled: false };

        // Step A: PAdES B-B / B-T Incremental Detached Signature
        const signRes = await signPdfIncrementally(
            pdfBuffer,
            {
                subFilter: 'ETSI.CAdES.detached',
                sigType: 'Sig',
                signerName: certInfo.commonName,
                signerTitle: certRow.signer_title || certInfo.title || '',
                signerOrg: certInfo.organization || getSetting('company_header', 'MediaTech Digital'),
                reason: effectiveReason,
                location: effectiveLocation,
                contactInfo: contactInfo || certInfo.email || '-',
                docNumber,
                signingDate,
                pageNumber: visualPage,
                visualRect,
                placeholderHexLength: 65536
            },
            async (signedSlicesBuffer) => {
                return buildPadesCmsSignature({
                    contentBuffer: signedSlicesBuffer,
                    privateKey: identity.privateKey,
                    signerCertDer: certInfo.der,
                    chainCertsDer: fullChain.slice(1).map((c) => c.der),
                    tsaConfig,
                    extraTrustedCaPems: trustedCaPems
                });
            }
        );

        workingSignedBuffer = signRes.signedPdfBuffer;
        sigByteRange = signRes.byteRange;
        sigFieldName = signRes.fieldName;
        sigAlgLabel = signRes.buildOut.signatureAlgorithm;
        sigTsaResult = signRes.buildOut.tsaResult;

        if (provider.require_tsa && wantTsa && (!sigTsaResult || !sigTsaResult.ok)) {
            throw new Error(`Kebijakan sistem mewajibkan Trusted Timestamp TSA, namun TSA gagal: ${(sigTsaResult && sigTsaResult.reason) || 'TSA tidak tersedia'}`);
        }

        // Collect complete post-timestamp LTV material (Certs + OCSP + CRL up to Self-Signed Root CA) for BOTH Signer chain AND TSA chain!
        if (wantLtv) {
            if (isManagedLocalPki) {
                const revokedItems = await getRevokedLocalCertificateSerials();
                const localBundle = localPki.generateFreshLocalPkiLtvBundle(certInfo.der, {
                    afterTimestampIso: sigTsaResult && sigTsaResult.ok ? sigTsaResult.genTime : signingDate.toISOString(),
                    revokedIssuingSerials: revokedItems
                });
                if (localBundle) {
                    collectedDssCerts.push(...localBundle.certsDer);
                    collectedOcsps.push(...localBundle.ocspsDer);
                    collectedCrls.push(...localBundle.crlsDer);
                }
                if (sigTsaResult && sigTsaResult.ok && Array.isArray(sigTsaResult.certsInfo)) {
                    const tsaLtvMat = await collectCompleteLtvMaterial(sigTsaResult.certsInfo, {
                        trustedCaPems,
                        includeSystemRoots: true
                    });
                    collectedDssCerts.push(...tsaLtvMat.certsDer);
                    collectedOcsps.push(...tsaLtvMat.ocspsDer);
                    collectedCrls.push(...tsaLtvMat.crlsDer);
                }
            } else {
                const allValidationCertCandidates = [...fullChain];
                if (sigTsaResult && sigTsaResult.ok && Array.isArray(sigTsaResult.certsInfo)) {
                    allValidationCertCandidates.push(...sigTsaResult.certsInfo);
                }
                const ltvMat = await collectCompleteLtvMaterial(allValidationCertCandidates, {
                    trustedCaPems,
                    includeSystemRoots: true,
                    ocspOverrideUrl: provider.ocsp_override_url || certRow.ocsp_url || '',
                    crlOverrideUrl: provider.crl_override_url || certRow.crl_url || ''
                });
                collectedDssCerts.push(...ltvMat.certsDer);
                collectedOcsps.push(...ltvMat.ocspsDer);
                collectedCrls.push(...ltvMat.crlsDer);
            }
        }

        // Step B: PAdES B-LT Incremental `/DSS` + `/VRI` Revision (keyed by exact SHA-1 of full /Contents + TSA token!)
        if (wantLtv && (collectedOcsps.length > 0 || collectedCrls.length > 0 || collectedDssCerts.length > 0)) {
            const dssRes = await appendDssLtvRevision(workingSignedBuffer, {
                certsDer: collectedDssCerts,
                ocspsDer: collectedOcsps,
                crlsDer: collectedCrls,
                rawContentsBuffer: signRes.rawContentsBuffer,
                signatureCmsDer: signRes.cmsDer,
                tsaTokenDer: (sigTsaResult && sigTsaResult.ok && sigTsaResult.tokenDer) ? sigTsaResult.tokenDer : null
            });
            workingSignedBuffer = dssRes.pdfBuffer;
            dssAdded = dssRes.dssEmbedded;
        }

        // Step C: PAdES B-LTA Incremental `/DocTimeStamp` (`/SubFilter /ETSI.RFC3161`) covering `/DSS`!
        if (wantDocTs && dssAdded && sigTsaResult && sigTsaResult.ok && tsaConfig.enabled) {
            try {
                const docTsOut = await appendDocumentTimestampRevision(workingSignedBuffer, (slicesBuf) =>
                    requestTrustedTimestamp(slicesBuf, {
                        tsaUrl: tsaConfig.tsaUrl,
                        username: tsaConfig.username,
                        password: tsaConfig.password,
                        timeoutMs: tsaConfig.timeoutMs,
                        extraTrustedCaPems: trustedCaPems
                    })
                );
                workingSignedBuffer = docTsOut.signedPdfBuffer;
                docTsaResult = docTsOut.buildOut.tsaResult;
            } catch (dtsErr) {
                logger.warn('[DIGITAL-SIGNATURE] PAdES B-LTA DocTimeStamp dilewati, mempertahankan B-LT: ' + dtsErr.message);
            }
        }
    } else {
        // External Komdigi PSrE Gateway Signing (BSrE / Peruri / PrivyID / VIDA / Tilaka / HSM)
        workingSignedBuffer = await adapter.signPdfViaPsre(pdfBuffer, {
            nik: psreNik,
            signerPassphrase: psrePassphrase,
            reason: effectiveReason,
            location: effectiveLocation,
            visualRect,
            pageNumber: visualPage
        });
    }

    // MANDATORY STEP: Independent Cryptographic Post-Sign Verification BEFORE declaring success or saving!
    const verification = await verifyPdfSignatures(workingSignedBuffer, {
        trustedCaPems,
        allowSystemRootCas: false, // Strict: only Trust Store / PSrE counts as verified Signer Identity!
        checkLiveRevocation: false
    });

    if (verification.summary.keaslianDokumen !== 'Valid' || verification.signatureCount === 0) {
        await appendAuditLog({
            action: 'SIGN_DOCUMENT_FAILED_VERIFICATION',
            providerCode: provider.provider_code,
            actorId: actor.id,
            actorUsername: actor.username || 'system',
            ipAddress: actor.ip || '',
            status: 'FAILED',
            summary: `Verifikasi kriptografis pasca-signing gagal untuk "${docTitle}": ${verification.summary.keutuhanDokumen}`,
            metadata: { summary: verification.summary }
        });
        throw new Error(`Verifikasi integritas kriptografis PDF hasil signing gagal: ${verification.summary.keutuhanDokumen}`);
    }

    const latestVerifiedSig = verification.signatures[verification.signatures.length - 1];
    const signedSha256 = verification.fileSha256;
    const docUid = crypto.randomUUID();
    const verifyCode = generateVerifyCode16();

    let origRelPath = null;
    let signedRelPath = null;
    const safeBase = String(originalFilename || 'document.pdf').replace(/\.pdf$/i, '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60) || 'document';
    const signedFilename = `${safeBase}_SIGNED_${verifyCode.slice(0, 8)}.pdf`;

    if (persistFiles) {
        const origAbs = path.join(ORIGINALS_DIR, `${docUid}_orig.pdf`);
        const signedAbs = path.join(SIGNED_DIR, `${docUid}_${signedFilename}`);
        fs.writeFileSync(origAbs, pdfBuffer, { flag: 'wx', mode: 0o600 });
        fs.writeFileSync(signedAbs, workingSignedBuffer, { flag: 'wx', mode: 0o600 });
        origRelPath = path.relative(path.join(__dirname, '..', '..'), origAbs).replace(/\\/g, '/');
        signedRelPath = path.relative(path.join(__dirname, '..', '..'), signedAbs).replace(/\\/g, '/');
    }

    // Persist Document, Signature Record, Timestamp Evidence, Validation Report & Audit Log
    const docInsert = await dbRun(
        `INSERT INTO digital_signature_documents (
            doc_uid, verify_code, doc_type, doc_number, doc_title, customer_id, invoice_id, registration_archive_id,
            original_filename, original_path, original_sha256, signed_filename, signed_path, signed_sha256,
            file_size, page_count, signature_count, requested_pades_level, actual_pades_level,
            ltv_supported, timestamp_status, identity_status, validation_status, notes,
            created_by_id, created_by_username
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            docUid,
            verifyCode,
            docType,
            docNumber || null,
            docTitle,
            customerId,
            invoiceId,
            registrationArchiveId,
            originalFilename,
            origRelPath,
            pdfMeta.sha256,
            signedFilename,
            signedRelPath,
            signedSha256,
            workingSignedBuffer.length,
            verification.pageCount,
            verification.signatureCount,
            targetLevel,
            latestVerifiedSig.padesLevel,
            latestVerifiedSig.ltvStatus === 'Valid' ? 1 : 0,
            latestVerifiedSig.timestampStatus,
            latestVerifiedSig.identityStatus,
            verification.summary.keaslianDokumen,
            notes || null,
            actor.id || null,
            actor.username || 'system'
        ]
    );
    const documentId = docInsert.lastID;

    const recInsert = await dbRun(
        `INSERT INTO digital_signature_records (
            document_id, signature_index, field_name, provider_code, certificate_id,
            cert_fingerprint_sha256, cert_serial_number, signer_name, signer_email, signer_title, signer_org,
            cert_subject_dn, cert_issuer_dn, reason, location, contact_info, sub_filter,
            signature_algorithm, hash_algorithm, byte_range_json, visual_rect_json, visual_page,
            claimed_signing_time, trusted_signing_time, actual_pades_level, chain_status, revocation_status,
            ltv_supported, dss_embedded, doc_timestamp_embedded, consent_confirmed, auth_method,
            actor_admin_id, actor_username, ip_address
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            documentId,
            latestVerifiedSig.index,
            sigFieldName,
            provider.provider_code,
            certRow ? certRow.id : null,
            latestVerifiedSig.certFingerprintSha256,
            latestVerifiedSig.certSerialNumber,
            latestVerifiedSig.signerName,
            latestVerifiedSig.signerEmail,
            latestVerifiedSig.signerTitle,
            latestVerifiedSig.signerOrg,
            latestVerifiedSig.certSubjectDn,
            latestVerifiedSig.certIssuerDn,
            effectiveReason,
            effectiveLocation,
            contactInfo || '-',
            latestVerifiedSig.subFilter,
            latestVerifiedSig.signatureAlgorithm || sigAlgLabel,
            latestVerifiedSig.hashAlgorithm,
            JSON.stringify(latestVerifiedSig.byteRange || sigByteRange),
            visualRect ? JSON.stringify(visualRect) : null,
            visualRect ? visualPage : null,
            signingDate.toISOString(),
            latestVerifiedSig.trustedTimestamp || null,
            latestVerifiedSig.padesLevel,
            latestVerifiedSig.chainStatus || chainStatusLabel,
            latestVerifiedSig.revocationStatus || revocationStatusLabel,
            latestVerifiedSig.ltvStatus === 'Valid' ? 1 : 0,
            dssAdded ? 1 : 0,
            docTsaResult && docTsaResult.ok ? 1 : 0,
            consentConfirmed ? 1 : 0,
            authMethod,
            actor.id || null,
            actor.username || 'system',
            actor.ip || ''
        ]
    );
    const recordId = recInsert.lastID;

    // Persist TSA Timestamp record (whether VALID, INVALID, or UNAVAILABLE so audit is 100% transparent!)
    if (wantTsa) {
        const tsStatus = sigTsaResult ? sigTsaResult.status : 'UNAVAILABLE';
        await dbRun(
            `INSERT INTO digital_signature_timestamps (
                document_id, record_id, ts_type, tsa_url, tsa_status, gen_time,
                tsa_subject, tsa_issuer, tsa_serial, tsa_cert_fingerprint, policy_oid,
                hash_algorithm, message_imprint_hex, nonce_hex, chain_trusted, token_der_base64, error_message
            ) VALUES (?, ?, 'SIGNATURE_TIMESTAMP', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                documentId,
                recordId,
                provider.tsa_url || null,
                tsStatus,
                sigTsaResult && sigTsaResult.genTime ? sigTsaResult.genTime : null,
                sigTsaResult && sigTsaResult.tsaSubject ? sigTsaResult.tsaSubject : null,
                sigTsaResult && sigTsaResult.tsaIssuer ? sigTsaResult.tsaIssuer : null,
                sigTsaResult && sigTsaResult.tsaSerial ? sigTsaResult.tsaSerial : null,
                sigTsaResult && sigTsaResult.tsaCertFingerprint ? sigTsaResult.tsaCertFingerprint : null,
                sigTsaResult && sigTsaResult.policyOid ? sigTsaResult.policyOid : null,
                (sigTsaResult && sigTsaResult.hashAlgorithm) || 'SHA-256',
                sigTsaResult && sigTsaResult.messageImprintHex ? sigTsaResult.messageImprintHex : null,
                sigTsaResult && sigTsaResult.nonceHex ? sigTsaResult.nonceHex : null,
                sigTsaResult && sigTsaResult.chainTrusted ? 1 : 0,
                sigTsaResult && sigTsaResult.tokenDer ? sigTsaResult.tokenDer.toString('base64') : null,
                sigTsaResult && !sigTsaResult.ok ? sigTsaResult.reason : null
            ]
        );
    }

    if (docTsaResult && docTsaResult.ok) {
        await dbRun(
            `INSERT INTO digital_signature_timestamps (
                document_id, record_id, ts_type, tsa_url, tsa_status, gen_time,
                tsa_subject, tsa_issuer, tsa_serial, tsa_cert_fingerprint, policy_oid,
                hash_algorithm, message_imprint_hex, nonce_hex, chain_trusted, token_der_base64
            ) VALUES (?, ?, 'DOCUMENT_TIMESTAMP', ?, 'VALID', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                documentId,
                recordId,
                provider.tsa_url,
                docTsaResult.genTime,
                docTsaResult.tsaSubject,
                docTsaResult.tsaIssuer,
                docTsaResult.tsaSerial,
                docTsaResult.tsaCertFingerprint,
                docTsaResult.policyOid,
                docTsaResult.hashAlgorithm || 'SHA-256',
                docTsaResult.messageImprintHex,
                docTsaResult.nonceHex,
                docTsaResult.chainTrusted ? 1 : 0,
                docTsaResult.tokenDer ? docTsaResult.tokenDer.toString('base64') : null
            ]
        );
    }

    await saveValidationRecord(verification, {
        documentId,
        sourceType: 'auto_post_sign',
        filename: signedFilename,
        verifiedBy: actor.username || 'system',
        ipAddress: actor.ip || ''
    });

    await appendAuditLog({
        action: 'SIGN_DOCUMENT',
        documentId,
        certificateId: certRow ? certRow.id : null,
        providerCode: provider.provider_code,
        actorId: actor.id,
        actorUsername: actor.username || 'system',
        ipAddress: actor.ip || '',
        summary: `Menandatangani dokumen "${docTitle}" (${docType}) -> ${latestVerifiedSig.padesLevel}, TSA: ${latestVerifiedSig.timestampStatus}`,
        metadata: {
            docUid,
            verifyCode,
            padesLevel: latestVerifiedSig.padesLevel,
            timestampStatus: latestVerifiedSig.timestampStatus,
            ltvStatus: latestVerifiedSig.ltvStatus,
            signedSha256
        }
    });

    return {
        documentId,
        docUid,
        verifyCode,
        signedFilename,
        signedBuffer: workingSignedBuffer,
        signedSha256,
        originalSha256: pdfMeta.sha256,
        actualPadesLevel: latestVerifiedSig.padesLevel,
        signature: latestVerifiedSig,
        verification
    };
}

async function saveValidationRecord(verification, {
    documentId = null,
    sourceType = 'verify_upload',
    filename = 'document.pdf',
    verifiedBy = 'admin',
    ipAddress = ''
} = {}) {
    await ensureReady();
    const s = verification.summary;
    const res = await dbRun(
        `INSERT INTO digital_signature_validations (
            document_id, source_type, filename, file_sha256, file_size, signature_count,
            document_authentic, integrity_status, signer_identity_status, signing_time_status,
            timestamp_status, ltv_status, pades_level, chain_status, overall_status,
            report_json, verified_by, ip_address
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            documentId,
            sourceType,
            filename,
            verification.fileSha256 || '',
            verification.fileSize || 0,
            verification.signatureCount || 0,
            s.keaslianDokumen,
            s.keutuhanDokumen,
            s.identitasPenandatangan,
            s.waktuTandaTangan,
            s.statusTimestamp,
            s.ltvStatus,
            s.tingkatPades,
            s.rantaiSertifikat,
            s.keaslianDokumen === 'Valid' ? 'VALID_INTEGRITY' : 'INVALID',
            JSON.stringify(verification),
            verifiedBy,
            ipAddress
        ]
    );
    return res.lastID;
}

/**
 * Verifies any uploaded PDF buffer using our independent cryptographic engine + Trust Store,
 * logs the verification event, and returns the detailed report.
 */
async function verifyUploadedPdf(pdfBuffer, {
    filename = 'uploaded.pdf',
    checkLiveRevocation = true,
    actor = {}
} = {}) {
    await ensureReady();
    const trustedCaPems = await getTrustedCaPems();
    const provider = await getDefaultProvider();
    const verification = await verifyPdfSignatures(pdfBuffer, {
        trustedCaPems,
        allowSystemRootCas: false,
        checkLiveRevocation,
        ocspOverrideUrl: (provider && provider.ocsp_override_url) || '',
        crlOverrideUrl: (provider && provider.crl_override_url) || ''
    });

    // Link to known document by SHA-256 if it originated from MediaTech Billing (purely informational, does NOT alter cryptographic result!)
    const matchedDoc = verification.fileSha256
        ? await dbGet(`SELECT id, doc_uid, doc_type, doc_number, doc_title, verify_code, created_at FROM digital_signature_documents WHERE signed_sha256 = ? LIMIT 1`, [verification.fileSha256])
        : null;

    const validationId = await saveValidationRecord(verification, {
        documentId: matchedDoc ? matchedDoc.id : null,
        sourceType: 'verify_upload',
        filename,
        verifiedBy: actor.username || 'admin',
        ipAddress: actor.ip || ''
    });

    await appendAuditLog({
        action: 'VERIFY_PDF',
        documentId: matchedDoc ? matchedDoc.id : null,
        actorId: actor.id,
        actorUsername: actor.username || 'admin',
        ipAddress: actor.ip || '',
        summary: `Verifikasi PDF "${filename}": Keaslian=${verification.summary.keaslianDokumen}, PAdES=${verification.summary.tingkatPades}, TSA=${verification.summary.statusTimestamp}`,
        metadata: { validationId, fileSha256: verification.fileSha256, signatureCount: verification.signatureCount }
    });

    return {
        validationId,
        matchedDocument: matchedDoc || null,
        ...verification
    };
}

async function getDashboardStats() {
    await ensureReady();
    const [totDocs, validDocs, invalidDocs, activeCerts, tsValid, ltvDocs] = await Promise.all([
        dbGet(`SELECT COUNT(*) AS c FROM digital_signature_documents`),
        dbGet(`SELECT COUNT(*) AS c FROM digital_signature_documents WHERE validation_status = 'Valid'`),
        dbGet(`SELECT COUNT(*) AS c FROM digital_signature_documents WHERE validation_status != 'Valid'`),
        dbGet(`SELECT COUNT(*) AS c FROM digital_signature_certificates WHERE cert_role = 'signer' AND is_active = 1 AND not_after > datetime('now')`),
        dbGet(`SELECT COUNT(*) AS c FROM digital_signature_documents WHERE timestamp_status = 'Valid'`),
        dbGet(`SELECT COUNT(*) AS c FROM digital_signature_documents WHERE ltv_supported = 1`)
    ]);

    return {
        totalSigned: (totDocs && totDocs.c) || 0,
        validDocuments: (validDocs && validDocs.c) || 0,
        invalidDocuments: (invalidDocs && invalidDocs.c) || 0,
        activeCertificates: (activeCerts && activeCerts.c) || 0,
        trustedTimestamps: (tsValid && tsValid.c) || 0,
        ltvSupportedDocuments: (ltvDocs && ltvDocs.c) || 0
    };
}

async function listSignedDocuments({
    search = '',
    docType = '',
    status = '',
    padesLevel = '',
    dateFrom = '',
    dateTo = '',
    limit = 50,
    offset = 0
} = {}) {
    await ensureReady();
    const where = ['1=1'];
    const params = [];

    if (search) {
        where.push(`(d.doc_title LIKE ? OR d.doc_number LIKE ? OR d.original_filename LIKE ? OR d.verify_code LIKE ? OR EXISTS (SELECT 1 FROM digital_signature_records r WHERE r.document_id = d.id AND r.signer_name LIKE ?))`);
        const q = `%${search}%`;
        params.push(q, q, q, q, q);
    }
    if (docType) {
        where.push('d.doc_type = ?');
        params.push(docType);
    }
    if (status) {
        where.push('d.validation_status = ?');
        params.push(status);
    }
    if (padesLevel) {
        where.push('d.actual_pades_level LIKE ?');
        params.push(`%${padesLevel}%`);
    }
    if (dateFrom) {
        where.push('date(d.created_at) >= date(?)');
        params.push(dateFrom);
    }
    if (dateTo) {
        where.push('date(d.created_at) <= date(?)');
        params.push(dateTo);
    }

    const countRow = await dbGet(`SELECT COUNT(*) AS c FROM digital_signature_documents d WHERE ${where.join(' AND ')}`, params);
    const rows = await dbAll(
        `SELECT d.*,
                (SELECT r.signer_name FROM digital_signature_records r WHERE r.document_id = d.id ORDER BY r.signature_index DESC LIMIT 1) AS signer_name,
                (SELECT r.provider_code FROM digital_signature_records r WHERE r.document_id = d.id ORDER BY r.signature_index DESC LIMIT 1) AS provider_code,
                (SELECT r.trusted_signing_time FROM digital_signature_records r WHERE r.document_id = d.id ORDER BY r.signature_index DESC LIMIT 1) AS trusted_signing_time
         FROM digital_signature_documents d
         WHERE ${where.join(' AND ')}
         ORDER BY d.id DESC
         LIMIT ? OFFSET ?`,
        [...params, Number(limit) || 50, Number(offset) || 0]
    );

    return {
        total: (countRow && countRow.c) || 0,
        rows
    };
}

async function getDocumentDetail(docIdOrUid) {
    await ensureReady();
    const isNum = /^\d+$/.test(String(docIdOrUid));
    const doc = isNum
        ? await dbGet(`SELECT * FROM digital_signature_documents WHERE id = ?`, [Number(docIdOrUid)])
        : await dbGet(`SELECT * FROM digital_signature_documents WHERE doc_uid = ? OR verify_code = ?`, [String(docIdOrUid), String(docIdOrUid)]);
    if (!doc) return null;

    const [records, timestamps, validations] = await Promise.all([
        dbAll(`SELECT * FROM digital_signature_records WHERE document_id = ? ORDER BY signature_index ASC`, [doc.id]),
        dbAll(`SELECT id, document_id, record_id, ts_type, tsa_url, tsa_status, gen_time, tsa_subject, tsa_issuer, tsa_serial, tsa_cert_fingerprint, policy_oid, hash_algorithm, message_imprint_hex, chain_trusted, error_message, created_at FROM digital_signature_timestamps WHERE document_id = ? ORDER BY id ASC`, [doc.id]),
        dbAll(`SELECT * FROM digital_signature_validations WHERE document_id = ? ORDER BY id DESC LIMIT 5`, [doc.id])
    ]);

    return {
        document: doc,
        records,
        timestamps,
        latestValidation: validations[0] ? { ...validations[0], report: safeJson(validations[0].report_json) } : null
    };
}

function getSignedFileAbsolutePath(docRow) {
    if (!docRow || !docRow.signed_path) return null;
    const abs = path.resolve(path.join(__dirname, '..', '..'), docRow.signed_path);
    if (!abs.startsWith(path.resolve(SIGNED_DIR))) return null;
    return fs.existsSync(abs) ? abs : null;
}

function safeJson(s) {
    if (!s) return null;
    try { return JSON.parse(s); } catch (_) { return null; }
}

async function getRevokedLocalCertificateSerials() {
    const rows = await dbAll(
        `SELECT serial_number, updated_at FROM digital_signature_certificates
         WHERE provider_code = 'local_pkcs12' AND is_self_signed = 0 AND is_psre_issued = 0 AND revocation_status = 'REVOKED'`
    );
    return rows.map((r) => ({
        serialHex: String(r.serial_number || '').toUpperCase().replace(/^0+/, ''),
        revokedAt: r.updated_at || new Date().toISOString()
    })).filter((r) => r.serialHex);
}

async function getLocalOcspSerialSets() {
    const rows = await dbAll(
        `SELECT serial_number, revocation_status, updated_at FROM digital_signature_certificates
         WHERE provider_code = 'local_pkcs12' AND is_self_signed = 0 AND is_psre_issued = 0`
    );
    const knownSerials = new Set();
    const revokedMap = new Map();
    for (const r of rows) {
        const s = String(r.serial_number || '').toUpperCase().replace(/^0+/, '');
        if (!s) continue;
        knownSerials.add(s);
        if (r.revocation_status === 'REVOKED') {
            revokedMap.set(s, r.updated_at || new Date().toISOString());
        }
    }
    return { knownSerials, revokedMap };
}

async function rotateLocalThreeTierPki({
    commonName = '',
    organization = '',
    publicBaseUrl = '',
    signerTitle = '',
    actor = {}
} = {}) {
    await ensureReady();
    if (publicBaseUrl && String(publicBaseUrl).trim()) {
        try { updateSetting('digital_signature_public_base_url', String(publicBaseUrl).trim()); } catch (_) {}
    }
    const companyName = String(commonName || getSetting('company_header', 'MEDIATECH DIGITAL') || 'MEDIATECH DIGITAL').trim();
    const orgName = String(organization || companyName).trim();

    const gen = localPki.generateAndPersistLocalPkiHierarchy({
        commonName: companyName,
        organization: orgName,
        publicBaseUrl
    });

    const imported = await importPkcs12Signer({
        p12Buffer: gen.p12Buffer,
        passphrase: gen.p12Passphrase,
        label: `${companyName} (Local 3-Tier PKI — Non-PSrE)`,
        signerTitle,
        setAsDefault: true,
        trustBundledCa: false,
        actor
    });

    await appendAuditLog({
        action: 'ROTATE_LOCAL_3TIER_PKI',
        certificateId: imported.id,
        providerCode: 'local_pkcs12',
        actorId: actor.id,
        actorUsername: actor.username || 'admin',
        ipAddress: actor.ip || '',
        status: 'SUCCESS',
        summary: `Generate/Rotate Local 3-Tier PKI (${companyName}) dengan endpoint publik ${gen.publicPkiUrl}`,
        metadata: { publicPkiUrl: gen.publicPkiUrl, rootCn: gen.rootCertInfo.commonName, issuingCn: gen.issuingCertInfo.commonName }
    });

    return {
        certificate: imported,
        localPki: localPki.getLocalPkiStatusSummary()
    };
}

async function refreshLocalPkiCrlsNow({ actor = {} } = {}) {
    await ensureReady();
    const revoked = await getRevokedLocalCertificateSerials();
    const out = localPki.refreshCachedCrlsSync(null, revoked);
    if (!out) {
        throw new Error('Local 3-Tier PKI belum diinisialisasi.');
    }
    await appendAuditLog({
        action: 'REFRESH_LOCAL_PKI_CRL',
        providerCode: 'local_pkcs12',
        actorId: actor.id,
        actorUsername: actor.username || 'admin',
        ipAddress: actor.ip || '',
        status: 'SUCCESS',
        summary: `Pembaruan CRL Local PKI berhasil (CRL #${out.crlNumber}, berlaku hingga ${out.nextUpdate})`
    });
    return {
        crlNumber: out.crlNumber,
        updatedAt: out.updatedAt,
        nextUpdate: out.nextUpdate
    };
}

function getLocalPkiStatus() {
    return localPki.getLocalPkiStatusSummary();
}

async function regenerateLocalSelfSignedSigner(opts = {}) {
    // Upgraded to generate/rotate the full 3-Tier Local PKI so LTV is always supported!
    const res = await rotateLocalThreeTierPki(opts);
    return res.certificate;
}

module.exports = {
    STORAGE_ROOT,
    ORIGINALS_DIR,
    SIGNED_DIR,
    ensureReady,
    appendAuditLog,
    getTrustedCaPems,
    getDefaultProvider,
    getDefaultSignerCertificate,
    listCertificates,
    importPkcs12Signer,
    importTrustedCaCertificate,
    regenerateLocalSelfSignedSigner,
    rotateLocalThreeTierPki,
    refreshLocalPkiCrlsNow,
    getLocalPkiStatus,
    getRevokedLocalCertificateSerials,
    getLocalOcspSerialSets,
    getCapabilitiesMatrix,
    testProviderAndTsaConnection,
    signPdfDocument,
    verifyUploadedPdf,
    getDashboardStats,
    listSignedDocuments,
    getDocumentDetail,
    getSignedFileAbsolutePath,
    dbGet,
    dbAll,
    dbRun
};
