'use strict';
/**
 * ZTE Center — generator script CLI (dry-run).
 *
 * Setiap generator mengembalikan "plan":
 *   { action, target, risk, summary, steps: [step], secrets: [string] }
 * step = { cmd } | { cmd, confirm: 'yes' } | { waitOmci: 'gpon-onu_1/2/1:5' } | { delayMs }
 *
 * Semua input divalidasi oleh cliGuard (melempar ZteCliError bila tidak sah).
 * Sintaks mengikuti konfigurasi asli C300 V2.1 (lihat parsers.js).
 */

const G = require('./cliGuard');

const RISK = { low: 'low', medium: 'medium', high: 'high' };

function plan(action, target, risk, summary, cmds, secrets = []) {
    const steps = cmds.filter(Boolean).map((c) => (typeof c === 'string' ? { cmd: c } : c));
    for (const s of steps) {
        if (s.cmd !== undefined) {
            const why = G.blockedReason(s.cmd);
            if (why) throw new G.ZteCliError(`Perintah diblokir: ${why}`);
        }
    }
    return { action, target, risk, summary, steps, secrets: secrets.filter(Boolean) };
}

/** Teks script untuk pratinjau (password disensor). */
function renderScript(p) {
    return p.steps.map((s) => {
        if (s.waitOmci) return `! --- tunggu ONU ${s.waitOmci} siap OMCI ---`;
        if (s.delayMs) return `! --- jeda ${s.delayMs} ms ---`;
        return G.maskSecrets(s.cmd, p.secrets) + (s.confirm ? '   ! (jawab: yes)' : '');
    }).join('\n');
}

const mbpsToKbps = (v, label) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0 || n > 10000) throw new G.ZteCliError(`${label} harus 1–10000 Mbps`);
    return Math.round(n * 1024);
};

// ======================================================================= Tab 1

function vlanCreate({ vlan, name }) {
    const id = G.vlanId(vlan);
    const nm = name ? G.name(name, 'Nama VLAN', 31) : null;
    return plan('vlan.create', `vlan ${id}`, RISK.low, `Tambah VLAN ${id}`, [
        'configure terminal', `vlan ${id}`, nm && `name ${nm}`, 'exit', 'end'
    ]);
}

function vlanDelete({ vlan }) {
    const id = G.vlanId(vlan);
    if (id === 1) throw new G.ZteCliError('VLAN 1 tidak boleh dihapus');
    return plan('vlan.delete', `vlan ${id}`, RISK.high, `Hapus VLAN ${id}`, ['configure terminal', `no vlan ${id}`, 'end']);
}

function uplinkVlan({ iface, add, remove }) {
    const ifc = G.assertSafeArg(iface, 'Port uplink', { pattern: G.PATTERNS.uplink, maxLen: 24 });
    const addL = add ? G.vlanList(add, 'VLAN ditambah') : null;
    const remL = remove ? G.vlanList(remove, 'VLAN dilepas') : null;
    if (!addL && !remL) throw new G.ZteCliError('Tidak ada perubahan VLAN');
    return plan('uplink.vlan', ifc, RISK.high, `Ubah VLAN trunk ${ifc}`, [
        'configure terminal', `interface ${ifc}`,
        addL && `switchport vlan ${addL} tag`,
        remL && `no switchport vlan ${remL}`,
        'exit', 'end'
    ]);
}

function ponShutdown({ pon, shutdown }) {
    const p = G.ponAddress(pon);
    return plan(shutdown ? 'pon.shutdown' : 'pon.no-shutdown', p.iface, RISK.high,
        `${shutdown ? 'Matikan' : 'Aktifkan'} port ${p.iface}`,
        ['configure terminal', `interface ${p.iface}`, shutdown ? 'shutdown' : 'no shutdown', 'exit', 'end']);
}

function writeConfig() {
    return plan('config.write', 'flash', RISK.low, 'Simpan konfigurasi ke flash', [{ cmd: 'write', timeoutMs: 120000 }]);
}

// ======================================================================= Tab 2

const TCONT_TYPES = {
    1: ['fixed'],
    2: ['assured'],
    3: ['assured', 'maximum'],
    4: ['maximum'],
    5: ['fixed', 'assured', 'maximum']
};

