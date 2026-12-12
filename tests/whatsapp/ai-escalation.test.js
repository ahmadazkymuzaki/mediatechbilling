const test = require('node:test');
const assert = require('node:assert');

const settingsManager = require('../../config/settingsManager');
const values = { 'bot_ai.provider': 'claude', 'bot_ai.claude_key': 'k1', isolir_profile: 'ISOLIR' };
settingsManager.getSetting = (key, fallback) => (key in values ? values[key] : fallback);

const chain = require('../../services/aiChain');
const diag = require('../../services/aiDiagnosis');
const ai = require('../../services/geminiAi');
const esc = require('../../services/aiEscalation');

const customer = { id: 5, name: 'Hanifah', phone: '0812', address: 'Jl. Mawar', pppoe_username: 'hanifah', status: 'active', active_trouble_reports: [] };
const offline = { tersedia: true, online: false, nonaktif: false };
const diagnosis = (extra = {}) => ({ mikrotik: offline, modem: { redaman_dbm: -22 }, kesimpulan: ['Koneksi PPPoE pelanggan OFFLINE (tidak tersambung ke router).'], gangguan_jaringan: { aktif: false }, ...extra });
const history = [{ role: 'user', content: 'internet mati' }, { role: 'assistant', content: 'coba restart modem ya' }];
const rig = () => {
    esc.reset();
    const created = [];
    esc.deps.troubleReport = { getTroubleReportsByPhone: () => [], createTroubleReport: (d) => { created.push(d); return { id: 'TR123ABC', ...d }; } };
    return created;
};

test('penanda [[TIKET]] dibuang dari balasan dan dikenali', () => {
    assert.deepEqual(esc.extract('Baik Kak, kami cek.\n[[TIKET]]'), { text: 'Baik Kak, kami cek.', wants: true, kind: 'gangguan' });
    assert.deepEqual(esc.extract('Coba restart ya'), { text: 'Coba restart ya', wants: false, kind: 'gangguan' });
    assert.equal(esc.extract('a [[ tiket ]] b').text.includes('['), false);
});

test('syarat tiket: offline terkonfirmasi, langkah awal sudah dipandu, belum ada tiket aktif', () => {
    rig();
    assert.equal(esc.eligible({ customer, diagnosis: diagnosis(), history }).ok, true);
    assert.equal(esc.eligible({ customer, diagnosis: diagnosis(), history: [{ role: 'user', content: 'x' }] }).ok, false, 'balasan pertama tidak langsung ke teknisi');
    assert.equal(esc.eligible({ customer, diagnosis: diagnosis({ mikrotik: { tersedia: true, online: true } }), history }).ok, false);
    assert.equal(esc.eligible({ customer, diagnosis: diagnosis({ kesimpulan: ['Layanan sedang DIISOLIR'] }), history }).ok, false);
    assert.equal(esc.eligible({ customer, diagnosis: diagnosis({ gangguan_jaringan: { aktif: true } }), history }).ok, false);
    assert.equal(esc.eligible({ customer: { ...customer, active_trouble_reports: [{ status: 'open' }] }, diagnosis: diagnosis(), history }).ok, false);
    assert.equal(esc.eligible({ customer, diagnosis: null, history }).ok, false);
});

test('finalize: tiket dibuat, kalimat tindak lanjut dari sistem, penanda tidak bocor', () => {
    const created = rig();
    const out = esc.finalize({ reply: 'Baik Kak, kami bantu.\n[[TIKET]]', customer, diagnosis: diagnosis(), history, lastMessage: 'udah tetep gabisa' });
    assert.equal(created.length, 1);
    assert.equal(created[0].category, 'Internet Mati (AI)');
    assert.match(created[0].description, /OFFLINE/);
    assert.match(created[0].description, /udah tetep gabisa/);
    assert.match(out.text, /nomor TR123ABC/);
    assert.ok(!out.text.includes('[['));
    assert.ok(!/hubungi admin/i.test(out.text));
    // permintaan kedua dalam masa tunggu: tidak membuat tiket lagi
    const again = esc.finalize({ reply: 'Siap\n[[TIKET]]', customer, diagnosis: diagnosis(), history });
    assert.equal(created.length, 1);
    assert.equal(again.ticket, null);
    assert.ok(!again.text.includes('[['));
});

test('finalize: tanpa penanda atau syarat tidak terpenuhi tidak ada tiket dan tidak ada janji', () => {
    const created = rig();
    assert.equal(esc.finalize({ reply: 'Coba restart ya', customer, diagnosis: diagnosis(), history }).ticket, null);
    const early = esc.finalize({ reply: 'Kami cek ya\n[[TIKET]]', customer, diagnosis: diagnosis(), history: [] });
    assert.equal(early.ticket, null);
    assert.equal(early.text, 'Kami cek ya');
    assert.equal(created.length, 0);
    esc.deps.troubleReport = { getTroubleReportsByPhone: () => [{ status: 'in_progress' }], createTroubleReport: () => { throw new Error('tidak boleh'); } };
    assert.equal(esc.finalize({ reply: 'x\n[[TIKET]]', customer, diagnosis: diagnosis(), history }).ticket, null);
    esc.deps.troubleReport = { getTroubleReportsByPhone: () => [], createTroubleReport: () => null };
    const failed = esc.finalize({ reply: 'x\n[[TIKET]]', customer, diagnosis: diagnosis(), history });
    assert.equal(failed.text, 'x', 'gagal membuat tiket: tidak ada janji palsu');
});

