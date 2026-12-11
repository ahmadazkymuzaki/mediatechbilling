const express = require('express');
const router = express.Router();
const portal = require('../services/isolirPortal');
const stage = require('../services/isolirStage');
const upstream = require('../services/upstreamAlert');
const dbService = require('../services/dbService');
const logger = require('../config/logger');
const { getSetting } = require('../config/settingsManager');

const listRouters = () => dbService.dbAll('SELECT * FROM routers WHERE is_active = 1 ORDER BY id').catch(() => []);

async function connectTo(routerId) {
    const row = (await listRouters()).find((r) => String(r.id) === String(routerId));
    if (!row) throw Object.assign(new Error('Pilih router terlebih dahulu.'), { status: 400 });
    const conn = await require('../config/mikrotik').getMikrotikConnection(row);
    if (!conn) throw Object.assign(new Error(`Router ${row.name} tidak bisa dihubungi.`), { status: 502 });
    return conn;
}

const handle = (action) => async (req, res) => {
    try {
        res.json({ success: true, ...(await action(req)) });
    } catch (error) {
        if (!error.status) logger.error(`[ISOLIR] ${error.message}`);
        res.status(error.status || 500).json({ success: false, message: error.status ? error.message : `MikroTik menolak perintah: ${error.message}` });
    }
};

router.get('/', async (req, res) => {
    const routers = (await listRouters()).map((r) => ({ id: r.id, name: r.name }));
    res.render('admin/billing/isolir-portal', {
        title: 'Portal Isolir PPPoE', page: 'isolir_portal', path: req.originalUrl,
        config: portal.config(), routers, profile: getSetting('isolir_profile', 'isolir'),
        promo: portal.promo(),
        upstream: upstream.status(),
        views: await require('../services/isolirViews').list().catch(() => [])
    });
});

// Simpan isian dan tampilkan script; belum menyentuh router
router.post('/script', handle(async (req) => {
    const cfg = { ...portal.config(), ...portal.validate(req.body) };
    portal.save(cfg);
    return { script: portal.script(cfg) };
}));

router.post('/apply', handle(async (req) => {
    const cfg = { ...portal.config(), ...portal.validate(req.body) };
    const previous = await portal.apply(await connectTo(cfg.routerId), cfg);
    Object.assign(cfg, { enabled: true, previousProfile: previous || cfg.previousProfile });
    portal.save(cfg);
    const listening = !!(await portal.startRedirect(cfg));
    logger.info(`[ISOLIR] aturan dipasang di router ${cfg.routerId} oleh ${req.session?.adminUser || 'admin'}`);
    return { message: listening ? 'Aturan terpasang di MikroTik.' : `Aturan terpasang, tetapi port pengalih ${cfg.redirectPort} gagal dibuka di server. Ganti portnya.` };
}));

router.post('/remove', handle(async (req) => {
    const cfg = portal.config();
    const removed = await portal.removeTagged(await connectTo(req.body.routerId || cfg.routerId));
    portal.save({ ...cfg, enabled: false });
    await portal.startRedirect({ ...cfg, enabled: false });
    logger.info(`[ISOLIR] ${removed} aturan dihapus oleh ${req.session?.adminUser || 'admin'}`);
    return { message: `${removed} aturan dihapus. Profil PPPoE dan pool IP dibiarkan.` };
}));

// Daftar situs yang tetap boleh dibuka pelanggan isolir
router.post('/allow', handle(async (req) => {
    const domains = portal.parseDomains(req.body.allowDomains);
    const routerId = req.body.routerId || portal.config().routerId;
    portal.save({ ...portal.config(), routerId, allowDomains: domains.join('\n') });
    const result = await portal.allowDomains(await connectTo(routerId), domains);
    logger.info(`[ISOLIR] ${result.count} domain diizinkan (daftar ${result.list}) oleh ${req.session?.adminUser || 'admin'}`);
    return { message: `${result.count} domain ditambahkan ke daftar "${result.list}"${result.bySubdomain ? ', termasuk subdomainnya' : ' (subdomain tidak ikut)'}. Sambungkan ulang HP pelanggan lalu coba.` };
}));

router.post('/allow/remove', handle(async (req) => {
    const removed = await portal.removeAllowed(await connectTo(req.body.routerId || portal.config().routerId));
    return { message: `${removed} entri daftar izin dihapus.` };
}));

