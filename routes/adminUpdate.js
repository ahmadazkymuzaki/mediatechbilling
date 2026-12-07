const express = require('express');
const router = express.Router();
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const multer = require('multer');
const { getSettingsWithCache } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const { adminAuth } = require('./adminAuth');

router.use(adminAuth);

const OFFICIAL_GITHUB_REPO_URL =
    process.env.GITHUB_UPDATE_REPO_URL || 'https://github.com/ahmadazkymuzaki/mediatechbilling.git';

// Konfigurasi Multer untuk upload ZIP update
const upload = multer({
    dest: os.tmpdir(),
    limits: { fileSize: 50 * 1024 * 1024 }, // 50MB max
    fileFilter: (req, file, cb) => {
        if (path.extname(String(file.originalname || '')).toLowerCase() === '.zip') {
            return cb(null, true);
        }
        cb(new Error('Hanya file .zip yang diizinkan'));
    }
});

// Helper aman tanpa shell interpolation
function runCommand(command, cwd) {
    return new Promise((resolve, reject) => {
        const parts = String(command).trim().split(/\s+/);
        let bin = parts[0];
        const args = parts.slice(1);
        if (process.platform === 'win32' && bin === 'npm') bin = 'npm.cmd';
        execFile(bin, args, {
            cwd,
            windowsHide: true,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
        }, (error, stdout, stderr) => {
            if (error) {
                reject({ error, stderr: String(stderr || ''), stdout: String(stdout || '') });
            } else {
                resolve(String(stdout || ''));
            }
        });
    });
}

function runExecArgs(bin, args, cwd, extraEnv = {}) {
    return new Promise((resolve, reject) => {
        const actualBin = (process.platform === 'win32' && bin === 'npm') ? 'npm.cmd' : bin;
        execFile(actualBin, args, {
            cwd,
            windowsHide: true,
            maxBuffer: 10 * 1024 * 1024,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv }
        }, (error, stdout, stderr) => {
            if (error) {
                reject({ error, stderr: String(stderr || ''), stdout: String(stdout || '') });
            } else {
                resolve(String(stdout || ''));
            }
        });
    });
}

/**
 * Jalankan perintah Git dengan auto-recovery untuk `dubious ownership` (Linux VPS),
 * SSL backend Windows, dan fallback anonymous public HTTPS tanpa perlu login GitHub.
 */
async function runGitSafe(args, cwd) {
    try {
        return await runExecArgs('git', args, cwd);
    } catch (err) {
        const msg = `${err.stderr || ''} ${err.stdout || ''} ${err.error?.message || ''}`;

        // Auto-fix Linux VPS dubious ownership pada direktori aplikasi
        if (/dubious ownership/i.test(msg)) {
            await runExecArgs('git', ['config', '--global', '--add', 'safe.directory', cwd.replace(/\\/g, '/')], cwd).catch(() => {});
            return runExecArgs('git', args, cwd);
        }

        // Fallback anonymous public HTTPS (abaikan credential helper usang jika ada) + OpenSSL fallback di Windows
        const isNetworkOp = args[0] === 'fetch' || args[0] === 'pull' || args[0] === 'ls-remote';
        if (isNetworkOp) {
            const retryFlags = ['-c', 'credential.helper='];
            if (process.platform === 'win32' && /schannel|SEC_E_UNTRUSTED_ROOT|SSL certificate/i.test(msg)) {
                retryFlags.push('-c', 'http.sslBackend=openssl');
            }
            return runExecArgs('git', [...retryFlags, ...args], cwd);
        }

        throw err;
    }
}

async function isGitBinaryInstalled(cwd) {
    try {
        await runExecArgs('git', ['--version'], cwd);
        return true;
    } catch (_) {
        return false;
    }
}