function tcontCreate({ name, type, fixedMbps, assuredMbps, maxMbps }) {
    const nm = G.name(name, 'Nama profil T-CONT');
    const t = G.int(type, 'Tipe T-CONT', 1, 5);
    const val = { fixed: mbpsToKbps(fixedMbps, 'Fixed'), assured: mbpsToKbps(assuredMbps, 'Assured'), maximum: mbpsToKbps(maxMbps, 'Maximum') };
    const parts = TCONT_TYPES[t].map((k) => {
        if (!val[k]) throw new G.ZteCliError(`Tipe ${t} membutuhkan nilai ${k}`);
        return `${k} ${val[k]}`;
    });
    if (t === 3 && val.maximum < val.assured) throw new G.ZteCliError('Maximum harus ≥ Assured');
    return plan('profile.tcont.create', nm, RISK.low, `Buat profil T-CONT ${nm} (type ${t})`, [
        'configure terminal', 'gpon', `profile tcont ${nm} type ${t} ${parts.join(' ')}`, 'exit', 'end'
    ]);
}

function trafficCreate({ name, sirMbps, pirMbps }) {
    const nm = G.name(name, 'Nama profil traffic');
    const sir = mbpsToKbps(sirMbps, 'SIR');
    const pir = mbpsToKbps(pirMbps, 'PIR');
    if (!sir || !pir) throw new G.ZteCliError('SIR dan PIR wajib diisi');
    if (pir < sir) throw new G.ZteCliError('PIR harus ≥ SIR');
    return plan('profile.traffic.create', nm, RISK.low, `Buat profil traffic ${nm}`, [
        'configure terminal', 'gpon', `profile traffic ${nm} sir ${sir} pir ${pir}`, 'exit', 'end'
    ]);
}

function vlanProfileCreate({ name, cvlan, prio }) {
    const id = G.vlanId(cvlan, 'CVLAN');
    const nm = name ? G.name(name, 'Nama VLAN profile') : String(id);
    const pr = prio === undefined || prio === null || prio === '' ? null : G.int(prio, 'Prioritas', 0, 7);
    return plan('profile.vlan.create', nm, RISK.low, `Buat ONU VLAN profile ${nm} (cvlan ${id})`, [
        'configure terminal', 'gpon',
        `onu profile vlan ${nm} tag-mode tag cvlan ${id}${pr !== null ? ` cvlan-prio ${pr}` : ''}`,
        'exit', 'end'
    ]);
}

function onuTypeCreate({ name, description, eth = 4, wifi = 0, pots = 0 }) {
    const nm = G.name(name, 'Nama ONU type');
    const desc = description ? G.assertSafeArg(description, 'Deskripsi', { pattern: /^[A-Za-z0-9_.,\-]+$/, maxLen: 32 }) : `${eth}ETH`;
    const nEth = G.int(eth, 'Jumlah port ETH', 0, 24);
    const nWifi = G.int(wifi, 'Jumlah SSID', 0, 8);
    const nPots = G.int(pots, 'Jumlah POTS', 0, 4);
    const cmds = ['configure terminal', 'pon', `onu-type ${nm} gpon description ${desc}`];
    for (let i = 1; i <= nEth; i++) cmds.push(`onu-type-if ${nm} eth_0/${i}`);
    for (let i = 1; i <= nPots; i++) cmds.push(`onu-type-if ${nm} pots_0/${i}`);
    for (let i = 1; i <= nWifi; i++) cmds.push(`onu-type-if ${nm} wifi_0/${i}`);
    cmds.push('exit', 'end');
    return plan('profile.onutype.create', nm, RISK.low, `Buat ONU type ${nm}`, cmds);
}

function profileDelete({ kind, name }) {
    const nm = G.assertSafeArg(name, 'Nama profil', { pattern: G.PATTERNS.name, maxLen: 32 });
    if (nm === 'default') throw new G.ZteCliError('Profil default tidak boleh dihapus');
    const map = {
        tcont: ['gpon', `no profile tcont ${nm}`],
        traffic: ['gpon', `no profile traffic ${nm}`],
        vlan: ['gpon', `no onu profile vlan ${nm}`],
        onutype: ['pon', `no onu-type ${nm}`]
    };
    if (!map[kind]) throw new G.ZteCliError('Jenis profil tidak dikenal');
    return plan(`profile.${kind}.delete`, nm, RISK.medium, `Hapus profil ${kind} ${nm}`, ['configure terminal', ...map[kind], 'exit', 'end']);
}

// ======================================================================= Tab 3 — provisioning

const MODES = ['pppoe', 'bridge', 'dhcp', 'static', 'dual'];

