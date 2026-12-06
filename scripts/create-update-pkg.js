const fs = require('fs');
const path = require('path');
const archiver = require('../utils/archiverCompat');

/**
 * Script to create a SLIM manual update ZIP package for MediaTech Digital Billing.
 * Excludes configuration, data files, large uploads, and external modules to minimize size.
 */
async function createUpdateZip() {
    const output = fs.createWriteStream(path.join(process.cwd(), 'mediatech-update-fixed.zip'));
    const archive = archiver('zip', {
        zlib: { level: 9 } // Maximum compression
    });

    output.on('close', function() {
        console.log('✅ SLIM ZIP created successfully!');
        console.log('📦 Total size: ' + (archive.pointer() / 1024 / 1024).toFixed(2) + ' MB');
        console.log('📂 File location: ' + path.join(process.cwd(), 'mediatech-update-fixed.zip'));
    });

    archive.on('error', function(err) {
        throw err;
    });

    archive.pipe(output);

    // List of folders/files to exclude from root
    const rootIgnores = [
        'node_modules',
        '.git',
        'data',
        'logs',
        'whatsapp-session',
        '.env',
        'settings.json',
        'mediatech-update-fixed.zip',
        '.antigravity',
        '.gemini',
        'tmp',
        'temp',
        'backups',
        'ZTE',
        'tmp_test',
        'scratch',
        'scratch_archive',
        'DEPLOY_CHECKLIST.md',
        'upd.zip',
        'brain',
        'private_uploads',
        'fcm'
    ];

    // Read project root
    const files = fs.readdirSync(process.cwd());

    for (const file of files) {
        if (rootIgnores.includes(file)) continue;
        if (file.endsWith('.zip') || file.endsWith('.pptx') || file.endsWith('.db') || file.endsWith('.sqlite')) continue;
        if (file.includes('Copy')) continue;

        const fullPath = path.join(process.cwd(), file);
        const stat = fs.statSync(fullPath);

        if (stat.isDirectory()) {
            if (file === 'public') {
                // SPECIAL CASE: Add public folder but exclude uploads subfolder
                console.log(`➕ Adding folder: public (selective)`);
                archive.glob('**/*', {
                    cwd: fullPath,
                    ignore: ['uploads/**'] // Skip the heavy uploads folder
                }, { prefix: 'public' });
            } else if (file === 'android-template') {
                // Include clean Android WebView source template without local Gradle caches/build outputs
                console.log(`➕ Adding folder: android-template (selective source)`);
                archive.glob('**/*', {
                    cwd: fullPath,
                    ignore: ['**/build/**', '**/.gradle/**', '**/.idea/**', 'local.properties', 'app/google-services.json']
                }, { prefix: 'android-template' });
            } else {
                console.log(`➕ Adding folder: ${file}`);
                archive.directory(fullPath, file);
            }
        } else {
            console.log(`➕ Adding file: ${file}`);
            archive.file(fullPath, { name: file });
        }
    }

    await archive.finalize();
}

createUpdateZip().catch(err => {
    console.error('❌ Failed to create ZIP:', err);
    process.exit(1);
});
