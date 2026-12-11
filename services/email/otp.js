// Kode OTP lewat email dan daftar email yang sudah diverifikasi.
// Kode hanya disimpan sebagai HMAC, sekali pakai, dan tidak pernah ditulis ke log.
const crypto = require('crypto');
const { dbGet, dbRun, dbAll } = require('../dbService');
const { getJwtSecret, timingSafeEqualStr } = require('../../utils/securityConfig');
const settings = require('./settings');
const sender = require('./sender');
const templates = require('./templates');

let ready = null;
function ensureSchema() {
    if (!ready) {
        ready = (async () => {
            await dbRun(`CREATE TABLE IF NOT EXISTS email_otps (
                id INTEGER PRIMARY KEY AUTOINCREMENT, purpose TEXT NOT NULL, role TEXT NOT NULL, account_id TEXT NOT NULL,
                target TEXT NOT NULL, code_hash TEXT NOT NULL, ip TEXT, attempts INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`);
            await dbRun('CREATE INDEX IF NOT EXISTS idx_email_otps_account ON email_otps (role, account_id, purpose, created_at)');
            await dbRun(`CREATE TABLE IF NOT EXISTS verified_emails (
                role TEXT NOT NULL, account_id TEXT NOT NULL, email TEXT NOT NULL, phone TEXT,
                verified_at TEXT NOT NULL, PRIMARY KEY (role, account_id))`);
        })().catch((e) => { ready = null; throw e; });
    }
    return ready;
}

/** Catatan aktivitas ke log keamanan yang sudah ada. Tidak pernah memuat kode atau password. */
async function audit(req, event, role, accountId, details) {
    try {
        await require('../auditService').logSecurityEvent(req, event, String(role).toUpperCase(), accountId, details);
    } catch (_) { /* pencatatan tidak boleh menggagalkan login */ }
}

const hash = (purpose, role, accountId, code) => crypto.createHmac('sha256', getJwtSecret())
    .update(`email-otp|${purpose}|${role}|${accountId}|${code}`).digest('hex');

// Permintaan serentak untuk akun yang sama (klik ganda) diproses berurutan.
const queues = new Map();
function locked(key, task) {
    const next = (queues.get(key) || Promise.resolve()).then(task, task);
    const tail = next.catch(() => {}).then(() => { if (queues.get(key) === tail) queues.delete(key); });
    queues.set(key, tail);
    return next;
}

/**
 * Terbitkan dan kirim satu kode. `deliver(code, minutes)` mengembalikan {ok, error}.
 * Selama masa tunggu, permintaan ulang memakai kode yang sudah terkirim (tidak mengirim lagi).
 * background=true: langsung kembali tanpa menunggu server email (dipakai saat login); kegagalan
 * hanya tercatat di riwayat pengiriman dan log keamanan, dan tidak memasang masa tunggu.
 */
