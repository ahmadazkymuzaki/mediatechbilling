/**
 * NOC Credential Encryption (AES-256-GCM) & Log Redaction Helper
 * Credential perangkat tidak pernah disimpan dalam plaintext atau diekspos ke browser/log.
 */
const crypto = require('crypto');

const SECRET_KEYS_PATTERN = /(pass(word)?|secret|token|community|apikey|api_key|private_key|auth)/i;

function getMasterKey() {
    const raw = process.env.NOC_CREDENTIAL_KEY
        || process.env.SECRET_ENCRYPTION_KEY
        || process.env.SESSION_SECRET
        || 'mediatech-noc-fallback-derive-key-set-env-in-prod';
    return crypto.createHash('sha256').update(String(raw)).digest();
}

function encryptSecret(plaintext) {
    if (plaintext === null || plaintext === undefined || String(plaintext) === '') return null;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getMasterKey(), iv);
    const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptSecret(encoded) {
    if (!encoded || typeof encoded !== 'string') return '';
    if (!encoded.startsWith('v1:')) return '';
    const parts = encoded.split(':');
    if (parts.length !== 4) return '';
    try {
        const iv = Buffer.from(parts[1], 'base64');
        const tag = Buffer.from(parts[2], 'base64');
        const ciphertext = Buffer.from(parts[3], 'base64');
        const decipher = crypto.createDecipheriv('aes-256-gcm', getMasterKey(), iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch (_) {
        return '';
    }
}

function redactSafeParams(obj, depth = 0) {
    if (depth > 5 || obj === null || obj === undefined) return obj;
    if (Array.isArray(obj)) return obj.map((v) => redactSafeParams(v, depth + 1));
    if (typeof obj !== 'object') return obj;
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        if (SECRET_KEYS_PATTERN.test(k)) {
            out[k] = '[REDACTED]';
        } else {
            out[k] = redactSafeParams(v, depth + 1);
        }
    }
    return out;
}

module.exports = {
    encryptSecret,
    decryptSecret,
    redactSafeParams
};
