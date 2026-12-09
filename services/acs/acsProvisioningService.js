/**
 * Provisioning Management (baca: preset/provision/virtual parameter/file; tulis terbatas pada 1 device: tag).
 * TIDAK ada provisioning generik massal. Tag per device memicu preset yang sudah ada di ACS.
 */
const client = require('./acsClient');
const cache = require('./acsCache');
const audit = require('./acsAuditService');
const tasks = require('./acsTaskService');
const dbService = require('../dbService');
const { ensureSchema } = require('./acsSchema');
const { actionsAllowed } = require('./acsConfig');

const TAG_RE = /^[A-Za-z0-9_.\-]{1,64}$/;

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

async function overview() {
    return cache.remember('prov:overview', async () => {
        const [presets, provisions, virtuals, files] = await Promise.all(['presets', 'provisions', 'virtual_parameters', 'files'].map((n) => client.listCollection(n).catch((e) => ({ error: e.message }))));
        const arr = (x) => (Array.isArray(x) ? x : []);
        return {
            presets: arr(presets).map((p) => pick(p, ['_id', 'weight', 'channel', 'events', 'precondition', 'provision', 'provisionArgs'])),
            provisions: arr(provisions).map((p) => ({ _id: p._id, bytes: p.script ? String(p.script).length : 0 })),   // isi script tidak dikirim ke frontend
            virtualParameters: arr(virtuals).map((p) => ({ _id: p._id, bytes: p.script ? String(p.script).length : 0 })),
            files: arr(files).map((f) => pick(f, ['_id', 'length', 'uploadDate', 'metadata'])),
            errors: [presets, provisions, virtuals, files].filter((x) => x && x.error).map((x) => x.error)
        };
    }, 60000);
}

async function addTag(req, deviceId, tag) {
    if (!actionsAllowed()) throw new tasks.AcsError('Aksi tulis ke ACS lama dinonaktifkan', 403);
    if (!TAG_RE.test(String(tag))) throw new tasks.AcsError('Tag tidak valid');
    await client.addTag(deviceId, tag);
    await audit.log(req, 'TAG_ADD', { deviceId, detail: { tag } });
    cache.invalidateDevice(deviceId);
}
async function removeTag(req, deviceId, tag) {
    if (!actionsAllowed()) throw new tasks.AcsError('Aksi tulis ke ACS lama dinonaktifkan', 403);
    if (!TAG_RE.test(String(tag))) throw new tasks.AcsError('Tag tidak valid');
    await client.removeTag(deviceId, tag);
    await audit.log(req, 'TAG_REMOVE', { deviceId, detail: { tag } });
    cache.invalidateDevice(deviceId);
}

/** Riwayat provisioning = audit log tindakan provisioning + task terkait. */
async function history(limit = 100) {
    await ensureSchema();
    return dbService.dbAll("SELECT action, device_id, detail, actor, result, created_at FROM acs_audit_log WHERE action LIKE 'TAG_%' OR action LIKE 'LINK%' OR action='AUTO_LINK' ORDER BY id DESC LIMIT ?", [Math.min(Number(limit) || 100, 300)]);
}

module.exports = { overview, addTag, removeTag, history };
