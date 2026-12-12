const test = require('node:test');
const assert = require('node:assert');
const off = require('../../services/pppoeOffline');

const NOW = new Date(2026, 6, 10, 14, 30, 0);
const conn = (secrets, active) => ({ write: async (cmd) => (cmd === '/ppp/secret/print' ? secrets : active) });
const arrange = (routers, conns, customers = new Map()) => {
    off.deps.skipAuthModeCheck = true;
    off.deps.loadRouters = async () => routers;
    off.deps.getConnection = async (r) => { const c = conns[r ? r.id : 0]; if (c instanceof Error) throw c; return c; };
    off.deps.loadCustomers = async () => customers;
};

test('perintah dikenali hanya sebagai kata offline di awal pesan', () => {
    for (const t of ['offline', '!offline', '/offline', 'Offline budi', '/offline odp-3']) assert.equal(off.isCommand(t), true, t);
    for (const t of ['internet offline', 'offlinexyz', 'status', 'saya offline']) assert.equal(off.isCommand(t), false, t);
    assert.equal(off.filterOf('!offline  Budi '), 'budi');
});

test('tanggal RouterOS dibaca; format asing menjadi null', () => {
    const d = off.parseLogout('jul/10/2026 12:00:00');
    assert.equal(d.getMonth(), 6);
    assert.equal(d.getHours(), 12);
    assert.equal(off.parseLogout('N/A'), null);
    assert.equal(off.parseLogout(''), null);
});

test('daftar offline langsung: online dan nonaktif tidak ikut, terbaru di atas, nama pelanggan disandingkan', async () => {
    arrange([{ id: 1, name: 'MEDIATECH' }], { 1: conn([
        { name: 'andi', disabled: 'false', 'last-logged-out': 'jul/10/2026 10:30:00' },
        { name: 'Budi', disabled: 'false', 'last-logged-out': 'jul/10/2026 14:00:00' },
        { name: 'cici', disabled: 'true', 'last-logged-out': 'jul/01/2026 10:00:00' },
        { name: 'dedi', disabled: 'false', 'last-logged-out': '' }
    ], [{ name: 'BUDI' }]) }, new Map([['andi', { name: 'Andi Wijaya', odp: 'ODP-1' }]]));
    // Budi online (beda huruf) -> tidak muncul
    const [msg] = await off.reply('offline', NOW);
    assert.match(msg, /Offline: \*2\*/);
    assert.match(msg, /Online: 1/);
    assert.match(msg, /Nonaktif\/isolir: 1/);
    assert.match(msg, /andi \(Andi Wijaya\)/);
    assert.match(msg, /ODP-1/);
    assert.match(msg, /putus 4 jam 0 mnt lalu/);
    assert.ok(!/cici/.test(msg) && !/Budi/.test(msg));
    assert.ok(msg.indexOf('andi') < msg.indexOf('dedi'), 'yang punya waktu putus lebih dulu daripada yang tidak');
});

test('filter nama/ODP dan kondisi semua online', async () => {
    arrange([{ id: 1, name: 'R1' }], { 1: conn([
        { name: 'andi', disabled: 'false', 'last-logged-out': 'jul/10/2026 10:30:00' },
        { name: 'eko', disabled: 'false', 'last-logged-out': 'jul/10/2026 11:30:00' }
    ], []) }, new Map([['andi', { name: 'Andi', odp: 'ODP-1' }], ['eko', { name: 'Eko', odp: 'ODP-2' }]]));
    const [msg] = await off.reply('offline odp-2', NOW);
    assert.match(msg, /Offline: \*1\* dari 2/);
    assert.ok(msg.includes('eko') && !msg.includes('andi'));
    arrange([{ id: 1, name: 'R1' }], { 1: conn([{ name: 'x', disabled: 'false' }], [{ name: 'x' }]) });
    assert.match((await off.reply('offline', NOW))[0], /Semua akun PPPoE sedang online/);
});

test('satu router gagal: yang lain tetap tampil dan peringatan muncul; semua gagal: pesan galat', async () => {
    arrange([{ id: 1, name: 'R1' }, { id: 2, name: 'R2' }], { 1: conn([{ name: 'andi', disabled: 'false' }], []), 2: new Error('timeout') });
    const [msg] = await off.reply('offline', NOW);
    assert.match(msg, /Router tidak terjangkau: R2/);
    assert.match(msg, /andi/);
    arrange([{ id: 1, name: 'R1' }], { 1: new Error('timeout') });
    assert.match((await off.reply('offline', NOW))[0], /Tidak dapat membaca data dari MikroTik/);
});

test('daftar panjang dipotong dan dipecah menjadi beberapa pesan', async () => {
    const secrets = Array.from({ length: 90 }, (_, i) => ({ name: `user-pelanggan-${i}`, disabled: 'false', comment: '', 'last-logged-out': 'jul/10/2026 10:00:00' }));
    arrange([{ id: 1, name: 'R1' }], { 1: conn(secrets, []) }, new Map(secrets.map((s) => [s.name, { name: 'Nama Pelanggan Panjang ' + s.name, odp: 'ODP-BESAR-01' }])));
    const parts = await off.reply('offline', NOW);
    assert.ok(parts.length > 1);
    assert.ok(parts.every((p) => p.length <= 3100));
    assert.match(parts.join('\n'), /dan 30 akun lainnya/);
});
