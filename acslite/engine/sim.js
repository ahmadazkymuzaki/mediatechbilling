/**
 * Simulator ONU untuk pengujian mesin ACS (bukan pengganti uji modem asli).
 *   node sim.js http://127.0.0.1:7560/ [jumlah]     -> sekian ONU tiruan melapor sekali
 */
const http = require('http');
const crypto = require('crypto');
const { parse, encode, child, childrenOf, textOf } = require('./xml');

const IGD = 'InternetGatewayDevice.';
const md5 = s => crypto.createHash('md5').update(s).digest('hex');

function tree(sn, extra = {}) {
    const w = IGD + 'LANDevice.1.WLANConfiguration.1.', wan = IGD + 'WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.';
    return {
        [IGD + 'DeviceInfo.SoftwareVersion']: 'V1.0', [IGD + 'DeviceInfo.HardwareVersion']: 'HW1',
        [IGD + 'ManagementServer.ConnectionRequestURL']: 'http://10.0.0.9:58000/cr', [IGD + 'ManagementServer.Password']: 'rahasia-acs',
        [w + 'SSID']: 'WiFi-' + sn, [w + 'KeyPassphrase']: 'rahasia-wifi', [w + 'Enable']: ['1', 'xsd:boolean'], [w + 'TotalAssociations']: ['2', 'xsd:unsignedInt'],
        [wan + 'Username']: 'pppoe-' + sn, [wan + 'ExternalIPAddress']: '10.20.0.5',
        [IGD + 'WANDevice.1.X_CT-COM_EponInterfaceConfig.RXPower']: '100', [IGD + 'WANDevice.1.X_CT-COM_EponInterfaceConfig.TransceiverTemperature']: '12800',
        ...extra
    };
}

class Cpe {
    constructor(url, sn, { params, model = 'F663', manufacturer = 'ZTE', agent } = {}) {
        this.url = new URL(url); this.sn = sn; this.model = model; this.manufacturer = manufacturer;
        this.params = params || tree(sn);
        this.cookie = ''; this.rpcs = []; this.faults = {}; this.agent = agent || new http.Agent({ keepAlive: true, maxSockets: 1 });
        this.headers = {};
    }
    value(name) { const v = this.params[name]; return Array.isArray(v) ? v[0] : v; }

    post(body, headers = {}) {
        return new Promise((resolve, reject) => {
            const req = http.request({ host: this.url.hostname, port: this.url.port, path: this.url.pathname, method: 'POST', agent: this.agent, headers: { 'Content-Type': 'text/xml', 'Content-Length': Buffer.byteLength(body), ...(this.cookie ? { Cookie: this.cookie } : {}), ...this.headers, ...headers } }, res => {
                let data = '';
                res.setEncoding('utf8');
                res.on('data', c => { data += c; });
                res.on('end', () => {
                    const set = (res.headers['set-cookie'] || []).map(c => c.split(';')[0]);
                    if (set.length) this.cookie = set.join('; ');
                    resolve({ status: res.statusCode, body: data, headers: res.headers });
                });
            });
            req.on('error', reject);
            req.end(body);
        });
    }

    envelope(id, inner) {
        return `<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:cwmp="urn:dslforum-org:cwmp-1-2"><soapenv:Header><cwmp:ID soapenv:mustUnderstand="1">${id}</cwmp:ID></soapenv:Header><soapenv:Body>${inner}</soapenv:Body></soapenv:Envelope>`;
    }
    struct(name) {
        const v = this.params[name], [value, type] = Array.isArray(v) ? v : [v, 'xsd:string'];
        return `<ParameterValueStruct><Name>${encode(name)}</Name><Value xsi:type="${type}">${encode(value)}</Value></ParameterValueStruct>`;
    }
    inform(events = ['2 PERIODIC']) {
        const root = Object.keys(this.params).some(k => k.startsWith(IGD)) ? IGD : 'Device.';
        const names = [root + 'DeviceInfo.SoftwareVersion', root + 'DeviceInfo.HardwareVersion', root + 'ManagementServer.ConnectionRequestURL'].filter(n => n in this.params);
        return this.envelope('inform-1', `<cwmp:Inform><DeviceId><Manufacturer>${this.manufacturer}</Manufacturer><OUI>001122</OUI><ProductClass>${this.model}</ProductClass><SerialNumber>${this.sn}</SerialNumber></DeviceId>` +
            `<Event>${events.map(e => `<EventStruct><EventCode>${e}</EventCode><CommandKey></CommandKey></EventStruct>`).join('')}</Event><MaxEnvelopes>1</MaxEnvelopes><CurrentTime>2026-01-01T00:00:00</CurrentTime><RetryCount>0</RetryCount>` +
            `<ParameterList>${names.map(n => this.struct(n)).join('')}</ParameterList></cwmp:Inform>`);
    }