function onuBaseCommands(o, p) {
    return [
        `interface ${o.onuIface}`,
        p.name && `name ${p.name}`,
        `description ${p.description || p.name || 'ONU'}`,
        `tcont 1 name TCONT-1 profile ${p.tcont}`,
        'gemport 1 name GEM-1 tcont 1',
        `gemport 1 traffic-limit upstream ${p.trafficUp} downstream ${p.trafficDown}`,
        `service-port ${p.servicePortId} vport 1 user-vlan ${p.vlan} vlan ${p.vlan}`
    ];
}

function normalizeProvision(input) {
    const o = G.onuAddress(`${String(input.pon || '').replace(/^gpon-olt_/, '')}:${input.onuId}`);
    const mode = String(input.mode || 'pppoe').toLowerCase();
    if (!MODES.includes(mode)) throw new G.ZteCliError('Mode provisioning tidak dikenal');
    const p = {
        mode,
        sn: G.assertSafeArg(String(input.sn || '').toUpperCase(), 'Serial number', { pattern: G.PATTERNS.sn, maxLen: 16 }),
        onuType: G.assertSafeArg(input.onuType, 'ONU type', { pattern: G.PATTERNS.name, maxLen: 32 }),
        name: input.name ? G.name(input.name, 'Nama ONU', 48) : null,
        description: input.description ? G.name(input.description, 'Deskripsi', 64) : null,
        tcont: G.assertSafeArg(input.tcont || 'default', 'Profil T-CONT', { pattern: G.PATTERNS.name, maxLen: 32 }),
        trafficUp: G.assertSafeArg(input.trafficUp || input.traffic || 'default', 'Traffic upstream', { pattern: G.PATTERNS.name, maxLen: 32 }),
        trafficDown: G.assertSafeArg(input.trafficDown || input.traffic || 'default', 'Traffic downstream', { pattern: G.PATTERNS.name, maxLen: 32 }),
        vlan: G.vlanId(input.vlan),
        servicePortId: input.servicePortId ? G.int(input.servicePortId, 'Service-port ID', 1, 32) : 1,
        vlanProfile: null,
        secrets: []
    };
    p.vlanProfile = input.vlanProfile ? G.assertSafeArg(input.vlanProfile, 'VLAN profile', { pattern: G.PATTERNS.name, maxLen: 32 }) : String(p.vlan);
    return { o, p };
}

function wifiCommands(wifi, port, secrets) {
    if (!wifi || !wifi.ssid) return [];
    const wp = G.assertSafeArg(port || 'wifi_0/1', 'Port WiFi', { pattern: G.PATTERNS.wifiPort, maxLen: 10 });
    const ssid = G.assertSafeArg(wifi.ssid, 'SSID', { pattern: /^[A-Za-z0-9_.\-]{1,32}$/, maxLen: 32 });
    const cmds = [`ssid ctrl ${wp} name ${ssid}`];
    if (wifi.password) {
        const k = G.secret(wifi.password, 'Password WiFi');
        if (k.length < 8) throw new G.ZteCliError('Password WiFi minimal 8 karakter');
        secrets.push(k);
        cmds.push(`ssid auth wpa ${wp} wpa2-psk key ${k}`);
    }
    return cmds;
}

/**
 * Wizard provisioning. Mode: pppoe | bridge | dhcp | static | dual.
 * `ensureVlanProfile:true` → buat VLAN profile otomatis bila belum ada.
 */
