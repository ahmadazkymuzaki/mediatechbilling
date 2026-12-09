/**
 * Ekstraksi parameter dari dokumen device GenieACS. HANYA membaca nilai aktual perangkat:
 * path yang tidak ada => null (tidak pernah dikarang). Mendukung TR-098 (InternetGatewayDevice) & TR-181 (Device).
 */
const IGD = 'InternetGatewayDevice';
const DEV = 'Device';

function pick(doc, path) {
    let cur = doc;
    for (const seg of path.split('.')) {
        if (cur === null || typeof cur !== 'object') return undefined;
        cur = cur[seg];
    }
    return cur;
}
function val(doc, path) {
    const n = pick(doc, path);
    if (n && typeof n === 'object' && '_value' in n) return n._value;
    if (n === undefined || (n && typeof n === 'object')) return null;
    return n;
}
function first(doc, paths) {
    for (const p of paths) { const v = val(doc, p); if (v !== null && v !== undefined && v !== '') return v; }
    return null;
}
function childKeys(doc, path) {
    const n = pick(doc, path);
    if (!n || typeof n !== 'object') return [];
    return Object.keys(n).filter((k) => !k.startsWith('_') && /^\d+$/.test(k)).sort((a, b) => a - b);
}

/** Path ringkas untuk tabel (projection NBI). */
const SUMMARY_PROJECTION = [
    '_id', '_lastInform', '_registered', '_tags', '_deviceId',
    `${IGD}.DeviceInfo.SerialNumber`, `${IGD}.DeviceInfo.SoftwareVersion`, `${IGD}.DeviceInfo.HardwareVersion`, `${IGD}.DeviceInfo.ModelName`,
    `${DEV}.DeviceInfo.SerialNumber`, `${DEV}.DeviceInfo.SoftwareVersion`, `${DEV}.DeviceInfo.HardwareVersion`, `${DEV}.DeviceInfo.ModelName`,
    'VirtualParameters.RXPower', 'VirtualParameters.pppoeUsername', 'VirtualParameters.pppoeIP', 'VirtualParameters.getSerialNumber',
    `${IGD}.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username`,
    `${IGD}.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress`,
    `${IGD}.WANDevice.1.X_GponInterafceConfig.RXPower`,
    `${IGD}.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.RXPower`,
    `${IGD}.LANDevice.1.WLANConfiguration.1.SSID`,
    `${DEV}.PPP.Interface.1.Username`, `${DEV}.WiFi.SSID.1.SSID`
];

function summarize(doc) {
    const id = doc._deviceId || {};
    const rx = first(doc, ['VirtualParameters.RXPower', `${IGD}.WANDevice.1.X_GponInterafceConfig.RXPower`, `${IGD}.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.RXPower`]);
    const rxNum = rx === null ? null : Number(rx);
    return {
        device_id: doc._id,
        serial_number: id._SerialNumber || first(doc, [`${IGD}.DeviceInfo.SerialNumber`, `${DEV}.DeviceInfo.SerialNumber`]),
        manufacturer: id._Manufacturer || null,
        product_class: id._ProductClass || null,
        oui: id._OUI || null,
        model: first(doc, [`${IGD}.DeviceInfo.ModelName`, `${DEV}.DeviceInfo.ModelName`]) || id._ProductClass || null,
        software_version: first(doc, [`${IGD}.DeviceInfo.SoftwareVersion`, `${DEV}.DeviceInfo.SoftwareVersion`]),
        hardware_version: first(doc, [`${IGD}.DeviceInfo.HardwareVersion`, `${DEV}.DeviceInfo.HardwareVersion`]),
        pppoe_username: first(doc, ['VirtualParameters.pppoeUsername', `${IGD}.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username`, `${DEV}.PPP.Interface.1.Username`]),
        ip_address: first(doc, ['VirtualParameters.pppoeIP', `${IGD}.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress`]),
        rx_power: Number.isFinite(rxNum) ? rxNum : null,
        ssid: first(doc, [`${IGD}.LANDevice.1.WLANConfiguration.1.SSID`, `${DEV}.WiFi.SSID.1.SSID`]),
        tags: Array.isArray(doc._tags) ? doc._tags : [],
        last_inform: doc._lastInform || null,
        registered: doc._registered || null
    };
}

