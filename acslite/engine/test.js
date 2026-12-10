/** Uji mesin ACS dengan ONU tiruan. Jalankan: node test.js */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { create } = require('./server');
const { Cpe, tree, listenConnectionRequest, IGD } = require('./sim');
const { parse } = require('./xml');
const connreq = require('./connreq');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-engine-'));
const KEY = 'kunci-uji-mesin-0123456789';
const WIFI = IGD + 'LANDevice.1.WLANConfiguration.1.';
let passed = 0;
const check = (name, ok) => { if (ok) passed++; else process.exitCode = 1; console.log(ok ? '  ok  ' : '  FAIL', name); };
const throws = fn => { try { fn(); return false; } catch { return true; } };

(async () => {
    const engine = create({ dataDir: dir, apiKey: KEY, allowLoopbackCpe: true, log: m => console.log(m) });
    await new Promise(r => engine.server.listen({ port: 0, host: '127.0.0.1', backlog: 2048 }, r));
    const base = `http://127.0.0.1:${engine.server.address().port}`;
    const api = async (p, { method = 'GET', body, key = KEY, headers = {} } = {}) => {
        const r = await fetch(base + '/api' + p, { method, headers: { 'X-API-Key': key, ...headers }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        return { status: r.status, text, data: JSON.parse(text) };
    };
    const task = (sn, name, payload, headers) => api('/tasks?sn=' + sn, { method: 'POST', body: { name, payload }, headers });
    const state = async id => (await api('/tasks/' + id)).data;

    check('XML: DTD dan entitas buatan ditolak', throws(() => parse('<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>')) && parse('<a>&x;&amp;</a>').children[0].text === '&x;&');
    check('XML: tag tidak cocok ditolak', throws(() => parse('<a><b></a></b>')) && throws(() => parse('<a>')));
    check('API tanpa kunci ditolak', (await api('/devices', { key: 'salah' })).status === 401);

    const cpe = new Cpe(base + '/', 'SN-1');
    cpe.headers['x-forwarded-for'] = '10.0.0.9';
    check('sesi pertama selesai', await cpe.session(['0 BOOTSTRAP', '1 BOOT']) === 204);
    check('discovery dijalankan per subtree', cpe.rpcs.filter(r => r.name === 'GetParameterValues').length === 4);
    check('balasan memakai namespace perangkat', cpe.rpcs[0].xml.includes('urn:dslforum-org:cwmp-1-2'));
    let list = await api('/devices');
    const d = list.data.data[0];
    check('perangkat tercatat', list.data.meta.total === 1 && d.serial_number === 'SN-1' && d.manufacturer === 'ZTE' && d.ip_address === '10.0.0.9' && d.software_version === 'V1.0');
    check('RX dan suhu diturunkan', d.rx_power === '-20.00' && d.temperature === '50');
    check('layanan WiFi dan WAN diturunkan', d.wifi_services['1.1'].password_path === WIFI + 'KeyPassphrase' && Object.values(d.wan_services)[0].username_path.endsWith('Username'));
    check('password tidak disimpan atau dikirim', !/rahasia/.test(list.text) && d.parameters[WIFI + 'KeyPassphrase'] === '');

    cpe.rpcs = [];
    await cpe.session(['2 PERIODIC']);
    check('laporan berkala tidak mengulang discovery', cpe.rpcs.length === 0);

    let r = await task('SN-1', 'SetParameterValues', { parameters: { [WIFI + 'SSID']: 'Baru <&>', [WIFI + 'KeyPassphrase']: 'sandi-baru-123', [WIFI + 'Enable']: true } }, { 'idempotency-key': 'abc' });
    const id = r.data.id;
    check('tugas antre, isi rahasia disamarkan', r.data.status === 'queued' && r.data.payload.parameters[WIFI + 'KeyPassphrase'] === '***');
    check('idempotency key mencegah tugas ganda', (await task('SN-1', 'SetParameterValues', { parameters: { [WIFI + 'SSID']: 'x' } }, { 'idempotency-key': 'abc' })).data.id === id);
    const raw = () => ['engine.db', 'engine.db-wal'].map(f => path.join(dir, f)).filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f, 'latin1')).join('');
    check('isi tugas terenkripsi di database', !raw().includes('sandi-baru-123'));
    await cpe.session();
    check('perubahan diterapkan, karakter khusus utuh', cpe.value(WIFI + 'SSID') === 'Baru <&>' && cpe.value(WIFI + 'KeyPassphrase') === 'sandi-baru-123' && cpe.value(WIFI + 'Enable') === '1');
    check('tipe mengikuti laporan perangkat', cpe.rpcs.at(-1).xml.includes('xsi:type="xsd:boolean"'));
    check('tugas selesai', (await state(id)).status === 'completed');
    check('nilai baru tersimpan', (await api('/devices')).data.data[0].parameters[WIFI + 'SSID'] === 'Baru <&>');

    r = await task('SN-1', 'SetParameterValues', { parameters: { [IGD + 'Tidak.Ada']: 'x' } });
    await cpe.session();
    const failed = await state(r.data.id);
    check('fault perangkat jadi failed dengan rinciannya', failed.status === 'failed' && failed.fault_code === '9003' && /Tidak\.Ada: 9005/.test(failed.fault_text));

    r = await task('SN-1', 'Reboot', {});
    await cpe.session();
    check('reboot menunggu konfirmasi boot', (await state(r.data.id)).status === 'executing');
    await cpe.session(['1 BOOT', 'M Reboot']);
    check('reboot selesai setelah boot', (await state(r.data.id)).status === 'completed');

    r = await task('SN-1', 'Reboot', {});
    await cpe.session(undefined, { dieAfter: 1 });
    cpe.rpcs = [];
    await cpe.session(['1 BOOT']);
    check('jawaban reboot hilang: tidak di-reboot ulang', (await state(r.data.id)).status === 'completed' && !cpe.rpcs.some(x => x.name === 'Reboot'));

    r = await task('SN-1', 'GetParameterValues', { parameter_names: [WIFI + 'SSID'] });
    await cpe.session(undefined, { dieAfter: 1 });
    check('sesi putus: tugas masih executing', (await state(r.data.id)).status === 'executing');
    await cpe.session();
    const again = await state(r.data.id);
    check('diulang di sesi berikutnya', again.status === 'completed' && again.attempts === 2);

    r = await task('SN-1', 'Download', { url: 'http://10.0.0.1/fw.bin', password: 'sandi-unduh' });
    await cpe.session();
    check('download menunggu TransferComplete', (await state(r.data.id)).status === 'executing');
    await cpe.post(cpe.inform(['7 TRANSFER COMPLETE']));
    await cpe.post(cpe.envelope('t1', `<cwmp:TransferComplete><CommandKey>${r.data.id}</CommandKey><FaultStruct><FaultCode>0</FaultCode></FaultStruct></cwmp:TransferComplete>`));
    check('TransferComplete menyelesaikan download', (await state(r.data.id)).status === 'completed');

    r = await task('SN-1', 'GetRPCMethods', {});
    await cpe.session();
    check('GetRPCMethods', (await state(r.data.id)).result.methods.includes('Reboot'));
    r = await task('SN-1', 'AddObject', { object_name: IGD + 'WANDevice.1.WANConnectionDevice.' });
    await cpe.session();
    check('AddObject', (await state(r.data.id)).result.instance === '2');

    r = await task('SN-1', 'Reboot', {});
    check('batalkan tugas antre', (await api('/tasks/' + r.data.id, { method: 'DELETE' })).status === 200 && (await state(r.data.id)).status === 'cancelled');
    check('tugas tidak sah ditolak', (await task('SN-1', 'Hapus', {})).status === 400 && (await task('SN-X', 'Reboot', {})).status === 404 &&
        (await task('SN-1', 'SetParameterValues', { parameters: { 'a<b': 'x' } })).status === 400);
    r = await task('SN-1', 'Reboot', {});
    engine.store.sweep(Date.now() + 25 * 3600000);
    check('antrean kedaluwarsa jadi timeout', (await state(r.data.id)).status === 'timeout');

    let hits = 0;
    const listener = await listenConnectionRequest('acs', 'cr-rahasia', () => hits++);
    const url = `http://127.0.0.1:${listener.address().port}/cr`;
    cpe.params[IGD + 'ManagementServer.ConnectionRequestURL'] = url;
    await cpe.session();
    r = await api('/refresh?sn=SN-1', { method: 'POST' });
    check('connection request tanpa kredensial dilaporkan', r.status === 502 && /belum diisi/.test(r.data.reason) && hits === 0);
    check('simpan kredensial CR', (await api('/cr-credentials', { method: 'POST', body: { scope: 'model', key: 'F663', username: 'acs', password: 'cr-rahasia' } })).status === 200);
    check('kredensial tidak pernah dikembalikan', !/cr-rahasia/.test((await api('/cr-credentials')).text) && !raw().includes('cr-rahasia'));
    check('connection request Digest', (await connreq.connect(url, { cred: { username: 'acs', password: 'cr-rahasia' }, allowLoopback: true })).ok && hits === 1);
    check('alamat berbahaya ditolak', !connreq.allowed('127.0.0.1') && !connreq.allowed('169.254.169.254') && !connreq.allowed('8.8.8.8') && !connreq.allowed('localhost') && connreq.allowed('10.1.2.3') && connreq.allowed('103.1.2.3', '103.1.2.3'));
    listener.close();

    const tr181 = new Cpe(base + '/', 'SN-181', { params: {
        'Device.DeviceInfo.SoftwareVersion': '2', 'Device.DeviceInfo.HardwareVersion': '1', 'Device.ManagementServer.ConnectionRequestURL': 'http://10.0.0.8/cr',
        'Device.WiFi.SSID.1.SSID': 'Rumah', 'Device.WiFi.AccessPoint.1.SSIDReference': 'Device.WiFi.SSID.1.', 'Device.WiFi.AccessPoint.1.Security.KeyPassphrase': 'x',
        'Device.PPP.Interface.1.Username': 'budi', 'Device.IP.Interface.1.IPv4Address.1.IPAddress': '10.0.0.8', 'Device.Optical.Interface.1.OpticalSignalLevel': '-21500'
    } });
    await tr181.session(['1 BOOT']);
    const t = (await api('/devices?per_page=1&page=2')).data;
    const dev = [t.data[0], (await api('/devices?per_page=1&page=1')).data.data[0]].find(x => x.serial_number === 'SN-181');
    check('TR-181 dan paginasi', t.meta.total_pages === 2 && dev.wifi_services['1'].password_path.endsWith('KeyPassphrase') && dev.rx_power === '-21.5');

    const many = Array.from({ length: 300 }, (_, i) => new Cpe(base + '/', 'BEBAN' + i, { params: tree('BEBAN' + i) }));
    const started = Date.now();
    // 100 serentak: antrean koneksi Windows desktop sekitar 200, ONU nyata mengulang sendiri bila ditolak
    const done = [];
    let nextCpe = 0;
    await Promise.all(Array.from({ length: 100 }, async () => { while (nextCpe < many.length) done.push(await many[nextCpe++].session(['1 BOOT'])); }));
    many.forEach(c => c.agent.destroy());
    console.log(`        300 ONU baru (100 serentak): ${((Date.now() - started) / 1000).toFixed(1)} detik`);
    check('300 sesi selesai', done.every(s => s === 204) && (await api('/stats')).data.devices === 302);

    cpe.agent.destroy(); tr181.agent.destroy();
    await engine.close();
    console.log(`\n${passed} pengujian lolos`);
})().catch(e => { console.error(e); process.exit(1); });
