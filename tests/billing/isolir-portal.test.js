const test = require('node:test');
const assert = require('node:assert');

const settingsManager = require('../../config/settingsManager');
const values = { isolir_profile: 'ISOLIR', app_base_url: 'https://billing.example.test', server_port: '8855' };
settingsManager.getSetting = (key, fallback) => (key in values ? values[key] : fallback);
settingsManager.setSetting = (key, value) => { values[key] = value; return true; };
const portal = require('../../services/isolirPortal');

const input = { routerId: '1', billingIp: '192.168.1.10', appPort: '8855', redirectPort: '8856', gateway: '10.255.10.1', poolStart: '10.255.10.2', poolEnd: '10.255.10.254', rate: '1M/1M' };

// Router tiruan: menyimpan baris per menu dan meniru add/set/remove/place-before
function fakeRouter(seed) {
    const tables = {};
    let next = 100;
    const table = (path) => (tables[path] ||= [...(seed[path] || [])]);
    return {
        tables,
        async write(command, words = []) {
            const path = command.slice(0, command.lastIndexOf('/'));
            const action = command.slice(path.length + 1);
            const params = Object.fromEntries(words.map((w) => [w.slice(1, w.indexOf('=', 1)), w.slice(w.indexOf('=', 1) + 1)]));
            const rows = table(path);
            if (action === 'print') return rows.map((r) => ({ ...r }));
            if (action === 'remove') rows.splice(rows.findIndex((r) => r['.id'] === params['.id']), 1);
            if (params.disabled) params.disabled = params.disabled === 'yes' ? 'true' : 'false';
            if (action === 'set') Object.assign(rows.find((r) => r['.id'] === params['.id']), params);
            if (action === 'add') {
                const { 'place-before': before, ...row } = params;
                row['.id'] = `*${next++}`;
                rows.splice(before ? rows.findIndex((r) => r['.id'] === before) : rows.length, 0, row);
                return [{ ret: row['.id'] }];
            }
            return [];
        }
    };
}

const seed = () => ({
    '/ip/pool': [{ '.id': '*1', name: 'pppoe', ranges: '10.10.0.2-10.10.3.254' }],
    '/ppp/profile': [{ '.id': '*2', name: 'ISOLIR', 'local-address': '0.0.0.0', 'remote-address': '0.0.0.0', 'rate-limit': '0/0' }],
    '/ip/firewall/filter': [{ '.id': '*D', dynamic: 'true', comment: 'fasttrack' }, { '.id': '*3', comment: 'aturan lama' }],
    '/ip/firewall/nat': [{ '.id': '*4', comment: 'masquerade' }]
});

test('isian yang berbahaya ditolak', () => {
    assert.throws(() => portal.validate({ ...input, billingIp: 'billing.example.test' }), /IP server billing/);
    assert.throws(() => portal.validate({ ...input, billingIp: '127.0.0.1' }), /127/);
    assert.throws(() => portal.validate({ ...input, poolStart: '10.255.10.1' }), /di luar rentang/);
    assert.throws(() => portal.validate({ ...input, redirectPort: '8855' }), /berbeda/);
    assert.throws(() => portal.validate({ ...input, rate: '1M/1M; /system reset' }), /kecepatan/);
});

test('semua aturan filter dan NAT dibatasi ke IP isolir', () => {
    const plan = portal.plan(portal.validate(input));
    for (const r of [...plan.filter, ...plan.nat]) assert.strictEqual(r.params['src-address'], '10.255.10.2-10.255.10.254');
    assert.ok(plan.allow.some((r) => r.params.address === 'billing.example.test'));
    assert.match(portal.script(portal.validate(input)), /\/ppp profile set \[find name=ISOLIR\]/);
});

test('dipasang di atas aturan lama, bisa diulang, dan dihapus tanpa menyentuh yang lain', async () => {
    const conn = fakeRouter(seed());
    const previous = await portal.apply(conn, portal.validate(input));
    assert.deepStrictEqual(previous, { 'local-address': '0.0.0.0', 'remote-address': '0.0.0.0', 'rate-limit': '0/0' });
    assert.strictEqual(await portal.apply(conn, portal.validate(input)), null); // kedua kali: catatan lama tidak ditimpa

    assert.deepStrictEqual(conn.tables['/ip/firewall/filter'].map((r) => r.comment.replace('MTD-ISOLIR: ', '')),
        ['fasttrack', 'billing dan pembayaran', 'DNS', 'DNS tcp', 'tolak TCP lain', 'blokir sisanya', 'aturan lama']);
    assert.strictEqual(conn.tables['/ppp/profile'][0]['remote-address'], 'mtd-isolir');
    assert.strictEqual(conn.tables['/ip/pool'].length, 2);

    await portal.removeTagged(conn);
    assert.deepStrictEqual(conn.tables['/ip/firewall/filter'].map((r) => r.comment), ['fasttrack', 'aturan lama']);
    assert.deepStrictEqual(conn.tables['/ip/firewall/nat'].map((r) => r.comment), ['masquerade']);
});

