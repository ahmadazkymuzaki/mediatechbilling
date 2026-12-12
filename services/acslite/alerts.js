/**
 * Notifikasi Telegram saat modem down dan hidup lagi, dihitung setelah setiap sinkron yang berhasil.
 * Token bot memakai yang sudah ada di Pengaturan Telegram. Hanya perubahan keadaan yang dikirim.
 */
const axios = require('axios');
const dbService = require('../dbService');
const { ensureSchema } = require('./schema');
const config = require('./config');

const MAX_LINES = 30;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const read = (key, fallback = '') => config.settings().getSetting(key, fallback);
const token = () => String(read('telegram_bot.bot_token') || read('telegram_bot_token') || '');

function settings() {
    return {
        enabled: /^(1|true)$/i.test(String(read('acslite_alert_enabled', false))),
        chatId: String(read('acslite_alert_chat') || read('telegram_bot.backup_chat_id') || read('telegram_admin_chat_id') || ''),
        minutes: Math.min(Math.max(Number(read('acslite_alert_minutes', 30)) || 30, 10), 1440),
        tokenSet: !!token(),
        waGroup: !!technicianGroupRaw()
    };
}

function save(input = {}) {
    const chat = String(input.chatId || '').trim();
    if (chat && !/^(-?\d{3,20}|@[A-Za-z0-9_]{4,32})$/.test(chat)) throw fail('Chat ID berupa angka (grup diawali -) atau @namachannel.');
    const store = config.settings();
    const values = { acslite_alert_enabled: input.enabled === true, acslite_alert_chat: chat, acslite_alert_minutes: Math.min(Math.max(Math.round(Number(input.minutes)) || 30, 10), 1440) };
    for (const [key, value] of Object.entries(values)) if (store.setSetting(key, value) === false) throw fail('Pengaturan gagal disimpan.', 500);
    return settings();
}

/** Teks biasa (tanpa Markdown): nama pelanggan dan PPPoE sering memuat _ atau *. */
async function send(text, chatId = settings().chatId) {
    if (!token()) throw fail('Token bot Telegram belum diisi di Pengaturan > Telegram.');
    if (!chatId) throw fail('Chat ID tujuan belum diisi.');
    try {
        await axios.post(`https://api.telegram.org/bot${token()}/sendMessage`, { chat_id: chatId, text: text.slice(0, 4000) }, { timeout: 10000, maxRedirects: 0 });
    } catch (e) {
        // pesan asli axios memuat URL berisi token: jangan diteruskan
        throw fail('Telegram menolak: ' + ((e.response && e.response.data && e.response.data.description) || e.code || 'tidak terhubung'), 502);
    }
}

const GROUP_RE = /^\d{5,}(-\d+)?@g\.us$/;
const deps = {};

/** Grup WhatsApp teknisi (sama dengan notifikasi gangguan lain); kosong bila belum diatur. */
function technicianGroupRaw() {
    const group = String(read('technician_group_id', '') || '').trim();
    return GROUP_RE.test(group) ? group : '';
}
const technicianGroup = technicianGroupRaw;

async function sendWhatsApp(text) {
    const group = technicianGroup();
    if (!group) throw fail('Grup teknisi WhatsApp belum diatur.');
    const sock = (deps.getSock || (() => require('../../config/whatsapp').getSock()))();
    if (!sock) throw fail('WhatsApp belum terhubung.', 503);
    await sock.sendMessage(group, { text: text.slice(0, 4000) });
}

/**
 * Kirim ke grup WhatsApp teknisi dan/atau Telegram. Cukup satu yang berhasil; bila tidak ada yang
 * terkonfigurasi atau semuanya gagal, melempar error supaya keadaan tidak disimpan dan dicoba lagi.
 */
