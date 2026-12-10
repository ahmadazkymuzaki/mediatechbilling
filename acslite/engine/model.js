/** Menurunkan ringkasan perangkat dari parameter mentah (TR-098 dan TR-181). */
const IGD = 'InternetGatewayDevice.', DEV = 'Device.';

// nilai yang tidak boleh disimpan: namanya tetap dicatat, isinya tidak
const SENSITIVE = /(password|passphrase|presharedkey|secret|\.wepkey|\.key$)/i;

const rootOf = names => names.some(n => n.startsWith(IGD)) ? IGD : names.some(n => n.startsWith(DEV)) ? DEV : null;

// Subtree yang dibaca saat perangkat baru, boot, atau firmware berubah; satu RPC per baris supaya satu fault tidak menggagalkan semua
const DISCOVERY = {
    [IGD]: ['DeviceInfo.', 'ManagementServer.', 'LANDevice.1.', 'WANDevice.'],
    [DEV]: ['DeviceInfo.', 'ManagementServer.', 'WiFi.', 'IP.Interface.', 'PPP.Interface.', 'Optical.', 'Hosts.']
};

const RX = /(PONInterfaceConfig|EponInterfaceConfig|GponInterfaceConfig|Optical\.Interface\.\d+|TransceiverMonitoring)[^ ]*\.(RXPower|RxPower|OpticalSignalLevel)$/;
const TEMP = /(PONInterfaceConfig|EponInterfaceConfig|GponInterfaceConfig|Optical\.Interface\.\d+|TemperatureStatus|TransceiverMonitoring)[^ ]*(TransceiverTemperature|Temperature|TemperatureSensor\.\d+\.Value)$/;

function rxValue(name, raw) {
    const n = parseFloat(raw);
    if (!Number.isFinite(n) || n === 0) return '';
    if (n < 0) return String(n <= -1000 ? n / 1000 : n); // TR-181 memakai 0,001 dBm
    return /X_CT-COM|X_CMCC|X_CU/.test(name) ? (10 * Math.log10(n / 10000)).toFixed(2) : ''; // satuan 0,1 uW
}
function tempValue(raw) {
    let n = parseFloat(raw);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n > 200) n /= 256;
    return String(Math.round(n * 10) / 10);
}

function derive(params) {
    const names = Object.keys(params).sort();
    const out = { rx_power: '', rx_power_path: '', temperature: '', temperature_path: '', wifi_services: {}, wan_services: {} };
    const rx = names.find(n => RX.test(n) && rxValue(n, params[n]) !== '');
    if (rx) { out.rx_power = rxValue(rx, params[rx]); out.rx_power_path = rx; }
    const temp = names.find(n => TEMP.test(n) && tempValue(params[n]) !== '');
    if (temp) { out.temperature = tempValue(params[temp]); out.temperature_path = temp; }

    for (const name of names) {
        let m;
        if ((m = /^InternetGatewayDevice\.LANDevice\.(\d+)\.WLANConfiguration\.(\d+)\.SSID$/.exec(name))) {
            const base = name.slice(0, -4);
            const pass = ['KeyPassphrase', 'PreSharedKey.1.KeyPassphrase', 'PreSharedKey.1.PreSharedKey'].map(s => base + s).find(p => p in params);
            out.wifi_services[`${m[1]}.${m[2]}`] = { ssid_path: name, password_path: pass || '' };
        } else if ((m = /^Device\.WiFi\.SSID\.(\d+)\.SSID$/.exec(name))) {
            // AccessPoint menunjuk SSID lewat SSIDReference; bila tidak ada, nomornya dianggap sama
            const ap = names.find(n => /^Device\.WiFi\.AccessPoint\.\d+\.SSIDReference$/.test(n) && params[n].replace(/\.$/, '') === `Device.WiFi.SSID.${m[1]}`);
            const pass = (ap ? ap.replace(/SSIDReference$/, '') : `Device.WiFi.AccessPoint.${m[1]}.`) + 'Security.KeyPassphrase';
            out.wifi_services[m[1]] = { ssid_path: name, password_path: pass in params ? pass : '' };
        } else if ((m = /^(InternetGatewayDevice\.WANDevice\.\d+\.WANConnectionDevice\.\d+\.WAN(PPP|IP)Connection\.\d+\.)(Username|ExternalIPAddress)$/.exec(name))) {
            const s = out.wan_services[m[1]] || (out.wan_services[m[1]] = {});
            s[m[3] === 'Username' ? 'username_path' : 'ip_path'] = name;
        } else if (/^Device\.PPP\.Interface\.\d+\.Username$/.test(name)) {
            out.wan_services[name] = { username_path: name };
        } else if (/^Device\.IP\.Interface\.\d+\.IPv4Address\.\d+\.IPAddress$/.test(name)) {
            out.wan_services[name] = { ip_path: name };
        }
    }
    return out;
}

module.exports = { derive, rootOf, DISCOVERY, SENSITIVE, IGD, DEV };