function provision(input) {
    const { o, p } = normalizeProvision(input);
    const secrets = p.secrets;
    const pre = [];
    if (input.ensureVlanProfile) {
        pre.push('gpon', `onu profile vlan ${p.vlanProfile} tag-mode tag cvlan ${p.vlan}`, 'exit');
    }
    const cmds = [
        'configure terminal',
        ...pre,
        `interface ${o.iface}`,
        `onu ${o.onuId} type ${p.onuType} sn ${p.sn}`,
        'exit',
        ...onuBaseCommands(o, p)
    ];

    const dual = p.mode === 'dual' ? normalizeDual(input.dual) : null;
    if (dual) {
        cmds.push(
            'tcont 2 name TCONT-2 profile ' + p.tcont,
            'gemport 2 name GEM-2 tcont 2',
            `gemport 2 traffic-limit upstream ${p.trafficUp} downstream ${p.trafficDown}`,
            `service-port ${p.servicePortId + 1} vport 2 user-vlan ${dual.vlan} vlan ${dual.vlan}`
        );
    }
    cmds.push('exit', { waitOmci: o.onuIface }, `pon-onu-mng ${o.onuIface}`, `service 1 gemport 1 vlan ${p.vlan}`);

    let hasWanIp = false;
    if (p.mode === 'pppoe' || p.mode === 'dual') {
        const rawUser = String(input.pppoeUser ?? '').trim();
        const rawPass = String(input.pppoePass ?? '');
        if (rawUser || rawPass) {
            const user = G.assertSafeArg(rawUser, 'Username PPPoE', { pattern: G.PATTERNS.username, maxLen: 64 });
            const pass = G.secret(rawPass, 'Password PPPoE');
            secrets.push(pass);
            cmds.push(`wan-ip 1 mode pppoe username ${user} password ${pass} vlan-profile ${p.vlanProfile} host 1`);
            hasWanIp = true;
        }
    } else if (p.mode === 'dhcp') {
        cmds.push(`wan-ip 1 mode dhcp vlan-profile ${p.vlanProfile} host 1`);
        hasWanIp = true;
    } else if (p.mode === 'static') {
        const s = input.static || {};
        const ip = G.assertSafeArg(s.ip, 'IP statis', { pattern: G.PATTERNS.ip, maxLen: 15 });
        const mask = G.assertSafeArg(s.mask, 'Netmask', { pattern: G.PATTERNS.ip, maxLen: 15 });
        const gw = G.assertSafeArg(s.gateway, 'Gateway', { pattern: G.PATTERNS.ip, maxLen: 15 });
        const dns = s.dns ? G.assertSafeArg(s.dns, 'DNS', { pattern: G.PATTERNS.ip, maxLen: 15 }) : gw;
        cmds.push(`wan-ip 1 mode static ip-address ${ip} mask ${mask} gateway ${gw} primary-dns ${dns} vlan-profile ${p.vlanProfile} host 1`);
        hasWanIp = true;
    }

    if (p.mode === 'bridge') {
        const b = input.bridge || {};
        if (b.target === 'eth') {
            const ports = (b.ports && b.ports.length ? b.ports : ['eth_0/1']).map((x) => G.assertSafeArg(x, 'Port LAN', { pattern: G.PATTERNS.ethPort, maxLen: 10 }));
            ports.forEach((pt) => cmds.push(`vlan port ${pt} mode tag vlan ${p.vlan}`));
        } else {
            cmds.push('vlan port veip_1 mode trunk');
        }
    } else {
        cmds.push('vlan port veip_1 mode trunk');
    }

    if (p.mode !== 'bridge') {
        if (hasWanIp) cmds.push('wan-ip 1 ping-response enable traceroute-response enable');
        if (input.webRemote) cmds.push('security-mgmt 1 state enable mode forward protocol web');
        cmds.push(...wifiCommands(input.wifi, 'wifi_0/1', secrets));
    }

    if (dual) {
        cmds.push(`service 2 gemport 2 vlan ${dual.vlan}`);
        if (dual.target === 'ssid') {
            cmds.push(...wifiCommands({ ssid: dual.ssid, password: dual.password }, 'wifi_0/2', secrets));
            cmds.push(`vlan port wifi_0/2 mode tag vlan ${dual.vlan}`);
        } else {
            dual.ports.forEach((pt) => cmds.push(`vlan port ${pt} mode tag vlan ${dual.vlan}`));
        }
    }
    cmds.push('exit', 'end');

    return plan(`provision.${p.mode}`, `${o.onuIface} ${p.sn}`, RISK.medium,
        `Registrasi ONU ${p.sn} di ${o.onuIface} (mode ${p.mode.toUpperCase()})`, cmds, secrets);
}

function normalizeDual(d = {}) {
    const vlan = G.vlanId(d.vlan, 'VLAN hotspot');
    if (d.target === 'ssid') {
        return { vlan, target: 'ssid', ssid: d.ssid, password: d.password };
    }
    const ports = (d.ports && d.ports.length ? d.ports : ['eth_0/3', 'eth_0/4'])
        .map((x) => G.assertSafeArg(x, 'Port hotspot', { pattern: G.PATTERNS.ethPort, maxLen: 10 }));
    return { vlan, target: 'eth', ports };
}

// ======================================================================= Tab 4B — edit tanpa hapus

