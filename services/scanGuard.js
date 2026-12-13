/**
 * Scan Guard: mendeteksi scanning direktori/path (dirb, gobuster, bot WordPress, dll)
 * dan memblokir IP-nya sementara. Pelengkap rate limit yang sudah ada, bukan pengganti.
 *
 * Skor per IP dalam jendela waktu (default 60 detik):
 *   - 404 pada path jebakan (/.env, /wp-login.php, /phpmyadmin, *.php ...) = 5 poin
 *   - 404 lain (bukan aset statis)                                        = 1 poin
 *   Skor >= ambang (default 20) -> scan terdeteksi.
 *
 * Mode (env SCAN_GUARD_MODE): off | log (default, hanya mencatat) | block.
 * Tidak pernah memblokir: allowlist, loopback/LAN (kecuali SCAN_GUARD_TEST_LOCAL=true untuk uji),
 * dan sesi yang sedang login (admin/pelanggan/agen/kolektor/teknisi).
 * Pemutus otomatis: bila terlalu banyak IP berbeda terblokir dalam 10 menit, blokir baru dihentikan
 * (kemungkinan IP proxy/CDN salah terbaca, bukan serangan).
 *
 * Blokir disimpan lewat authSecurityService (tabel security_lockouts) sehingga tampil dan bisa
 * dibuka dari halaman Admin > Security, dan bertahan setelah restart.
 */
const { normalizeIpAddress, ipMatchesCidrOrSingle, classifyIpScope } = require('../utils/ipSecurityUtils');

const STATIC_EXT = /\.(png|jpe?g|gif|svg|ico|webp|avif|css|map|woff2?|ttf|eot|otf|mp4|webm|mp3|wav)$/i;
const IGNORE_404 = /^\/(favicon\.ico|robots\.txt|sitemap\.xml|manifest\.json|sw\.js|apple-touch-icon[^/]*|\.well-known\/)/i;

const TRAP_PATTERNS = [
    /(^|\/)\.(env|git|svn|hg|aws|ssh|docker|npmrc|htaccess|htpasswd|ds_store|vscode|idea)(\/|$|\.)/,
    /^\/(wp-admin|wp-login|wp-content|wp-includes|wp-json|xmlrpc|phpmyadmin|pma|myadmin|adminer|cgi-bin|server-status|server-info|phpinfo|actuator|boaform|hnap1|solr|jenkins|vendor\/phpunit|autodiscover|owa|ecp)(\/|$|\.)/,
    /\.(php\d?|asp|aspx|jsp|cgi|sql|bak|old|swp|tar|tgz|gz|rar|7z|pem|key|ini|sh)$/
];

function envNum(v, def, min, max) {
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? n : def;
}

function readConfig(env = process.env) {
    const m = String(env.SCAN_GUARD_MODE || 'log').trim().toLowerCase();
    return {
        mode: ['off', 'log', 'block'].includes(m) ? m : 'log',
        threshold: envNum(env.SCAN_GUARD_THRESHOLD, 20, 5, 1000),
        windowMs: envNum(env.SCAN_GUARD_WINDOW_SEC, 60, 10, 3600) * 1000,
        trapScore: 5,
        // jenjang blokir (menit): pelanggaran ke-1, ke-2, ke-3 dst. dalam 24 jam
        tiersMin: [envNum(env.SCAN_GUARD_FIRST_BLOCK_MIN, 30, 1, 1440), 360, 1440],
        allowlist: String(env.SCAN_GUARD_ALLOWLIST || '').split(',').map((s) => s.trim()).filter(Boolean),
        testLocal: /^(1|true|yes|on)$/i.test(String(env.SCAN_GUARD_TEST_LOCAL || '').trim()),
        maxBlocksPer10Min: envNum(env.SCAN_GUARD_MAX_BLOCKS_10MIN, 20, 1, 1000)
    };
}

function isTrapPath(pathname) {
    let p = String(pathname || '');
    try { p = decodeURIComponent(p); } catch (_) { /* pakai apa adanya */ }
    p = p.toLowerCase().replace(/\/{2,}/g, '/');
    return TRAP_PATTERNS.some((re) => re.test(p));
}

function hasLoggedInSession(req) {
    const s = req.session;
    return !!(s && (s.adminUser || s.customer_username || s.customer_phone || s.agentId || s.collectorToken || s.technicianSessionId || s.technicianId));
}

