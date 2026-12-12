const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const settingsManager = require('../../config/settingsManager');
const values = { 'bot_ai.provider': 'claude', 'bot_ai.claude_key': 'kunci-uji' };
settingsManager.getSetting = (key, fallback) => (key in values ? values[key] : fallback);

const stub = (file, exports) => { const id = require.resolve(path.join('../..', file)); require.cache[id] = { id, filename: id, loaded: true, exports }; };

test('broadcast area: masuk antrean, tidak menahan request, nomor ganda dilewati, nama aman', async () => {
    const queued = [];
    stub('services/dbService.js', {
        dbGet: async () => ({ name: 'Kaliontong' }),
        dbAll: async () => [
            { id: 1, name: 'Budi $& Santoso', phone: '081234567890', status: 'active' },
            { id: 2, name: 'Ibu Budi', phone: '6281234567890', status: 'active' }, // nomor sama dengan Budi
            { id: 3, name: 'Sari', phone: '085700000001', status: 'active' },
            { id: 4, name: 'Isolir', phone: '085700000002', status: 'suspended' },
            { id: 5, name: 'Mati', phone: '085700000003', status: 'inactive' }
        ]
    });
    stub('services/whatsappOutboundQueue.js', { PRIORITY: { BROADCAST: 5 }, enqueueBatch: async (b) => { queued.push(b); return { batchId: 'B1', accepted: b.recipients.length, rejected: [] }; } });
    stub('config/sendMessage.js', { formatMessageWithHeaderFooter: (t) => `[H]${t}[F]` });
    const router = require('../../routes/adminCoverageArea');
    const layer = router.stack.find((l) => l.route && l.route.path === '/api/:id/broadcast' && l.route.methods.post);
    const handler = layer.route.stack.at(-1).handle;

    const call = async (body) => { let out; await handler({ params: { id: '7' }, body, session: { admin_username: 'tes' } }, { status(c) { this.code = c; return this; }, json(j) { out = { code: this.code || 200, ...j }; } }); return out; };

    const ok = await call({ message: 'Halo {{nama}}, area {{area}} sedang gangguan.' });
    assert.equal(ok.success, true);
    assert.equal(ok.accepted, 2, 'dua nomor unik');
    assert.match(ok.message, /1 nomor ganda dilewati/);
    assert.match(ok.message, /2 pelanggan isolir\/nonaktif tidak dikirimi/);
    assert.ok(!queued[0].recipients.some((r) => ['Isolir', 'Mati'].includes(r.name)), 'isolir dan nonaktif tidak masuk antrean');
    assert.equal(queued[0].kind, 'broadcast');
    assert.equal(queued[0].recipients[0].text, '[H]Halo Budi $& Santoso, area Kaliontong sedang gangguan.[F]');
    assert.equal(queued[0].recipients[1].name, 'Sari');

    assert.equal((await call({ message: '   ' })).code, 400);
    assert.equal((await call({ message: 'x'.repeat(1001) })).code, 400);
});

test('AI CS: konteks tiket memakai nama field yang benar dan model Claude bisa diatur', async () => {
    const axios = require('axios');
    let sent;
    axios.post = async (url, body) => { sent = { url, body }; return { data: { content: [{ text: 'halo' }] } }; };
    const ai = require('../../services/geminiAi');

    assert.equal(await ai.generateCsResponse({ name: 'A', active_trouble_reports: [] }, 'internet mati'), 'halo');
    assert.match(sent.body.system, /active_trouble_reports/);
    assert.doesNotMatch(sent.body.system, /field 'trouble_reports'/);
    assert.equal(sent.body.model, 'claude-sonnet-5-5');

    values['bot_ai.claude_model'] = 'claude-opus-5-5';
    await ai.generateCsResponse({ name: 'A' }, 'tes');
    assert.equal(sent.body.model, 'claude-opus-5-5');
});
