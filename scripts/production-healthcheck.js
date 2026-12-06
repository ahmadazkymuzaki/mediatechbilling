/**
 * MediaTechBilling — Production Compatibility & Readiness Health Check
 * Checks all 14 critical & integration components with explicit statuses:
 *   HEALTHY | DEGRADED | FAILED | NOT_CONFIGURED
 *
 * Usage:
 *   node scripts/production-healthcheck.js [--json] [--strict]
 */
require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

const STATUS = {
    HEALTHY: 'HEALTHY',
    DEGRADED: 'DEGRADED',
    FAILED: 'FAILED',
    NOT_CONFIGURED: 'NOT_CONFIGURED'
};

const CRITICAL_COMPONENTS = new Set(['Node.js', 'Database', 'Storage']);

function semverGte(actual, minMajor, minMinor) {
    const m = String(actual || '').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
    if (m[0] > minMajor) return true;
    if (m[0] < minMajor) return false;
    return (m[1] || 0) >= minMinor;
}

async function checkNodeRuntime() {
    const ok = semverGte(process.version, 20, 9);
    return {
        component: 'Node.js',
        status: ok ? STATUS.HEALTHY : STATUS.FAILED,
        message: ok
            ? `Node ${process.version} (${process.platform}/${process.arch}) kompatibel (>=20.9.0)`
            : `Node ${process.version} di bawah syarat minimum >=20.9.0 (dibutuhkan oleh sharp & baileys)`,
        details: { version: process.version, platform: process.platform, arch: process.arch }
    };
}

async function checkDatabase() {
    const start = Date.now();
    try {
        const { dbGet } = require('../services/dbService');
        const integrity = await dbGet('PRAGMA quick_check');
        const wal = await dbGet('PRAGMA journal_mode');
        const busy = await dbGet('PRAGMA busy_timeout');
        const custCount = await dbGet('SELECT COUNT(*) as total FROM customers');
        const ok = integrity && Object.values(integrity)[0] === 'ok';
        return {
            component: 'Database',
            status: ok ? STATUS.HEALTHY : STATUS.FAILED,
            latency_ms: Date.now() - start,
            message: ok
                ? `SQLite OK (WAL=${wal?.journal_mode}, busy_timeout=${busy?.timeout}ms, customers=${custCount?.total})`
                : `SQLite quick_check gagal: ${JSON.stringify(integrity)}`
        };
    } catch (err) {
        return {
            component: 'Database',
            status: STATUS.FAILED,
            latency_ms: Date.now() - start,
            message: `Database error: ${err.message}`
        };
    }
}

async function checkFirebase() {
    const start = Date.now();
    try {
        const fcmService = require('../services/fcmService');
        // Wait briefly for initial async init if still settling
        await new Promise((r) => setTimeout(r, 150));
        const st = fcmService.getStatus();
        if (!st.configured) {
            return {
                component: 'Firebase',
                status: STATUS.NOT_CONFIGURED,
                latency_ms: Date.now() - start,
                message: 'fcm/service-account.json belum diunggah'
            };
        }
        if (st.initialized) {
            return {
                component: 'Firebase',
                status: STATUS.HEALTHY,
                latency_ms: Date.now() - start,
                message: `Firebase Admin SDK aktif (project: ${st.projectId}, apps: ${st.appsCount})`
            };
        }
        return {
            component: 'Firebase',
            status: STATUS.FAILED,
            latency_ms: Date.now() - start,
            message: `Firebase gagal inisialisasi (${st.lastError?.code || 'UNKNOWN'}): ${st.lastError?.message || 'Unknown error'}`
        };
    } catch (err) {
        return {
            component: 'Firebase',
            status: STATUS.FAILED,
            latency_ms: Date.now() - start,
            message: `Firebase check error: ${err.message}`
        };
    }
}

async function checkFcmReadiness() {
    const start = Date.now();
    try {
        const fcmService = require('../services/fcmService');
        const st = fcmService.getStatus();
        if (!st.configured) {
            return { component: 'FCM', status: STATUS.NOT_CONFIGURED, latency_ms: Date.now() - start, message: 'FCM belum dikonfigurasi' };
        }
        if (!st.initialized) {
            return { component: 'FCM', status: STATUS.FAILED, latency_ms: Date.now() - start, message: 'FCM tidak siap karena Firebase SDK belum terinisialisasi' };
        }
        const { dbGet } = require('../services/dbService');
        const row = await dbGet("SELECT COUNT(*) as cnt FROM customers WHERE fcm_token IS NOT NULL AND fcm_token != ''");
        return {
            component: 'FCM',
            status: STATUS.HEALTHY,
            latency_ms: Date.now() - start,
            message: `FCM messaging ready (registered customer tokens: ${row?.cnt || 0}; dry-run send requires device token)`
        };
    } catch (err) {
        return { component: 'FCM', status: STATUS.DEGRADED, latency_ms: Date.now() - start, message: `FCM check warning: ${err.message}` };
    }
}

