'use strict';
/**
 * ZTE Center — parser output CLI ZTE C300/C320 (ZXAN V1.2 & V2.1).
 * Semua parser toleran: baris echo perintah, prompt `host#`, dan baris kosong diabaikan.
 * Format diverifikasi dengan output asli C300 V2.1.0.
 */

const { maskSecrets } = require('./cliGuard');

const PROMPT_LINE = /^[A-Za-z0-9_.\-]+(\([A-Za-z0-9\-_]+\))?#\s*$/;

function lines(text) {
    return String(text || '')
        .replace(/[\r\x00]/g, '')
        .split('\n')
        .filter((l) => !PROMPT_LINE.test(l.trim()) && !/^\s*show\s/i.test(l) && !/^Building configuration/i.test(l));
}

const num = (v) => {
    if (v === undefined || v === null) return null;
    const m = String(v).match(/-?\d+(\.\d+)?/);
    return m ? Number(m[0]) : null;
};

/** Parse daftar "a: b" menjadi objek. Key dinormalisasi tetap seperti aslinya. */
function keyValues(text) {
    const out = {};
    for (const l of lines(text)) {
        const m = l.match(/^\s*([^:]{1,48}?)\s*:\s?(.*)$/);
        if (m && !/^-+$/.test(m[1])) out[m[1].trim()] = m[2].trim();
    }
    return out;
}

/** Pecah teks menjadi blok berdasarkan baris kunci pembuka (mis. "Profile name"). */
function blocks(text, startRe) {
    const out = [];
    let cur = null;
    for (const l of lines(text)) {
        if (startRe.test(l)) {
            cur = [];
            out.push(cur);
        }
        if (cur) cur.push(l);
    }
    return out.map((b) => b.join('\n'));
}

// --------------------------------------------------------------------- sistem

function parseSystemGroup(text) {
    const kv = keyValues(text);
    const uptime = kv['Started before'] || '';
    const d = uptime.match(/(\d+)\s*day/);
    const h = uptime.match(/(\d+)\s*hour/);
    const mi = uptime.match(/(\d+)\s*minute/);
    const desc = kv['System Description'] || '';
    const ver = desc.match(/Version\s+(V[\d.]+)/i);
    const model = desc.match(/\b(C3[02]0|C6[05]0)\b/);
    return {
        hostname: kv['System name'] || null,
        description: desc || null,
        model: model ? model[1] : null,
        version: ver ? ver[1] : null,
        uptime: uptime || null,
        uptimeSeconds: (d || h || mi) ? ((Number(d?.[1] || 0) * 86400) + (Number(h?.[1] || 0) * 3600) + (Number(mi?.[1] || 0) * 60)) : null,
        objectId: kv['System ObjectId'] || null
    };
}

function parseVersionRunning(text) {
    const rows = [];
    for (const l of lines(text)) {
        const m = l.match(/^\s*(\d+\/\d+\/\d+)\s+(\S+)\s+(\S+)\s+(V[\w.]+)\s+(\d{4}-\d\d-\d\d\s+[\d: ]+?)\s+(\d+)\s*$/);
        if (m) rows.push({ phyLoc: m[1], fileType: m[2], verType: m[3], verTag: m[4], buildTime: m[5].trim(), length: Number(m[6]) });
    }
    return rows;
}

function parseCard(text) {
    const rows = [];
    for (const l of lines(text)) {
        if (!/^\s*\d+\s+\d+\s+\d+\s+/.test(l)) continue;
        const t = l.trim().split(/\s+/);
        const [rack, shelf, slot] = t.slice(0, 3).map(Number);
        const status = t[t.length - 1];
        const mid = t.slice(3, -1);
        // Kolom: CfgType RealType Port HardVer SoftVer — RealType/HardVer/SoftVer bisa kosong
        const cfgType = mid[0] || null;
        let realType = null;
        let port = null;
        let rest = [];
        if (mid[1] !== undefined && /^\d+$/.test(mid[1])) {
            port = Number(mid[1]);
            rest = mid.slice(2);
        } else {
            realType = mid[1] || null;
            port = mid[2] !== undefined && /^\d+$/.test(mid[2]) ? Number(mid[2]) : null;
            rest = mid.slice(port === null ? 2 : 3);
        }
        rows.push({
            rack, shelf, slot, cfgType, realType, port,
            hardVer: rest[0] || null,
            softVer: rest[1] || null,
            status,
            online: /INSERVICE|STANDBY/i.test(status),
            role: cardRole(cfgType)
        });
    }
    return rows;
}

