/**
 * Eksekusi aksi perangkat terotorisasi untuk Asisten AI WhatsApp:
 *   1. Ganti Nama WiFi (SSID) dan/atau Password WiFi langsung melalui ACS Lite
 *      -> Wajib nomor WA pelanggan terdaftar + validasi WPA2 (8-63 karakter) + konfirmasi 1x ("YA").
 *   2. Restart / Reboot Perangkat Jarak Jauh (Prioritas Utama: OLT ZTE/HiOSO/HSGQ -> Fallback: ACS Lite)
 *      -> Kondisi URGENT (ONU online tapi sesi PPPoE/WAN hang, modem overheat/flapping, atau keluhan darurat/macet total):
 *         langsung dieksekusi saat itu juga.
 *      -> Kondisi TIDAK URGENT (koneksi sedang online normal):
 *         minta konfirmasi 1x ("YA") terlebih dahulu sebelum me-reboot.
 */
const crypto = require('crypto');
const logger = require('../config/logger');

const PENDING_TTL_MS = 10 * 60 * 1000; // 10 menit batas waktu konfirmasi
const pendingConfirmations = new Map(); // customerId -> { type: 'wifi'|'reboot', createdAt, ... }
const rebootCooldowns = new Map();      // customerId -> timestamp eksekusi reboot terakhir

const WIFI_MARKER_RE = /\[\[\s*WIFI-SET\s*:([^\]]+?)\]\]/gi;
const REBOOT_MARKER_RE = /\[\[\s*REBOOT-(ONU|URGENT)\s*\]\]/gi;
const ANY_DEVICE_MARKER_RE = /\s*\[\[\s*(?:WIFI-SET\s*:[^\]]+?|REBOOT-(?:ONU|URGENT))\s*\]\]\s*/gi;

const AFFIRM_RE = /^(?:ya|iya|iyah|yoi|yup|yups|yakin|ok|oke|okey|siap|sip|boleh|lanjut|lanjutkan|gas|gass|proses|silakan|silahkan|setuju|betul|benar|monggo|acc)(?:\s+(?:ya|iya|ok|oke|okey|siap|sip|boleh|lanjut|lanjutkan|gas|gass|proses|silakan|silahkan|yakin|kak|min|mbak|mas|bang|izz?a|sekarang|aja|saja|dong|deh|please|tolong|restart|reboot|ganti|ubah))*[\s.!]*$/i;
const CANCEL_RE = /^(?:batal|batalkan|jangan|gak\s*jadi|nggak\s*jadi|enggak\s*jadi|tidak\s*jadi|tidak|enggak|gak|nggak|cancel|stop|tunggu\s*dulu)(?:\s+(?:kak|min|mbak|mas|dulu|aja|deh))*[\s.!]*$/i;
const URGENT_TEXT_RE = /\b(?:urgent|darurat|penting\s+banget|macet\s+total|bengong|hang|freeze|ngelag\s+parah|langsung\s+(?:restart|reboot)|reboot\s+sekarang|restart\s+sekarang)\b/i;

const deps = {
    db: null,
    nocConfig: null,
    nocStore: null,
    acsConfig: null,
    acsClient: null,
    acsAudit: null,
    acsCustomer: null,
    oltService: null,
    zteService: null,
    hiosoTelnet: null,
    hiosoSnmp: null,
    escalation: null,
    now: () => Date.now()
};

const db = () => deps.db || require('./dbService');
const getNocConfig = () => (deps.nocConfig ? deps.nocConfig.get() : require('./nocAiConfig').get());
const getNocStore = () => deps.nocStore || require('./nocAiStore');
const getAcsConfig = () => (deps.acsConfig ? deps.acsConfig.getConfig() : require('./acslite/config').getConfig());
const getAcsClient = () => deps.acsClient || require('./acslite/client');
const getAcsAudit = () => deps.acsAudit || require('./acslite/audit');
const getAcsCustomer = () => deps.acsCustomer || require('./acslite/customer');
const getEscalation = () => deps.escalation || require('./aiEscalation');

const normAlnum = (s) => String(s || '').replace(/[^0-9a-z]/gi, '').toUpperCase();
const isUpStatus = (s) => /^(up|online|working|1|true)$/i.test(String(s || '').trim());
const firstName = (customer) => String((customer && customer.name) || '').trim().split(/\s+/)[0] || 'Kak';

