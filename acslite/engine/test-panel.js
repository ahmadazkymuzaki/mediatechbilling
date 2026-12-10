/** Rangkaian utuh: ONU tiruan -> gerbang CWMP -> mesin ACS <- panel. Jalankan: node test-panel.js */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Cpe, IGD } = require('./sim');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-chain-'));
const base = 7800 + Math.floor(Math.random() * 80);
const ENGINE = base, GATE = base + 100, PANEL = base + 200;
const KEY = crypto.randomBytes(16).toString('hex'), PASS = crypto.randomBytes(9).toString('hex');
const salt = crypto.randomBytes(16).toString('hex');
fs.writeFileSync(path.join(dir, 'users.json'), JSON.stringify([{ id: 'a1', username: 'admin', role: 'admin', salt, hash: crypto.scryptSync(PASS, Buffer.from(salt, 'hex'), 64).toString('hex'), createdAt: new Date().toISOString() }]));
let passed = 0;
const kids = [];
const check = (name, ok) => { if (ok) passed++; else process.exitCode = 1; console.log(ok ? '  ok  ' : '  FAIL', name); };
const start = (args, env, ready) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--no-warnings', ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
    kids.push(p);
    p.stdout.on('data', d => { if (String(d).includes(ready)) resolve(); });
    p.on('exit', () => reject(new Error(args[0] + ' mati')));
});

(async () => {
    await start([path.join(__dirname, 'server.js')], { ENGINE_API_KEY: KEY, ENGINE_PORT: ENGINE, ENGINE_DATA: path.join(dir, 'engine') }, 'Mesin ACS Lite');
    await start([path.join(__dirname, '../panel/cwmp-gate.js'), '127.0.0.1'], { GATE_PORT: GATE, GATE_UPSTREAM_PORT: ENGINE, CWMP_DB: path.join(dir, 'cwmp.db') }, 'Gerbang CWMP');

    let cookie = '';
    const call = async (p, body) => {
        const r = await fetch(`http://127.0.0.1:${PANEL}${p}`, { method: body ? 'POST' : 'GET', headers: { 'x-requested-with': 'panel', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
        return { status: r.status, text, data: text ? JSON.parse(text) : null };
    };
    const engineTasks = async () => (await (await fetch(`http://127.0.0.1:${ENGINE}/api/tasks`, { headers: { 'X-API-Key': KEY } })).json()).data;

    const cpe = new Cpe(`http://127.0.0.1:${GATE}/`, 'CHAIN-ABCD');
    check('ONU melapor lewat gerbang', await cpe.session(['1 BOOT']) === 204);
    // panel dinyalakan setelah ONU melapor: daftar perangkatnya di-cache 5 detik
    await start([path.join(__dirname, '../panel/server.js')], { PANEL_DATA: dir, PANEL_PORT: PANEL, ACS_UPSTREAM: 'http://127.0.0.1:' + ENGINE, ACS_API_KEY: KEY, PANEL_SETTLE_MS: '200', PANEL_GAP_MS: '0', PANEL_STATS_MS: '0' }, 'ACS Panel:');
    check('login panel', (await call('/api/login', { username: 'admin', password: PASS })).status === 200);
    const list = await call('/api/devices');
    check('panel menampilkan perangkat dari mesin baru', list.data.total === 1 && /CHAIN-ABCD/.test(list.text));
    const det = await call('/api/devices/CHAIN-ABCD');
    check('detail: WiFi bisa diubah, tanpa password', det.status === 200 && det.data.canWifi === true && !/rahasia/.test(det.text));

    check('panel menerima ubah WiFi', (await call('/api/devices/CHAIN-ABCD/wifi', { ssid: 'MediaTech', password: 'sandi-wifi-uji' })).status === 200);
    await cpe.session();
    check('ONU menerima SSID dan password', cpe.value(IGD + 'LANDevice.1.WLANConfiguration.1.SSID') === 'MediaTech' && cpe.value(IGD + 'LANDevice.1.WLANConfiguration.1.KeyPassphrase') === 'sandi-wifi-uji');
    check('tugas tercatat selesai', (await engineTasks())[0].status === 'completed');

    check('panel menerima reboot', (await call('/api/devices/CHAIN-ABCD/reboot', { confirm: 'ABCD' })).status === 200);
    await cpe.session();
    await cpe.session(['1 BOOT', 'M Reboot']);
    check('reboot terkonfirmasi', (await engineTasks()).find(t => t.name === 'Reboot').status === 'completed');
    cpe.agent.destroy();
    console.log(`\n${passed} pengujian lolos`);
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { for (const k of kids) k.kill(); setTimeout(() => process.exit(), 500).unref(); });