function onuMng(onu, label, cmds, action, risk = RISK.medium, secrets = []) {
    const o = G.onuAddress(onu);
    return plan(action, o.onuIface, risk, `${label} ${o.onuIface}`,
        ['configure terminal', `pon-onu-mng ${o.onuIface}`, ...cmds, 'exit', 'end'], secrets);
}

function editNameDesc({ onu, name, description }) {
    const o = G.onuAddress(onu);
    const nm = name ? G.name(name, 'Nama ONU', 48) : null;
    const ds = description ? G.name(description, 'Deskripsi', 64) : null;
    if (!nm && !ds) throw new G.ZteCliError('Nama atau deskripsi wajib diisi');
    return plan('onu.edit.name', o.onuIface, RISK.low, `Ubah nama/deskripsi ${o.onuIface}`, [
        'configure terminal', `interface ${o.onuIface}`, nm && `name ${nm}`, ds && `description ${ds}`, 'exit', 'end'
    ]);
}

function editWanPppoe({ onu, user, pass, vlanProfile }) {
    const u = G.assertSafeArg(user, 'Username PPPoE', { pattern: G.PATTERNS.username, maxLen: 64 });
    const pw = G.secret(pass, 'Password PPPoE');
    const vp = G.assertSafeArg(vlanProfile, 'VLAN profile', { pattern: G.PATTERNS.name, maxLen: 32 });
    return onuMng(onu, 'Ubah WAN PPPoE', [`wan-ip 1 mode pppoe username ${u} password ${pw} vlan-profile ${vp} host 1`], 'onu.edit.wan', RISK.medium, [pw]);
}

function editVlanBandwidth({ onu, vlan, servicePortId = 1, tcont, trafficUp, trafficDown }) {
    const o = G.onuAddress(onu);
    const v = vlan !== undefined && vlan !== '' && vlan !== null ? G.vlanId(vlan) : null;
    const sp = G.int(servicePortId, 'Service-port ID', 1, 32);
    const tc = tcont ? G.assertSafeArg(tcont, 'Profil T-CONT', { pattern: G.PATTERNS.name, maxLen: 32 }) : null;
    const up = trafficUp ? G.assertSafeArg(trafficUp, 'Traffic up', { pattern: G.PATTERNS.name, maxLen: 32 }) : null;
    const dn = trafficDown ? G.assertSafeArg(trafficDown, 'Traffic down', { pattern: G.PATTERNS.name, maxLen: 32 }) : null;
    if (!v && !tc && !up && !dn) throw new G.ZteCliError('Tidak ada perubahan');
    const cmds = ['configure terminal', `interface ${o.onuIface}`];
    if (tc) cmds.push(`tcont 1 profile ${tc}`);
    if (up || dn) cmds.push(`gemport 1 traffic-limit upstream ${up || 'default'} downstream ${dn || 'default'}`);
    if (v) cmds.push(`no service-port ${sp}`, `service-port ${sp} vport 1 user-vlan ${v} vlan ${v}`);
    cmds.push('exit');
    if (v) cmds.push(`pon-onu-mng ${o.onuIface}`, `service 1 gemport 1 vlan ${v}`, 'exit');
    cmds.push('end');
    return plan('onu.edit.vlan', o.onuIface, RISK.medium, `Ubah VLAN/bandwidth ${o.onuIface}`, cmds);
}

function editWifi({ onu, ssid, password, port }) {
    const secrets = [];
    const cmds = wifiCommands({ ssid, password }, port || 'wifi_0/1', secrets);
    if (!cmds.length) throw new G.ZteCliError('SSID wajib diisi');
    return onuMng(onu, 'Ubah WiFi', cmds, 'onu.edit.wifi', RISK.low, secrets);
}

function editSecurityMgmt({ onu, enable }) {
    return onuMng(onu, enable ? 'Aktifkan web remote' : 'Matikan web remote',
        [enable ? 'security-mgmt 1 state enable mode forward protocol web' : 'no security-mgmt 1'], 'onu.edit.security', RISK.low);
}

function editTr069({ onu, acsUrl, user, pass }) {
    const url = G.assertSafeArg(acsUrl, 'URL ACS', { pattern: G.PATTERNS.url, maxLen: 128 });
    const secrets = [];
    let auth = '';
    if (user) {
        const u = G.assertSafeArg(user, 'Username ACS', { pattern: G.PATTERNS.username, maxLen: 64 });
        const pw = G.secret(pass, 'Password ACS');
        secrets.push(pw);
        auth = ` validate basic username ${u} password ${pw}`;
    }
    return onuMng(onu, 'Atur ACS TR-069', ['tr069-mgmt 1 state unlock', `tr069-mgmt 1 acs ${url}${auth}`], 'onu.edit.tr069', RISK.low, secrets);
}

