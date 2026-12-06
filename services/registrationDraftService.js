const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { dbGet, dbAll, dbRun } = require('./dbService');
const logger = require('../config/logger');
const { getSessionSecret, safePathResolve } = require('../utils/securityConfig');

const DRAFT_TTL_DAYS = parseInt(process.env.REGISTRATION_DRAFT_TTL_DAYS || '7', 10) || 7;
const DRAFT_UPLOAD_DIR = path.resolve(__dirname, '../private_uploads/registration_drafts');
const PERMANENT_KTP_DIR = path.resolve(__dirname, '../private_uploads/ktp');
const PERMANENT_CUSTOMER_DIR = path.resolve(__dirname, '../private_uploads/customers');

const ALLOWED_UPLOAD_FIELDS = new Set(['ktp_file', 'foto_rumah', 'foto_modem']);

// Ensure private upload directories exist
function ensureDir(dirPath) {
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
}

/**
 * Derive a 32-byte AES-256 key from environment variable DRAFT_ENCRYPTION_KEY
 * or fall back to a dedicated HKDF-style SHA-256 derivation from SESSION_SECRET.
 */
function getEncryptionKey() {
    const envKey = process.env.DRAFT_ENCRYPTION_KEY && String(process.env.DRAFT_ENCRYPTION_KEY).trim();
    const material = envKey && envKey.length >= 16
        ? envKey
        : `mediatech-reg-draft-v1:${getSessionSecret()}`;
    return crypto.createHash('sha256').update(material).digest();
}

/**
 * Encrypt arbitrary JSON-serializable value with AES-256-GCM.
 */