async function hasGitHeadCommit(cwd) {
    try {
        await runGitSafe(['rev-parse', '--verify', 'HEAD'], cwd);
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * Otomatis menginisialisasi `.git` dan menyambungkan `origin` ke repository resmi GitHub
 * apabila folder server sebelumnya diinstal dari file ZIP (tanpa perlu buka terminal!).
 */
async function ensureGitConnectedToOfficialRepo(cwd) {
    const gitDir = path.join(cwd, '.git');
    let bootstrapped = false;

    if (!fs.existsSync(gitDir)) {
        await runGitSafe(['init'], cwd);
        await runGitSafe(['remote', 'add', 'origin', OFFICIAL_GITHUB_REPO_URL], cwd);
        bootstrapped = true;
    } else {
        let currentRemote = '';
        try {
            currentRemote = (await runGitSafe(['remote', 'get-url', 'origin'], cwd)).trim();
        } catch (_) {
            currentRemote = '';
        }

        if (!currentRemote) {
            await runGitSafe(['remote', 'add', 'origin', OFFICIAL_GITHUB_REPO_URL], cwd);
            bootstrapped = true;
        } else if (currentRemote !== OFFICIAL_GITHUB_REPO_URL) {
            await runGitSafe(['remote', 'set-url', 'origin', OFFICIAL_GITHUB_REPO_URL], cwd);
        }
    }

    return { bootstrapped, repoUrl: OFFICIAL_GITHUB_REPO_URL };
}

async function validateZipArchiveEntries(zipFilePath) {
    let entriesRaw = '';
    if (os.platform() === 'win32') {
        const psScript = `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z = [System.IO.Compression.ZipFile]::OpenRead($env:MTB_ZIP_PATH); try { $z.Entries | ForEach-Object { $_.FullName } } finally { $z.Dispose() }`;
        const child = new Promise((resolve, reject) => {
            execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
                env: { ...process.env, MTB_ZIP_PATH: zipFilePath },
                windowsHide: true
            }, (err, stdout, stderr) => err ? reject({ error: err, stderr }) : resolve(String(stdout || '')));
        });
        entriesRaw = await child;
    } else {
        entriesRaw = await runExecArgs('unzip', ['-Z1', zipFilePath], process.cwd());
    }
    const entries = entriesRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    for (const entry of entries) {
        if (
            entry.startsWith('/') ||
            entry.startsWith('\\') ||
            /^[a-zA-Z]:/.test(entry) ||
            entry.split(/[/\\]/).includes('..')
        ) {
            throw new Error(`Zip Slip path tidak valid dalam arsip: ${entry}`);
        }
    }
}

