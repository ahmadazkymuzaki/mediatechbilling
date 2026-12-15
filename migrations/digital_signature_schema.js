/**
 * Enterprise Digital Signature & PAdES / LTV Database Schema Migration
 * Non-destructive additive schema for MediaTech Billing.
 *
 * Preserves existing tables:
 *  - registration_form_archive
 *  - registration_signatures
 *  - invoice_signatures
 *  - audit_logs
 */
const billingManager = require('../config/billing');
const logger = require('../config/logger');

const dbRun = (sql, params = []) => new Promise((resolve, reject) => {
    billingManager.db.run(sql, params, function (err) {
        if (err) return reject(err);
        resolve(this);
    });
});

async function runDigitalSignatureMigration() {
    // 1. DigitalSignatureProviders (PSrE & Local Keystore Providers)
    await dbRun(`
        CREATE TABLE IF NOT EXISTS digital_signature_providers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            provider_code TEXT NOT NULL UNIQUE,
            provider_name TEXT NOT NULL,
            provider_type TEXT NOT NULL DEFAULT 'psre_rest',
            is_enabled INTEGER NOT NULL DEFAULT 0,
            is_default INTEGER NOT NULL DEFAULT 0,
            api_base_url TEXT,
            api_client_id TEXT,
            auth_scheme TEXT DEFAULT 'bearer',
            tsa_url TEXT,
            tsa_username TEXT,
            ocsp_override_url TEXT,
            crl_override_url TEXT,
            default_pades_level TEXT NOT NULL DEFAULT 'B-LT',
            ltv_enabled INTEGER NOT NULL DEFAULT 1,
            require_tsa INTEGER NOT NULL DEFAULT 0,
            max_pdf_size_mb INTEGER NOT NULL DEFAULT 25,
            retention_days INTEGER NOT NULL DEFAULT 3650,
            default_reason TEXT DEFAULT 'Dokumen Resmi MediaTech Digital',
            default_location TEXT DEFAULT 'Indonesia',
            default_visual_config TEXT,
            connection_status TEXT NOT NULL DEFAULT 'NOT_CONFIGURED',
            tsa_status TEXT NOT NULL DEFAULT 'NOT_CONFIGURED',
            last_checked_at DATETIME,
            last_error TEXT,
            config_json TEXT,
            created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
            updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
        )
    `);

    // 2. DigitalSignatureCertificates (Signer Certs + Trusted Root/Intermediate/TSA CAs)
    // IMPORTANT: Private keys are NEVER stored in plaintext in DB. Signer keystores are
    // stored encrypted at rest (AES-256-GCM) on disk with 0600 permissions.
    await dbRun(`
        CREATE TABLE IF NOT EXISTS digital_signature_certificates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            provider_code TEXT NOT NULL DEFAULT 'local_pkcs12',
            cert_role TEXT NOT NULL DEFAULT 'signer',
            label TEXT NOT NULL,
            common_name TEXT,
            signer_email TEXT,
            signer_title TEXT,
            organization TEXT,
            organizational_unit TEXT,
            country TEXT,
            subject_dn TEXT NOT NULL,
            issuer_dn TEXT NOT NULL,
            serial_number TEXT NOT NULL,
            fingerprint_sha256 TEXT NOT NULL UNIQUE,
            fingerprint_sha1 TEXT,
            key_algorithm TEXT,
            key_size INTEGER,
            signature_algorithm TEXT,
            not_before TEXT NOT NULL,
            not_after TEXT NOT NULL,
            is_self_signed INTEGER NOT NULL DEFAULT 0,
            is_trusted_ca INTEGER NOT NULL DEFAULT 0,
            is_psre_issued INTEGER NOT NULL DEFAULT 0,
            ocsp_url TEXT,
            crl_url TEXT,
            ca_issuers_url TEXT,
            pem_cert TEXT NOT NULL,
            chain_pem TEXT,
            encrypted_keystore_path TEXT,
            revocation_status TEXT NOT NULL DEFAULT 'UNKNOWN',
            revocation_checked_at DATETIME,
            revocation_reason TEXT,
            is_active INTEGER NOT NULL DEFAULT 1,
            is_default INTEGER NOT NULL DEFAULT 0,
            created_by TEXT,
            created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
            updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
        )
    `);

    // 3. DigitalSignatureDocuments (Original & Signed PDF Lifecycle Registry)
    await dbRun(`
        CREATE TABLE IF NOT EXISTS digital_signature_documents (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_uid TEXT NOT NULL UNIQUE,
            verify_code TEXT NOT NULL UNIQUE,
            doc_type TEXT NOT NULL DEFAULT 'uploaded_pdf',
            doc_number TEXT,
            doc_title TEXT NOT NULL,
            customer_id INTEGER,
            invoice_id INTEGER,
            registration_archive_id INTEGER,
            original_filename TEXT NOT NULL,
            original_path TEXT,
            original_sha256 TEXT NOT NULL,
            signed_filename TEXT,
            signed_path TEXT,
            signed_sha256 TEXT,
            file_size INTEGER NOT NULL DEFAULT 0,
            page_count INTEGER NOT NULL DEFAULT 1,
            signature_count INTEGER NOT NULL DEFAULT 0,
            requested_pades_level TEXT DEFAULT 'B-LT',
            actual_pades_level TEXT DEFAULT 'NONE',
            ltv_supported INTEGER NOT NULL DEFAULT 0,
            timestamp_status TEXT NOT NULL DEFAULT 'UNAVAILABLE',
            identity_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
            validation_status TEXT NOT NULL DEFAULT 'PENDING',
            notes TEXT,
            created_by_id INTEGER,
            created_by_username TEXT,
            created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
            updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
        )
    `);

    // 4. DigitalSignatureRecords (Per-Signature Cryptographic Record, supports Multi-Signature)
    await dbRun(`
        CREATE TABLE IF NOT EXISTS digital_signature_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            document_id INTEGER NOT NULL,
            signature_index INTEGER NOT NULL DEFAULT 1,
            field_name TEXT,
            provider_code TEXT NOT NULL,
            certificate_id INTEGER,
            cert_fingerprint_sha256 TEXT NOT NULL,
            cert_serial_number TEXT,
            signer_name TEXT NOT NULL,
            signer_email TEXT,
            signer_title TEXT,
            signer_org TEXT,
            cert_subject_dn TEXT,
            cert_issuer_dn TEXT,
            reason TEXT,
            location TEXT,
            contact_info TEXT,
            sub_filter TEXT NOT NULL DEFAULT 'ETSI.CAdES.detached',
            signature_algorithm TEXT,
            hash_algorithm TEXT NOT NULL DEFAULT 'SHA-256',
            byte_range_json TEXT NOT NULL,
            visual_rect_json TEXT,
            visual_page INTEGER,
            claimed_signing_time TEXT NOT NULL,
            trusted_signing_time TEXT,
            actual_pades_level TEXT NOT NULL,
            chain_status TEXT NOT NULL DEFAULT 'UNTRUSTED',
            revocation_status TEXT NOT NULL DEFAULT 'UNKNOWN',
            ltv_supported INTEGER NOT NULL DEFAULT 0,
            dss_embedded INTEGER NOT NULL DEFAULT 0,
            doc_timestamp_embedded INTEGER NOT NULL DEFAULT 0,
            consent_confirmed INTEGER NOT NULL DEFAULT 0,
            auth_method TEXT,
            actor_admin_id INTEGER,
            actor_username TEXT,
            ip_address TEXT,
            created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
            FOREIGN KEY (document_id) REFERENCES digital_signature_documents(id) ON DELETE CASCADE
        )
    `);

    // 5. DigitalSignatureTimestamps (RFC 3161 TSA Token & Verification Evidence)
    await dbRun(`
        CREATE TABLE IF NOT EXISTS digital_signature_timestamps (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            document_id INTEGER NOT NULL,
            record_id INTEGER,
            ts_type TEXT NOT NULL DEFAULT 'SIGNATURE_TIMESTAMP',
            tsa_url TEXT,
            tsa_status TEXT NOT NULL DEFAULT 'UNAVAILABLE',
            gen_time TEXT,
            tsa_subject TEXT,
            tsa_issuer TEXT,
            tsa_serial TEXT,
            tsa_cert_fingerprint TEXT,
            policy_oid TEXT,
            hash_algorithm TEXT DEFAULT 'SHA-256',
            message_imprint_hex TEXT,
            nonce_hex TEXT,
            chain_trusted INTEGER NOT NULL DEFAULT 0,
            token_der_base64 TEXT,
            error_message TEXT,
            created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
            FOREIGN KEY (document_id) REFERENCES digital_signature_documents(id) ON DELETE CASCADE
        )
    `);

    // 6. DigitalSignatureValidations (Independent Cryptographic Verification Reports)
    await dbRun(`
        CREATE TABLE IF NOT EXISTS digital_signature_validations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            document_id INTEGER,
            source_type TEXT NOT NULL DEFAULT 'verify_upload',
            filename TEXT,
            file_sha256 TEXT NOT NULL,
            file_size INTEGER DEFAULT 0,
            signature_count INTEGER NOT NULL DEFAULT 0,
            document_authentic TEXT NOT NULL,
            integrity_status TEXT NOT NULL,
            signer_identity_status TEXT NOT NULL,
            signing_time_status TEXT NOT NULL,
            timestamp_status TEXT NOT NULL,
            ltv_status TEXT NOT NULL,
            pades_level TEXT NOT NULL,
            chain_status TEXT NOT NULL,
            overall_status TEXT NOT NULL,
            report_json TEXT NOT NULL,
            verified_by TEXT,
            ip_address TEXT,
            verified_at DATETIME DEFAULT (datetime('now', '+7 hours'))
        )
    `);

    // 7. DigitalSignatureAuditLogs (Tamper-Evident SHA-256 Hash-Chained Audit Trail)
    await dbRun(`
        CREATE TABLE IF NOT EXISTS digital_signature_audit_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            action TEXT NOT NULL,
            document_id INTEGER,
            certificate_id INTEGER,
            provider_code TEXT,
            actor_id TEXT,
            actor_username TEXT,
            actor_role TEXT,
            ip_address TEXT,
            user_agent TEXT,
            status TEXT NOT NULL DEFAULT 'SUCCESS',
            summary TEXT NOT NULL,
            metadata_json TEXT,
            prev_hash TEXT NOT NULL,
            entry_hash TEXT NOT NULL,
            created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
        )
    `);

    // Indexes
    await dbRun('CREATE INDEX IF NOT EXISTS idx_dsig_docs_type ON digital_signature_documents(doc_type)');
    await dbRun('CREATE INDEX IF NOT EXISTS idx_dsig_docs_customer ON digital_signature_documents(customer_id)');
    await dbRun('CREATE INDEX IF NOT EXISTS idx_dsig_docs_invoice ON digital_signature_documents(invoice_id)');
    await dbRun('CREATE INDEX IF NOT EXISTS idx_dsig_docs_sha256 ON digital_signature_documents(signed_sha256)');
    await dbRun('CREATE INDEX IF NOT EXISTS idx_dsig_records_doc ON digital_signature_records(document_id)');
    await dbRun('CREATE INDEX IF NOT EXISTS idx_dsig_certs_role ON digital_signature_certificates(cert_role, is_active)');
    await dbRun('CREATE INDEX IF NOT EXISTS idx_dsig_audit_created ON digital_signature_audit_logs(created_at)');

    // Seed standard Indonesian PSrE & Local PKCS#12 provider adapters (non-destructive INSERT OR IGNORE)
    const defaultTsa = process.env.TSA_ENDPOINT_URL || 'http://timestamp.digicert.com';
    const providers = [
        ['local_pkcs12', 'Sertifikat PKCS#12 / X.509 Lokal (Enterprise CA / Testing)', 'local_keystore', 1, 1, null, 'CONNECTED', defaultTsa],
        ['bsre', 'BSrE — Balai Besar Sertifikasi Elektronik (BSSN)', 'psre_rest', 0, 0, process.env.BSRE_API_BASE_URL || '', 'NOT_CONFIGURED', defaultTsa],
        ['peruri', 'Peruri Sign — Perum Peruri (PSrE Komdigi)', 'psre_rest', 0, 0, process.env.PERURI_API_BASE_URL || '', 'NOT_CONFIGURED', defaultTsa],
        ['privy', 'PrivyID — PT Privy Identitas Digital (PSrE Komdigi)', 'psre_rest', 0, 0, process.env.PRIVY_API_BASE_URL || '', 'NOT_CONFIGURED', defaultTsa],
        ['vida', 'VIDA — PT Indonesia Digital Identity (PSrE Komdigi)', 'psre_rest', 0, 0, process.env.VIDA_API_BASE_URL || '', 'NOT_CONFIGURED', defaultTsa],
        ['tilaka', 'Tilaka — PT Tilaka Nusa Teknologi (PSrE Komdigi)', 'psre_rest', 0, 0, process.env.TILAKA_API_BASE_URL || '', 'NOT_CONFIGURED', defaultTsa],
        ['generic_rest', 'Custom PSrE / External HSM Signing Gateway (REST API)', 'psre_rest', 0, 0, process.env.PSRE_CUSTOM_BASE_URL || '', 'NOT_CONFIGURED', defaultTsa]
    ];

    for (const [code, name, type, enabled, isDef, url, status, tsa] of providers) {
        await dbRun(
            `INSERT OR IGNORE INTO digital_signature_providers
             (provider_code, provider_name, provider_type, is_enabled, is_default, api_base_url, connection_status, tsa_url)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [code, name, type, enabled, isDef, url, status, tsa]
        );
    }

    logger.info('[DIGITAL-SIGNATURE] Enterprise PAdES/LTV schema initialized.');
}

module.exports = { runDigitalSignatureMigration };
