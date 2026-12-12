const test = require('node:test');
const assert = require('node:assert');
const self = require('../../services/customerSelfCommands');

const customer = { id: 5, name: 'Sari', status: 'active', package_name: 'Paket 20Mbps', pppoe_password: 'RAHASIA' };
const unpaid = [{ number: 'INV-1', amount: 165000, due_date: '2026-12-20' }];

const stub = ({ found = customer, rows = unpaid, hosts = [] } = {}) => {
    self.deps.billing = { getCustomerByWhatsAppLid: async () => null, getCustomerByPhone: async (p) => (String(p).startsWith('08') ? found : null) };
    self.deps.db = { dbAll: async () => rows, dbGet: async () => ({ hosts: JSON.stringify(hosts) }) };
    self.deps.getSetting = (k, d) => ({ app_base_url: 'https://mediatechdigital.net', payment_bank_name: 'BRI', payment_account_number: '1234', payment_account_holder: 'MediaTech' }[k] ?? d);
    self.deps.diagnose = async () => ({ mikrotik: { tersedia: true, online: true, uptime: '1d' }, modem: { online: true, redaman_dbm: -28, ssid: 'RumahSari', perangkat_terhubung: 3 }, kesimpulan: ['Koneksi PPPoE AKTIF.'], langkah: ['Restart modem.'] });
    self.deps.loadModemInfo = async () => new Map([[5, { sn: 'ZTE1', clients: 3 }]]);
};

test('perintah pelanggan dikenali; bahasa biasa tidak', () => {
    for (const t of ['status', '!Status', '/devices', 'diagnosa', 'gantiwifi NamaBaru', 'gantipass abc12345', 'cek tagihan', 'Tagihan saya?', 'speedtest', 'riwayat']) assert.ok(self.kindOf(t), t);
    for (const t of ['status internet saya mati', 'wifi saya lemot', 'password wifi lupa', 'tagihan saya kok mahal', 'halo kak']) assert.equal(self.kindOf(t), null, t);
    assert.ok(self.isCommand('menu') && self.isCommand('help') && !self.isCommand('internet mati'));
});

test('status: tersambung, modem, sinyal lemah, tagihan; tanpa kata sandi', async () => {
    stub();
    const text = await self.reply('status', { senderNumber: '6281234567890' });
    assert.match(text, /TERSAMBUNG\* \(sudah 1d\)/);
    assert.match(text, /-28 dBm \(lemah\)/);
    assert.match(text, /Tagihan belum lunas: 1 \(Rp 165\.000\)/);
    assert.doesNotMatch(text, /RAHASIA/);
});

test('nomor belum terdaftar: tidak membocorkan apa pun, diarahkan ke admin', async () => {
    stub({ found: null });
    assert.match(await self.reply('status', { senderNumber: '6289999999999' }), /belum terhubung ke akun pelanggan/);
    assert.match(await self.reply('cek tagihan', { senderNumber: '6289999999999' }), /belum terhubung/);
});

test('tagihan: daftar, total, rekening; lunas: ucapan terima kasih', async () => {
    stub();
    const text = await self.reply('cek tagihan', { senderNumber: '6281234567890' });
    assert.match(text, /INV-1 — Rp 165\.000/);
    assert.match(text, /Pembayaran: BRI 1234 a\.n\. MediaTech/);
    stub({ rows: [] });
    assert.match(await self.reply('tagihan', { senderNumber: '6281234567890' }), /Tidak ada tagihan tertunggak/);
});

test('devices: daftar dari cache modem; tanpa modem tertaut diberi penjelasan', async () => {
    stub({ hosts: [{ HostName: 'HP-Sari', IPAddress: '192.168.1.5', InterfaceType: '802.11' }, { HostName: 'TV', IPAddress: '192.168.1.6', InterfaceType: 'Ethernet' }] });
    const text = await self.reply('devices', { senderNumber: '6281234567890' });
    assert.match(text, /HP-Sari — 192\.168\.1\.5 \(WiFi\)/);
    assert.match(text, /TV — 192\.168\.1\.6 \(Kabel\)/);
    self.deps.loadModemInfo = async () => new Map();
    assert.match(await self.reply('devices', { senderNumber: '6281234567890' }), /belum terhubung ke sistem/);
});

test('diagnostic, ganti wifi, dan perintah belum tersedia dijawab jelas', async () => {
    stub();
    assert.match(await self.reply('diagnostic', { senderNumber: '6281234567890' }), /Yang bisa dicoba[\s\S]*Restart modem/);
    const wifi = await self.reply('gantiwifi Baru', { senderNumber: 'x' });
    assert.match(wifi, /portal pelanggan[\s\S]*mediatechdigital\.net\/customer\/login/);
    assert.doesNotMatch(wifi, /Baru/, 'nama WiFi usulan tidak dipantulkan');
    assert.match(await self.reply('speedtest', { senderNumber: 'x' }), /belum tersedia/);
});

test('menu pelanggan tidak menawarkan perintah yang ditolak atau tidak ada', () => {
    const menu = require('../../config/help-messages').getCustomerHelpMessage();
    assert.doesNotMatch(menu, /\*cari|\*reg|\*refresh|\*history|\*speedtest/);
    assert.match(menu, /\*status\*/);
});