function issue({ purpose, role, accountId, target, ip = '', deliver, req, length, background = false }) {
    const id = String(accountId);
    return locked(`${role}:${id}:${purpose}`, async () => {
        await ensureSchema();
        const cfg = (await settings.get()).otp;
        const now = Date.now();
        const live = await dbGet(`SELECT created_at FROM email_otps WHERE purpose = ? AND role = ? AND account_id = ? AND target = ?
            AND status IN ('sent','pending') AND expires_at > ? ORDER BY id DESC LIMIT 1`, [purpose, role, id, target, now]);
        if (live && now - live.created_at < cfg.cooldownSeconds * 1000) {
            return { ok: true, reused: true, retryAfter: Math.ceil((live.created_at + cfg.cooldownSeconds * 1000 - now) / 1000) };
        }
        // Batas per akun dan per IP; batas IP longgar karena banyak pelanggan berbagi IP (CGNAT).
        const since = now - 3600 * 1000;
        const byAccount = await dbGet('SELECT COUNT(*) n FROM email_otps WHERE role = ? AND account_id = ? AND purpose = ? AND created_at > ?', [role, id, purpose, since]);
        const byIp = ip ? await dbGet('SELECT COUNT(*) n FROM email_otps WHERE ip = ? AND created_at > ?', [ip, since]) : { n: 0 };
        if (byAccount.n >= cfg.maxPerAccountHour || byIp.n >= cfg.maxPerIpHour) {
            await audit(req, 'EMAIL_OTP_RATE_LIMITED', role, id, `Batas pengiriman ${purpose} tercapai`);
            return { ok: false, reason: 'limit', error: 'Terlalu banyak permintaan kode. Coba lagi nanti.' };
        }

        const digits = length || cfg.length;
        const code = String(crypto.randomInt(0, 10 ** digits)).padStart(digits, '0');
        await dbRun("UPDATE email_otps SET status = 'replaced' WHERE purpose = ? AND role = ? AND account_id = ? AND status IN ('sent','pending')", [purpose, role, id]);
        const row = await dbRun(`INSERT INTO email_otps (purpose, role, account_id, target, code_hash, ip, status, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
            [purpose, role, id, target, hash(purpose, role, id, code), ip, now, now + cfg.ttlMinutes * 60 * 1000]);
        await audit(req, 'EMAIL_OTP_REQUESTED', role, id, `Permintaan kode ${purpose}`);

        const finish = async () => {
            let result;
            try { result = await deliver(code, cfg.ttlMinutes); } catch (_) { result = { ok: false, error: 'Pengiriman gagal.' }; }
            // Hanya baris yang masih menunggu: kode yang sudah diganti tidak boleh hidup lagi.
            await dbRun("UPDATE email_otps SET status = ? WHERE id = ? AND status = 'pending'", [result.ok ? 'sent' : 'failed', row.lastID]);
            await dbRun('DELETE FROM email_otps WHERE created_at < ?', [now - 2 * 86400 * 1000]);
            await audit(req, result.ok ? 'EMAIL_OTP_SENT' : 'EMAIL_OTP_SEND_FAILED', role, id, result.ok ? `Kode ${purpose} terkirim` : `Kode ${purpose} gagal: ${result.error}`);
            return result;
        };
        if (background) {
            finish().catch((e) => console.error('[EMAIL-OTP] pengiriman latar belakang gagal:', e.message));
            return { ok: true, queued: true, retryAfter: cfg.cooldownSeconds };
        }
        const sent = await finish();
        return sent.ok ? { ok: true, retryAfter: cfg.cooldownSeconds } : { ok: false, reason: 'delivery', error: sent.error };
    });
}

/** Kirim kode lewat email memakai template jenis tertentu. */
function emailCode({ template, email, ...rest }) {
    return issue({
        ...rest,
        target: email,
        deliver: async (code, minutes) => sender.send(template, email, templates.render(template, await settings.get(), { code, minutes })),
    });
}

/**
 * Periksa kode. consume=false hanya memeriksa (dipakai saat dua kode harus cocok sekaligus).
 * Mengembalikan {ok, target} atau {ok:false}.
 */
async function verify({ purpose, role, accountId, code, consume = true, req }) {
    await ensureSchema();
    const id = String(accountId);
    const cfg = (await settings.get()).otp;
    const row = await dbGet('SELECT * FROM email_otps WHERE purpose = ? AND role = ? AND account_id = ? ORDER BY id DESC LIMIT 1', [purpose, role, id]);
    if (!row || row.status !== 'sent') return { ok: false };
    if (row.expires_at <= Date.now()) {
        await dbRun("UPDATE email_otps SET status = 'expired' WHERE id = ?", [row.id]);
        await audit(req, 'EMAIL_OTP_EXPIRED', role, id, `Kode ${purpose} kedaluwarsa`);
        return { ok: false };
    }
    // Jatah percobaan diambil dulu secara atomik, supaya tebakan serentak tidak melewati batas.
    const slot = await dbRun("UPDATE email_otps SET attempts = attempts + 1 WHERE id = ? AND status = 'sent' AND attempts < ?", [row.id, cfg.maxAttempts]);
    if (!slot.changes) return { ok: false };
    if (!timingSafeEqualStr(row.code_hash, hash(purpose, role, id, String(code || '').trim()))) {
        const locks = await dbRun("UPDATE email_otps SET status = 'locked' WHERE id = ? AND status = 'sent' AND attempts >= ?", [row.id, cfg.maxAttempts]);
        await audit(req, locks.changes ? 'EMAIL_OTP_LOCKED' : 'EMAIL_OTP_VERIFY_FAILED', role, id, `Kode ${purpose} salah`);
        return { ok: false };
    }
    if (!consume) {
        await dbRun('UPDATE email_otps SET attempts = attempts - 1 WHERE id = ?', [row.id]);
        return { ok: true, target: row.target };
    }
    const used = await dbRun("UPDATE email_otps SET status = 'used' WHERE id = ? AND status = 'sent'", [row.id]);
    if (!used.changes) return { ok: false };
    await audit(req, 'EMAIL_OTP_VERIFIED', role, id, `Kode ${purpose} benar`);
    return { ok: true, target: row.target };
}

async function getVerified(role, accountId) {
    await ensureSchema();
    return dbGet('SELECT * FROM verified_emails WHERE role = ? AND account_id = ?', [role, String(accountId)]);
}

async function listVerified() {
    await ensureSchema();
    return dbAll('SELECT role, account_id, email, verified_at FROM verified_emails');
}

async function setVerified(role, accountId, email, phone, req) {
    const old = await getVerified(role, accountId);
    await dbRun('INSERT OR REPLACE INTO verified_emails (role, account_id, email, phone, verified_at) VALUES (?, ?, ?, ?, ?)',
        [role, String(accountId), email, phone || null, new Date().toISOString()]);
    await audit(req, old ? 'EMAIL_CHANGED' : 'EMAIL_VERIFIED', role, accountId,
        `${old ? sender.mask(old.email) + ' -> ' : ''}${sender.mask(email)}`);
}

async function removeVerified(role, accountId, req) {
    await ensureSchema();
    await dbRun('DELETE FROM verified_emails WHERE role = ? AND account_id = ?', [role, String(accountId)]);
    await audit(req, 'EMAIL_REMOVED', role, accountId, 'Email terverifikasi dihapus');
}

/** Apakah Email OTP bisa dipakai di portal ini sekarang. */
async function available(portal) {
    const s = await settings.get();
    return Boolean(s.otp.enabled && s.otp.portals[portal] && sender.configured(s));
}

module.exports = { issue, emailCode, verify, getVerified, listVerified, setVerified, removeVerified, available, audit };