async function deliver(text) {
    const telegram = deps.telegramSend || send;
    const whatsapp = deps.whatsappSend || sendWhatsApp;
    const channels = [];
    if (technicianGroup()) channels.push(['WhatsApp', whatsapp]);
    if (token() && settings().chatId) channels.push(['Telegram', telegram]);
    if (!channels.length) throw fail('Belum ada tujuan notifikasi: atur grup teknisi WhatsApp atau Telegram.');
    const results = await Promise.allSettled(channels.map(([, fn]) => fn(text)));
    const failed = results.map((r, i) => (r.status === 'rejected' ? `${channels[i][0]}: ${r.reason && r.reason.message}` : null)).filter(Boolean);
    if (failed.length === channels.length) throw fail(`Notifikasi modem gagal terkirim (${failed.join('; ')})`, 502);
    return { sent: channels.length - failed.length, failed };
}

const clock = (v) => new Date(v).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const line = (r) => `• ${r.name || r.pppoe || r.sn}${r.name && r.pppoe ? ` (${r.pppoe})` : ''}${r.odp ? ' · ' + r.odp : ''}`;
const block = (title, rows, extra) => (rows.length ? [`${title}: ${rows.length} modem`, ...rows.slice(0, MAX_LINES).map((r) => line(r) + extra(r)), rows.length > MAX_LINES ? `… dan ${rows.length - MAX_LINES} lainnya` : ''].filter(Boolean).join('\n') : '');

async function check(now = new Date()) {
    await ensureSchema();
    const s = settings();
    const rows = await dbService.dbAll(`SELECT d.sn, d.pppoe, d.last_inform, i.seconds, c.name, o.name AS odp FROM acsl_device d
        LEFT JOIN acsl_interval i ON i.sn = d.sn
        LEFT JOIN acsl_link l ON l.sn = d.sn LEFT JOIN customers c ON c.id = l.customer_id LEFT JOIN odps o ON o.id = c.odp_id
        WHERE d.missing = 0 AND d.seen = 1`);
    const old = new Map((await dbService.dbAll('SELECT * FROM acsl_alert')).map((r) => [r.sn, r]));
    const down = [], up = [], changes = [];
    for (const r of rows) {
        const last = new Date(r.last_inform).getTime();
        if (!last) continue;
        // modem berjeda lapor panjang diberi waktu dua kali jedanya
        const limit = Math.max(s.minutes, r.seconds ? Math.ceil(r.seconds / 30) + 5 : 0);
        const isDown = now.getTime() - last > limit * 60000 ? 1 : 0, was = old.get(r.sn);
        if (was && was.down === isDown) continue;
        changes.push([r.sn, isDown, isDown ? r.last_inform : now.toISOString()]);
        // perangkat yang baru dikenal hanya dicatat, supaya pemakaian pertama tidak membanjiri chat
        if (was) (isDown ? down : up).push({ ...r, since: was.since });
    }
    if (s.enabled && (down.length || up.length)) {
        const parts = [
            block('🔴 MODEM DOWN', down, (r) => ` — lapor terakhir ${clock(r.last_inform)}`),
            block('🟢 MODEM HIDUP LAGI', up, (r) => (r.since ? ` — mati sejak ${clock(r.since)}` : '')),
            down.length > 10 && down.length > rows.length / 3 ? '⚠️ Banyak yang mati bersamaan: periksa listrik, OLT, atau server ACS.' : ''
        ];
        // gagal terkirim: keadaan tidak disimpan, dicoba lagi pada sinkron berikutnya
        await deliver(parts.filter(Boolean).join('\n\n'));
    }
    if (changes.length) {
        await dbService.dbTransaction(async (tx) => {
            for (const c of changes) await tx.run('INSERT INTO acsl_alert (sn, down, since) VALUES (?,?,?) ON CONFLICT(sn) DO UPDATE SET down=excluded.down, since=excluded.since', c);
        });
    }
    return { down: down.length, up: up.length };
}

module.exports = { settings, save, send, check, deliver, technicianGroup, deps };
