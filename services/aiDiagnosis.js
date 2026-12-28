/**
 * Diagnosis jaringan pelanggan untuk asisten AI. Semua pengecekan HANYA membaca (MikroTik print, data ACS,
 * database). Kesimpulan dibuat dengan aturan pasti, bukan ditebak AI, lalu diberikan ke AI sebagai
 * data otoritatif. Tidak ada kata sandi atau data pelanggan lain yang ikut.
 */
const logger = require('../config/logger');
const { getSetting } = require('../config/settingsManager');

const deps = {};
const NETWORK_INTENT = /(internet|inet|wifi|wi-fi|lambat|lemot|lelet|mati|putus|down|offline|los\b|merah|gangguan|error|ngelag|lag|ping|buffering|loading|muter|patah|hilang\s*timbul|rto\b|dc\b|disconnect|trouble|trabel|mainten|bengong|macet|jelek|parah|tidak bisa|ga bisa|gak bisa|nggak bisa|ga jalan|gak jalan|nggak jalan|susah\s*(buka|konek|nyambung)|koneksi|sinyal|modem|router|onu|buka|redaman|indikator|kedip|perangkat|device|ssid)/i;

const needsNetworkCheck = (text) => NETWORK_INTENT.test(String(text || ''));

const withTimeout = (promise, ms) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

function formatBps(bps) {
    const n = Number(bps) || 0;
    if (n >= 1000000) return `${(n / 1000000).toFixed(2)} Mbps`;
    if (n >= 1000) return `${Math.round(n / 1000)} Kbps`;
    return `${Math.round(n)} bps`;
}

function parsePackageMbps(text) {
    const m = String(text || '').match(/(\d+(?:[.,]\d+)?)\s*m(?:bps|b)?\b/i);
    if (!m) return null;
    const v = Number(m[1].replace(',', '.'));
    return Number.isFinite(v) && v > 0 ? v : null;
}

async function checkStaticIpOnRouter(conn, router, staticIp, customer) {
    let queueRow = null;
    try {
        const qExact = await withTimeout(
            conn.write('/queue/simple/print', [`?target=${staticIp}/32`, '=.proplist=name,target,rate,max-limit,disabled']),
            2500
        );
        queueRow = (qExact && qExact[0]) || null;
    } catch (_) {}

    let isOnline = false;
    let latency = '';
    try {
        const pingRes = await withTimeout(
            conn.write('/ping', [`=address=${staticIp}`, '=count=2']),
            3000
        );
        if (Array.isArray(pingRes)) {
            const replied = pingRes.find((p) => Number(p.received || 0) > 0 || (p.time && !p.status));
            if (replied) {
                isOnline = true;
                latency = replied.time || replied['avg-rtt'] || '';
            }
        }
    } catch (_) {
        try {
            const arpRes = await withTimeout(conn.write('/ip/arp/print', [`?address=${staticIp}`]), 2000);
            if (arpRes && arpRes[0] && arpRes[0].complete === 'true') isOnline = true;
        } catch (_) {}
    }

    let traffic = null;
    if (queueRow && queueRow.rate) {
        const [ulBps, dlBps] = String(queueRow.rate).split('/').map((n) => parseInt(n, 10) || 0);
        traffic = {
            interface: queueRow.name || `queue:${staticIp}`,
            download: formatBps(dlBps),
            upload: formatBps(ulBps),
            download_mbps: Math.round((dlBps / 1000000) * 100) / 100,
            upload_mbps: Math.round((ulBps / 1000000) * 100) / 100
        };
        if (ulBps > 0 || dlBps > 0) isOnline = true;
    }

    if (queueRow || isOnline) {
        return {
            tersedia: true,
            tipe: 'static_ip',
            online: isOnline,
            ip: staticIp,
            uptime: latency ? `ping ${latency}` : '',
            router: router.name,
            profil: (queueRow && queueRow['max-limit']) || customer.package_name || '',
            nonaktif: Boolean(queueRow && queueRow.disabled === 'true'),
            traffic
        };
    }
    return null;
}