function isOnline(lastInform, thresholdMs, now = Date.now()) {
    if (!lastInform) return null;
    const t = new Date(lastInform).getTime();
    if (!Number.isFinite(t)) return null;
    return now - t <= thresholdMs;
}

/** Aliran data model (TR-098 atau TR-181) dari dokumen. */
function dataModel(doc) {
    if (doc && doc[IGD]) return 'tr098';
    if (doc && doc[DEV]) return 'tr181';
    return 'unknown';
}

/** Daftar WLAN aktual dari perangkat. Band hanya diisi bila terbukti dari data perangkat. */
function wifiInterfaces(doc) {
    const out = [];
    if (dataModel(doc) === 'tr098') {
        for (const i of childKeys(doc, `${IGD}.LANDevice.1.WLANConfiguration`)) {
            const b = `${IGD}.LANDevice.1.WLANConfiguration.${i}`;
            const ssid = val(doc, `${b}.SSID`);
            const std = val(doc, `${b}.Standard`);
            const chan = val(doc, `${b}.Channel`);
            const bandRaw = first(doc, [`${b}.OperatingFrequencyBand`, `${b}.X_CT-COM_Band`]);
            let band = null;
            if (bandRaw) band = /5/.test(String(bandRaw)) ? '5GHz' : (/2/.test(String(bandRaw)) ? '2.4GHz' : null);
            else if (std && /ac|^a/i.test(String(std))) band = '5GHz';
            else if (Number(chan) >= 36) band = '5GHz';
            else if (Number(chan) >= 1 && Number(chan) <= 14) band = '2.4GHz';
            const pskPath = [`${b}.PreSharedKey.1.KeyPassphrase`, `${b}.KeyPassphrase`, `${b}.X_CT-COM_KeyPassphrase`].find((p) => pick(doc, p) !== undefined) || null;
            out.push({
                index: Number(i), base: b, ssid, enabled: val(doc, `${b}.Enable`), band, channel: chan, standard: std,
                security: val(doc, `${b}.BeaconType`) || val(doc, `${b}.X_CT-COM_BeaconType`),
                clients: val(doc, `${b}.TotalAssociations`),
                paths: { ssid: `${b}.SSID`, enable: `${b}.Enable`, password: pskPath }, passwordWritable: Boolean(pskPath)
            });
        }
    } else if (dataModel(doc) === 'tr181') {
        for (const i of childKeys(doc, `${DEV}.WiFi.SSID`)) {
            const b = `${DEV}.WiFi.SSID.${i}`;
            const lower = val(doc, `${b}.LowerLayers`) || '';
            const radio = /Radio\.(\d+)/.exec(lower);
            const radioBase = radio ? `${DEV}.WiFi.Radio.${radio[1]}` : null;
            const bandRaw = radioBase ? val(doc, `${radioBase}.OperatingFrequencyBand`) : null;
            const apIdx = childKeys(doc, `${DEV}.WiFi.AccessPoint`).find((a) => String(val(doc, `${DEV}.WiFi.AccessPoint.${a}.SSIDReference`) || '').endsWith(`.SSID.${i}`));
            const pskPath = apIdx ? `${DEV}.WiFi.AccessPoint.${apIdx}.Security.KeyPassphrase` : null;
            out.push({
                index: Number(i), base: b, ssid: val(doc, `${b}.SSID`), enabled: val(doc, `${b}.Enable`),
                band: bandRaw ? (/5/.test(bandRaw) ? '5GHz' : (/2/.test(bandRaw) ? '2.4GHz' : null)) : null,
                channel: radioBase ? val(doc, `${radioBase}.Channel`) : null, standard: radioBase ? val(doc, `${radioBase}.OperatingStandards`) : null,
                security: pskPath ? val(doc, `${DEV}.WiFi.AccessPoint.${apIdx}.Security.ModeEnabled`) : null,
                clients: apIdx ? val(doc, `${DEV}.WiFi.AccessPoint.${apIdx}.AssociatedDeviceNumberOfEntries`) : null,
                paths: { ssid: `${b}.SSID`, enable: `${b}.Enable`, password: pskPath }, passwordWritable: Boolean(pskPath && pick(doc, pskPath) !== undefined)
            });
        }
    }
    return out;
}