test('rentang yang sudah dipakai pelanggan ditolak sebelum ada perubahan', async () => {
    const conn = fakeRouter(seed());
    await assert.rejects(portal.apply(conn, portal.validate({ ...input, gateway: '10.10.9.1', poolStart: '10.10.1.1', poolEnd: '10.10.1.50' })), /bentrok/);
    assert.strictEqual(conn.tables['/ip/firewall/filter'], undefined);
});

test('pengalih membelokkan permintaan apa pun ke halaman isolir', async () => {
    const server = await portal.startRedirect({ ...portal.validate(input), redirectPort: '0', enabled: true });
    try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/generate_204`, { redirect: 'manual' });
        assert.strictEqual(response.status, 302);
        assert.strictEqual(response.headers.get('location'), 'http://192.168.1.10:8855/isolir');
    } finally {
        await portal.startRedirect({ enabled: false });
    }
});

test('daftar izin bank masuk ke daftar yang dipakai aturan router, tanpa mengubah aturannya', async () => {
    const conn = fakeRouter({
        '/system/resource': [{ version: '7.16.2 (stable)' }],
        '/ip/dns': [{ 'allow-remote-requests': 'true' }],
        '/ppp/profile': [{ '.id': '*2', name: 'ISOLIR', 'address-list': 'ISOLIR_LIST', 'remote-address': 'pool_ISOLIR' }],
        '/ip/firewall/filter': [{ '.id': '*3', 'src-address-list': 'ISOLIR_LIST', 'dst-address-list': '!web-isolir', action: 'drop' }],
        '/ip/firewall/nat': [{ '.id': '*4', 'src-address-list': 'ISOLIR_LIST', action: 'redirect', 'to-ports': '7677' }]
    });
    const domains = portal.parseDomains('KlikBCA.com\nhttps://bri.co.id/x\n*.dana.id');
    assert.deepStrictEqual(domains, ['klikbca.com', 'bri.co.id', 'dana.id']);

    const result = await portal.allowDomains(conn, domains);
    await portal.allowDomains(conn, domains); // diulang: tidak menumpuk
    assert.deepStrictEqual(result, { list: 'web-isolir', count: 3, bySubdomain: true });
    assert.strictEqual(conn.tables['/ip/firewall/address-list'].length, 3);
    assert.strictEqual(conn.tables['/ip/dns/static'].length, 3);
    assert.strictEqual(conn.tables['/ip/firewall/filter'].length, 1);
    assert.strictEqual(conn.tables['/ppp/profile'][0]['remote-address'], 'pool_ISOLIR');
    const dns = conn.tables['/ip/firewall/nat'].filter((r) => r.comment?.startsWith('MTD-BANK'));
    assert.deepStrictEqual(dns.map((r) => [r.protocol, r['src-address-list']]).sort(), [['tcp', 'ISOLIR_LIST'], ['udp', 'ISOLIR_LIST']]);

    await assert.rejects(portal.apply(conn, portal.validate(input)), /sudah punya aturan isolir/);
    await portal.removeAllowed(conn);
    assert.strictEqual(conn.tables['/ip/firewall/nat'].length, 1);
    assert.strictEqual(conn.tables['/ip/dns/static'].length, 0);
    assert.throws(() => portal.parseDomains('google.com'), /notif login/);
});

test('mode pengingat: blokir dimatikan (bukan dihapus), bisa dikembalikan', async () => {
    const conn = fakeRouter({
        '/ppp/profile': [{ '.id': '*2', name: 'ISOLIR', 'address-list': 'ISOLIR_LIST', 'rate-limit': '', 'parent-queue': 'ISOLIR LIST' }],
        '/ip/firewall/filter': [{ '.id': '*3', 'src-address-list': 'ISOLIR_LIST', action: 'drop' }, { '.id': '*5', 'src-address-list': 'LAIN', action: 'drop' }],
        '/ip/firewall/nat': [{ '.id': '*4', 'src-address-list': 'ISOLIR_LIST', action: 'redirect' }, { '.id': '*6', action: 'masquerade' }]
    });
    const cfg = portal.validateReminder({ ...input, reminderRate: '3M/3M' });
    let state = null;
    assert.deepStrictEqual(await portal.applyReminder(conn, cfg, state, (s) => { state = s; }), { disabled: 2 });
    await portal.applyReminder(conn, cfg, state, (s) => { state = s; }); // diulang: catatan awal tetap
    assert.strictEqual(state.disabled.length, 2);
    assert.strictEqual(conn.tables['/ppp/profile'][0]['parent-queue'], 'ISOLIR LIST'); // profil tidak diubah
    assert.deepStrictEqual(conn.tables['/queue/tree'].map((q) => [q.name, q.parent]), [['mtd-isolir-up', 'global'], ['mtd-isolir-down', 'global']]);
    assert.deepStrictEqual(conn.tables['/queue/type'].map((q) => q['pcq-rate']), ['3M', '3M']);
    const filter = conn.tables['/ip/firewall/filter'];
    assert.deepStrictEqual(filter.map((r) => r.disabled), ['true', undefined]); // aturan pelanggan lain tidak disentuh
    assert.strictEqual(conn.tables['/ip/firewall/nat'].length, 4);

    await portal.removeReminder(conn, state);
    assert.strictEqual(conn.tables['/ip/firewall/filter'].length, 2);
    assert.strictEqual(conn.tables['/ip/firewall/nat'].length, 2);
    assert.strictEqual(conn.tables['/ip/firewall/filter'][0].disabled, 'false');
    assert.strictEqual(conn.tables['/ppp/profile'][0]['rate-limit'], '');
    assert.strictEqual(conn.tables['/ppp/profile'][0]['parent-queue'], 'ISOLIR LIST');
    assert.throws(() => portal.validateReminder({ ...input, reminderRate: '3 mega' }), /3M\/3M/);
});

test('mode pengingat: pelanggan isolir dikecualikan dari FastTrack supaya batas kecepatan berlaku', async () => {
    const conn = fakeRouter({
        '/ppp/profile': [{ '.id': '*2', name: 'ISOLIR', 'address-list': 'ISOLIR_LIST' }],
        '/ip/firewall/filter': [{ '.id': '*3', chain: 'forward', action: 'fasttrack-connection' }]
    });
    const cfg = portal.validateReminder({ ...input, reminderRate: '3M/3M' });
    await portal.applyReminder(conn, cfg, null, () => {});
    const rules = conn.tables['/ip/firewall/filter'];
    const fast = rules.findIndex((r) => r.action === 'fasttrack-connection');
    const bypass = rules.slice(0, fast).filter((r) => r.action === 'accept');
    assert.deepStrictEqual(bypass.map((r) => r['src-address-list'] || r['dst-address-list']), ['ISOLIR_LIST', 'ISOLIR_LIST']);
    await portal.removeReminder(conn, null);
    assert.strictEqual(conn.tables['/ip/firewall/filter'].length, 1);
});

test('mode pengingat: penanda paket isolir di atas bypass speedtest, upload/download tidak tertukar', async () => {
    const conn = fakeRouter({
        '/ppp/profile': [{ '.id': '*2', name: 'ISOLIR', 'address-list': 'ISOLIR_LIST' }],
        '/ip/firewall/mangle': [{ '.id': '*66', chain: 'forward', action: 'mark-packet', 'new-packet-mark': 'BYPAS_SPEEDTEST' }]
    });
    const cfg = portal.validateReminder({ ...input, reminderRate: '1M/3M' });
    await portal.applyReminder(conn, cfg, null, () => {});
    const marks = conn.tables['/ip/firewall/mangle'].map((r) => r['new-packet-mark']);
    assert.deepStrictEqual(marks, ['mtd-isolir-up', 'mtd-isolir-down', 'BYPAS_SPEEDTEST']);
    const rates = Object.fromEntries(conn.tables['/queue/type'].map((q) => [q.name, `${q['pcq-rate']} ${q['pcq-classifier']}`]));
    assert.deepStrictEqual(rates, { 'mtd-isolir-up': '1M src-address', 'mtd-isolir-down': '3M dst-address' });
    await portal.removeReminder(conn, null);
    assert.strictEqual(conn.tables['/ip/firewall/mangle'].length, 1);
    assert.strictEqual(conn.tables['/queue/tree'].length, 0);
    assert.strictEqual(conn.tables['/queue/type'].length, 0);
});

test('mode pengingat di router baru: profil, IP pool, dan address-list dibuat otomatis', async () => {
    const conn = fakeRouter({});
    const cfg = portal.validateReminder({ ...input, reminderRate: '3M/3M' });
    await portal.applyReminder(conn, cfg, null, () => {});
    const [profile] = conn.tables['/ppp/profile'];
    assert.deepStrictEqual([profile['local-address'], profile['remote-address'], profile['address-list']], [input.gateway, 'mtd-isolir', 'ISOLIR_LIST']);
    assert.strictEqual(conn.tables['/ip/pool'][0].ranges, `${input.poolStart}-${input.poolEnd}`);
    assert.strictEqual(conn.tables['/queue/tree'].length, 2);
});

test('banner promosi: dicek panjangnya, kotak tampilkan opsional', () => {
    const ok = portal.validatePromo({ promoTitle: ' Hemat ', promoText: 'Paket Rp 115.000', promoButton: 'Ganti', promoEnabled: 'on' });
    assert.deepStrictEqual(ok, { enabled: true, title: 'Hemat', text: 'Paket Rp 115.000', button: 'Ganti' });
    assert.strictEqual(portal.validatePromo({ promoTitle: 'a', promoText: 'b', promoButton: 'c' }).enabled, false);
    assert.throws(() => portal.validatePromo({ promoTitle: '', promoText: 'b', promoButton: 'c' }), /Judul/);
    assert.throws(() => portal.validatePromo({ promoTitle: 'a', promoText: 'x'.repeat(301), promoButton: 'c' }), /300/);
});
