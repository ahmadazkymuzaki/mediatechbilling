/**
 * IP tetap per wilayah untuk pelanggan PPPoE.
 *
 * Billing adalah sumber data: setiap wilayah (coverage_areas) punya satu blok IP, IP pelanggan
 * dipilih dari blok itu dan disimpan di customers.static_ip, lalu dikirim ke MikroTik sebagai
 * remote-address secret PPPoE. Isolir tetap lewat profil.
 *
 * Antrean (simple queue) dibuat baru oleh billing dalam tiga tingkat, terpisah dari antrean lama:
 *   global ("GLOBAL PELANGGAN", target <dasar>.0.0/16) -> wilayah ("WILAYAH <NAMA>", target blok)
 *   -> pelanggan ("<Nama> (<username>)", target IP/32, batas = kecepatan paket).
 * Antrean lama di router tidak pernah diubah; dihapus manual oleh admin. Catatannya di network_queues.
 *
 * Setiap perubahan dicatat di customer_ip_changes sehingga satu kali penerapan bisa dikembalikan.
 */
const logger = require('../config/logger');

const db = () => require('./dbService');
const mikrotik = () => require('../config/mikrotik');
const setting = (key, def) => {
    try { return require('../config/settingsManager').getSetting(key, def); } catch (_) { return def; }
};

const RESERVED_HOSTS = 9;          // .1-.9 untuk perangkat, pelanggan mulai .10
const MAX_PER_RUN = 100;           // batas pelanggan per kali terapkan
const KICK_DELAY_MS = 250;         // jeda antar pelanggan supaya login ulang tidak serentak
const MAX_ROUTER_ERRORS = 5;       // berhenti bila router gagal berturut-turut
const BILLING_TAG = '[BILLING]';    // penanda antrean yang dibuat dan dikelola billing

/* ------------------------------ alamat IP ------------------------------ */
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const isIp = (v) => IPV4.test(String(v || '').trim());
const ipToInt = (ip) => String(ip).split('.').reduce((a, o) => a * 256 + Number(o), 0);
const intToIp = (n) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');
const bare = (v) => String(v || '').trim().replace(/\/32$/, '');

/** "10.60.15.0/24" -> { start, end, bits } (angka). null bila tidak valid. */
function parseCidr(cidr) {
    const m = String(cidr || '').trim().match(/^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/);
    if (!m || !isIp(m[1])) return null;
    const bits = Number(m[2]);
    if (bits < 0 || bits > 32) return null;
    const size = 2 ** (32 - bits);
    const start = Math.floor(ipToInt(m[1]) / size) * size;
    return { start, end: start + size - 1, bits };
}

/** Rentang dari CIDR, "a-b", atau satu IP. */
function parseRange(value) {
    const v = String(value || '').trim();
    if (v.includes('/')) return parseCidr(v);
    if (v.includes('-')) {
        const [a, b] = v.split('-').map((x) => x.trim());
        if (!isIp(a) || !isIp(b)) return null;
        const [x, y] = [ipToInt(a), ipToInt(b)];
        return { start: Math.min(x, y), end: Math.max(x, y) };
    }
    return isIp(v) ? { start: ipToInt(v), end: ipToInt(v) } : null;
}

const overlaps = (a, b) => Boolean(a && b && a.start <= b.end && b.start <= a.end);
const covers = (outer, inner) => Boolean(outer && inner && outer.start <= inner.start && inner.end <= outer.end);
const inBlock = (ip, block) => isIp(ip) && Boolean(block) && ipToInt(ip) >= block.start && ipToInt(ip) <= block.end;

const PRIVATE = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'].map(parseCidr);
const targetsOf = (q) => String(q?.target || '').split(',').map((t) => t.trim()).filter(Boolean);
const singleTarget = (q) => { const t = targetsOf(q); return t.length === 1 ? bare(t[0]) : null; };

/* ------------------------------ batas kecepatan ------------------------------ */
const RATE = /^(\d+(?:\.\d+)?)([kKMG]?)$/;
const rateToBits = (v) => {
    const m = String(v).trim().match(RATE);
    if (!m) return null;
    return Math.round(Number(m[1]) * { '': 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9 }[m[2]]);
};
const fmtBits = (n) => (!n ? '0' : n % 1e9 === 0 ? `${n / 1e9}G` : n % 1e6 === 0 ? `${n / 1e6}M` : n % 1e3 === 0 ? `${n / 1e3}k` : String(n));

/** "20M/20M", "20M", atau dari router "20000000/20000000" -> [unggah, unduh] dalam bit. */
function limitBits(value) {
    const s = String(value || '').trim().split(/\s+/)[0];
    if (!s) return null;
    const parts = s.split('/');
    if (parts.length > 2) return null;
    const up = rateToBits(parts[0]);
    const down = rateToBits(parts[1] ?? parts[0]);
    if (up == null || down == null || up > 1e11 || down > 1e11) return null;
    return [up, down];
}
/** Bentuk baku "20M/20M"; null bila tidak valid. */
function fmtLimit(value) {
    const b = limitBits(value);
    return b ? b.map(fmtBits).join('/') : null;
}
const sameLimit = (a, b) => { const x = limitBits(a || '0/0'); const y = limitBits(b || '0/0'); return Boolean(x && y && x[0] === y[0] && x[1] === y[1]); };
const isUnlimited = (v) => { const b = limitBits(v || '0/0'); return Boolean(b && !b[0] && !b[1]); };

/** "20 Mbps" -> "20M/20M". */
function speedToLimit(speed) {
    const m = String(speed || '').match(/(\d+(?:\.\d+)?)\s*(k|m|g)?bps/i);
    if (!m) return null;
    const n = Number(m[1]);
    if (!(n > 0)) return null;
    const unit = (m[2] || 'm').toLowerCase();
    const bits = n * { k: 1e3, m: 1e6, g: 1e9 }[unit];
    return fmtLimit(`${Math.round(bits)}/${Math.round(bits)}`);
}
/** Batas antrean paket: isian manual (queue_limit) atau dari kolom kecepatan. */
const packageLimit = (pkg) => (pkg?.queue_limit ? fmtLimit(pkg.queue_limit) : speedToLimit(pkg?.speed));