/** Status sesi PPPoE dan/atau Static IP (Simple Queue + Ping/ARP) + traffic live di MikroTik (read-only). */
async function pppoeStatus(customer) {
    const username = String(customer.pppoe_username || '').trim();
    const staticIp = String(customer.static_ip || customer.assigned_ip || '').trim().split('/')[0].trim();
    const hasStaticIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(staticIp);

    if (!username && !hasStaticIp) {
        return { tersedia: false, alasan: 'pelanggan belum memiliki username PPPoE maupun IP statis' };
    }
    if (!hasStaticIp && getSetting('user_auth_mode', 'mikrotik') === 'radius') {
        return { tersedia: false, alasan: 'autentikasi memakai RADIUS' };
    }

    const { dbAll } = require('./dbService');
    const { getMikrotikConnection } = require('../config/mikrotik');
    const routers = customer.router_id
        ? await dbAll('SELECT * FROM routers WHERE id = ? AND is_active = 1', [customer.router_id])
        : await dbAll('SELECT * FROM routers WHERE is_active = 1');
    let reached = 0;

    // 1. Jika ada username PPPoE, cek PPPoE dulu (dan perkaya traffic dari Simple Queue static_ip bila ada)
    let pppoeSecretFallback = null;
    if (username && getSetting('user_auth_mode', 'mikrotik') !== 'radius') {
        for (const router of routers) {
            try {
                const conn = await getMikrotikConnection(router);
                if (!conn) continue;
                reached += 1;
                const active = (await conn.write('/ppp/active/print', [`?name=${username}`]))[0];
                const secret = (await conn.write('/ppp/secret/print', [`?name=${username}`]))[0];
                if (active) {
                    let traffic = null;
                    try {
                        const ifaceName = active.interface || `<pppoe-${username}>`;
                        const tRes = await withTimeout(
                            conn.write('/interface/monitor-traffic', [`=interface=${ifaceName}`, '=once=']),
                            2500
                        );
                        if (tRes && tRes[0]) {
                            const dlBps = parseInt(tRes[0]['tx-bits-per-second'] || 0, 10) || 0;
                            const ulBps = parseInt(tRes[0]['rx-bits-per-second'] || 0, 10) || 0;
                            traffic = {
                                interface: ifaceName,
                                download: formatBps(dlBps),
                                upload: formatBps(ulBps),
                                download_mbps: Math.round((dlBps / 1000000) * 100) / 100,
                                upload_mbps: Math.round((ulBps / 1000000) * 100) / 100
                            };
                        }
                    } catch (_) {}

                    // Jika mode hybrid (PPPoE + Static IP untuk queue traffic), fallback ke Simple Queue bila traffic PPPoE kosong/0
                    if (hasStaticIp && (!traffic || (traffic.download_mbps === 0 && traffic.upload_mbps === 0))) {
                        const staticCheck = await checkStaticIpOnRouter(conn, router, staticIp, customer);
                        if (staticCheck && staticCheck.traffic) traffic = staticCheck.traffic;
                    }

                    return {
                        tersedia: true,
                        tipe: hasStaticIp ? 'pppoe+static_ip' : 'pppoe',
                        online: true,
                        ip: active.address || staticIp || '',
                        uptime: active.uptime || '',
                        router: router.name,
                        profil: secret?.profile || '',
                        nonaktif: secret?.disabled === 'true',
                        traffic
                    };
                }
                if (secret && !pppoeSecretFallback) {
                    pppoeSecretFallback = { tersedia: true, tipe: 'pppoe', online: false, router: router.name, profil: secret.profile || '', nonaktif: secret.disabled === 'true', traffic: null };
                }
            } catch (error) {
                logger.warn(`[AI-DIAG] router ${router.name}: ${error.message}`);
            }
        }
    }

    // 2. Jika punya static_ip (murni Static IP atau hybrid di mana PPPoE hanya identitas / tidak aktif), cek Simple Queue + Ping/ARP
    if (hasStaticIp) {
        for (const router of routers) {
            try {
                const conn = await getMikrotikConnection(router);
                if (!conn) continue;
                reached += 1;
                const staticRes = await checkStaticIpOnRouter(conn, router, staticIp, customer);
                if (staticRes) return staticRes;
            } catch (error) {
                logger.warn(`[AI-DIAG] static_ip router ${router.name}: ${error.message}`);
            }
        }
        if (pppoeSecretFallback) return pppoeSecretFallback;
        return reached
            ? { tersedia: true, tipe: 'static_ip', online: false, ip: staticIp, router: null, profil: customer.package_name || '', nonaktif: false, traffic: null }
            : { tersedia: false, alasan: 'router tidak dapat dihubungi' };
    }

    if (pppoeSecretFallback) return pppoeSecretFallback;

    return reached
        ? { tersedia: true, online: false, router: null, profil: '', nonaktif: false, catatan: 'akun tidak ditemukan di router' }
        : { tersedia: false, alasan: 'router tidak dapat dihubungi' };
}

async function modemData(customer) {
    try {
        const info = (await require('./customerModemInfo').loadModemInfo([customer])).get(customer.id);
        if (!info) return null;
        const rx = Number(String(info.rx ?? '').replace(',', '.'));
        return { merk: info.merk || '', model: info.model || '', ssid: info.ssid || '', redaman_dbm: Number.isFinite(rx) && info.rx !== '' ? rx : null, terakhir_online_acs: info.lastInform || '',
            sn: info.sn || '', mac: info.mac || '', firmware: info.firmware || '', online: info.online, ip_wan: info.wanIp || '', perangkat_terhubung: info.clients,
            suhu_c: info.temp, uptime: info.uptime || '', hilang_dari_acs: !!info.missing, data_acs_diperbarui: info.syncedAt || '' };
    } catch (_) {
        return null;
    }
}

const rupiah = (n) => `Rp ${Math.round(Number(n) || 0).toLocaleString('id-ID')}`;