test('diagnosis: lanjutan chat keluhan tetap dicek langsung; langkah tidak menyuruh hubungi admin/langsung teknisi', async () => {
    let checks = 0;
    diag.deps.pppoeStatus = async () => { checks += 1; return { tersedia: true, online: false }; };
    diag.deps.modemData = async () => ({ redaman_dbm: -20 });
    const first = await diag.diagnose(customer, 'Yang nyala cuma warna biru', history);
    assert.equal(checks, 1, 'riwayat berisi "internet mati", jadi tetap dicek');
    assert.equal(first.dicek_langsung, true);
    const none = await diag.diagnose(customer, 'Yang nyala cuma warna biru', []);
    assert.equal(none.dicek_langsung, false);
    const text = first.langkah.join(' ');
    assert.match(text, /LABEL lampu/);
    assert.match(text, /\[\[TIKET\]\]/);
    assert.match(text, /Jangan langsung menawarkan kunjungan/);
    const inactive = diag.conclude({ customer: { status: 'inactive' } });
    assert.ok(!/arahkan pelanggan menghubungi admin/i.test(inactive.langkah.join(' ')));
    assert.match(inactive.langkah.join(' '), /Jangan menyuruh pelanggan menghubungi admin/);
});

test('prompt AI: bot berperan sebagai admin, troubleshooting bertahap, panduan lampu modem', async () => {
    let captured = '';
    chain.callers.claude = async (args) => { captured = JSON.stringify(args); return 'ok'; };
    await ai.generateCsResponse({ name: 'X' }, 'halo', 'SOP lama: arahkan pelanggan menghubungi admin', { diagnosis: null, history: [] });
    assert.match(captured, /JANGAN PERNAH menyuruh pelanggan/);
    assert.match(captured, /mengalahkan instruksi lain/);
    assert.match(captured, /JANGAN langsung menawarkan kunjungan teknisi/);
    assert.match(captured, /LAMPU MODEM/);
    assert.match(captured, /\[\[TIKET\]\]/);
});

test('ganti WiFi: penanda [[TIKET-WIFI]] membuat tiket tanpa isi pesan (bisa memuat password), tanpa janji palsu', () => {
    const created = rig();
    assert.equal(esc.extract('x [[TIKET-WIFI]]').kind, 'wifi');
    // portal tidak aktif: langsung dicatat
    const out = esc.finalize({ reply: 'Permintaan kami teruskan ke tim.\n[[TIKET-WIFI]]', customer, diagnosis: null, history: [], lastMessage: 'ganti password jadi Rahasia123', portalWifi: false });
    assert.equal(created.length, 1);
    assert.equal(created[0].category, 'Ganti WiFi');
    assert.ok(!/Rahasia123/.test(JSON.stringify(created[0])), 'password tidak ikut ke tiket');
    assert.match(out.text, /nomor TR123ABC/);
    assert.ok(!out.text.includes('[['));
    // cooldown: permintaan kedua tidak membuat tiket lagi
    esc.finalize({ reply: 'ok\n[[TIKET-WIFI]]', customer, diagnosis: null, history: [], portalWifi: false });
    assert.equal(created.length, 1);
});

test('ganti WiFi: portal aktif wajib dipandu dulu; pelanggan tidak dikenal dan tiket aktif tidak membuat tiket', () => {
    let created = rig();
    const first = esc.finalize({ reply: 'Silakan lewat portal\n[[TIKET-WIFI]]', customer, diagnosis: null, history: [], portalWifi: true });
    assert.equal(first.ticket, null);
    assert.equal(first.text, 'Silakan lewat portal');
    const after = esc.finalize({ reply: 'Kami bantu\n[[TIKET-WIFI]]', customer, diagnosis: null, history, portalWifi: true });
    assert.ok(after.ticket);
    created = rig();
    assert.equal(esc.finalize({ reply: 'x\n[[TIKET-WIFI]]', customer: null, diagnosis: null, history, portalWifi: false }).ticket, null);
    esc.deps.troubleReport = { getTroubleReportsByPhone: () => [{ category: 'Ganti WiFi', status: 'open' }], createTroubleReport: () => { throw new Error('tidak boleh'); } };
    assert.equal(esc.finalize({ reply: 'x\n[[TIKET-WIFI]]', customer, diagnosis: null, history, portalWifi: false }).ticket, null);
});

test('prompt AI: aturan ganti WiFi lewat portal, tanpa meminta password', async () => {
    let captured = '';
    chain.callers.claude = async (args) => { captured = JSON.stringify(args); return 'ok'; };
    await ai.generateCsResponse({ name: 'X', portal_pelanggan: 'https://x/customer/login', ganti_wifi_via_portal: true }, 'mau ganti password wifi', '', { diagnosis: null, history: [] });
    assert.match(captured, /GANTI NAMA\/PASSWORD WIFI/);
    assert.match(captured, /portal_pelanggan/);
    assert.match(captured, /TIKET-WIFI/);
    assert.match(captured, /JANGAN meminta, menyebut, atau mengulang password WiFi/);
});