function editLanVlanMode({ onu, port, mode, vlan }) {
    const pt = G.assertSafeArg(port, 'Port LAN', { pattern: G.PATTERNS.ethPort, maxLen: 10 });
    const m = String(mode || '').toLowerCase();
    let cmd;
    if (m === 'tag') cmd = `vlan port ${pt} mode tag vlan ${G.vlanId(vlan)}`;
    else if (m === 'transparent') cmd = `vlan port ${pt} mode transparent`;
    else if (m === 'trunk') cmd = `vlan port ${pt} mode trunk`;
    else throw new G.ZteCliError('Mode port LAN harus tag, transparent, atau trunk');
    return onuMng(onu, `Ubah mode VLAN ${pt}`, [cmd], 'onu.edit.lan', RISK.low);
}

// ======================================================================= Tab 4C — perawatan

function rebootOnu({ onu }) {
    return onuMng(onu, 'Reboot ONU', [{ cmd: 'reboot', confirm: 'yes' }], 'onu.reboot', RISK.medium);
}

function restoreFactory({ onu }) {
    return onuMng(onu, 'Restore factory ONU', [{ cmd: 'restore factory', confirm: 'yes' }], 'onu.restore-factory', RISK.high);
}

function deregister({ onu }) {
    const o = G.onuAddress(onu);
    return plan('onu.deregister', o.onuIface, RISK.high, `Hapus (deregister) ${o.onuIface}`, [
        'configure terminal', `interface ${o.iface}`, `no onu ${o.onuId}`, 'exit', 'end'
    ]);
}

/** Ganti modem: SN baru di slot ONU yang sama, konfigurasi tetap. */
function swapSn({ onu, newSn }) {
    const o = G.onuAddress(onu);
    const sn = G.assertSafeArg(String(newSn || '').toUpperCase(), 'SN baru', { pattern: G.PATTERNS.sn, maxLen: 16 });
    return plan('onu.swap-sn', `${o.onuIface} → ${sn}`, RISK.high, `Ganti SN ${o.onuIface} menjadi ${sn}`, [
        'configure terminal', `interface ${o.onuIface}`, `registration-method sn ${sn}`, 'exit', 'end'
    ]);
}

const CLONE_IFACE_ALLOW = /^(name|description|tcont|gemport|service-port|switchport|port-identification|dhcp|pppoe-intermediate|ip-service|vport-mode)\b/;
const CLONE_MNG_ALLOW = /^(service|wan-ip|vlan port|security-mgmt|ssid|tr069-mgmt|interface|dhcp-ip|ip-host|wan|mvlan|firewall|voip|switchport)\b/;

/**
 * Clone konfigurasi ONU sumber ke posisi target (SN baru / migrasi PON).
 * `source` = { ifaceLines, mngLines } dari running-config ONU sumber (RAW, password asli).
 * Bila `removeSource` true → migrasi (ONU sumber dihapus setelah target terdaftar).
 */
function cloneOnu({ source, sourceOnu, targetPon, targetOnuId, sn, onuType, removeSource = false }) {
    const t = G.onuAddress(`${String(targetPon).replace(/^gpon-olt_/, '')}:${targetOnuId}`);
    const snV = G.assertSafeArg(String(sn || '').toUpperCase(), 'Serial number', { pattern: G.PATTERNS.sn, maxLen: 16 });
    const type = G.assertSafeArg(onuType, 'ONU type', { pattern: G.PATTERNS.name, maxLen: 32 });
    const src = sourceOnu ? G.onuAddress(sourceOnu) : null;
    if (src && src.onu === t.onu && removeSource) throw new G.ZteCliError('Target migrasi sama dengan sumber');
    const ifl = (source?.ifaceLines || []).map((l) => l.trim()).filter((l) => CLONE_IFACE_ALLOW.test(l));
    const mng = (source?.mngLines || []).map((l) => l.trim()).filter((l) => CLONE_MNG_ALLOW.test(l));
    [...ifl, ...mng].forEach((l) => G.assertSafeArg(l, 'Baris konfigurasi sumber', { maxLen: 200 }));
    const secrets = [];
    mng.forEach((l) => { const m = l.match(/\b(?:password|key)\s+(\S+)/); if (m) secrets.push(m[1]); });
    const cmds = ['configure terminal'];
    if (src && removeSource) cmds.push(`interface ${src.iface}`, `no onu ${src.onuId}`, 'exit');
    cmds.push(`interface ${t.iface}`, `onu ${t.onuId} type ${type} sn ${snV}`, 'exit', `interface ${t.onuIface}`, ...ifl, 'exit');
    if (mng.length) cmds.push({ waitOmci: t.onuIface }, `pon-onu-mng ${t.onuIface}`, ...mng, 'exit');
    cmds.push('end');
    return plan(removeSource ? 'onu.migrate' : 'onu.clone', `${src ? src.onuIface : '?'} → ${t.onuIface}`, RISK.high,
        `${removeSource ? 'Migrasi' : 'Clone'} konfigurasi ke ${t.onuIface} (SN ${snV})`, cmds, secrets);
}

