const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const unknown = require('../../services/unknownSender');
const proof = require('../../services/paymentProof');

const SETTINGS = { admins: ['085225849110'], technician_group_id: '120363426432574462@g.us', payment_proof_group_id: '120363999999999999@g.us' };
const arrange = (known = false, settings = SETTINGS) => {
    unknown.reset();
    unknown.deps.findCustomer = async () => (known ? { id: 1, name: 'Budi' } : null);
    unknown.deps.getSetting = (k, d) => (k in settings ? settings[k] : d);
};
const msg = (text, extra = {}) => ({ text, senderNumber: '6281300000001', senderLid: null, remoteJid: '6281300000001@s.whatsapp.net', ...extra });

test('klasifikasi: masalah/pembayaran terdeteksi, pertanyaan umum tidak', () => {
    assert.deepEqual(unknown.classify('internet mati dari tadi'), ['complaint']);
    assert.deepEqual(unknown.classify('saya sudah transfer kemarin'), ['payment']);
    assert.deepEqual(unknown.classify('sudah bayar tapi wifi putus'), ['payment', 'complaint']);
    assert.deepEqual(unknown.classify('berapa harga paket internet?'), []);
    assert.deepEqual(unknown.classify('mau pasang wifi baru'), []);
});

test('komplain nomor baru: diteruskan ke grup teknisi, dibalas templat tetap', async () => {
    arrange();
    const r = await unknown.handle(msg('Internet saya mati sudah 2 hari'));
    assert.match(r.reply, /belum terdaftar/);
    assert.match(r.reply, /tim teknisi/);
    assert.equal(r.notices.length, 1);
    assert.equal(r.notices[0].jid, '120363426432574462@g.us');
    assert.match(r.notices[0].text, /NOMOR TIDAK TERDAFTAR/);
    assert.match(r.notices[0].text, /\+6281300000001/);
    assert.match(r.notices[0].text, /Internet saya mati/);
    assert.match(r.notices[0].text, /reg/);
});

test('konfirmasi bayar nomor baru: ke grup finance', async () => {
    arrange();
    const r = await unknown.handle(msg('Saya sudah bayar tolong dicek'));
    assert.equal(r.notices[0].jid, '120363999999999999@g.us');
    assert.match(r.reply, /tim keuangan/);
});

test('pesan lanjutan diteruskan tanpa dibalas; batas 5 pesan lalu diam', async () => {
    arrange();
    const t0 = 1_000_000;
    const first = await unknown.handle(msg('wifi saya putus', { now: t0 }));
    assert.ok(first.reply);
    const next = await unknown.handle(msg('nama saya Budi, ID 123', { now: t0 + 60_000 }));
    assert.equal(next.reply, null);
    assert.match(next.notices[0].text, /LANJUTAN/);
    assert.match(next.notices[0].text, /nama saya Budi/);
    for (let i = 0; i < 3; i += 1) await unknown.handle(msg('ok ' + i, { now: t0 + 120_000 + i }));
    const over = await unknown.handle(msg('halo?', { now: t0 + 200_000 }));
    assert.deepEqual(over, { reply: null, notices: [] });
    const later = await unknown.handle(msg('internet mati lagi', { now: t0 + 31 * 60_000 }));
    assert.ok(later.reply, 'jendela 30 menit sudah lewat, dianggap laporan baru');
});

test('bukan urusan layanan ini: pelanggan terdaftar, pertanyaan umum, grup, tanpa tujuan', async () => {
    arrange(true);
    assert.equal(await unknown.handle(msg('internet mati')), null);
    arrange();
    assert.equal(await unknown.handle(msg('berapa harga paket?')), null);
    assert.equal(await unknown.handle(msg('internet mati', { remoteJid: '120363426432574462@g.us' })), null);
    arrange(false, {});
    assert.equal(await unknown.handle(msg('internet mati')), null, 'tanpa grup dan admin: serahkan ke alur biasa');
    arrange(false, { admins: ['085225849110'] });
    const r = await unknown.handle(msg('internet mati'));
    assert.equal(r.notices[0].jid, '6285225849110@s.whatsapp.net', 'grup belum diatur: ke nomor admin agar tidak hilang');
});

// ---- bukti bayar dari nomor lain + nomor invoice ----
function proofRig(invoice) {
    const state = { invoices: [invoice], updates: [] };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
    proof.deps.dir = dir;
    proof.deps.aiChain = { plan: () => [] };
    proof.deps.getSetting = () => '';
    proof.deps.findCustomer = async () => null;
    proof.deps.db = {
        dbAll: async () => [],
        dbGet: async (sql, params) => (/FROM invoices i LEFT JOIN customers/.test(sql) ? state.invoices.find((i) => i.invoice_number.toUpperCase() === params[0]) || null : null),
        dbRun: async (sql, params) => {
            const inv = state.invoices.find((i) => i.id === params[1]);
            if (!inv || !/unpaid|overdue|partial/.test(inv.status) || inv.payment_proof) return { changes: 0 };
            Object.assign(inv, { payment_proof: params[0], status: 'pending_verification' });
            state.updates.push(inv.id);
            return { changes: 1 };
        }
    };
    return state;
}
const photo = (caption) => ({ real: { imageMessage: { mimetype: 'image/jpeg' } }, senderNumber: '6281300000001', caption, download: async () => Buffer.from('gambar-' + caption) });