    // jawaban perangkat untuk satu RPC dari ACS
    answer(xml) {
        const env = child(parse(xml), 'Envelope'), msg = child(env, 'Body').children[0], id = textOf(child(env, 'Header'), 'ID');
        const name = msg.name;
        this.rpcs.push({ name, msg, xml });
        const fault = (code, text, extra = '') => this.envelope(id, `<soapenv:Fault><faultcode>Client</faultcode><faultstring>CWMP fault</faultstring><detail><cwmp:Fault><FaultCode>${code}</FaultCode><FaultString>${text}</FaultString>${extra}</cwmp:Fault></detail></soapenv:Fault>`);
        if (this.faults[name]) return fault(9001, 'Request denied');
        let inner = '';
        if (name === 'GetParameterValues') {
            const list = [];
            for (const n of childrenOf(child(msg, 'ParameterNames'), 'string').map(s => s.text)) {
                const hit = Object.keys(this.params).filter(k => n.endsWith('.') ? k.startsWith(n) : k === n);
                if (!hit.length) return fault(9005, 'Invalid parameter name');
                list.push(...hit);
            }
            inner = `<ParameterList>${list.map(n => this.struct(n)).join('')}</ParameterList>`;
        } else if (name === 'GetParameterNames') {
            const prefix = textOf(msg, 'ParameterPath');
            inner = `<ParameterList>${Object.keys(this.params).filter(k => k.startsWith(prefix)).map(k => `<ParameterInfoStruct><Name>${k}</Name><Writable>1</Writable></ParameterInfoStruct>`).join('')}</ParameterList>`;
        } else if (name === 'SetParameterValues') {
            const list = childrenOf(child(msg, 'ParameterList'), 'ParameterValueStruct').map(s => [textOf(s, 'Name'), child(s, 'Value').text, child(s, 'Value').attrs['xsi:type']]);
            const bad = list.find(([n]) => !(n in this.params));
            if (bad) return fault(9003, 'Invalid arguments', `<SetParameterValuesFault><ParameterName>${bad[0]}</ParameterName><FaultCode>9005</FaultCode><FaultString>Invalid parameter name</FaultString></SetParameterValuesFault>`);
            for (const [n, v, t] of list) this.params[n] = [v, t];
            inner = '<Status>0</Status>';
        } else if (name === 'GetRPCMethods') inner = '<MethodList><string>GetParameterValues</string><string>Reboot</string></MethodList>';
        else if (name === 'Download') inner = '<Status>1</Status>';
        else if (name === 'AddObject') inner = '<InstanceNumber>2</InstanceNumber><Status>0</Status>';
        return this.envelope(id, `<cwmp:${name}Response>${inner}</cwmp:${name}Response>`);
    }

    /** Satu sesi penuh. dieAfter: berhenti setelah menerima sekian RPC tanpa menjawab yang terakhir. */
    async session(events, { dieAfter = Infinity } = {}) {
        this.cookie = '';
        let r = await this.post(this.inform(events));
        if (r.status !== 200) return r.status;
        r = await this.post('');
        let n = 0;
        while (r.status === 200) {
            const reply = this.answer(r.body);
            if (++n >= dieAfter) return 'putus';
            r = await this.post(reply);
        }
        return r.status;
    }
}

/** Pendengar Connection Request dengan Digest, untuk pengujian. */
function listenConnectionRequest(username, password, onHit) {
    const nonce = crypto.randomBytes(8).toString('hex');
    const server = http.createServer((req, res) => {
        const h = req.headers.authorization || '', p = {};
        for (const m of h.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)) p[m[1]] = m[2] !== undefined ? m[2] : m[3];
        const good = p.response && p.response === md5(`${md5(`${username}:cpe:${password}`)}:${nonce}:${p.nc}:${p.cnonce}:auth:${md5('GET:' + p.uri)}`);
        if (!good) { res.writeHead(401, { 'WWW-Authenticate': `Digest realm="cpe", nonce="${nonce}", qop="auth"` }); return res.end(); }
        res.end();
        onHit();
    });
    return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

module.exports = { Cpe, tree, listenConnectionRequest, IGD };

if (require.main === module) {
    const [url, count = '1'] = process.argv.slice(2);
    if (!url) { console.error('Pakai: node sim.js http://127.0.0.1:7560/ [jumlah]'); process.exit(1); }
    (async () => {
        const total = Number(count), started = Date.now();
        let ok = 0, next = 0;
        await Promise.all(Array.from({ length: Math.min(50, total) }, async () => {
            while (next < total) {
                const cpe = new Cpe(url, 'SIM' + String(next++).padStart(6, '0'));
                try { if (await cpe.session(['1 BOOT']) === 204) ok++; } catch (e) { console.error(e.message); }
                cpe.agent.destroy();
            }
        }));
        console.log(`${ok}/${total} sesi selesai dalam ${((Date.now() - started) / 1000).toFixed(1)} detik`);
    })();
}