function encryptPayload(obj) {
    const key = getEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = JSON.stringify(obj ?? {});
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `enc:v1:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypt AES-256-GCM payload (also tolerates empty/legacy JSON gracefully).
 */
function decryptPayload(raw, fallback = {}) {
    if (!raw || typeof raw !== 'string') return fallback;
    if (!raw.startsWith('enc:v1:')) {
        try {
            return JSON.parse(raw);
        } catch (_) {
            return fallback;
        }
    }
    try {
        const parts = raw.split(':');
        if (parts.length !== 5) return fallback;
        const iv = Buffer.from(parts[2], 'hex');
        const authTag = Buffer.from(parts[3], 'hex');
        const ciphertext = Buffer.from(parts[4], 'hex');
        const key = getEncryptionKey();
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(authTag);
        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
        return JSON.parse(decrypted);
    } catch (err) {
        logger.error('[REG-DRAFT] Failed to decrypt draft payload:', err.message);
        return fallback;
    }
}

/**
 * Resolve authenticated admin owner context from Express req.
 */
function getOwnerContext(req) {
    if (!req || !req.session || !req.session.isAdmin) {
        return null;
    }
    const adminId = req.session.adminId !== undefined && req.session.adminId !== null
        ? Number(req.session.adminId)
        : null;
    const adminUser = String(req.session.adminUser || (adminId !== null ? `admin-${adminId}` : 'admin')).trim();
    return { adminId, adminUser };
}

function computeExpiresAtSql(days = DRAFT_TTL_DAYS) {
    const d = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    return d.toISOString().replace('T', ' ').slice(0, 19);
}

function nowSql() {
    return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Ensure the drafts table exists (safety net if migration hasn't run yet).
 */
async function ensureTableExists() {
    await dbRun(`
        CREATE TABLE IF NOT EXISTS customer_registration_drafts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            draft_token TEXT NOT NULL UNIQUE,
            created_by INTEGER,
            created_by_user TEXT NOT NULL,
            pending_customer_id INTEGER,
            current_step INTEGER NOT NULL DEFAULT 1,
            completed_steps TEXT NOT NULL DEFAULT '[]',
            form_data TEXT NOT NULL DEFAULT '{}',
            upload_references TEXT NOT NULL DEFAULT '{}',
            status TEXT NOT NULL DEFAULT 'draft',
            idempotency_key TEXT,
            submitted_customer_id INTEGER,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            expires_at DATETIME NOT NULL
        )
    `);
}

function sanitizeStep(step) {
    const n = parseInt(step, 10);
    if (isNaN(n) || n < 1) return 1;
    if (n > 5) return 5;
    return n;
}

function sanitizeCompletedSteps(steps) {
    if (!Array.isArray(steps)) return [];
    const set = new Set();
    for (const s of steps) {
        const n = parseInt(s, 10);
        if (!isNaN(n) && n >= 1 && n <= 5) set.add(n);
    }
    return Array.from(set).sort((a, b) => a - b);
}

function sanitizeFormData(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
    const allowedKeys = [
        'name', 'nik', 'phone', 'username', 'email',
        'address', 'coverage_area_id', 'latitude', 'longitude',
        'package_id', 'router_id', 'odp_id', 'port_number',
        'join_date', 'cable_type', 'cable_length',
        'create_mikrotik', 'pppoe_username', 'pppoe_password', 'pppoe_profile', 'static_ip',
        'enable_provisioning', 'olt_id', 'onu_sn', 'onu_type', 'onu_type_custom',
        'pon_port', 'onu_index', 'tcont_profile', 'traffic_profile', 'vlan_id', 'service_port_id',
        'billing_day', 'create_invoice', 'invoice_amount', 'technician_id', 'technician_fee',
        'existing_ktp_filename', 'existing_foto_rumah', 'existing_foto_modem', 'ktp_temp_filename',
        'pending_id', 'confirm_review'
    ];
    const out = {};
    for (const key of allowedKeys) {
        if (Object.prototype.hasOwnProperty.call(input, key)) {
            const val = input[key];
            if (typeof val === 'boolean') {
                out[key] = val;
            } else if (val === null || val === undefined) {
                out[key] = '';
            } else {
                out[key] = String(val).slice(0, 2000);
            }
        }
    }
    return out;
}

function formatDraftForClient(row) {
    if (!row) return null;
    const formData = decryptPayload(row.form_data, {});
    const uploadRefs = decryptPayload(row.upload_references, {});
    let completedSteps = [];
    try {
        completedSteps = sanitizeCompletedSteps(JSON.parse(row.completed_steps || '[]'));
    } catch (_) {
        completedSteps = [];
    }

    // Build client-safe file metadata (preview URL points to authenticated owner-checked endpoint)
    const files = {};
    for (const field of ALLOWED_UPLOAD_FIELDS) {
        const ref = uploadRefs[field];
        if (ref && ref.filename) {
            const fullPath = safePathResolve(DRAFT_UPLOAD_DIR, ref.filename);
            if (fullPath && fs.existsSync(fullPath)) {
                files[field] = {
                    field,
                    originalName: ref.originalName || ref.filename,
                    mimeType: ref.mimeType || 'image/jpeg',
                    size: ref.size || 0,
                    uploadedAt: ref.uploadedAt || row.updated_at,
                    previewUrl: `/admin/billing/customers/register/drafts/${encodeURIComponent(row.draft_token)}/files/${encodeURIComponent(field)}?v=${encodeURIComponent(ref.uploadedAt || '')}`
                };
            }
        }
    }

    return {
        draft_token: row.draft_token,
        pending_customer_id: row.pending_customer_id || null,
        current_step: sanitizeStep(row.current_step),
        completed_steps: completedSteps,
        form_data: formData,
        files,
        status: row.status,
        created_at: row.created_at,
        updated_at: row.updated_at,
        expires_at: row.expires_at
    };
}

function ownerWhereClause(owner) {
    if (owner.adminId !== null) {
        return {
            sql: '(created_by = ? AND created_by_user = ?)',
            params: [owner.adminId, owner.adminUser]
        };
    }
    return {
        sql: '(created_by IS NULL AND created_by_user = ?)',
        params: [owner.adminUser]
    };
}

/**
 * Get the most recent active draft for the current admin (scoped by optional pendingId).
 */
async function getActiveDraft(owner, pendingId = null) {
    await ensureTableExists();
    const { sql: ownerSql, params: ownerParams } = ownerWhereClause(owner);
    const now = nowSql();

    let query = `
        SELECT * FROM customer_registration_drafts
        WHERE ${ownerSql}
          AND status IN ('draft', 'submitting')
          AND expires_at > ?
    `;
    const params = [...ownerParams, now];

    if (pendingId !== null && pendingId !== undefined && pendingId !== '') {
        query += ' AND pending_customer_id = ?';
        params.push(parseInt(pendingId, 10));
    } else {
        query += ' AND pending_customer_id IS NULL';
    }

    query += ' ORDER BY updated_at DESC, id DESC LIMIT 1';
    const row = await dbGet(query, params);
    return formatDraftForClient(row);
}

/**
 * Get a raw draft row by token with strict ownership verification.
 */
async function getOwnedDraftRow(draftToken, owner) {
    await ensureTableExists();
    if (!draftToken || typeof draftToken !== 'string') return null;
    const { sql: ownerSql, params: ownerParams } = ownerWhereClause(owner);
    const row = await dbGet(
        `SELECT * FROM customer_registration_drafts WHERE draft_token = ? AND ${ownerSql}`,
        [draftToken.trim(), ...ownerParams]
    );
    return row || null;
}

/**
 * Create or update a draft (autosave).
 */
async function saveDraft(owner, payload = {}) {
    await ensureTableExists();
    const currentStep = sanitizeStep(payload.current_step);
    const completedSteps = sanitizeCompletedSteps(payload.completed_steps);
    const formData = sanitizeFormData(payload.form_data || {});
    const pendingCustomerId = payload.pending_id ? parseInt(payload.pending_id, 10) : null;
    const expiresAt = computeExpiresAtSql();
    const now = nowSql();

    let existing = null;
    if (payload.draft_token) {
        existing = await getOwnedDraftRow(payload.draft_token, owner);
        if (existing && existing.status === 'completed') {
            return { error: 'Draft sudah diselesaikan', code: 'DRAFT_COMPLETED' };
        }
    }

    if (existing) {
        // Merge with existing form_data so partial saves never drop fields from other steps
        const prevData = decryptPayload(existing.form_data, {});
        const mergedData = { ...prevData, ...formData };
        const encryptedForm = encryptPayload(mergedData);

        await dbRun(
            `UPDATE customer_registration_drafts
             SET current_step = ?,
                 completed_steps = ?,
                 form_data = ?,
                 updated_at = ?,
                 expires_at = ?
             WHERE id = ?`,
            [currentStep, JSON.stringify(completedSteps), encryptedForm, now, expiresAt, existing.id]
        );
        const updated = await dbGet('SELECT * FROM customer_registration_drafts WHERE id = ?', [existing.id]);
        return { draft: formatDraftForClient(updated), created: false };
    }

    // Create a new draft
    const draftToken = crypto.randomBytes(24).toString('hex');
    const encryptedForm = encryptPayload(formData);
    const encryptedUploads = encryptPayload({});

    await dbRun(
        `INSERT INTO customer_registration_drafts
         (draft_token, created_by, created_by_user, pending_customer_id, current_step, completed_steps, form_data, upload_references, status, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
        [
            draftToken,
            owner.adminId,
            owner.adminUser,
            pendingCustomerId,
            currentStep,
            JSON.stringify(completedSteps),
            encryptedForm,
            encryptedUploads,
            now,
            now,
            expiresAt
        ]
    );

    const created = await dbGet('SELECT * FROM customer_registration_drafts WHERE draft_token = ?', [draftToken]);
    return { draft: formatDraftForClient(created), created: true };
}

