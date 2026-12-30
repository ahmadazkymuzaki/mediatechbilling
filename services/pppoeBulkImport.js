/**
 * Impor massal akun PPPoE yang hanya ada di MikroTik (akun "ilegal") ke billing dengan data minimal,
 * supaya semua akun ter-audit di billing. Data lengkap (HP, alamat, foto) dilengkapi belakangan.
 *
 * - Nomor HP diisi nomor kosong unik 0000000xxx (tersimpan +62000000xxx). Nomor ini tidak valid untuk
 *   WhatsApp, jadi pesan ke pelanggan ini selalu dilewati.
 * - Bawaan ditandai gratis (is_free = 1, auto_suspension = 0): tidak dibuatkan tagihan dan tidak
 *   diisolir otomatis.
 * - Password PPPoE dibaca dari router di server; tidak dikirim ke browser.
 * - Router hanya dibaca. Tidak ada perubahan di MikroTik.
 */
const logger = require('../config/logger');

const db = () => require('./dbService');
const sync = () => require('./mikrotikSync');
const billing = () => require('../config/billing');

const MAX_ITEMS = 200;
const DEFAULT_BILLING_DAY = 20;

/** "20-DawirNusajati" -> "Dawir Nusajati" (sama dengan isian otomatis di modal Daftarkan). */
function nameFromUsername(username) {
    let name = String(username || '').replace(/^\d+[-_.\s]+/, '');
    name = name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_.]/g, ' ').replace(/\s+/g, ' ').trim();
    return name.split(' ').filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

const loginSlug = (name) => String(name || '').toLowerCase().replace(/\s+/g, '.').replace(/[^a-z0-9.]/g, '').replace(/\.+/g, '.').replace(/^\.|\.$/g, '');
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Angka di depan username ("20-...") dipakai sebagai tanggal tagihan bila 1-28. */
function billingDayFrom(username) {
    const m = String(username || '').match(/^(\d{1,2})[-_.\s]/);
    const n = m ? Number(m[1]) : 0;
    return n >= 1 && n <= 28 ? n : DEFAULT_BILLING_DAY;
}

/** Wilayah yang namanya ada di username; yang terpanjang menang, seri berarti tidak ditebak. */
function detectArea(username, areas) {
    const u = norm(username);
    const hits = areas.filter((a) => norm(a.name).length >= 4 && u.includes(norm(a.name)));
    if (!hits.length) return null;
    const longest = Math.max(...hits.map((a) => norm(a.name).length));
    const best = hits.filter((a) => norm(a.name).length === longest);
    return best.length === 1 ? best[0] : null;
}

/** (router, profil PPPoE) -> paket aktif yang paling banyak dipakai pelanggan dengan profil itu. */
async function packagesByProfile() {
    const rows = await db().dbAll(`SELECT p.id, p.name, p.pppoe_profile, p.router_id, p.price, COUNT(c.id) AS used
        FROM packages p LEFT JOIN customers c ON c.package_id = p.id AND c.status != 'deleted'
        WHERE p.is_active = 1 OR p.is_active IS NULL
        GROUP BY p.id ORDER BY used DESC, p.id`);
    const pick = (routerId, profile) => rows.find((p) => p.pppoe_profile === profile
        && (!p.router_id || !routerId || Number(p.router_id) === Number(routerId))) || null;
    return { pick, list: rows.map((p) => ({ id: p.id, name: p.name, pppoe_profile: p.pppoe_profile, price: p.price })) };
}

const isAll = (routerId) => routerId === undefined || routerId === null || routerId === '' || routerId === 'all';
const keyOf = (routerId, username) => `${routerId || ''}|${username}`;

/** Akun ilegal hasil scan (satu router, atau semua router aktif). Router hanya dibaca. */
async function illegalSecrets(routerId) {
    if (!isAll(routerId)) {
        const router = await db().dbGet('SELECT id FROM routers WHERE id = ?', [routerId]);
        if (!router) throw Object.assign(new Error('Router tidak ditemukan'), { status: 404 });
    }
    const scan = await sync().scanPppoe(isAll(routerId) ? null : routerId);
    return (scan.illegal || []).map((s) => ({ ...s, router_id: s.router_id || (isAll(routerId) ? null : Number(routerId)) }));
}

/** Daftar akun yang bisa dimasukkan beserta tebakan nama, paket, wilayah, dan tanggal tagihan. Tanpa password. */
async function preview(routerId) {
    const secrets = await illegalSecrets(routerId);
    const areas = await db().dbAll('SELECT id, name FROM coverage_areas ORDER BY name COLLATE NOCASE');
    const pkgs = await packagesByProfile();
    const rows = secrets.map((s) => {
        const profile = s.profile || 'default';
        const pkg = pkgs.pick(s.router_id, profile);
        const area = detectArea(s.name, areas);
        return {
            pppoe_username: s.name,
            router_id: s.router_id || null,
            router_name: s.router_name || '',
            profile,
            active: Boolean(s.active),
            name: nameFromUsername(s.name) || s.name,
            package_id: pkg ? pkg.id : null,
            coverage_area_id: area ? area.id : null,
            billing_day: billingDayFrom(s.name)
        };
    }).sort((a, b) => a.pppoe_username.localeCompare(b.pppoe_username));
    return { rows, packages: pkgs.list, areas };
}

