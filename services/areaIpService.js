/**
 * IP tetap per wilayah untuk pelanggan PPPoE.
 *
 * Billing adalah sumber data: setiap wilayah (coverage_areas) punya satu blok IP, IP pelanggan
 * dipilih dari blok itu dan disimpan di customers.static_ip, lalu dikirim ke MikroTik sebagai
 * remote-address secret PPPoE. Kecepatan tetap dari profil paket, isolir tetap lewat profil.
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
const QUEUE_TAG = '[IP-WILAYAH]';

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
    const areas = await d.dbAll('SELECT id, name, code, ip_block FROM coverage_areas ORDER BY name COLLATE NOCASE');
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
        return { id: a.id, name: a.name, code: a.code, ip_block: a.ip_block || null, block, custom: Boolean(a.ip_block), customers: c.total, assigned, capacity };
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
    const queues = await conn.write('/queue/simple/print', ['?dynamic=false', '=.proplist=.id,name,target,parent,disabled,comment']);
    const pools = await conn.write('/ip/pool/print', ['=.proplist=name,ranges']);
    const addresses = await conn.write('/ip/address/print', ['=.proplist=address,disabled']);
    const localList = await conn.write('/ip/firewall/address-list/print', [`?list=${listName}`, '=.proplist=address,disabled']);
    return { conn, secrets: secrets || [], active: active || [], queues: queues || [], pools: pools || [], addresses: addresses || [], localList: localList || [], listName };
}

/** Pemeriksaan blok terhadap router: bentrok (galat) dan persiapan yang kurang (peringatan). */
function checkRouter(block, rt) {
    const errors = [];
    const warnings = [];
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
    const totalName = String(setting('area_ip_total_queue', 'ALL TRAFIC'));
    const total = rt.queues.find((q) => q.name === totalName);
    if (total && !String(total.target || '').split(',').some((t) => covers(parseRange(t), p))) {
        warnings.push(`Blok ${block} belum ada di target antrean "${totalName}".`);
    }
    return { errors, warnings };
}

