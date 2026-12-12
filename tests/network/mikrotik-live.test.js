const test = require('node:test');
const assert = require('node:assert');
const live = require('../../services/mikrotikLive');

const NOW = new Date(2026, 6, 10, 14, 30, 0);
const BUDI = { id: 1, name: 'Budi Santoso', username: 'budi', router_id: 1, status: 'active', odp: 'ODP-1' };
const calls = [];
function arrange({ customers = [BUDI], routers = [{ id: 1, name: 'R1' }], handler }) {
    calls.length = 0;
    live.deps.findCustomers = async () => customers;
    live.deps.loadRouters = async () => routers;
    live.deps.loadNames = async () => new Map([['budi', 'Budi Santoso']]);
    live.deps.getConnection = async () => ({ write: async (cmd, args = []) => { calls.push(cmd); return handler(cmd, args); } });
}

test('pengenalan perintah: tidak merebut perintah lama', async () => {
    arrange({});
    assert.equal(await live.handles('pppoe budi'), true);
    assert.equal(await live.handles('!router'), true);
    assert.equal(await live.handles('top'), true);
    assert.equal(await live.handles('logpppoe budi'), true);
    assert.equal(await live.handles('ping budi'), true);
    assert.equal(await live.handles('ping 8.8.8.8'), false, 'ping IP tetap perintah lama');
    assert.equal(await live.handles('ping google.com 5'), false);
    assert.equal(await live.handles('pppoe'), false, 'tanpa argumen tetap daftar aktif lama');
    assert.equal(await live.handles('pppoe status'), false, 'sub-perintah admin tetap milik lama');
    assert.equal(await live.handles('pppoe addtech 0812'), false);
    assert.equal(await live.handles('pppoe R1'), false, 'nama router tetap perintah lama');
    assert.equal(await live.handles('topik apa ini'), false);
    assert.equal(await live.handles('status'), false);
});

test('pppoe <nama>: online menampilkan IP, uptime, MAC; semua panggilan hanya print', async () => {
    arrange({ handler: (cmd) => (cmd === '/ppp/active/print' ? [{ name: 'budi', address: '10.10.0.5', uptime: '3h2m', 'caller-id': 'AA:BB:CC:DD:EE:FF' }] : [{ name: 'budi', profile: '20M', disabled: 'false' }]) });
    const [msg] = await live.reply('pppoe budi', NOW);
    assert.match(msg, /ONLINE/);
    assert.match(msg, /10\.10\.0\.5/);
    assert.match(msg, /AA:BB:CC:DD:EE:FF/);
    assert.match(msg, /Budi Santoso/);
    assert.match(msg, /ODP-1/);
    assert.ok(calls.every((c) => /\/print$/.test(c)), calls.join());
});

test('pppoe <nama>: offline, nonaktif, tidak ada, dan beberapa kecocokan', async () => {
    arrange({ handler: (cmd) => (cmd === '/ppp/active/print' ? [] : [{ name: 'budi', profile: '20M', disabled: 'false', 'last-logged-out': 'jul/10/2026 13:00:00', 'last-caller-id': '11:22' }]) });
    let [msg] = await live.reply('pppoe budi', NOW);
    assert.match(msg, /OFFLINE/);
    assert.match(msg, /1 jam 30 mnt lalu/);
    arrange({ handler: (cmd) => (cmd === '/ppp/active/print' ? [] : [{ name: 'budi', disabled: 'true' }]) });
    assert.match((await live.reply('pppoe budi', NOW))[0], /NONAKTIF/);
    arrange({ handler: () => [] });
    assert.match((await live.reply('pppoe budi', NOW))[0], /tidak ada di router/);
    arrange({ customers: [BUDI, { ...BUDI, id: 2, name: 'Budi Lain', username: 'budi2' }], handler: () => [] });
    const [many] = await live.reply('pppoe budi', NOW);
    assert.match(many, /beberapa pelanggan/);
    assert.match(many, /budi2/);
    arrange({ handler: () => { throw new Error('timeout'); } });
    assert.match((await live.reply('pppoe budi', NOW))[0], /Tidak dapat membaca router: R1/);
});

test('input tidak aman ditolak sebelum menyentuh router', async () => {
    arrange({ customers: [], handler: () => { throw new Error('tidak boleh dipanggil'); } });
    const [msg] = await live.reply('pppoe budi;/system reboot', NOW);
    assert.match(msg, /tidak ditemukan/);
    assert.equal(calls.length, 0);
});