async function checkSharpFunctional() {
    const start = Date.now();
    const tmpOut = path.join(os.tmpdir(), `mtb-sharp-hc-${process.pid}-${Date.now()}.webp`);
    try {
        const sharp = require('sharp');
        // Real functional test: create image -> read metadata -> resize -> convert to WebP -> compress -> write -> read back
        const rawPng = await sharp({
            create: { width: 120, height: 80, channels: 4, background: { r: 99, g: 102, b: 241, alpha: 1 } }
        }).png().toBuffer();

        const metaIn = await sharp(rawPng).metadata();
        await sharp(rawPng).resize(60, 40).webp({ quality: 75 }).toFile(tmpOut);
        const metaOut = await sharp(tmpOut).metadata();
        const stat = fs.statSync(tmpOut);

        const ok = metaIn.width === 120 && metaOut.width === 60 && metaOut.height === 40 && metaOut.format === 'webp' && stat.size > 0;
        return {
            component: 'Sharp',
            status: ok ? STATUS.HEALTHY : STATUS.FAILED,
            latency_ms: Date.now() - start,
            message: ok
                ? `Sharp ${sharp.versions?.sharp || ''} (libvips ${sharp.versions?.vips || ''}) OK — metadata, resize 120x80→60x40, PNG→WebP (${stat.size}B)`
                : 'Sharp output verification failed'
        };
    } catch (err) {
        return {
            component: 'Sharp',
            status: STATUS.DEGRADED,
            latency_ms: Date.now() - start,
            message: `Sharp gagal: ${err.message}`
        };
    } finally {
        try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch (_) {}
    }
}

async function checkRedis() {
    if (!process.env.REDIS_URL && !process.env.REDIS_HOST) {
        return { component: 'Redis', status: STATUS.NOT_CONFIGURED, message: 'Redis tidak digunakan oleh aplikasi ini' };
    }
    return { component: 'Redis', status: STATUS.HEALTHY, message: 'Redis env configured' };
}

async function checkWhatsApp() {
    const sessDir = path.resolve(process.cwd(), 'whatsapp-session');
    const hasSession = fs.existsSync(sessDir) && fs.readdirSync(sessDir).length > 0;
    return {
        component: 'WhatsApp',
        status: hasSession ? STATUS.HEALTHY : STATUS.NOT_CONFIGURED,
        message: hasSession
            ? 'Direktori sesi WhatsApp Baileys tersedia (koneksi aktif diverifikasi saat runtime app.js)'
            : 'Belum ada sesi WhatsApp tersimpan (perlu scan QR)'
    };
}

async function checkTelegram() {
    const configured = Boolean(process.env.TELEGRAM_BOT_TOKEN);
    return {
        component: 'Telegram',
        status: configured ? STATUS.HEALTHY : STATUS.NOT_CONFIGURED,
        message: configured ? 'TELEGRAM_BOT_TOKEN terkonfigurasi di .env' : 'Telegram bot belum dikonfigurasi'
    };
}

async function checkTripay() {
    const start = Date.now();
    try {
        const pgConfig = require('../config/payment-gateways');
        const cfg = pgConfig.getProviderConfig('tripay');
        const val = pgConfig.validateProviderConfig('tripay', cfg);
        if (!val.configured) {
            return { component: 'Tripay', status: STATUS.NOT_CONFIGURED, latency_ms: Date.now() - start, message: `Belum lengkap: ${val.missingFields.join(', ')}` };
        }
        return {
            component: 'Tripay',
            status: cfg.enabled ? STATUS.HEALTHY : STATUS.DEGRADED,
            latency_ms: Date.now() - start,
            message: `Tripay terkonfigurasi di .env (mode=${cfg.mode}, enabled=${cfg.enabled})`
        };
    } catch (err) {
        return { component: 'Tripay', status: STATUS.FAILED, latency_ms: Date.now() - start, message: err.message };
    }
}

async function checkMikroTik() {
    try {
        const { dbGet } = require('../services/dbService');
        const r = await dbGet('SELECT COUNT(*) as cnt FROM routers WHERE is_active = 1');
        return {
            component: 'MikroTik',
            status: (r && r.cnt > 0) ? STATUS.HEALTHY : STATUS.NOT_CONFIGURED,
            message: `${r?.cnt || 0} router MikroTik aktif terdaftar di database`
        };
    } catch (err) {
        return { component: 'MikroTik', status: STATUS.DEGRADED, message: err.message };
    }
}