/* ------------------------------ nama antrean ------------------------------ */
const globalQueueName = () => String(setting('area_ip_global_queue', 'GLOBAL PELANGGAN')).trim() || 'GLOBAL PELANGGAN';
const areaQueueName = (area) => `WILAYAH ${String(area.name || area.id).trim().toUpperCase()}`.replace(/\s+/g, ' ').slice(0, 60);
/** Nama antrean pelanggan: "<Nama> (<username>)"; username membuatnya unik dan tidak bentrok dengan antrean lama. */
const customerQueueName = (c) => {
    const name = String(c.name || '').replace(/[\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
    return name ? `${name} (${c.pppoe_username})` : String(c.pppoe_username);
};
const ours = (q) => String(q?.comment || '').startsWith(BILLING_TAG);
/** Target yang ditambahkan ke antrean global: <dasar>.0.0/16 bila blok ada di dalamnya, selain itu blok itu sendiri. */
function globalCover(block) {
    const base = String(setting('area_ip_base', '10.60')).trim();
    const wide = /^\d+\.\d+$/.test(base) ? parseCidr(`${base}.0.0/16`) : null;
    return wide && covers(wide, parseCidr(block)) ? `${base}.0.0/16` : block;
}

/** Validasi blok wilayah: CIDR privat, /16 sampai /28. Mengembalikan pesan galat atau null. */
function validateBlock(cidr) {
    const p = parseCidr(cidr);
    if (!p) return 'Format blok harus seperti 10.60.15.0/24.';
    if (p.bits < 16 || p.bits > 28) return 'Ukuran blok harus antara /16 dan /28.';
    if (!PRIVATE.some((r) => covers(r, p))) return 'Blok harus memakai IP privat (10.x, 172.16-31.x, atau 192.168.x).';
    if (`${intToIp(p.start)}/${p.bits}` !== String(cidr).trim()) return `Tulis blok dari alamat awalnya: ${intToIp(p.start)}/${p.bits}.`;
    return null;
}

/** Blok yang berlaku: isian wilayah, atau bawaan <dasar>.<ID wilayah>.0/24. */
function effectiveBlock(area) {
    if (area.ip_block) return String(area.ip_block).trim();
    const base = String(setting('area_ip_base', '10.60')).trim();
    const id = Number(area.id);
    if (!/^\d+\.\d+$/.test(base) || !Number.isInteger(id) || id < 1 || id > 255) return null;
    return `${base}.${id}.0/24`;
}

/** Alamat pelanggan dalam blok: setelah alamat cadangan, sebelum broadcast. */
function hostRange(block) {
    return { first: block.start + 1 + RESERVED_HOSTS, last: block.end - 1 };
}

/* ------------------------------ skema ------------------------------ */
let ready = null;
function ensureSchema() {
    if (!ready) {
        ready = (async () => {
            const d = db();
            const cols = (await d.dbAll('PRAGMA table_info(coverage_areas)')).map((c) => c.name);
            if (!cols.length) throw new Error('Tabel coverage_areas belum ada');
            if (!cols.includes('ip_block')) await d.dbRun('ALTER TABLE coverage_areas ADD COLUMN ip_block TEXT');
            if (!cols.includes('queue_limit')) await d.dbRun('ALTER TABLE coverage_areas ADD COLUMN queue_limit TEXT');
            const pkgCols = (await d.dbAll('PRAGMA table_info(packages)')).map((c) => c.name);
            if (pkgCols.length && !pkgCols.includes('queue_limit')) await d.dbRun('ALTER TABLE packages ADD COLUMN queue_limit TEXT');
            await d.dbRun(`CREATE TABLE IF NOT EXISTS network_queues (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                router_id INTEGER NOT NULL,
                level TEXT NOT NULL,
                coverage_area_id INTEGER,
                customer_id INTEGER,
                name TEXT NOT NULL,
                target TEXT,
                parent_name TEXT,
                max_limit TEXT,
                router_queue_id TEXT,
                managed INTEGER NOT NULL DEFAULT 1,
                status TEXT,
                last_error TEXT,
                synced_at TEXT,
                created_at TEXT DEFAULT (datetime('now', '+7 hours')),
                updated_at TEXT
            )`);
            await d.dbRun('CREATE UNIQUE INDEX IF NOT EXISTS idx_network_queues_router_name ON network_queues(router_id, name)');
            await d.dbRun('CREATE INDEX IF NOT EXISTS idx_network_queues_customer ON network_queues(customer_id)');
            await d.dbRun('CREATE INDEX IF NOT EXISTS idx_network_queues_area ON network_queues(coverage_area_id)');
            await d.dbRun(`CREATE TABLE IF NOT EXISTS customer_ip_changes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                batch_id TEXT,
                source TEXT NOT NULL,
                customer_id INTEGER NOT NULL,
                coverage_area_id INTEGER,
                router_id INTEGER,
                pppoe_username TEXT,
                old_static_ip TEXT,
                old_remote_address TEXT,
                new_ip TEXT,
                queues_json TEXT,
                status TEXT NOT NULL,
                error TEXT,
                admin TEXT,
                created_at TEXT DEFAULT (datetime('now', '+7 hours')),
                updated_at TEXT
            )`);
            await d.dbRun('CREATE INDEX IF NOT EXISTS idx_customer_ip_changes_batch ON customer_ip_changes(batch_id)');
            await d.dbRun('CREATE INDEX IF NOT EXISTS idx_customer_ip_changes_customer ON customer_ip_changes(customer_id)');
        })().catch((e) => { ready = null; throw e; });
    }
    return ready;
}

/* ------------------------------ wilayah ------------------------------ */
async function listAreas() {
    await ensureSchema();
    const d = db();
    const areas = await d.dbAll('SELECT id, name, code, ip_block, queue_limit FROM coverage_areas ORDER BY name COLLATE NOCASE');
    const queues = await d.dbAll(`SELECT coverage_area_id AS id, level, COUNT(*) AS n, MAX(CASE WHEN level = 'area' THEN name END) AS name,
            MAX(CASE WHEN level = 'area' THEN max_limit END) AS max_limit
        FROM network_queues WHERE level IN ('area', 'customer') AND coverage_area_id IS NOT NULL GROUP BY coverage_area_id, level`);
    const queueOf = (id, level) => queues.find((q) => q.id === id && q.level === level);
    const counts = await d.dbAll(`SELECT coverage_area_id AS id, COUNT(*) AS total, GROUP_CONCAT(static_ip) AS ips
        FROM customers
        WHERE pppoe_username IS NOT NULL AND TRIM(pppoe_username) <> '' AND status != 'deleted' AND coverage_area_id IS NOT NULL
        GROUP BY coverage_area_id`);
    const byId = new Map(counts.map((c) => [c.id, c]));
    return areas.map((a) => {
        const block = effectiveBlock(a);
        const p = parseCidr(block);
        const c = byId.get(a.id) || { total: 0, ips: '' };
        const assigned = String(c.ips || '').split(',').filter((ip) => inBlock(bare(ip), p)).length;
        const capacity = p ? Math.max(0, hostRange(p).last - hostRange(p).first + 1) : 0;
        const aq = queueOf(a.id, 'area');
        return {
            id: a.id, name: a.name, code: a.code, ip_block: a.ip_block || null, block, custom: Boolean(a.ip_block), customers: c.total, assigned, capacity,
            queue: { name: aq?.name || areaQueueName(a), created: Boolean(aq), limit: fmtLimit(a.queue_limit) || '0/0', customer_queues: queueOf(a.id, 'customer')?.n || 0 }
        };
    });
}

/** Simpan blok wilayah ('' = kembali ke bawaan). Menolak blok yang bertumpuk dengan wilayah lain. */
async function setAreaBlock(areaId, cidr) {
    await ensureSchema();
    const d = db();
    const area = await d.dbGet('SELECT id, name, ip_block FROM coverage_areas WHERE id = ?', [areaId]);
    if (!area) throw Object.assign(new Error('Wilayah tidak ditemukan'), { status: 404 });
    const value = String(cidr || '').trim() || null;
    if (value) {
        const err = validateBlock(value);
        if (err) throw Object.assign(new Error(err), { status: 400 });
    }
    const target = parseCidr(value || effectiveBlock({ id: area.id }));
    if (!target) throw Object.assign(new Error('Blok bawaan tidak tersedia untuk wilayah ini; isi blok secara manual.'), { status: 400 });
    const others = await d.dbAll('SELECT id, name, ip_block FROM coverage_areas WHERE id != ?', [areaId]);
    const clash = others.find((o) => overlaps(parseCidr(effectiveBlock(o)), target));
    if (clash) throw Object.assign(new Error(`Blok bertumpuk dengan wilayah ${clash.name} (${effectiveBlock(clash)}).`), { status: 400 });
    const used = await d.dbAll(`SELECT COUNT(*) AS n FROM customers WHERE coverage_area_id = ? AND static_ip IS NOT NULL AND static_ip <> ''`, [areaId]);
    const current = parseCidr(effectiveBlock(area));
    const moved = (await d.dbAll('SELECT static_ip FROM customers WHERE coverage_area_id = ? AND static_ip IS NOT NULL', [areaId]))
        .filter((r) => inBlock(bare(r.static_ip), current) && !inBlock(bare(r.static_ip), target)).length;
    if (moved > 0) throw Object.assign(new Error(`${moved} pelanggan sudah memakai blok lama. Kembalikan penerapannya dulu sebelum mengganti blok.`), { status: 409 });
    await d.dbRun('UPDATE coverage_areas SET ip_block = ? WHERE id = ?', [value, areaId]);
    return { id: area.id, name: area.name, ip_block: value, block: value || effectiveBlock({ id: area.id }), customers_with_ip: used[0]?.n || 0 };
}

/** Batas antrean wilayah ('' atau 0 = tanpa batas). Langsung dikirim ke router bila antreannya sudah dibuat. */
async function setAreaQueueLimit(areaId, limit) {
    await ensureSchema();
    const d = db();
    const area = await d.dbGet('SELECT id, name FROM coverage_areas WHERE id = ?', [areaId]);
    if (!area) throw Object.assign(new Error('Wilayah tidak ditemukan'), { status: 404 });
    const value = String(limit || '').trim() ? fmtLimit(limit) : null;
    if (String(limit || '').trim() && !value) throw Object.assign(new Error('Format batas harus seperti 100M/100M (unggah/unduh), atau 0 untuk tanpa batas.'), { status: 400 });
    await d.dbRun('UPDATE coverage_areas SET queue_limit = ? WHERE id = ?', [value && !isUnlimited(value) ? value : null, areaId]);
    const records = await d.dbAll(`SELECT * FROM network_queues WHERE level = 'area' AND coverage_area_id = ?`, [areaId]);
    const pushed = await pushLimit(records, value || '0/0');
    return { id: area.id, name: area.name, limit: value || '0/0', pushed };
}

/** Batas antrean paket ('' = ikut kolom kecepatan paket). Antrean pelanggan paket itu ikut diperbarui. */
async function setPackageLimit(packageId, limit) {
    await ensureSchema();
    const d = db();
    const pkg = await d.dbGet('SELECT id, name, speed, queue_limit FROM packages WHERE id = ?', [packageId]);
    if (!pkg) throw Object.assign(new Error('Paket tidak ditemukan'), { status: 404 });
    const raw = String(limit || '').trim();
    const value = raw ? fmtLimit(raw) : null;
    if (raw && (!value || isUnlimited(value))) throw Object.assign(new Error('Format batas harus seperti 20M/20M (unggah/unduh) dan tidak boleh 0.'), { status: 400 });
    await d.dbRun('UPDATE packages SET queue_limit = ? WHERE id = ?', [value, packageId]);
    const effective = packageLimit({ ...pkg, queue_limit: value });
    const records = effective ? await d.dbAll(`SELECT q.* FROM network_queues q JOIN customers c ON c.id = q.customer_id
        WHERE q.level = 'customer' AND c.package_id = ?`, [packageId]) : [];
    const pushed = await pushLimit(records, effective);
    return { id: pkg.id, name: pkg.name, limit: effective, custom: Boolean(value), pushed };
}

/** Paket yang dipakai pelanggan PPPoE beserta batas antreannya. */
async function listPackages() {
    await ensureSchema();
    const rows = await db().dbAll(`SELECT p.id, p.name, p.speed, p.queue_limit, COUNT(c.id) AS customers
        FROM packages p JOIN customers c ON c.package_id = p.id
        WHERE c.status != 'deleted' AND c.pppoe_username IS NOT NULL AND TRIM(c.pppoe_username) <> ''
        GROUP BY p.id ORDER BY customers DESC, p.name`);
    return rows.map((p) => ({ id: p.id, name: p.name, speed: p.speed, limit: packageLimit(p), custom: Boolean(p.queue_limit), customers: p.customers }));
}

/** Antrean global satu router: catatan billing + keadaan di router (hanya baca). */
async function globalQueue(routerId = null) {
    await ensureSchema();
    const rc = await routerFor(routerId);
    if (!rc) throw Object.assign(new Error('Router belum dipilih (lebih dari satu router aktif atau belum ada router).'), { status: 400 });
    return readGlobalQueue(rc);
}

/**
 * Antrean global setiap router yang dipakai: router aktif yang punya pelanggan PPPoE atau sudah punya
 * antrean global tercatat. Router yang gagal dibaca dilaporkan sendiri tanpa menghentikan yang lain.
 */
async function globalQueues() {
    await ensureSchema();
    let routers = await db().dbAll(`SELECT r.* FROM routers r WHERE r.is_active = 1 AND (
            EXISTS (SELECT 1 FROM customers c WHERE c.router_id = r.id AND c.status != 'deleted' AND c.pppoe_username IS NOT NULL AND TRIM(c.pppoe_username) <> '')
            OR EXISTS (SELECT 1 FROM network_queues q WHERE q.router_id = r.id AND q.level = 'global'))
        ORDER BY r.name COLLATE NOCASE, r.id`);
    if (!routers.length) {
        const only = await routerFor(null);
        if (only) routers = [only];
    }
    return Promise.all(routers.map((rc) => readGlobalQueue(rc).catch((e) => ({
        router: { id: rc.id, name: rc.name }, name: globalQueueName(), error: e.message
    }))));
}

async function readGlobalQueue(rc) {
    const name = globalQueueName();
    const record = await db().dbGet(`SELECT * FROM network_queues WHERE router_id = ? AND level = 'global'`, [rc.id]);
    assertApiMode(rc);
    const conn = await mikrotik().getMikrotikConnection(rc);
    if (!conn) throw new Error('Koneksi router gagal');
    const [q] = (await conn.write('/queue/simple/print', [`?name=${name}`, '=.proplist=.id,name,target,max-limit,disabled,comment'])) || [];
    return { router: { id: rc.id, name: rc.name }, name, exists: Boolean(q), billing: Boolean(q && ours(q)), limit: q ? fmtLimit(q['max-limit']) || '0/0' : null, target: q ? q.target : null, recorded: Boolean(record) };
}

/** Ubah batas antrean global di router dan catat di billing. */
async function setGlobalLimit(limit, routerId = null) {
    await ensureSchema();
    const value = fmtLimit(String(limit || '').trim() || '0');
    if (!value) throw Object.assign(new Error('Format batas harus seperti 2G/2G (unggah/unduh), atau 0 untuk tanpa batas.'), { status: 400 });
    const rc = await routerFor(routerId);
    if (!rc) throw Object.assign(new Error('Router belum dipilih (lebih dari satu router aktif atau belum ada router).'), { status: 400 });
    assertApiMode(rc);
    const conn = await mikrotik().getMikrotikConnection(rc);
    if (!conn) throw new Error('Koneksi router gagal');
    const name = globalQueueName();
    const [q] = (await conn.write('/queue/simple/print', [`?name=${name}`, '=.proplist=.id,name,target,comment'])) || [];
    if (!q) throw Object.assign(new Error(`Antrean global "${name}" belum ada di router; akan dibuat saat penerapan pertama.`), { status: 404 });
    if (!ours(q)) throw Object.assign(new Error(`Antrean "${name}" bukan buatan billing, jadi tidak diubah.`), { status: 409 });
    await conn.write('/queue/simple/set', [`=.id=${q['.id']}`, `=max-limit=${value}`]);
    await upsertQueue({ router_id: rc.id, level: 'global', name, target: q.target, parent_name: null, max_limit: value, router_queue_id: q['.id'] });
    return { name, limit: value, router_id: rc.id, router: rc.name };
}

/** Kirim batas baru ke antrean yang sudah tercatat. Mengembalikan jumlah yang berhasil. */
async function pushLimit(records, limit) {
    let pushed = 0;
    const byRouter = new Map();
    for (const r of records) { if (!byRouter.has(r.router_id)) byRouter.set(r.router_id, []); byRouter.get(r.router_id).push(r); }
    for (const [routerId, list] of byRouter) {
        const rc = await routerFor(routerId);
        const conn = rc ? await mikrotik().getMikrotikConnection(rc).catch(() => null) : null;
        for (const r of list) {
            try {
                if (!conn) throw new Error('Koneksi router gagal');
                const [q] = (await conn.write('/queue/simple/print', [`?name=${r.name}`, '=.proplist=.id,name'])) || [];
                if (!q) throw new Error('Antrean tidak ada di router');
                await conn.write('/queue/simple/set', [`=.id=${q['.id']}`, `=max-limit=${limit}`]);
                await db().dbRun(`UPDATE network_queues SET max_limit = ?, router_queue_id = ?, status = 'synced', last_error = NULL, synced_at = datetime('now', '+7 hours'), updated_at = datetime('now', '+7 hours') WHERE id = ?`, [limit, q['.id'], r.id]);
                pushed++;
            } catch (e) {
                await db().dbRun(`UPDATE network_queues SET status = 'error', last_error = ?, updated_at = datetime('now', '+7 hours') WHERE id = ?`, [e.message, r.id]);
                logger.warn(`[IP-WILAYAH] Batas antrean ${r.name} gagal dikirim: ${e.message}`);
            }
        }
    }
    return pushed;
}

async function upsertQueue(q) {
    await db().dbRun(`INSERT INTO network_queues (router_id, level, coverage_area_id, customer_id, name, target, parent_name, max_limit, router_queue_id, managed, status, last_error, synced_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', NULL, datetime('now', '+7 hours'), datetime('now', '+7 hours'))
        ON CONFLICT(router_id, name) DO UPDATE SET level = excluded.level, coverage_area_id = excluded.coverage_area_id, customer_id = excluded.customer_id,
            target = excluded.target, parent_name = excluded.parent_name, max_limit = excluded.max_limit, router_queue_id = excluded.router_queue_id,
            managed = excluded.managed, status = 'synced', last_error = NULL, synced_at = excluded.synced_at, updated_at = excluded.updated_at`,
    [q.router_id, q.level, q.coverage_area_id || null, q.customer_id || null, q.name, q.target || null, q.parent_name || null, q.max_limit || null, q.router_queue_id || null, q.managed === 0 ? 0 : 1]);
}

/* ------------------------------ router ------------------------------ */
async function routerFor(routerId) {
    const d = db();
    if (routerId) return d.dbGet('SELECT * FROM routers WHERE id = ?', [routerId]);
    const active = await d.dbAll('SELECT * FROM routers WHERE is_active = 1');
    return active.length === 1 ? active[0] : null;
}

function assertApiMode(routerConfig) {
    const mode = routerConfig?.auth_mode || setting('user_auth_mode', 'mikrotik');
    if (mode === 'radius') throw new Error('Mode RADIUS belum didukung untuk IP per wilayah');
}

/** Baca semua yang dibutuhkan dari satu router (hanya print). */
async function readRouter(routerConfig) {
    assertApiMode(routerConfig);
    const conn = await mikrotik().getMikrotikConnection(routerConfig);
    if (!conn) throw new Error(`Koneksi ke router ${routerConfig?.name || ''} gagal`);
    const listName = String(setting('area_ip_local_list', 'IP LOKAL'));
    const secrets = await conn.write('/ppp/secret/print', ['=.proplist=.id,name,remote-address,disabled,profile']);
    const active = await conn.write('/ppp/active/print', ['=.proplist=.id,name,address']);
    const queues = await conn.write('/queue/simple/print', ['?dynamic=false', '=.proplist=.id,name,target,parent,disabled,comment,max-limit,packet-marks']);
    const profiles = await conn.write('/ppp/profile/print', ['=.proplist=name,rate-limit']);
    const pools = await conn.write('/ip/pool/print', ['=.proplist=name,ranges']);
    const addresses = await conn.write('/ip/address/print', ['=.proplist=address,disabled']);
    const localList = await conn.write('/ip/firewall/address-list/print', [`?list=${listName}`, '=.proplist=address,disabled']);
    return { conn, secrets: secrets || [], active: active || [], queues: queues || [], profiles: profiles || [], pools: pools || [], addresses: addresses || [], localList: localList || [], listName };
}

/** Pemeriksaan blok terhadap router: bentrok (galat), persiapan yang kurang (peringatan), dan yang dibuat otomatis (catatan). */
function checkRouter(block, rt) {
    const errors = [];
    const warnings = [];
    const notes = [];
    const p = parseCidr(block);
    for (const pool of rt.pools) {
        for (const r of String(pool.ranges || '').split(',')) {
            if (overlaps(parseRange(r), p)) errors.push(`Blok ${block} bertumpuk dengan pool ${pool.name} (${r.trim()}).`);
        }
    }
    for (const a of rt.addresses) {
        if (a.disabled === 'true') continue;
        if (overlaps(parseCidr(a.address), p)) errors.push(`Blok ${block} dipakai alamat router ${a.address}.`);
    }
    const listOk = rt.localList.some((e) => e.disabled !== 'true' && covers(parseRange(e.address), p));
    if (!listOk) warnings.push(`Blok ${block} belum ada di address-list "${rt.listName}". Tambahkan dulu supaya aturan yang memakai daftar itu (misalnya routing game) ikut berlaku.`);
    const totalName = globalQueueName();
    const total = rt.queues.find((q) => q.name === totalName);
    if (!total) notes.push(`Antrean global baru "${totalName}" akan dibuat (target ${globalCover(block)}, tanpa batas; batasnya bisa diatur di halaman ini).`);
    else if (!targetsOf(total).some((t) => covers(parseRange(t), p))) {
        if (ours(total)) notes.push(`Target antrean global "${totalName}" akan ditambah ${globalCover(block)}.`);
        else warnings.push(`Antrean "${totalName}" bukan buatan billing dan targetnya belum mencakup ${block}; tidak diubah.`);
    }
    // Antrean bertanda paket di tingkat atas (mis. bypass speedtest/game) hanya berlaku untuk subnet di targetnya
    for (const q of rt.queues) {
        if (q.disabled === 'true' || !q['packet-marks'] || q.name === totalName || (q.parent && q.parent !== 'none')) continue;
        const t = targetsOf(q);
        if (t.length && !t.some((x) => covers(parseRange(x), p))) {
            warnings.push(`Blok ${block} belum ada di target antrean "${q.name}" (packet-mark ${q['packet-marks']}), jadi antrean itu tidak berlaku untuk IP baru.`);
        }
    }
    return { errors, warnings, notes };
}

/* ------------------------------ rencana ------------------------------ */
async function loadArea(areaId) {
    await ensureSchema();
    const area = await db().dbGet('SELECT id, name, code, ip_block, queue_limit FROM coverage_areas WHERE id = ?', [areaId]);
    if (!area) throw Object.assign(new Error('Wilayah tidak ditemukan'), { status: 404 });
    const block = effectiveBlock(area);
    if (!parseCidr(block)) throw Object.assign(new Error('Wilayah ini belum punya blok IP. Isi blok secara manual.'), { status: 400 });
    return { area, block };
}

/**
 * Susun rencana satu wilayah. Hanya membaca billing dan router.
 * action: keep (sudah sesuai) | adopt (router sudah benar, catat di billing) | move (kirim IP ke router) | skip
 */
async function buildPlan(areaId) {
    const { area, block } = await loadArea(areaId);
    const p = parseCidr(block);
    const range = hostRange(p);
    const d = db();
    const customers = await d.dbAll(`SELECT c.id, c.name, c.status, c.pppoe_username, c.static_ip, c.router_id, c.package_id,
            pk.name AS package_name, pk.speed AS package_speed, pk.queue_limit AS package_queue_limit
        FROM customers c LEFT JOIN packages pk ON pk.id = c.package_id
        WHERE c.coverage_area_id = ? AND c.pppoe_username IS NOT NULL AND TRIM(c.pppoe_username) <> '' AND c.status != 'deleted'
        ORDER BY c.id`, [areaId]);
    const allIps = await d.dbAll(`SELECT id, static_ip, assigned_ip FROM customers WHERE status != 'deleted'
        AND ((static_ip IS NOT NULL AND static_ip <> '') OR (assigned_ip IS NOT NULL AND assigned_ip <> ''))`);

    // Satu kali baca per router yang dipakai pelanggan wilayah ini
    const configByCustomerRouter = new Map();
    const configFor = async (routerId) => {
        const key = routerId || 'none';
        if (!configByCustomerRouter.has(key)) configByCustomerRouter.set(key, await routerFor(routerId));
        return configByCustomerRouter.get(key);
    };
    const routers = new Map();
    const errors = [];
    const warnings = [];
    const notes = [];
    const aqName = areaQueueName(area);
    for (const c of customers) {
        const rc = await configFor(c.router_id);
        if (!rc || routers.has(rc.id)) continue;
        const rt = await readRouter(rc);
        const check = checkRouter(block, rt);
        check.errors.forEach((e) => errors.push(`${rc.name}: ${e}`));
        check.warnings.forEach((w) => warnings.push(`${rc.name}: ${w}`));
        check.notes.forEach((n) => notes.push(`${rc.name}: ${n}`));
        const aq = rt.queues.find((q) => q.name === aqName);
        if (!aq) notes.push(`${rc.name}: Antrean wilayah "${aqName}" akan dibuat (target ${block}, induk "${globalQueueName()}").`);
        else if (aq.parent !== globalQueueName() || !targetsOf(aq).some((t) => bare(t) === block)) notes.push(`${rc.name}: Antrean wilayah "${aqName}" akan disesuaikan (target ${block}, induk "${globalQueueName()}").`);
        routers.set(rc.id, { config: rc, ...rt });
    }

    // Pemakai setiap IP: billing (semua pelanggan) + router (secret dan sesi aktif)
    const owners = new Map();
    const take = (ip, owner) => {
        const v = bare(ip);
        if (!isIp(v)) return;
        if (!owners.has(v)) owners.set(v, new Set());
        owners.get(v).add(owner);
    };
    for (const r of allIps) { take(r.static_ip, `c${r.id}`); take(r.assigned_ip, `c${r.id}`); }
    for (const rt of routers.values()) {
        rt.secrets.forEach((s) => take(s['remote-address'], `s${s.name}`));
        rt.active.forEach((a) => take(a.address, `s${a.name}`));
    }
    // Bebas bila belum dipakai siapa pun selain pelanggan ini sendiri
    const freeFor = (ip, customerId, username) => {
        const set = owners.get(ip);
        return !set || [...set].every((o) => o === `c${customerId}` || o === `s${username}`);
    };

    let cursor = range.first;
    const nextFree = (customerId, username) => {
        for (; cursor <= range.last; cursor++) {
            const ip = intToIp(cursor);
            if (freeFor(ip, customerId, username)) { cursor++; return ip; }
        }
        return null;
    };
    const inHosts = (ip) => inBlock(ip, p) && ipToInt(ip) >= range.first && ipToInt(ip) <= range.last;

    const items = [];
    const pending = [];
    for (const c of customers) {
        const rc = await configFor(c.router_id);
        const rt = rc ? routers.get(rc.id) : null;
        const base = { customer_id: c.id, name: c.name, status: c.status, pppoe_username: c.pppoe_username, package_name: c.package_name || '', router_id: rc?.id || null, old_static_ip: c.static_ip || '' };
        if (!rt) { items.push({ ...base, action: 'skip', reason: 'Router pelanggan belum diatur' }); continue; }
        const secret = rt.secrets.filter((s) => s.name === c.pppoe_username);
        if (secret.length !== 1) { items.push({ ...base, action: 'skip', reason: secret.length ? 'Akun ganda di router' : 'Akun PPPoE tidak ada di router' }); continue; }
        const limit = packageLimit({ speed: c.package_speed, queue_limit: c.package_queue_limit });
        if (!limit) { items.push({ ...base, action: 'skip', reason: `Batas kecepatan paket ${c.package_name || '(tanpa paket)'} belum diisi` }); continue; }
        base.limit = limit;
        const s = secret[0];
        const session = rt.active.find((a) => a.name === c.pppoe_username);
        const remote = bare(s['remote-address']);
        const billingIp = bare(c.static_ip);
        const row = { ...base, old_remote_address: remote, current_ip: session?.address || '', online: Boolean(session), disabled: s.disabled === 'true', profile: s.profile || '' };

        if (inHosts(billingIp) && freeFor(billingIp, c.id, c.pppoe_username)) {
            items.push({ ...row, new_ip: billingIp, action: remote === billingIp ? 'keep' : 'move' });
            take(billingIp, `c${c.id}`);
            continue;
        }
        if (inHosts(remote) && freeFor(remote, c.id, c.pppoe_username)) {
            items.push({ ...row, new_ip: remote, action: 'adopt' });
            take(remote, `c${c.id}`);
            continue;
        }
        pending.push(row);
    }
    for (const row of pending) {
        const ip = nextFree(row.customer_id, row.pppoe_username);
        if (!ip) { items.push({ ...row, action: 'skip', reason: 'Blok wilayah penuh' }); continue; }
        take(ip, `c${row.customer_id}`);
        items.push({ ...row, new_ip: ip, action: 'move' });
    }

    // Antrean pelanggan baru di bawah antrean wilayah. Antrean lama tidak diubah: yang menargetkan IP lama
    // tidak berlaku lagi setelah pindah; yang menargetkan IP baru akan menang, jadi diberi peringatan.
    for (const it of items) {
        if (it.action === 'skip') continue;
        const rt = routers.get(it.router_id);
        const name = customerQueueName(it);
        const own = rt.queues.find((q) => q.name === name) || null;
        if (own && !ours(own)) {
            Object.assign(it, { action: 'skip', reason: `Nama antrean "${name}" sudah dipakai antrean lain` });
            continue;
        }
        const nowIps = new Set([it.old_remote_address, it.current_ip, bare(it.old_static_ip)].map(bare).filter(isIp));
        const legacy = rt.queues.filter((q) => !ours(q) && q.disabled !== 'true' && singleTarget(q));
        it.old_queues = legacy.filter((q) => nowIps.has(singleTarget(q))).map((q) => ({ name: q.name, limit: fmtLimit(q['max-limit']) }));
        it.blocking_queues = legacy.filter((q) => singleTarget(q) === it.new_ip).map((q) => q.name);
        const matches = own && own.disabled !== 'true' && singleTarget(own) === it.new_ip && own.parent === aqName && sameLimit(own['max-limit'], it.limit);
        it.queue = { name, target: `${it.new_ip}/32`, parent: aqName, limit: it.limit, action: !own ? 'create' : matches ? 'ok' : 'update' };
        // Kecepatan sekarang: antrean statis yang cocok dengan IP sekarang, selain itu profil PPPoE
        const live = [own, ...legacy].find((q) => q && q.disabled !== 'true' && nowIps.has(singleTarget(q)));
        const rate = (rt.profiles.find((pf) => pf.name === it.profile) || {})['rate-limit'];
        it.speed_now = live ? (fmtLimit(live['max-limit']) || '0/0') : (fmtLimit(rate) || '0/0');
        it.speed_after = it.blocking_queues.length ? it.speed_now : it.limit;
        if (it.blocking_queues.length) it.warning = `Antrean lama ${it.blocking_queues.join(', ')} masih menargetkan ${it.new_ip}; hapus manual supaya antrean baru berlaku.`;
    }

    items.sort((a, b) => a.customer_id - b.customer_id);
    const summary = items.reduce((s, it) => (s[it.action] = (s[it.action] || 0) + 1, s), { keep: 0, adopt: 0, move: 0, skip: 0 });
    summary.queue = items.filter((it) => it.queue && it.queue.action !== 'ok').length;
    items.filter((it) => it.warning).forEach((it) => warnings.push(`${it.pppoe_username}: ${it.warning}`));
    summary.speed_changed = items.filter((it) => it.queue && !sameLimit(it.speed_now, it.speed_after)).length;
    return {
        area: { id: area.id, name: area.name, block, queue: { name: aqName, parent: globalQueueName(), limit: fmtLimit(area.queue_limit) || '0/0' } },
        summary, errors, warnings, notes, items
    };
}

/* ------------------------------ penerapan ------------------------------ */
let job = null;   // satu pekerjaan berjalan pada satu waktu
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function jobStatus() {
    if (!job) return { running: false };
    const { kind, batchId, areaId, total, done, ok, failed, running, stopped, startedAt, finishedAt } = job;
    return { kind, batchId, areaId, total, done, ok, failed, running, stopped, startedAt, finishedAt };
}

async function setRemoteAddress(conn, secretId, ip) {
    if (ip) return conn.write('/ppp/secret/set', [`=.id=${secretId}`, `=remote-address=${ip}`]);
    return conn.write('/ppp/secret/unset', [`=numbers=${secretId}`, '=value-name=remote-address']);
}

async function kick(conn, username) {
    const sessions = await conn.write('/ppp/active/print', [`?name=${username}`, '=.proplist=.id']);
    for (const s of sessions || []) await conn.write('/ppp/active/remove', [`=.id=${s['.id']}`]);
    return (sessions || []).length;
}

async function findSecret(conn, username) {
    const rows = await conn.write('/ppp/secret/print', [`?name=${username}`, '=.proplist=.id,name,remote-address']);
    return rows && rows.length === 1 ? rows[0] : null;
}

const queueRow = async (conn, name) => ((await conn.write('/queue/simple/print', [`?name=${name}`, '=.proplist=.id,name,target,parent,max-limit,disabled,comment'])) || [])[0] || null;
const addedId = (res) => (Array.isArray(res) && res[0] && (res[0].ret || res[0]['.id'])) || null;

/** Antrean global: pakai yang ada (targetnya ditambah bila belum mencakup blok) atau buat baru. */
async function ensureGlobalQueue(conn, routerId, block) {
    const name = globalQueueName();
    const g = await queueRow(conn, name);
    const cover = globalCover(block);
    if (!g) {
        const res = await conn.write('/queue/simple/add', [`=name=${name}`, `=target=${cover}`, '=max-limit=0/0', `=comment=${BILLING_TAG} antrean global`]);
        const id = addedId(res) || (await queueRow(conn, name))?.['.id'];
        await upsertQueue({ router_id: routerId, level: 'global', name, target: cover, max_limit: '0/0', router_queue_id: id, managed: 1 });
        return name;
    }
    let target = g.target;
    if (ours(g) && !targetsOf(g).some((t) => covers(parseRange(t), parseCidr(block)))) {
        target = [...targetsOf(g), cover].join(',');
        await conn.write('/queue/simple/set', [`=.id=${g['.id']}`, `=target=${target}`]);
    }
    await upsertQueue({ router_id: routerId, level: 'global', name, target, max_limit: fmtLimit(g['max-limit']) || '0/0', router_queue_id: g['.id'], managed: ours(g) ? 1 : 0 });
    return name;
}

/** Antrean wilayah di bawah antrean global; dibuat sekali per router per penerapan. */
async function ensureAreaQueue(conn, ctx, routerId) {
    if (ctx.areaQueues.has(routerId)) return ctx.areaQueues.get(routerId);
    const parent = await ensureGlobalQueue(conn, routerId, ctx.block);
    const name = areaQueueName(ctx.area);
    const limit = fmtLimit(ctx.area.queue_limit) || '0/0';
    const q = await queueRow(conn, name);
    if (q && !ours(q)) throw Object.assign(new Error(`Antrean "${name}" sudah ada dan bukan buatan billing`), { router: true });
    let id = q?.['.id'];
    if (!q) {
        id = addedId(await conn.write('/queue/simple/add', [`=name=${name}`, `=target=${ctx.block}`, `=parent=${parent}`, `=max-limit=${limit}`, `=comment=${BILLING_TAG} wilayah #${ctx.area.id}`]))
            || (await queueRow(conn, name))?.['.id'];
    } else if (q.parent !== parent || !targetsOf(q).some((t) => bare(t) === ctx.block) || !sameLimit(q['max-limit'], limit) || q.disabled === 'true') {
        await conn.write('/queue/simple/set', [`=.id=${id}`, `=target=${ctx.block}`, `=parent=${parent}`, `=max-limit=${limit}`, '=disabled=no']);
    }
    await upsertQueue({ router_id: routerId, level: 'area', coverage_area_id: ctx.area.id, name, target: ctx.block, parent_name: parent, max_limit: limit, router_queue_id: id });
    ctx.areaQueues.set(routerId, name);
    return name;
}

/**
 * Buat (atau perbarui antrean buatan billing) untuk pelanggan. Antrean baru ditaruh di atas antrean dinamis PPPoE milik
 * pelanggan itu supaya yang dipakai router adalah antrean ini. Mengembalikan catatan untuk pengembalian.
 */
async function upsertCustomerQueue(conn, { routerId, customerId, areaId, name, username, ip, parent, limit }) {
    const comment = `${BILLING_TAG} pelanggan #${customerId}`;
    const target = `${ip}/32`;
    const q = await queueRow(conn, name);
    let change;
    let needKick = false;
    if (q && !ours(q)) throw new Error(`Antrean "${name}" sudah ada dan bukan buatan billing`);
    if (q) {
        change = { mode: 'updated', id: q['.id'], name, prev: { target: q.target || '', parent: q.parent || 'none', 'max-limit': q['max-limit'] || '0/0', disabled: q.disabled === 'true' ? 'yes' : 'no', comment: q.comment || '' } };
        await conn.write('/queue/simple/set', [`=.id=${q['.id']}`, `=target=${target}`, `=parent=${parent}`, `=max-limit=${limit}`, '=disabled=no', `=comment=${comment}`]);
    } else {
        const words = [`=name=${name}`, `=target=${target}`, `=parent=${parent}`, `=max-limit=${limit}`, `=comment=${comment}`];
        const [dyn] = (await conn.write('/queue/simple/print', [`?name=<pppoe-${username}>`, '=.proplist=.id'])) || [];
        let res;
        if (dyn) {
            try { res = await conn.write('/queue/simple/add', [...words, `=place-before=${dyn['.id']}`]); } catch (e) {
                logger.warn(`[IP-WILAYAH] place-before gagal untuk ${name}: ${e.message}`);
                res = await conn.write('/queue/simple/add', words);
                needKick = true;
            }
        } else {
            res = await conn.write('/queue/simple/add', words);
        }
        change = { mode: 'created', id: addedId(res) || (await queueRow(conn, name))?.['.id'], name };
    }
    await upsertQueue({ router_id: routerId, level: 'customer', coverage_area_id: areaId, customer_id: customerId, name, target, parent_name: parent, max_limit: limit, router_queue_id: change.id });
    return { change, needKick };
}

/** Kembalikan antrean pelanggan ke keadaan sebelum penerapan. */
async function undoCustomerQueue(conn, routerId, change) {
    if (!change) return;
    const q = await queueRow(conn, change.name);
    if (q && String(q.comment || '').startsWith(BILLING_TAG)) {
        if (change.mode === 'created') {
            await conn.write('/queue/simple/remove', [`=.id=${q['.id']}`]);
        } else {
            const p = change.prev;
            await conn.write('/queue/simple/set', [`=.id=${q['.id']}`, `=target=${p.target}`, `=parent=${p.parent}`, `=max-limit=${p['max-limit']}`, `=disabled=${p.disabled}`, `=comment=${p.comment}`]);
        }
    }
    await db().dbRun('DELETE FROM network_queues WHERE router_id = ? AND name = ? AND level = ?', [routerId, change.name, 'customer']);
}

const parseChanges = (json) => {
    const v = JSON.parse(json || '[]');
    return Array.isArray(v) ? { disabled: v, customer_queue: null } : { disabled: v.disabled || [], customer_queue: v.customer_queue || null };
};

async function logRow(fields) {
    const r = await db().dbRun(`INSERT INTO customer_ip_changes
        (batch_id, source, customer_id, coverage_area_id, router_id, pppoe_username, old_static_ip, old_remote_address, new_ip, queues_json, status, admin, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', '+7 hours'))`,
    [fields.batch_id || null, fields.source, fields.customer_id, fields.coverage_area_id || null, fields.router_id || null, fields.pppoe_username,
        fields.old_static_ip || null, fields.old_remote_address || null, fields.new_ip || null, fields.queues_json || '[]', fields.status, fields.admin || null]);
    return r.lastID;
}
const setLog = (id, status, extra = {}) => db().dbRun(
    `UPDATE customer_ip_changes SET status = ?, error = ?, queues_json = COALESCE(?, queues_json), updated_at = datetime('now', '+7 hours') WHERE id = ?`,
    [status, extra.error || null, extra.queues_json || null, id]);

/**
 * Terapkan rencana satu pelanggan: IP (billing dan router) lalu antrean pelanggan baru di bawah antrean
 * wilayah. Antrean lama tidak diubah. Melempar galat router supaya pemanggil bisa menghitung kegagalan berturut-turut.
 */
async function applyItem(it, ctx) {
    const d = db();
    const conn = await mikrotik().getMikrotikConnection(ctx.routers.get(it.router_id));
    if (!conn) throw Object.assign(new Error('Koneksi router gagal'), { router: true });
    const logId = await logRow({ batch_id: ctx.batchId, source: 'area', customer_id: it.customer_id, coverage_area_id: ctx.areaId, router_id: it.router_id,
        pppoe_username: it.pppoe_username, old_static_ip: it.old_static_ip, old_remote_address: it.old_remote_address, new_ip: it.new_ip, status: 'pending', admin: ctx.admin });
    const guardedIp = () => d.dbRun(`UPDATE customers SET static_ip = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND COALESCE(static_ip, '') = ?`, [it.new_ip, it.customer_id, it.old_static_ip || '']);

    // 1. IP
    if (it.action === 'adopt') {
        const r = await guardedIp();
        if (r.changes !== 1) { await setLog(logId, 'failed', { error: 'Data pelanggan berubah saat proses' }); return false; }
    } else if (it.action === 'move') {
        const secret = await findSecret(conn, it.pppoe_username).catch((e) => { throw Object.assign(e, { router: true }); });
        if (!secret || bare(secret['remote-address']) !== it.old_remote_address) {
            await setLog(logId, 'failed', { error: 'Akun di router berubah sejak pratinjau' });
            return false;
        }
        try {
            await setRemoteAddress(conn, secret['.id'], it.new_ip);
        } catch (e) {
            await setLog(logId, 'failed', { error: `Router: ${e.message}` });
            throw Object.assign(e, { router: true });
        }
        const r = await guardedIp();
        if (r.changes !== 1) {
            await setRemoteAddress(conn, secret['.id'], it.old_remote_address).catch(() => {});
            await setLog(logId, 'failed', { error: 'Data pelanggan berubah saat proses; router dikembalikan' });
            return false;
        }
    } else {
        const cur = await d.dbGet('SELECT static_ip FROM customers WHERE id = ?', [it.customer_id]);
        if (bare(cur?.static_ip) !== it.new_ip) { await setLog(logId, 'failed', { error: 'Data pelanggan berubah saat proses' }); return false; }
    }

    // 2. Antrean. IP sudah berubah: kegagalan di sini dicatat tanpa membatalkan IP (bisa diulang atau dikembalikan)
    const changes = { disabled: [], customer_queue: null };
    let queueError = null;
    let needKick = false;
    try {
        const parent = await ensureAreaQueue(conn, ctx, it.router_id);
        const res = await upsertCustomerQueue(conn, { routerId: it.router_id, customerId: it.customer_id, areaId: ctx.areaId, name: it.queue.name, username: it.pppoe_username, ip: it.new_ip, parent, limit: it.limit });
        changes.customer_queue = res.change;
        needKick = res.needKick;
    } catch (e) {
        queueError = `Antrean: ${e.message}`;
        logger.error(`[IP-WILAYAH] Antrean ${it.pppoe_username}: ${e.message}`);
    }
    await setLog(logId, 'applied', { queues_json: JSON.stringify(changes), error: queueError });
    if (!it.disabled && (it.action === 'move' || needKick)) {
        await kick(conn, it.pppoe_username).catch((e) => logger.warn(`[IP-WILAYAH] Gagal memutus sesi ${it.pppoe_username}: ${e.message}`));
    }
    return !queueError;
}

/**
 * Mulai penerapan satu wilayah di latar belakang. Rencana dihitung ulang di server;
 * customerIds (opsional) membatasi pelanggan yang diproses.
 */
async function startApply(areaId, { customerIds = null, admin = null } = {}) {
    if (job && job.running) throw Object.assign(new Error('Masih ada proses IP per wilayah yang berjalan'), { status: 409 });
    const plan = await buildPlan(areaId);
    if (plan.errors.length) throw Object.assign(new Error(plan.errors.join(' ')), { status: 400 });
    const wanted = customerIds ? new Set(customerIds.map(Number)) : null;
    const todo = plan.items.filter((it) => it.action !== 'skip' && (it.action !== 'keep' || it.queue.action !== 'ok') && (!wanted || wanted.has(it.customer_id)));
    if (!todo.length) throw Object.assign(new Error('Tidak ada pelanggan yang perlu diproses'), { status: 400 });
    if (todo.length > MAX_PER_RUN) throw Object.assign(new Error(`Maksimal ${MAX_PER_RUN} pelanggan per kali terapkan; pilih sebagian dulu.`), { status: 400 });

    const routers = new Map();
    for (const it of todo) if (!routers.has(it.router_id)) routers.set(it.router_id, await routerFor(it.router_id));
    const batchId = `area-${areaId}-${Date.now()}`;
    job = { kind: 'apply', batchId, areaId: Number(areaId), total: todo.length, done: 0, ok: 0, failed: 0, running: true, stopped: false, startedAt: new Date().toISOString() };
    const area = await db().dbGet('SELECT id, name, queue_limit FROM coverage_areas WHERE id = ?', [areaId]);
    const ctx = { batchId, areaId: Number(areaId), admin, routers, area, block: plan.area.block, areaQueues: new Map() };
    const current = job;

    (async () => {
        let routerErrors = 0;
        for (const it of todo) {
            try {
                const ok = await applyItem(it, ctx);
                current.ok += ok ? 1 : 0;
                current.failed += ok ? 0 : 1;
                routerErrors = 0;
            } catch (e) {
                current.failed++;
                logger.error(`[IP-WILAYAH] ${it.pppoe_username}: ${e.message}`);
                if (e.router && ++routerErrors >= MAX_ROUTER_ERRORS) { current.stopped = true; current.done++; break; }
            }
            current.done++;
            await sleep(KICK_DELAY_MS);
        }
        current.running = false;
        current.finishedAt = new Date().toISOString();
        logger.info(`[IP-WILAYAH] Selesai ${batchId}: ${current.ok} berhasil, ${current.failed} gagal${current.stopped ? ', dihentikan karena router gagal' : ''}`);
    })().catch((e) => { current.running = false; current.finishedAt = new Date().toISOString(); logger.error(`[IP-WILAYAH] ${e.message}`); });

    return { batchId, total: todo.length };
}

/** Kembalikan satu penerapan: IP router dan billing ke nilai lama, antrean diaktifkan lagi. */
async function startRevert(batchId, { admin = null } = {}) {
    await ensureSchema();
    if (job && job.running) throw Object.assign(new Error('Masih ada proses IP per wilayah yang berjalan'), { status: 409 });
    const rows = await db().dbAll(`SELECT * FROM customer_ip_changes WHERE batch_id = ? AND status IN ('applied', 'pending') ORDER BY id DESC`, [batchId]);
    if (!rows.length) throw Object.assign(new Error('Tidak ada perubahan yang bisa dikembalikan'), { status: 400 });
    job = { kind: 'revert', batchId, areaId: rows[0].coverage_area_id, total: rows.length, done: 0, ok: 0, failed: 0, running: true, stopped: false, startedAt: new Date().toISOString() };
    const current = job;

    (async () => {
        let routerErrors = 0;
        for (const row of rows) {
            try {
                await revertRow(row);
                current.ok++;
                routerErrors = 0;
            } catch (e) {
                current.failed++;
                await setLog(row.id, 'revert_failed', { error: e.message }).catch(() => {});
                logger.error(`[IP-WILAYAH] Gagal mengembalikan ${row.pppoe_username}: ${e.message}`);
                if (e.router && ++routerErrors >= MAX_ROUTER_ERRORS) { current.stopped = true; current.done++; break; }
            }
            current.done++;
            await sleep(KICK_DELAY_MS);
        }
        current.running = false;
        current.finishedAt = new Date().toISOString();
        logger.info(`[IP-WILAYAH] Pengembalian ${batchId} selesai oleh ${admin || '-'}: ${current.ok} berhasil, ${current.failed} gagal`);
    })().catch((e) => { current.running = false; current.finishedAt = new Date().toISOString(); logger.error(`[IP-WILAYAH] ${e.message}`); });

    return { batchId, total: rows.length };
}

async function revertRow(row) {
    const d = db();
    const rc = await routerFor(row.router_id);
    const conn = rc ? await mikrotik().getMikrotikConnection(rc) : null;
    if (!conn) throw Object.assign(new Error('Koneksi router gagal'), { router: true });
    let touched = false;
    const secret = await findSecret(conn, row.pppoe_username).catch((e) => { throw Object.assign(e, { router: true }); });
    if (secret && bare(secret['remote-address']) === row.new_ip && row.new_ip !== (row.old_remote_address || '')) {
        await setRemoteAddress(conn, secret['.id'], row.old_remote_address || '').catch((e) => { throw Object.assign(e, { router: true }); });
        touched = true;
    }
    await d.dbRun(`UPDATE customers SET static_ip = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND COALESCE(static_ip, '') = ?`, [row.old_static_ip || null, row.customer_id, row.new_ip || '']);
    const changes = parseChanges(row.queues_json);
    await undoCustomerQueue(conn, row.router_id, changes.customer_queue).catch((e) => { throw Object.assign(new Error(`Antrean pelanggan: ${e.message}`), { router: true }); });
    for (const q of changes.disabled) {
        try {
            const [cur] = await conn.write('/queue/simple/print', [`?.id=${q.id}`, '=.proplist=.id,name']);
            if (cur && cur.name === q.name) await conn.write('/queue/simple/set', [`=.id=${q.id}`, '=disabled=no', `=comment=${q.comment || ''}`]);
        } catch (e) {
            logger.warn(`[IP-WILAYAH] Antrean ${q.name} tidak bisa diaktifkan lagi: ${e.message}`);
        }
    }
    await setLog(row.id, 'reverted');
    if (touched) await kick(conn, row.pppoe_username).catch(() => {});
}

async function listBatches(limit = 30) {
    await ensureSchema();
    return db().dbAll(`SELECT b.batch_id, b.coverage_area_id, a.name AS area_name, MIN(b.created_at) AS created_at, MAX(b.admin) AS admin,
            SUM(b.status = 'applied') AS applied, SUM(b.status = 'failed') AS failed, SUM(b.status = 'reverted') AS reverted,
            SUM(b.status = 'pending') AS pending, SUM(b.status = 'revert_failed') AS revert_failed, COUNT(*) AS total
        FROM customer_ip_changes b LEFT JOIN coverage_areas a ON a.id = b.coverage_area_id
        WHERE b.source = 'area' AND b.batch_id IS NOT NULL
        GROUP BY b.batch_id ORDER BY MIN(b.id) DESC LIMIT ?`, [limit]);
}

async function batchRows(batchId) {
    await ensureSchema();
    return db().dbAll(`SELECT l.id, l.customer_id, c.name, l.pppoe_username, l.old_remote_address, l.old_static_ip, l.new_ip, l.status, l.error, l.queues_json, l.updated_at
        FROM customer_ip_changes l LEFT JOIN customers c ON c.id = l.customer_id
        WHERE l.batch_id = ? ORDER BY l.id`, [batchId]);
}

/* ------------------------------ edit pelanggan ------------------------------ */
/** Validasi IP dari form edit. Mengembalikan pesan galat atau null. */
async function validateCustomerIp(ip, customerId) {
    const v = bare(ip);
    if (!v) return null;
    if (!isIp(v)) return 'Format IP statis tidak valid.';
    const other = await db().dbGet(`SELECT id, name FROM customers WHERE status != 'deleted' AND id != ? AND (static_ip = ? OR static_ip = ? OR assigned_ip = ?)`, [customerId, v, `${v}/32`, v]);
    return other ? `IP ${v} sudah dipakai ${other.name}.` : null;
}

/**
 * Kirim perubahan IP dari halaman edit pelanggan ke router. IP kosong melepas remote-address
 * hanya bila router masih memakai IP lama dari billing.
 */
async function pushCustomerIp(customer, oldIp, newIp, { admin = null } = {}) {
    await ensureSchema();
    const from = bare(oldIp);
    const to = bare(newIp);
    if (from === to || !customer?.pppoe_username) return { changed: false };
    const rc = await routerFor(customer.router_id);
    if (!rc) return { changed: false, message: 'Router pelanggan belum diatur' };
    assertApiMode(rc);
    const conn = await mikrotik().getMikrotikConnection(rc);
    if (!conn) throw new Error('Koneksi router gagal');
    const secret = await findSecret(conn, customer.pppoe_username);
    if (!secret) return { changed: false, message: 'Akun PPPoE tidak ada di router' };
    const remote = bare(secret['remote-address']);
    if (!to && remote !== from) return { changed: false, message: 'Router tidak memakai IP lama dari billing; tidak diubah' };
    if (remote === to) return { changed: false };
    if (to) {
        const bySecret = (await conn.write('/ppp/secret/print', [`?remote-address=${to}`, '=.proplist=name'])) || [];
        const bySession = (await conn.write('/ppp/active/print', [`?address=${to}`, '=.proplist=name'])) || [];
        const other = [...bySecret, ...bySession].map((r) => r.name).find((n) => n && n !== customer.pppoe_username);
        if (other) return { changed: false, conflict: true, message: `IP ${to} sedang dipakai akun ${other} di router` };
    }
    const logId = await logRow({ source: 'edit', customer_id: customer.id, coverage_area_id: customer.coverage_area_id, router_id: rc.id, pppoe_username: customer.pppoe_username,
        old_static_ip: from, old_remote_address: remote, new_ip: to, status: 'pending', admin });
    try {
        await setRemoteAddress(conn, secret['.id'], to);
    } catch (e) {
        await setLog(logId, 'failed', { error: e.message });
        throw e;
    }
    await setLog(logId, 'applied');
    await kick(conn, customer.pppoe_username).catch(() => {});
    return { changed: true };
}

/**
 * Samakan antrean pelanggan buatan billing dengan data billing (IP, paket, nama). Dipanggil setelah edit
 * pelanggan atau ganti paket. Hanya menyentuh antrean yang tercatat dibuat billing.
 */
async function syncCustomerQueue(customerId) {
    await ensureSchema();
    const d = db();
    const rec = await d.dbGet(`SELECT * FROM network_queues WHERE level = 'customer' AND customer_id = ?`, [customerId]);
    if (!rec) return { changed: false };
    const c = await d.dbGet(`SELECT c.id, c.name, c.status, c.pppoe_username, c.static_ip, c.router_id, c.coverage_area_id, pk.name AS package_name, pk.speed, pk.queue_limit
        FROM customers c LEFT JOIN packages pk ON pk.id = c.package_id WHERE c.id = ?`, [customerId]);
    const rc = await routerFor(rec.router_id);
    const conn = rc ? await mikrotik().getMikrotikConnection(rc) : null;
    if (!conn) throw new Error('Koneksi router gagal');
    const byId = rec.router_queue_id ? ((await conn.write('/queue/simple/print', [`?.id=${rec.router_queue_id}`, '=.proplist=.id,name,target,parent,max-limit,disabled,comment'])) || [])[0] : null;
    const q = (byId && ours(byId) ? byId : null) || await queueRow(conn, rec.name);
    const ip = bare(c?.static_ip);
    const gone = !c || c.status === 'deleted' || !c.pppoe_username || !isIp(ip) || (c.router_id && Number(c.router_id) !== Number(rec.router_id));
    if (gone) {
        if (q && ours(q)) await conn.write('/queue/simple/remove', [`=.id=${q['.id']}`]);
        await d.dbRun('DELETE FROM network_queues WHERE id = ?', [rec.id]);
        return { changed: true, removed: true };
    }
    const limit = packageLimit(c);
    if (!limit) return { changed: false, message: `Batas kecepatan paket ${c.package_name || '-'} belum diisi` };
    const name = customerQueueName(c);
    if (!q) {
        await d.dbRun('DELETE FROM network_queues WHERE id = ?', [rec.id]);
        await upsertCustomerQueue(conn, { routerId: rec.router_id, customerId: c.id, areaId: rec.coverage_area_id, name, username: c.pppoe_username, ip, parent: rec.parent_name, limit });
        return { changed: true, recreated: true };
    }
    if (!ours(q)) return { changed: false, message: 'Antrean di router bukan buatan billing' };
    if (q.name === name && singleTarget(q) === ip && sameLimit(q['max-limit'], limit) && q.disabled !== 'true') return { changed: false };
    await conn.write('/queue/simple/set', [`=.id=${q['.id']}`, `=name=${name}`, `=target=${ip}/32`, `=max-limit=${limit}`, '=disabled=no']);
    await d.dbRun(`UPDATE network_queues SET name = ?, target = ?, max_limit = ?, router_queue_id = ?, status = 'synced', last_error = NULL,
        synced_at = datetime('now', '+7 hours'), updated_at = datetime('now', '+7 hours') WHERE id = ?`, [name, `${ip}/32`, limit, q['.id'], rec.id]);
    return { changed: true };
}

module.exports = {
    listAreas,
    setAreaBlock,
    buildPlan,
    startApply,
    startRevert,
    jobStatus,
    listBatches,
    batchRows,
    validateCustomerIp,
    pushCustomerIp,
    syncCustomerQueue,
    setAreaQueueLimit,
    setPackageLimit,
    listPackages,
    globalQueue,
    globalQueues,
    setGlobalLimit,
    // untuk pengujian
    _internal: {
        parseCidr, parseRange, validateBlock, effectiveBlock, hostRange, checkRouter, ensureSchema,
        fmtLimit, speedToLimit, packageLimit, customerQueueName, areaQueueName, globalQueueName,
        resetJob: () => { job = null; ready = null; }
    }
};