/** Aturan pasti -> { kesimpulan: [...], langkah: [...] } */
function conclude({ customer, tagihanBelumLunas = [], mikrotik = null, modem = null, upstream = null }) {
    const kesimpulan = [];
    const langkah = [];
    const status = String(customer.status || '').toLowerCase();
    const isolirProfile = String(getSetting('isolir_profile', 'isolir')).toLowerCase();
    const diIsolir = status === 'suspended' || (mikrotik?.tersedia && String(mikrotik.profil || '').toLowerCase().startsWith(isolirProfile));
    const total = tagihanBelumLunas.reduce((sum, i) => sum + (Number(i.amount) || 0), 0);

    if (status === 'inactive') {
        kesimpulan.push('Akun pelanggan berstatus NONAKTIF.');
        langkah.push('Sampaikan bahwa permintaan pengaktifan kembali akan kami teruskan ke tim dan dikabari di chat ini. Jangan menyuruh pelanggan menghubungi admin (percakapan ini sudah dengan admin).');
        return { kesimpulan, langkah };
    }
    if (diIsolir) {
        kesimpulan.push(`Layanan sedang DIISOLIR${tagihanBelumLunas.length ? ` karena ada ${tagihanBelumLunas.length} tagihan belum lunas (total ${rupiah(total)})` : ''}.`);
        langkah.push('Pelanggan perlu melunasi tagihan; setelah pembayaran terkonfirmasi, layanan dibuka otomatis.');
        langkah.push('Jangan sarankan restart modem karena penyebabnya tagihan, bukan perangkat.');
        return { kesimpulan, langkah };
    }
    if (upstream?.aktif) {
        if (upstream.jenis === 'down') {
            kesimpulan.push('Sedang ada GANGGUAN DARI PUSAT (jaringan utama Metro dan jalur cadangan sedang down): internet belum dapat digunakan. Tim sedang menangani.');
            langkah.push('Sampaikan dengan sopan bahwa saat ini sedang ada gangguan dari pusat sehingga internet belum dapat digunakan dan tim sedang menangani; JANGAN menyuruh cabut-colok adaptor, tidak perlu restart modem atau membuat laporan baru.');
            return { kesimpulan, langkah };
        }
        if (upstream.jenis === 'intermittent') {
            kesimpulan.push('Barusan terdeteksi GANGGUAN PUTUS-NYAMBUNG / INTERMITTENT DARI PUSAT pada jaringan utama Metro yang sempat beralih ke jalur cadangan (backup) dan saat ini sedang dalam proses stabilisasi.');
            langkah.push('Sampaikan dengan sopan bahwa sistem kami baru saja mendeteksi gangguan putus-nyambung sesaat (intermittent) dari jalur pusat Metro dan tim sedang memantau stabilisasinya. Tegaskan bahwa masalah berasal dari jalur pusat (bukan dari modem pelanggan), sehingga JANGAN menyuruh cabut-colok adaptor, tidak perlu restart modem atau membuat laporan baru.');
            return { kesimpulan, langkah };
        }
        const rx = modem?.redaman_dbm;
        const hasPhysicalOpticalFault = Boolean(
            mikrotik?.tersedia && !mikrotik.online && !mikrotik.nonaktif
            && rx !== null && rx !== undefined && rx <= -27
        );
        kesimpulan.push('Sedang ada GANGGUAN DARI PUSAT pada jaringan utama Metro; saat ini layanan otomatis dialihkan ke jalur cadangan (backup) sehingga kecepatan internet melambat atau kurang stabil dari biasanya karena kapasitas jalur backup terbatas.');
        if (!hasPhysicalOpticalFault) {
            langkah.push('Sampaikan dengan sopan dan jelas bahwa saat ini sedang ada gangguan dari pusat (jaringan utama Metro) dan koneksi otomatis menggunakan jalur cadangan/backup sehingga kecepatan sementara melambat atau kurang stabil. Tegaskan ini bukan masalah di modem pelanggan: JANGAN menyuruh cabut-colok adaptor, tidak perlu restart modem atau membuat laporan baru.');
            return { kesimpulan, langkah };
        }
    }
    if (mikrotik?.tersedia) {
        if (mikrotik.nonaktif) {
            kesimpulan.push('Akun PPPoE pelanggan dinonaktifkan di router.');
            langkah.push('Sampaikan bahwa akun sedang dinonaktifkan dan akan kami teruskan ke tim untuk dicek, dikabari di chat ini. Jangan menyuruh pelanggan menghubungi admin.');
        } else if (mikrotik.online) {
            const tInfo = mikrotik.traffic
                ? ` | Traffic saat ini: Download ${mikrotik.traffic.download}, Upload ${mikrotik.traffic.upload}`
                : '';
            kesimpulan.push(`Koneksi PPPoE pelanggan AKTIF (online${mikrotik.uptime ? `, sudah tersambung ${mikrotik.uptime}` : ''}${tInfo}). Jalur dari sisi kami normal.`);
            const pkgMbps = parsePackageMbps(customer.package_name || customer.package || mikrotik.profil);
            if (mikrotik.traffic && pkgMbps && mikrotik.traffic.download_mbps >= pkgMbps * 0.75) {
                kesimpulan.push(`Pemakaian bandwidth saat ini tinggi (${mikrotik.traffic.download} dari kapasitas paket ~${pkgMbps} Mbps), sehingga wajar jika terasa lambat saat dipakai bersamaan.`);
                langkah.push('Informasikan bahwa bandwidth sedang terpakai penuh/tinggi (kemungkinan ada perangkat yang sedang download/streaming/update). Sarankan cek perangkat yang terhubung ke WiFi atau kurangi pemakaian berat bersamaan.');
            }
            langkah.push('Kemungkinan masalah di WiFi atau perangkat pelanggan: minta restart modem (cabut adaptor 10 detik), cek apakah semua perangkat atau hanya satu, dan dekatkan perangkat ke modem.');
            langkah.push('Bila hanya situs/aplikasi tertentu yang lambat, minta sebutkan situs/aplikasinya.');
        } else {
            kesimpulan.push('Koneksi PPPoE pelanggan OFFLINE (tidak tersambung ke router).');
        }
    } else if (mikrotik) {
        kesimpulan.push(`Status koneksi tidak dapat dicek otomatis (${mikrotik.alasan}).`);
    }
    if (mikrotik?.tersedia && !mikrotik.online && !mikrotik.nonaktif) {
        const rx = modem?.redaman_dbm;
        if (rx !== null && rx !== undefined && rx <= -27) {
            kesimpulan.push(`Redaman optik sangat tinggi (${rx} dBm): indikasi kabel fiber atau konektor bermasalah.`);
            langkah.push('Minta pelanggan memeriksa kabel fiber (tidak tertekuk/putus) dan lampu LOS pada modem, lalu restart modem. Jangan langsung menawarkan kunjungan; bila sudah dicoba dan tetap offline, akhiri balasan dengan penanda [[TIKET]] (jangan menulis sendiri tawaran kunjungan atau jadwal; sistem yang menambahkan kalimat tindak lanjutnya).');
        } else if (rx !== null && rx !== undefined) {
            kesimpulan.push(`Redaman optik masih wajar (${rx} dBm) tetapi akun offline: modem/ONU kemungkinan mati atau perlu restart.`);
            langkah.push('Minta pelanggan menyebut LABEL lampu modem yang menyala (Power, PON/LINK, LOS, Internet) dan apakah ada yang merah atau berkedip; jangan menyimpulkan dari warna saja. Jika lampu normal, minta cabut adaptor 10 detik lalu pasang kembali dan tunggu 2-3 menit. Jangan langsung menawarkan kunjungan; bila sudah dicoba dan tetap offline, akhiri balasan dengan penanda [[TIKET]] (jangan menulis sendiri tawaran kunjungan atau jadwal; sistem yang menambahkan kalimat tindak lanjutnya) atau bila LOS merah menyala terus.');
        } else {
            langkah.push('Minta pelanggan menyebut LABEL lampu modem yang menyala (Power, PON/LINK, LOS, Internet), lalu restart modem (cabut adaptor 10 detik) dan cek kabel serta adaptor. Jangan langsung menawarkan kunjungan; bila sudah dicoba dan tetap offline, akhiri balasan dengan penanda [[TIKET]] (jangan menulis sendiri tawaran kunjungan atau jadwal; sistem yang menambahkan kalimat tindak lanjutnya).');
        }
    }
    if (mikrotik?.tersedia && mikrotik.online && modem?.redaman_dbm !== null && modem?.redaman_dbm !== undefined && modem.redaman_dbm <= -25) {
        kesimpulan.push(`Redaman optik agak tinggi (${modem.redaman_dbm} dBm): bisa membuat koneksi tidak stabil.`);
        langkah.push('Jika masalah berulang, katakan akan kami catat untuk pengecekan fiber oleh tim.');
    }
    // Fallback diagnosis langsung dari ACS Lite apabila MikroTik tidak tersedia atau ada anomali perangkat di ACS Lite
    if (modem) {
        if (!mikrotik?.tersedia) {
            if (modem.online === false) {
                kesimpulan.push(`Status modem di ACS Lite: OFFLINE${modem.terakhir_online_acs ? ` (terakhir aktif: ${modem.terakhir_online_acs})` : ''}.`);
                if (modem.redaman_dbm !== null && modem.redaman_dbm !== undefined && modem.redaman_dbm <= -27) {
                    kesimpulan.push(`Redaman optik sangat tinggi (${modem.redaman_dbm} dBm): indikasi kabel fiber atau konektor bermasalah.`);
                    langkah.push('Minta pelanggan memeriksa kabel fiber (tidak tertekuk/putus) dan lampu LOS pada modem, lalu restart modem. Bila tetap offline, akhiri balasan dengan penanda [[TIKET]].');
                } else {
                    langkah.push('Minta pelanggan menyebut LABEL lampu modem yang menyala (Power, PON/LINK, LOS, Internet), lalu cabut adaptor 10 detik dan pasang kembali. Bila tetap offline, akhiri balasan dengan penanda [[TIKET]].');
                }
            } else if (modem.online === true) {
                kesimpulan.push(`Modem terdeteksi ONLINE di ACS Lite${modem.redaman_dbm !== null && modem.redaman_dbm !== undefined ? ` (redaman ${modem.redaman_dbm} dBm)` : ''}${modem.perangkat_terhubung !== null && modem.perangkat_terhubung !== undefined ? `, ${modem.perangkat_terhubung} perangkat terhubung` : ''}.`);
                if (modem.redaman_dbm !== null && modem.redaman_dbm !== undefined && modem.redaman_dbm <= -25) {
                    kesimpulan.push(`Redaman optik agak tinggi (${modem.redaman_dbm} dBm): bisa membuat koneksi tidak stabil.`);
                }
                langkah.push('Kemungkinan masalah di WiFi atau perangkat pelanggan: minta restart modem (cabut adaptor 10 detik) dan cek apakah semua perangkat atau hanya satu yang terkendala.');
            }
        }
        if (typeof modem.perangkat_terhubung === 'number' && modem.perangkat_terhubung >= 12) {
            kesimpulan.push(`Tercatat ${modem.perangkat_terhubung} perangkat sedang terhubung ke WiFi modem (bisa menyebabkan bandwidth terbagi/terasa lambat).`);
            langkah.push('Informasikan jumlah perangkat yang terhubung ke WiFi dan sarankan cek atau ganti password WiFi lewat portal pelanggan bila ada perangkat tak dikenal.');
        }
        if (typeof modem.suhu_c === 'number' && modem.suhu_c >= 70) {
            kesimpulan.push(`Suhu modem cukup tinggi (${modem.suhu_c}°C).`);
            langkah.push('Sarankan meletakkan modem di tempat terbuka berventilasi baik dan matikan sejenak 1-2 menit agar dingin.');
        }
    }
    if (!kesimpulan.length) {
        kesimpulan.push('Tidak ada data diagnosis otomatis untuk pelanggan ini.');
        langkah.push('Tanyakan detail keluhan (sejak kapan, semua perangkat atau satu, label lampu modem). Bila perlu keputusan manusia, katakan akan kami teruskan ke tim dan dikabari di chat ini; jangan menyuruh pelanggan menghubungi admin.');
    }
    return { kesimpulan, langkah };
}