function wanConnections(doc) {
    const out = [];
    if (dataModel(doc) === 'tr098') {
        for (const d of childKeys(doc, `${IGD}.WANDevice`)) {
            for (const c of childKeys(doc, `${IGD}.WANDevice.${d}.WANConnectionDevice`)) {
                for (const kind of ['WANPPPConnection', 'WANIPConnection']) {
                    for (const n of childKeys(doc, `${IGD}.WANDevice.${d}.WANConnectionDevice.${c}.${kind}`)) {
                        const b = `${IGD}.WANDevice.${d}.WANConnectionDevice.${c}.${kind}.${n}`;
                        out.push({
                            path: b, type: kind === 'WANPPPConnection' ? 'PPPoE' : 'IP', name: val(doc, `${b}.Name`),
                            enabled: val(doc, `${b}.Enable`), status: val(doc, `${b}.ConnectionStatus`),
                            username: val(doc, `${b}.Username`), ip: val(doc, `${b}.ExternalIPAddress`),
                            gateway: val(doc, `${b}.DefaultGateway`), dns: val(doc, `${b}.DNSServers`), mac: val(doc, `${b}.MACAddress`),
                            vlan: val(doc, `${b}.X_HW_VLAN`) ?? val(doc, `${b}.X_ZTE-COM_VLANIDMark`) ?? null,
                            uptime: val(doc, `${b}.Uptime`)
                        });
                    }
                }
            }
        }
    } else if (dataModel(doc) === 'tr181') {
        for (const n of childKeys(doc, `${DEV}.IP.Interface`)) {
            const b = `${DEV}.IP.Interface.${n}`;
            out.push({ path: b, type: 'IP', name: val(doc, `${b}.Name`), enabled: val(doc, `${b}.Enable`), status: val(doc, `${b}.Status`), ip: val(doc, `${b}.IPv4Address.1.IPAddress`), mac: null, username: null });
        }
        for (const n of childKeys(doc, `${DEV}.PPP.Interface`)) {
            const b = `${DEV}.PPP.Interface.${n}`;
            out.push({ path: b, type: 'PPPoE', name: val(doc, `${b}.Name`), enabled: val(doc, `${b}.Enable`), status: val(doc, `${b}.Status`), username: val(doc, `${b}.Username`), ip: null });
        }
    }
    return out;
}

function lanInfo(doc) {
    const ports = [];
    if (dataModel(doc) === 'tr098') {
        for (const i of childKeys(doc, `${IGD}.LANDevice.1.LANEthernetInterfaceConfig`)) {
            const b = `${IGD}.LANDevice.1.LANEthernetInterfaceConfig.${i}`;
            ports.push({ index: Number(i), enabled: val(doc, `${b}.Enable`), status: val(doc, `${b}.Status`), speed: val(doc, `${b}.MaxBitRate`), duplex: val(doc, `${b}.DuplexMode`), mac: val(doc, `${b}.MACAddress`) });
        }
    } else if (dataModel(doc) === 'tr181') {
        for (const i of childKeys(doc, `${DEV}.Ethernet.Interface`)) {
            const b = `${DEV}.Ethernet.Interface.${i}`;
            ports.push({ index: Number(i), enabled: val(doc, `${b}.Enable`), status: val(doc, `${b}.Status`), speed: val(doc, `${b}.CurrentBitRate`), duplex: val(doc, `${b}.DuplexMode`), mac: val(doc, `${b}.MACAddress`) });
        }
    }
    const dhcp = dataModel(doc) === 'tr098' ? {
        enabled: val(doc, `${IGD}.LANDevice.1.LANHostConfigManagement.DHCPServerEnable`),
        min: val(doc, `${IGD}.LANDevice.1.LANHostConfigManagement.MinAddress`),
        max: val(doc, `${IGD}.LANDevice.1.LANHostConfigManagement.MaxAddress`),
        gateway: val(doc, `${IGD}.LANDevice.1.LANHostConfigManagement.IPInterface.1.IPInterfaceIPAddress`)
    } : null;
    const hosts = [];
    const hbase = dataModel(doc) === 'tr098' ? `${IGD}.LANDevice.1.Hosts.Host` : `${DEV}.Hosts.Host`;
    for (const i of childKeys(doc, hbase)) {
        hosts.push({ hostname: val(doc, `${hbase}.${i}.HostName`), ip: val(doc, `${hbase}.${i}.IPAddress`), mac: val(doc, `${hbase}.${i}.MACAddress`), active: val(doc, `${hbase}.${i}.Active`), iface: val(doc, `${hbase}.${i}.InterfaceType`) ?? val(doc, `${hbase}.${i}.Layer1Interface`) });
    }
    return { ports, dhcp, hosts };
}

