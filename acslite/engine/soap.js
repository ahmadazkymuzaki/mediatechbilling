/** Pesan CWMP (TR-069): membaca envelope dari ONU dan menyusun balasan/RPC dari ACS. */
const { parse, encode, child, childrenOf, textOf } = require('./xml');

const NS_DEFAULT = 'urn:dslforum-org:cwmp-1-0';
const ACS_METHODS = ['Inform', 'GetRPCMethods', 'TransferComplete', 'AutonomousTransferComplete'];

function read(body) {
    const doc = parse(body);
    const env = child(doc, 'Envelope');
    const bodyEl = child(env, 'Body');
    const msg = bodyEl && bodyEl.children[0];
    if (!msg) throw new Error('Envelope CWMP tanpa isi');
    const ns = Object.values(env.attrs).find(v => /^urn:dslforum-org:cwmp-\d+-\d+$/.test(v)) || NS_DEFAULT;
    return { id: textOf(child(env, 'Header'), 'ID'), ns, method: msg.name, msg };
}

// ParameterList -> [{name, value, type}]
function parameterList(msg) {
    return childrenOf(child(msg, 'ParameterList'), 'ParameterValueStruct').map(s => {
        const value = child(s, 'Value');
        const type = value && Object.entries(value.attrs).find(([k]) => k === 'xsi:type' || k.endsWith(':type'));
        return { name: textOf(s, 'Name'), value: value ? value.text : '', type: type ? type[1] : 'xsd:string' };
    }).filter(p => p.name);
}

function readInform(msg) {
    const id = child(msg, 'DeviceId');
    return {
        sn: textOf(id, 'SerialNumber').slice(0, 100), manufacturer: textOf(id, 'Manufacturer').slice(0, 100),
        oui: textOf(id, 'OUI').slice(0, 12), productClass: textOf(id, 'ProductClass').slice(0, 100),
        events: childrenOf(child(msg, 'Event'), 'EventStruct').map(e => ({ code: textOf(e, 'EventCode'), key: textOf(e, 'CommandKey') })),
        params: parameterList(msg)
    };
}

function readFault(msg) {
    const detail = child(child(msg, 'detail'), 'Fault');
    const list = childrenOf(detail, 'SetParameterValuesFault').map(f => `${textOf(f, 'ParameterName')}: ${textOf(f, 'FaultCode')} ${textOf(f, 'FaultString')}`);
    return { code: textOf(detail, 'FaultCode') || textOf(msg, 'faultcode'), text: [textOf(detail, 'FaultString') || textOf(msg, 'faultstring'), ...list].join('; ').slice(0, 500) };
}

const envelope = (ns, id, inner) => '<?xml version="1.0" encoding="UTF-8"?>' +
    '<soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/" xmlns:soap-enc="http://schemas.xmlsoap.org/soap/encoding/" ' +
    `xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:cwmp="${encode(ns)}">` +
    `<soap-env:Header><cwmp:ID soap-env:mustUnderstand="1">${encode(id)}</cwmp:ID></soap-env:Header><soap-env:Body>${inner}</soap-env:Body></soap-env:Envelope>`;

const el = (name, value) => `<${name}>${encode(value == null ? '' : value)}</${name}>`;
const strings = (tag, list) => `<${tag} soap-enc:arrayType="xsd:string[${list.length}]">${list.map(s => el('string', s)).join('')}</${tag}>`;
const method = (name, inner = '') => `<cwmp:${name}>${inner}</cwmp:${name}>`;

const informResponse = (ns, id) => envelope(ns, id, method('InformResponse', el('MaxEnvelopes', 1)));
const getRpcMethodsResponse = (ns, id) => envelope(ns, id, method('GetRPCMethodsResponse', strings('MethodList', ACS_METHODS)));
const emptyResponse = (ns, id, name, inner = '') => envelope(ns, id, method(name + 'Response', inner));
const fault = (ns, id, code, text) => envelope(ns, id, '<soap-env:Fault><faultcode>Server</faultcode><faultstring>CWMP fault</faultstring>' +
    `<detail><cwmp:Fault>${el('FaultCode', code)}${el('FaultString', text)}</cwmp:Fault></detail></soap-env:Fault>`);

