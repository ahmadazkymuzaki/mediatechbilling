const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const settingsManager = require('../../config/settingsManager');
const values = { server_port: '8855', isolir_portal: { appPort: '8855', redirectPort: '8856', billingIp: '192.168.50.10' } };
settingsManager.getSetting = (key, fallback) => (key in values ? values[key] : fallback);
settingsManager.setSetting = (key, value) => { values[key] = value; return true; };
const alert = require('../../services/upstreamAlert');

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

const route = (gateway, extra = {}) => ({ 'dst-address': '0.0.0.0/0', gateway, 'immediate-gw': gateway, active: 'true', 'routing-table': 'main', ...extra });
const body = { routerId: '1', mode: 'auto', primaryGateway: '223.25.110.133', sourceList: 'IP LOKAL', billingIp: '192.168.50.10', announcePort: '18857',
    repeatMinutes: '30', failThreshold: '3', recoverThreshold: '2', title: 'Gangguan', textBackup: 'cadangan', textDown: 'mati' };
const cfg = () => alert.validate(body);
const seedNat = () => ({
    '/ip/firewall/address-list': [{ '.id': '*1', list: 'IP LOKAL', address: '192.168.0.0/16' }],
    '/ip/firewall/nat': [{ '.id': '*N1', chain: 'srcnat', comment: 'Wireguard' }, { '.id': '*N2', chain: 'dstnat', comment: 'isolir' }]
});

test('deteksi: utama, cadangan, dan semua mati', async () => {
    const c = cfg();
    const make = (rows) => ({ write: async () => rows });
    assert.equal((await alert.detect(make([route('223.25.110.133%SFP3'), route('192.168.1.1%ether4_MINI', { active: 'false' })]), c)).state, 'normal');
    assert.equal((await alert.detect(make([route('192.168.1.1%ether4_MINI')]), c)).state, 'backup');
    assert.equal((await alert.detect(make([route('192.168.1.1', { 'routing-table': 'INDIBIZ' })]), c)).state, 'down');
    assert.equal((await alert.detect(make([]), c)).state, 'down');
});

test('validasi menolak isian salah', () => {
    assert.throws(() => alert.validate({ ...body, primaryGateway: 'abc' }), /Gateway utama/);
    assert.throws(() => alert.validate({ ...body, announcePort: '8856' }), /Port pengumuman/);
    assert.throws(() => alert.validate({ ...body, repeatMinutes: '1' }), /Interval/);
    assert.throws(() => alert.validate({ ...body, textDown: '' }), /wajib/);
    assert.equal(alert.validate({ ...body, primaryGateway: '223.25.110.133%SFP3' }).primaryGateway, '223.25.110.133');
});

test('aturan router: srcnat di depan masquerade, dstnat di belakang, hanya bertanda MTD-GANGGUAN', async () => {
    const router = fakeRouter(seedNat());
    await alert.applyRules(router, cfg());
    const nat = router.tables['/ip/firewall/nat'];
    assert.equal(nat[0].comment.startsWith('MTD-GANGGUAN'), true);
    assert.equal(nat[0].chain, 'srcnat');
    assert.equal(nat[0].action, 'accept');
    assert.deepEqual(nat.slice(1, 3).map((r) => r.comment), ['Wireguard', 'isolir']);
    const redirect = nat.at(-1);
    assert.equal(redirect.action, 'dst-nat');
    assert.equal(redirect['to-ports'], '18857');
    assert.equal(redirect['dst-address'], '!192.168.50.10');
    assert.equal(nat.at(-2)['src-address-list'], 'MTD-SUDAH-INFO');
    // dipasang ulang tidak menggandakan
    await alert.applyRules(router, cfg());
    assert.equal(router.tables['/ip/firewall/nat'].filter((r) => String(r.comment).startsWith('MTD-GANGGUAN')).length, 3);
    // dihapus: aturan lain utuh
    assert.equal(await alert.removeRules(router), 3);
    assert.deepEqual(router.tables['/ip/firewall/nat'].map((r) => r['.id']), ['*N1', '*N2']);
});

test('daftar IP pelanggan tidak ada di router: ditolak, router tidak disentuh', async () => {
    const router = fakeRouter({ '/ip/firewall/nat': [{ '.id': '*N1', chain: 'srcnat' }] });
    await assert.rejects(alert.applyRules(router, cfg()), /tidak ada di router/);
    assert.equal(router.tables['/ip/firewall/nat'], undefined, 'tabel NAT tidak dibaca apalagi diubah');
});

test('pemantau: menyala setelah 3 cek gagal, padam setelah 2 cek pulih, router putus tidak dihitung', async () => {
    const router = fakeRouter({ ...seedNat(), '/ip/route': [route('192.168.1.1%ether4_MINI')] });
    alert.save({ ...alert.DEFAULTS, ...cfg() });
    alert.deps.connectTo = async () => router;
    Object.assign(alert.runtime, { bad: 0, ok: 0 });

    await alert.tick(); await alert.tick();
    assert.equal(alert.config().active, false, 'belum menyala sebelum 3 kali');
    await alert.tick();
    assert.equal(alert.config().active, true);
    assert.equal(alert.config().reason, 'backup');

    alert.deps.connectTo = async () => { throw new Error('router mati'); };
    await alert.tick(); await alert.tick(); await alert.tick();
    assert.equal(alert.config().active, true, 'router putus tidak mematikan pengumuman');

    alert.deps.connectTo = async () => router;
    router.tables['/ip/route'] = [route('223.25.110.133%SFP3')];
    await alert.tick();
    assert.equal(alert.config().active, true, 'satu cek pulih belum cukup');
    await alert.tick();
    assert.equal(alert.config().active, false);
    assert.equal(router.tables['/ip/firewall/nat'].some((r) => String(r.comment).startsWith('MTD-GANGGUAN')), false);
    await alert.stopRedirect();
});

test('mode manual tidak dipadamkan pemantau; pengalih mengarahkan ke halaman pengumuman', async () => {
    const router = fakeRouter({ ...seedNat(), '/ip/route': [route('223.25.110.133')] });
    alert.save({ ...alert.DEFAULTS, ...cfg(), forced: true });
    alert.deps.connectTo = async () => router;
    await alert.activate(router, 'manual');
    await alert.tick(); await alert.tick(); await alert.tick();
    assert.equal(alert.config().active, true);

    const res = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: 18857, path: '/generate_204' }, resolve));
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers.location, 'http://192.168.50.10:8855/pengumuman-gangguan');
    await new Promise((r) => setTimeout(r, 100));
    const seen = router.tables['/ip/firewall/address-list'].find((r) => r.list === 'MTD-SUDAH-INFO');
    assert.ok(seen, 'IP pelanggan dicatat agar tidak dialihkan lagi');
    assert.equal(seen.timeout, '30m');

    await alert.deactivate(router);
    assert.equal(alert.config().active, false);
    assert.equal(alert.config().forced, false);
});