function cardRole(type) {
    const t = String(type || '').toUpperCase();
    if (/^GT/.test(t) || /^GP/.test(t) || /^GT?GO/.test(t)) return 'pon';
    if (/^SC|^SM/.test(t)) return 'control';
    if (/^HU|^GU|^XU|^HV/.test(t)) return 'uplink';
    if (/^PR|^PW/.test(t)) return 'power';
    return 'other';
}

function parseFan(text) {
    const kv = keyValues(text);
    const fans = [];
    for (const l of lines(text)) {
        const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/);
        if (m) fans.push({ id: Number(m[1]), level: Number(m[2]), rpm: Number(m[3]) });
    }
    return {
        controlType: kv.FanControlType || null,
        envTemperature: num(kv['Environment Temperature']),
        fanTemperature: num(kv['Fan Temperature']),
        highThreshold: num(kv.HighTemperatureThreshold),
        criticalThreshold: num(kv.CriticalTemperatureThreshold),
        powerMode: kv.EnvPowerMode || null,
        fanboardStatus: kv['Upper Fanboard Status'] || null,
        fans
    };
}

function parseProcessor(text) {
    const rows = [];
    for (const l of lines(text)) {
        const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(\d+)%\s+(\d+)%\s+(\d+)\s+(\d+(?:\.\d+)?)%/);
        if (m) rows.push({ rack: +m[1], shelf: +m[2], slot: +m[3], cpu5s: +m[4], cpu1m: +m[5], cpu5m: +m[6], memMb: +m[7], memUsage: +m[8] });
    }
    return rows;
}

// --------------------------------------------------------------------- VLAN

function expandVlanList(list) {
    const out = [];
    for (const part of String(list || '').split(',')) {
        const p = part.trim();
        if (!p) continue;
        const m = p.match(/^(\d+)(?:-(\d+))?$/);
        if (!m) continue;
        const a = Number(m[1]);
        const b = m[2] ? Number(m[2]) : a;
        for (let v = a; v <= b && v <= 4094; v++) out.push(v);
    }
    return out;
}

/** Ringkas array VLAN menjadi "1,100,199-200". */
function compressVlanList(vlans) {
    const s = [...new Set(vlans.map(Number))].filter((v) => v >= 1 && v <= 4094).sort((a, b) => a - b);
    const parts = [];
    for (let i = 0; i < s.length; i++) {
        let j = i;
        while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
        parts.push(j > i ? `${s[i]}-${s[j]}` : `${s[i]}`);
        i = j;
    }
    return parts.join(',');
}

function parseVlanSummary(text) {
    const ls = lines(text);
    const countLine = ls.find((l) => /created vlan/i.test(l)) || '';
    const lists = ls.filter((l) => /^\s*\d+([-,]\d+)*[\s,]*$/.test(l)).map((l) => l.trim().replace(/,$/, ''));
    // Fallback format V1.2: "The created vlans: 1,100-102"
    const inline = countLine.match(/:\s*([\d,\- ]+)$/);
    let vlans = expandVlanList(lists.join(','));
    if (!vlans.length && inline && /,|-/.test(inline[1])) vlans = expandVlanList(inline[1].replace(/\s/g, ''));
    const count = num(countLine.match(/num\s*:\s*(\d+)/i)?.[1]);
    return { count: count ?? vlans.length, vlans };
}

// --------------------------------------------------------------------- profil GPON

