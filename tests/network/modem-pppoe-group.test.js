const test = require('node:test');
const assert = require('node:assert');
const config = require('../../services/acslite/config');

const store = {};
config.useStore({ getSetting: (k, d) => (k in store ? store[k] : d), setSetting: (k, v) => { store[k] = v; return true; } });
const alerts = require('../../services/acslite/alerts');
const reset = (values = {}) => { for (const k of Object.keys(store)) delete store[k]; Object.assign(store, values); alerts.deps.whatsappSend = alerts.deps.telegramSend = undefined; };

test('alarm modem: grup teknisi WhatsApp menerima, tanpa Telegram', async () => {
    reset({ technician_group_id: '120363426432574462@g.us' });
    const got = [];
    alerts.deps.whatsappSend = async (t) => got.push(t);
    const r = await alerts.deliver('MODEM DOWN');
    assert.deepEqual(got, ['MODEM DOWN']);
    assert.equal(r.sent, 1);
});

test('satu tujuan gagal, yang lain berhasil: tetap dianggap terkirim', async () => {
    reset({ technician_group_id: '120363426432574462@g.us', 'telegram_bot.bot_token': 'tok', acslite_alert_chat: '-100123456' });
    alerts.deps.whatsappSend = async () => { throw new Error('WA mati'); };
    const sent = [];
    alerts.deps.telegramSend = async (t) => sent.push(t);
    const r = await alerts.deliver('x');
    assert.equal(r.sent, 1);
    assert.equal(r.failed.length, 1);
    assert.deepEqual(sent, ['x']);
});

test('semua gagal atau tidak ada tujuan: melempar error agar dicoba lagi', async () => {
    reset({ technician_group_id: '120363426432574462@g.us' });
    alerts.deps.whatsappSend = async () => { throw new Error('WA mati'); };
    await assert.rejects(() => alerts.deliver('x'), /gagal terkirim/);
    reset({});
    await assert.rejects(() => alerts.deliver('x'), /Belum ada tujuan/);
    reset({ technician_group_id: 'bukan-grup' });
    await assert.rejects(() => alerts.deliver('x'), /Belum ada tujuan/);
});

test('PPPoE per-user: grup teknisi aktif = tidak ke nomor pribadi', async () => {
    const settingsPath = require.resolve('../../config/settingsManager.js');
    const real = require(settingsPath);
    const mikrotikPath = require.resolve('../../config/mikrotik.js');
    require.cache[mikrotikPath] = { id: mikrotikPath, filename: mikrotikPath, loaded: true, exports: { getMikrotikConnection: async () => ({}) } };
    const fake = { ...real, getSetting: (k, d) => (k === 'technician_group_id' ? fake.group : (k === 'pppoe_alert.enabled' ? false : real.getSetting(k, d))), group: '' };
    fake.getBooleanSetting = () => true; // pengaturan lokal bisa mematikan notifikasi; tes ini menguji cabang grup
    require.cache[settingsPath].exports = fake;
    delete require.cache[require.resolve('../../config/pppoe-notifications.js')];
    const notif = require('../../config/pppoe-notifications');
    const sent = [];
    global.whatsappSocket = { sendMessage: async (jid) => sent.push(jid) };
    global.whatsappStatus = { connected: true };
    fake.group = '120363426432574462@g.us';
    const a = await notif.sendLogoutNotification({ name: 'u1' });
    const b = await notif.sendLoginNotification({ name: 'u1' });
    assert.equal(a.skipped, 'grup_teknisi');
    assert.equal(b.skipped, 'grup_teknisi');
    assert.equal(sent.length, 0, 'tidak ada pesan ke nomor pribadi');
    require.cache[settingsPath].exports = real;
});
