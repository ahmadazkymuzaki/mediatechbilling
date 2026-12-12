/**
 * Token akses GIS (read-only). Token acak 256-bit, hanya hash yang disimpan, bisa kedaluwarsa dan dicabut.
 * Token tidak pernah memberi akses tulis dan SELALU menyamarkan nama pelanggan.
 */
const crypto = require('crypto');
const { GisError } = require('./repository');

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const PURPOSES = ['google_earth', 'google_maps'];
const MAX_DAYS = 365;
const DEFAULT_DAYS = 90;
const ALLOWED_LAYERS = ['customers', 'odc', 'odp', 'poles', 'backbone', 'feeder', 'cables', 'pop', 'olt', 'ap', 'imported'];
// Secara bawaan pelanggan TIDAK ikut tautan token; harus dipilih eksplisit (namanya tetap disamarkan)
const DEFAULT_LAYERS = ['odc', 'odp', 'poles', 'backbone', 'feeder', 'cables', 'pop'];

const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');

async function createToken(repo, { label, purpose = 'google_earth', layers = null, days = DEFAULT_DAYS, actor = null } = {}) {
    if (!PURPOSES.includes(purpose)) throw new GisError('Tujuan token tidak valid', 'BAD_REQUEST', 400);
    const d = Math.min(Math.max(parseInt(days, 10) || DEFAULT_DAYS, 1), MAX_DAYS);
    const scopeLayers = layers && layers.length ? layers : DEFAULT_LAYERS;
    if (!Array.isArray(scopeLayers) || !scopeLayers.every((l) => ALLOWED_LAYERS.includes(l))) throw new GisError('Layer token tidak valid', 'BAD_REQUEST', 400);
    const token = crypto.randomBytes(32).toString('base64url');
    const expires = new Date(Date.now() + d * 86400000).toISOString().replace('T', ' ').slice(0, 19);
    const r = await repo.g.run(
        `INSERT INTO gis_access_tokens(token_hash, token_prefix, label, purpose, scope_json, expires_at, created_by) VALUES (?,?,?,?,?,?,?)`,
        [hash(token), token.slice(0, 6), String(label || '').slice(0, 100) || null, purpose, JSON.stringify({ layers: scopeLayers }), expires, actor]);
    await repo.audit({ actor, action: 'token.created', details: { id: r.lastID, purpose, layers: scopeLayers, expires_at: expires } });
    return { id: r.lastID, token, expires_at: expires, layers: scopeLayers, purpose };
}

/** Kembalikan baris token yang valid, atau null (alasan sengaja tidak dibedakan agar tidak jadi oracle). */
async function verifyToken(repo, token, purpose = null) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
    const row = await repo.g.get(`SELECT * FROM gis_access_tokens WHERE token_hash = ?`, [hash(token)]);
    if (!row || row.revoked_at) return null;
    if (row.expires_at && Date.parse(row.expires_at.replace(' ', 'T') + 'Z') < Date.now()) return null;
    if (purpose && row.purpose !== purpose) return null;
    // catat pemakaian tanpa menghalangi respons
    repo.g.run(`UPDATE gis_access_tokens SET last_used_at = datetime('now'), use_count = use_count + 1 WHERE id = ?`, [row.id]).catch(() => {});
    const scope = row.scope_json ? JSON.parse(row.scope_json) : {};
    return { id: row.id, purpose: row.purpose, layers: scope.layers || DEFAULT_LAYERS };
}

async function listTokens(repo) {
    const rows = await repo.g.all(`SELECT id, token_prefix, label, purpose, scope_json, expires_at, revoked_at, created_by, last_used_at, use_count, created_at FROM gis_access_tokens ORDER BY id DESC LIMIT 200`);
    return rows.map((r) => ({ ...r, layers: JSON.parse(r.scope_json || '{}').layers || [], scope_json: undefined, active: !r.revoked_at && (!r.expires_at || Date.parse(r.expires_at.replace(' ', 'T') + 'Z') > Date.now()) }));
}

async function revokeToken(repo, id, actor) {
    const r = await repo.g.run(`UPDATE gis_access_tokens SET revoked_at = datetime('now') WHERE id = ? AND revoked_at IS NULL`, [parseInt(id, 10) || 0]);
    if (r.changes !== 1) throw new GisError('Token tidak ditemukan atau sudah dicabut', 'NOT_FOUND', 404);
    await repo.audit({ actor, action: 'token.revoked', details: { id: Number(id) } });
    return { id: Number(id), revoked: true };
}

module.exports = { createToken, verifyToken, listTokens, revokeToken, TOKEN_RE, DEFAULT_LAYERS, ALLOWED_LAYERS };