function upstreamNotice() {
    try {
        const alert = require('./upstreamAlert').config();
        return alert.active ? { aktif: true, jenis: alert.reason === 'down' ? 'down' : 'backup', sejak: alert.since, sumber: 'upstream_alert' } : { aktif: false };
    } catch (_) {
        return { aktif: false };
    }
}

/**
 * Analisis daftar route MikroTik (tabel main, dst 0.0.0.0/0, tidak disabled) untuk mendeteksi
 * apakah jalur utama (mis. Metro iForte) sedang down dan trafik dialihkan ke jalur backup.
 * Mendukung pencocokan interface eksplisit (`options.metroInterface`, `options.backupInterfaces`),
 * `primaryGateway`, maupun auto-detect berdasarkan distance.
 */
function analyzeMainDefaultRoutes(routes, primaryGateway = '', options = {}) {
    const mainDefaults = (Array.isArray(routes) ? routes : []).filter(
        (r) => r['dst-address'] === '0.0.0.0/0' && (r['routing-table'] || 'main') === 'main' && r.disabled !== 'true'
    );
    const activeRoutes = mainDefaults.filter((r) => r.active === 'true');
    const gwOf = (r) => String(r['immediate-gw'] || r.gateway || '');
    const ifaceOf = (r) => {
        for (const raw of [r['immediate-gw'], r.gateway]) {
            const s = String(raw || '').trim();
            if (!s) continue;
            if (s.includes('%')) return s.split('%').slice(1).join('%').trim();
            if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(s)) return s;
        }
        return '';
    };
    const matchIface = (r, name) => {
        const target = String(name || '').trim().toLowerCase();
        if (!target) return false;
        const iface = ifaceOf(r).toLowerCase();
        if (iface && iface === target) return true;
        return gwOf(r).toLowerCase().includes(`%${target}`) || String(r.gateway || '').toLowerCase() === target;
    };

    const metroIface = String(options.metroInterface || '').trim();
    const backupIfaces = Array.isArray(options.backupInterfaces)
        ? options.backupInterfaces.map((s) => String(s || '').trim()).filter(Boolean)
        : [];

    if (metroIface) {
        if (!activeRoutes.length) {
            return { aktif: true, jenis: 'down', sumber: 'mikrotik_route', jalur_utama: metroIface, gateway_aktif: '' };
        }
        const metroActive = activeRoutes.some((r) => matchIface(r, metroIface));
        if (metroActive) return { aktif: false };
        const matchedBackups = backupIfaces.length
            ? activeRoutes.filter((r) => backupIfaces.some((b) => matchIface(r, b)))
            : [];
        const activeLabel = (matchedBackups.length ? matchedBackups : activeRoutes)
            .map((r) => ifaceOf(r) || gwOf(r))
            .filter(Boolean)
            .join(', ');
        return {
            aktif: true,
            jenis: 'backup',
            sumber: 'mikrotik_route',
            jalur_utama: metroIface,
            gateway_aktif: activeLabel || activeRoutes.map(gwOf).join(', ')
        };
    }

    const primaryGw = String(primaryGateway || '').trim().split('%')[0];
    if (primaryGw) {
        if (!activeRoutes.length) {
            return { aktif: true, jenis: 'down', sumber: 'mikrotik_route', gateway_aktif: '' };
        }
        const primaryUp = activeRoutes.some(
            (r) => gwOf(r).split('%')[0] === primaryGw || String(r.gateway || '').split('%')[0] === primaryGw
        );
        return primaryUp
            ? { aktif: false }
            : { aktif: true, jenis: 'backup', sumber: 'mikrotik_route', gateway_aktif: activeRoutes.map(gwOf).join(', ') };
    }

    if (!mainDefaults.length) return { aktif: false };
    const distances = mainDefaults.map((r) => {
        const d = Number(r.distance);
        return Number.isFinite(d) ? d : 1;
    });
    const minDistance = Math.min(...distances);
    const primaryCandidates = mainDefaults.filter((r) => (Number.isFinite(Number(r.distance)) ? Number(r.distance) : 1) === minDistance);
    const backupCandidates = mainDefaults.filter((r) => (Number.isFinite(Number(r.distance)) ? Number(r.distance) : 1) > minDistance);
    const hasPrimaryMarker = primaryCandidates.some((r) => /metro|iforte|utama|primary|recursive/i.test(String(r.comment || '')));

    if (!backupCandidates.length && !hasPrimaryMarker) return { aktif: false };

    const primaryLabel = primaryCandidates.map((r) => String(r.comment || '').trim() || gwOf(r)).filter(Boolean).join(', ');
    if (!activeRoutes.length) {
        return { aktif: true, jenis: 'down', sumber: 'mikrotik_route', jalur_utama: primaryLabel, gateway_aktif: '' };
    }
    const primaryActive = primaryCandidates.some((r) => r.active === 'true');
    if (!primaryActive) {
        return { aktif: true, jenis: 'backup', sumber: 'mikrotik_route', jalur_utama: primaryLabel, gateway_aktif: activeRoutes.map(gwOf).join(', ') };
    }
    return { aktif: false };
}