const need = (ok, why) => { if (!ok) throw new Error(why); };
const path = p => { need(typeof p === 'string' && p.length <= 256 && /^[A-Za-z0-9_.{}-]*$/.test(p), 'Nama parameter tidak sah.'); return p; };

/** Susun RPC untuk satu tugas. typeOf(path) memberi xsi:type yang pernah dilaporkan perangkat. */
function rpc(task, ns, typeOf = () => null) {
    const p = task.payload || {};
    const key = String(task.id);
    let inner;
    switch (task.name) {
        case 'GetParameterValues':
            need(Array.isArray(p.parameter_names) && p.parameter_names.length && p.parameter_names.length <= 200, 'parameter_names wajib diisi.');
            inner = strings('ParameterNames', p.parameter_names.map(path));
            break;
        case 'GetParameterNames':
            inner = el('ParameterPath', path(p.path || '')) + el('NextLevel', p.next_level === false ? 0 : 1);
            break;
        case 'SetParameterValues': {
            const list = Object.entries(p.parameters || {});
            need(list.length && list.length <= 100, 'parameters wajib diisi.');
            need(list.every(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)), 'Nilai parameter harus teks, angka, atau boolean.');
            inner = `<ParameterList soap-enc:arrayType="cwmp:ParameterValueStruct[${list.length}]">` + list.map(([name, value]) => {
                const type = (p.types && p.types[name]) || typeOf(name) || (typeof value === 'boolean' ? 'xsd:boolean' : 'xsd:string');
                need(/^xsd:[A-Za-z]+$/.test(type), 'Tipe tidak sah.');
                const text = typeof value === 'boolean' ? (value ? '1' : '0') : value;
                return `<ParameterValueStruct>${el('Name', path(name))}<Value xsi:type="${type}">${encode(text)}</Value></ParameterValueStruct>`;
            }).join('') + '</ParameterList>' + el('ParameterKey', key);
            break;
        }
        case 'SetParameterAttributes': {
            const list = p.parameters || [];
            need(Array.isArray(list) && list.length, 'parameters wajib diisi.');
            inner = `<ParameterList soap-enc:arrayType="cwmp:SetParameterAttributesStruct[${list.length}]">` + list.map(x => '<SetParameterAttributesStruct>' +
                el('Name', path(x.name)) + el('NotificationChange', 1) + el('Notification', [0, 1, 2].includes(x.notification) ? x.notification : 0) +
                el('AccessListChange', 0) + strings('AccessList', []) + '</SetParameterAttributesStruct>').join('') + '</ParameterList>';
            break;
        }
        case 'AddObject':
        case 'DeleteObject':
            need(/\.$/.test(p.object_name || ''), 'object_name harus diakhiri titik.');
            inner = el('ObjectName', path(p.object_name)) + el('ParameterKey', key);
            break;
        case 'Reboot':
            inner = el('CommandKey', key);
            break;
        case 'Download':
            need(/^https?:\/\//i.test(p.url || ''), 'url harus http/https.');
            inner = el('CommandKey', key) + el('FileType', p.file_type || '1 Firmware Upgrade Image') + el('URL', p.url) + el('Username', p.username) +
                el('Password', p.password) + el('FileSize', Number(p.file_size) || 0) + el('TargetFileName', p.target_file_name) +
                el('DelaySeconds', 0) + el('SuccessURL', '') + el('FailureURL', '');
            break;
        case 'FactoryReset':
        case 'GetRPCMethods':
            inner = '';
            break;
        default:
            throw new Error('Jenis tugas tidak dikenal.');
    }
    return envelope(ns, key, method(task.name, inner));
}

module.exports = { read, readInform, readFault, parameterList, informResponse, getRpcMethodsResponse, emptyResponse, fault, rpc, envelope };