// ======================================================================= Tab 5 — batch

function batchNames(items) {
    if (!Array.isArray(items) || !items.length) throw new G.ZteCliError('Daftar ONU kosong');
    if (items.length > 128) throw new G.ZteCliError('Maksimal 128 ONU per batch');
    const cmds = ['configure terminal'];
    for (const it of items) {
        const o = G.onuAddress(it.onu);
        const nm = G.name(it.name, `Nama ${o.onu}`, 48);
        // Per ONU satu grup: bila OLT tetap menolak (setelah retry), ONU ini dilewati dan batch lanjut.
        const g = { group: o.onu, softFail: true, retryTransient: 2 };
        cmds.push({ cmd: `interface ${o.onuIface}`, ...g }, { cmd: `name ${nm}`, ...g }, { cmd: `description ${nm}`, ...g }, { cmd: 'exit', group: o.onu, groupExit: true });
    }
    cmds.push('end');
    return plan('batch.names', `${items.length} ONU`, RISK.low, `Sinkron nama ${items.length} ONU dari billing`, cmds);
}

function batchVlan({ items, vlan, servicePortId = 1 }) {
    if (!Array.isArray(items) || !items.length) throw new G.ZteCliError('Daftar ONU kosong');
    if (items.length > 64) throw new G.ZteCliError('Maksimal 64 ONU per batch migrasi VLAN');
    const v = G.vlanId(vlan);
    const sp = G.int(servicePortId, 'Service-port ID', 1, 32);
    const cmds = ['configure terminal'];
    for (const it of items) {
        const o = G.onuAddress(it.onu || it);
        cmds.push(`interface ${o.onuIface}`, `no service-port ${sp}`, `service-port ${sp} vport 1 user-vlan ${v} vlan ${v}`, 'exit',
            `pon-onu-mng ${o.onuIface}`, `service 1 gemport 1 vlan ${v}`, 'exit');
    }
    cmds.push('end');
    return plan('batch.vlan', `${items.length} ONU → VLAN ${v}`, RISK.high, `Migrasi ${items.length} ONU ke VLAN ${v}`, cmds);
}

function batchDeregister(items) {
    if (!Array.isArray(items) || !items.length) throw new G.ZteCliError('Daftar ONU kosong');
    if (items.length > 64) throw new G.ZteCliError('Maksimal 64 ONU per pembersihan');
    const cmds = ['configure terminal'];
    for (const it of items) {
        const o = G.onuAddress(it.onu || it);
        cmds.push(`interface ${o.iface}`, `no onu ${o.onuId}`, 'exit');
    }
    cmds.push('end');
    return plan('batch.deregister', `${items.length} ONU`, RISK.high, `Hapus ${items.length} ONU mati`, cmds);
}

module.exports = {
    RISK,
    renderScript,
    vlanCreate,
    vlanDelete,
    uplinkVlan,
    ponShutdown,
    writeConfig,
    tcontCreate,
    trafficCreate,
    vlanProfileCreate,
    onuTypeCreate,
    profileDelete,
    provision,
    editNameDesc,
    editWanPppoe,
    editVlanBandwidth,
    editWifi,
    editSecurityMgmt,
    editTr069,
    editLanVlanMode,
    rebootOnu,
    restoreFactory,
    deregister,
    swapSn,
    cloneOnu,
    batchNames,
    batchVlan,
    batchDeregister
};