// GET: Halaman Update
router.get('/', async (req, res) => {
    try {
        const cwd = process.cwd();
        const settings = getSettingsWithCache();
        const gitInitialized = fs.existsSync(path.join(cwd, '.git'));
        const gitBinaryReady = await isGitBinaryInstalled(cwd);
        const gitAvailable = gitBinaryReady; // Selalu aktif selama binary `git` terpasang di server!

        let currentVersion = 'v' + getVersionInfo().version;
        let latestCommitMsg = gitInitialized
            ? 'Belum ada riwayat commit lokal'
            : 'Siap dihubungkan otomatis ke GitHub dalam 1 klik (tanpa buka terminal)';
        let lastUpdate = '-';

        if (gitInitialized && await hasGitHeadCommit(cwd)) {
            try {
                const hash = await runGitSafe(['rev-parse', '--short', 'HEAD'], cwd);
                const msg = await runGitSafe(['log', '-1', '--pretty=%B'], cwd);
                const date = await runGitSafe(['log', '-1', '--format=%cd'], cwd);

                currentVersion = hash.trim();
                latestCommitMsg = msg.trim();
                lastUpdate = date.trim();
            } catch (e) {
                console.error('Git info error:', e);
            }
        }

        res.render('admin/settings/update', {
            title: 'System Update',
            settings,
            currentVersion,
            latestCommitMsg,
            lastUpdate,
            gitAvailable,
            gitInitialized,
            repoUrl: OFFICIAL_GITHUB_REPO_URL,
            user: req.session.user || { name: 'Admin', role: 'admin' },
            page: 'update',
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        console.error('Render update page error:', error);
        res.status(500).send('Error loading update page');
    }
});

// POST: Cek Update (Otomatis `git init` + `remote add origin` jika belum tersambung!)
router.post('/check', async (req, res) => {
    const cwd = process.cwd();
    try {
        const { bootstrapped, repoUrl } = await ensureGitConnectedToOfficialRepo(cwd);
        await runGitSafe(['fetch', 'origin', 'main'], cwd);

        const headExists = await hasGitHeadCommit(cwd);
        let updateAvailable = false;
        let log = '';

        if (!headExists) {
            // Folder awalnya dari ZIP dan baru saja di-`git init` -> siap diselaraskan ke origin/main
            updateAvailable = true;
            log = (await runGitSafe(['log', 'origin/main', '-n', '8', '--oneline'], cwd)).trim();
        } else {
            const diffLog = (await runGitSafe(['log', 'HEAD..origin/main', '--oneline'], cwd)).trim();
            const localHash = (await runGitSafe(['rev-parse', 'HEAD'], cwd)).trim();
            const remoteHash = (await runGitSafe(['rev-parse', 'origin/main'], cwd)).trim();
            log = diffLog;
            updateAvailable = diffLog.length > 0 || localHash !== remoteHash;
        }

        res.json({
            success: true,
            bootstrapped,
            repoUrl,
            updateAvailable,
            log,
            message: !headExists
                ? 'Repository GitHub berhasil dihubungkan! Klik "Update Sekarang" untuk menyelaraskan file terbaru.'
                : (updateAvailable ? 'Update terbaru tersedia dari GitHub!' : 'Sistem sudah berada pada versi terbaru.')
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Gagal mengecek update dari GitHub: ' + (error.stderr || error.error?.message || error.message || 'Unknown error')
        });
    }
});

// POST: Lakukan Update 1-Klik dari GitHub (Auto-Init + Fetch + Reset/Checkout Aman + NPM + Migrate)
router.post('/perform', async (req, res) => {
    const cwd = process.cwd();
    req.setTimeout(300000); // 5 menit
    if (req.socket) req.socket.setTimeout(300000);

    // 1. Backup proteksi file konfigurasi lokal (settings.json & .env)
    const backupStampDir = path.join(cwd, 'backups', 'pre-git-update-' + Date.now());
    const protectedFiles = ['settings.json', '.env'];
    let settingsRestored = false;

    try {
        fs.mkdirSync(backupStampDir, { recursive: true });
        for (const rel of protectedFiles) {
            const src = path.join(cwd, rel);
            if (fs.existsSync(src)) {
                fs.copyFileSync(src, path.join(backupStampDir, path.basename(rel)));
            }
        }
    } catch (e) {
        console.error('Failed to backup protected configs:', e);
        return res.status(500).json({ success: false, message: 'Gagal mengamankan backup settings.json/.env, update dibatalkan.' });
    }

    try {
        // 2. Pastikan `.git` dan `origin` terhubung ke repo resmi tanpa perlu terminal/login
        const { bootstrapped, repoUrl } = await ensureGitConnectedToOfficialRepo(cwd);

        // 3. Tarik commit terbaru dari origin/main & selaraskan file kode aplikasi
        //    (File yang di-ignore seperti data/billing.db, settings.json, .env, private_uploads, whatsapp-session TIDAK tersentuh)
        await runGitSafe(['fetch', 'origin', 'main'], cwd);
        await runGitSafe(['reset', '--mixed', 'origin/main'], cwd);
        await runGitSafe(['branch', '-M', 'main'], cwd).catch(() => {});
        await runGitSafe(['branch', '--set-upstream-to=origin/main', 'main'], cwd).catch(() => {});
        await runGitSafe(['checkout', '-f', '--', '.'], cwd);

        const latestCommit = (await runGitSafe(['log', '-1', '--oneline'], cwd)).trim();
        const pullOutput = `${bootstrapped ? '[Auto-Init GitHub Connected] ' : ''}Synced to ${repoUrl} -> ${latestCommit}`;

        // 4. Pastikan file konfigurasi lokal tetap utuh (safety net ganda)
        for (const rel of protectedFiles) {
            const targetPath = path.join(cwd, rel);
            const savedPath = path.join(backupStampDir, path.basename(rel));
            if (fs.existsSync(savedPath)) {
                fs.copyFileSync(savedPath, targetPath);
                settingsRestored = true;
            }
        }

        // 5. NPM Install
        const npmOutput = await runCommand('npm install --production', cwd);

        // 6. Database Migrations
        const migrateOutput = await runCommand('npm run migrate', cwd);

        res.json({
            success: true,
            bootstrapped,
            pullOutput,
            npmOutput,
            migrateOutput,
            settingsRestored,
            message: 'Update otomatis dari GitHub berhasil! Aplikasi sedang memuat ulang perubahan.'
        });
    } catch (error) {
        // Kembalikan settings.json & .env jika terjadi kendala di tengah jalan
        for (const rel of protectedFiles) {
            const targetPath = path.join(cwd, rel);
            const savedPath = path.join(backupStampDir, path.basename(rel));
            if (fs.existsSync(savedPath)) {
                try { fs.copyFileSync(savedPath, targetPath); } catch (_) {}
            }
        }

        res.status(500).json({
            success: false,
            message: 'Update gagal: ' + (error.stderr || error.error?.message || error.message || 'Unknown error')
        });
    }
});

// POST: Upload ZIP Update
router.post('/upload', upload.single('updateZip'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ success: false, message: 'Tidak ada file ZIP yang dupload.' });
    }

    const zipPath = req.file.path;
    const extractPath = process.cwd();
    const backupDir = path.join(process.cwd(), 'backups', 'pre-update-' + Date.now());

    req.setTimeout(600000); // 10 menit
    if (req.socket) req.socket.setTimeout(600000);

    try {
        if (!fs.existsSync(path.dirname(backupDir))) fs.mkdirSync(path.dirname(backupDir), { recursive: true });
        fs.mkdirSync(backupDir, { recursive: true });

        const importantFiles = ['settings.json', 'data/billing.db', '.env'];
        for (const file of importantFiles) {
            const src = path.join(process.cwd(), file);
            if (fs.existsSync(src)) {
                const dest = path.join(backupDir, path.basename(file));
                if (!fs.existsSync(path.dirname(dest))) fs.mkdirSync(path.dirname(dest), { recursive: true });
                fs.copyFileSync(src, dest);
            }
        }

        const zipPathWithExt = zipPath + '.zip';
        fs.renameSync(zipPath, zipPathWithExt);

        try {
            await validateZipArchiveEntries(zipPathWithExt);
            if (os.platform() === 'win32') {
                await new Promise((resolve, reject) => {
                    execFile('powershell.exe', [
                        '-NoProfile',
                        '-NonInteractive',
                        '-Command',
                        'Expand-Archive -LiteralPath $env:MTB_ZIP_PATH -DestinationPath $env:MTB_EXTRACT_PATH -Force'
                    ], {
                        cwd: process.cwd(),
                        env: { ...process.env, MTB_ZIP_PATH: zipPathWithExt, MTB_EXTRACT_PATH: extractPath },
                        windowsHide: true
                    }, (err, stdout, stderr) => err ? reject({ error: err, stderr, stdout }) : resolve(stdout));
                });
            } else {
                await runExecArgs('unzip', ['-o', zipPathWithExt, '-d', extractPath], process.cwd());
            }
        } finally {
            if (fs.existsSync(zipPathWithExt)) fs.unlinkSync(zipPathWithExt);
        }

        for (const file of importantFiles) {
            const backupFile = path.join(backupDir, path.basename(file));
            const targetFile = path.join(process.cwd(), file);
            if (fs.existsSync(backupFile)) {
                fs.copyFileSync(backupFile, targetFile);
            }
        }

        let npmOutput = 'NPM install skipped (no package.json)';
        if (fs.existsSync(path.join(process.cwd(), 'package.json'))) {
            npmOutput = await runCommand('npm install --production', process.cwd());
        }

        let migrateOutput = 'Migration skipped';
        if (fs.existsSync(path.join(process.cwd(), 'database', 'migrate.js')) || fs.existsSync(path.join(process.cwd(), 'scripts', 'run-all-migrations.js'))) {
            migrateOutput = await runCommand('npm run migrate', process.cwd());
        }

        res.json({
            success: true,
            message: 'Update ZIP berhasil diekstrak dan diaplikasikan!',
            npmOutput,
            migrateOutput
        });
    } catch (error) {
        console.error('ZIP Update Error:', error);
        if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

        res.status(500).json({
            success: false,
            message: 'Update ZIP gagal: ' + (error.stderr || error.message || 'Unknown error')
        });
    }
});

// POST: Jalankan Migrasi Database Manual
router.post('/migrate', async (req, res) => {
    try {
        console.log('[MIGRATE] Manual migration triggered');
        const migrateOutput = await runCommand('npm run migrate', process.cwd());
        res.json({
            success: true,
            message: 'Sinkronisasi database berhasil!',
            output: migrateOutput
        });
    } catch (error) {
        console.error('Manual Migration Error:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menjalankan migrasi: ' + (error.stderr || error.message)
        });
    }
});

// POST: Restart Aplikasi (PM2 / systemd auto-respawn)
router.post('/restart', async (req, res) => {
    res.json({ success: true, message: 'Perintah restart dikirim. Aplikasi akan mati sebentar.' });

    setTimeout(() => {
        process.exit(0);
    }, 2000);
});

module.exports = router;