test('nomor lain + nomor invoice di keterangan: bukti dipasang, balasan tanpa data pelanggan, admin diberi tahu', async () => {
    const st = proofRig({ id: 7, invoice_number: 'INV-202607-5258', amount: 165000, status: 'unpaid', payment_proof: null, customer_name: 'Budi Santoso' });
    assert.equal(proof.isProof(photo('inv-202607-5258').real, 'ini inv-202607-5258'), true);
    const out = await proof.handle(photo('sudah bayar inv-202607-5258'));
    assert.equal(out.state, 'by_invoice');
    assert.deepEqual(st.updates, [7]);
    assert.match(out.reply, /INV-202607-5258/);
    assert.ok(!/Budi|165\.000/.test(out.reply), 'balasan tidak membuka nama atau nominal');
    assert.match(out.notice.text, /PENGIRIM TIDAK TERDAFTAR/);
    assert.match(out.notice.text, /Budi Santoso/);
});

test('nomor lain: invoice tidak ada, sudah lunas, atau sudah berbukti tidak diubah', async () => {
    let st = proofRig({ id: 7, invoice_number: 'INV-1', amount: 1, status: 'unpaid', payment_proof: null, customer_name: 'X' });
    let out = await proof.handle(photo('bukti INV-999'));
    assert.equal(out.state, 'unknown');
    assert.deepEqual(st.updates, []);
    assert.match(out.reply, /INV-999 belum bisa kami cocokkan/);
    st = proofRig({ id: 7, invoice_number: 'INV-1', amount: 1, status: 'paid', payment_proof: null, customer_name: 'X' });
    out = await proof.handle(photo('bukti INV-1 b'));
    assert.equal(out.state, 'unknown');
    st = proofRig({ id: 7, invoice_number: 'INV-1', amount: 1, status: 'unpaid', payment_proof: 'sudah-ada.jpg', customer_name: 'X' });
    out = await proof.handle(photo('bukti INV-1 c'));
    assert.equal(out.state, 'unknown');
    assert.deepEqual(st.updates, []);
});