/**
 * Attach a newly uploaded temporary file to a draft (replaces previous file in same slot).
 */
async function attachDraftFile(draftToken, owner, field, fileInfo) {
    if (!ALLOWED_UPLOAD_FIELDS.has(field)) {
        throw new Error('Field upload tidak valid');
    }
    const row = await getOwnedDraftRow(draftToken, owner);
    if (!row) {
        throw new Error('Draft tidak ditemukan atau akses ditolak');
    }
    if (row.status === 'completed') {
        throw new Error('Draft sudah selesai diproses');
    }

    const uploadRefs = decryptPayload(row.upload_references, {});
    const oldRef = uploadRefs[field];

    // Remove previous temp file for this field if replaced
    if (oldRef && oldRef.filename && oldRef.filename !== fileInfo.filename) {
        safeDeleteDraftFile(oldRef.filename);
    }

    uploadRefs[field] = {
        filename: path.basename(fileInfo.filename),
        originalName: String(fileInfo.originalname || fileInfo.filename).slice(0, 200),
        mimeType: fileInfo.mimetype || 'image/jpeg',
        size: fileInfo.size || 0,
        uploadedAt: new Date().toISOString()
    };

    const now = nowSql();
    const expiresAt = computeExpiresAtSql();
    await dbRun(
        `UPDATE customer_registration_drafts
         SET upload_references = ?, updated_at = ?, expires_at = ?
         WHERE id = ?`,
        [encryptPayload(uploadRefs), now, expiresAt, row.id]
    );

    const updated = await dbGet('SELECT * FROM customer_registration_drafts WHERE id = ?', [row.id]);
    return formatDraftForClient(updated);
}