const UPSTREAM_CACHE_TTL_MS = 10 * 1000;
const RECENT_METRO_RECOVER_MS = 3 * 60 * 1000; // 3 menit pasca-pulih dari failover
const RECENT_METRO_ANOMALY_MS = 90 * 1000;     // 90 detik sejak 1x probe gagal (intermittent flapping)
let upstreamCache = { checkedAt: 0, value: null };

function recentMetroFlapNotice(mm, metroCfg, now = Date.now()) {
    if (!mm) return null;
    const recentRecover = mm.lastRecoveredAt && (now - mm.lastRecoveredAt < RECENT_METRO_RECOVER_MS);
    const recentAnomaly = mm.lastAnomalyAt && (now - mm.lastAnomalyAt < RECENT_METRO_ANOMALY_MS);
    if (!recentRecover && !recentAnomaly) return null;
    return {
        aktif: true,
        jenis: 'intermittent',
        sumber: 'metro_monitor_recent',
        router: mm.router || '',
        jalur_utama: mm.jalur_utama || metroCfg?.metro_interface || '',
        gateway_aktif: mm.lastGatewayAktif || mm.gateway_aktif || ''
    };
}

function fastUpstreamNotice() {
    const manual = upstreamNotice();
    if (manual.aktif) return manual;
    if (deps.checkUpstreamStatus) return manual;
    try {
        const metroMod = require('./metroMonitor');
        const metroCfg = metroMod.config();
        if (!metroCfg.enabled || !metroCfg.notify_ai_cs) return { aktif: false };
        const mm = metroMod.getState();
        const now = Date.now();
        const freshWindowMs = Math.max(60 * 1000, ((Number(metroCfg.poll_interval_sec) || 15) * 2 + 15) * 1000);
        if (mm && mm.checkedAt && (now - mm.checkedAt < freshWindowMs)) {
            if (mm.state === 'backup' || mm.state === 'down') {
                return {
                    aktif: true,
                    jenis: mm.state,
                    sumber: 'metro_monitor',
                    router: mm.router || '',
                    jalur_utama: mm.jalur_utama || '',
                    gateway_aktif: mm.gateway_aktif || ''
                };
            }
            const flap = recentMetroFlapNotice(mm, metroCfg, now);
            if (flap) return flap;
        }
    } catch (_) {}
    return { aktif: false };
}