function parseTcontProfiles(text) {
    return blocks(text, /^\s*Profile name\s*:/i).map((b) => {
        const nm = b.match(/Profile name\s*:\s*(\S+)/i)[1];
        const row = b.split('\n').find((l) => /^\s*\d+\s+\d+\s+\d+\s+\d+/.test(l));
        if (row) {
            const t = row.trim().split(/\s+/);
            return { name: nm, type: +t[0], fixedKbps: +t[1], assuredKbps: +t[2], maxKbps: +t[3] };
        }
        // Format alternatif "Type:4 FBW(kbps):0 ABW(kbps):0 MBW(kbps):1024000"
        const kv = (k) => num((b.match(new RegExp(`${k}[^:]*:\\s*(-?\\d+)`, 'i')) || [])[1]);
        return { name: nm, type: kv('Type'), fixedKbps: kv('FBW'), assuredKbps: kv('ABW|AssuredBW'), maxKbps: kv('MBW|MaxBW') };
    });
}

function parseTrafficProfiles(text) {
    return blocks(text, /^\s*Profile name\s*:/i).map((b) => {
        const nm = b.match(/Profile name\s*:\s*(\S+)/i)[1];
        const row = b.split('\n').find((l) => /^\s*\d+\s+\d+/.test(l));
        if (row) {
            const t = row.trim().split(/\s+/);
            return { name: nm, sirKbps: +t[0], pirKbps: +t[1], cbs: t[2] || null, pbs: t[3] || null };
        }
        const kv = (k) => num((b.match(new RegExp(`${k}[^:]*:\\s*(-?\\d+)`, 'i')) || [])[1]);
        return { name: nm, sirKbps: kv('SIR|CIR'), pirKbps: kv('PIR'), cbs: null, pbs: null };
    });
}

function parseOnuTypes(text) {
    return blocks(text, /^\s*ONU type name\s*:|^\s*Onu type\s*:/i).map((b) => {
        const kv = keyValues(b);
        return {
            name: kv['ONU type name'] || kv['Onu type'] || null,
            ponType: kv['PON type'] || kv['Pon type'] || null,
            description: kv.Description || '',
            maxTcont: num(kv['Max T-CONT']),
            maxGemport: num(kv['Max GEM port']),
            maxIpHost: num(kv['Max IP host'])
        };
    }).filter((t) => t.name);
}

function parseVlanProfiles(text) {
    return blocks(text, /^\s*Profile name\s*:/i).map((b) => {
        const kv = keyValues(b);
        return {
            name: kv['Profile name'],
            tagMode: kv['Tag mode'] || null,
            cvlan: num(kv.CVLAN),
            cvlanPrio: num(kv['CVLAN priority'])
        };
    }).filter((p) => p.name);
}

// --------------------------------------------------------------------- ONU

const SN_VENDORS = {
    ZTEG: 'ZTE', ZTEN: 'ZTE', F663: 'ZTE (F663)', F660: 'ZTE (F660)', F670: 'ZTE (F670)', L663: 'ZTE/OEM', TF62: 'ZTE/OEM',
    HWTC: 'Huawei', HWTT: 'Huawei', FHTT: 'FiberHome', ALCL: 'Nokia',
    CIOT: 'CIOT', ZICG: 'ZICG', GMTK: 'GM', TPLG: 'TP-Link', SKYW: 'Skyworth', HALN: 'Hioso',
    ZNTS: 'ZTE/Generic', BDCM: 'Broadcom', RTKG: 'Realtek', RTEG: 'RTEG', CMHI: 'CMHI', GGCL: 'GGCL',
    YHTC: 'Youhua', DDSN: 'DDSN', NOKG: 'Nokia',
    KEXN: 'Kexun', VSOL: 'V-SOL', GPON: 'Generic', XPON: 'Generic', ELTX: 'Eltex', CDTC: 'C-Data', TWCS: 'Twinsun'
};

function guessVendor(sn) {
    const p = String(sn || '').slice(0, 4).toUpperCase();
    if (SN_VENDORS[p]) return SN_VENDORS[p];
    return /^[A-Z]{4}/.test(p) ? p : 'Tidak dikenal';
}

