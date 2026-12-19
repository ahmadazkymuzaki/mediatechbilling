const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');

const DEFAULT_ENV_PATH = path.resolve(process.cwd(), '.env');
const ENV_BACKUP_DIR = path.resolve(process.cwd(), 'backups', 'env');
const MAX_BACKUPS = 15;

/**
 * Strict allowlist of Payment Gateway environment variables that may be
 * modified through the Admin Dashboard. Prevents arbitrary .env mutation.
 */
const ALLOWED_PAYMENT_ENV_KEYS = new Set([
    // Tripay
    'TRIPAY_MODE',
    'TRIPAY_API_KEY',
    'TRIPAY_PRIVATE_KEY',
    'TRIPAY_MERCHANT_CODE',
    // Midtrans
    'MIDTRANS_MODE',
    'MIDTRANS_SERVER_KEY',
    'MIDTRANS_CLIENT_KEY',
    'MIDTRANS_MERCHANT_ID',
    // Xendit
    'XENDIT_MODE',
    'XENDIT_API_KEY',
    'XENDIT_PUBLIC_KEY',
    'XENDIT_CALLBACK_TOKEN'
]);

// In-process mutex queue to prevent concurrent .env write races
let writeQueue = Promise.resolve();

function formatEnvValue(val) {
    const str = String(val ?? '');
    if (str === '') return '';
    // Reject NUL bytes
    if (str.includes('\0')) {
        throw new Error('Nilai environment tidak boleh mengandung NUL byte.');
    }
    if (/[\s#"'=`\\]/.test(str) || str.includes('\n') || str.includes('\r')) {
        const escaped = str
            .replace(/\\/g, '\\\\')
            .replace(/"/g, '\\"')
            .replace(/\r/g, '\\r')
            .replace(/\n/g, '\\n');
        return `"${escaped}"`;
    }
    return str;
}

/**
 * Parse current .env file into key-value object without mutating process.env.
 */
function readEnvFile(envPath = DEFAULT_ENV_PATH) {
    try {
        if (!fs.existsSync(envPath)) return {};
        const raw = fs.readFileSync(envPath, 'utf8');
        return dotenv.parse(raw);
    } catch (err) {
        throw new Error(`Gagal membaca file .env: ${err.message}`);
    }
}

/**
 * Create a timestamped backup of .env before modification and prune old backups.
 */
function backupEnvFile(envPath = DEFAULT_ENV_PATH, backupDir = ENV_BACKUP_DIR) {
    if (!fs.existsSync(envPath)) return null;
    if (!fs.existsSync(backupDir)) {
        fs.mkdirSync(backupDir, { recursive: true });
    }
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const backupName = `.env.bak.${ts}.${crypto.randomBytes(3).toString('hex')}`;
    const backupPath = path.join(backupDir, backupName);
    fs.copyFileSync(envPath, backupPath);
    try { fs.chmodSync(backupPath, 0o600); } catch (_) {}

    // Prune older backups
    try {
        const files = fs.readdirSync(backupDir)
            .filter((f) => f.startsWith('.env.bak.'))
            .map((f) => ({ name: f, full: path.join(backupDir, f), mtime: fs.statSync(path.join(backupDir, f)).mtimeMs }))
            .sort((a, b) => b.mtime - a.mtime);
        for (const old of files.slice(MAX_BACKUPS)) {
            try { fs.unlinkSync(old.full); } catch (_) {}
        }
    } catch (_) {}

    return backupPath;
}

/**
 * Atomically update allowlisted Payment Gateway variables in .env while preserving
 * all comments, blank lines, and unrelated variables.
 *
 * @param {Object<string, string|null>} updates - Map of ENV_KEY -> new value (null or '' clears value)
 * @param {Object} [options]
 * @param {string} [options.envPath] - Custom path (for automated tests only)
 * @param {string} [options.backupDir] - Custom backup dir (for automated tests only)
 * @returns {Promise<{ updatedKeys: string[], backupPath: string|null }>}
 */
function updatePaymentEnvVars(updates, options = {}) {
    const task = async () => {
        const envPath = options.envPath ? path.resolve(options.envPath) : DEFAULT_ENV_PATH;
        const backupDir = options.backupDir ? path.resolve(options.backupDir) : ENV_BACKUP_DIR;
        const entries = Object.entries(updates || {});

        if (entries.length === 0) {
            return { updatedKeys: [], backupPath: null };
        }

        // 1. Strict allowlist enforcement
        for (const [key] of entries) {
            if (!ALLOWED_PAYMENT_ENV_KEYS.has(key)) {
                throw new Error(`Variabel environment "${key}" tidak diizinkan diubah melalui modul Payment Gateway.`);
            }
        }

        // 2. Read existing .env preserving structure, comments & unrelated vars
        const originalContent = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
        const eol = originalContent.includes('\r\n') ? '\r\n' : '\n';
        const lines = originalContent.length > 0 ? originalContent.split(/\r?\n/) : [];

        const keyLineIndices = new Map();
        lines.forEach((line, idx) => {
            const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=/);
            if (m) {
                if (!keyLineIndices.has(m[1])) keyLineIndices.set(m[1], []);
                keyLineIndices.get(m[1]).push(idx);
            }
        });

        const updatedKeys = [];
        const indicesToRemove = new Set();
        for (const [key, rawVal] of entries) {
            const valStr = (rawVal === null || rawVal === undefined) ? '' : String(rawVal).trim();
            const newLine = `${key}=${formatEnvValue(valStr)}`;

            const existingIndices = keyLineIndices.get(key);
            if (existingIndices && existingIndices.length > 0) {
                const firstIdx = existingIndices[0];
                if (lines[firstIdx] !== newLine || existingIndices.length > 1) {
                    lines[firstIdx] = newLine;
                    for (let d = 1; d < existingIndices.length; d++) {
                        indicesToRemove.add(existingIndices[d]);
                    }
                    updatedKeys.push(key);
                }
            } else {
                // Trim trailing blank lines before appending cleanly
                while (lines.length > 0 && lines[lines.length - 1] === '') {
                    lines.pop();
                }
                lines.push(newLine);
                keyLineIndices.set(key, [lines.length - 1]);
                updatedKeys.push(key);
            }
        }

        const dedupedLines = indicesToRemove.size > 0
            ? lines.filter((_, idx) => !indicesToRemove.has(idx))
            : lines;
        const finalContent = dedupedLines.join(eol).replace(/(\r?\n)+$/, '') + eol;

        // 3. Validate generated content parses cleanly & contains all expected values
        const parsedCheck = dotenv.parse(finalContent);
        for (const [key, rawVal] of entries) {
            const expected = (rawVal === null || rawVal === undefined) ? '' : String(rawVal).trim();
            if (String(parsedCheck[key] ?? '') !== expected) {
                throw new Error(`Validasi hasil penulisan .env gagal untuk variabel ${key}.`);
            }
        }

        // 4. Backup existing .env before writing
        const backupPath = backupEnvFile(envPath, backupDir);

        // 5. Atomic write via temp file in same directory + rename
        const envDir = path.dirname(envPath);
        const tmpPath = path.join(envDir, `.env.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);

        try {
            fs.writeFileSync(tmpPath, finalContent, { encoding: 'utf8', mode: 0o600 });
            try { fs.chmodSync(tmpPath, 0o600); } catch (_) {}

            // Verify temp file on disk before swap
            const diskVerify = dotenv.parse(fs.readFileSync(tmpPath, 'utf8'));
            for (const [key, rawVal] of entries) {
                const expected = (rawVal === null || rawVal === undefined) ? '' : String(rawVal).trim();
                if (String(diskVerify[key] ?? '') !== expected) {
                    throw new Error(`Verifikasi file sementara .env gagal untuk ${key}.`);
                }
            }

            // Atomic swap (fallback direct write jika .env adalah Docker bind-mount / file lock EBUSY/EXDEV/EPERM)
            try {
                fs.renameSync(tmpPath, envPath);
            } catch (renameErr) {
                if (renameErr && ['EBUSY', 'EXDEV', 'EPERM'].includes(renameErr.code)) {
                    fs.writeFileSync(envPath, finalContent, { encoding: 'utf8', mode: 0o600 });
                    try { fs.unlinkSync(tmpPath); } catch (_) {}
                } else {
                    throw renameErr;
                }
            }
            try { fs.chmodSync(envPath, 0o600); } catch (_) {}
        } catch (writeErr) {
            try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
            throw new Error(`Gagal menulis file .env secara atomik: ${writeErr.message}`);
        }

        // 6. Only update runtime process.env AFTER disk write succeeds (when targeting main .env)
        if (!options.envPath || path.resolve(options.envPath) === DEFAULT_ENV_PATH) {
            for (const [key, rawVal] of entries) {
                const valStr = (rawVal === null || rawVal === undefined) ? '' : String(rawVal).trim();
                process.env[key] = valStr;
            }
        }

        return { updatedKeys, backupPath };
    };

    // Serialize through mutex queue so concurrent saves never race
    const run = writeQueue.then(task, task);
    writeQueue = run.catch(() => {});
    return run;
}

module.exports = {
    DEFAULT_ENV_PATH,
    ALLOWED_PAYMENT_ENV_KEYS,
    readEnvFile,
    updatePaymentEnvVars,
    backupEnvFile
};
