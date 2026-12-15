/**
 * Kumpulkan semua yang dibutuhkan server Ubuntu ke satu folder: acs-ubuntu/ (+ acs-ubuntu.tar.gz)
 *   node paket.js
 * Hanya berkas dalam daftar yang disalin, jadi .env, database, dan akun lokal tidak ikut.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = __dirname;
const out = path.join(root, 'acs-ubuntu');
const FILES = {
    'install.sh': 'ubuntu/install.sh',
    'README.md': 'ubuntu/README.md',
    'nginx-panel.conf.contoh': 'ubuntu/nginx-panel.conf.contoh',
    'buka-panel.sh': 'ubuntu/buka-panel.sh',
    'update.sh': 'ubuntu/update.sh',
    'build/acs-linux-amd64': 'build/acs-linux-amd64',
    'build/acs-linux-arm64': 'build/acs-linux-arm64',
    'engine/server.js': 'engine/server.js',
    'engine/soap.js': 'engine/soap.js',
    'engine/xml.js': 'engine/xml.js',
    'engine/model.js': 'engine/model.js',
    'engine/store.js': 'engine/store.js',
    'engine/connreq.js': 'engine/connreq.js',
    'web/templates/index.html': 'web/templates/index.html',
    'panel/server.js': 'panel/server.js',
    'panel/cwmp-gate.js': 'panel/cwmp-gate.js',
    'panel/cwmpauth.js': 'panel/cwmpauth.js',
    'panel/public/cwmp.js': 'panel/public/cwmp.js',
    'panel/vparams.js': 'panel/vparams.js',
    'panel/registry.js': 'panel/registry.js',
    'panel/README.md': 'panel/README.md',
    'panel/public/index.html': 'panel/public/index.html',
    'panel/public/icons.js': 'panel/public/icons.js',
    'panel/public/catalog.js': 'panel/public/catalog.js',
    'panel/public/dashboard.js': 'panel/public/dashboard.js',
    'panel/public/app.js': 'panel/public/app.js',
    'panel/public/app.css': 'panel/public/app.css'
};

fs.rmSync(out, { recursive: true, force: true });
for (const [to, from] of Object.entries(FILES)) {
    const dest = path.join(out, to);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    let data = fs.readFileSync(path.join(root, from));
    // skrip & konfigurasi harus berakhiran baris Linux
    if (/\.(sh|contoh)$/.test(to)) data = Buffer.from(data.toString('utf8').replace(/\r\n/g, '\n'));
    fs.writeFileSync(dest, data);
}
// pemilik file di arsip dijadikan root: uid Windows tidak bisa dipasang di CT/LXC (tar gagal)
const gnu = execFileSync('tar', ['--version']).toString().includes('GNU');
const owner = gnu ? ['--owner=0', '--group=0', '--numeric-owner'] : ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root'];
execFileSync('tar', [...owner, '-czf', 'acs-ubuntu.tar.gz', 'acs-ubuntu'], { cwd: root });
const size = (fs.statSync(path.join(root, 'acs-ubuntu.tar.gz')).size / 1048576).toFixed(1);
console.log(`Folder : ${out}\nArsip  : ${out}.tar.gz (${size} MB, ${Object.keys(FILES).length} berkas)`);