function deviceInfo(doc) {
    const m = dataModel(doc) === 'tr181' ? DEV : IGD;
    const id = doc._deviceId || {};
    return {
        data_model: dataModel(doc),
        manufacturer: id._Manufacturer || val(doc, `${m}.DeviceInfo.Manufacturer`), oui: id._OUI || null,
        product_class: id._ProductClass || null, model: val(doc, `${m}.DeviceInfo.ModelName`),
        serial_number: id._SerialNumber || val(doc, `${m}.DeviceInfo.SerialNumber`),
        hardware_version: val(doc, `${m}.DeviceInfo.HardwareVersion`), software_version: val(doc, `${m}.DeviceInfo.SoftwareVersion`),
        uptime_seconds: val(doc, `${m}.DeviceInfo.UpTime`),
        cpu_usage: first(doc, [`${m}.DeviceInfo.ProcessStatus.CPUUsage`]), memory_free: first(doc, [`${m}.DeviceInfo.MemoryStatus.Free`]),
        memory_total: first(doc, [`${m}.DeviceInfo.MemoryStatus.Total`]),
        connection_request_url: val(doc, `${m}.ManagementServer.ConnectionRequestURL`),
        periodic_inform_interval: val(doc, `${m}.ManagementServer.PeriodicInformInterval`),
        registered: doc._registered || null, last_inform: doc._lastInform || null, last_boot: doc._lastBoot || null, last_bootstrap: doc._lastBootstrap || null,
        tags: Array.isArray(doc._tags) ? doc._tags : []
    };
}

function opticalInfo(doc) {
    const gp = `${IGD}.WANDevice.1.X_GponInterafceConfig`;
    const zte = `${IGD}.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig`;
    return {
        rx_power: first(doc, ['VirtualParameters.RXPower', `${gp}.RXPower`, `${zte}.RXPower`]),
        tx_power: first(doc, ['VirtualParameters.TXPower', `${gp}.TXPower`, `${zte}.TXPower`]),
        temperature: first(doc, [`${gp}.TransceiverTemperature`, `${zte}.TransceiverTemperature`]),
        voltage: first(doc, [`${gp}.SupplyVoltage`, `${zte}.SupplyVoltage`]),
        bias_current: first(doc, [`${gp}.BiasCurrent`, `${zte}.BiasCurrent`])
    };
}

function statistics(doc) {
    const out = { wan: [], lan: [] };
    for (const w of wanConnections(doc)) {
        out.wan.push({
            name: w.name || w.path, bytes_sent: val(doc, `${w.path}.Stats.EthernetBytesSent`) ?? val(doc, `${w.path}.Stats.BytesSent`),
            bytes_received: val(doc, `${w.path}.Stats.EthernetBytesReceived`) ?? val(doc, `${w.path}.Stats.BytesReceived`)
        });
    }
    if (dataModel(doc) === 'tr098') {
        for (const i of childKeys(doc, `${IGD}.LANDevice.1.LANEthernetInterfaceConfig`)) {
            const b = `${IGD}.LANDevice.1.LANEthernetInterfaceConfig.${i}.Stats`;
            out.lan.push({ index: Number(i), bytes_sent: val(doc, `${b}.BytesSent`), bytes_received: val(doc, `${b}.BytesReceived`), errors_sent: val(doc, `${b}.ErrorsSent`), errors_received: val(doc, `${b}.ErrorsReceived`) });
        }
    }
    return out;
}

module.exports = { SUMMARY_PROJECTION, summarize, isOnline, dataModel, wifiInterfaces, wanConnections, lanInfo, deviceInfo, opticalInfo, statistics, val, pick };
