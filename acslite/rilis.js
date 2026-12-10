/**
 * Kirim paket terbaru ke repositori rilis (publik) yang dipakai tombol update di server.
 *   node rilis.js "feat: keterangan perubahan"
 * Sumber tetap di folder ini; repositori rilis hanya berisi hasil paket.js.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = process.env.ACS_REPO || 'https://github.com/ahmadazkymuzaki/mediatech-acs.git';
const message = process.argv[2];
if (!message) { console.error('Pakai: node rilis.js "keterangan perubahan"'); process.exit(1); }

execFileSync(process.execPath, [path.join(__dirname, 'paket.js')], { stdio: 'inherit' });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-rilis-'));
const git = (...args) => execFileSync('git', ['-C', dir, ...args]).toString().trim();
try {
    execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', REPO, dir], { stdio: 'inherit' });
    try { git('rev-parse', '--verify', '-q', 'HEAD'); } catch { git('symbolic-ref', 'HEAD', 'refs/heads/main'); } // repositori masih kosong
    for (const name of fs.readdirSync(dir)) if (name !== '.git') fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    fs.cpSync(path.join(__dirname, 'acs-ubuntu'), dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.gitattributes'), '* -text\n'); // akhiran baris tidak diubah
    git('add', '-A');
    if (!git('status', '--porcelain')) console.log('Tidak ada perubahan untuk dirilis.');
    else {
        // penulis commit mengikuti pengaturan git repositori sumber
        const who = key => execFileSync('git', ['-C', __dirname, 'config', key]).toString().trim();
        // repositori publik: pakai alamat noreply GitHub, bukan email pribadi
        git('-c', 'user.name=' + who('user.name'), '-c', 'user.email=' + who('user.name') + '@users.noreply.github.com', 'commit', '-q', '-m', message);
        execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'HEAD:main'], { stdio: 'inherit' });
        console.log('Terkirim:', git('rev-parse', '--short', 'HEAD'));
    }
} finally {
    fs.rmSync(dir, { recursive: true, force: true });
}