/** Pantau status jalur utama (Metro) vs backup langsung dari MikroTik (read-only). */
async function checkUpstreamStatus(customer = null) {
    const manual = upstreamNotice();
    if (manual.aktif) return manual;

    let metroCfg = null;
    let mm = null;
    const now = Date.now();
    try {
        const metroMod = require('./metroMonitor');
        metroCfg = metroMod.config();
        if (!metroCfg.enabled || !metroCfg.notify_ai_cs) {
            return { aktif: false };
        }
        mm = metroMod.getState();
        const freshWindowMs = Math.max(60 * 1000, ((Number(metroCfg.poll_interval_sec) || 15) * 2 + 15) * 1000);
        if (mm && mm.checkedAt && (now - mm.checkedAt < freshWindowMs)) {
            if (mm.state === 'backup' || mm.state === 'down') {
                return {
                    aktif: true,
                    jenis: mm.state,
                    sumber: 'metro_monitor',
                    router: mm.router || '',
                    jalur_utama: mm.jalur_utama || '',
                    gateway_aktif: mm.gateway_aktif || ''
                };
            }
            // Hanya langsung percaya 'normal' tanpa live-check bila pengecekan sangat baru (<8 detik) DAN failStreak == 0.
            // Bila failStreak > 0 (sedang intermittent/menunggu cek ke-2) atau sudah >8 detik sejak tick terakhir,
            // lanjut verifikasi live /ip/route/print agar drop mendadak langsung tertangkap detik ini juga!
            if ((mm.failStreak || 0) === 0 && (now - mm.checkedAt < 8000)) {
                const flap = recentMetroFlapNotice(mm, metroCfg, now);
                if (flap) return flap;
                return { aktif: false };
            }
        }
    } catch (_) {}

    let alertCfg = {};
    try {
        const ua = require('./upstreamAlert');
        alertCfg = ua.config() || {};
        if (alertCfg.mode === 'auto' && ua.runtime?.checkedAt && (now - ua.runtime.checkedAt < 90 * 1000)) {
            if (ua.runtime.state === 'backup' || ua.runtime.state === 'down') {
                return { aktif: true, jenis: ua.runtime.state, sumber: 'upstream_alert_runtime', gateway_aktif: ua.runtime.gateway || '' };
            }
        }
    } catch (_) {}

    if (upstreamCache.value && (now - upstreamCache.checkedAt < UPSTREAM_CACHE_TTL_MS)) {
        if (!upstreamCache.value.aktif) {
            const flap = recentMetroFlapNotice(mm, metroCfg, now);
            if (flap) return flap;
        }
        return upstreamCache.value;
    }

    try {
        const { dbAll } = require('./dbService');
        const { getMikrotikConnection } = require('../config/mikrotik');
        // PENTING: Jangan memakai customer.router_id (bisa menunjuk ke router cabang seperti Maos),
        // karena jalur Metro Pusat berada di router utama!
        const targetRouterId = metroCfg?.router_id || alertCfg.routerId || null;
        let routers = targetRouterId
            ? await dbAll('SELECT * FROM routers WHERE id = ? AND is_active = 1', [targetRouterId])
            : await dbAll('SELECT * FROM routers WHERE is_active = 1 ORDER BY id ASC');
        if (!routers.length && targetRouterId) {
            routers = await dbAll('SELECT * FROM routers WHERE is_active = 1 ORDER BY id ASC');
        }

        const wantedMetro = String(metroCfg?.metro_interface || '').trim().toLowerCase();
        let result = { aktif: false };
        for (const router of routers) {
            try {
                const conn = await getMikrotikConnection(router);
                if (!conn) continue;
                const routes = await withTimeout(conn.write('/ip/route/print'), 3000);
                if (!targetRouterId && wantedMetro && Array.isArray(routes)) {
                    const hasMetroIface = routes.some((r) => {
                        const gw = String(r.gateway || '').toLowerCase();
                        const imm = String(r['immediate-gw'] || '').toLowerCase();
                        return gw.includes(wantedMetro) || imm.includes(wantedMetro);
                    });
                    if (!hasMetroIface) continue;
                }
                const checked = analyzeMainDefaultRoutes(routes, alertCfg.primaryGateway || '', {
                    metroInterface: metroCfg?.metro_interface || '',
                    backupInterfaces: metroCfg?.backup_interfaces || []
                });
                if (checked.aktif) {
                    result = { ...checked, router: router.name };
                    break;
                }
            } catch (error) {
                logger.warn(`[AI-DIAG] upstream route check ${router.name}: ${error.message}`);
            }
        }
        upstreamCache = { checkedAt: Date.now(), value: result };
        if (!result.aktif) {
            const flap = recentMetroFlapNotice(mm, metroCfg, Date.now());
            if (flap) return flap;
        }
        return result;
    } catch (error) {
        logger.warn(`[AI-DIAG] upstream check error: ${error.message}`);
        const flap = recentMetroFlapNotice(mm, metroCfg, Date.now());
        if (flap) return flap;
        return { aktif: false };
    }
}

/**
 * @param customer baris pelanggan (sudah berisi recent_invoices bila ada)
 * @param text     pesan pelanggan; cek MikroTik/ACS hanya dilakukan bila terkait koneksi
 */