async function uniqueLogin(base) {
    const root = (base || 'pelanggan').slice(0, 40);
    for (let i = 1; i < 1000; i++) {
        const candidate = i === 1 ? root : `${root}.${i}`;
        // UNIQUE berlaku juga untuk pelanggan yang sudah dihapus
        if (!(await db().dbGet('SELECT 1 FROM customers WHERE username = ?', [candidate]))) return candidate;
    }
    throw new Error('Username login tidak bisa dibuat');
}

/** Nomor kosong berikutnya: 0000000001, 0000000002, ... (0000000000 sudah dipakai sistem). */
function placeholderPhones() {
    let n = 0;
    return async () => {
        for (let tries = 0; tries < 100000; tries++) {
            n++;
            const raw = `000${String(n).padStart(7, '0')}`;
            const stored = `+62${raw.slice(1)}`;
            if (!(await db().dbGet('SELECT 1 FROM customers WHERE phone IN (?, ?)', [raw, stored]))) return raw;
        }
        throw new Error('Nomor kosong habis');
    };
}

const cleanName = (v) => String(v || '').replace(/[\x00-\x1f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);

/**
 * Masukkan akun pilihan ke billing. items: [{ pppoe_username, router_id?, name?, package_id, coverage_area_id? }].
 * Setiap akun diperiksa ulang terhadap router dan billing saat itu juga.
 */
async function importAccounts(routerId, items, { free = true, adminId = null } = {}) {
    if (!Array.isArray(items) || !items.length) throw Object.assign(new Error('Pilih minimal satu akun.'), { status: 400 });
    if (items.length > MAX_ITEMS) throw Object.assign(new Error(`Maksimal ${MAX_ITEMS} akun sekali proses.`), { status: 400 });
    const list = await illegalSecrets(routerId);
    const secrets = new Map(list.map((s) => [keyOf(s.router_id, s.name), s]));
    const packages = new Map((await db().dbAll('SELECT id, name FROM packages')).map((p) => [Number(p.id), p]));
    const areaIds = new Set((await db().dbAll('SELECT id FROM coverage_areas')).map((a) => Number(a.id)));
    const nextPhone = placeholderPhones();
    const created = [];
    const skipped = [];

    for (const item of items) {
        const username = String(item?.pppoe_username || '').trim();
        const skip = (reason) => skipped.push({ pppoe_username: username || '-', reason });
        if (!username || username.length > 64) { skip('Username PPPoE tidak valid'); continue; }
        // tanpa router_id hanya boleh bila username itu cuma ada di satu router
        const same = list.filter((s) => s.name === username);
        const secret = item.router_id ? secrets.get(keyOf(Number(item.router_id), username)) : (same.length === 1 ? same[0] : null);
        if (!secret) { skip(same.length > 1 ? 'Username ada di lebih dari satu router' : 'Tidak ada lagi di daftar akun ilegal router'); continue; }
        if (await db().dbGet(`SELECT 1 FROM customers WHERE pppoe_username = ? AND status != 'deleted'`, [username])) { skip('Sudah terdaftar di billing'); continue; }
        const packageId = Number(item.package_id);
        if (!packages.has(packageId)) { skip('Paket belum dipilih'); continue; }
        const areaId = item.coverage_area_id ? Number(item.coverage_area_id) : null;
        if (areaId && !areaIds.has(areaId)) { skip('Wilayah tidak ditemukan'); continue; }
        let name = cleanName(item.name) || nameFromUsername(username) || username;
        // createCustomer menolak nama yang isinya angka saja
        if (/^\d+$/.test(name)) name = `Pelanggan ${name}`;

        try {
            const customer = await billing().createCustomer({
                name,
                username: await uniqueLogin(loginSlug(name) || norm(username)),
                phone: await nextPhone(),
                email: null,
                address: '-',
                pppoe_username: username,
                pppoe_password: secret.password || username,
                pppoe_profile: secret.profile || 'default',
                package_id: packageId,
                status: 'active',
                is_free: free ? 1 : 0,
                auto_suspension: free ? 0 : 1,
                billing_day: billingDayFrom(username),
                coverage_area_id: areaId,
                router_id: secret.router_id || null,
                registration_source: 'sync_pppoe_bulk',
                approved_by_admin_id: adminId,
                approval_date: new Date().toISOString()
            });
            created.push({ id: customer.id, pppoe_username: username, name });
        } catch (e) {
            logger.warn(`[SYNC] Impor ${username} gagal: ${e.message}`);
            skip(/UNIQUE/i.test(e.message) ? 'Data bentrok dengan pelanggan lain' : e.message);
        }
    }
    logger.info(`[SYNC] Impor massal akun PPPoE (router ${isAll(routerId) ? 'semua' : routerId}): ${created.length} masuk, ${skipped.length} dilewati`);
    return { created, skipped, free: Boolean(free) };
}

module.exports = {
    preview,
    importAccounts,
    MAX_ITEMS,
    _internal: { nameFromUsername, loginSlug, billingDayFrom, detectArea }
};
