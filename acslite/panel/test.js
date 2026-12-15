/**
 * Uji panel dengan ACS tiruan (tanpa modem, tanpa data asli). Jalankan: node test.js
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-panel-'));
const pw = () => crypto.randomBytes(9).toString('hex');
const adminPass = pw(), opPass = pw(), viewPass = pw();
const salt = crypto.randomBytes(16).toString('hex');
fs.writeFileSync(path.join(dir, 'users.json'), JSON.stringify([{ id: 'a1', username: 'admin', role: 'admin', salt, hash: crypto.scryptSync(adminPass, Buffer.from(salt, 'hex'), 64).toString('hex'), createdAt: new Date().toISOString() }]));

const W = 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.';
const device = (sn, model) => ({
    serial_number: sn, product_class: model, manufacturer: 'UJI', last_inform_time: new Date().toISOString(),
    connection_request_password: 'RAHASIA-CR', rx_power: '-21', temperature: '50',
    wifi_services: { a: { ssid_path: W + 'SSID', password_path: W + 'KeyPassphrase' } }, wan_services: {},
    parameters: { [W + 'SSID']: 'Lama', [W + 'KeyPassphrase']: 'RAHASIA-WIFI' }
});
const devices = [device('SN-0000ABCD', 'F663NV9'), device('SN-0000EF01', 'LAIN')];
const WC = 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.';
Object.assign(devices[0].parameters, {
    [WC + '2.WANPPPConnection.1.X_CT-COM_ServiceList']: 'TR069,INTERNET', [WC + '2.WANPPPConnection.1.ConnectionType']: 'IP_Routed', [WC + '2.WANPPPConnection.1.Username']: 'kelola',
    [WC + '2.X_CT-COM_WANEponLinkConfig.VLANIDMark']: '0',
    [WC + '3.WANPPPConnection.1.X_CT-COM_ServiceList']: 'INTERNET', [WC + '3.WANPPPConnection.1.ConnectionType']: 'PPPoE_Bridged', [WC + '3.WANPPPConnection.1.Username']: '',
    [WC + '3.X_CT-COM_WANEponLinkConfig.VLANIDMark']: '115'
});
const tasks = [];
let mockCommit = { sha: 'def5678901234567890abcdef1234567890abcde', commit: { message: 'fix: contoh pembaruan\nbaris kedua', committer: { date: '2026-12-15T00:00:00Z' } } };
const mock = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/mock-github') return res.end(JSON.stringify(mockCommit));
    if (req.headers['x-api-key'] !== 'kunci-uji') { res.writeHead(401); return res.end(); }
    if (u.pathname === '/api/devices') return res.end(JSON.stringify({ data: devices, meta: { total: 2, total_pages: 1 } }));
    if (u.pathname === '/api/refresh' && u.searchParams.get('sn') === 'SN-0000EF01') { res.writeHead(502); return res.end('401 Unauthorized'); }
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
        if (u.pathname === '/api/tasks') {
            const t = { sn: u.searchParams.get('sn'), ...JSON.parse(body) };
            tasks.push(t);
            const d = devices.find(x => x.serial_number === t.sn);
            if (d && d.tree && t.name === 'GetParameterValues') { // meniru acslite: hasil digabung, nama tak ada diabaikan
                for (const n of t.payload.parameter_names) for (const k of Object.keys(d.tree)) if (n.endsWith('.') ? k.startsWith(n) : k === n) d.parameters[k] = d.tree[k];
                d.last_inform_time = new Date().toISOString();
            }
        }
        res.end('{}');
    });
});

const dbText = sql => {
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(path.join(dir, 'panel.db'));
    try { return JSON.stringify(d.prepare(sql).all()); } finally { d.close(); }
};
const PORT = 7601;
let passed = 0, proc;
const check = (name, ok) => { if (ok) passed++; else process.exitCode = 1; console.log(ok ? '  ok  ' : '  FAIL', name); };
async function call(p, { method = 'GET', body, cookie, headers = {} } = {}) {
    const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method, headers: { 'x-requested-with': 'panel', ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, text, json: () => JSON.parse(text), cookie: (r.headers.get('set-cookie') || '').split(';')[0], setCookie: r.headers.get('set-cookie') || '' };
}
const login = (username, password) => call('/api/login', { method: 'POST', body: { username, password } });

// implementasi TOTP tersendiri, dicek dengan vektor uji RFC 6238
function totp(secret, step) {
    let n = 0n;
    for (const c of secret) n = n * 32n + BigInt('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c));
    const key = Buffer.from(n.toString(16).padStart(secret.length * 5 / 4, '0'), 'hex');
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(step));
    const mac = require('crypto').createHmac('sha1', key).update(msg).digest();
    return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
}

(async () => {
    check('TOTP sesuai RFC 6238', totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1) === '287082');
    fs.mkdirSync(path.join(dir, 'update', 'minta'), { recursive: true });
    await new Promise(r => mock.listen(0, '127.0.0.1', r));
    proc = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, PANEL_DATA: dir, PANEL_PORT: PORT, ACS_UPSTREAM: 'http://127.0.0.1:' + mock.address().port, ACS_API_KEY: 'kunci-uji', PANEL_SETTLE_MS: '200', PANEL_GAP_MS: '0', PANEL_CACHE_MS: '5000', BILLING_API_TOKEN: 'token-uji-integrasi-billing-0123456789', PANEL_STATS_MS: '0', PANEL_SAMPLE_MS: '1', PANEL_HOSTS: 'acs.contoh.test', UPDATE_DIR: path.join(dir, 'update'), UPDATE_CHECK_URL: 'http://127.0.0.1:' + mock.address().port + '/mock-github' } });
    await new Promise((ok, no) => { proc.stdout.on('data', d => { if (String(d).includes('ACS Panel:')) ok(); }); proc.on('exit', () => no(new Error('server mati'))); proc.stderr.on('data', d => process.stderr.write(d)); });

    check('data lama dipindahkan ke SQLite', fs.existsSync(path.join(dir, 'users.json.imported')) && dbText('SELECT username FROM users').includes('admin'));
    const viaHost = (host, origin, extra = {}, headers = {}) => new Promise(done => {
        const body = JSON.stringify({ username: 'admin', password: adminPass, ...extra });
        require('http').request({ host: '127.0.0.1', port: PORT, method: 'POST', path: '/api/login', headers: { ...headers, host, origin, 'x-requested-with': 'panel', 'content-length': Buffer.byteLength(body) } }, r => { r.resume(); done({ status: r.statusCode, cookie: String(r.headers['set-cookie']) }); }).end(body);
    });
    check('lewat domain tanpa 2FA ditolak', (await viaHost('acs.contoh.test', 'https://acs.contoh.test')).status === 403);
    const kunci = require('child_process').execFileSync(process.execPath, [path.join(__dirname, 'server.js'), '2fa', 'admin'], { env: { ...process.env, PANEL_DATA: dir } }).toString().match(/^ {4}([A-Z2-7 ]+)$/m)[1].replace(/ /g, '');
    const kode = totp(kunci, Math.floor(Date.now() / 30000));
    const dom = await viaHost('acs.contoh.test', 'https://acs.contoh.test', { code: kode });
    check('domain terdaftar + 2FA diterima dengan cookie Secure', dom.status === 200 && /; Secure/.test(dom.cookie));
    check('kode 2FA tidak bisa dipakai ulang', (await viaHost('acs.contoh.test', 'https://acs.contoh.test', { code: kode })).status === 401);
    check('lewat domain tanpa kode ditolak', (await viaHost('acs.contoh.test', 'https://acs.contoh.test')).status === 401);
    check('lewat proxy tidak boleh mengaku localhost', (await viaHost('127.0.0.1:' + PORT, 'http://127.0.0.1:' + PORT, {}, { 'x-real-ip': '203.0.113.9' })).status === 421);
    check('domain tak dikenal ditolak', (await viaHost('jahat.test', 'https://jahat.test')).status === 421);
    check('origin http pada domain ditolak', (await viaHost('acs.contoh.test', 'http://acs.contoh.test')).status === 403);
    check('tanpa login ditolak', (await call('/api/devices')).status === 401);
    check('password salah ditolak', (await login('admin', 'salah-salah-salah')).status === 401);
    const a = await login('admin', adminPass);
    check('login admin, cookie HttpOnly + SameSite', a.status === 200 && /HttpOnly; SameSite=Strict/.test(a.setCookie));
    const admin = a.cookie;

    const list = await call('/api/devices', { cookie: admin });
    check('daftar perangkat', list.json().total === 2);
    const det = await call('/api/devices/SN-0000ABCD', { cookie: admin });
    check('password perangkat tidak dikirim ke browser', det.status === 200 && !/RAHASIA/.test(det.text + list.text));
    // hanya host dengan Active=1/true yang ditampilkan (lease DHCP lama Active=0 disaring)
    const HP = 'InternetGatewayDevice.LANDevice.1.Hosts.Host.';
    Object.assign(devices[0].parameters, {
        [HP + '1.HostName']: 'HP-Aktif', [HP + '1.IPAddress']: '192.168.1.4', [HP + '1.MACAddress']: 'AA:BB:CC:00:00:01', [HP + '1.InterfaceType']: '802.11', [HP + '1.Active']: '1',
        [HP + '2.HostName']: 'HP-Lama', [HP + '2.IPAddress']: '192.168.1.5', [HP + '2.MACAddress']: 'AA:BB:CC:00:00:02', [HP + '2.InterfaceType']: '802.11', [HP + '2.Active']: '0'
    });
    const detHosts = (await call('/api/devices/SN-0000ABCD', { cookie: admin })).json().hosts;
    check('host tersambung hanya menampilkan yang Active=1', detHosts.length === 1 && detHosts[0].HostName === 'HP-Aktif');

    check('tanpa header panel ditolak (CSRF)', (await call('/api/users', { method: 'POST', cookie: admin, headers: { 'x-requested-with': '' }, body: {} })).status === 403);
    check('Origin asing ditolak', (await call('/api/users', { method: 'POST', cookie: admin, headers: { origin: 'http://evil.test' }, body: {} })).status === 403);

    for (const [n, role, p] of [['op', 'operator', opPass], ['lihat', 'viewer', viewPass]]) {
        check('tambah pengguna ' + role, (await call('/api/users', { method: 'POST', cookie: admin, body: { username: n + 'user', role, password: p } })).status === 200);
    }
    check('password pendek ditolak', (await call('/api/users', { method: 'POST', cookie: admin, body: { username: 'abc', role: 'viewer', password: 'pendek' } })).status === 400);
    check('admin terakhir tidak bisa diturunkan', (await call('/api/users/a1', { method: 'PUT', cookie: admin, body: { role: 'viewer' } })).status === 400);
    const op = (await login('opuser', opPass)).cookie;
    const viewer = (await login('lihatuser', viewPass)).cookie;
    check('viewer tidak bisa reboot', (await call('/api/devices/SN-0000ABCD/reboot', { method: 'POST', cookie: viewer, body: { confirm: 'ABCD' } })).status === 403);
    check('operator tidak bisa kelola pengguna', (await call('/api/users', { cookie: op })).status === 403);

    const tpl = { name: 'WiFi standar', model: 'F663', params: [{ path: W + 'SSID', value: 'MT-{{serial4}}' }, { path: W + 'KeyPassphrase', value: 'sandi-contoh-123' }] };
    check('operator tidak bisa membuat template', (await call('/api/templates', { method: 'POST', cookie: op, body: tpl })).status === 403);
    check('template tidak boleh mengubah ACS URL', (await call('/api/templates', { method: 'POST', cookie: admin, body: { name: 'jahat', params: [{ path: 'InternetGatewayDevice.ManagementServer.URL', value: 'x' }] } })).status === 400);
    const t = (await call('/api/templates', { method: 'POST', cookie: admin, body: tpl })).json();
    const tl = await call('/api/templates', { cookie: viewer });
    check('nilai rahasia template disamarkan', !tl.text.includes('sandi-contoh-123'));
    const kept = await call('/api/templates/' + t.id, { method: 'PUT', cookie: admin, body: { ...tpl, params: tl.json()[0].params } });
    check('simpan ulang mempertahankan rahasia', kept.status === 200 && dbText('SELECT data FROM templates').includes('sandi-contoh-123'));

    check('template tidak boleh mematikan lapor berkala', (await call('/api/templates', { method: 'POST', cookie: admin, body: { name: 'mati', params: [{ path: 'InternetGatewayDevice.ManagementServer.PeriodicInformEnable', value: '0' }] } })).status === 400);
    check('URL rusak ditolak rapi', (await call('/api/devices/%E0%A4%A', { cookie: admin })).status === 400);

    const serials = ['SN-0000ABCD', 'SN-0000EF01'];
    const before = tasks.length;
    const pre = (await call(`/api/templates/${t.id}/preview`, { method: 'POST', cookie: op, body: { serials } })).json();
    check('pratinjau tidak mengirim apa pun', tasks.length === before && pre.items[0].values[W + 'SSID'] === 'MT-ABCD' && pre.items[1].skip === 'model tidak cocok');
    await call(`/api/templates/${t.id}/apply`, { method: 'POST', cookie: op, body: { serials } });
    check('terapkan hanya ke model yang cocok', tasks.length === before + 1 && tasks.at(-1).sn === 'SN-0000ABCD' && tasks.at(-1).payload.parameters[W + 'KeyPassphrase'] === 'sandi-contoh-123');
    check('lebih dari 20 perangkat ditolak', (await call(`/api/templates/${t.id}/apply`, { method: 'POST', cookie: op, body: { serials: Array.from({ length: 21 }, (_, i) => 'X' + i) } })).status === 400);

    check('reboot kode salah ditolak', (await call('/api/devices/SN-0000ABCD/reboot', { method: 'POST', cookie: op, body: { confirm: '0000' } })).status === 400);
    await call('/api/devices/SN-0000ABCD/reboot', { method: 'POST', cookie: op, body: { confirm: 'abcd' } });
    check('reboot terkirim', tasks.at(-1).name === 'Reboot');
    const beforeSummon = tasks.length;
    const smPanel = await call('/api/devices/SN-0000ABCD/summon', { method: 'POST', cookie: op, body: {} });
    check('summon dari panel: operator boleh, tanpa membuat tugas', smPanel.status === 200 && smPanel.json().answered === true && tasks.length === beforeSummon);
    check('summon dari panel: viewer ditolak', (await call('/api/devices/SN-0000ABCD/summon', { method: 'POST', cookie: viewer, body: {} })).status === 403);
    await call('/api/devices/SN-0000ABCD/wifi', { method: 'POST', cookie: op, body: { ssid: 'Baru', password: 'sandi-wifi-baru' } });
    check('ubah WiFi terkirim', tasks.at(-2).payload.parameters[W + 'SSID'] === 'Baru');
    check('nama WiFi dibaca balik', tasks.at(-1).name === 'GetParameterValues' && tasks.at(-1).payload.parameter_names[0] === W + 'SSID');
    // WiFi awalnya tanpa password (BeaconType=None): otomatis aktifkan WPA2 (11i) saat mengisi password
    devices[0].parameters[W + 'BeaconType'] = 'None';
    devices[0].parameters[W + 'IEEE11iAuthenticationMode'] = 'PSKAuthentication';
    devices[0].parameters[W + 'IEEE11iEncryptionModes'] = 'TKIPandAESEncryption';
    await call('/api/devices/SN-0000ABCD/param', { method: 'POST', cookie: op, body: { id: 'builtin:wlan_pass', value: 'sandi-baru-123' } });
    check('isi password saat WiFi Open ikut mengaktifkan BeaconType=11i', tasks.at(-2).payload.parameters[W + 'BeaconType'] === '11i' && tasks.at(-2).payload.parameters[W + 'KeyPassphrase'] === 'sandi-baru-123' && tasks.at(-1).payload.parameter_names.includes(W + 'BeaconType'));
    devices[0].parameters[W + 'BeaconType'] = 'WPAand11i';
    await call('/api/devices/SN-0000ABCD/param', { method: 'POST', cookie: op, body: { id: 'builtin:wlan_pass', value: 'sandi-baru-456' } });
    check('isi password saat sudah WPA tidak menimpa BeaconType', tasks.at(-1).name === 'SetParameterValues' && !(W + 'BeaconType' in tasks.at(-1).payload.parameters));
    delete devices[0].parameters[W + 'BeaconType'];

    const wans = (await call('/api/devices/SN-0000ABCD', { cookie: admin })).json().wans;
    check('daftar WAN & tanda manajemen', wans.length === 2 && wans[0].management && !wans[1].management && wans[1].vlan === '115');
    const wanCall = (cookie, body) => call('/api/devices/SN-0000ABCD/wan', { method: 'POST', cookie, body });
    check('operator ubah VLAN WAN bridge', (await wanCall(op, { id: WC + '3.WANPPPConnection.1.', vlan: '200' })).status === 200 &&
        tasks.at(-1).payload.parameters[WC + '3.X_CT-COM_WANEponLinkConfig.VLANIDMark'] === '200' && tasks.at(-1).payload.parameters[WC + '3.X_CT-COM_WANEponLinkConfig.Mode'] === '2');
    check('VLAN di luar rentang ditolak', (await wanCall(op, { id: WC + '3.WANPPPConnection.1.', vlan: '5000' })).status === 400);
    const mgmt = { id: WC + '2.WANPPPConnection.1.', username: 'baru', password: 'sandi-pppoe-uji' };
    check('operator tidak bisa ubah WAN manajemen', (await wanCall(op, mgmt)).status === 403);
    check('admin tanpa kode konfirmasi ditolak', (await wanCall(admin, mgmt)).status === 400);
    check('admin dengan konfirmasi berhasil', (await wanCall(admin, { ...mgmt, confirm: 'abcd' })).status === 200);
    const addWan = await call('/api/devices/SN-0000ABCD/wan/add', { method: 'POST', cookie: op, body: { mode: 'pppoe', service: 'INTERNET', vlan: '0', username: 'userbaru', password: 'sandi-wan-baru', nat: true, ports: ['LAN1', 'SSID3'] } });
    const addTask = tasks.at(-1);
    const setParams = addTask.payload.then[0].payload.then[0].payload.parameters;
    check('tambah WAN mengirim rantai AddObject + Mode=0 untag + Port Binding', addWan.status === 200 && addTask.name === 'AddObject' && setParams['InternetGatewayDevice.WANDevice.1.WANConnectionDevice.{i}.X_CT-COM_WANEponLinkConfig.Mode'] === '0' && setParams['InternetGatewayDevice.WANDevice.1.WANConnectionDevice.{i}.WANPPPConnection.{j}.X_CT-COM_LanInterface'] === 'InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1,InternetGatewayDevice.LANDevice.1.WLANConfiguration.3');
    check('tambah WAN: layanan TR069 ditolak', (await call('/api/devices/SN-0000ABCD/wan/add', { method: 'POST', cookie: op, body: { mode: 'bridge', service: 'TR069', vlan: '10' } })).status === 400);

    const wt = (await call('/api/templates', { method: 'POST', cookie: admin, body: { name: 'VLAN bridge', params: [{ path: '{wanlink:bridge}X_CT-COM_WANEponLinkConfig.VLANIDMark', value: '300' }] } })).json();
    await call(`/api/templates/${wt.id}/apply`, { method: 'POST', cookie: op, body: { serials: ['SN-0000ABCD'] } });
    check('placeholder WAN diterjemahkan ke WAN bridge', tasks.at(-1).payload.parameters[WC + '3.X_CT-COM_WANEponLinkConfig.VLANIDMark'] === '300');
    const mt = (await call('/api/templates', { method: 'POST', cookie: admin, body: { name: 'WAN manajemen', params: [{ path: WC + '2.WANPPPConnection.1.Username', value: 'x' }] } })).json();
    const count = tasks.length;
    await call(`/api/templates/${mt.id}/apply`, { method: 'POST', cookie: op, body: { serials: ['SN-0000ABCD'], allowManagement: true } });
    check('template tidak bisa menyentuh WAN manajemen oleh operator', tasks.length === count);
    await call(`/api/templates/${mt.id}/apply`, { method: 'POST', cookie: admin, body: { serials: ['SN-0000ABCD'] } });
    check('admin pun harus mengizinkan secara eksplisit', tasks.length === count);

    Object.assign(devices[0].parameters, {
        [WC + '2.WANPPPConnection.1.Password']: 'sandi-pppoe-rahasia', [WC + '2.WANPPPConnection.1.ExternalIPAddress']: '10.9.8.7', [WC + '2.WANPPPConnection.1.ConnectionStatus']: 'Disconnected',
        'InternetGatewayDevice.WANDevice.1.X_CT-COM_EponInterfaceConfig.RXPower': '7413', 'InternetGatewayDevice.WANDevice.1.X_CT-COM_EponInterfaceConfig.TransceiverTemperature': '14636',
        'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.TotalAssociations': '2', 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.TotalAssociations': '3'
    });
    await new Promise(r => setTimeout(r, 5100)); // cache perangkat
    const vdet = (await call('/api/devices/SN-0000ABCD', { cookie: admin })).json();
    const val = k => vdet.virtual.find(v => v.key === k);
    check('parameter virtual dihitung', val('rx_power').value === -1.3 && val('temperature').value === 57 && val('active_devices').value === 5 && val('ip_tr069').value === '10.9.8.7');
    check('rahasia hanya penanda', val('pppoe_pass').has === true && val('pppoe_pass').value === null && !JSON.stringify(vdet).includes('sandi-pppoe-rahasia'));
    const reveal = c => call('/api/devices/SN-0000ABCD/reveal', { method: 'POST', cookie: c, body: { key: 'pppoe_pass' } });
    check('operator tidak bisa lihat rahasia', (await reveal(op)).status === 403);
    check('admin bisa lihat rahasia', (await reveal(admin)).json().value === 'sandi-pppoe-rahasia');
    const dl = (await call('/api/devices', { cookie: admin })).json();
    check('kolom daftar mengikuti parameter virtual', dl.columns.some(c => c.key === 'rx_power') && !dl.columns.some(c => /pass/.test(c.key)));
    const exp = await call('/api/export', { cookie: admin });
    check('ekspor tanpa rahasia', exp.status === 200 && exp.json().rows.length === 2 && !exp.text.includes('sandi-pppoe-rahasia'));
    check('kendala: WAN putus terdeteksi', (await call('/api/issues', { cookie: admin })).json().some(i => i.sn === 'SN-0000ABCD' && /WAN/.test(i.text)));
    const base = (await call('/api/vparams', { cookie: admin })).json();
    const sneaky = { key: 'bocor', label: 'Bocor', paths: [WC + '2.WANPPPConnection.1.Password'], type: 'text', secret: false, list: true };
    check('operator tidak bisa ubah parameter virtual', (await call('/api/vparams', { method: 'PUT', cookie: op, body: { list: [sneaky] } })).status === 403);
    check('path tidak valid ditolak', (await call('/api/vparams', { method: 'PUT', cookie: admin, body: { list: [{ ...sneaky, paths: ['/etc/passwd'] }] } })).status === 400);
    await call('/api/vparams', { method: 'PUT', cookie: admin, body: { list: [...base.list, sneaky] } });
    const forced = (await call('/api/vparams', { cookie: admin })).json().list.find(v => v.key === 'bocor');
    check('path rahasia dipaksa jadi rahasia', forced.secret === true && forced.list === false);
    check('reset ke bawaan', (await call('/api/vparams', { method: 'DELETE', cookie: admin })).status === 200 && (await call('/api/vparams', { cookie: admin })).json().custom === false);

    const st = (await call('/api/status', { cookie: admin })).json();
    check('status koneksi ACS', st.ok === true && st.devices === 2);
    check('status perlu login', (await call('/api/status')).status === 401);
    const asc = (await call('/api/devices?sort=sn&dir=asc', { cookie: admin })).json().data.map(d => d.sn);
    const desc = (await call('/api/devices?sort=sn&dir=desc', { cookie: admin })).json().data.map(d => d.sn);
    check('sorting naik dan turun', asc[0] < asc[1] && desc[0] === asc[1]);
    check('nilai kosong di bawah saat diurutkan', (await call('/api/devices?sort=rx_power&dir=asc', { cookie: admin })).json().data[0].v.rx_power !== null);
    check('kendala punya kategori', (await call('/api/issues', { cookie: admin })).json().every(i => i.category));
    check('contoh nilai tanpa rahasia', (await call('/api/vparams', { cookie: admin })).json().list.every(v => !v.secret || v.sample === null));
    check('berkas ikon tersaji', (await call('/icons.js')).status === 200);

    /* ----- katalog multi-vendor ----- */
    const IGD = 'InternetGatewayDevice.', INFO = IGD + 'DeviceInfo.';
    const multi = (sn, manufacturer, model, sw, tree) => {
        const d = { serial_number: sn, manufacturer, product_class: model, oui: 'AABBCC', last_inform_time: new Date().toISOString(), wifi_services: {}, wan_services: {},
            parameters: { [INFO + 'SoftwareVersion']: sw, [INFO + 'HardwareVersion']: 'H1' } };
        d.tree = { ...d.parameters, [INFO + 'UpTime']: '100', ...tree };
        devices.push(d);
        return d;
    };
    const HW_RX = IGD + 'WANDevice.1.X_VENDORB_Optic.RxLevel', LED = INFO + 'X_VENDORA_Led', KEY = INFO + 'X_VENDORA_AdminKey';
    multi('SN-ZTE-1111', 'ZTE', 'F663NV9', 'V1', { [W + 'SSID']: 'satu', [LED]: 'on', [KEY]: 'RAHASIA-KUSTOM', [IGD + 'WANDevice.1.WANCommonInterfaceConfig.WANAccessType']: 'EPON' });
    multi('SN-ZTE-2222', 'ZTE', 'F670L', 'V1', { [W + 'SSID']: 'dua' });
    multi('SN-HWW-3333', 'HUAWEI', 'HG8245', 'V3', { [W + 'SSID']: 'tiga', [HW_RX]: '-19.5' });
    multi('SN-UNK-4444', 'ACME', 'XYZ-1', 'V0', {});
    multi('SN-ZTE-5555', 'ZTE', 'F663NV9', 'V2', { [W + 'SSID']: 'lima' });
    await new Promise(r => setTimeout(r, 5100));

    const post = (p, body, cookie = admin) => call(p, { method: 'POST', cookie, body });
    const get = async (p, cookie = admin) => (await call(p, { cookie })).json();
    const zte = (await post('/api/vendors', { name: 'ZTE', match: 'zte' })).json();
    const huawei = (await post('/api/vendors', { name: 'Huawei', match: 'huawei' })).json();
    check('viewer tidak bisa membuat kategori', (await post('/api/vendors', { name: 'Lain' }, viewer)).status === 403);
    const m663 = (await post('/api/models', { vendorId: zte.id, productClass: 'F663NV9' })).json();
    check('model ganda ditolak', (await post('/api/models', { vendorId: zte.id, productClass: 'f663nv9' })).status === 409);
    await post('/api/models', { vendorId: zte.id, productClass: 'F670L' });
    const mhw = (await post('/api/models', { vendorId: huawei.id, productClass: 'HG8245' })).json();
    check('kategori yang dipakai tidak bisa dihapus', (await call('/api/vendors/' + zte.id, { method: 'DELETE', cookie: admin })).status === 409);

    const detailOf = sn => get('/api/devices/' + sn);
    const feat = (d, key) => d.features.find(x => x.key === key);
    let d1 = await detailOf('SN-ZTE-1111');
    check('vendor & model dikenali', d1.vendor.name === 'ZTE' && d1.modelInfo.name === 'F663NV9');
    check('dua model satu vendor', (await detailOf('SN-ZTE-2222')).modelInfo.name === 'F670L');
    check('vendor kedua', (await detailOf('SN-HWW-3333')).vendor.name === 'Huawei');
    const unk = await detailOf('SN-UNK-4444');
    check('model tak dikenal = Generic', unk.vendor.id === 'generic' && unk.modelInfo === null);
    check('sebelum discovery: belum diketahui, bukan kosong', feat(d1, 'ssid').status === 'unknown');

    const scan = async sn => { const r = await post(`/api/devices/${sn}/discover`, {}, admin); await new Promise(x => setTimeout(x, 400)); return r; };
    check('viewer tidak bisa discovery', (await post('/api/devices/SN-ZTE-1111/discover', {}, viewer)).status === 403);
    const sent = tasks.length;
    check('discovery terkirim', (await scan('SN-ZTE-1111')).status === 200);
    check('satu cabang per permintaan', tasks.slice(sent).length >= 5 && tasks.slice(sent).every(t => t.name === 'GetParameterValues' && t.payload.parameter_names.length === 1));
    d1 = await detailOf('SN-ZTE-1111');
    check('parameter tersedia = supported', feat(d1, 'ssid').status === 'supported' && feat(d1, 'ssid').value === 'satu' && !!d1.discovery.at);
    check('parameter tak tersedia = unsupported', feat(d1, 'rx_power').status === 'unsupported' && feat(d1, 'rx_power').value === null);
    check('firmware beda tidak mewarisi hasil', feat(await detailOf('SN-ZTE-5555'), 'rx_power').status === 'unknown');

    const common = { label: 'LED', category: 'system', type: 'text', access: 'rw', paths: [LED] };
    const led = (await post('/api/registry', { ...common, key: 'led', modelId: m663.id, rules: { options: 'on,off' } })).json();
    const miss = (await post('/api/registry', { ...common, key: 'tidak_ada', label: 'Tidak ada', modelId: m663.id, paths: [INFO + 'X_TIDAK_ADA'] })).json();
    await post('/api/registry', { ...common, key: 'admin_key', label: 'Kunci admin', vendorId: zte.id, paths: [KEY], sensitive: true });
    check('path ACS tidak boleh dibuat baca/tulis', (await post('/api/registry', { ...common, key: 'jahat', paths: [IGD + 'ManagementServer.URL'] })).status === 400);
    check('parameter custom hanya untuk modelnya', !!feat(await detailOf('SN-ZTE-1111'), 'led') && !feat(await detailOf('SN-ZTE-2222'), 'led'));
    const write = (id, value, cookie = admin, sn = 'SN-ZTE-1111') => post(`/api/devices/${sn}/param`, { id, value }, cookie);
    check('custom belum diuji tidak bisa ditulis', (await write(led.id, 'off')).status === 409);
    check('parameter read-only ditolak', (await write('builtin:uptime', '1')).status === 403);

    const test = async id => { let r = (await post('/api/registry/test', { sn: 'SN-ZTE-1111', id })).json(); for (let i = 0; i < 5 && r.state === 'pending'; i++) { await new Promise(x => setTimeout(x, 300)); r = await get(`/api/registry/test?sn=SN-ZTE-1111&id=${id}`); } return r; };
    check('uji parameter berhasil', (await test(led.id)).state === 'ok');
    const failed = await test(miss.id);
    check('uji parameter gagal memberi alasan', failed.state === 'fail' && /tidak ada/.test(failed.reason));
    check('hasil gagal ditandai error', feat(await detailOf('SN-ZTE-1111'), 'tidak_ada').status === 'error');
    check('nilai di luar pilihan ditolak', (await write(led.id, 'kedip')).status === 400);
    check('tulis read-write berhasil', (await write(led.id, 'off')).status === 200 && tasks.at(-1).name === 'SetParameterValues' && tasks.at(-1).payload.parameters[LED] === 'off');
    check('viewer tidak bisa menulis', (await write(led.id, 'on', viewer)).status === 403);
    check('SSID bawaan bisa ditulis', (await write('builtin:ssid', 'Baru-Lagi')).status === 200);

    d1 = await detailOf('SN-ZTE-1111');
    const secretId = feat(d1, 'admin_key').id;
    const everywhere = JSON.stringify(d1) + (await call('/api/export', { cookie: admin })).text + (await call('/api/vparams', { cookie: admin })).text;
    check('parameter sensitif tidak bocor', !everywhere.includes('RAHASIA-KUSTOM') && feat(d1, 'admin_key').has === true);
    check('admin bisa membuka parameter sensitif', (await post('/api/devices/SN-ZTE-1111/reveal', { param: secretId })).json().value === 'RAHASIA-KUSTOM');
    await test(secretId);
    check('tulis parameter sensitif', (await write(secretId, 'sandi-kustom-baru')).status === 200);

    await post('/api/registry', { key: 'rx_power', label: 'RX Vendor B', category: 'optical', type: 'dbm', access: 'ro', vendorId: huawei.id, paths: [HW_RX] });
    await scan('SN-HWW-3333');
    const hw = await detailOf('SN-HWW-3333'); // sekaligus menyegarkan cache perangkat
    const row = (await get('/api/devices?q=SN-HWW-3333')).data[0];
    check('path vendor dipakai kolom RX tanpa ubah kode', row.v.rx_power === -19.5 && feat(hw, 'rx_power').level === 'vendor');
    await post('/api/registry', { key: 'rx_power', label: 'RX khusus HG8245', category: 'optical', type: 'dbm', access: 'ro', modelId: mhw.id, paths: [HW_RX] });
    check('prioritas model di atas vendor', feat(await detailOf('SN-HWW-3333'), 'rx_power').level === 'model');

    const catalog = await get('/api/catalog');
    check('model tak dikenal muncul untuk didaftarkan', catalog.detected.some(x => x.productClass === 'XYZ-1') && catalog.models.find(m => m.id === m663.id).devices === 3);
    check('daftar dukungan per model', (await get(`/api/models/${m663.id}/params`)).some(x => x.key === 'ssid' && x.status === 'supported'));
    check('registry berpaginasi', (await get('/api/registry?page=2')).page === 2 && (await get('/api/registry?q=led')).total === 1);
    check('auto discovery mati secara bawaan', catalog.autoDiscovery === false);

    /* ----- statistik dashboard ----- */
    const never = multi('SN-NIL-6666', 'ACME', 'BARU', 'V0', {});
    never.last_inform_time = '0001-01-01T00:00:00Z';
    Object.assign(devices.find(d => d.serial_number === 'SN-ZTE-2222'), { rx_power: '-26', temperature: '55' });
    const over = () => get('/api/overview?fresh=1');
    let o = await over();
    check('jumlah status = total perangkat', o.counts.total === devices.length && o.counts.online + o.counts.offline + o.counts.unknown === o.counts.total);
    check('belum pernah melapor = unknown', o.counts.unknown === 1 && o.conditions.neverReported === 1 && (await get('/api/devices?status=unknown')).total === 1 && (await get('/api/devices?status=offline')).data.every(d => d.seen));
    check('distribusi vendor dan model = total', [o.vendors, o.models].every(l => l.reduce((n, x) => n + x.count, 0) === o.counts.total) && o.vendors.some(v => v.name === 'ZTE'));
    check('dashboard tanpa data audit', !('recent' in o) && !/login|lihat rahasia/.test(JSON.stringify(o)));
    check('parameter bermasalah terhitung', o.conditions.paramProblem >= 1 && o.attention.length <= 8);
    const warnBefore = o.conditions.rxWarning, critBefore = o.conditions.rxCritical;
    const m670 = (await get('/api/catalog')).models.find(m => m.productClass === 'F670L');
    await post('/api/registry', { key: 'rx_power', label: 'RX F670L', category: 'optical', type: 'dbm', access: 'ro', modelId: m670.id, paths: [HW_RX], rules: { min: '-25', max: '-8' } });
    o = await over();
    check('ambang RX mengikuti aturan model', o.conditions.rxWarning === warnBefore - 1 && o.conditions.rxCritical === critBefore + 1);
    await new Promise(r => setTimeout(r, 20));
    o = await over();
    check('riwayat berisi pengukuran nyata', o.trend.length >= 2 && o.trend.at(-1).online === o.counts.online);
    check('status worker apa adanya', !!o.service.startedAt && o.service.autoDiscovery === false);

    /* ----- API integrasi Billing ----- */
    const BASE_I = '/api/integrations/billing';
    const bill = async (p, token = 'token-uji-integrasi-billing-0123456789', method = 'GET') => { const r = await fetch(`http://127.0.0.1:${PORT}${BASE_I}${p}`, { method, headers: token ? { Authorization: 'Bearer ' + token } : {} }); return { status: r.status, text: await r.text() }; };
    check('integrasi: tanpa token ditolak', (await bill('/health', '')).status === 401 && (await bill('/devices', 'salah')).status === 401);
    check('integrasi: cookie admin bukan token', (await call(BASE_I + '/devices', { cookie: admin })).status === 401);
    const health = JSON.parse((await bill('/health')).text);
    check('integrasi: health', health.ok && health.acs.ok && health.devices === devices.length);
    const page1 = await bill('/devices?per=2');
    const first = JSON.parse(page1.text);
    check('integrasi: daftar berhalaman', first.data.length === 2 && first.total === devices.length && first.pages === Math.ceil(devices.length / 2));
    const all = (await bill('/devices?per=500')).text;
    const rinci = JSON.parse((await bill('/devices/SN-ZTE-2222')).text);
    check('integrasi: data cache ikut dikirim', ['deviceId', 'mac', 'lanIp', 'uptime'].every(k => k in rinci) && Array.isArray(rinci.wifi) && Array.isArray(rinci.hosts));
    check('integrasi: tanpa password atau parameter mentah', !/password|Passphrase|PreSharedKey|rahasia|parameters/i.test(all));
    check('integrasi: detail dan 404', JSON.parse((await bill('/devices/SN-ZTE-2222')).text).sn === 'SN-ZTE-2222' && (await bill('/devices/TIDAK-ADA')).status === 404);
    check('integrasi: tulis ditolak', (await bill('/devices', undefined, 'POST')).status === 405);

    const log = await call('/api/audit', { cookie: admin });
    check('perubahan parameter tercatat tanpa nilai sensitif', /ubah parameter/.test(log.text) && /nilai tidak dicatat/.test(log.text) && !/sandi-kustom-baru|RAHASIA-KUSTOM/.test(log.text));
    check('audit mencatat aksi tanpa password', /reboot/.test(log.text) && /terapkan template/.test(log.text) && !/sandi-wifi-baru|sandi-contoh|sandi-pppoe|RAHASIA/.test(log.text));

    const cw = (p, body, cookie = admin) => call('/api/cwmp' + p, { method: body ? 'POST' : 'GET', cookie, body });
    check('CWMP: hanya admin', (await cw('', undefined, op)).status === 403 && (await cw('/rules', { scope: 'default', key: '', mode: 'amati' }, viewer)).status === 403);
    check('CWMP: wajib tanpa kredensial ditolak', (await cw('/rules', { scope: 'default', key: '', mode: 'wajib' })).status === 400);
    check('CWMP: simpan kredensial', (await cw('/creds', { scope: 'device', key: 'SN-0000ABCD', username: 'onu1', password: 'sandi-onu-rahasia' })).status === 200);
    check('CWMP: uji kredensial', (await cw('/test', { scope: 'device', key: 'SN-0000ABCD', username: 'onu1', password: 'sandi-onu-rahasia' })).json().ok === true);
    check('CWMP: wajib per perangkat setelah ada kredensial', (await cw('/rules', { scope: 'device', key: 'SN-0000ABCD', mode: 'wajib' })).status === 200);
    const ov = await cw('');
    check('CWMP: ringkasan tanpa password atau hash', ov.json().creds.length === 1 && !/sandi-onu|"hash"|"salt"/.test(ov.text));
    check('CWMP: audit tanpa password', /simpan kredensial CWMP/.test((await call('/api/audit', { cookie: admin })).text) && !/sandi-onu/.test((await call('/api/audit', { cookie: admin })).text));
    check('CWMP: halaman memuat skrip', (await call('/cwmp.js')).status === 200);

    const bt = (p, method = 'GET', cookie = admin) => call('/api/billing-token' + p, { method, cookie, body: method === 'POST' ? {} : undefined });
    check('token Billing: hanya admin', (await bt('', 'POST', op)).status === 403);
    const made = (await bt('', 'POST')).json().token;
    const healthWith = t => call('/api/integrations/billing/health', { headers: { authorization: 'Bearer ' + t } });
    check('token buatan UI diterima', /^[a-f0-9]{64}$/.test(made) && (await healthWith(made)).status === 200);
    check('token tidak bisa dibaca lagi', !(await bt('')).text.includes(made) && !fs.readFileSync(path.join(dir, 'billing-token.json'), 'utf8').includes(made));
    const tulis = (aksi, sn, body, key = 'kunci-idem-0000000001', token = made) => call('/api/integrations/billing/devices/' + sn + '/' + aksi, { method: 'POST', body, headers: { authorization: 'Bearer ' + token, 'idempotency-key': key } });
    check('tulis ditolak sebelum diizinkan', (await tulis('reboot', 'SN-0000ABCD', {})).status === 403);
    check('izin tulis hanya admin', (await call('/api/billing-token/write', { method: 'POST', cookie: viewer, body: { allow: true } })).status === 403);
    await call('/api/billing-token/write', { method: 'POST', cookie: admin, body: { allow: true } });
    check('token env tidak pernah bisa menulis', (await tulis('reboot', 'SN-0000ABCD', {}, 'kunci-idem-0000000002', 'token-uji-integrasi-billing-0123456789')).status === 403);
    const sebelum = tasks.length;
    const r1 = await tulis('reboot', 'SN-0000ABCD', {});
    const r2 = await tulis('reboot', 'SN-0000ABCD', {});
    check('reboot dari Billing terkirim sekali walau diulang', r1.status === 200 && r2.json().repeated === true && tasks.length === sebelum + 1 && tasks.at(-1).name === 'Reboot');
    const wifi = await tulis('wifi', 'SN-0000ABCD', { ssid: 'RumahBaru', password: 'sandi-rumah-123' }, 'kunci-idem-0000000003');
    const ditulis = tasks.filter(t => t.name === 'SetParameterValues').at(-1).payload.parameters;
    check('WiFi dari Billing hanya menulis SSID dan password', wifi.status === 200 && Object.keys(ditulis).every(k => /WLANConfiguration/.test(k)) && Object.values(ditulis).includes('RumahBaru'));
    check('password pendek ditolak', (await tulis('wifi', 'SN-0000ABCD', { password: '123' }, 'kunci-idem-0000000004')).status === 400);
    check('tanpa Idempotency-Key ditolak', (await tulis('reboot', 'SN-0000ABCD', {}, '')).status === 400);
    check('tindakan lain tidak tersedia', (await tulis('param', 'SN-0000ABCD', {}, 'kunci-idem-0000000005')).status === 405);
    const jejak = JSON.stringify((await call('/api/audit', { cookie: admin })).json());
    check('audit mencatat tindakan tanpa password', jejak.includes('RumahBaru') && !jejak.includes('sandi-rumah-123'));
    check('audit mencatat apakah modem berhasil dipanggil', /modem dipanggil: (ya|tidak) \(\d+\.\d dtk\)/.test(jejak));
    // modem yang tidak masuk wifi_services mesin ACS tetap bisa diatur lewat parameter yang dilaporkannya
    devices[0].wifi_services = {};
    await new Promise(r => setTimeout(r, 5100)); // daftar perangkat di-cache 5 detik
    const tanpa = await tulis('wifi', 'SN-0000ABCD', { ssid: 'TanpaRingkasan', password: 'sandi-rumah-456' }, 'kunci-idem-0000000006');
    const diset = tasks.filter(t => t.name === 'SetParameterValues').at(-1).payload.parameters;
    check('WiFi tetap bisa tanpa wifi_services', tanpa.status === 200 && diset[W + 'SSID'] === 'TanpaRingkasan' && diset[W + 'KeyPassphrase'] === 'sandi-rumah-456');
    const panggil = (sn, token = made) => call('/api/integrations/billing/devices/' + sn + '/summon', { method: 'POST', body: {}, headers: { authorization: 'Bearer ' + token } });
    const jumlah = tasks.length;
    const s1 = await panggil('SN-0000ABCD');
    check('summon dari Billing memanggil tanpa membuat tugas', s1.status === 200 && typeof s1.json().answered === 'boolean' && typeof s1.json().rejected === 'boolean' && tasks.length === jumlah);
    check('summon tanpa token ditolak', (await panggil('SN-0000ABCD', 'salah')).status === 401);
    check('summon perangkat tak dikenal', (await panggil('TIDAK-ADA')).status === 404);
    const jeda = (seconds, token = made) => call('/api/integrations/billing/inform-interval', { method: 'POST', body: { seconds }, headers: { authorization: 'Bearer ' + token } });
    check('jeda lapor di luar batas ditolak', (await jeda(5)).status === 400);
    check('token env tidak boleh mengubah jeda lapor', (await jeda(300, 'token-uji-integrasi-billing-0123456789')).status === 403);
    const awal = tasks.length;
    const j = await jeda(300);
    const baru = tasks.slice(awal);
    check('jeda lapor semua modem: hanya satu parameter', j.status === 200 && j.json().queued > 0 && j.json().failed === 0 && baru.length === j.json().queued * 2
        && baru.every(t => Object.keys(t.payload.parameters || {}).concat(t.payload.parameter_names || []).join() === 'InternetGatewayDevice.ManagementServer.PeriodicInformInterval'));
    const asli = { ...devices[0].parameters }, lapor = devices[0].last_inform_time;
    devices[0].last_inform_time = new Date(Date.now() - 3600 * 1000).toISOString();
    devices[0].parameters['InternetGatewayDevice.ManagementServer.PeriodicInformInterval'] = '43200';
    await new Promise(r => setTimeout(r, 5100));
    const dua = await call('/api/integrations/billing/devices/' + devices[0].serial_number, { headers: { authorization: 'Bearer ' + made } });
    check('modem berjeda 12 jam tetap online setelah 1 jam', dua.json().online === true && dua.json().informInterval === 43200);
    devices[0].parameters = asli;
    devices[0].last_inform_time = lapor;
    const acs = (path, body, token = made) => call('/api/integrations/billing/acs-url' + path, { method: body ? 'POST' : 'GET', body, headers: { authorization: 'Bearer ' + token } });
    const tujuan = (await acs('')).json().url;
    check('tujuan URL ACS ditentukan panel: alamat lokal', /^http:\/\/(10|192\.168|172\.)[\d.]*:7547\/$/.test(tujuan));
    const MS = 'InternetGatewayDevice.ManagementServer.URL', simpan = { ...devices[0].parameters };
    devices[0].parameters[MS] = 'http://admin:rahasia-url@203.0.113.9:7547/';
    await new Promise(r => setTimeout(r, 5100));
    check('baca URL butuh izin tulis', (await acs('/read', {}, 'token-uji-integrasi-billing-0123456789')).status === 403);
    check('URL dilaporkan tanpa kredensial', (await call('/api/integrations/billing/devices/' + devices[0].serial_number, { headers: { authorization: 'Bearer ' + made } })).json().acsUrl === 'http://203.0.113.9:7547/');
    const n = tasks.length;
    const pindah = await acs('/move', { serials: [devices[0].serial_number, 'TIDAK-ADA'], url: 'http://penyerang.example/' });
    const tulisUrl = tasks.slice(n).filter(t => t.name === 'SetParameterValues');
    check('pindah URL: hanya ke alamat panel, alamat dari pemanggil diabaikan', pindah.status === 200 && tulisUrl.length === 1 && Object.keys(tulisUrl[0].payload.parameters).join() === MS && tulisUrl[0].payload.parameters[MS] === tujuan);
    check('modem tanpa URL diketahui dilewati', pindah.json().results.map(r => r.status).join() === 'queued,skipped');
    check('pindah URL dibatasi 10', (await acs('/move', { serials: Array.from({ length: 11 }, (_, i) => 'x' + i) })).status === 400);
    check('audit pindah URL tanpa password', !JSON.stringify((await call('/api/audit', { cookie: admin })).json()).includes('rahasia-url'));
    // panel admin: klasifikasi IP publik vs domain (domain dilindungi, tidak boleh diubah)
    devices[1].parameters[MS] = 'http://acs.contoh.id:7547/';
    const urlView = await call('/api/acs-url', { cookie: admin });
    const uv = urlView.json();
    check('panel URL ACS hanya untuk admin', (await call('/api/acs-url', { cookie: viewer })).status === 403);
    check('klasifikasi IP publik vs domain akurat', urlView.status === 200 && uv.counts.public_ip === 1 && uv.counts.domain === 1 && uv.devices.find(d => d.sn === devices[0].serial_number).movable === true && uv.devices.find(d => d.sn === devices[1].serial_number).movable === false);
    const beforeDomain = tasks.length;
    const mvPanel = await call('/api/acs-url/move', { method: 'POST', cookie: admin, body: { serials: [devices[0].serial_number, devices[1].serial_number] } });
    const mvRes = mvPanel.json().results || [];
    const sentSns = tasks.slice(beforeDomain).filter(t => t.name === 'SetParameterValues').map(t => t.sn);
    check('pindah URL dari panel: IP publik dipindah, domain dilewati', mvPanel.status === 200 && mvRes.find(r => r.sn === devices[0].serial_number).status === 'queued' && mvRes.find(r => r.sn === devices[1].serial_number).reason === 'domain' && sentSns.join() === devices[0].serial_number);
    // cek & reset Connection Request
    check('CR check hanya untuk admin', (await call('/api/cr-check', { cookie: viewer })).status === 403);
    const crScanRes = await call('/api/cr-check/scan', { method: 'POST', cookie: admin, body: {} });
    check('scan CR dimulai untuk modem online', crScanRes.status === 200 && crScanRes.json().started === true && crScanRes.json().total >= 1);
    await new Promise(r => setTimeout(r, 200));
    const crState = (await call('/api/cr-check', { cookie: admin })).json();
    check('hasil scan CR tercatat', crState.counts.ok >= 1);
    const beforeCr = tasks.length;
    const crResetRes = await call('/api/cr-check/reset', { method: 'POST', cookie: admin, body: { serials: [devices[0].serial_number] } });
    const crTask = tasks.slice(beforeCr).find(t => t.name === 'SetParameterValues');
    check('reset CR mengosongkan ConnectionRequestUsername/Password', crResetRes.status === 200 && crTask && crTask.payload.parameters['InternetGatewayDevice.ManagementServer.ConnectionRequestUsername'] === '' && crTask.payload.parameters['InternetGatewayDevice.ManagementServer.ConnectionRequestPassword'] === '');
    // reset semua 401 sekaligus
    const crAll = await call('/api/cr-check/reset-all', { method: 'POST', cookie: admin, body: {} });
    check('reset semua 401 mengantre modem yang ditolak', crAll.status === 200 && crAll.json().queued === 1);
    // ubah Periodic Inform massal dari panel admin
    check('jeda lapor panel hanya untuk admin', (await call('/api/inform-interval', { method: 'POST', cookie: viewer, body: { seconds: 300 } })).status === 403);
    check('jeda lapor panel di bawah 60 dtk ditolak', (await call('/api/inform-interval', { method: 'POST', cookie: admin, body: { seconds: 30 } })).status === 400);
    const ivPanel = await call('/api/inform-interval', { method: 'POST', cookie: admin, body: { seconds: 180 } });
    check('jeda lapor panel 180 dtk masuk antrean', ivPanel.status === 200 && ivPanel.json().queued >= 1);
    delete devices[1].parameters[MS];
    devices[0].parameters = simpan;
    await bt('/revoke', 'POST');
    check('token dicabut langsung ditolak', (await healthWith(made)).status === 401);

    const opId = (await call('/api/users', { cookie: admin })).json().find(u => u.username === 'opuser').id;
    await call('/api/users/' + opId, { method: 'DELETE', cookie: admin });
    check('hapus pengguna memutus sesinya', (await call('/api/me', { cookie: op })).status === 401);
    for (let i = 0; i < 5; i++) await login('lihatuser', 'salah-salah-salah');
    check('5x gagal dikunci', (await login('lihatuser', viewPass)).status === 429);
    const upd = (method, cookie) => call('/api/update', { method, cookie });
    check('pembaruan belum aktif sebelum dipasang dari git', (await upd('GET', admin)).json().ready === false && (await upd('POST', admin)).status === 503);
    fs.writeFileSync(path.join(dir, 'update', 'version'), 'abc1234\n');
    check('cek pembaruan hanya untuk admin', (await call('/api/update/check', { method: 'POST', cookie: viewer })).status === 403);
    const cekBaru = await call('/api/update/check', { method: 'POST', cookie: admin });
    check('cek pembaruan mendeteksi versi baru', cekBaru.status === 200 && cekBaru.json().available === true && cekBaru.json().latest === 'def5678' && cekBaru.json().message === 'fix: contoh pembaruan');
    check('hasil cek pembaruan tampil di status', (await upd('GET', admin)).json().check.latest === 'def5678');
    mockCommit = { sha: 'abc1234000000000000000000000000000000000', commit: { message: 'sama', committer: { date: '2026-12-15T00:00:00Z' } } };
    check('cek pembaruan mendeteksi sudah terbaru', (await call('/api/update/check', { method: 'POST', cookie: admin })).json().available === false);
    check('pembaruan hanya untuk admin', (await upd('POST', viewer)).status === 403 && (await upd('POST')).status === 401);
    check('admin meminta pembaruan', (await upd('POST', admin)).status === 200 && fs.existsSync(path.join(dir, 'update', 'minta', 'update')));
    check('permintaan pembaruan ganda ditolak', (await upd('POST', admin)).status === 409);
    check('versi terpasang tampil', (await upd('GET', admin)).json().version === 'abc1234');
    // opsi on/off 2FA
    check('pengaturan 2FA hanya untuk admin', (await call('/api/settings/security', { method: 'PUT', cookie: viewer, body: { totp: false } })).status === 403);
    check('nonaktifkan 2FA lewat pengaturan', (await call('/api/settings/security', { method: 'PUT', cookie: admin, body: { totp: false } })).json().totp === false && (await call('/api/login-config')).json().totp === false);
    check('login lewat domain tanpa kode diterima saat 2FA nonaktif', (await viaHost('acs.contoh.test', 'https://acs.contoh.test')).status === 200);
    check('aktifkan kembali 2FA', (await call('/api/settings/security', { method: 'PUT', cookie: admin, body: { totp: true } })).json().totp === true && (await viaHost('acs.contoh.test', 'https://acs.contoh.test')).status === 401);
    await call('/api/logout', { method: 'POST', cookie: admin });
    check('logout mengakhiri sesi', (await call('/api/me', { cookie: admin })).status === 401);
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
    // tunggu server benar-benar berhenti agar file database bisa dihapus
    if (proc && proc.exitCode === null) { const gone = new Promise(r => proc.once('exit', r)); proc.kill(); await gone; }
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`\n${passed} pengujian lolos${process.exitCode ? ' (ADA YANG GAGAL)' : ''}`);
    setTimeout(() => process.exit(process.exitCode || 0), 200);
});