function parseUncfg(text) {
    const out = [];
    for (const l of lines(text)) {
        const m = l.match(/(?:gpon-onu_)?(\d{1,2})\/(\d{1,2})\/(\d{1,2}):(\d{1,3})\s+([A-Za-z0-9]{8,16})(?:\s+(\S+))?/);
        if (!m) continue;
        const sn = m[5].toUpperCase();
        out.push({
            shelf: +m[1], slot: +m[2], port: +m[3], index: +m[4],
            pon: `${m[1]}/${m[2]}/${m[3]}`,
            sn, state: m[6] || null, vendor: guessVendor(sn)
        });
    }
    return out;
}

/** Dari `show running-config interface gpon-olt_x/y/z`. */
function parseOltInterfaceConfig(text) {
    const onus = [];
    let shutdown = null;
    for (const l of lines(text)) {
        const m = l.match(/^\s*onu\s+(\d+)\s+type\s+(\S+)\s+(?:sn|loid|pw)\s+(\S+)/i);
        if (m) onus.push({ onuId: +m[1], type: m[2], sn: m[3] });
        if (/^\s*shutdown\s*$/.test(l)) shutdown = true;
        if (/^\s*no shutdown\s*$/.test(l)) shutdown = false;
    }
    return { onus, shutdown };
}

function nextFreeOnuId(usedIds, max = 128) {
    const used = new Set((usedIds || []).map(Number));
    for (let i = 1; i <= max; i++) if (!used.has(i)) return i;
    return null;
}

/** ID setelah ONU terakhir (kebiasaan admin: "meneruskan nomor terakhir"); bila sudah 128 → celah pertama. */
function nextAfterLastOnuId(usedIds, max = 128) {
    const ids = (usedIds || []).map(Number).filter((n) => n >= 1 && n <= max);
    const last = ids.length ? Math.max(...ids) : 0;
    return last < max ? last + 1 : nextFreeOnuId(ids, max);
}

function parseOnuState(text) {
    const out = [];
    for (const l of lines(text)) {
        const m = l.match(/^\s*(?:gpon-onu_)?(\d+\/\d+\/\d+):(\d+)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(\S+))?/);
        if (m) out.push({ pon: m[1], onuId: +m[2], onu: `${m[1]}:${m[2]}`, admin: m[3], omcc: m[4], phase: m[5], channel: m[6] || null });
    }
    return out;
}

function parseOnuBaseinfo(text) {
    const out = [];
    for (const l of lines(text)) {
        const m = l.match(/^\s*gpon-onu_(\d+\/\d+\/\d+):(\d+)\s+(\S+)\s+(\S+)\s+(?:SN:)?(\S+)\s+(\S+)/);
        if (m) out.push({ pon: m[1], onuId: +m[2], onu: `${m[1]}:${m[2]}`, type: m[3], mode: m[4], sn: m[5], state: m[6] });
    }
    return out;
}

