const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const buf = require('../../services/waLogBuffer');

test('penampung log: baca keluaran pino, samarkan nomor, batasi 200 baris, terbaru di atas', () => {
    buf.clear();
    buf.stream.write = buf.stream.write; // aliran tetap ada
    const line = JSON.stringify({ level: 50, time: 1_700_000_000_000, msg: 'failed to decrypt message', err: { message: 'Bad MAC for 6281234567890@s.whatsapp.net' } }) + '\n';
    // pino menulis ke stdout juga; senyapkan untuk tes
    const orig = process.stdout.write; process.stdout.write = () => true;
    try { buf.stream.write(line); } finally { process.stdout.write = orig; }
    const [first] = buf.recent(5);
    assert.equal(first.level, 'error');
    assert.match(first.text, /Bad MAC/);
    assert.ok(!/6281234567890/.test(first.text));
    assert.match(first.text, /6281\*\*\*@s\.whatsapp\.net/);
    for (let i = 0; i < 250; i++) buf.push('warn', 'baris ' + i);
    assert.equal(buf.recent(500).length, 200);
    assert.equal(buf.recent(1)[0].text, 'baris 249');
    buf.clear();
});

test('endpoint kesehatan dan level log: data terbaca, level divalidasi dan disimpan', async () => {
    const store = {};
    const settingsPath = require.resolve(path.join('../..', 'config/settingsManager.js'));
    require.cache[settingsPath] = { id: settingsPath, filename: settingsPath, loaded: true, exports: {
        setSetting: (k, v) => { store[k] = v; return true; },
        getSetting: (k, d) => (k in store ? store[k] : d),
        parseStrictBoolean: (v, d) => d, clearSettingsCache() {}, getSettingsWithCache: () => ({}), getMaskedSettingsForFrontend: () => ({})
    } };
    const billingPath = require.resolve(path.join('../..', 'config/billing.js'));
    require.cache[billingPath] = { id: billingPath, filename: billingPath, loaded: true, exports: { getWebSettings: async () => ({}) } };
    const router = require('../../routes/adminWhatsAppChats');
    const find = (p, m) => router.stack.find((l) => l.route && l.route.path === p && l.route.methods[m]);
    const run = async (layer, req) => { let out; await layer.route.stack.at(-1).handle(req, { status(c) { this.code = c; return this; }, json(j) { out = { code: this.code || 200, ...j }; } }); return out; };

    buf.push('warn', 'contoh peringatan');
    const h = await run(find('/api/whatsapp/health', 'get'), { query: {} });
    assert.equal(h.success, true);
    assert.equal(h.logLevel, 'warn');
    assert.ok('undecryptableTotal' in h.inbound);
    assert.ok(h.lines.some((l) => l.text === 'contoh peringatan'));

    const post = find('/api/whatsapp/log-level', 'post');
    assert.equal((await run(post, { body: { level: 'debug' } })).code, 400);
    assert.equal(store.whatsapp_log_level, undefined);
    const ok = await run(post, { body: { level: 'ERROR' } });
    assert.equal(ok.success, true);
    assert.equal(store.whatsapp_log_level, 'error');
});