test('AI CS nomor belum terdaftar: punya ingatan chat (history), tidak menodong ID Pelanggan berulang, dan meneruskan [[TERUSKAN-ADMIN]]', async () => {
    const AgentWhatsAppIntegration = require('../../config/agentWhatsAppIntegration');
    const billingManager = require('../../config/billing');
    const geminiAi = require('../../services/geminiAi');
    const settingsManager = require('../../config/settingsManager');

    // 1. Uji pembersih penanda [[TERUSKAN-ADMIN]]
    const parsed = AgentWhatsAppIntegration.extractGuestHandoff('Baik Kak, data atas nama Pak Budi di Maos kami teruskan ke tim ya.\n[[TERUSKAN-ADMIN]]');
    assert.equal(parsed.wantsHandoff, true);
    assert.equal(parsed.text.includes('[['), false);
    assert.match(parsed.text, /Pak Budi di Maos/);

    // 2. Simulasi percakapan 2 giliran dari nomor luar yang bingung ("Maksudnya apa?") lalu memberi nama & alamat
    const origGetByPhone = billingManager.getCustomerByPhone;
    const origGetByLid = billingManager.getCustomerByWhatsAppLid;
    const origLogChat = billingManager.logChatbotMessage;
    const origGetLogsByPhone = billingManager.getChatbotLogsByPhone;
    const origGetPublicPkgs = billingManager.getPublicPackages;
    const origWebSettings = billingManager.getWebSettings;
    const origGenerateCs = geminiAi.generateCsResponse;
    const origGetSetting = settingsManager.getSetting;

    const chatStore = [];
    const sentMessages = [];
    const capturedCalls = [];

    try {
        AgentWhatsAppIntegration.resetGuestForwardCooldown();
        settingsManager.getSetting = (k, d) => {
            if (k === 'admins') return ['085225849110'];
            if (k === 'app_base_url') return 'https://sibango.net';
            return d;
        };
        billingManager.getWebSettings = async () => ({ ai_sop_prompt: '' });
        billingManager.getCustomerByPhone = async () => null;
        billingManager.getCustomerByWhatsAppLid = async () => null;
        billingManager.getPublicPackages = async () => ([
            { id: 50, name: 'Paket Up To 20 Mbps', speed: '20 Mbps', price: 165000, description: 'Unlimited Rumahan' }
        ]);
        billingManager.logChatbotMessage = async (customerId, phone, sender, message) => {
            chatStore.unshift({
                id: chatStore.length + 1,
                customer_id: customerId,
                phone,
                sender,
                message,
                created_at: new Date().toISOString().slice(0, 19).replace('T', ' ')
            });
            return { id: chatStore.length };
        };
        billingManager.getChatbotLogsByPhone = async (phone, limit = 12) => chatStore.filter((r) => r.phone === phone).slice(0, limit);

        geminiAi.generateCsResponse = async (customerContext, userMessage, _sop, opts = {}) => {
            capturedCalls.push({ customerContext, userMessage, history: opts.history || [] });
            if (capturedCalls.length === 1) {
                return 'Halo Kak! Karena nomor WA ini belum tercatat di sistem kami, boleh infokan atas nama siapa WiFi di rumah terdaftar dan di desa mana?';
            }
            if (capturedCalls.length === 2) {
                return 'Maksudnya nama pemilik WiFi yang didaftarkan waktu pasang dan alamat rumahnya Kak, supaya kami tidak salah cek data 😊 Atau Kakak mau tanya pemasangan WiFi baru?';
            }
            return 'Terima kasih Kak, untuk akun atas nama Pak Budi di Desa Maos segera kami cek dan kabari kembali di chat ini ya.\n[[TERUSKAN-ADMIN]]';
        };

        const fakeGateway = {
            getSock: () => ({
                sendMessage: async (jid, payload) => {
                    sentMessages.push({ jid, text: payload.text });
                }
            })
        };
        const integration = new AgentWhatsAppIntegration(fakeGateway);
        integration.commands.handleMessage = async () => null;

        // Giliran 1: tanya tagihan dari nomor luar
        await integration.handleIncomingMessage({ key: { remoteJid: '6289900011122@s.whatsapp.net' } }, '6289900011122@s.whatsapp.net', 'Min mau cek tagihan wifi', '6289900011122');
        assert.equal(capturedCalls[0].customerContext.terdaftar, false);
        assert.equal(capturedCalls[0].customerContext.sudah_tanya_identitas_di_chat_sebelumnya, false);
        assert.equal(capturedCalls[0].customerContext.daftar_paket_publik.length, 1);

        // Giliran 2: pelanggan bingung menjawab "Maksudnya apa?" -> AI sekarang menerima history giliran 1 & flag sudah_tanya_identitas_di_chat_sebelumnya = true!
        await integration.handleIncomingMessage({ key: { remoteJid: '6289900011122@s.whatsapp.net' } }, '6289900011122@s.whatsapp.net', 'Maksudnya apa?', '6289900011122');
        assert.equal(capturedCalls[1].history.length, 2, 'riwayat chat nomor luar harus terbaca oleh AI');
        assert.equal(capturedCalls[1].customerContext.sudah_tanya_identitas_di_chat_sebelumnya, true, 'flag anti-ngulang identitas harus aktif');

        // Giliran 3: pelanggan menyebut nama & desa -> [[TERUSKAN-ADMIN]] dibersihkan & diteruskan ke WA Admin
        await integration.handleIncomingMessage({ key: { remoteJid: '6289900011122@s.whatsapp.net' } }, '6289900011122@s.whatsapp.net', 'Atas nama Pak Budi di Desa Maos', '6289900011122');
        await new Promise((r) => setTimeout(r, 30));

        const replyToGuest = sentMessages.filter((m) => m.jid === '6289900011122@s.whatsapp.net');
        assert.equal(replyToGuest.length, 3);
        assert.equal(replyToGuest[2].text.includes('TERUSKAN-ADMIN'), false, 'penanda internal tidak boleh bocor ke pelanggan');

        const noticeToAdmin = sentMessages.filter((m) => m.jid === '6285225849110@s.whatsapp.net');
        assert.equal(noticeToAdmin.length, 1, 'notifikasi ringkas diteruskan ke admin sekali');
        assert.match(noticeToAdmin[0].text, /TINDAK LANJUT CS \(NOMOR BELUM TERDAFTAR\)/);
        assert.match(noticeToAdmin[0].text, /Pak Budi di Desa Maos/);
    } finally {
        billingManager.getCustomerByPhone = origGetByPhone;
        billingManager.getCustomerByWhatsAppLid = origGetByLid;
        billingManager.logChatbotMessage = origLogChat;
        billingManager.getChatbotLogsByPhone = origGetLogsByPhone;
        billingManager.getPublicPackages = origGetPublicPkgs;
        billingManager.getWebSettings = origWebSettings;
        geminiAi.generateCsResponse = origGenerateCs;
        settingsManager.getSetting = origGetSetting;
    }
});