function createScanGuard(options = {}) {
    const cfg = { ...readConfig(options.env), ...(options.config || {}) };
    const blocker = options.blocker || { getBlock: () => null, block: async () => null };
    const log = options.logger || { warn: () => {}, info: () => {} };
    const now = options.now || (() => Date.now());
    const hits = new Map();        // ip -> [{t, pts}]
    const strikes = new Map();     // ip -> { n, last }
    const logged = new Map();      // ip -> ts (dedupe log mode)
    const recentBlocks = [];       // ts blokir terbaru (pemutus)
    const stats = { detected: 0, blocked: 0, rejected: 0, breakerTrips: 0 };
    const MAX_KEYS = 10000;

    function isExempt(ip, req) {
        if (cfg.allowlist.some((rule) => ipMatchesCidrOrSingle(ip, rule))) return true;
        const scope = classifyIpScope(ip);
        if ((scope === 'LOOPBACK' || scope === 'PRIVATE_LAN' || scope === 'UNKNOWN') && !cfg.testLocal) return true;
        if (hasLoggedInSession(req)) return true;
        return false;
    }

    function prune(t) {
        if (hits.size > MAX_KEYS) {
            for (const [k, arr] of hits) { if (!arr.length || arr[arr.length - 1].t < t - cfg.windowMs) hits.delete(k); }
        }
        if (strikes.size > MAX_KEYS) {
            for (const [k, v] of strikes) { if (v.last < t - 24 * 3600 * 1000) strikes.delete(k); }
        }
        if (logged.size > MAX_KEYS) logged.clear();
    }

    function pointsFor(pathname, status) {
        if (status !== 404) return 0;
        if (IGNORE_404.test(pathname) || STATIC_EXT.test(pathname)) return 0;
        return isTrapPath(pathname) ? cfg.trapScore : 1;
    }

    async function onDetected(ip, score, sample) {
        stats.detected++;
        const t = now();
        const st = strikes.get(ip);
        const n = st && st.last > t - 24 * 3600 * 1000 ? st.n + 1 : 1;
        const durMin = cfg.tiersMin[Math.min(n, cfg.tiersMin.length) - 1];
        strikes.set(ip, { n, last: t });
        hits.delete(ip);

        if (cfg.mode !== 'block') {
            if (!logged.has(ip) || logged.get(ip) < t - 10 * 60 * 1000) {
                logged.set(ip, t);
                log.warn(`[SCAN_GUARD][LOG-ONLY] Scan terdeteksi dari ${ip} (skor ${score}/${Math.round(cfg.windowMs / 1000)}s, contoh ${sample}); akan diblokir ${durMin} menit bila mode=block`);
            }
            return;
        }
        while (recentBlocks.length && recentBlocks[0] < t - 10 * 60 * 1000) recentBlocks.shift();
        if (recentBlocks.length >= cfg.maxBlocksPer10Min) {
            stats.breakerTrips++;
            log.warn(`[SCAN_GUARD] Pemutus aktif: ${recentBlocks.length} IP terblokir dalam 10 menit; blokir otomatis ${ip} dilewati`);
            return;
        }
        try {
            await blocker.block({
                ip,
                durationMs: durMin * 60 * 1000,
                reason: `Scan otomatis terdeteksi (skor ${score} dalam ${Math.round(cfg.windowMs / 1000)} detik, pelanggaran ke-${n}). Contoh: ${sample}`.slice(0, 280),
                details: { score, strike: n, durationMinutes: durMin }
            });
            recentBlocks.push(t);
            stats.blocked++;
            log.warn(`[SCAN_GUARD] IP ${ip} diblokir ${durMin} menit (pelanggaran ke-${n}, skor ${score})`);
        } catch (e) {
            log.warn(`[SCAN_GUARD] Gagal menyimpan blokir ${ip}: ${e.message}`);
        }
    }

    function middleware(req, res, next) {
        if (cfg.mode === 'off') return next();
        let ip;
        try { ip = normalizeIpAddress(req.clientIp); } catch (_) { ip = null; }
        if (!ip || isExempt(ip, req)) return next();

        if (cfg.mode === 'block') {
            let blk = null;
            try { blk = blocker.getBlock(ip); } catch (_) { blk = null; }
            if (blk) {
                stats.rejected++;
                const retry = blk.expiresAtMs ? Math.max(1, Math.ceil((blk.expiresAtMs - now()) / 1000)) : 3600;
                res.setHeader('Retry-After', String(retry));
                res.setHeader('Cache-Control', 'no-store');
                return res.status(403).type('text/plain').send('Akses dibatasi sementara karena aktivitas yang mencurigakan. Coba lagi nanti.');
            }
        }

        // Path diambil sekarang: router bersarang dapat mengubah req.url/req.path sebelum respons selesai.
        const reqPath = String(req.path || '');
        res.on('finish', () => {
            try {
                const pts = pointsFor(reqPath, res.statusCode);
                if (!pts) return;
                const t = now();
                const arr = (hits.get(ip) || []).filter((h) => h.t > t - cfg.windowMs);
                arr.push({ t, pts });
                hits.set(ip, arr);
                prune(t);
                const score = arr.reduce((a, h) => a + h.pts, 0);
                if (score >= cfg.threshold) onDetected(ip, score, reqPath.slice(0, 80));
            } catch (_) { /* penjaga tidak boleh mengganggu respons */ }
        });
        next();
    }

    middleware.stats = stats;
    middleware.config = cfg;
    return middleware;
}

module.exports = { createScanGuard, readConfig, isTrapPath };