/**
 * Remove a temporary uploaded file from a draft.
 */
async function removeDraftFile(draftToken, owner, field) {
    if (!ALLOWED_UPLOAD_FIELDS.has(field)) {
        throw new Error('Field upload tidak valid');
    }
    const row = await getOwnedDraftRow(draftToken, owner);
    if (!row) {
        throw new Error('Draft tidak ditemukan atau akses ditolak');
    }

    const uploadRefs = decryptPayload(row.upload_references, {});
    if (uploadRefs[field] && uploadRefs[field].filename) {
        safeDeleteDraftFile(uploadRefs[field].filename);
        delete uploadRefs[field];
    }

    const now = nowSql();
    await dbRun(
        `UPDATE customer_registration_drafts
         SET upload_references = ?, updated_at = ?
         WHERE id = ?`,
        [encryptPayload(uploadRefs), now, row.id]
    );

    const updated = await dbGet('SELECT * FROM customer_registration_drafts WHERE id = ?', [row.id]);
    return formatDraftForClient(updated);
}

/**
 * Resolve absolute path & metadata for a draft's uploaded file (for authenticated preview or OCR).
 */
async function getDraftFilePath(draftToken, owner, field) {
    if (!ALLOWED_UPLOAD_FIELDS.has(field)) return null;
    const row = await getOwnedDraftRow(draftToken, owner);
    if (!row) return null;

    const uploadRefs = decryptPayload(row.upload_references, {});
    const ref = uploadRefs[field];
    if (!ref || !ref.filename) return null;

    const fullPath = safePathResolve(DRAFT_UPLOAD_DIR, ref.filename);
    if (!fullPath || !fs.existsSync(fullPath)) return null;

    return {
        fullPath,
        filename: ref.filename,
        originalName: ref.originalName || ref.filename,
        mimeType: ref.mimeType || 'application/octet-stream'
    };
}

/**
 * Promote draft files into permanent private storage upon confirmed customer registration.
 * Copies (not moves) first so if final registration fails before commit, draft files remain intact!
 */