function parseDetailInfo(text) {
    const head = [];
    const history = [];
    let inHist = false;
    for (const l of lines(text)) {
        if (/^-{6,}/.test(l.trim())) { inHist = true; continue; }
        if (inHist) {
            const m = l.match(/^\s*(\d+)\s+(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s+(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s*(\S*)/);
            if (m) {
                const off = m[3].startsWith('0000') ? null : m[3];
                history.push({ no: +m[1], online: m[2], offline: off, cause: m[4] || (off ? 'Unknown' : null) });
            }
        } else head.push(l);
    }
    const kv = keyValues(head.join('\n'));
    const dur = kv['Online Duration'] || '';
    return {
        iface: kv['ONU interface'] || null,
        name: kv.Name || null,
        type: kv.Type || null,
        state: kv.State || null,
        adminState: kv['Admin state'] || null,
        phase: kv['Phase state'] || null,
        configState: kv['Config state'] || null,
        authMode: kv['Authentication mode'] || null,
        sn: kv['Serial number'] || null,
        description: kv.Description || null,
        distanceM: num(kv['ONU Distance']),
        onlineDuration: dur || null,
        // Hanya 10 riwayat terakhir (OLT menyimpan 10)
        history: history.slice(-10)
    };
}

function parseAttenuation(text) {
    const out = { up: null, down: null };
    for (const l of lines(text)) {
        const up = l.match(/^\s*up\s+Rx\s*:\s*(\S+?)\(dbm\)\s+Tx\s*:\s*(\S+?)\(dbm\)\s+(\S+?)\(dB\)/i);
        if (up) out.up = { oltRx: num(up[1]), onuTx: num(up[2]), attenuation: num(up[3]) };
        const dn = l.match(/^\s*down\s+Tx\s*:\s*(\S+?)\(dbm\)\s+Rx\s*:\s*(\S+?)\(dbm\)\s+(\S+?)\(dB\)/i);
        if (dn) out.down = { oltTx: num(dn[1]), onuRx: num(dn[2]), attenuation: num(dn[3]) };
    }
    return out;
}

function parseWanIp(text) {
    return blocks(text, /^\s*WAN index\s*:/i).map((b) => {
        const kv = keyValues(b);
        return {
            index: num(kv['WAN index']),
            mode: kv.Mode || null,
            username: kv.Username || null,
            password: kv.Password ? '********' : null,
            status: kv.Status || null,
            vlanTagMode: kv['VLAN tag mode'] || null,
            cvlan: num(kv.CVLAN),
            ip: kv['Current IP'] || null,
            mask: kv['Current mask'] || null,
            gateway: kv['Current gateway'] || null,
            dns1: kv['Current primary DNS'] || null,
            mac: kv['MAC address'] || null,
            pingResponse: kv['Ping response'] || null,
            hostId: num(kv['IP host ID'])
        };
    });
}

function parseRemoteEth(text) {
    return blocks(text, /^\s*Interface\s*:/i).map((b) => {
        const kv = keyValues(b);
        return {
            port: kv.Interface,
            speed: kv['Speed status'] || null,
            operate: kv['Operate status'] || null,
            admin: kv['Admin status'] || null,
            linkUp: /enable|up/i.test(kv['Operate status'] || '')
        };
    }).filter((p) => p.port);
}

function parseRemoteEquip(text) {
    const kv = keyValues(text);
    return {
        vendor: kv['Vendor ID'] || null,
        version: kv.Version || null,
        model: kv.Model || kv['Equipment ID'] || null,
        sn: kv.SN || null,
        operate: kv['Operate status'] || null
    };
}

function parseMacTable(text) {
    const out = [];
    for (const l of lines(text)) {
        const m = l.match(/^\s*([0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4})\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/i);
        if (m) out.push({ mac: m[1].toLowerCase(), vlan: +m[2], type: m[3], port: m[4], vc: (m[5] || '').trim() || null });
    }
    return out;
}

/** `show pon power olt-rx|onu-rx gpon-olt_x` → [{onu, rx}]. */
function parsePonPowerList(text) {
    const out = [];
    for (const l of lines(text)) {
        const m = l.match(/^\s*gpon-onu_(\d+\/\d+\/\d+):(\d+)\s+(\S+)/);
        if (m) out.push({ pon: m[1], onuId: +m[2], onu: `${m[1]}:${m[2]}`, rx: /N\/A/i.test(m[3]) ? null : num(m[3]) });
    }
    return out;
}

function parseOpticalModule(text) {
    const t = lines(text).join('\n');
    const pick = (k) => {
        const m = t.match(new RegExp(`${k}\\s*:\\s*([^\\s][^\\n]*?)(?=\\s{2,}[A-Z][\\w-]*\\s*:|$)`, 'm'));
        return m ? m[1].trim() : null;
    };
    return {
        vendor: pick('Vendor-Name'),
        partNo: pick('Vendor-Pn'),
        moduleType: pick('Module-Type'),
        wavelength: num(pick('Wavelength')),
        distance: pick('Trans-Distance'),
        rxPower: /N\/A/.test(pick('RxPower') || 'N/A') ? null : num(pick('RxPower')),
        txPower: num(pick('TxPower')),
        temperature: num(pick('Temperature')),
        biasMa: num(pick('TxBias-Current'))
    };
}

function parseInterfaceStatus(text) {
    const ls = lines(text);
    const first = ls.find((l) => /\bis\s+(up|down|activate|deactivate)/i.test(l)) || '';
    const m = first.match(/^(\S+)\s+is\s+(\w+)\s*,\s*line protocol is\s+(\w+)/i);
    const desc = (ls.find((l) => /Description is/i.test(l)) || '').replace(/.*Description is\s*/i, '').replace(/\.$/, '').trim();
    const util = (ls.find((l) => /utilization/i.test(l)) || '').match(/input\s+([\d.]+)%.*output\s+([\d.]+)%/i);
    const reg = (ls.find((l) => /number of registered onus/i.test(l)) || '').match(/has\s+(\d+)\s+onus.*registered onus is\s+(\d+)/i);
    return {
        iface: m ? m[1] : null,
        admin: m ? m[2] : null,
        protocol: m ? m[3] : null,
        up: m ? /up|activate/i.test(m[2]) && /up/i.test(m[3]) : false,
        description: desc && desc !== 'none' ? desc : null,
        utilIn: util ? Number(util[1]) : null,
        utilOut: util ? Number(util[2]) : null,
        onuCapacity: reg ? Number(reg[1]) : null,
        onuRegistered: reg ? Number(reg[2]) : null
    };
}

/** Pecah running-config menjadi blok `interface X ... !`. */
function parseRunningInterfaces(text) {
    const out = {};
    let cur = null;
    for (const l of lines(text)) {
        const m = l.match(/^interface\s+(\S+)/);
        if (m) { cur = { name: m[1], lines: [] }; out[m[1]] = cur; continue; }
        if (cur && /^!/.test(l)) { cur = null; continue; }
        if (cur && l.trim()) cur.lines.push(l.trim());
    }
    return out;
}

/** Info switchport untuk port uplink dari blok running-config. */
function parseUplinkConfig(block) {
    const ls = block?.lines || [];
    const tagged = [];
    let mode = null;
    let pvid = null;
    let shutdown = false;
    let speed = null;
    for (const l of ls) {
        let m;
        if ((m = l.match(/^switchport mode (\S+)/))) mode = m[1];
        if ((m = l.match(/^switchport vlan (\S+) tag/))) tagged.push(...expandVlanList(m[1]));
        if ((m = l.match(/^switchport default vlan (\d+)/))) pvid = +m[1];
        if ((m = l.match(/^speed (\d+)/))) speed = +m[1];
        if (/^shutdown$/.test(l)) shutdown = true;
    }
    return { mode, taggedVlans: [...new Set(tagged)].sort((a, b) => a - b), pvid, shutdown, speed };
}

/** Ambil daftar port uplink (gei/xgei/smartgroup) beserta konfigurasi dari running-config. */
function parseUplinks(runningConfig) {
    const ifaces = parseRunningInterfaces(runningConfig);
    return Object.values(ifaces)
        .filter((b) => /^(x?gei_|smartgroup)/.test(b.name))
        .map((b) => ({ name: b.name, ...parseUplinkConfig(b) }));
}

/** Konfigurasi ONU dari `show running-config interface gpon-onu_` + `show onu running config`. */
function parseOnuConfig(ifaceText, mngText) {
    const ifl = lines(ifaceText).map((l) => l.trim()).filter(Boolean);
    const mng = lines(mngText).map((l) => l.trim()).filter(Boolean);
    const pick = (arr, re) => { for (const l of arr) { const m = l.match(re); if (m) return m; } return null; };
    const tc = pick(ifl, /^tcont\s+(\d+)\s+(?:name\s+\S+\s+)?profile\s+(\S+)/);
    const gt = pick(ifl, /^gemport\s+\d+\s+traffic-limit\s+upstream\s+(\S+)\s+downstream\s+(\S+)/);
    const sp = pick(ifl, /^service-port\s+(\d+)\s+vport\s+\d+\s+user-vlan\s+(\d+)\s+vlan\s+(\d+)/);
    const wan = pick(mng, /^wan-ip\s+\d+\s+mode\s+(\S+)(?:\s+username\s+(\S+))?/);
    const vp = pick(mng, /vlan-profile\s+(\S+)/);
    return {
        name: pick(ifl, /^name\s+(.+)$/)?.[1] || null,
        description: pick(ifl, /^description\s+(.+)$/)?.[1] || null,
        tcontProfile: tc ? tc[2] : null,
        trafficUp: gt ? gt[1] : null,
        trafficDown: gt ? gt[2] : null,
        servicePort: sp ? { id: +sp[1], userVlan: +sp[2], vlan: +sp[3] } : null,
        wanMode: wan ? wan[1] : null,
        pppoeUser: wan ? wan[2] || null : null,
        vlanProfile: vp ? vp[1] : null,
        ifaceLines: ifl.filter((l) => !/^(interface|Building|end$|!)/.test(l)),
        mngLines: mng.filter((l) => !/^(pon-onu-mng|end$|!)/.test(l)).map((l) => maskSecrets(l))
    };
}

/** Diff baris sederhana (LCS) untuk membandingkan dua snapshot konfigurasi. */
function diffLines(aText, bText, maxLines = 20000) {
    const a = String(aText || '').split('\n').slice(0, maxLines);
    const b = String(bText || '').split('\n').slice(0, maxLines);
    // Potong prefix/suffix sama untuk efisiensi
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let endA = a.length - 1;
    let endB = b.length - 1;
    while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB--; }
    const A = a.slice(start, endA + 1);
    const B = b.slice(start, endB + 1);
    const out = [];
    if (A.length * B.length > 4e6) {
        // Terlalu besar untuk LCS penuh: tampilkan sebagai blok hapus/tambah
        A.forEach((l) => out.push({ op: '-', line: l }));
        B.forEach((l) => out.push({ op: '+', line: l }));
    } else {
        const dp = Array.from({ length: A.length + 1 }, () => new Uint32Array(B.length + 1));
        for (let i = A.length - 1; i >= 0; i--) {
            for (let j = B.length - 1; j >= 0; j--) {
                dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
            }
        }
        let i = 0; let j = 0;
        while (i < A.length && j < B.length) {
            if (A[i] === B[j]) { out.push({ op: ' ', line: A[i] }); i++; j++; }
            else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ op: '-', line: A[i++] }); }
            else { out.push({ op: '+', line: B[j++] }); }
        }
        while (i < A.length) out.push({ op: '-', line: A[i++] });
        while (j < B.length) out.push({ op: '+', line: B[j++] });
    }
    return {
        startLine: start + 1,
        added: out.filter((d) => d.op === '+').length,
        removed: out.filter((d) => d.op === '-').length,
        changes: out
    };
}

module.exports = {
    lines,
    keyValues,
    parseSystemGroup,
    parseVersionRunning,
    parseCard,
    parseFan,
    parseProcessor,
    parseVlanSummary,
    expandVlanList,
    compressVlanList,
    parseTcontProfiles,
    parseTrafficProfiles,
    parseOnuTypes,
    parseVlanProfiles,
    guessVendor,
    parseUncfg,
    parseOltInterfaceConfig,
    nextFreeOnuId,
    nextAfterLastOnuId,
    parseOnuState,
    parseOnuBaseinfo,
    parseDetailInfo,
    parseAttenuation,
    parseWanIp,
    parseRemoteEth,
    parseRemoteEquip,
    parseMacTable,
    parsePonPowerList,
    parseOpticalModule,
    parseInterfaceStatus,
    parseRunningInterfaces,
    parseUplinks,
    parseUplinkConfig,
    parseOnuConfig,
    diffLines
};