// Mode pengingat: lambatkan dan ingatkan sampai dibayar, tanpa blokir
router.post('/reminder', handle(async (req) => {
    const cfg = { ...portal.config(), ...portal.validateReminder(req.body) };
    const conn = await connectTo(cfg.routerId);
    const result = await portal.applyReminder(conn, cfg, cfg.reminder, (state) => { cfg.reminder = state; portal.save(cfg); });
    cfg.enabled = true;
    portal.save(cfg);
    const listening = !!(await portal.startRedirect(cfg));
    logger.info(`[ISOLIR] mode pengingat ${cfg.reminderRate} dipasang oleh ${req.session?.adminUser || 'admin'}`);
    if (!listening) return { message: `Aturan terpasang, tetapi port pengalih ${cfg.redirectPort} gagal dibuka di server. Ganti portnya lalu aktifkan lagi.` };
    return { message: `Mode pengingat aktif: ${cfg.reminderRate}. ${result.disabled} aturan blokir dimatikan. Batas berlaku untuk semua IP di daftar isolir, statis maupun dinamis.` };
}));

router.post('/reminder/off', handle(async (req) => {
    const conn = await connectTo(req.body.routerId || portal.config().routerId);
    // tahap blokir bergantung pada mode pengingat, jadi ikut dimatikan
    if (portal.config().stage) await stage.disable(conn);
    const cfg = portal.config();
    await portal.removeReminder(conn, cfg.reminder);
    portal.save({ ...cfg, reminder: null, enabled: false });
    await portal.startRedirect({ ...cfg, enabled: false });
    logger.info(`[ISOLIR] mode pengingat dimatikan oleh ${req.session?.adminUser || 'admin'}`);
    return { message: 'Kembali ke mode blokir. Sambungkan ulang PPPoE pelanggan yang diisolir.' };
}));

// Isolir bertahap: setelah N hari dilambatkan, diblokir total
router.post('/stage', handle(async (req) => {
    const cfg = portal.config();
    await stage.enable(await connectTo(cfg.routerId), cfg, String(req.body.stageDays || '').trim());
    await stage.run();
    logger.info(`[ISOLIR] blokir bertahap ${req.body.stageDays} hari dinyalakan oleh ${req.session?.adminUser || 'admin'}`);
    return { message: `Blokir bertahap aktif: pelanggan isolir diblokir total setelah ${req.body.stageDays} hari. Yang sudah terisolir dihitung mulai sekarang.` };
}));

router.post('/stage/off', handle(async () => {
    const moved = await stage.disable(await connectTo(portal.config().routerId));
    return { message: `Blokir bertahap dimatikan. ${moved} akun kembali ke profil isolir biasa.` };
}));

// Banner promosi di halaman isolir
router.post('/promo', handle(async (req) => {
    const value = portal.validatePromo(req.body);
    portal.savePromo(value);
    return { message: value.enabled ? 'Banner disimpan dan tampil di halaman isolir.' : 'Banner disimpan, tetapi belum ditampilkan (kotak "Tampilkan" belum dicentang).' };
}));

// Pengumuman gangguan upstream (iForte down, trafik pindah ke jalur cadangan)
router.post('/gangguan', handle(async (req) => {
    const value = upstream.validate(req.body);
    upstream.save({ ...upstream.config(), ...value });
    return { message: value.mode === 'auto' ? 'Pengaturan disimpan. Pemantauan otomatis aktif: dicek tiap 30 detik.' : 'Pengaturan disimpan. Pemantauan otomatis mati.' };
}));

router.post('/gangguan/on', handle(async () => {
    const cfg = upstream.config();
    if (!cfg.routerId) throw Object.assign(new Error('Simpan pengaturan (pilih router) dulu.'), { status: 400 });
    upstream.save({ ...cfg, forced: true });
    try {
        await upstream.activate(await connectTo(cfg.routerId), 'manual');
    } catch (error) {
        upstream.save({ ...upstream.config(), forced: false });
        throw error;
    }
    return { message: 'Pengumuman dinyalakan manual. Pelanggan yang membuka situs HTTP akan melihatnya sekali per interval.' };
}));

router.post('/gangguan/off', handle(async () => {
    const cfg = upstream.config();
    const conn = cfg.routerId ? await connectTo(cfg.routerId).catch(() => null) : null;
    const removed = await upstream.deactivate(conn);
    return { message: conn ? `Pengumuman dimatikan. ${removed} aturan dihapus dari router.` : 'Pengumuman dimatikan di billing, tetapi router tidak terjangkau: hapus aturan berkomentar MTD-GANGGUAN secara manual.' };
}));

router.get('/gangguan/status', handle(async () => ({ status: upstream.status() })));

module.exports = router;