async function diagnose(customer, text, history = []) {
    const unpaid = (customer.recent_invoices || []).filter((i) => ['unpaid', 'overdue'].includes(String(i.status).toLowerCase()));
    // lanjutan percakapan keluhan (mis. "ada 3 titik") tetap dicek langsung bila pesan sebelumnya soal koneksi
    const live = needsNetworkCheck(text) || (history || []).some((h) => h.role === 'user' && needsNetworkCheck(h.content));
    const [mikrotik, modem, liveUpstream] = live
        ? await Promise.all([
            withTimeout((deps.pppoeStatus || pppoeStatus)(customer), 6000).catch((e) => ({ tersedia: false, alasan: `pengecekan gagal (${e.message})` })),
            withTimeout((deps.modemData || modemData)(customer), 4000).catch(() => null),
            withTimeout((deps.checkUpstreamStatus || checkUpstreamStatus)(customer), 3500).catch(() => fastUpstreamNotice())])
        : [null, null, fastUpstreamNotice()];
    const upstream = liveUpstream || { aktif: false };
    let verdict = (live || upstream.aktif || String(customer.status).toLowerCase() !== 'active')
        ? conclude({ customer, tagihanBelumLunas: unpaid, mikrotik, modem, upstream }) : null;
    // Korelasi NOC 7-lapis (deterministik, hanya baca). Dilewati bila akun isolir/nonaktif atau NOC AI dimatikan;
    // kegagalannya tidak boleh menggagalkan diagnosis dasar.
    let noc = null;
    const blocked = verdict && (verdict.kesimpulan || []).some((k) => /DIISOLIR|NONAKTIF/.test(k));
    const hasPhysicalOpticalFault = Boolean(
        mikrotik?.tersedia && !mikrotik.online && !mikrotik.nonaktif
        && modem?.redaman_dbm !== null && modem?.redaman_dbm !== undefined && modem.redaman_dbm <= -27
    );
    if ((live || upstream.aktif) && !blocked && String(customer.status).toLowerCase() === 'active') {
        try {
            const correlation = require('./aiNocCorrelationService');
            noc = await withTimeout((deps.nocCorrelate || correlation.correlate)({ customer, mikrotik, modem, upstream }), 2500);
            if (noc && noc.verdict) {
                const isMetroVerdict = /^METRO_/.test(noc.verdict.code);
                if (!isMetroVerdict || !hasPhysicalOpticalFault) {
                    let reason = null;
                    if (noc.verdict.mass) {
                        try { const ask = require('./aiNocAdminAsk'); reason = await ask.reasonFor(ask.scopeKeyOf(noc.verdict, noc.topologi)); } catch (_) { reason = null; }
                    }
                    if (reason) noc.alasan_tim = reason;
                    verdict = require('./aiNocGuidance').apply(verdict, noc.verdict, require('./nocAiConfig').get(), reason);
                }
            }
        } catch (error) {
            require('../config/logger').warn(`[AI-NOC] korelasi dilewati: ${error.message}`);
            noc = null;
        }
    }
    const result = { dicek_langsung: live, mikrotik, modem, gangguan_jaringan: upstream, ...(verdict || {}) };
    if (noc && noc.verdict) { result.noc = require('./aiNocCorrelationService').forAi(noc).noc; if (noc.alasan_tim) result.noc.alasan_tim = noc.alasan_tim; }
    // hasil lengkap (termasuk topologi internal untuk tiket teknisi) TIDAK ikut ke LLM: properti tak-enumerable
    if (noc && noc.enabled) Object.defineProperty(result, '_noc', { value: noc, enumerable: false });
    return result;
}

/**
 * Balasan deterministik darurat bila seluruh API LLM eksternal (Claude/Gemini/OpenAI) sedang timeout
 * akibat gangguan internet/failover Metro, agar pelanggan tetap langsung mendapat jawaban akurat & sopan.
 */
function buildDeterministicFallbackReply(customer, diagnosis) {
    if (!diagnosis) return null;
    const firstName = String(customer?.name || '').trim().split(/\s+/)[0];
    const greet = firstName ? `Halo Kak ${firstName}, ` : 'Halo Kak, ';
    const up = diagnosis.gangguan_jaringan;
    const nocInfo = diagnosis.noc;
    const kesimpulanStr = (diagnosis.kesimpulan || []).join(' ');

    let autoNotifyNote = '';
    try {
        const cfg = require('./nocAiConfig').get();
        if (cfg.enabled && cfg.actions && cfg.actions.auto_recovery_notify) {
            autoNotifyNote = ' Begitu koneksi kembali normal dan stabil, kami akan mengabari Kakak secara otomatis di chat ini.';
        }
    } catch (_) {}

    if (/DIISOLIR/.test(kesimpulanStr)) {
        return `${greet}berdasarkan pengecekan sistem kami, layanan internet Kakak saat ini sedang terisolir karena terdapat tagihan yang belum terkonfirmasi lunas. Setelah pembayaran dilakukan, layanan akan aktif kembali secara otomatis (tidak perlu restart modem). Terima kasih 🙏`;
    }
    if (up && up.aktif) {
        if (up.jenis === 'down') {
            return `${greet}mohon maaf atas ketidaknyamanannya. Saat ini sistem kami mendeteksi sedang ada gangguan dari jaringan pusat sehingga layanan internet belum dapat digunakan untuk sementara waktu, dan tim teknis kami sedang menanganinya.\n\nKakak *tidak perlu cabut-colok atau restart modem* karena kendala berada di jalur pusat, bukan pada modem di rumah.${autoNotifyNote} Terima kasih atas pengertiannya 🙏`;
        }
        if (up.jenis === 'intermittent') {
            return `${greet}mohon maaf atas ketidaknyamanannya. Sistem kami baru saja mendeteksi gangguan putus-nyambung sesaat (*intermittent*) dari jalur utama pusat yang sempat dialihkan ke jalur cadangan, dan saat ini sedang dalam proses stabilisasi oleh tim kami.\n\nKakak *tidak perlu cabut-colok adaptor atau restart modem* karena perangkat di rumah Kakak normal.${autoNotifyNote} Terima kasih atas kesabarannya 🙏`;
        }
        return `${greet}mohon maaf atas ketidaknyamanannya. Saat ini sedang terjadi gangguan pada jalur utama pusat (Metro), sehingga koneksi otomatis dialihkan menggunakan jalur cadangan (*backup*). Selama mode cadangan aktif, kecepatan internet memang dapat terasa lebih lambat atau kurang stabil dari biasanya.\n\nKakak *tidak perlu cabut-colok adaptor atau restart modem* karena modem di rumah Kakak tidak bermasalah.${autoNotifyNote} Terima kasih atas pengertiannya 🙏`;
    }
    if (nocInfo && nocInfo.gangguan_massal && nocInfo.ringkasan) {
        const reasonTxt = nocInfo.alasan_tim ? `\n\nInformasi dari tim kami: ${nocInfo.alasan_tim}.` : '';
        return `${greet}mohon maaf atas ketidaknyamanannya. Sistem kami mendeteksi: ${nocInfo.ringkasan}${reasonTxt}\n\nKakak *tidak perlu restart/cabut-colok modem* karena tim kami sedang menanganinya.${autoNotifyNote} Terima kasih atas kesabarannya 🙏`;
    }
    if (diagnosis.dicek_langsung) {
        return `${greet}pesan Kakak sudah kami terima. Saat ini sistem kami sedang melakukan pengecekan jaringan untuk akun Kakak dan segera kami tindak lanjuti di chat ini. Mohon ditunggu sebentar ya Kak 🙏`;
    }
    return null;
}