async function checkGenieACS() {
    const { getSetting } = require('../config/settingsManager');
    const url = getSetting('genieacs_url', '');
    return {
        component: 'GenieACS',
        status: url ? STATUS.HEALTHY : STATUS.NOT_CONFIGURED,
        message: url ? `GenieACS endpoint terkonfigurasi (${url})` : 'GenieACS belum dikonfigurasi'
    };
}

async function checkOlt() {
    try {
        const { dbGet } = require('../services/dbService');
        const r = await dbGet('SELECT COUNT(*) as cnt FROM olts');
        return {
            component: 'OLT',
            status: (r && r.cnt > 0) ? STATUS.HEALTHY : STATUS.NOT_CONFIGURED,
            message: `${r?.cnt || 0} perangkat OLT terdaftar di database`
        };
    } catch (err) {
        return { component: 'OLT', status: STATUS.NOT_CONFIGURED, message: 'Tabel OLT belum dikonfigurasi' };
    }
}

async function checkStorage() {
    const dirs = ['data', 'logs', 'fcm', 'private_uploads', 'backups'];
    const failed = [];
    for (const d of dirs) {
        const full = path.resolve(process.cwd(), d);
        try {
            if (!fs.existsSync(full)) fs.mkdirSync(full, { recursive: true });
            const probe = path.join(full, `.rw-probe-${process.pid}`);
            fs.writeFileSync(probe, 'ok');
            fs.unlinkSync(probe);
        } catch (err) {
            failed.push(`${d} (${err.code || err.message})`);
        }
    }
    return {
        component: 'Storage',
        status: failed.length === 0 ? STATUS.HEALTHY : STATUS.FAILED,
        message: failed.length === 0
            ? `Read/write permission OK pada direktori: ${dirs.join(', ')}`
            : `Gagal read/write pada: ${failed.join(', ')}`
    };
}

async function checkPm2() {
    try {
        execSync('pm2 -v', { stdio: 'pipe', timeout: 3000 });
        return { component: 'PM2', status: STATUS.HEALTHY, message: 'PM2 CLI tersedia' };
    } catch (_) {
        return { component: 'PM2', status: STATUS.NOT_CONFIGURED, message: 'PM2 tidak terpasang di host ini (lingkungan dev/standalone)' };
    }
}

async function runHealthCheck() {
    const checks = [
        checkNodeRuntime,
        checkDatabase,
        checkFirebase,
        checkFcmReadiness,
        checkSharpFunctional,
        checkRedis,
        checkWhatsApp,
        checkTelegram,
        checkTripay,
        checkMikroTik,
        checkGenieACS,
        checkOlt,
        checkStorage,
        checkPm2
    ];

    const results = [];
    for (const fn of checks) {
        results.push(await fn());
    }

    const criticalFailed = results.filter((r) => CRITICAL_COMPONENTS.has(r.component) && r.status === STATUS.FAILED);
    const anyFailed = results.filter((r) => r.status === STATUS.FAILED);
    const overall = criticalFailed.length > 0
        ? STATUS.FAILED
        : (anyFailed.length > 0 || results.some((r) => r.status === STATUS.DEGRADED) ? STATUS.DEGRADED : STATUS.HEALTHY);

    return {
        timestamp: new Date().toISOString(),
        overall,
        criticalFailed: criticalFailed.map((c) => c.component),
        results
    };
}

if (require.main === module) {
    const asJson = process.argv.includes('--json');
    const strict = process.argv.includes('--strict');
    runHealthCheck().then((report) => {
        if (asJson) {
            console.log(JSON.stringify(report, null, 2));
        } else {
            console.log(`\n=== MediaTechBilling Production Health Check (${report.overall}) ===\n`);
            for (const r of report.results) {
                const icon = r.status === 'HEALTHY' ? '✅' : r.status === 'DEGRADED' ? '⚠️ ' : r.status === 'NOT_CONFIGURED' ? '➖' : '❌';
                console.log(`${icon} ${r.component.padEnd(12)} | ${r.status.padEnd(14)} | ${r.message}`);
            }
            console.log('');
        }
        const failExit = strict ? report.overall === STATUS.FAILED || report.results.some((r) => r.status === STATUS.FAILED) : report.criticalFailed.length > 0;
        process.exit(failExit ? 1 : 0);
    }).catch((err) => {
        console.error('Health check crashed:', err);
        process.exit(1);
    });
}

module.exports = { runHealthCheck, STATUS };