function stripMarkers(text) {
    return String(text || '').replace(ANY_DEVICE_MARKER_RE, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Sensor password dalam pesan yang akan disimpan ke chatbot_logs bila terdapat marker/pola sandi WiFi */
function redactWifiPasswordInLog(userText) {
    const raw = String(userText || '');
    return raw.replace(
        /\b((?:pass(?:word)?|sandi|pw|kata\s*sandi)(?:\s+wifi)?(?:\s+baru)?\s*(?:nya|:|=|jadi|menjadi)?\s*)([^\s,;]{4,64})/gi,
        (_, prefix) => `${prefix}[disembunyikan]`
    );
}

/** Parse isi [[WIFI-SET:ssid=...|pass=...]] */
function parseWifiMarkerPayload(rawInner) {
    const out = { ssid: '', password: '' };
    const parts = String(rawInner || '').split('|');
    for (const part of parts) {
        const eqIdx = part.indexOf('=');
        if (eqIdx === -1) continue;
        const k = part.slice(0, eqIdx).trim().toLowerCase();
        const v = part.slice(eqIdx + 1).trim();
        if ((k === 'ssid' || k === 'nama' || k === 'name') && v) {
            out.ssid = v;
        } else if ((k === 'pass' || k === 'password' || k === 'pw' || k === 'sandi') && v) {
            out.password = v;
        }
    }
    return out;
}

function extractDeviceIntent(replyText) {
    const raw = String(replyText || '');
    let wifi = null;
    let reboot = null;

    WIFI_MARKER_RE.lastIndex = 0;
    const wm = WIFI_MARKER_RE.exec(raw);
    if (wm) {
        wifi = parseWifiMarkerPayload(wm[1]);
    }

    REBOOT_MARKER_RE.lastIndex = 0;
    const rm = REBOOT_MARKER_RE.exec(raw);
    if (rm) {
        reboot = { markerUrgent: String(rm[1] || '').toUpperCase() === 'URGENT' };
    }

    return {
        cleanText: stripMarkers(raw),
        wifi,
        reboot
    };
}

/** Validasi standar SSID & WPA2-PSK (sama dengan acslite/customer.js) */
function validateWifiInput({ ssid = '', password = '' } = {}) {
    const cleanSsid = String(ssid || '').trim();
    const cleanPass = String(password || '').trim();

    if (!cleanSsid && !cleanPass) {
        return { ok: false, reason: 'Mohon sebutkan nama WiFi baru atau password WiFi baru yang Kakak inginkan ya.' };
    }
    if (cleanSsid && (cleanSsid.length > 32 || /[\u0000-\u001f]/.test(cleanSsid))) {
        return { ok: false, reason: 'Nama WiFi maksimal 32 karakter ya Kak. Silakan pilih nama WiFi yang lebih singkat.' };
    }
    if (cleanPass) {
        if (cleanPass.length < 8) {
            return { ok: false, reason: `Password WiFi minimal harus *8 karakter* ya Kak (yang dikirim baru ${cleanPass.length} karakter), supaya tidak ditolak oleh sistem keamanan WPA2 modem. Mau diubah menjadi password apa Kak?` };
        }
        if (cleanPass.length > 63 || !/^[\x20-\x7e]{8,63}$/.test(cleanPass)) {
            return { ok: false, reason: 'Password WiFi harus terdiri dari 8–63 karakter huruf/angka/simbol standar (tanpa emoji atau karakter khusus non-standar) ya Kak.' };
        }
    }
    return { ok: true, ssid: cleanSsid, password: cleanPass };
}

/** Cari perangkat ACS Lite milik pelanggan (acsl_link -> onu_sn -> pppoe_username) */
async function resolveAcsDevice(customer) {
    if (!customer || !customer.id) return null;
    try {
        const d1 = await db().dbGet(
            `SELECT d.sn, d.model, d.online, d.ssid FROM acsl_link l
             JOIN acsl_device d ON d.sn = l.sn
             WHERE l.customer_id = ? AND COALESCE(d.missing, 0) = 0
             ORDER BY d.online DESC, d.synced_at DESC, d.sn LIMIT 1`,
            [customer.id]
        ).catch(() => null);
        if (d1 && d1.sn) return d1;

        if (customer.onu_sn) {
            const targetSn = String(customer.onu_sn).replace(/\s+/g, '').toUpperCase();
            if (targetSn) {
                const d2 = await db().dbGet(
                    `SELECT sn, model, online, ssid FROM acsl_device
                     WHERE UPPER(REPLACE(sn, ' ', '')) = ? AND COALESCE(missing, 0) = 0
                     ORDER BY online DESC, synced_at DESC LIMIT 1`,
                    [targetSn]
                ).catch(() => null);
                if (d2 && d2.sn) return d2;
            }
        }

        if (customer.pppoe_username) {
            const ppp = String(customer.pppoe_username).trim().toLowerCase();
            if (ppp) {
                const d3 = await db().dbGet(
                    `SELECT sn, model, online, ssid FROM acsl_device
                     WHERE LOWER(TRIM(pppoe)) = ? AND COALESCE(missing, 0) = 0
                     ORDER BY online DESC, synced_at DESC LIMIT 1`,
                    [ppp]
                ).catch(() => null);
                if (d3 && d3.sn) return d3;
            }
        }
    } catch (e) {
        logger.warn(`[AI-DEVICE] Gagal membaca tabel ACS Lite: ${e.message}`);
    }
    return null;
}

/** Cari ONU pelanggan di OLT (olt_onus via customer_id -> olt_id+onu_index -> onu_sn/mac) */
async function resolveOltOnu(customer) {
    if (!customer || !customer.id) return null;
    try {
        let onu = await db().dbGet(
            `SELECT o.olt_id, o.onu_index, o.onu_id, o.sn, o.status, s.down_reason
             FROM olt_onus o
             LEFT JOIN olt_onu_state s ON s.olt_id = o.olt_id AND s.onu_index = o.onu_index
             WHERE o.customer_id = ?
             LIMIT 1`,
            [customer.id]
        ).catch(() => null);

        if (!onu && customer.olt_id && customer.onu_index) {
            onu = await db().dbGet(
                `SELECT o.olt_id, o.onu_index, o.onu_id, o.sn, o.status, s.down_reason
                 FROM olt_onus o
                 LEFT JOIN olt_onu_state s ON s.olt_id = o.olt_id AND s.onu_index = o.onu_index
                 WHERE o.olt_id = ? AND o.onu_index = ?
                 LIMIT 1`,
                [customer.olt_id, customer.onu_index]
            ).catch(() => null);
            if (!onu) {
                onu = {
                    olt_id: customer.olt_id,
                    onu_index: customer.onu_index,
                    onu_id: customer.onu_id || null,
                    sn: customer.onu_sn || null,
                    status: 'online',
                    down_reason: null
                };
            }
        }

        if (!onu && (customer.onu_sn || customer.mac_address)) {
            const targetKey = normAlnum(customer.onu_sn || customer.mac_address);
            if (targetKey.length >= 6) {
                const candidates = await db().dbAll(
                    `SELECT o.olt_id, o.onu_index, o.onu_id, o.sn, o.mac, o.status, s.down_reason
                     FROM olt_onus o
                     LEFT JOIN olt_onu_state s ON s.olt_id = o.olt_id AND s.onu_index = o.onu_index
                     WHERE o.sn IS NOT NULL OR o.mac IS NOT NULL`
                ).catch(() => []);
                onu = candidates.find((c) => normAlnum(c.sn) === targetKey || normAlnum(c.mac) === targetKey) || null;
            }
        }

        if (!onu || !onu.olt_id || !onu.onu_index) return null;

        const oltSvc = deps.oltService || require('./oltService');
        const olt = oltSvc.getOltById ? await oltSvc.getOltById(onu.olt_id) : await db().dbGet('SELECT * FROM olts WHERE id = ?', [onu.olt_id]);
        if (!olt) return null;

        return { olt, onu };
    } catch (e) {
        logger.warn(`[AI-DEVICE] Gagal mencari ONU OLT pelanggan #${customer.id}: ${e.message}`);
        return null;
    }
}

async function logAiDeviceDecision(customer, complaint, code, actionTag) {
    try {
        await getNocStore().logDecision({
            customer,
            complaint: redactWifiPasswordInLog(complaint),
            verdict: { code, layer: 7 },
            actions: [actionTag],
            simulated: false,
            now: deps.now()
        });
    } catch (_) { /* log audit tidak boleh menggagalkan balasan */ }
}

/** Eksekusi perubahan SSID / Password WiFi langsung ke ACS Lite */
async function executeWifiChange(customer, { ssid = '', password = '', sn = null } = {}, rawText = '') {
    const nama = firstName(customer);
    const acsCfg = getAcsConfig();
    if (!acsCfg || !acsCfg.ready) {
        return {
            ok: false,
            code: 'ACS_NOT_READY',
            message: `Mohon maaf Kak ${nama}, server pengaturan WiFi jarak jauh sedang tidak terhubung saat ini. Permintaan Kakak kami bantu catatkan ke tim teknis ya.`
        };
    }

    const valid = validateWifiInput({ ssid, password });
    if (!valid.ok) {
        return { ok: false, code: 'INVALID_INPUT', message: valid.reason };
    }

    let targetSn = sn;
    if (!targetSn) {
        const dev = await resolveAcsDevice(customer);
        targetSn = dev ? dev.sn : null;
    }
    if (!targetSn) {
        return {
            ok: false,
            code: 'MODEM_UNLINKED',
            message: `Mohon maaf Kak ${nama}, modem di rumah belum tertaut otomatis ke server pengaturan WiFi kami.`
        };
    }

    const payload = {};
    if (valid.ssid) payload.ssid = valid.ssid;
    if (valid.password) payload.password = valid.password;

    const actor = { session: { username: `ai-cs:${customer.id}` }, ip: 'whatsapp-ai' };
    const detail = { ssid: valid.ssid || null, passwordChanged: !!valid.password };

    try {
        const r = await getAcsClient().action(targetSn, 'wifi', payload, crypto.randomUUID());
        await getAcsAudit().log(actor, 'ACSLITE_AI_WIFI', { deviceId: targetSn, customerId: customer.id, detail }).catch(() => {});
        if (getAcsCustomer().keep) {
            await getAcsCustomer().keep(targetSn, payload).catch(() => {});
        }
        await logAiDeviceDecision(customer, rawText, 'AI_WIFI_CHANGE', 'wifi_diubah_acslite');

        const changedDesc = [];
        if (valid.ssid) changedDesc.push(`Nama WiFi (SSID): *${valid.ssid}*`);
        if (valid.password) changedDesc.push('Password WiFi: *telah diperbarui sesuai permintaan Kakak*');

        const timingNote = (r && r.immediate)
            ? 'Koneksi WiFi akan terputus sebentar sekitar 10–30 detik. Silakan sambungkan ulang perangkat Kakak ke pengaturan WiFi yang baru ya.'
            : 'Perintah sudah diterima server dan akan otomatis diterapkan begitu modem tersambung (maksimal beberapa menit). Silakan sambungkan ulang ke pengaturan WiFi yang baru ya Kak.';

        return {
            ok: true,
            immediate: !!(r && r.immediate),
            sn: targetSn,
            message: `Siap Kak ${nama}, pengaturan WiFi modem Kakak sudah berhasil kami perbarui dari server:\n• ${changedDesc.join('\n• ')}\n\n${timingNote}`
        };
    } catch (err) {
        await getAcsAudit().log(actor, 'ACSLITE_AI_WIFI', { deviceId: targetSn, customerId: customer.id, detail, result: 'gagal' }).catch(() => {});
        logger.warn(`[AI-DEVICE] Gagal ubah WiFi pelanggan #${customer.id} (${targetSn}): ${err.message}`);
        return {
            ok: false,
            code: 'ACS_ACTION_FAILED',
            message: `Mohon maaf Kak ${nama}, perintah ubah WiFi ke modem belum berhasil diterapkan saat ini (${err.message || 'modem sedang tidak merespons'}). Akan kami bantu teruskan ke tim teknis untuk ditindaklanjuti ya Kak.`
        };
    }
}

/** Cek apakah reboot memenuhi syarat keamanan (tidak isolir, tidak gangguan massal, tidak dalam cooldown) */
function checkRebootEligibility(customer, diagnosis, cfg, now = deps.now()) {
    const nama = firstName(customer);
    if (!customer) return { ok: false, code: 'NO_CUSTOMER', message: '' };

    const st = String(customer.status || '').toLowerCase();
    if (['suspended', 'isolir', 'inactive', 'nonaktif'].includes(st) || (diagnosis && (diagnosis.kesimpulan || []).some((k) => /DIISOLIR|NONAKTIF/i.test(k)))) {
        return {
            ok: false,
            code: 'ISOLATED',
            message: `Mohon maaf Kak ${nama}, saat ini layanan sedang dalam status isolir/nonaktif sehingga restart perangkat tidak dapat memulihkan koneksi sebelum tagihan diselesaikan.`
        };
    }

    const nocVerdict = diagnosis && diagnosis._noc && diagnosis._noc.verdict;
    if ((diagnosis && diagnosis.gangguan_jaringan && diagnosis.gangguan_jaringan.aktif) || (nocVerdict && nocVerdict.mass)) {
        return {
            ok: false,
            code: 'MASS_OUTAGE',
            message: `Saat ini sedang terdeteksi gangguan jalur jaringan di area/pusat Kak ${nama}, sehingga modem di rumah *tidak perlu di-restart*. Tim kami sedang menangani jalurnya dan koneksi akan pulih otomatis.`
        };
    }

    const cooldownHours = Math.max(1, Number((cfg && cfg.actions && cfg.actions.onu_reboot_cooldown_hours) || 1));
    const cooldownMs = cooldownHours * 3600 * 1000;
    const lastAt = rebootCooldowns.get(customer.id) || 0;
    if (lastAt && now - lastAt < cooldownMs) {
        const minsAgo = Math.max(1, Math.round((now - lastAt) / 60000));
        return {
            ok: false,
            code: 'COOLDOWN',
            message: `Perangkat Kak ${nama} baru saja kami kirimkan perintah restart sekitar ${minsAgo} menit yang lalu. Mohon ditunggu agar modem selesai menyala sempurna dulu ya Kak.`
        };
    }

    return { ok: true };
}

/** Tentukan apakah permintaan/kondisi reboot bersifat URGENT (langsung eksekusi tanpa tanya ulang) */
function isUrgentReboot({ diagnosis, userText = '', markerUrgent = false, cfg } = {}) {
    if (markerUrgent) return true;
    if (URGENT_TEXT_RE.test(String(userText || ''))) return true;

    const nocVerdict = diagnosis && diagnosis._noc && diagnosis._noc.verdict;
    const code = nocVerdict && nocVerdict.code;
    if (['ONU_ONLINE_PPPOE_DOWN', 'HIGH_MODEM_TEMP', 'FREQUENT_FLAPPING'].includes(code)) {
        return true;
    }

    // Sesi PPPoE di MikroTik mati padahal modem/ONU terdeteksi masih online (WAN hang)
    const mk = diagnosis && diagnosis.mikrotik;
    const md = diagnosis && diagnosis.modem;
    const topo = diagnosis && diagnosis._noc && diagnosis._noc.topologi;
    if (mk && mk.tersedia && mk.online === false) {
        if ((md && md.online) || (topo && topo.onu_tertaut && topo.onu_online !== false)) {
            return true;
        }
    }

    // Suhu modem melampaui batas aman
    const tempLimit = (cfg && cfg.thresholds && cfg.thresholds.modem_temp) || 70;
    if (md && Number.isFinite(Number(md.suhu_c)) && Number(md.suhu_c) >= tempLimit) {
        return true;
    }

    return false;
}

/**
 * Eksekusi Restart / Reboot Perangkat:
 *   Prioritas 1 (UTAMA): Reboot ONU via OLT (ZTE Telnet CLI / HiOSO Telnet+SNMP / HSGQ)
 *   Prioritas 2 (FALLBACK): Reboot Modem via ACS Lite TR-069
 */
async function executeDeviceReboot(customer, diagnosis = null, rawText = '', { isUrgent = false } = {}) {
    const nama = firstName(customer);
    const cfg = getNocConfig();
    const now = deps.now();

    const elig = checkRebootEligibility(customer, diagnosis, cfg, now);
    if (!elig.ok) return elig;

    let oltAttemptError = null;
    const oltTarget = await resolveOltOnu(customer);

    // 1. PRIORITAS UTAMA: Reboot lewat OLT
    if (oltTarget && oltTarget.olt && oltTarget.onu) {
        const { olt, onu } = oltTarget;
        const downReason = String(onu.down_reason || '').toLowerCase();

        // Jika OLT mendeteksi ONU sedang mati total (power_down / los), reboot OLT maupun ACS tidak bisa menembus fisik yang putus/mati
        if (onu.status && !isUpStatus(onu.status)) {
            if (downReason === 'power_down') {
                return {
                    ok: false,
                    code: 'ONU_POWER_DOWN',
                    message: `Dari pengecekan OLT kami, modem Kak ${nama} saat ini terdeteksi *mati daya (power off)* sehingga belum bisa di-restart dari server. Mohon pastikan adaptor modem tertancap ke listrik dan lampu *Power* menyala ya Kak.`
                };
            }
            if (downReason === 'los') {
                return {
                    ok: false,
                    code: 'ONU_LOS',
                    message: `Dari pengecekan OLT kami, jalur sinyal optik ke modem Kak ${nama} sedang *terputus (indikasi LOS)* sehingga perintah restart dari pusat tidak dapat menjangkau modem. Mohon cek apakah lampu *LOS* merah menyala di modem ya Kak.`
                };
            }
        } else {
            try {
                const brand = String(olt.brand || '').trim().toLowerCase();
                let oltRes = { success: false, message: 'Brand OLT belum didukung' };

                if (brand === 'zte') {
                    const zteSvc = deps.zteService || require('./zteService');
                    oltRes = await zteSvc.rebootOnu(olt, onu.onu_index);
                } else if (brand === 'hioso') {
                    const hiosoTelnet = deps.hiosoTelnet || require('./hiosoTelnetService');
                    const tRes = await hiosoTelnet.rebootOnu(olt, onu.onu_index);
                    if (tRes && tRes.success) {
                        oltRes = { success: true, message: tRes.message };
                    } else {
                        // Fallback SNMP saja (tanpa web scraping goform agar OLT HiOSO aman dari "Too many connection")
                        const hiosoSnmp = deps.hiosoSnmp || require('./hiosoSnmpService');
                        const snmpOk = hiosoSnmp.rebootOnuSnmp
                            ? await hiosoSnmp.rebootOnuSnmp(olt, onu.onu_id || onu.onu_index)
                            : false;
                        oltRes = {
                            success: !!snmpOk,
                            message: snmpOk ? 'Reboot via SNMP OLT berhasil' : (tRes && tRes.error) || 'Telnet/SNMP OLT gagal'
                        };
                    }
                } else {
                    const hiosoSnmp = deps.hiosoSnmp || require('./hiosoSnmpService');
                    const ok = await hiosoSnmp.rebootOnu(olt, onu.onu_id, onu.onu_index);
                    oltRes = { success: !!ok, message: ok ? 'Reboot OLT berhasil' : 'Perintah reboot OLT gagal' };
                }

                if (oltRes && oltRes.success) {
                    rebootCooldowns.set(customer.id, now);
                    await logAiDeviceDecision(customer, rawText, isUrgent ? 'AI_ONU_REBOOT_URGENT' : 'AI_ONU_REBOOT', 'reboot_onu_via_olt');
                    const prefix = isUrgent
                        ? `Baik Kak ${nama}, karena terdeteksi kendala koneksi yang perlu pemulihan segera, perangkat modem Kakak sudah langsung kami *restart dari server OLT pusat* sekarang.`
                        : `Siap Kak ${nama}, perintah *restart perangkat* sudah berhasil kami kirimkan melalui server OLT pusat.`;
                    return {
                        ok: true,
                        via: 'olt',
                        message: `${prefix}\n\nLampu modem akan mati-nyala sebentar dan koneksi internet akan tersambung kembali otomatis dalam sekitar *1–3 menit*. Mohon ditunggu ya Kak.`
                    };
                }
                oltAttemptError = (oltRes && (oltRes.message || oltRes.error)) || 'OLT tidak merespons';
                logger.warn(`[AI-DEVICE] Reboot via OLT gagal untuk pelanggan #${customer.id} (${olt.name} ${onu.onu_index}): ${oltAttemptError}. Mencoba fallback ACS Lite...`);
            } catch (err) {
                oltAttemptError = err.message;
                logger.warn(`[AI-DEVICE] Exception reboot OLT pelanggan #${customer.id}: ${err.message}. Mencoba fallback ACS Lite...`);
            }
        }
    }

    // 2. FALLBACK CADANGAN: Reboot lewat ACS Lite (TR-069)
    const acsCfg = getAcsConfig();
    const acsDev = (acsCfg && acsCfg.ready) ? await resolveAcsDevice(customer) : null;
    if (acsDev && acsDev.sn) {
        const actor = { session: { username: `ai-cs:${customer.id}` }, ip: 'whatsapp-ai' };
        try {
            await getAcsClient().action(acsDev.sn, 'reboot', {}, crypto.randomUUID());
            await getAcsAudit().log(actor, 'ACSLITE_AI_REBOOT', { deviceId: acsDev.sn, customerId: customer.id }).catch(() => {});
            rebootCooldowns.set(customer.id, now);
            await logAiDeviceDecision(customer, rawText, isUrgent ? 'AI_MODEM_REBOOT_URGENT' : 'AI_MODEM_REBOOT', 'reboot_modem_via_acslite');
            const prefix = isUrgent
                ? `Baik Kak ${nama}, perintah *restart modem* sudah langsung kami kirimkan dari server pusat sekarang.`
                : `Siap Kak ${nama}, perintah *restart modem* sudah berhasil kami kirimkan dari server pusat.`;
            return {
                ok: true,
                via: 'acslite',
                message: `${prefix}\n\nModem akan menyala ulang dan tersambung kembali otomatis dalam sekitar *1–3 menit*. Mohon ditunggu sebentar ya Kak.`
            };
        } catch (acsErr) {
            await getAcsAudit().log(actor, 'ACSLITE_AI_REBOOT', { deviceId: acsDev.sn, customerId: customer.id, result: 'gagal' }).catch(() => {});
            logger.warn(`[AI-DEVICE] Fallback reboot ACS Lite juga gagal untuk pelanggan #${customer.id}: ${acsErr.message}`);
        }
    }

    return {
        ok: false,
        code: 'REBOOT_UNREACHABLE',
        message: `Mohon maaf Kak ${nama}, saat ini perangkat modem belum berhasil dijangkau untuk restart otomatis dari pusat${oltAttemptError ? ' (koneksi ke perangkat sedang sibuk/terputus)' : ''}. Sebagai alternatif cepat, Kakak boleh bantu cabut adaptor listrik modem selama *10 detik* lalu colokkan kembali ya.`
    };
}

/**
 * Cek apakah pelanggan punya konfirmasi pending ("YA" / "BATAL") sebelum pesan dikirim ke LLM.
 * Mengembalikan { handled: true, reply } bila pesan adalah jawaban konfirmasi/pembatalan langsung.
 */
async function handlePendingConfirmation({ customer, text, diagnosis = null }) {
    if (!customer || !customer.id) return { handled: false };
    const now = deps.now();
    const pending = pendingConfirmations.get(customer.id);
    if (!pending) return { handled: false };

    if (now - pending.createdAt > PENDING_TTL_MS) {
        pendingConfirmations.delete(customer.id);
        return { handled: false };
    }

    const clean = String(text || '').trim();
    if (!clean) return { handled: false };

    if (CANCEL_RE.test(clean)) {
        pendingConfirmations.delete(customer.id);
        const label = pending.type === 'wifi' ? 'perubahan pengaturan WiFi' : 'restart modem';
        return {
            handled: true,
            reply: `Baik Kak ${firstName(customer)}, permintaan ${label} sudah kami batalkan ya. Jika ada hal lain yang ingin dibantu, silakan kabari kami.`
        };
    }

    if (AFFIRM_RE.test(clean)) {
        pendingConfirmations.delete(customer.id);
        if (pending.type === 'wifi') {
            const res = await executeWifiChange(customer, pending, clean);
            if (!res.ok && (res.code === 'MODEM_UNLINKED' || res.code === 'ACS_NOT_READY' || res.code === 'ACS_ACTION_FAILED')) {
                const ticket = getEscalation().createWifiTicket ? getEscalation().createWifiTicket({ customer, now }) : null;
                const extra = ticket ? `\n\n${ticket.sentence}` : '';
                return { handled: true, reply: `${res.message}${extra}`.trim() };
            }
            return { handled: true, reply: res.message };
        }
        if (pending.type === 'reboot') {
            const res = await executeDeviceReboot(customer, diagnosis, clean, { isUrgent: false });
            return { handled: true, reply: res.message };
        }
    }

    // Jika pelanggan mengirim kalimat baru (mis. meralat nama WiFi/password atau bertanya hal lain), biarkan diproses AI
    return { handled: false };
}

/**
 * Proses balasan LLM yang memuat marker [[WIFI-SET:...]] atau [[REBOOT-ONU]] / [[REBOOT-URGENT]].
 * Memastikan:
 *   - Semua marker internal dihapus bersih dari teks pelanggan.
 *   - Ganti WiFi selalu divalidasi dulu & meminta konfirmasi 1x ("YA").
 *   - Reboot langsung dieksekusi bila URGENT, atau meminta konfirmasi 1x ("YA") bila TIDAK URGENT.
 */
async function processAiReply({ reply, customer, diagnosis = null, lastMessage = '' }) {
    const { cleanText, wifi, reboot } = extractDeviceIntent(reply);
    if (!wifi && !reboot) {
        return { text: cleanText, actionExecuted: null };
    }

    if (!customer || !customer.id) {
        return { text: cleanText, actionExecuted: null };
    }

    const cfg = getNocConfig();
    const now = deps.now();
    const nama = firstName(customer);

    // 1. Penanganan Ganti Nama / Password WiFi via ACS Lite (Selalu konfirmasi 1x karena non-urgent)
    if (wifi) {
        if (cfg.enabled && !cfg.actions.allow_acslite_wifi_change) {
            return { text: cleanText, actionExecuted: null };
        }

        const valid = validateWifiInput(wifi);
        if (!valid.ok) {
            pendingConfirmations.delete(customer.id);
            return { text: valid.reason, actionExecuted: 'wifi_invalid' };
        }

        const acsCfg = getAcsConfig();
        const acsDev = (acsCfg && acsCfg.ready) ? await resolveAcsDevice(customer) : null;
        if (!acsDev || !acsDev.sn) {
            pendingConfirmations.delete(customer.id);
            const ticket = getEscalation().createWifiTicket ? getEscalation().createWifiTicket({ customer, now }) : null;
            const fallbackMsg = ticket
                ? `Mohon maaf Kak ${nama}, modem di rumah belum tertaut otomatis ke server pengaturan WiFi jarak jauh.\n\n${ticket.sentence}`
                : `Mohon maaf Kak ${nama}, modem di rumah belum tertaut otomatis ke server pengaturan WiFi jarak jauh. Permintaan Kakak segera kami teruskan ke tim teknis untuk dibantu ya.`;
            return { text: fallbackMsg, actionExecuted: 'wifi_fallback_ticket' };
        }

        pendingConfirmations.set(customer.id, {
            type: 'wifi',
            sn: acsDev.sn,
            ssid: valid.ssid,
            password: valid.password,
            createdAt: now
        });

        const summaryParts = [];
        if (valid.ssid) summaryParts.push(`• Nama WiFi baru: *${valid.ssid}*`);
        if (valid.password) summaryParts.push(`• Password WiFi baru: *${valid.password.slice(0, 2)}${'*'.repeat(Math.max(4, valid.password.length - 3))}${valid.password.slice(-1)}* (${valid.password.length} karakter)`);

        const confirmText = `Konfirmasi sekali lagi ya Kak ${nama}, berikut perubahan WiFi yang akan diterapkan ke modem:\n${summaryParts.join('\n')}\n\nPerangkat yang sedang tersambung ke WiFi akan terputus sebentar untuk masuk ulang. Balas *YA* untuk langsung memproses sekarang (atau *BATAL* jika tidak jadi).`;
        return { text: confirmText, actionExecuted: 'wifi_pending_confirm' };
    }

    // 2. Penanganan Restart / Reboot Perangkat (Utama via OLT -> Fallback ACS Lite)
    if (reboot) {
        if (cfg.enabled && !cfg.actions.allow_remote_onu_reboot) {
            return { text: cleanText, actionExecuted: null };
        }

        const elig = checkRebootEligibility(customer, diagnosis, cfg, now);
        if (!elig.ok) {
            pendingConfirmations.delete(customer.id);
            return { text: elig.message || cleanText, actionExecuted: `reboot_blocked_${elig.code}` };
        }

        // Cek terlebih dahulu apakah ONU sedang mati listrik / LOS di OLT supaya tidak minta konfirmasi sia-sia
        const oltTarget = await resolveOltOnu(customer);
        if (oltTarget && oltTarget.onu && oltTarget.onu.status && !isUpStatus(oltTarget.onu.status)) {
            const dr = String(oltTarget.onu.down_reason || '').toLowerCase();
            if (dr === 'power_down' || dr === 'los') {
                const blockedRes = await executeDeviceReboot(customer, diagnosis, lastMessage, { isUrgent: true });
                return { text: blockedRes.message, actionExecuted: `reboot_blocked_${blockedRes.code}` };
            }
        }

        const urgent = isUrgentReboot({
            diagnosis,
            userText: lastMessage,
            markerUrgent: reboot.markerUrgent,
            cfg
        });

        if (urgent) {
            pendingConfirmations.delete(customer.id);
            const execRes = await executeDeviceReboot(customer, diagnosis, lastMessage, { isUrgent: true });
            return { text: execRes.message, actionExecuted: execRes.ok ? `reboot_urgent_${execRes.via}` : `reboot_failed_${execRes.code}` };
        }

        // Kondisi TIDAK URGENT (koneksi masih normal): minta konfirmasi 1x dulu
        pendingConfirmations.set(customer.id, {
            type: 'reboot',
            createdAt: now
        });

        const confirmRebootText = `Konfirmasi dulu ya Kak ${nama}, saat ini koneksi modem terpantau masih aktif. Jika kami restart dari server pusat, WiFi di rumah akan terputus sekitar *1–3 menit* selama modem menyala ulang.\n\nBalas *YA* jika Kakak yakin ingin kami restart sekarang (atau *BATAL* jika tidak jadi).`;
        return { text: confirmRebootText, actionExecuted: 'reboot_pending_confirm' };
    }

    return { text: cleanText, actionExecuted: null };
}

function reset() {
    pendingConfirmations.clear();
    rebootCooldowns.clear();
}

module.exports = {
    deps,
    stripMarkers,
    redactWifiPasswordInLog,
    extractDeviceIntent,
    validateWifiInput,
    resolveAcsDevice,
    resolveOltOnu,
    isUrgentReboot,
    executeWifiChange,
    executeDeviceReboot,
    handlePendingConfirmation,
    processAiReply,
    pendingConfirmations,
    rebootCooldowns,
    reset
};