/* ------------------------------ rencana ------------------------------ */
async function loadArea(areaId) {
    await ensureSchema();
    const area = await db().dbGet('SELECT id, name, code, ip_block FROM coverage_areas WHERE id = ?', [areaId]);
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
    const customers = await d.dbAll(`SELECT c.id, c.name, c.status, c.pppoe_username, c.static_ip, c.router_id, pk.name AS package_name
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
    for (const c of customers) {
        const rc = await configFor(c.router_id);
        if (!rc || routers.has(rc.id)) continue;
        const rt = await readRouter(rc);
        const check = checkRouter(block, rt);
        check.errors.forEach((e) => errors.push(`${rc.name}: ${e}`));
        check.warnings.forEach((w) => warnings.push(`${rc.name}: ${w}`));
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
        const s = secret[0];
        const session = rt.active.find((a) => a.name === c.pppoe_username);
        const remote = bare(s['remote-address']);
        const billingIp = bare(c.static_ip);
        const row = { ...base, old_remote_address: remote, current_ip: session?.address || '', online: Boolean(session), disabled: s.disabled === 'true' };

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

    // Antrean statis lama yang hanya menargetkan IP lama pelanggan: dinonaktifkan setelah pindah
    const parentsByRouter = new Map([...routers].map(([id, rt]) => [id, new Set(rt.queues.map((q) => q.parent).filter(Boolean))]));
    for (const it of items) {
        if (it.action !== 'move') { it.queues = []; continue; }
        const rt = routers.get(it.router_id);
        const old = new Set([it.old_remote_address, it.current_ip, bare(it.old_static_ip)].map(bare).filter((ip) => isIp(ip) && ip !== it.new_ip));
        const parents = parentsByRouter.get(it.router_id);
        it.queues = rt.queues
            .filter((q) => q.disabled !== 'true' && !parents.has(q.name))
            .filter((q) => {
                const targets = String(q.target || '').split(',').map(bare).filter(Boolean);
                return targets.length === 1 && old.has(targets[0]);
            })
            .map((q) => ({ id: q['.id'], name: q.name }));
    }

    items.sort((a, b) => a.customer_id - b.customer_id);
    const summary = items.reduce((s, it) => (s[it.action] = (s[it.action] || 0) + 1, s), { keep: 0, adopt: 0, move: 0, skip: 0 });
    return { area: { id: area.id, name: area.name, block }, summary, errors, warnings, items };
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

/** Pindahkan satu pelanggan sesuai rencana. Melempar galat router supaya pemanggil bisa menghitung kegagalan. */
async function applyItem(it, ctx) {
    const d = db();
    const conn = await mikrotik().getMikrotikConnection(ctx.routers.get(it.router_id));
    if (!conn) throw Object.assign(new Error('Koneksi router gagal'), { router: true });
    const logId = await logRow({ batch_id: ctx.batchId, source: 'area', customer_id: it.customer_id, coverage_area_id: ctx.areaId, router_id: it.router_id,
        pppoe_username: it.pppoe_username, old_static_ip: it.old_static_ip, old_remote_address: it.old_remote_address, new_ip: it.new_ip, status: 'pending', admin: ctx.admin });

    if (it.action === 'adopt') {
        const r = await d.dbRun(`UPDATE customers SET static_ip = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND COALESCE(static_ip, '') = ?`, [it.new_ip, it.customer_id, it.old_static_ip || '']);
        if (r.changes !== 1) { await setLog(logId, 'failed', { error: 'Data pelanggan berubah saat proses' }); return false; }
        await setLog(logId, 'applied');
        return true;
    }

    // Pastikan router masih seperti saat pratinjau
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
    const r = await d.dbRun(`UPDATE customers SET static_ip = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND COALESCE(static_ip, '') = ?`, [it.new_ip, it.customer_id, it.old_static_ip || '']);
    if (r.changes !== 1) {
        await setRemoteAddress(conn, secret['.id'], it.old_remote_address).catch(() => {});
        await setLog(logId, 'failed', { error: 'Data pelanggan berubah saat proses; router dikembalikan' });
        return false;
    }

    // Antrean lama dinonaktifkan (tidak dihapus); komentar lama disimpan untuk dikembalikan
    const done = [];
    for (const q of it.queues || []) {
        try {
            const [row] = await conn.write('/queue/simple/print', [`?.id=${q.id}`, '=.proplist=.id,name,comment,disabled']);
            if (!row || row.name !== q.name) continue;
            const comment = `${QUEUE_TAG} ${row.comment || ''}`.trim().slice(0, 250);
            await conn.write('/queue/simple/set', [`=.id=${q.id}`, '=disabled=yes', `=comment=${comment}`]);
            done.push({ id: q.id, name: q.name, comment: row.comment || '' });
        } catch (e) {
            logger.warn(`[IP-WILAYAH] Antrean ${q.name} tidak bisa dinonaktifkan: ${e.message}`);
        }
    }
    await setLog(logId, 'applied', { queues_json: JSON.stringify(done) });
    if (!it.disabled) await kick(conn, it.pppoe_username).catch((e) => logger.warn(`[IP-WILAYAH] Gagal memutus sesi ${it.pppoe_username}: ${e.message}`));
    return true;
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
    const todo = plan.items.filter((it) => (it.action === 'move' || it.action === 'adopt') && (!wanted || wanted.has(it.customer_id)));
    if (!todo.length) throw Object.assign(new Error('Tidak ada pelanggan yang perlu diproses'), { status: 400 });
    if (todo.length > MAX_PER_RUN) throw Object.assign(new Error(`Maksimal ${MAX_PER_RUN} pelanggan per kali terapkan; pilih sebagian dulu.`), { status: 400 });

    const routers = new Map();
    for (const it of todo) if (!routers.has(it.router_id)) routers.set(it.router_id, await routerFor(it.router_id));
    const batchId = `area-${areaId}-${Date.now()}`;
    job = { kind: 'apply', batchId, areaId: Number(areaId), total: todo.length, done: 0, ok: 0, failed: 0, running: true, stopped: false, startedAt: new Date().toISOString() };
    const ctx = { batchId, areaId: Number(areaId), admin, routers };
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
    for (const q of JSON.parse(row.queues_json || '[]')) {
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
    // untuk pengujian
    _internal: { parseCidr, parseRange, validateBlock, effectiveBlock, hostRange, checkRouter, ensureSchema, resetJob: () => { job = null; ready = null; } }
};