test('logpppoe: hanya baris yang menyebut user, 12 terakhir', async () => {
    const logs = Array.from({ length: 20 }, (_, i) => ({ time: `10:${String(i).padStart(2, '0')}:00`, topics: 'pppoe,info', message: `<pppoe-budi>: baris ${i}` }));
    logs.push({ time: '11:00:00', topics: 'pppoe', message: '<pppoe-andi>: tidak relevan' });
    arrange({ handler: () => logs });
    const [msg] = await live.reply('logpppoe budi', NOW);
    assert.match(msg, /12 terakhir dari 20/);
    assert.match(msg, /baris 19/);
    assert.ok(!/baris 7\b/.test(msg) && !/andi/.test(msg));
    arrange({ handler: () => [{ time: '1', message: 'lain' }] });
    assert.match((await live.reply('logpppoe budi', NOW))[0], /Tidak ada log/);
});

test('ping nama: ke IP sesi, offline tidak di-ping', async () => {
    arrange({ handler: (cmd, args) => {
        if (cmd === '/ppp/active/print') return [{ name: 'budi', address: '10.10.0.5' }];
        if (cmd === '/ppp/secret/print') return [{ name: 'budi' }];
        assert.ok(args.includes('=address=10.10.0.5'));
        return [{ sent: '1' }, { sent: '4', received: '4', 'packet-loss': '0', 'min-rtt': '2ms', 'avg-rtt': '3ms', 'max-rtt': '5ms' }];
    } });
    const [msg] = await live.reply('ping budi', NOW);
    assert.match(msg, /10\.10\.0\.5/);
    assert.match(msg, /diterima 4, hilang 0%/);
    assert.match(msg, /rata-rata 3ms/);
    arrange({ handler: (cmd) => (cmd === '/ppp/active/print' ? [] : [{ name: 'budi' }]) });
    assert.match((await live.reply('ping budi', NOW))[0], /offline, tidak bisa di-ping/);
    arrange({ handler: (cmd) => (cmd === '/ppp/active/print' ? [{ address: '10.10.0.5' }] : cmd === '/ping' ? [{ sent: '4', received: '0', 'packet-loss': '100' }] : [{}]) });
    assert.match((await live.reply('ping budi', NOW))[0], /Tidak ada balasan/);
});

test('router: ringkasan CPU, RAM, PPPoE, interface; peringatan bila tinggi', async () => {
    arrange({ handler: (cmd) => ({
        '/system/resource/print': [{ 'cpu-load': '85', 'total-memory': '1000', 'free-memory': '50', uptime: '5d', 'board-name': 'CCR', version: '7.14' }],
        '/system/health/print': [{ name: 'temperature', value: '48' }],
        '/ppp/secret/print': [{ name: 'a', disabled: 'false' }, { name: 'b', disabled: 'false' }, { name: 'c', disabled: 'true' }],
        '/ppp/active/print': [{ name: 'a' }],
        '/interface/print': [{ name: 'ether1', type: 'ether', running: 'true' }, { name: 'sfp1', type: 'ether', running: 'false', disabled: 'false' }, { name: '<pppoe-x>', type: 'pppoe-in', running: 'false' }]
    }[cmd]) });
    const [msg] = await live.reply('router', NOW);
    assert.match(msg, /CPU: 85% ⚠️/);
    assert.match(msg, /RAM terpakai: 95%/);
    assert.match(msg, /Suhu: 48/);
    assert.match(msg, /1 online · 1 offline · 1 nonaktif \(total 3\)/);
    assert.match(msg, /sfp1/);
    assert.ok(!/pppoe-x/.test(msg));
    assert.match((await live.reply('router lain', NOW))[0], /tidak ditemukan/);
});

test('top: urut trafik terbesar, nama pelanggan, nol dan nonaktif dilewati', async () => {
    arrange({ handler: () => [
        { name: '<pppoe-budi>', rate: '1000000/20000000', disabled: 'false' },
        { name: '<pppoe-andi>', rate: '500/900', disabled: 'false' },
        { name: '<pppoe-nol>', rate: '0/0', disabled: 'false' },
        { name: '<pppoe-mati>', rate: '9000000/9000000', disabled: 'true' }
    ] });
    const [msg] = await live.reply('top', NOW);
    assert.ok(msg.indexOf('budi') < msg.indexOf('andi'));
    assert.match(msg, /budi \(Budi Santoso\)/);
    assert.match(msg, /⬇ 20\.0 Mbps · ⬆ 1\.0 Mbps/);
    assert.ok(!/nol|mati/.test(msg));
    arrange({ handler: () => [] });
    assert.match((await live.reply('top', NOW))[0], /Tidak ada trafik/);
});