async function promoteDraftFiles(draftToken, owner, alreadyUploaded = {}) {
    const promoted = { ktp_file: null, foto_rumah: null, foto_modem: null };
    if (!draftToken) return promoted;

    const row = await getOwnedDraftRow(draftToken, owner);
    if (!row) return promoted;

    const uploadRefs = decryptPayload(row.upload_references, {});
    ensureDir(PERMANENT_KTP_DIR);
    ensureDir(PERMANENT_CUSTOMER_DIR);

    for (const field of ALLOWED_UPLOAD_FIELDS) {
        if (alreadyUploaded[field]) continue; // Direct upload takes precedence
        const ref = uploadRefs[field];
        if (!ref || !ref.filename) continue;

        const srcPath = safePathResolve(DRAFT_UPLOAD_DIR, ref.filename);
        if (!srcPath || !fs.existsSync(srcPath)) continue;

        const ext = path.extname(ref.filename).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.jpg';
        const prefix = field === 'ktp_file' ? 'ktp' : field;
        const permFilename = `${prefix}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
        const targetDir = field === 'ktp_file' ? PERMANENT_KTP_DIR : PERMANENT_CUSTOMER_DIR;
        const destPath = safePathResolve(targetDir, permFilename);

        if (destPath) {
            fs.copyFileSync(srcPath, destPath);
            promoted[field] = permFilename;
        }
    }

    return promoted;
}

/**
 * Lock a draft for submission with an idempotency key to prevent duplicate registration.
 */
async function acquireSubmissionLock(draftToken, owner, idempotencyKey) {
    await ensureTableExists();

    // 1. Check if idempotency key already completed (even if draftToken wasn't passed)
    if (idempotencyKey) {
        const { sql: ownerSql, params: ownerParams } = ownerWhereClause(owner);
        const byKey = await dbGet(
            `SELECT * FROM customer_registration_drafts WHERE idempotency_key = ? AND ${ownerSql}`,
            [String(idempotencyKey), ...ownerParams]
        );
        if (byKey) {
            if (byKey.status === 'completed' && byKey.submitted_customer_id) {
                return { state: 'already_completed', customerId: byKey.submitted_customer_id, draft: byKey };
            }
            if (byKey.status === 'submitting') {
                return { state: 'in_progress', draft: byKey };
            }
        }
    }

    if (!draftToken) {
        return { state: 'acquired', draft: null };
    }

    const row = await getOwnedDraftRow(draftToken, owner);
    if (!row) {
        return { state: 'acquired', draft: null };
    }
    if (row.status === 'completed' && row.submitted_customer_id) {
        return { state: 'already_completed', customerId: row.submitted_customer_id, draft: row };
    }
    if (row.status === 'submitting') {
        return { state: 'in_progress', draft: row };
    }

    const now = nowSql();
    const res = await dbRun(
        `UPDATE customer_registration_drafts
         SET status = 'submitting', idempotency_key = COALESCE(?, idempotency_key), updated_at = ?
         WHERE id = ? AND status = 'draft'`,
        [idempotencyKey || null, now, row.id]
    );
    if (res.changes === 0) {
        return { state: 'in_progress', draft: row };
    }

    return { state: 'acquired', draft: row };
}

/**
 * Release submission lock back to 'draft' when validation or DB save fails (NEVER deletes draft!).
 */
async function releaseSubmissionLock(draftToken, owner) {
    if (!draftToken) return;
    const row = await getOwnedDraftRow(draftToken, owner);
    if (!row || row.status !== 'submitting') return;
    await dbRun(
        `UPDATE customer_registration_drafts SET status = 'draft', updated_at = ? WHERE id = ?`,
        [nowSql(), row.id]
    );
}

/**
 * Mark draft as completed and delete its temporary files ONLY AFTER final registration succeeds.
 */
async function completeAndCleanupDraft(draftToken, owner, customerId) {
    if (!draftToken) return;
    const row = await getOwnedDraftRow(draftToken, owner);
    if (!row) return;

    const uploadRefs = decryptPayload(row.upload_references, {});
    for (const field of ALLOWED_UPLOAD_FIELDS) {
        if (uploadRefs[field] && uploadRefs[field].filename) {
            safeDeleteDraftFile(uploadRefs[field].filename);
        }
    }

    // Keep minimal completed audit/idempotency record with wiped form_data & upload_references,
    // or delete after short window. Wiping sensitive form_data immediately ensures zero PII lingers
    // while preserving idempotency_key -> submitted_customer_id protection against retries!
    await dbRun(
        `UPDATE customer_registration_drafts
         SET status = 'completed',
             submitted_customer_id = ?,
             form_data = '{}',
             upload_references = '{}',
             updated_at = ?,
             expires_at = ?
         WHERE id = ?`,
        [customerId, nowSql(), computeExpiresAtSql(1), row.id]
    );
}

/**
 * Explicitly discard a draft and delete all its temporary files.
 */
async function discardDraft(draftToken, owner) {
    const row = await getOwnedDraftRow(draftToken, owner);
    if (!row) return false;

    const uploadRefs = decryptPayload(row.upload_references, {});
    for (const field of ALLOWED_UPLOAD_FIELDS) {
        if (uploadRefs[field] && uploadRefs[field].filename) {
            safeDeleteDraftFile(uploadRefs[field].filename);
        }
    }

    await dbRun('DELETE FROM customer_registration_drafts WHERE id = ?', [row.id]);
    return true;
}

function safeDeleteDraftFile(filename) {
    try {
        if (!filename) return;
        const target = safePathResolve(DRAFT_UPLOAD_DIR, path.basename(filename));
        if (target && fs.existsSync(target)) {
            fs.unlinkSync(target);
        }
    } catch (err) {
        logger.warn('[REG-DRAFT] Failed to delete temp file:', err.message);
    }
}

/**
 * Scheduled cleanup of expired drafts and orphaned temp files.
 */
async function cleanupExpiredDrafts() {
    try {
        await ensureTableExists();
        const now = nowSql();
        const expiredRows = await dbAll(
            `SELECT id, upload_references FROM customer_registration_drafts WHERE expires_at <= ?`,
            [now]
        );

        let deletedFiles = 0;
        for (const row of expiredRows) {
            const refs = decryptPayload(row.upload_references, {});
            for (const field of ALLOWED_UPLOAD_FIELDS) {
                if (refs[field] && refs[field].filename) {
                    safeDeleteDraftFile(refs[field].filename);
                    deletedFiles++;
                }
            }
        }

        const delRes = await dbRun(
            `DELETE FROM customer_registration_drafts WHERE expires_at <= ?`,
            [now]
        );

        // Also clean orphaned files older than DRAFT_TTL_DAYS not referenced by any active draft
        if (fs.existsSync(DRAFT_UPLOAD_DIR)) {
            const activeRows = await dbAll(
                `SELECT upload_references FROM customer_registration_drafts WHERE status IN ('draft', 'submitting')`
            );
            const activeFilenames = new Set();
            for (const r of activeRows) {
                const refs = decryptPayload(r.upload_references, {});
                for (const field of ALLOWED_UPLOAD_FIELDS) {
                    if (refs[field] && refs[field].filename) {
                        activeFilenames.add(path.basename(refs[field].filename));
                    }
                }
            }

            const files = fs.readdirSync(DRAFT_UPLOAD_DIR);
            const cutoffMs = Date.now() - 24 * 60 * 60 * 1000; // 24h grace for unreferenced files
            for (const file of files) {
                if (activeFilenames.has(file)) continue;
                const fullPath = safePathResolve(DRAFT_UPLOAD_DIR, file);
                if (!fullPath) continue;
                try {
                    const stat = fs.statSync(fullPath);
                    if (stat.isFile() && stat.mtimeMs < cutoffMs) {
                        fs.unlinkSync(fullPath);
                        deletedFiles++;
                    }
                } catch (_) {}
            }
        }

        if ((delRes.changes || 0) > 0 || deletedFiles > 0) {
            logger.info(`[REG-DRAFT] Cleanup finished: ${delRes.changes || 0} expired draft(s), ${deletedFiles} temp file(s) removed.`);
        }
        return { deletedDrafts: delRes.changes || 0, deletedFiles };
    } catch (err) {
        logger.error('[REG-DRAFT] Error during expired draft cleanup:', err.message);
        return { deletedDrafts: 0, deletedFiles: 0, error: err.message };
    }
}

module.exports = {
    DRAFT_UPLOAD_DIR,
    ALLOWED_UPLOAD_FIELDS,
    encryptPayload,
    decryptPayload,
    getOwnerContext,
    getActiveDraft,
    getOwnedDraftRow,
    saveDraft,
    attachDraftFile,
    removeDraftFile,
    getDraftFilePath,
    promoteDraftFiles,
    acquireSubmissionLock,
    releaseSubmissionLock,
    completeAndCleanupDraft,
    discardDraft,
    cleanupExpiredDrafts,
    formatDraftForClient
};
