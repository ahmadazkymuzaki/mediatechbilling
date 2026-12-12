/**
 * Perintah cepat MikroTik lewat WhatsApp untuk admin dan teknisi (hak akses diperiksa pemanggil):
 *   pppoe <nama/username>     detail sesi satu pelanggan
 *   logpppoe <nama/username>  log router yang menyangkut user itu
 *   ping <nama/username>      ping ke IP PPPoE pelanggan dari router
 *   router                    ringkasan kondisi router
 *   top                       pelanggan dengan trafik terbesar saat ini
 * Semuanya hanya membaca (print/ping), langsung dari router tanpa cache. Konfigurasi router tidak diubah.
 */
const logger = require('../config/logger');

const deps = {};
const TIMEOUT = 20000;
const PPPOE_SUBCOMMANDS = ['on', 'off', 'enable', 'disable', 'status', 'addadmin', 'addtech', 'addteknisi', 'interval', 'test', 'monitor', 'removeadmin', 'deladmin', 'removetech', 'deltech', 'removeteknisi', 'delteknisi'];
const SAFE_USER = /^[\w.@+-]{1,64}$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

const withTimeout = (p, ms = TIMEOUT) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
const parse = (text) => {
    const m = String(text || '').trim().match(/^[!/]?(pppoe|logpppoe|ping|router|top)(?:\s+(.*))?$/i);
    return m ? { cmd: m[1].toLowerCase(), arg: (m[2] || '').trim() } : null;
};

async function loadRouters() {
    return require('./dbService').dbAll('SELECT id, name FROM routers WHERE is_active = 1 ORDER BY id');
}
const routersOf = async () => (await (deps.loadRouters || loadRouters)());

/** Apakah pesan ini perintah milik layanan ini? (tidak merebut perintah lama yang masih dipakai) */
async function handles(text) {
    const p = parse(text);
    if (!p) return false;
    if (p.cmd === 'logpppoe') return true;
    if (p.cmd === 'router' || p.cmd === 'top') return true;
    if (!p.arg) return false; // "pppoe" / "ping" tanpa argumen tetap perintah lama
    const first = p.arg.split(/\s+/)[0].toLowerCase();
    if (p.cmd === 'ping') return !IPV4.test(first) && !first.includes('.');
    // pppoe <sesuatu>: bukan sub-perintah admin dan bukan nama router (perintah lama "pppoe <router>")
    if (PPPOE_SUBCOMMANDS.includes(first)) return false;
    const routers = await routersOf().catch(() => []);
    return !routers.some((r) => String(r.name).toLowerCase() === p.arg.toLowerCase());
}

async function findCustomers(q) {
    const { dbAll } = require('./dbService');
    const low = q.toLowerCase();
    const digits = q.replace(/\D/g, '');
    const rows = await dbAll(`SELECT c.id, c.name, c.pppoe_username AS username, c.router_id, c.status, c.static_ip, c.assigned_ip, o.name AS odp
        FROM customers c LEFT JOIN odps o ON o.id = c.odp_id
        WHERE lower(c.pppoe_username) = ? OR lower(c.pppoe_username) LIKE ? OR lower(c.name) LIKE ?
           OR (? <> '' AND length(?) >= 8 AND replace(replace(c.phone,'-',''),' ','') LIKE ?)
        ORDER BY (lower(c.pppoe_username) = ?) DESC, c.name LIMIT 8`,
    [low, `%${low}%`, `%${low}%`, digits, digits, `%${digits.slice(-9)}`, low]);
    const exact = rows.filter((r) => String(r.username || '').toLowerCase() === low);
    return exact.length === 1 ? exact : rows;
}

/** Cari pelanggan -> {customer, username} | {message} bila tidak ketemu / terlalu banyak. */
async function resolve(q) {
    const customers = await (deps.findCustomers || findCustomers)(q).catch(() => []);
    if (customers.length > 1) {
        return { message: ['Ada beberapa pelanggan yang cocok, ketik username-nya:', ...customers.map((c, i) => `${i + 1}. ${c.username || '(tanpa PPPoE)'} — ${c.name}`)].join('\n') };
    }
    if (customers.length === 1) {
        const c = customers[0];
        if (!c.username) return { message: `Pelanggan ${c.name} tidak memakai akun PPPoE (mis. IP statis).` };
        return { customer: c, username: c.username };
    }
    if (SAFE_USER.test(q)) return { customer: null, username: q };
    return { message: `Pelanggan "${q}" tidak ditemukan.` };
}