/**
 * Riwayat chat (baris chatbot_logs, terbaru dulu) -> pesan berurutan lama ke baru untuk AI.
 * Pesan user yang sedang dijawab dibuang, hanya 30 menit terakhir, bergantian user/assistant.
 */
function buildHistory(rows, currentText, now = Date.now(), windowMs = 30 * 60 * 1000, limit = 6) {
    const list = [...(rows || [])];
    if (list[0] && list[0].sender === 'user' && String(list[0].message) === String(currentText)) list.shift();
    const recent = list.filter((r) => {
        const t = Date.parse(String(r.created_at || '').replace(' ', 'T') + 'Z');
        return Number.isFinite(t) && now - t <= windowMs && r.message;
    }).slice(0, limit).reverse();
    const out = [];
    for (const r of recent) {
        const role = (r.sender === 'bot' || r.sender === 'admin') ? 'assistant' : 'user';
        const text = r.sender === 'admin' ? `[Pesan Admin]: ${r.message}` : String(r.message);
        if (out.length && out[out.length - 1].role === role) out[out.length - 1].content += `\n${text}`;
        else out.push({ role, content: text });
    }
    while (out.length && out[0].role !== 'user') out.shift();
    if (out.length && out[out.length - 1].role === 'user') out.pop(); // akan diikuti pesan user terbaru
    return out;
}

function formatAgoLabel(diffMs) {
    const mins = Math.max(1, Math.round(diffMs / 60000));
    if (mins < 60) return `${mins} menit lalu`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `${hours} jam lalu`;
    return `${Math.round(hours / 24)} hari lalu`;
}

/**
 * Konteks percakapan lengkap untuk AI CS, termasuk ketika ADMIN MANUSIA yang memulai chat lebih dulu
 * (baik dari WhatsApp HP/Web maupun dari Smart Inbox) lalu pelanggan baru membalas beberapa menit/jam kemudian.
 *
 * Tetap menjaga aturan API Claude/Gemini bahwa messages[0].role === 'user' dan bergantian user/assistant,
 * sehingga pesan pembuka dari Admin TIDAK PERNAH terhapus.
 */
function buildConversationContext(rows, currentText, now = Date.now(), {
    botWindowMs = 6 * 60 * 60 * 1000,
    adminWindowMs = 48 * 60 * 60 * 1000,
    limit = 14
} = {}) {
    const list = [...(rows || [])];
    if (list[0] && list[0].sender === 'user' && String(list[0].message).trim() === String(currentText || '').trim()) {
        list.shift();
    }

    const validRows = [];
    let lastAdminMessage = null;

    for (const r of list) {
        if (!r || !r.message) continue;
        const rawTs = String(r.created_at || '').trim();
        const t = rawTs ? Date.parse(rawTs.includes('T') ? rawTs : `${rawTs.replace(' ', 'T')}Z`) : NaN;
        const maxAge = r.sender === 'admin' ? adminWindowMs : botWindowMs;
        if (!Number.isFinite(t) || now - t > maxAge || now - t < -5 * 60 * 1000) continue;

        if (r.sender === 'admin' && !lastAdminMessage) {
            lastAdminMessage = {
                text: String(r.message).trim(),
                agoLabel: formatAgoLabel(Math.max(0, now - t)),
                ageMs: Math.max(0, now - t)
            };
        }
        validRows.push(r);
        if (validRows.length >= limit) break;
    }

    const chronological = validRows.reverse();
    const out = [];

    for (const r of chronological) {
        const isAssistant = r.sender === 'bot' || r.sender === 'admin';
        const role = isAssistant ? 'assistant' : 'user';
        const content = r.sender === 'admin'
            ? `[Pesan Admin MediaTech]: ${String(r.message).trim()}`
            : String(r.message).trim();

        if (out.length && out[out.length - 1].role === role) {
            out[out.length - 1].content += `\n${content}`;
        } else {
            out.push({ role, content });
        }
    }

    // Jika percakapan diawali oleh Admin / Bot (belum ada pesan user sebelumnya di jendela waktu),
    // JANGAN hapus pesan pembuka tersebut — sisipkan konteks pembuka bertipe 'user' agar valid di semua API LLM.
    if (out.length && out[0].role === 'assistant') {
        out.unshift({
            role: 'user',
            content: '[Konteks Sistem: Percakapan di bawah ini dimulai lebih dulu oleh pesan dari Admin/CS MediaTech Digital kepada pelanggan]'
        });
    }

    // Jika pesan paling akhir di riwayat masih 'user' (mis. pelanggan kirim 2 bubble berturut-turut),
    // jangan dihapus: gabungkan atau sisipkan penanda singkat agar urutan tetap bergantian sebelum pesan terbaru.
    if (out.length && out[out.length - 1].role === 'user') {
        // Jika hanya berisi placeholder pembuka tanpa balasan assistant, buang saja
        if (out.length === 1 && out[0].content.startsWith('[Konteks Sistem:')) {
            out.pop();
        } else {
            out.push({
                role: 'assistant',
                content: '[Menyimak pesan lanjutan pelanggan]'
            });
        }
    }

    return {
        messages: out,
        lastAdminMessage,
        hasRecentAdminChat: Boolean(lastAdminMessage)
    };
}

/**
 * Batas balasan AI per pengirim agar tagihan API tidak membengkak oleh spam.
 * Mengembalikan { allowed }. Pesan yang melewati batas tidak dibalas sama sekali.
 */
function createLimiter({ max = 8, windowMs = 10 * 60 * 1000 } = {}) {
    const hits = new Map();
    return (key, now = Date.now()) => {
        const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
        const allowed = recent.length < max;
        if (allowed) recent.push(now);
        hits.set(key, recent);
        if (hits.size > 5000) {
            for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) { hits.delete(k); }
        }
        return { allowed };
    };
}

module.exports = { buildHistory, buildConversationContext, createLimiter, deps, diagnose, conclude, needsNetworkCheck, upstreamNotice, fastUpstreamNotice, buildDeterministicFallbackReply, analyzeMainDefaultRoutes, checkUpstreamStatus, pppoeStatus };
