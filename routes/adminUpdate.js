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
        execFile(bin, args, { cwd, windowsHide: true }, (error, stdout, stderr) => {
            if (error) {
                reject({ error, stderr, stdout });
            } else {
                resolve(String(stdout || ''));
            }
        });
    });
}

function runExecArgs(bin, args, cwd) {
    return new Promise((resolve, reject) => {
        execFile(bin, args, { cwd, windowsHide: true }, (error, stdout, stderr) => {
            if (error) reject({ error, stderr, stdout });
            else resolve(String(stdout || ''));
        });
    });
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
        const settings = getSettingsWithCache();
        const gitPath = path.join(process.cwd(), '.git');
        const gitAvailable = fs.existsSync(gitPath);

        // Cek versi git saat ini jika tersedia
        let currentVersion = 'v' + getVersionInfo().version;
        let latestCommitMsg = 'Git not available';
        let lastUpdate = '-';

        if (gitAvailable) {
            try {
                const hash = await runCommand('git rev-parse --short HEAD', process.cwd());
                const msg = await runCommand('git log -1 --pretty=%B', process.cwd());
                const date = await runCommand('git log -1 --format=%cd', process.cwd());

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

// POST: Cek Update
router.post('/check', async (req, res) => {
    try {
        // Fetch origin
        await runCommand('git fetch origin', process.cwd());

        // Cek status local vs remote
        const status = await runCommand('git status -uno', process.cwd());
        const log = await runCommand('git log HEAD..origin/main --oneline', process.cwd());

        let updateAvailable = false;
        if (status.includes('behind') || log.trim().length > 0) {
            updateAvailable = true;
        }

        res.json({
            success: true,
            updateAvailable,
            log: log.trim(),
            message: updateAvailable ? 'Update tersedia!' : 'Sistem sudah versi terbaru.'
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Gagal mengecek update: ' + (error.stderr || error.error.message)
        });
    }
});

// POST: Lakukan Update
router.post('/perform', async (req, res) => {
    // Set timeout lebih lama
    req.setTimeout(300000); // 5 menit

    // Backup settings.json
    const settingsPath = path.join(process.cwd(), 'settings.json');
    const backupPath = path.join(process.cwd(), 'settings.json.pre-update-backup');
    let settingsRestored = false;

    try {
        if (fs.existsSync(settingsPath)) {
            fs.copyFileSync(settingsPath, backupPath);
            console.log('Backed up settings.json configuration');
        }
    } catch (e) {
        console.error('Failed to backup settings:', e);
        return res.status(500).json({ success: false, message: 'Gagal backup settings.json, update dibatalkan.' });
    }

    try {
        // 1. Git Pull
        // Menggunakan strategy 'ours' untuk settings.json jika ada konflik, meskipun harusnya di-ignore
        // Tapi git pull biasa sudah cukup jika file di-ignore
        const pullOutput = await runCommand('git pull origin main', process.cwd());

        // 2. Restore settings.json jika hilang atau tertimpa (safety net)
        // Kita bandingkan jika file berubah drastis atau hilang
        if (!fs.existsSync(settingsPath) && fs.existsSync(backupPath)) {
            fs.copyFileSync(backupPath, settingsPath);
            settingsRestored = true;
            console.log('Restored settings.json from backup (file was missing)');
        }

        // 3. NPM Install
        const npmOutput = await runCommand('npm install --production', process.cwd());

        // 4. Database Migrations
        const migrateOutput = await runCommand('npm run migrate', process.cwd());

        res.json({
            success: true,
            pullOutput,
            npmOutput,
            migrateOutput,
            settingsRestored,
            message: 'Update berhasil! Silakan restart aplikasi (manual atau via button).'
        });

    } catch (error) {
        // Coba restore settings jika update gagal total
        if (fs.existsSync(backupPath)) {
            try {
                fs.copyFileSync(backupPath, settingsPath);
                console.log('Restored settings.json after failed update');
            } catch (restoreErr) {
                console.error('Failed to restore settings after error:', restoreErr);
            }
        }

        res.status(500).json({
            success: false,
            message: 'Update gagal: ' + (error.stderr || error.message),
            details: error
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
    
    // Set timeout lebih lama
    req.setTimeout(600000); // 10 menit
    if (req.socket) req.socket.setTimeout(600000);

    try {
        // 1. Buat direktori backup
        if (!fs.existsSync(path.dirname(backupDir))) fs.mkdirSync(path.dirname(backupDir), { recursive: true });
        fs.mkdirSync(backupDir, { recursive: true });

        // Backup file-file penting
        const importantFiles = ['settings.json', 'data/billing.db', '.env'];
        for (const file of importantFiles) {
            const src = path.join(process.cwd(), file);
            if (fs.existsSync(src)) {
                const dest = path.join(backupDir, path.basename(file));
                if (!fs.existsSync(path.dirname(dest))) fs.mkdirSync(path.dirname(dest), { recursive: true });
                fs.copyFileSync(src, dest);
            }
        }

        // 2. Validasi dan Ekstrak ZIP (mencegah Zip Slip / shell injection)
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
            // Bersihkan file temp segera setelah ekstraksi (sukses atau gagal)
            if (fs.existsSync(zipPathWithExt)) fs.unlinkSync(zipPathWithExt);
        }

        // 3. Restore file-file penting (Jangan biarkan ZIP menimpa config)
        for (const file of importantFiles) {
            const backupFile = path.join(backupDir, path.basename(file));
            const targetFile = path.join(process.cwd(), file);
            if (fs.existsSync(backupFile)) {
                fs.copyFileSync(backupFile, targetFile);
            }
        }

        // 4. NPM Install
        let npmOutput = 'NPM install skipped (no package.json)';
        if (fs.existsSync(path.join(process.cwd(), 'package.json'))) {
            npmOutput = await runCommand('npm install --production', process.cwd());
        }

        // 5. Database Migrations
        let migrateOutput = 'Migration skipped';
        if (fs.existsSync(path.join(process.cwd(), 'database', 'migrate.js')) || fs.existsSync(path.join(process.cwd(), 'scripts', 'run-all-migrations.js'))) {
            migrateOutput = await runCommand('npm run migrate', process.cwd());
        }

        // 6. Bersihkan file temp (sudah dibersihkan di block try/finally di atas)
        // fs.unlinkSync(zipPath);

        res.json({
            success: true,
            message: 'Update ZIP berhasil diekstrak dan diaplikasikan!',
            npmOutput,
            migrateOutput
        });

    } catch (error) {
        console.error('ZIP Update Error:', error);
        // Note: zipPathWithExt cleanup is handled in the try/finally block above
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

// POST: Restart Aplikasi (Dummy, biasanya butuh PM2 atau wrapper)
router.post('/restart', async (req, res) => {
    res.json({ success: true, message: 'Perintah restart dikirim. Aplikasi akan mati sebentar.' });
    
    // Tunggu 2 detik baru exit
    setTimeout(() => {
        process.exit(0);
    }, 2000);
});

module.exports = router;
