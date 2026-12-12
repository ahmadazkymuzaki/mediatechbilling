const test = require('node:test');
const assert = require('node:assert');
const check = require('../../services/adminCustomerCheck');

const customers = [
    { id: 7, name: 'Budi Santoso', phone: '081234567890', username: 'budi', pppoe_username: 'budi-s', status: 'active' },
    { id: 8, name: 'Budi Hartono', phone: '085700000001', username: 'budih', pppoe_username: 'budi-h', status: 'suspended' }
];
const full = { ...customers[0], package_name: 'Paket 20Mbps', area_name: 'Kaliontong', onu_sn: 'ZTEGABC123', mac_address: 'AA:BB:CC:DD:EE:FF', pppoe_password: 'RAHASIA', wifi_password: 'RAHASIA2',
    recent_invoices: [{ number: 'INV-1', amount: 165000, status: 'unpaid', due_date: '2026-12-10' }, { number: 'INV-0', amount: 165000, status: 'paid', due_date: '2026-11-10' }] };

const stub = (rows) => {
    check.deps.billing = { searchCustomers: async (t) => rows.filter((c) => [c.name, c.phone, c.username, c.pppoe_username].some((v) => String(v).toLowerCase().includes(String(t).toLowerCase()))) };
    check.deps.db = { dbGet: async (sql, [id]) => (/FROM customers c/.test(sql) ? (id === 7 ? { ...full } : null) : rows.find((c) => c.id === id)), dbAll: async () => full.recent_invoices };
    check.deps.diagnose = async () => ({
        mikrotik: { tersedia: true, online: true, uptime: '2d3h', ip: '10.7.7.5', router: 'MEDIATECH', profil: 'Paket20Mbps' },
        modem: { merk: 'ZTE', model: 'F609', redaman_dbm: -21.5, ssid: 'RumahBudi', terakhir_online_acs: '2026-12-12 07:00' },
        kesimpulan: ['Koneksi PPPoE pelanggan AKTIF.'], langkah: ['Minta restart modem.']
    });
};

test('varian nomor: 62 dan 0 dicari keduanya, teks biasa tidak diubah', () => {
    assert.deepEqual(check.variants('6281234567890'), ['6281234567890', '081234567890']);
    assert.deepEqual(check.variants('081234567890'), ['081234567890', '6281234567890']);
    assert.deepEqual(check.variants('budi'), ['budi']);
});

test('cek: format salah, tidak ditemukan, banyak cocok -> daftar, satu cocok -> kartu', async () => {
    stub(customers);
    assert.match(await check.check('  '), /FORMAT SALAH/);
    assert.match(await check.check('zzz'), /tidak ditemukan/);
    const list = await check.check('budi');
    assert.match(list, /2 pelanggan cocok/);
    assert.match(list, /Budi Hartono.*Isolir.*ID 8/);
    const card = await check.check('budi-s');
    assert.match(card, /Budi Santoso/);
    assert.match(card, /ONLINE · uptime 2d3h/);
    assert.match(card, /ZTE F609/);
    assert.match(card, /Redaman: -21.5 dBm/);
    assert.match(card, /Belum lunas: 1 \(Rp 165\.000\)/);
    assert.match(card, /DIAGNOSIS/);
});

test('cek memakai nomor 62 atau 0 dan ID persis', async () => {
    stub(customers);
    assert.match(await check.check('6281234567890'), /Budi Santoso/);
    assert.match(await check.check('7'), /Budi Santoso/);
});

test('kartu tidak pernah memuat kata sandi', async () => {
    stub(customers);
    const card = await check.check('budi-s');
    assert.doesNotMatch(card, /RAHASIA/);
    assert.doesNotMatch(card, /pass/i);
});

test('kartu tetap rapi saat MikroTik tidak bisa dicek', () => {
    const text = check.formatCard({ ...full, onu_sn: null, mac_address: null, recent_invoices: [] }, { mikrotik: { tersedia: false, alasan: 'router tidak dapat dihubungi' }, modem: null, kesimpulan: [] });
    assert.match(text, /Tidak dapat dicek \(router tidak dapat dihubungi\)/);
    assert.match(text, /Tidak ada tunggakan/);
});

test('kartu modem ACSLite: online, IP WAN, suhu, redaman lemah, dan data lama ditandai', () => {
    const old = new Date(Date.now() - 3 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const text = check.formatCard({ ...full, recent_invoices: [] }, { mikrotik: { tersedia: false }, kesimpulan: [], modem: {
        merk: 'ZTE', model: 'F609', firmware: 'V6.0', sn: 'ZTEGABC123', mac: 'AA:BB', online: true, ip_wan: '10.7.7.5', uptime: '3d', redaman_dbm: -28.4, suhu_c: 41,
        ssid: 'RumahBudi', perangkat_terhubung: 5, data_acs_diperbarui: old } });
    assert.match(text, /Online di ACS \(data tersimpan, belum terbaru\)/);
    assert.match(text, /IP WAN: 10\.7\.7\.5 · uptime modem 3d/);
    assert.match(text, /-28\.4 dBm ⚠️ terlalu lemah/);
    assert.match(text, /5 perangkat terhubung/);
    assert.doesNotMatch(text, /pass/i);
});

test('kartu modem: belum tertaut ke ACS diberi petunjuk, bukan dikosongkan', () => {
    const text = check.formatCard({ ...full, recent_invoices: [] }, { mikrotik: { tersedia: false }, modem: null, kesimpulan: [] });
    assert.match(text, /Belum tertaut ke perangkat ACS \(SN di billing: ZTEGABC123\)/);
});
