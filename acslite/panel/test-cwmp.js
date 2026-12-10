/**
 * Uji autentikasi CWMP: gerbang ASLI + penyimpanan ASLI + acslite TIRUAN. Bukan uji modem nyata.
 * Jalankan: node test-cwmp.js
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const cwmp = require('./cwmpauth');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwmp-test-'));
const file = path.join(dir, 'cwmp.db');
const UP = 7700 + Math.floor(Math.random() * 90), GATE = UP + 100;
const PASS = crypto.randomBytes(9).toString('hex'), OTHER = crypto.randomBytes(9).toString('hex');
let passed = 0, gate;
const check = (name, ok) => { if (ok) passed++; else process.exitCode = 1; console.log(ok ? '  ok  ' : '  FAIL', name); };

const seen = [];
const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
        seen.push({ headers: req.headers, body });
        res.writeHead(body ? 200 : 204, { 'Set-Cookie': 'sesi=acs' });
        res.end(body ? '<ok/>' : undefined);
    });
});

const inform = (sn, model = 'F663', extra = '') => `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cwmp="urn:dslforum-org:cwmp-1-0"><soap:Body><cwmp:Inform><DeviceId><Manufacturer>ZTE</Manufacturer><OUI>001122</OUI><ProductClass>${model}</ProductClass><SerialNumber>${sn}</SerialNumber></DeviceId>${extra}</cwmp:Inform></soap:Body></soap:Envelope>`;
const basic = (u, p) => 'Basic ' + Buffer.from(u + ':' + p).toString('base64');
const post = (body, headers = {}, agent) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: GATE, method: 'POST', path: '/', agent: agent || false, headers: { 'Content-Type': 'text/xml', 'Content-Length': Buffer.byteLength(body), ...headers } }, res => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body);
});

(async () => {
    await new Promise(r => upstream.listen(UP, 'localhost', r));
    const store = cwmp.store(file);
    gate = spawn(process.execPath, ['--no-warnings', path.join(__dirname, 'cwmp-gate.js'), '127.0.0.1'], { env: { ...process.env, CWMP_DB: file, GATE_PORT: GATE, GATE_UPSTREAM_PORT: UP }, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve, reject) => { gate.stdout.once('data', resolve); gate.once('exit', () => reject(new Error('gerbang mati'))); });

    let r = await post(inform('SN-1'), { Authorization: basic('lama', PASS) });
    check('tanpa aturan: diteruskan', r.status === 200 && seen.length === 1);
    check('password tidak diteruskan ke acslite', !seen[0].headers.authorization);
    check('tanpa aturan: cookie hanya milik acslite', String(r.headers['set-cookie']) === 'sesi=acs');

    store.setRule('model', 'F663', 'amati', 'uji');
    r = await post(inform('SN-1'));
    check('amati: diminta sekali', r.status === 401 && /^Basic realm=/.test(r.headers['www-authenticate']));
    r = await post(inform('SN-1'));
    check('amati: tetap tidak mengirim -> diterima', r.status === 200);
    r = await post(inform('SN-2'), { Authorization: basic('onu', PASS) });
    check('amati: kredensial dicatat dan diterima', r.status === 200);
    const snap = store.overview();
    check('amati: username terlihat, bisa disetujui', snap.seen.find(x => x.sn === 'SN-2').username === 'onu' && snap.seen.find(x => x.sn === 'SN-2').candidate === 1);
    check('amati: yang tidak mengirim tetap tanpa username', snap.seen.find(x => x.sn === 'SN-1').username === null);
    r = await post(inform('SN-9', 'LAIN'));
    check('model lain tidak diganggu', r.status === 200);

    let refused = '';
    try { store.setRule('model', 'F663', 'wajib', 'uji', [{ sn: 'SN-1', model: 'F663', vendor: 'ZTE' }, { sn: 'SN-2', model: 'F663', vendor: 'ZTE' }]); } catch (e) { refused = e.message; }
    check('wajib ditolak bila masih ada yang tanpa kredensial', /belum punya kredensial/.test(refused));
    store.approve('SN-2', 'uji');
    check('uji kredensial: cocok', await store.test('device', 'SN-2', 'onu', PASS));
    check('uji kredensial: salah ditolak', !await store.test('device', 'SN-2', 'onu', OTHER));
    store.setRule('device', 'SN-2', 'wajib', 'uji');

    const one = new http.Agent({ keepAlive: true, maxSockets: 1 });
    r = await post(inform('SN-2'), {}, one);
    check('wajib: tantangan 401', r.status === 401);
    const before = seen.length;
    r = await post(inform('SN-2'), { Authorization: basic('onu', PASS) }, one);
    check('wajib: kredensial benar diterima', r.status === 200 && seen.length === before + 1);
    const gateCookie = (r.headers['set-cookie'] || []).find(c => c.startsWith('acsgate='));
    r = await post('', {}, one);
    check('wajib: lanjutan sesi di koneksi sama diterima', r.status === 204);
    r = await post('', { Cookie: gateCookie.split(';')[0] });
    check('wajib: lanjutan sesi lewat cookie diterima', r.status === 204);
    r = await post('');
    check('wajib: pesan tanpa sesi ditolak', r.status === 401);
    r = await post(inform('SN-2'), { Authorization: basic('onu', OTHER) }, one);
    check('wajib: password salah ditolak', r.status === 401);
    r = await post('', {}, one);
    check('sesi dicabut setelah Inform gagal', r.status === 401);
    r = await post(inform('SN-2', 'F663', '<SerialNumber>SN-9</SerialNumber>'), { Authorization: basic('onu', PASS) });
    check('serial ganda ditolak', r.status === 400);
    r = await post(inform('SN-2<!-- x -->'));
    check('Inform berkomentar ditolak', r.status === 400);
    r = await post(inform('SN-9', 'LAIN'));
    check('perangkat terbuka tetap diterima saat ada mode wajib', r.status === 200);

    let blocked = '';
    try { store.setRule('device', 'SN-1', 'wajib', 'uji', []); } catch (e) { blocked = e.message; }
    check('wajib tanpa kredensial ditolak', /kredensial/.test(blocked));

    await store.saveCred('model', 'F663', 'bersama', OTHER, 'uji');
    r = await post(inform('SN-3'), { Authorization: basic('bersama', OTHER) });
    check('kredensial per model dipakai perangkat tanpa kredensial sendiri', r.status === 200);
    store.setRule('model', 'F663', 'wajib', 'uji');
    r = await post(inform('SN-2'), { Authorization: basic('bersama', OTHER) });
    check('kredensial perangkat mengalahkan kredensial model', r.status === 401);
    let kept = false;
    try { store.removeCred('model', 'F663', [{ sn: 'SN-3', model: 'F663', vendor: 'ZTE' }]); } catch { kept = true; }
    check('kredensial yang dipakai mode wajib tidak bisa dihapus', kept && store.overview().creds.length === 2);
    for (let i = 0; i < 12; i++) r = await post(inform('SN-4'), { Authorization: basic('bersama', 'tebakan' + i) });
    check('tebakan berulang diblokir', r.status === 429);
    const raw = [file, file + '-wal'].filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f, 'latin1')).join('');
    check('tidak ada password polos di database', !raw.includes(PASS) && !raw.includes(OTHER) && !raw.includes('tebakan'));
    store.close();
    console.log(`\n${passed} pengujian lolos`);
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { if (gate) gate.kill(); upstream.close(); setTimeout(() => process.exit(), 300).unref(); });
