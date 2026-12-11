/**
 * Portal isolir PPPoE (captive portal). Billing dan MikroTik harus satu jaringan tanpa NAT di antaranya,
 * supaya halaman /isolir mengenali pelanggan dari IP PPPoE-nya.
 * Semua aturan firewall hanya mengenai rentang IP pool isolir dan ditandai komentar MTD-ISOLIR.
 */
const http = require('http');
const logger = require('../config/logger');
const settingsManager = require('../config/settingsManager');

const TAG = 'MTD-ISOLIR';
const POOL = 'mtd-isolir';
const ALLOW = 'MTD-ISOLIR-ALLOW';
const PAYMENT_HOSTS = ['tripay.co.id', 'api.tripay.co.id', 'checkout.tripay.co.id', 'assets.tripay.co.id', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

const BANK_TAG = 'MTD-BANK'; // sengaja beda awalan: tidak ikut terhapus oleh "Hapus aturan"
// Domain utama; subdomainnya ikut (RouterOS 7)
const DEFAULT_ALLOW = ['klikbca.com', 'bca.co.id', 'bri.co.id', 'bankmandiri.co.id', 'bni.co.id', 'bankbsi.co.id', 'btn.co.id', 'cimbniaga.co.id',
    'permatabank.com', 'danamon.co.id', 'seabank.co.id', 'jago.com', 'dana.id', 'ovo.id', 'gopay.co.id', 'gojek.com', 'gojekapi.com',
    'shopee.co.id', 'shopeepay.co.id', 'linkaja.id', 'tripay.co.id'];
// Membuka domain ini membuat HP mengira internet normal, sehingga notif login tidak muncul
const PROBE = /(^|\.)(google\.com|googleapis\.com|gstatic\.com|apple\.com|msftconnecttest\.com|msftncsi\.com|miui\.com|android\.com)$/;

const REMINDER_TAG = 'MTD-INGAT';
const REMINDED = 'MTD-SUDAH-INGAT';
const QUEUE = { up: 'mtd-isolir-up', down: 'mtd-isolir-down' };
const getSetting = (key, fallback) => settingsManager.getSetting(key, fallback);
const fail = (message) => Object.assign(new Error(message), { status: 400 });

const ipToInt = (ip) => {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
    const parts = m ? m.slice(1).map(Number) : null;
    return parts && parts.every((n) => n <= 255) ? parts.reduce((sum, n) => sum * 256 + n, 0) : null;
};

/** "a-b", "a" atau "a/24" -> [awal, akhir] */
function toRange(text) {
    const value = String(text || '').trim();
    if (value.includes('/')) {
        const [ip, bits] = value.split('/');
        const base = ipToInt(ip);
        if (base === null) return null;
        const size = 2 ** (32 - Number(bits));
        const start = base - (base % size);
        return [start, start + size - 1];
    }
    const [a, b] = value.split('-');
    const start = ipToInt(a);
    const end = b === undefined ? start : ipToInt(b);
    return start === null || end === null ? null : [start, end];
}

const profileName = () => getSetting('isolir_profile', 'isolir');

function config() {
    const saved = getSetting('isolir_portal', {}) || {};
    return {
        routerId: '', billingIp: '', appPort: String(getSetting('server_port', '3001')), redirectPort: '8856',
        gateway: '10.255.10.1', poolStart: '10.255.10.2', poolEnd: '10.255.10.254', rate: '1M/1M',
        enabled: false, previousProfile: null, reminder: null, reminderRate: '3M/3M', stage: null, stageDays: '5', allowDomains: DEFAULT_ALLOW.join('\n'), ...saved
    };
}

// Banner di halaman isolir (mis. tawaran paket lebih hemat). Teksnya diatur admin.
const PROMO_DEFAULT = {
    enabled: false,
    title: 'Belum mampu bayar paket sekarang?',
    text: 'Ada paket lebih hemat Rp 115.000 per bulan. Hubungi admin untuk pindah paket.',
    button: 'Ganti ke paket hemat'
};

const promo = () => ({ ...PROMO_DEFAULT, ...(getSetting('isolir_promo', {}) || {}) });

function validatePromo(input) {
    const clean = (value, max, label) => {
        const text = String(value ?? '').replace(/\s+/g, ' ').trim();
        if (!text) throw fail(`${label} tidak boleh kosong.`);
        if (text.length > max) throw fail(`${label} maksimal ${max} karakter.`);
        return text;
    };
    return {
        enabled: input?.promoEnabled === 'on' || input?.promoEnabled === true,
        title: clean(input?.promoTitle, 80, 'Judul banner'),
        text: clean(input?.promoText, 300, 'Isi banner'),
        button: clean(input?.promoButton, 40, 'Teks tombol')
    };
}

const savePromo = (value) => settingsManager.setSetting('isolir_promo', value);

function publicHost() {
    try { return new URL(getSetting('app_base_url', '')).hostname; } catch (_) { return ''; }
}

/** Validasi isian form; mengembalikan konfigurasi bersih. */
function validate(input) {
    const cfg = {};
    for (const key of ['routerId', 'billingIp', 'appPort', 'redirectPort', 'gateway', 'poolStart', 'poolEnd', 'rate']) cfg[key] = String(input?.[key] ?? '').trim();
    const [billing, gateway, start, end] = [cfg.billingIp, cfg.gateway, cfg.poolStart, cfg.poolEnd].map(ipToInt);
    if (billing === null) throw fail('IP server billing tidak valid. Isi IP lokal server, bukan domain.');
    if (/^127\./.test(cfg.billingIp)) throw fail('IP server billing harus IP jaringan lokal, bukan 127.0.0.1.');
    if (gateway === null || start === null || end === null || start > end) throw fail('Rentang IP isolir tidak valid.');
    if (end - start > 4095) throw fail('Rentang IP isolir terlalu besar (maksimal 4096 alamat).');
    if ((gateway >= start && gateway <= end) || (billing >= start && billing <= end)) throw fail('Gateway dan IP billing harus di luar rentang IP isolir.');
    for (const key of ['appPort', 'redirectPort']) {
        if (!/^\d{1,5}$/.test(cfg[key]) || Number(cfg[key]) < 1 || Number(cfg[key]) > 65535) throw fail('Port tidak valid.');
    }
    if (cfg.appPort === cfg.redirectPort) throw fail('Port pengalih harus berbeda dari port aplikasi.');
    if (!/^\d+[kM]\/\d+[kM]$/.test(cfg.rate)) throw fail('Batas kecepatan ditulis seperti 1M/1M atau 512k/512k.');
    return cfg;
}

/** Satu domain per baris -> daftar domain bersih. */
function parseDomains(text) {
    const list = [...new Set(String(text || '').toLowerCase().split(/[\s,]+/).map((d) => d.replace(/^https?:\/\//, '').replace(/^\*\./, '').replace(/\/.*$/, '')).filter(Boolean))];
    const wrong = list.find((d) => !/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(d));
    if (wrong) throw fail(`Domain tidak valid: ${wrong}`);
    const probe = list.find((d) => PROBE.test(d));
    if (probe) throw fail(`${probe} tidak boleh dibuka: HP memakainya untuk memunculkan notif login.`);
    if (!list.length || list.length > 200) throw fail('Isi 1 sampai 200 domain.');
    return list;
}

/** Daftar perintah RouterOS: dipakai untuk script maupun API supaya isinya selalu sama. */
function plan(cfg, profile = profileName()) {
    const source = `${cfg.poolStart}-${cfg.poolEnd}`;
    const allow = [cfg.billingIp, publicHost(), ...PAYMENT_HOSTS].filter(Boolean);
    const rule = (path, params, label) => ({ path, params: { ...params, comment: `${TAG}: ${label}` } });
    const filter = (params, label) => rule('/ip/firewall/filter', { chain: 'forward', 'src-address': source, ...params }, label);
    return {
        pool: { name: POOL, ranges: source, comment: TAG },
        profile: { name: profile, 'local-address': cfg.gateway, 'remote-address': POOL, 'rate-limit': cfg.rate },
        allow: [...new Set(allow)].map((address) => rule('/ip/firewall/address-list', { list: ALLOW, address }, 'boleh diakses')),
        filter: [
            filter({ 'dst-address-list': ALLOW, action: 'accept' }, 'billing dan pembayaran'),
            filter({ protocol: 'udp', 'dst-port': '53', action: 'accept' }, 'DNS'),
            filter({ protocol: 'tcp', 'dst-port': '53', action: 'accept' }, 'DNS tcp'),
            filter({ protocol: 'tcp', action: 'reject', 'reject-with': 'tcp-reset' }, 'tolak TCP lain'),
            filter({ action: 'drop' }, 'blokir sisanya')
        ],
        nat: [
            rule('/ip/firewall/nat', { chain: 'srcnat', 'src-address': source, 'dst-address': cfg.billingIp, action: 'accept' }, 'jangan NAT ke billing'),
            rule('/ip/firewall/nat', { chain: 'dstnat', 'src-address': source, protocol: 'tcp', 'dst-port': '80', 'dst-address-list': `!${ALLOW}`, action: 'dst-nat', 'to-addresses': cfg.billingIp, 'to-ports': cfg.redirectPort }, 'alihkan ke halaman isolir')
        ]
    };
}

const cli = (value) => (/^[\w.:/!-]+$/.test(value) ? value : `"${String(value).replace(/["\\$]/g, '\\$&')}"`);
const args = (params) => Object.entries(params).map(([k, v]) => `${k}=${cli(v)}`).join(' ');

/** Script untuk ditempel manual di terminal MikroTik. */
function script(cfg, profile = profileName()) {
    const p = plan(cfg, profile);
    const name = cli(p.profile.name);
    const { name: _name, ...profileParams } = p.profile;
    const tagged = `[find where comment~"^${TAG}"]`;
    return [
        '# Portal isolir MediaTech - aman dijalankan ulang',
        `/ip firewall filter remove ${tagged}`,
        `/ip firewall nat remove ${tagged}`,
        `/ip firewall address-list remove ${tagged}`,
        `:if ([:len [/ip pool find name=${POOL}]] = 0) do={ /ip pool add ${args(p.pool)} } else={ /ip pool set [find name=${POOL}] ranges=${p.pool.ranges} }`,
        `:if ([:len [/ppp profile find name=${name}]] = 0) do={ /ppp profile add ${args(p.profile)} comment=${TAG} } else={ /ppp profile set [find name=${name}] ${args(profileParams)} }`,
        ...p.allow.map((r) => `/ip firewall address-list add ${args(r.params)}`),
        ...p.filter.map((r) => `/ip firewall filter add ${args(r.params)}`),
        // satu kali pindah supaya urutannya tetap; baris dinamis tidak bisa dijadikan patokan
        `:do { /ip firewall filter move ${tagged} destination=[:pick [/ip firewall filter find where dynamic=no] 0] } on-error={}`,
        ...p.nat.map((r) => `/ip firewall nat add ${args(r.params)}`),
        `:do { /ip firewall nat move ${tagged} destination=[:pick [/ip firewall nat find where dynamic=no] 0] } on-error={}`
    ].join('\n') + '\n';
}

const toWords = (params) => Object.entries(params).map(([k, v]) => `=${k}=${v}`);
const mine = (row) => String(row.comment || '').startsWith(TAG);

async function removeTagged(conn) {
    let removed = 0;
    for (const path of ['/ip/firewall/filter', '/ip/firewall/nat', '/ip/firewall/address-list']) {
        for (const row of (await conn.write(`${path}/print`)).filter(mine)) {
            await conn.write(`${path}/remove`, [`=.id=${row['.id']}`]);
            removed += 1;
        }
    }
    return removed;
}

// Tolak bila rentang isolir bentrok dengan IP yang sudah dipakai pelanggan lain
async function assertPoolFree(conn, cfg) {
    const [start, end] = toRange(`${cfg.poolStart}-${cfg.poolEnd}`);
    const overlaps = (text) => String(text || '').split(',').map(toRange).some((r) => r && r[0] <= end && r[1] >= start);
    const pool = (await conn.write('/ip/pool/print')).find((p) => p.name !== POOL && overlaps(p.ranges));
    if (pool) throw fail(`Rentang IP isolir bentrok dengan pool "${pool.name}" di MikroTik. Pilih rentang lain.`);
    const secret = (await conn.write('/ppp/secret/print')).find((s) => s.profile !== profileName() && overlaps(s['remote-address']));
    if (secret) throw fail(`Rentang IP isolir dipakai secret "${secret.name}". Pilih rentang lain.`);
}

/** Pasang ke router. Mengembalikan nilai profil sebelum diubah, atau null bila tidak ada yang perlu dicatat. */
async function apply(conn, cfg) {
    const setup = await existingSetup(conn);
    if (setup.allowList) throw fail(`Router sudah punya aturan isolir sendiri (daftar izin "${setup.allowList}"). Pakai tombol "Kirim daftar izin" saja.`);
    await assertPoolFree(conn, cfg);
    const p = plan(cfg);
    await removeTagged(conn);

    const existingPool = (await conn.write('/ip/pool/print')).find((row) => row.name === POOL);
    if (existingPool) await conn.write('/ip/pool/set', [`=.id=${existingPool['.id']}`, `=ranges=${p.pool.ranges}`]);
    else await conn.write('/ip/pool/add', toWords(p.pool));

    const profile = (await conn.write('/ppp/profile/print')).find((row) => row.name === p.profile.name);
    let previous = null;
    if (profile) {
        if (profile['remote-address'] !== POOL) {
            previous = { 'local-address': profile['local-address'] || '', 'remote-address': profile['remote-address'] || '', 'rate-limit': profile['rate-limit'] || '' };
        }
        const { name: _name, ...params } = p.profile;
        await conn.write('/ppp/profile/set', [`=.id=${profile['.id']}`, ...toWords(params)]);
    } else {
        await conn.write('/ppp/profile/add', toWords({ ...p.profile, comment: TAG }));
    }

    for (const r of p.allow) await conn.write(`${r.path}/add`, toWords(r.params));
    for (const rules of [p.filter, p.nat]) {
        // Taruh paling atas; aturan dinamis tidak bisa dijadikan patokan
        const anchor = (await conn.write(`${rules[0].path}/print`)).find((row) => row.dynamic !== 'true' && !mine(row));
        for (const r of rules) {
            await conn.write(`${r.path}/add`, [...toWords(r.params), ...(anchor ? [`=place-before=${anchor['.id']}`] : [])]);
        }
    }
    return previous;
}

// Aturan isolir yang sudah ada di router: dikenali dari address-list profil PPPoE isolir
async function existingSetup(conn) {
    const profile = (await conn.write('/ppp/profile/print')).find((row) => row.name === profileName());
    const sourceList = profile?.['address-list'] || '';
    if (!sourceList) return { sourceList: '', allowList: '' };
    const rule = (await conn.write('/ip/firewall/filter/print')).find((row) => !mine(row) && row['src-address-list'] === sourceList && String(row['dst-address-list'] || '').startsWith('!'));
    return { sourceList, allowList: rule ? rule['dst-address-list'].slice(1) : '' };
}

async function removeAllowed(conn) {
    let removed = 0;
    for (const path of ['/ip/dns/static', '/ip/firewall/nat', '/ip/firewall/address-list']) {
        for (const row of (await conn.write(`${path}/print`)).filter((r) => String(r.comment || '').startsWith(BANK_TAG))) {
            await conn.write(`${path}/remove`, [`=.id=${row['.id']}`]);
            removed += 1;
        }
    }
    return removed;
}

/** Tambahkan domain bank/pembayaran ke daftar yang boleh diakses pelanggan isolir. Aturan lain tidak diubah. */
async function allowDomains(conn, domains, cfg = config()) {
    const setup = await existingSetup(conn);
    const list = setup.allowList || ALLOW;
    const version = String((await conn.write('/system/resource/print'))[0]?.version || '');
    const bySubdomain = Number(version.split('.')[0]) >= 7
        && (await conn.write('/ip/dns/print'))[0]?.['allow-remote-requests'] === 'true';
    await removeAllowed(conn);

    const taken = new Set((await conn.write('/ip/dns/static/print')).map((r) => r.name));
    for (const domain of domains) {
        await conn.write('/ip/firewall/address-list/add', toWords({ list, address: domain, comment: BANK_TAG }));
        if (bySubdomain && !taken.has(domain)) {
            await conn.write('/ip/dns/static/add', toWords({ name: domain, type: 'FWD', 'match-subdomain': 'yes', 'address-list': list, comment: BANK_TAG }));
        }
    }
    if (bySubdomain) {
        // DNS pelanggan isolir lewat router supaya IP subdomain bank ikut masuk daftar izin
        const source = setup.sourceList ? { 'src-address-list': setup.sourceList } : { 'src-address': `${cfg.poolStart}-${cfg.poolEnd}` };
        for (const protocol of ['udp', 'tcp']) {
            const anchor = (await conn.write('/ip/firewall/nat/print')).find((r) => r.dynamic !== 'true' && !String(r.comment || '').startsWith(BANK_TAG));
            await conn.write('/ip/firewall/nat/add', [
                ...toWords({ chain: 'dstnat', ...source, protocol, 'dst-port': '53', action: 'redirect', 'to-ports': '53', comment: `${BANK_TAG}: DNS lewat router` }),
                ...(anchor ? [`=place-before=${anchor['.id']}`] : [])
            ]);
        }
    }
    return { list, count: domains.length, bySubdomain };
}

// ---- Mode pengingat: internet tetap jalan (dilambatkan), akses HTTP dialihkan ke halaman tagihan sampai dibayar ----
function validateReminder(input) {
    const cfg = {};
    for (const key of ['routerId', 'billingIp', 'appPort', 'redirectPort', 'reminderRate']) cfg[key] = String(input?.[key] ?? '').trim();
    if (ipToInt(cfg.billingIp) === null || /^127\./.test(cfg.billingIp)) throw fail('Isi IP lokal server billing, bukan domain atau 127.0.0.1.');
    for (const key of ['appPort', 'redirectPort']) {
        if (!/^\d{1,5}$/.test(cfg[key]) || Number(cfg[key]) < 1 || Number(cfg[key]) > 65535) throw fail('Port tidak valid.');
    }
    if (cfg.appPort === cfg.redirectPort) throw fail('Port pengalih harus berbeda dari port aplikasi.');
    if (!/^\d+[kM]\/\d+[kM]$/.test(cfg.reminderRate)) throw fail('Batas kecepatan ditulis seperti 3M/3M.');
    // hanya dipakai bila profil isolir belum ada atau belum punya IP
    for (const key of ['gateway', 'poolStart', 'poolEnd']) if (input?.[key] !== undefined) cfg[key] = String(input[key]).trim();
    return cfg;
}

async function removeReminderRules(conn) {
    // queue tree dihapus sebelum queue type yang dipakainya
    const byName = (row) => Object.values(QUEUE).includes(row.name);
    const byComment = (row) => String(row.comment || '').startsWith(REMINDER_TAG);
    for (const [path, owned] of [['/queue/tree', byName], ['/queue/type', byName], ['/ip/firewall/mangle', byComment],
        ['/ip/firewall/filter', byComment], ['/ip/firewall/nat', byComment]]) {
        for (const row of (await conn.write(`${path}/print`)).filter(owned)) {
            await conn.write(`${path}/remove`, [`=.id=${row['.id']}`]);
        }
    }
    // sisa daftar pembebasan dari versi lama ikut dibersihkan
    for (const row of (await conn.write('/ip/firewall/address-list/print')).filter((r) => r.list === REMINDED)) {
        await conn.write('/ip/firewall/address-list/remove', [`=.id=${row['.id']}`]);
    }
}

/**
 * Batas per pelanggan lewat queue tree + PCQ: ikut isi address-list, jadi berlaku untuk IP statis maupun
 * dinamis dan tidak kalah oleh simple queue manual.
 */
async function addSpeedLimit(conn, list, rate) {
    const [upload, download] = rate.split('/');
    const sides = [
        { name: QUEUE.up, rate: upload, field: 'src-address-list', classifier: 'src-address' },
        { name: QUEUE.down, rate: download, field: 'dst-address-list', classifier: 'dst-address' }
    ];
    // harus di atas penanda paket lain (mis. bypass speedtest) yang menghentikan pemrosesan
    const anchor = (await conn.write('/ip/firewall/mangle/print')).find((r) => r.action === 'mark-packet' && r.chain === 'forward' && r.dynamic !== 'true');
    for (const side of sides) {
        await conn.write('/queue/type/add', toWords({ name: side.name, kind: 'pcq', 'pcq-rate': side.rate, 'pcq-classifier': side.classifier }));
        await conn.write('/ip/firewall/mangle/add', [
            ...toWords({ chain: 'forward', [side.field]: list, action: 'mark-packet', 'new-packet-mark': side.name, passthrough: 'no', comment: `${REMINDER_TAG}: tandai ${side.name}` }),
            ...(anchor ? [`=place-before=${anchor['.id']}`] : [])
        ]);
        await conn.write('/queue/tree/add', toWords({ name: side.name, parent: 'global', 'packet-mark': side.name, queue: side.name, comment: `${REMINDER_TAG}: batas ${side.rate} per pelanggan` }));
    }
}

/** Lengkapi profil PPPoE isolir (router baru). Yang sudah terisi tidak diubah. */
async function ensureProfile(conn, cfg) {
    const find = async () => (await conn.write('/ppp/profile/print')).find((row) => row.name === profileName());
    const profile = await find();
    const empty = (value) => !value || value === '0.0.0.0';
    const changes = {};
    if (empty(profile?.['local-address']) || empty(profile?.['remote-address'])) {
        const [gateway, start, end] = [cfg.gateway, cfg.poolStart, cfg.poolEnd].map(ipToInt);
        if (gateway === null || start === null || end === null || start > end || (gateway >= start && gateway <= end)) {
            throw fail('Isi Gateway isolir dan rentang IP isolir di formulir bawah; profil isolir di router belum punya IP.');
        }
        if (empty(profile?.['remote-address'])) {
            await assertPoolFree(conn, cfg);
            const pool = (await conn.write('/ip/pool/print')).find((row) => row.name === POOL);
            if (!pool) await conn.write('/ip/pool/add', toWords({ name: POOL, ranges: `${cfg.poolStart}-${cfg.poolEnd}`, comment: TAG }));
            changes['remote-address'] = POOL;
        }
        if (empty(profile?.['local-address'])) changes['local-address'] = cfg.gateway;
    }
    if (!profile?.['address-list']) changes['address-list'] = 'ISOLIR_LIST';
    if (!profile) await conn.write('/ppp/profile/add', toWords({ name: profileName(), ...changes, comment: TAG }));
    else if (Object.keys(changes).length) await conn.write('/ppp/profile/set', [`=.id=${profile['.id']}`, ...toWords(changes)]);
    return find();
}

/**
 * Pasang mode pengingat. Aturan blokir lama hanya dimatikan (tidak dihapus); apa yang dimatikan
 * dicatat lewat remember() sebelum router diubah, supaya selalu bisa dikembalikan.
 */
async function applyReminder(conn, cfg, previousState, remember) {
    const profile = await ensureProfile(conn, cfg);
    const list = profile['address-list'];

    const blocking = async (path, actions) => (await conn.write(`${path}/print`))
        .filter((r) => r['src-address-list'] === list && actions.includes(r.action) && r.disabled !== 'true' && r.dynamic !== 'true' && !String(r.comment || '').startsWith('MTD-'))
        .map((r) => ({ path, id: r['.id'] }));
    const off = [...await blocking('/ip/firewall/filter', ['drop', 'reject']), ...await blocking('/ip/firewall/nat', ['redirect', 'dst-nat'])];
    const state = {
        rate: previousState ? previousState.rate : (profile['rate-limit'] || ''),
        parent: previousState?.parent ?? (profile['parent-queue'] || 'none'),
        disabled: [...new Map([...(previousState?.disabled || []), ...off].map((r) => [`${r.path}${r.id}`, r])).values()]
    };
    remember(state);

    await removeReminderRules(conn);
    const label = (text) => ({ comment: `${REMINDER_TAG}: ${text}` });
    const rules = {
        '/ip/firewall/nat': [
            { chain: 'srcnat', 'src-address-list': list, 'dst-address': cfg.billingIp, action: 'accept', ...label('jangan NAT ke billing') },
            { chain: 'dstnat', 'src-address-list': list, protocol: 'tcp', 'dst-port': '80', action: 'dst-nat', 'to-addresses': cfg.billingIp, 'to-ports': cfg.redirectPort, ...label('alihkan ke halaman tagihan') }
        ]
    };
    for (const [path, items] of Object.entries(rules)) {
        const anchor = (await conn.write(`${path}/print`)).find((r) => r.dynamic !== 'true' && !String(r.comment || '').startsWith(REMINDER_TAG));
        for (const item of items) await conn.write(`${path}/add`, [...toWords(item), ...(anchor ? [`=place-before=${anchor['.id']}`] : [])]);
    }
    // FastTrack melewati simple queue, jadi trafik isolir dikecualikan supaya batas kecepatan berlaku
    const fasttrack = (await conn.write('/ip/firewall/filter/print'))
        .find((r) => r.action === 'fasttrack-connection' && r.chain === 'forward' && r.disabled !== 'true' && r.dynamic !== 'true');
    if (fasttrack) {
        for (const side of ['src-address-list', 'dst-address-list']) {
            await conn.write('/ip/firewall/filter/add', [
                ...toWords({ chain: 'forward', [side]: list, 'connection-state': 'established,related', action: 'accept', ...label('tanpa FastTrack agar dibatasi') }),
                `=place-before=${fasttrack['.id']}`
            ]);
        }
    }
    // blokir dimatikan setelah pengalih terpasang
    for (const rule of off) await conn.write(`${rule.path}/set`, [`=.id=${rule.id}`, '=disabled=yes']);
    await addSpeedLimit(conn, list, cfg.reminderRate);
    // versi sebelumnya membatasi lewat profil; kembalikan profil ke aslinya
    if (previousState) await restoreProfile(conn, previousState);
    return { disabled: off.length };
}

/** Kembali ke mode blokir seperti sebelum pengingat dinyalakan. */
async function removeReminder(conn, state) {
    // blokir dinyalakan lagi lebih dulu
    for (const path of ['/ip/firewall/filter', '/ip/firewall/nat']) {
        const ids = new Set((await conn.write(`${path}/print`)).map((r) => r['.id']));
        for (const rule of (state?.disabled || []).filter((r) => r.path === path && ids.has(r.id))) {
            await conn.write(`${path}/set`, [`=.id=${rule.id}`, '=disabled=no']);
        }
    }
    await removeReminderRules(conn);
    if (state) await restoreProfile(conn, state);
}

async function restoreProfile(conn, state) {
    const profile = (await conn.write('/ppp/profile/print')).find((row) => row.name === profileName());
    if (!profile) return;
    await conn.write('/ppp/profile/set', [`=.id=${profile['.id']}`, `=rate-limit=${state.rate || ''}`,
        ...(state.parent ? [`=parent-queue=${state.parent}`] : [])]);
}

// ---- Pengalih HTTP: permintaan port 80 dari pelanggan isolir mendarat di sini ----
let server = null;

const targetUrl = (cfg) => `http://${cfg.billingIp}:${cfg.appPort}/isolir`;

async function startRedirect(cfg = config()) {
    if (server) {
        const old = server;
        server = null;
        old.closeAllConnections();
        await new Promise((resolve) => old.close(resolve));
    }
    if (!cfg.enabled) return null;
    const next = http.createServer((req, res) => {
        res.writeHead(302, { Location: targetUrl(cfg), 'Cache-Control': 'no-store' });
        res.end();
    });
    return new Promise((resolve) => {
        next.once('error', (error) => {
            logger.error(`[ISOLIR] pengalih port ${cfg.redirectPort} gagal: ${error.message}`);
            resolve(null);
        });
        next.listen(Number(cfg.redirectPort), () => {
            server = next;
            logger.info(`[ISOLIR] pengalih aktif di port ${cfg.redirectPort} -> ${targetUrl(cfg)}`);
            resolve(next);
        });
    });
}

const save = (cfg) => settingsManager.setSetting('isolir_portal', cfg);

module.exports = { promo, validatePromo, savePromo, publicHost, PAYMENT_HOSTS, ALLOW, validateReminder, applyReminder, removeReminder, config, validate, plan, script, apply, removeTagged, parseDomains, allowDomains, removeAllowed, existingSetup, startRedirect, save, targetUrl, TAG };