async function targetRouters(customer) {
    const all = await routersOf();
    if (!all.length) return [null];
    const own = customer && customer.router_id ? all.filter((r) => r.id === customer.router_id) : [];
    return own.length ? own : all;
}
const connect = async (router) => {
    const conn = await withTimeout((deps.getConnection || require('../config/mikrotik').getMikrotikConnection)(router));
    if (!conn) throw new Error('tidak terhubung');
    return conn;
};
const labelOf = (router) => (router ? router.name : 'MikroTik');

function logoutDate(value) {
    const m = String(value || '').match(/^([a-z]{3})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/i);
    return m && m[1].toLowerCase() in MONTHS ? new Date(+m[3], MONTHS[m[1].toLowerCase()], +m[2], +m[4], +m[5], +m[6]) : null;
}
function ago(date, now) {
    const min = Math.max(0, Math.round((now - date) / 60000));
    if (min < 1) return 'baru saja';
    if (min < 60) return `${min} menit`;
    if (min < 1440) return `${Math.floor(min / 60)} jam ${min % 60} mnt`;
    return `${Math.floor(min / 1440)} hari ${Math.floor((min % 1440) / 60)} jam`;
}
const bps = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} Mbps` : n >= 1e3 ? `${Math.round(n / 1e3)} kbps` : `${n} bps`);
const who = (c, u) => (c ? `${u} (${c.name})` : u);

/** Cari sesi aktif dan secret satu user di router yang relevan. */
async function lookup(username, customer) {
    const failed = [];
    for (const router of await targetRouters(customer)) {
        try {
            const conn = await connect(router);
            const active = (await withTimeout(conn.write('/ppp/active/print', [`?name=${username}`])))[0];
            const secret = (await withTimeout(conn.write('/ppp/secret/print', [`?name=${username}`])))[0];
            if (active || secret) return { conn, router, active, secret, failed };
        } catch (error) {
            logger.warn(`[MIKROTIK-CMD] ${labelOf(router)}: ${error.message}`);
            failed.push(labelOf(router));
        }
    }
    return { failed };
}
const notFound = (r, username) => (r.failed.length
    ? `❌ Tidak dapat membaca router: ${r.failed.join(', ')}.`
    : `Akun PPPoE "${username}" tidak ada di router.`);

async function detail(q, now) {
    const res = await resolve(q);
    if (res.message) return [res.message];
    const { customer, username } = res;
    const r = await lookup(username, customer);
    if (!r.active && !r.secret) return [notFound(r, username)];
    const lines = [`🔎 *PPPoE ${who(customer, username)}*`];
    if (r.active) {
        lines.push('Status: 🟢 *ONLINE*', `IP: ${r.active.address || '-'}`, `Uptime: ${r.active.uptime || '-'}`, `MAC (caller-id): ${r.active['caller-id'] || '-'}`);
    } else if (r.secret.disabled === 'true') {
        lines.push('Status: ⛔ *NONAKTIF* (akun dimatikan/isolir di router)');
    } else {
        lines.push('Status: 🔴 *OFFLINE*');
        const at = logoutDate(r.secret['last-logged-out']);
        lines.push(`Putus terakhir: ${at ? `${ago(at, now)} lalu` : (r.secret['last-logged-out'] || '-')}`);
        if (r.secret['last-caller-id']) lines.push(`MAC terakhir: ${r.secret['last-caller-id']}`);
    }
    if (r.secret) lines.push(`Profil: ${r.secret.profile || '-'}`);
    if (customer) lines.push(...[customer.odp ? `ODP: ${customer.odp}` : '', customer.status ? `Status tagihan/layanan: ${customer.status}` : ''].filter(Boolean));
    lines.push(`Router: ${labelOf(r.router)}`);
    return [lines.join('\n')];
}

async function logs(q, now) {
    const res = await resolve(q);
    if (res.message) return [res.message];
    const { customer, username } = res;
    const failed = [];
    let found = [], reached = 0;
    for (const router of await targetRouters(customer)) {
        try {
            const conn = await connect(router);
            const rows = await withTimeout(conn.write('/log/print', ['=.proplist=time,topics,message']));
            reached += 1;
            const needle = username.toLowerCase();
            found = found.concat(rows.filter((x) => String(x.message || '').toLowerCase().includes(needle)).map((x) => ({ ...x, router: labelOf(router) })));
        } catch (error) {
            logger.warn(`[MIKROTIK-CMD] log ${labelOf(router)}: ${error.message}`);
            failed.push(labelOf(router));
        }
    }
    if (!reached) return [`❌ Tidak dapat membaca log router: ${failed.join(', ')}.`];
    if (!found.length) return [`📜 Tidak ada log untuk *${username}* di buffer log router (log router terbatas dan tidak menyimpan lama).`];
    const last = found.slice(-12).map((x) => `• ${x.time} ${String(x.message).slice(0, 170)}`);
    return [[`📜 *LOG ${who(customer, username)}* (${last.length} terakhir dari ${found.length})`, ...last, failed.length ? `⚠️ Router tidak terjangkau: ${failed.join(', ')}` : ''].filter(Boolean).join('\n')];
}

async function ping(q) {
    const res = await resolve(q.split(/\s+/)[0]);
    if (res.message) return [res.message];
    const { customer, username } = res;
    const r = await lookup(username, customer);
    if (!r.active && !r.secret) return [notFound(r, username)];
    if (!r.active) return [`🔴 ${who(customer, username)} sedang offline, tidak bisa di-ping.`];
    const ip = String(r.active.address || '');
    if (!IPV4.test(ip)) return [`IP sesi ${username} tidak terbaca.`];
    const rows = await withTimeout(r.conn.write('/ping', [`=address=${ip}`, '=count=4']), 30000);
    const s = rows[rows.length - 1] || {};
    const sent = Number(s.sent || rows.length), recv = Number(s.received || 0);
    const lines = [`🏓 *PING ${who(customer, username)}* → ${ip}`, `Terkirim ${sent}, diterima ${recv}, hilang ${s['packet-loss'] !== undefined ? s['packet-loss'] : Math.round(((sent - recv) / (sent || 1)) * 100)}%`];
    if (recv) lines.push(`RTT: min ${s['min-rtt'] || '-'} · rata-rata ${s['avg-rtt'] || '-'} · maks ${s['max-rtt'] || '-'}`);
    else lines.push('⚠️ Tidak ada balasan: sesi online tetapi perangkat tidak menjawab (modem mati/di-filter?).');
    return [lines.join('\n')];
}

async function overview(arg) {
    const all = await routersOf();
    const filter = arg.toLowerCase();
    const picks = (all.length ? all : [null]).filter((r) => !r || !filter || String(r.name).toLowerCase() === filter);
    if (!picks.length) return [`Router "${arg}" tidak ditemukan. Router aktif: ${all.map((r) => r.name).join(', ')}`];
    const out = [];
    for (const router of picks) {
        try {
            const conn = await connect(router);
            const res = (await withTimeout(conn.write('/system/resource/print')))[0] || {};
            let temp = '';
            try {
                const health = await withTimeout(conn.write('/system/health/print'), 8000);
                const t = health.find((h) => h.name === 'temperature') || health[0];
                temp = t && (t.name === 'temperature' ? t.value : t.temperature);
            } catch (_) { /* tidak semua perangkat punya sensor */ }
            const secrets = await withTimeout(conn.write('/ppp/secret/print', ['=.proplist=name,disabled']));
            const active = await withTimeout(conn.write('/ppp/active/print', ['=.proplist=name']));
            const ifaces = await withTimeout(conn.write('/interface/print', ['=.proplist=name,type,running,disabled']));
            const down = ifaces.filter((i) => i.disabled !== 'true' && i.running !== 'true' && !/pppoe|pptp|l2tp|sstp|ovpn/.test(i.type || ''));
            const cpu = Number(res['cpu-load'] || 0);
            const total = Number(res['total-memory'] || 0), free = Number(res['free-memory'] || 0);
            const ram = total ? Math.round(((total - free) / total) * 100) : 0;
            const enabled = secrets.filter((s) => s.disabled !== 'true').length;
            out.push([`🖥️ *ROUTER ${labelOf(router)}* (${res['board-name'] || '-'}, RouterOS ${res.version || '-'})`,
                `Uptime: ${res.uptime || '-'}`,
                `CPU: ${cpu}%${cpu >= 80 ? ' ⚠️ tinggi' : ''} · RAM terpakai: ${ram}%${ram >= 90 ? ' ⚠️' : ''}${temp ? ` · Suhu: ${temp}°C` : ''}`,
                `PPPoE: ${active.length} online · ${Math.max(enabled - active.length, 0)} offline · ${secrets.length - enabled} nonaktif (total ${secrets.length})`,
                down.length ? `Interface tidak running (${down.length}): ${down.slice(0, 10).map((i) => i.name).join(', ')}${down.length > 10 ? ', ...' : ''}` : 'Interface: semua yang aktif running'].join('\n'));
        } catch (error) {
            logger.warn(`[MIKROTIK-CMD] router ${labelOf(router)}: ${error.message}`);
            out.push(`❌ Router ${labelOf(router)} tidak terjangkau: ${error.message}`);
        }
    }
    return [out.join('\n\n')];
}

async function top(arg) {
    const all = await routersOf();
    const filter = arg.toLowerCase();
    const picks = (all.length ? all : [null]).filter((r) => !r || !filter || String(r.name).toLowerCase() === filter);
    if (!picks.length) return [`Router "${arg}" tidak ditemukan.`];
    const failed = [];
    let rows = [], reached = 0;
    for (const router of picks) {
        try {
            const conn = await connect(router);
            const q = await withTimeout(conn.write('/queue/simple/print', ['=.proplist=name,rate,disabled']));
            reached += 1;
            rows = rows.concat(q);
        } catch (error) {
            logger.warn(`[MIKROTIK-CMD] top ${labelOf(router)}: ${error.message}`);
            failed.push(labelOf(router));
        }
    }
    if (!reached) return [`❌ Tidak dapat membaca router: ${failed.join(', ')}.`];
    const names = await (deps.loadNames || (async () => {
        const list = await require('./dbService').dbAll("SELECT pppoe_username AS u, name FROM customers WHERE pppoe_username IS NOT NULL AND pppoe_username <> ''");
        return new Map(list.map((x) => [String(x.u).toLowerCase(), x.name]));
    }))().catch(() => new Map());
    const ranked = rows.filter((x) => x.disabled !== 'true').map((x) => {
        const [up, down] = String(x.rate || '0/0').split('/').map((n) => Number(n) || 0);
        const user = String(x.name || '').replace(/^<pppoe-(.*)>$/, '$1');
        return { user, up, down, sum: up + down };
    }).filter((x) => x.sum > 0).sort((a, b) => b.sum - a.sum).slice(0, 10);
    if (!ranked.length) return ['📊 Tidak ada trafik berjalan yang terbaca dari antrean (simple queue) router.'];
    const lines = ranked.map((x, i) => `${i + 1}. ${who(names.has(x.user.toLowerCase()) ? { name: names.get(x.user.toLowerCase()) } : null, x.user)}\n    ⬇ ${bps(x.down)} · ⬆ ${bps(x.up)}`);
    return [[`📊 *TOP TRAFIK SAAT INI* (10 teratas, langsung dari router)`, ...lines, failed.length ? `⚠️ Router tidak terjangkau: ${failed.join(', ')}` : ''].filter(Boolean).join('\n')];
}

/** Hasil: array pesan. */
async function reply(text, now = new Date()) {
    const p = parse(text);
    if (!p) return [];
    if (['pppoe', 'logpppoe', 'ping'].includes(p.cmd) && !p.arg) return [`Format: *${p.cmd} <nama atau username pelanggan>*`];
    switch (p.cmd) {
        case 'pppoe': return detail(p.arg, now);
        case 'logpppoe': return logs(p.arg, now);
        case 'ping': return ping(p.arg);
        case 'router': return overview(p.arg);
        default: return top(p.arg);
    }
}

module.exports = { deps, parse, handles, reply, logoutDate };
