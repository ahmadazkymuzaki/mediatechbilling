'use strict';
/**
 * ZTE Center — parser, generator script, session manager (mock TCP), route & API.
 * Fixture output CLI berformat asli C300 V2.1.0 (nama/SN pelanggan disamarkan).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zte-center-'));
process.env.DB_PATH = path.join(tmpDir, 'billing.db');
process.env.LOGS_DB_PATH = path.join(tmpDir, 'logs.db');
process.env.ZTE_CENTER_LIVE_RETRY_MS = '10';
process.env.ZTE_CENTER_SNMP_TIMEOUT_MS = '300';

const G = require('../../services/zteCenter/cliGuard');
const P = require('../../services/zteCenter/parsers');
const S = require('../../services/zteCenter/scripts');
const zc = require('../../services/zteCenterService');
const MAP = require('../../services/zteCenter/mapping');

// ============================================================================ fixtures

const FX = {
    systemGroup: `show system-group\n\nSystem Description: C300 Version V2.1.0 Software, Copyright (c) by ZTE Corporati\non Compiled \nSystem ObjectId: .1.3.6.1.4.1.3902.1082.1001.300.2.1 \nStarted before: 147 days, 6 hours, 37 minutes \nSystem name:  zte-lab\u0000 \nLocation: X \nzte-lab#`,
    card: `Rack Shelf Slot CfgType RealType Port  HardVer SoftVer         Status
-------------------------------------------------------------------------------
1    1     0    PRWH    PRWH     0     V1.0.0                  INSERVICE
1    1     2    GTGH    GTGHK    16    V1.0.0  V2.1.0          INSERVICE
1    1     3    GTGH             16                            OFFLINE
1    1     10   SCXM    SCXM     0     V1.0.0  V2.1.0          INSERVICE
1    1     11   SCXM    SCXM     0     V1.0.0  V2.1.0          STANDBY
1    1     19   HUVQ    HUVQ     4     V1.0.0  V2.1.0          INSERVICE`,
    fan: `Shelf                        : 1
FanControlType               : temperature-control
HighTemperatureThreshold     : 70(deg c)
Environment Temperature      : 27(deg c)
Fan Temperature              : 29(deg c)
----------------------------------------------
FanUnitId     SpeedLevel     ActualSpeed(RPM)
----------------------------------------------
1             1              1460
2             1              1500
----------------------------------------------`,
    processor: `Rack   Shelf    Slot   CPU(5s)   CPU(1m)    CPU(5m)   PhyMem(MB)  Memory
-------------------------------------------------------------------------------
1       1       2       24%       23%       23%       512         57%
1       1       10      25%       24%       25%       510         54%`,
    vlanSummary: `All created vlan num: 12  \nDetails are following:\n    1,100,187,199-200,250,300,400,445,450,500,600 \n    `,
    tcont: `Profile name :default  
 Type           FBW(kbps)   ABW(kbps)   MBW(kbps)   PRIORITY   WEIGHT    
 1              10000       0           0           N/A         N/A         
 
Profile name :1G  
 Type           FBW(kbps)   ABW(kbps)   MBW(kbps)   PRIORITY   WEIGHT    
 4              0           0           1024000     N/A         N/A         `,
    traffic: `Profile name  :1G          
  SIR(kbps)           PIR(kbps)           CBS(kbytes)         PBS(kbytes)       
   
 1024000             1024000             default             default            `,
    onuType: `ONU type name:          XPON\nPON type:               gpon\nDescription:            4FE\nMax T-CONT:             255\nMax GEM port:           255\n\nONU type name:          ZTE-F660\nPON type:               gpon\nDescription:            4ETH,2POTS,WIFI\nMax T-CONT:             7\n`,
    vlanProfile: `Profile name:  200\nTag mode:      tag\nCVLAN:         200\nCVLAN priority:0\n`,
    uncfgEmpty: `%Code 62310-GPONSRV : No related information to show.`,
    uncfg: `OnuIndex                 Sn                  State
---------------------------------------------------------------------
gpon-onu_1/2/3:1         ZTEGC1234567        unknown
gpon-onu_1/2/5:1         HWTC0A0B0C0D        unknown`,
    runOlt: `Building configuration...\ninterface gpon-olt_1/2/1\n  no shutdown\n  linktrap disable\n  onu 1 type XPON sn CIOT00000001\n  onu 2 type XPON sn CIOT00000002\n  onu 3 type XPON sn CIOT00000003\n  onu 4 type XPON sn CIOT00000004\n  onu 6 type XPON sn CIOT00000006\n!\nend`,
    state: `OnuIndex   Admin State  OMCC State  Phase State  Channel    
--------------------------------------------------------------
1/2/1:1     enable       enable      working      1(GPON)
1/2/1:2     enable       disable     LOS          1(GPON)`,
    detail: `ONU interface:         gpon-onu_1/2/1:1
  Name:                CUST1
  Type:                XPON
  State:               ready
  Admin state:         enable
  Phase state:         working
  Serial number:       CIOT00000001
  Password:            
  Description:         CUST1
  ONU Distance:        2172m
  Online Duration:     317h 22m 35s
------------------------------------------
       Authpass Time          OfflineTime             Cause
   1   2022-03-26 14:21:31    2022-03-26 14:22:17     LOFi     
   2   2022-03-26 17:20:47    2022-03-28 09:23:04     DyingGasp 
   3   2022-05-31 20:45:02    0000-00-00 00:00:00              `,
    attenuation: `           OLT                  ONU              Attenuation
--------------------------------------------------------------------------
 up      Rx :-32.718(dbm)      Tx:2.219(dbm)        34.937(dB)     
 
 down    Tx :6.698(dbm)        Rx:-25.080(dbm)      31.778(dB)     `,
    wanIp: `WAN index:             1\nMode:                  PPPoE\nUsername:              cust1\nPassword:              rahasia-pppoe\nStatus:                connecting\nVLAN tag mode:         tag\nCVLAN:                 200\nCurrent IP:            0.0.0.0\nMAC address:           6458.ad14.50b1\nIP host ID:            1\n`,
    eth: `Interface      : eth_0/1\nSpeed status   : auto\nOperate status : disable\nAdmin status   : unlock\n\n\nInterface      : eth_0/2\nSpeed status   : 100M\nOperate status : enable\nAdmin status   : unlock\n`,
    mac: `Total mac address : 2\n\nMac address      Vlan  Type      Port\t                  Vc\n-------------------------------------------------------------------------------\n6458.ad14.50b0   200   Dynamic   gpon-onu_1/2/1:1         vport 1  \n`,
    ponPower: `Onu                 Rx power   \n------------------------------------\ngpon-onu_1/2/1:1    -32.718(dbm)\n\ngpon-onu_1/2/1:2    N/A\n\ngpon-onu_1/2/1:3    -27.969(dbm)\n`,
    optical: `  Optical module information:gpon-olt_1/2/1\n  Basic-info:\n   Vendor-Name    : HISILICOOPTICS           Vendor-Pn      : OM5052          \n   Module-Type    : SFP/SFP+  \n   Wavelength     : 1490      (nm)           Connector      : SC        \n  Diagnostic-info:\n   RxPower        : N/A                      TxPower      : 6.659(dbm) \n   TxBias-Current : 18.896    (mA)           Laser-Rate   : 25(100Mb/s)\n   Temperature    : 36.535    (c) \t\t   Supply-Vol   : 3.294(v) \n`,
    ifPon: `gpon-olt_1/2/1 is activate,line protocol is up.\n  Description is none.\n  The port has 128 onus, the number of registered onus is 45.\n`,
    ifUplink: `xgei_1/19/1 is up,  line protocol is up, \n  Description is none\n  Interface utilization: input     23.56895%,     output     2.57413%\n`,
    runningConfig: `Building configuration...\n!\nvlan database\n  vlan 1,100,200\n!\ninterface xgei_1/19/1\n  no shutdown\n  speed 10000\n  switchport mode trunk\n  switchport vlan 1,200,250 tag\n  switchport vlan 450 tag\n!\ninterface gei_1/19/3\n  no shutdown\n  switchport mode hybrid\n  switchport default vlan 300\n!\nsnmp-server community rahasia-snmp view AllView ro\nend`,
    onuRun: `Building configuration...\ninterface gpon-onu_1/2/1:1\n  name CUST1\n  description CUST1\n  tcont 1 name TCONT-1 profile 1G\n  gemport 1 name GEM-1 tcont 1\n  gemport 1 traffic-limit upstream 1G downstream 1G \n  service-port 1 vport 1 user-vlan 200 vlan 200 \n!\nend`,
    onuMng: `pon-onu-mng gpon-onu_1/2/1:1\n  service 1 gemport 1 vlan 200\n  wan-ip 1 mode pppoe username cust1 password pw-lama-123 vlan-profile 200 host 1\n  vlan port veip_1 mode trunk\n!`
};

// ============================================================================ parser

describe('ZTE Center — parser', () => {
    it('system-group: hostname, versi, uptime (NUL dibuang)', () => {
        const r = P.parseSystemGroup(FX.systemGroup);
        assert.equal(r.hostname, 'zte-lab');
        assert.equal(r.model, 'C300');
        assert.equal(r.version, 'V2.1.0');
        assert.equal(r.uptimeSeconds, 147 * 86400 + 6 * 3600 + 37 * 60);
    });

    it('show card: kolom kosong (RealType/HardVer) tetap terbaca', () => {
        const cards = P.parseCard(FX.card);
        assert.equal(cards.length, 6);
        const s3 = cards.find((c) => c.slot === 3);
        assert.equal(s3.realType, null);
        assert.equal(s3.port, 16);
        assert.equal(s3.status, 'OFFLINE');
        assert.equal(s3.online, false);
        assert.equal(cards.find((c) => c.slot === 2).role, 'pon');
        assert.equal(cards.find((c) => c.slot === 19).role, 'uplink');
        assert.equal(cards.find((c) => c.slot === 11).online, true);
    });

    it('show fan & show processor', () => {
        const f = P.parseFan(FX.fan);
        assert.equal(f.envTemperature, 27);
        assert.equal(f.fans.length, 2);
        assert.equal(f.fans[1].rpm, 1500);
        const cpu = P.parseProcessor(FX.processor);
        assert.deepEqual(cpu[0], { rack: 1, shelf: 1, slot: 2, cpu5s: 24, cpu1m: 23, cpu5m: 23, memMb: 512, memUsage: 57 });
    });

    it('show vlan summary: range diekspansi + kompresi balik', () => {
        const v = P.parseVlanSummary(FX.vlanSummary);
        assert.equal(v.count, 12);
        assert.deepEqual(v.vlans.slice(0, 5), [1, 100, 187, 199, 200]);
        assert.equal(P.compressVlanList([200, 199, 1, 100, 101, 102]), '1,100-102,199-200');
    });

    it('profil tcont, traffic, onu-type, vlan profile', () => {
        assert.deepEqual(P.parseTcontProfiles(FX.tcont)[1], { name: '1G', type: 4, fixedKbps: 0, assuredKbps: 0, maxKbps: 1024000 });
        assert.equal(P.parseTrafficProfiles(FX.traffic)[0].pirKbps, 1024000);
        const types = P.parseOnuTypes(FX.onuType);
        assert.deepEqual(types.map((t) => t.name), ['XPON', 'ZTE-F660']);
        assert.equal(types[1].description, '4ETH,2POTS,WIFI');
        assert.deepEqual(P.parseVlanProfiles(FX.vlanProfile)[0], { name: '200', tagMode: 'tag', cvlan: 200, cvlanPrio: 0 });
    });

    it('uncfg: daftar + vendor dari prefix SN; %Code "No related information" = kosong', () => {
        const list = P.parseUncfg(FX.uncfg);
        assert.equal(list.length, 2);
        assert.equal(list[0].pon, '1/2/3');
        assert.equal(list[0].vendor, 'ZTE');
        assert.equal(list[1].vendor, 'Huawei');
        assert.equal(P.parseUncfg(FX.uncfgEmpty).length, 0);
        const e = G.detectCliError(FX.uncfgEmpty);
        assert.equal(e.info, true);
    });

    it('running-config gpon-olt → ONU ID kosong berikutnya', () => {
        const cfg = P.parseOltInterfaceConfig(FX.runOlt);
        assert.equal(cfg.onus.length, 5);
        assert.equal(cfg.shutdown, false);
        assert.equal(P.nextFreeOnuId(cfg.onus.map((o) => o.onuId)), 5);
        assert.equal(P.nextFreeOnuId([]), 1);
        assert.equal(P.nextFreeOnuId(Array.from({ length: 128 }, (_, i) => i + 1)), null);
        assert.equal(P.nextFreeOnuId([1, 2, 3], 3), null);
        // "lanjut dari ONU terakhir": 1,2,3,4,6 → 7; penuh di 128 → celah pertama; kosong → 1
        assert.equal(P.nextAfterLastOnuId([1, 2, 3, 4, 6]), 7);
        assert.equal(P.nextAfterLastOnuId([]), 1);
        assert.equal(P.nextAfterLastOnuId([1, 2, 128]), 3);
        assert.equal(P.nextAfterLastOnuId(Array.from({ length: 128 }, (_, i) => i + 1)), null);
    });

    it('onu state, detail-info (riwayat + sebab), attenuation', () => {
        const st = P.parseOnuState(FX.state);
        assert.equal(st[1].phase, 'LOS');
        const d = P.parseDetailInfo(FX.detail);
        assert.equal(d.name, 'CUST1');
        assert.equal(d.distanceM, 2172);
        assert.equal(d.history.length, 3);
        assert.equal(d.history[1].cause, 'DyingGasp');
        assert.equal(d.history[2].offline, null);
        const a = P.parseAttenuation(FX.attenuation);
        assert.deepEqual(a.up, { oltRx: -32.718, onuTx: 2.219, attenuation: 34.937 });
        assert.equal(a.down.onuRx, -25.08);
    });

    it('wan-ip menyensor password; eth, mac, pon power, optical, interface', () => {
        const w = P.parseWanIp(FX.wanIp)[0];
        assert.equal(w.username, 'cust1');
        assert.equal(w.password, '********');
        assert.equal(w.cvlan, 200);
        const eth = P.parseRemoteEth(FX.eth);
        assert.equal(eth.length, 2);
        assert.equal(eth[1].linkUp, true);
        assert.equal(P.parseMacTable(FX.mac)[0].mac, '6458.ad14.50b0');
        const pw = P.parsePonPowerList(FX.ponPower);
        assert.equal(pw.length, 3);
        assert.equal(pw[1].rx, null);
        const opt = P.parseOpticalModule(FX.optical);
        assert.equal(opt.txPower, 6.659);
        assert.equal(opt.rxPower, null);
        assert.equal(opt.temperature, 36.535);
        const ip = P.parseInterfaceStatus(FX.ifPon);
        assert.equal(ip.up, true);
        assert.equal(ip.onuRegistered, 45);
        assert.equal(P.parseInterfaceStatus(FX.ifUplink).utilIn, 23.56895);
    });

    it('uplink dari running-config: mode, VLAN tag, PVID', () => {
        const ups = P.parseUplinks(FX.runningConfig);
        assert.equal(ups.length, 2);
        assert.deepEqual(ups[0].taggedVlans, [1, 200, 250, 450]);
        assert.equal(ups[0].mode, 'trunk');
        assert.equal(ups[1].pvid, 300);
    });

    it('konfigurasi ONU (iface + pon-onu-mng) dengan password tersensor', () => {
        const c = P.parseOnuConfig(FX.onuRun, FX.onuMng);
        assert.equal(c.tcontProfile, '1G');
        assert.deepEqual(c.servicePort, { id: 1, userVlan: 200, vlan: 200 });
        assert.equal(c.pppoeUser, 'cust1');
        assert.equal(c.vlanProfile, '200');
        assert.ok(c.mngLines.every((l) => !l.includes('pw-lama-123')));
    });

    it('diff dua snapshot', () => {
        const d = P.diffLines('a\nb\nc\nd', 'a\nb\nX\nd\ne');
        assert.equal(d.added, 2);
        assert.equal(d.removed, 1);
        assert.ok(d.changes.some((x) => x.op === '+' && x.line === 'X'));
    });
});

// ============================================================================ guard & generator

describe('ZTE Center — pencocokan ONU ↔ pelanggan', () => {
    const customers = [
        { id: 1, name: 'Siti Aminah', pppoe: '8-SitiAminah' },
        { id: 2, name: 'Joko Susilo', pppoe: 'joko' },
        { id: 3, name: 'Karso', pppoe: '8-KarsoKrgtrLor' },
        { id: 4, name: 'Darsih', pppoe: 'darsih1' }
    ];

    it('normalisasi MAC dari berbagai format', () => {
        assert.equal(MAP.mac12('6458.ad14.50b0'), '6458ad1450b0');
        assert.equal(MAP.mac12('64:58:AD:14:50:B0'), '6458ad1450b0');
        assert.equal(MAP.mac12('64-58-ad-14-50-b0'), '6458ad1450b0');
        assert.equal(MAP.mac12('00:00:00:00:00:00'), null);
        assert.equal(MAP.mac12('-'), null);
        assert.equal(MAP.prettyMac('6458.ad14.50b0'), '64:58:AD:14:50:B0');
    });

    it('MAC persis > MAC berdekatan > nama; caller-id PPPoE diutamakan; konflik & tertaut ditandai', () => {
        const rows = MAP.matchMappings({
            onus: [
                { onu: '1/2/4:1', name: 'ONU_CIOT1', status: 'online' },
                { onu: '1/2/4:2', name: 'ONU_CIOT2', status: 'online' },
                { onu: '1/2/4:3', name: '8-KarsoKrgtrLor', status: 'offline' },
                { onu: '1/2/4:4', name: 'acak', status: 'online' },
                { onu: '1/2/4:5', name: 'x', status: 'online', customerId: 4 },
                { onu: '1/2/4:6', name: 'y', status: 'online' }
            ],
            macsByOnu: { '1/2/4:1': ['6458.ad00.0011'], '1/2/4:2': ['6458.ad00.0024'], '1/2/4:6': ['aaaa.bbbb.0001'] },
            candidates: [
                { mac: '64:58:AD:00:00:11', customerId: 2, source: 'customer_mac' },
                { mac: '64:58:AD:00:00:11', customerId: 1, source: 'pppoe' },
                { mac: '64:58:AD:00:00:22', customerId: 2, source: 'pppoe' },
                { mac: 'AA:BB:BB:BB:00:01', customerId: 4, source: 'acs' },
                { mac: 'AA:AA:BB:BB:00:01', customerId: 4, source: 'acs' }
            ],
            customers
        });
        const by = Object.fromEntries(rows.map((r) => [r.onu, r]));
        assert.equal(by['1/2/4:1'].suggestion.customerId, 1, 'caller-id PPPoE menang atas MAC billing');
        assert.equal(by['1/2/4:1'].suggestion.confidence, 'pasti');
        assert.equal(by['1/2/4:1'].macs[0], '64:58:AD:00:00:11');
        assert.equal(by['1/2/4:2'].suggestion.customerId, 2);
        assert.equal(by['1/2/4:2'].suggestion.confidence, 'mungkin', 'selisih 2 pada OUI sama');
        assert.equal(by['1/2/4:3'].suggestion.customerId, 3);
        assert.equal(by['1/2/4:3'].suggestion.confidence, 'nama');
        assert.equal(by['1/2/4:4'].suggestion, null);
        assert.equal(by['1/2/4:5'].linked, 4);
        assert.equal(by['1/2/4:5'].linkedCustomer.name, 'Darsih');
        assert.equal(by['1/2/4:6'].suggestion.customerId, 4);
        assert.match(by['1/2/4:6'].conflict, /sudah tertaut/);
    });

    it('nama yang cocok ke lebih dari satu pelanggan tidak diusulkan', () => {
        const rows = MAP.matchMappings({ onus: [{ onu: '1/2/1:1', name: 'SitiAminahJoko' }], customers: [{ id: 1, name: 'Siti Aminah' }, { id: 2, name: 'Aminah' }] });
        assert.equal(rows[0].suggestion, null);
    });
});

describe('ZTE Center — guard & generator script', () => {
    it('menolak injeksi CLI di semua input', () => {
        const bad = ['abc\nreload', 'abc\rx', 'a;b', 'a|b', 'a\x07b', 'a\x1bb'];
        for (const v of bad) {
            assert.throws(() => S.editNameDesc({ onu: '1/2/1:1', name: v }), G.ZteCliError, `nama: ${JSON.stringify(v)}`);
            assert.throws(() => S.editWanPppoe({ onu: '1/2/1:1', user: 'u', pass: v, vlanProfile: '200' }), G.ZteCliError);
            assert.throws(() => S.editWifi({ onu: '1/2/1:1', ssid: v, password: 'abcdefgh' }), G.ZteCliError);
        }
        assert.throws(() => S.vlanCreate({ vlan: '100;reload' }), G.ZteCliError);
        assert.throws(() => S.provision({ pon: '1/2/1', onuId: '5\nreload', sn: 'ZTEGC1234567', onuType: 'XPON', vlan: 200, mode: 'bridge' }), G.ZteCliError);
        assert.throws(() => S.uplinkVlan({ iface: 'xgei_1/19/1|x', add: '100' }), G.ZteCliError);
        assert.throws(() => S.vlanCreate({ vlan: 5000 }), /1–4094/);
        assert.throws(() => S.editNameDesc({ onu: '1/2/1:129', name: 'x' }), /1–128/);
    });

    it('sensor password PPPoE / WiFi / ACS / community', () => {
        const masked = G.maskSecrets('wan-ip 1 mode pppoe username u password Rahasia1 vlan-profile 200 host 1\nssid auth wpa wifi_0/1 wpa2-psk key WifiPass99\nsnmp-server community publik-x view AllView ro\nPassword:            \n  Description: CUST1\nPassword: abc');
        assert.ok(!/Rahasia1|WifiPass99|publik-x|abc$/.test(masked));
        assert.ok(masked.includes('Description: CUST1'), 'field kosong tidak boleh menelan baris berikutnya');
        assert.equal((masked.match(/\*{8}/g) || []).length, 4);
    });

    it('blokir perintah destruktif', () => {
        for (const c of ['reload', 'erase startup-config', 'format flash', 'delete flash/startrun.dat', 'no interface gpon-olt_1/2/1', 'system-reset']) {
            assert.ok(G.blockedReason(c), c);
        }
        assert.equal(G.blockedReason('show card'), null);
        assert.equal(G.isReadOnlyCommand('show gpon onu uncfg'), true);
        assert.equal(G.isReadOnlyCommand('write'), false);
    });

    const base = { pon: '1/2/1', onuId: 5, sn: 'ztegc1234567', onuType: 'XPON', name: 'Budi Santoso', tcont: '1G', traffic: '1G', vlan: 200 };

    it('provision PPPoE: urutan OLT → interface → tunggu OMCI → pon-onu-mng', () => {
        const p = S.provision({ ...base, mode: 'pppoe', pppoeUser: 'budi', pppoePass: 'Rahasia123', webRemote: true, wifi: { ssid: 'Budi_Home', password: 'WifiPass99' }, ensureVlanProfile: true });
        const cmds = p.steps.map((s) => s.cmd || (s.waitOmci ? `WAIT ${s.waitOmci}` : ''));
        assert.ok(cmds.includes('onu profile vlan 200 tag-mode tag cvlan 200'));
        assert.ok(cmds.includes('onu 5 type XPON sn ZTEGC1234567'));
        assert.ok(cmds.includes('name Budi_Santoso'));
        assert.ok(cmds.includes('service-port 1 vport 1 user-vlan 200 vlan 200'));
        const wait = cmds.indexOf('WAIT gpon-onu_1/2/1:5');
        assert.ok(wait > cmds.indexOf('onu 5 type XPON sn ZTEGC1234567'));
        assert.ok(wait < cmds.indexOf('pon-onu-mng gpon-onu_1/2/1:5'));
        assert.ok(cmds.includes('wan-ip 1 mode pppoe username budi password Rahasia123 vlan-profile 200 host 1'));
        assert.ok(cmds.includes('vlan port veip_1 mode trunk'));
        assert.ok(cmds.includes('wan-ip 1 ping-response enable traceroute-response enable'));
        assert.ok(cmds.includes('security-mgmt 1 state enable mode forward protocol web'));
        assert.ok(cmds.includes('ssid auth wpa wifi_0/1 wpa2-psk key WifiPass99'));
        const script = S.renderScript(p);
        assert.ok(!script.includes('Rahasia123') && !script.includes('WifiPass99'));
        assert.ok(script.includes('password ********'));
    });

    it('provision Bridge (veip & LAN), DHCP, Static, Dual-Service', () => {
        const veip = S.provision({ ...base, mode: 'bridge' }).steps.map((s) => s.cmd);
        assert.ok(veip.includes('vlan port veip_1 mode trunk'));
        assert.ok(!veip.some((c) => /wan-ip/.test(c || '')));
        const lan = S.provision({ ...base, mode: 'bridge', bridge: { target: 'eth', ports: ['eth_0/1', 'eth_0/2'] } }).steps.map((s) => s.cmd);
        assert.ok(lan.includes('vlan port eth_0/2 mode tag vlan 200'));
        const dhcp = S.provision({ ...base, mode: 'dhcp' }).steps.map((s) => s.cmd);
        assert.ok(dhcp.includes('wan-ip 1 mode dhcp vlan-profile 200 host 1'));
        const st = S.provision({ ...base, mode: 'static', static: { ip: '10.1.1.2', mask: '255.255.255.0', gateway: '10.1.1.1' } }).steps.map((s) => s.cmd);
        assert.ok(st.some((c) => /^wan-ip 1 mode static ip-address 10\.1\.1\.2 mask 255\.255\.255\.0 gateway 10\.1\.1\.1/.test(c || '')));
        assert.throws(() => S.provision({ ...base, mode: 'static', static: { ip: '10.1.1.2;x' } }), G.ZteCliError);
        const dual = S.provision({ ...base, mode: 'dual', pppoeUser: 'budi', pppoePass: 'Rahasia123', dual: { vlan: 300 } }).steps.map((s) => s.cmd);
        assert.ok(dual.includes('service-port 2 vport 2 user-vlan 300 vlan 300'));
        assert.ok(dual.includes('service 2 gemport 2 vlan 300'));
        assert.ok(dual.includes('vlan port eth_0/3 mode tag vlan 300'));
        assert.ok(dual.includes('vlan port eth_0/4 mode tag vlan 300'));
        const dualSsid = S.provision({ ...base, mode: 'dual', pppoeUser: 'budi', pppoePass: 'Rahasia123', dual: { vlan: 300, target: 'ssid', ssid: 'Hotspot', password: 'hotspot123' } }).steps.map((s) => s.cmd);
        assert.ok(dualSsid.includes('ssid ctrl wifi_0/2 name Hotspot'));
        assert.ok(dualSsid.includes('vlan port wifi_0/2 mode tag vlan 300'));
        const noPppoe = S.provision({ ...base, mode: 'pppoe', webRemote: true }).steps.map((s) => s.cmd);
        assert.ok(noPppoe.includes('service 1 gemport 1 vlan 200'));
        assert.ok(noPppoe.includes('vlan port veip_1 mode trunk'));
        assert.ok(noPppoe.includes('security-mgmt 1 state enable mode forward protocol web'));
        assert.ok(!noPppoe.some((c) => /wan-ip/.test(c || '')));
        assert.throws(() => S.provision({ ...base, mode: 'pppoe', pppoeUser: 'budi' }), /Password PPPoE/);
        assert.throws(() => S.provision({ ...base, mode: 'pppoe', pppoePass: 'Rahasia123' }), /Username PPPoE/);
    });

    it('edit WAN, VLAN/bandwidth, swap SN, clone dari show run', () => {
        const wan = S.editWanPppoe({ onu: 'gpon-onu_1/2/1:7', user: 'budi', pass: 'Baru12345', vlanProfile: '200' });
        assert.deepEqual(wan.steps.map((s) => s.cmd), ['configure terminal', 'pon-onu-mng gpon-onu_1/2/1:7', 'wan-ip 1 mode pppoe username budi password Baru12345 vlan-profile 200 host 1', 'exit', 'end']);
        assert.ok(!S.renderScript(wan).includes('Baru12345'));
        const vlan = S.editVlanBandwidth({ onu: '1/2/1:7', vlan: 300, tcont: '10M', trafficUp: '10M', trafficDown: '10M' }).steps.map((s) => s.cmd);
        assert.deepEqual(vlan, ['configure terminal', 'interface gpon-onu_1/2/1:7', 'tcont 1 profile 10M', 'gemport 1 traffic-limit upstream 10M downstream 10M',
            'no service-port 1', 'service-port 1 vport 1 user-vlan 300 vlan 300', 'exit', 'pon-onu-mng gpon-onu_1/2/1:7', 'service 1 gemport 1 vlan 300', 'exit', 'end']);
        const swap = S.swapSn({ onu: '1/2/1:7', newSn: 'zicg11112222' });
        assert.ok(swap.steps.some((s) => s.cmd === 'registration-method sn ZICG11112222'));
        assert.equal(swap.risk, 'high');
        const cfg = P.parseOnuConfig(FX.onuRun, '');
        const mng = P.lines(FX.onuMng).map((l) => l.trim()).filter((l) => l && !/^(pon-onu-mng|!)/.test(l));
        const mig = S.cloneOnu({ source: { ifaceLines: cfg.ifaceLines, mngLines: mng }, sourceOnu: '1/2/1:1', targetPon: '1/2/3', targetOnuId: 9, sn: 'ZICG11112222', onuType: 'XPON', removeSource: true });
        const mc = mig.steps.map((s) => s.cmd || 'WAIT');
        assert.equal(mc[1], 'interface gpon-olt_1/2/1');
        assert.equal(mc[2], 'no onu 1');
        assert.ok(mc.includes('onu 9 type XPON sn ZICG11112222'));
        assert.ok(mc.includes('tcont 1 name TCONT-1 profile 1G'));
        assert.ok(mc.includes('wan-ip 1 mode pppoe username cust1 password pw-lama-123 vlan-profile 200 host 1'));
        assert.ok(!S.renderScript(mig).includes('pw-lama-123'));
    });

    it('profil builder: Mbps → kbps, validasi tipe T-CONT', () => {
        assert.ok(S.tcontCreate({ name: 'UP-1G', type: 4, maxMbps: 1000 }).steps.some((s) => s.cmd === 'profile tcont UP-1G type 4 maximum 1024000'));
        assert.ok(S.tcontCreate({ name: 'T5', type: 5, fixedMbps: 1, assuredMbps: 2, maxMbps: 10 }).steps.some((s) => s.cmd === 'profile tcont T5 type 5 fixed 1024 assured 2048 maximum 10240'));
        assert.throws(() => S.tcontCreate({ name: 'X', type: 3, assuredMbps: 10 }), /maximum/);
        assert.ok(S.trafficCreate({ name: '20M', sirMbps: 20, pirMbps: 20 }).steps.some((s) => s.cmd === 'profile traffic 20M sir 20480 pir 20480'));
        assert.ok(S.vlanProfileCreate({ name: 'v300', cvlan: 300, prio: 0 }).steps.some((s) => s.cmd === 'onu profile vlan v300 tag-mode tag cvlan 300 cvlan-prio 0'));
        const t = S.onuTypeCreate({ name: 'F609', eth: 2, wifi: 1 }).steps.map((s) => s.cmd);
        assert.ok(t.includes('onu-type F609 gpon description 2ETH'));
        assert.ok(t.includes('onu-type-if F609 wifi_0/1'));
        assert.throws(() => S.profileDelete({ kind: 'tcont', name: 'default' }), /default/);
    });
});

// ============================================================================ mock ZTE telnet server

function startMockOlt({ hostname = 'zte-lab', password = 'pw-olt', outputs = {}, more = [], omciAfter = 0 } = {}) {
    const state = { logins: 0, received: [], connections: 0, closed: 0 };
    const server = net.createServer((sock) => {
        state.connections += 1;
        let stage = 'user';
        let mode = [];
        let buf = '';
        let pendingConfirm = null;
        let omciPolls = 0;
        const prompt = () => `\r\n${hostname}${mode.length ? `(${mode[mode.length - 1]})` : ''}#`;
        // Negosiasi telnet IAC lalu banner
        // Seperti C300 asli: WILL ECHO, WILL SGA, DO NAWS
        sock.write(Buffer.from([0xff, 0xfb, 0x01, 0xff, 0xfb, 0x03, 0xff, 0xfd, 0x1f]));
        sock.write('\r\n****\r\nWelcome to ZXAN product C300 of ZTE Corporation\r\n****\r\n\r\nUsername:');
        sock.on('close', () => { state.closed += 1; });
        sock.on('error', () => {});
        sock.on('data', (d) => {
            const clean = [];
            for (let i = 0; i < d.length; i++) {
                if (d[i] === 0xff && d[i + 1] === 0xfa) {
                    const end = d.indexOf(0xf0, i);
                    if (d[i + 2] === 0x1f) state.naws = { cols: d[i + 3] * 256 + d[i + 4], rows: d[i + 5] * 256 + d[i + 6] };
                    i = end < 0 ? d.length : end;
                    continue;
                }
                if (d[i] === 0xff) { i += 2; continue; }
                clean.push(d[i]);
            }
            buf += Buffer.from(clean).toString('latin1');
            if (pendingConfirm === 'more') {
                if (buf.includes(' ')) { buf = ''; pendingConfirm = null; sock.write(`\r\n${more[1]}${prompt()}`); }
                return;
            }
            let idx;
            while ((idx = buf.indexOf('\r\n')) >= 0) {
                const line = buf.slice(0, idx);
                buf = buf.slice(idx + 2);
                handle(line);
            }
        });
        function handle(line) {
            if (stage === 'user') { stage = 'pass'; sock.write('\r\nPassword:'); return; }
            if (stage === 'pass') {
                if (line !== password) { stage = 'user'; sock.write('\r\n%Error 10500: Login failed\r\nUsername:'); return; }
                stage = 'shell';
                state.logins += 1;
                sock.write(prompt());
                return;
            }
            if (pendingConfirm) {
                const ok = pendingConfirm === 'confirm' && /^y(es)?$/i.test(line);
                state.received.push(`[confirm:${line}]`);
                pendingConfirm = null;
                sock.write(`${line}\r\n${ok ? 'done' : 'cancelled'}${prompt()}`);
                return;
            }
            state.received.push(line);
            const echo = `${line}\r\n`;
            if (line === 'exit' && !mode.length) { sock.end(); return; }
            if (line === 'exit') { mode.pop(); sock.write(echo + prompt().slice(2)); return; }
            if (line === 'end') { mode = []; sock.write(echo + prompt().slice(2)); return; }
            if (line === 'configure terminal') { mode = ['config']; sock.write(echo + prompt().slice(2)); return; }
            if (/^interface gpon-onu_/.test(line)) { mode.push('config-if'); sock.write(echo + prompt().slice(2)); return; }
            if (/^interface /.test(line)) { mode.push('config-if'); sock.write(echo + prompt().slice(2)); return; }
            if (/^vlan \d+$/.test(line)) { mode.push('config-vlan'); sock.write(echo + prompt().slice(2)); return; }
            if (line === 'gpon' || line === 'pon') { mode.push(line); sock.write(echo + prompt().slice(2)); return; }
            // Prompt asli C300: `sibango(gpon-onu-mng 1/2/7:75)#` — akhiran berisi spasi, '/', ':'
            if (/^pon-onu-mng gpon-onu_/.test(line)) { mode.push(`gpon-onu-mng ${line.replace(/^pon-onu-mng gpon-onu_/, '')}`); sock.write(echo + prompt().slice(2)); return; }
            // Modul GPON sibuk: 'name FLAKY*' gagal sekali lalu berhasil; 'name GAGAL*' selalu ditolak
            if (/^name (FLAKY|GAGAL)/.test(line)) {
                state.flaky = state.flaky || {};
                const n = (state.flaky[line] = (state.flaky[line] || 0) + 1);
                const fail = /GAGAL/.test(line) || n === 1;
                sock.write(echo + (fail ? '%Code 62504-GPONTM : GPON NP TM module return error.' : '') + prompt());
                return;
            }
            if (line === 'reboot' || line === 'restore factory') { pendingConfirm = 'confirm'; sock.write(`${echo}Confirm to reboot? [yes/no]:`); return; }
            // Simulasi prompt nyasar: OLT mengirim prompt SEBELUM echo & output perintah
            if (line === 'show stray') { sock.write(prompt()); setTimeout(() => sock.write(`${echo}DATA-OK baris1\r\nbaris2${prompt()}`), 40); return; }
            if (line === 'show long' && more.length) { pendingConfirm = 'more'; sock.write(`${echo}${more[0]}\r\n --More-- `); return; }
            if (Object.prototype.hasOwnProperty.call(outputs, line)) {
                const out = typeof outputs[line] === 'function' ? outputs[line]() : outputs[line];
                const delay = out && out.delay ? out.delay : 0;
                const text = out && out.text !== undefined ? out.text : out;
                setTimeout(() => sock.write(`${echo}${String(text).replace(/\n/g, '\r\n')}${prompt()}`), delay);
                return;
            }
            if (/^show gpon onu state gpon-olt_/.test(line)) {
                omciPolls += 1;
                const ph = omciPolls > omciAfter ? 'working' : 'syncMib';
                sock.write(`${echo}OnuIndex   Admin State  OMCC State  Phase State  Channel\r\n1/2/1:5     enable       enable      ${ph}      1(GPON)${prompt()}`);
                return;
            }
            if (/^(show|ping)/.test(line) || mode.length === 0) {
                sock.write(`${echo}                 ^\r\n%Error 20200: Invalid input detected at '^' marker.Invalid command${prompt()}`);
                return;
            }
            if (/^bad-cmd/.test(line)) { sock.write(`${echo}%Error 20202: Profile does not exist.${prompt()}`); return; }
            sock.write(echo + prompt().slice(2));
        }
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state })));
}

function mgr(opts = {}) {
    return new zc.ZteTelnetSessionManager({ idleTtlMs: 300, loginTimeoutMs: 3000, commandTimeoutMs: 3000, omciIntervalMs: 20, omciTimeoutMs: 2000, ...opts });
}

describe('ZTE Center — ZteTelnetSessionManager (mock TCP)', () => {
    let mock;
    before(async () => {
        mock = await startMockOlt({ outputs: { 'show card': FX.card, 'show clock': '02:07:21 Tue Jun 14 2022 GMT', 'show slow': { text: 'ok', delay: 150 } }, more: ['halaman-1', 'halaman-2'], omciAfter: 2 });
    });
    after(() => mock.server.close());
    const olt = () => ({ id: 77, name: 'mock', ip_address: '127.0.0.1', web_port: mock.port, username: 'admin', password: 'pw-olt' });

    it('mutex: dua permintaan paralel berjalan berurutan dalam satu sesi login', async () => {
        const m = mgr();
        const before0 = mock.state.logins;
        mock.state.received.length = 0;
        const [a, b] = await Promise.all([
            m.run(olt(), ['show slow', 'show card']),
            m.run(olt(), ['show clock'])
        ]);
        assert.equal(a.success, true);
        assert.equal(b.success, true);
        assert.equal(mock.state.logins - before0, 1, 'hanya satu login');
        assert.deepEqual(mock.state.received.filter((x) => x.startsWith('show') || x.startsWith('terminal')), ['terminal length 0', 'show slow', 'show card', 'show clock']);
        assert.equal(a.hostname, 'zte-lab');
        assert.equal(P.parseCard(a.results[1].output).length, 6);
        assert.equal(b.results[0].output, '02:07:21 Tue Jun 14 2022 GMT');
        m.closeAll();
    });

    it('sesi ditutup dengan end + exit setelah idle TTL', async () => {
        const m = mgr({ idleTtlMs: 100 });
        mock.state.received.length = 0;
        await m.run(olt(), ['configure terminal', 'interface gpon-onu_1/2/1:1', 'name X']);
        assert.ok(mock.state.received.includes('end'), 'kembali ke exec setelah langkah config');
        await new Promise((r) => setTimeout(r, 400));
        assert.equal(m.sessions.size, 0);
        assert.equal(mock.state.received[mock.state.received.length - 1], 'exit');
    });

    it('prompt nyasar sebelum echo tidak membuat output kosong/terpotong', async () => {
        const m = mgr();
        const r = await m.run(olt(), ['show stray', 'show card'], { stopOnError: false });
        assert.match(r.results[0].output, /DATA-OK baris1\nbaris2/);
        assert.ok(r.results[1].output.length > 0, 'perintah berikutnya tetap mendapat output sendiri');
        assert.doesNotMatch(r.results[1].output, /DATA-OK/);
    });

    it('--More-- ditangani dan dibuang dari output', async () => {
        const m = mgr();
        const r = await m.run(olt(), ['show long']);
        assert.ok(r.results[0].output.includes('halaman-1'));
        assert.ok(r.results[0].output.includes('halaman-2'));
        assert.ok(!/More/.test(r.results[0].output));
        m.closeAll();
    });

    it('batch nama: error GPON sesaat dicoba ulang; ONU yang tetap ditolak dilewati, batch lanjut', async () => {
        const m = mgr({ retryDelayMs: 5 });
        mock.state.received.length = 0;
        const p = S.batchNames([{ onu: '1/2/1:1', name: 'FLAKY_satu' }, { onu: '1/2/1:2', name: 'GAGAL_dua' }, { onu: '1/2/1:3', name: 'Normal_tiga' }]);
        const r = await m.run(olt(), p.steps);
        assert.equal(r.success, true);
        assert.equal(r.failures.length, 1);
        assert.equal(r.failures[0].group, '1/2/1:2');
        assert.match(r.failures[0].line, /62504/);
        const got = mock.state.received;
        assert.equal(got.filter((x) => x === 'name FLAKY_satu').length, 2, 'dicoba ulang sekali');
        assert.equal(got.filter((x) => x === 'name GAGAL_dua').length, 3, 'awal + 2 retry');
        assert.ok(!got.includes('description GAGAL_dua'), 'sisa grup yang gagal dilewati');
        assert.ok(got.includes('name Normal_tiga') && got.includes('description Normal_tiga'), 'ONU berikutnya tetap diproses');
        assert.equal(got[got.length - 1], 'end');
        m.closeAll();
    });

    it('NAWS: klien melaporkan layar lebar agar echo perintah panjang tidak digulung OLT', async () => {
        const alt = await startMockOlt({ hostname: 'naws', outputs: {} });
        const m = mgr();
        await m.run({ id: 79, name: 'naws', ip_address: '127.0.0.1', web_port: alt.port, username: 'a', password: 'pw-olt' }, ['show clock']);
        assert.deepEqual(alt.state.naws, { cols: 400, rows: 100 });
        m.closeAll();
        alt.server.close();
    });

    it('variasi hostname & prompt mode (config-if / gpon-onu-mng)', async () => {
        const alt = await startMockOlt({ hostname: 'OLT-ZTE_C320.Pusat', outputs: { 'show card': FX.card } });
        const m = mgr();
        const o = { id: 78, name: 'alt', ip_address: '127.0.0.1', web_port: alt.port, username: 'a', password: 'pw-olt' };
        const r = await m.run(o, ['show card', 'configure terminal', 'pon-onu-mng gpon-onu_1/2/1:1', 'service 1 gemport 1 vlan 200', 'exit', 'end']);
        assert.equal(r.success, true);
        assert.equal(r.hostname, 'OLT-ZTE_C320.Pusat');
        assert.equal(r.results[2].mode, 'gpon-onu-mng');
        assert.equal(P.parseCard(r.results[0].output).length, 6);
        m.closeAll();
        alt.server.close();
    });

    it('error CLI menghentikan eksekusi dan mengembalikan pesan Indonesia + baris', async () => {
        const m = mgr();
        mock.state.received.length = 0;
        const r = await m.run(olt(), ['configure terminal', 'gpon', 'bad-cmd profile', 'profile tcont X type 4 maximum 1024']);
        assert.equal(r.success, false);
        assert.equal(r.failedIndex, 2);
        assert.equal(r.error.message, 'Profil yang dirujuk belum ada di OLT');
        assert.match(r.error.line, /Profile does not exist/);
        assert.ok(!mock.state.received.includes('profile tcont X type 4 maximum 1024'), 'langkah setelah error tidak dikirim');
        m.closeAll();
    });

    it('konfirmasi [yes/no]: dijawab yes hanya bila langkah meminta', async () => {
        const m = mgr();
        mock.state.received.length = 0;
        const ok = await m.run(olt(), ['configure terminal', 'pon-onu-mng gpon-onu_1/2/1:1', { cmd: 'reboot', confirm: 'yes' }]);
        assert.equal(ok.success, true);
        assert.ok(mock.state.received.includes('[confirm:yes]'));
        const no = await m.run(olt(), ['configure terminal', 'pon-onu-mng gpon-onu_1/2/1:1', 'reboot']);
        assert.equal(no.success, false);
        assert.ok(mock.state.received.includes('[confirm:no]'));
        m.closeAll();
    });

    it('blokir perintah destruktif sebelum terkirim', async () => {
        const m = mgr();
        mock.state.received.length = 0;
        for (const c of ['reload', 'erase startup-config', 'delete flash/x', 'format flash', 'no interface gpon-olt_1/2/1']) {
            await assert.rejects(() => m.run(olt(), ['show clock', c]), /diblokir/);
        }
        await assert.rejects(() => m.run(olt(), ['show clock\nreload']), /terlarang/);
        assert.equal(mock.state.received.length, 0, 'tidak ada perintah yang terkirim');
        m.closeAll();
    });

    it('tunggu kesiapan OMCI sebelum pon-onu-mng', async () => {
        const m = mgr();
        mock.state.received.length = 0;
        const p = S.provision({ pon: '1/2/1', onuId: 5, sn: 'ZTEGC1234567', onuType: 'XPON', vlan: 200, mode: 'dhcp' });
        const r = await m.run(olt(), p.steps);
        assert.equal(r.success, true);
        const rec = mock.state.received;
        const polls = rec.filter((x) => x === 'show gpon onu state gpon-olt_1/2/1').length;
        assert.ok(polls >= 3, `polling OMCI ${polls}x`);
        assert.ok(rec.lastIndexOf('show gpon onu state gpon-olt_1/2/1') < rec.indexOf('pon-onu-mng gpon-onu_1/2/1:5'));
        assert.equal(rec[rec.indexOf('pon-onu-mng gpon-onu_1/2/1:5') - 1], 'configure terminal', 'kembali ke mode config setelah polling');
        m.closeAll();
    });

    it('login gagal dilaporkan', async () => {
        const m = mgr();
        await assert.rejects(() => m.run({ ...olt(), id: 79, password: 'salah' }, ['show card']), /Login Telnet ditolak/);
        m.closeAll();
    });

    it('port telnet: web_port 80/kosong → 23, port lain dipakai', () => {
        assert.equal(zc.ZteTelnetSessionManager.telnetPort({ web_port: 80 }), 23);
        assert.equal(zc.ZteTelnetSessionManager.telnetPort({}), 23);
        assert.equal(zc.ZteTelnetSessionManager.telnetPort({ web_port: 23 }), 23);
        assert.equal(zc.ZteTelnetSessionManager.telnetPort({ web_port: 2323 }), 2323);
    });
});

// ============================================================================ route & API

describe('ZTE Center — route & API', () => {
    let mock;
    let app;
    let request;
    let session;
    const db = require('../../services/dbService');

    before(async () => {
        request = require('supertest');
        const express = require('express');
        mock = await startMockOlt({
            outputs: {
                'show system-group': FX.systemGroup.replace(/^show system-group\n/, '').replace(/zte-lab#$/, ''),
                'show fan': FX.fan,
                'show gpon onu uncfg': FX.uncfg,
                'show card': FX.card,
                'show gpon onu state gpon-olt_1/2/1': 'OnuIndex   Admin State  OMCC State  Phase State  Channel\n--------------------------------------------------------------\n1/2/1:1     enable       disable     LOS          1(GPON)\n1/2/1:2     enable       enable      working      1(GPON)\n1/2/1:5     enable       enable      working      1(GPON)\n1/2/1:7     enable       enable      working      1(GPON)\nONU Number: 3/4',
                'show gpon onu state gpon-olt_1/2/4': FX.uncfgEmpty,
                // Kasus produksi: jawaban untuk 1/2/5 ternyata isi port 1/2/11 (ringkasan cocok, port salah)
                // Tabel terpotong saat OLT sibuk: 2 baris + ringkasan 2/2, padahal cache 8 ONU
                'show gpon onu state gpon-olt_1/2/6': 'OnuIndex   Admin State  OMCC State  Phase State  Channel\n--------------------------------------------------------------\n1/2/6:1     enable       enable      working      1(GPON)\n1/2/6:2     enable       enable      working      1(GPON)\nONU Number: 2/2',
                'show gpon onu state gpon-olt_1/2/5': 'OnuIndex   Admin State  OMCC State  Phase State  Channel\n--------------------------------------------------------------\n1/2/11:1    enable       enable      working      1(GPON)\nONU Number: 1/1',
                'show mac gpon olt gpon-olt_1/2/1': 'Total mac address : 2\n\nMac address      Vlan  Type      Port                     Vc\n-------------------------------------------------------------------------------\n6458.ad00.0011   200   Dynamic   gpon-onu_1/2/1:2         vport 1\n6458.ad00.0099   200   Dynamic   gpon-onu_1/2/1:1         vport 1',
                'show gpon onu state gpon-olt_1/2/14': FX.uncfgEmpty,
                'show gpon onu state gpon-olt_1/2/3': 'OnuIndex   Admin State  OMCC State  Phase State  Channel\n--------------------------------------------------------------\n1/2/3:5     enable       enable      working      1(GPON)\nONU Number: 1/1',
                'show processor': FX.processor,
                'show vlan summary': FX.vlanSummary,
                'show gpon profile tcont': FX.tcont,
                'show gpon profile traffic': FX.traffic,
                'show onu-type gpon': FX.onuType,
                'show gpon onu profile vlan': FX.vlanProfile,
                'show running-config interface gpon-olt_1/2/3': FX.runOlt.replace('gpon-olt_1/2/1', 'gpon-olt_1/2/3'),
                'show running-config interface gpon-olt_1/2/5': FX.runOlt.replace('gpon-olt_1/2/1', 'gpon-olt_1/2/5'),
                'show running-config interface gpon-olt_1/2/1': FX.runOlt,
                'show running-config': FX.runningConfig,
                'show interface xgei_1/19/1': FX.ifUplink,
                'show interface optical-module-info xgei_1/19/1': FX.optical,
                'show interface gei_1/19/3': FX.ifUplink.replace('xgei_1/19/1', 'gei_1/19/3'),
                'show interface optical-module-info gei_1/19/3': FX.optical,
                'show running-config interface xgei_1/19/1': 'Building configuration...\ninterface xgei_1/19/1\n  no shutdown\n  switchport mode trunk\n  switchport vlan 1,200,250 tag\n  switchport vlan 450 tag\n!\nend',
                'show running-config interface gei_1/19/3': 'interface gei_1/19/3\n  switchport mode hybrid\n  switchport default vlan 300\n!\nend',
                'show gpon onu detail-info gpon-onu_1/2/1:1': FX.detail,
                'show pon power attenuation gpon-onu_1/2/1:1': FX.attenuation,
                'show gpon remote-onu wan-ip gpon-onu_1/2/1:1': FX.wanIp,
                'show gpon remote-onu interface eth gpon-onu_1/2/1:1': FX.eth,
                'show mac gpon onu gpon-onu_1/2/1:1': FX.mac,
                'show gpon remote-onu equip gpon-onu_1/2/1:1': 'Vendor ID: CIOT\nVersion: V9.0\nModel: GM220-S',
                'show running-config interface gpon-onu_1/2/1:1': FX.onuRun,
                'show onu running config gpon-onu_1/2/1:1': FX.onuMng,
                'show pon power olt-rx gpon-olt_1/2/1': FX.ponPower,
                'show pon power onu-rx gpon-olt_1/2/1': FX.ponPower,
                'show interface optical-module-info gpon-olt_1/2/1': FX.optical,
                'show clock': '02:07:21 Tue Jun 14 2022 GMT',
                write: 'Building configuration...\n[OK]'
            }
        });
        // Skema minimal tabel existing yang dibaca ZTE Center
        await db.dbRun(`CREATE TABLE IF NOT EXISTS olts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, ip_address TEXT, web_port INTEGER, username TEXT, password TEXT, brand TEXT, snmp_community TEXT, snmp_port INTEGER)`);
        await db.dbRun(`CREATE TABLE IF NOT EXISTS olt_onus (id INTEGER PRIMARY KEY AUTOINCREMENT, olt_id INTEGER, onu_index TEXT, name TEXT, custom_name TEXT, sn TEXT, status TEXT, rx_power TEXT, tx_power TEXT, distance_m INTEGER, last_updated TEXT, fw_version TEXT, olt_offline_reason TEXT, olt_last_offline TEXT, customer_id INTEGER)`);
        await db.dbRun(`CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, username TEXT, phone TEXT, pppoe_username TEXT, pppoe_password TEXT, onu_sn TEXT, olt_id INTEGER, olt_shelf INTEGER, olt_slot INTEGER, olt_pon INTEGER, onu_index TEXT)`);
        await db.dbRun(`CREATE TABLE IF NOT EXISTS olt_onu_state (olt_id INTEGER, onu_index TEXT, sn TEXT, status TEXT, status_since TEXT, last_online_at TEXT, down_reason TEXT, PRIMARY KEY (olt_id, onu_index))`);
        await db.dbRun(`INSERT INTO olts (id, name, ip_address, web_port, username, password, brand, snmp_community, snmp_port) VALUES (1, 'ZTE Mock', '127.0.0.1', ?, 'admin', 'pw-olt', 'ZTE', 'public', 1)`, [mock.port]);
        await db.dbRun(`INSERT INTO olts (id, name, ip_address, web_port, username, password, brand) VALUES (2, 'Hioso', '127.0.0.1', 80, 'a', 'b', 'Hioso')`);
        await db.dbRun(`INSERT INTO customers (id, name, username, pppoe_username, pppoe_password, onu_sn) VALUES (10, 'Budi Santoso', 'budi', 'budi', 'pppoe-rahasia', 'CIOT00000001')`);
        await db.dbRun(`INSERT INTO olt_onus (olt_id, onu_index, name, sn, status, rx_power) VALUES (1, '1/2/1:1', 'CUST1', 'CIOT00000001', 'UP', '-28.50'), (1, '1/2/1:2', 'CUST2', 'CIOT00000002', 'DOWN', NULL), (1, '1/2/3:4', 'X', 'CIOT00000009', 'UP', '-20.10')`);
        await db.dbRun(`INSERT INTO olt_onu_state (olt_id, onu_index, sn, status, status_since, last_online_at) VALUES (1, '1/2/1:2', 'CIOT00000002', 'Down', datetime('now','-90 days'), datetime('now','-90 days'))`);

        session = { isAdmin: true, adminId: 1, adminUsername: 'superadmin', adminRole: 'super_admin' };
        app = express();
        app.use(express.json());
        app.use((req, _res, next) => { req.session = { ...session }; next(); });
        app.set('views', path.join(__dirname, '../../views'));
        app.set('view engine', 'ejs');
        app.use((req, res, next) => { res.locals.__ = (k) => k; res.locals.t = (k) => k; next(); });
        app.use('/admin/network', require('../../routes/adminZteCenter'));
    });

    after(() => {
        zc.manager.closeAll();
        mock.server.close();
        delete process.env.ZTE_CENTER_WRITE_ENABLED;
    });

    const api = (p) => `/admin/network/zte-center/api${p}`;

    it('GET /admin/network/zte-center merender halaman', async () => {
        const res = await request(app).get('/admin/network/zte-center');
        assert.equal(res.status, 200, res.text.slice(0, 400));
        assert.match(res.text, /ZTE Center/);
        assert.match(res.text, /ZTE Mock/);
        assert.doesNotMatch(res.text, /Hioso/);
        assert.doesNotMatch(res.text, /pw-olt/);
        assert.doesNotMatch(res.text, /<script>\s*(let|const)\s/, 'skrip inline tidak mendeklarasikan let/const global');
    });

    it('GET api/olts hanya OLT ZTE tanpa kredensial', async () => {
        const res = await request(app).get(api('/olts'));
        assert.equal(res.body.data.length, 1);
        assert.equal(res.body.data[0].password, undefined);
    });

    it('OLT non-ZTE ditolak, ID tidak valid ditolak', async () => {
        assert.equal((await request(app).get(api('/2/header'))).status, 400);
        assert.equal((await request(app).get(api('/abc/header'))).status, 400);
        assert.equal((await request(app).get(api('/99/header'))).status, 404);
    });

    it('GET header: telnet hostname, suhu, jumlah uncfg, badge tersimpan', async () => {
        const res = await request(app).get(api('/1/header'));
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const h = res.body.data;
        assert.equal(h.telnet.ok, true);
        assert.equal(h.hostname, 'zte-lab');
        assert.equal(h.temperature, 27);
        assert.equal(h.uncfgCount, 2);
        assert.equal(h.unsaved, false);
        assert.equal(h.writeEnabled, false);
    });

    it('GET chassis, pons, uplinks, profiles', async () => {
        const ch = (await request(app).get(api('/1/chassis'))).body.data;
        assert.equal(ch.cards.length, 6);
        assert.equal(ch.cards.find((c) => c.slot === 2).cpu.cpu5s, 24);
        assert.equal(ch.vlans.count, 12);
        const pons = (await request(app).get(api('/1/pons'))).body;
        assert.equal(pons.success, true);
        assert.equal(pons.data.length, 16);
        const up = (await request(app).get(api('/1/uplinks'))).body.data;
        assert.equal(up.length, 2);
        assert.equal(up[0].status.up, true);
        assert.equal(up[0].optical.txPower, 6.659);
        assert.deepEqual(up.map((u) => u.name), ['xgei_1/19/1', 'gei_1/19/3']);
        assert.deepEqual(up[0].taggedVlans, [1, 200, 250, 450]);
        assert.equal(up[1].pvid, 300);
        const pr = (await request(app).get(api('/1/profiles'))).body.data;
        assert.equal(pr.tcont.length, 2);
        assert.equal(pr.onuTypes.length, 2);
    });

    it('GET uncfg dengan next free ID, next-onu-id', async () => {
        const u = (await request(app).get(api('/1/uncfg'))).body.data;
        assert.equal(u.length, 2);
        assert.equal(u[0].nextFreeId, 5);
        const n = (await request(app).get(api('/1/next-onu-id?pon=1/2/1'))).body.data;
        assert.equal(n.nextFreeId, 5);
        assert.equal(n.nextAfterLast, 7);
        assert.equal(u[0].nextAfterLast, 7);
        assert.equal((await request(app).get(api('/1/next-onu-id?pon=1/2/1;reload'))).status, 400);
    });

    it('GET onus (explorer) dengan filter & tautan pelanggan', async () => {
        const all = (await request(app).get(api('/1/onus'))).body.data;
        assert.equal(all.stats.total, 3);
        assert.equal(all.stats.critical, 1);
        assert.equal(all.onus.find((x) => x.onu === '1/2/1:1').customer.name, 'Budi Santoso');
        const crit = (await request(app).get(api('/1/onus?status=critical'))).body.data;
        assert.equal(crit.onus.length, 1);
        const pon = (await request(app).get(api('/1/onus?pon=1/2/3'))).body.data;
        assert.equal(pon.onus.length, 1);
        const s = (await request(app).get(api('/1/onus?search=budi'))).body.data;
        assert.equal(s.onus.length, 1);
    });

    it('GET diagnostik ONU: tanpa password di respons', async () => {
        const res = await request(app).get(api('/1/onu/diagnostics?onu=1/2/1:1'));
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const d = res.body.data;
        assert.equal(d.detail.history.length, 3);
        assert.equal(d.power.down.onuRx, -25.08);
        assert.equal(d.eth.length, 2);
        assert.equal(d.config.tcontProfile, '1G');
        assert.doesNotMatch(JSON.stringify(res.body), /rahasia-pppoe|pw-lama-123/);
        assert.equal(d.notFound, false);
        const gone = (await request(app).get(api('/1/onu/diagnostics?onu=1/2/9:99'))).body.data;
        assert.equal(gone.notFound, true, 'ONU yang tidak ada di OLT ditandai');
    });

    it('GET optical summary & per PON, kandidat batch', async () => {
        const sum = (await request(app).get(api('/1/optical/summary'))).body.data;
        assert.equal(sum.pons.length, 2);
        const pon = (await request(app).get(api('/1/optical/pon?pon=1/2/1'))).body.data;
        assert.equal(pon.rows.length, 3);
        assert.equal(pon.module.txPower, 6.659);
        const names = (await request(app).get(api('/1/batch/name-candidates'))).body.data;
        assert.deepEqual(names.map((x) => [x.onu, x.target]), [['1/2/1:1', 'Budi_Santoso']]);
        const dead = (await request(app).get(api('/1/batch/dead-candidates?days=30'))).body.data;
        assert.deepEqual(dead.map((x) => x.onu), ['1/2/1:2']);
    });

    it('GET customers/search & credentials (role tulis saja)', async () => {
        const s = (await request(app).get(api('/customers/search?q=bud'))).body.data;
        assert.equal(s[0].id, 10);
        assert.equal(s[0].pppoe_password, undefined);
        const c = await request(app).get(api('/customers/10/credentials'));
        assert.equal(c.body.data.pppoe_password, 'pppoe-rahasia');
        session.adminRole = 'noc';
        assert.equal((await request(app).get(api('/customers/10/credentials'))).status, 403);
        session.adminRole = 'super_admin';
    });

    it('POST dry-run: script tersensor + planHash; input injeksi ditolak', async () => {
        const res = await request(app).post(api('/1/dry-run')).send({ action: 'onu.edit.wan', params: { onu: '1/2/1:1', user: 'budi', pass: 'BaruBanget1', vlanProfile: '200' } });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.match(res.body.data.script, /password \*{8}/);
        assert.doesNotMatch(res.body.data.script, /BaruBanget1/);
        assert.match(res.body.data.planHash, /^[a-f0-9]{32}$/);
        const bad = await request(app).post(api('/1/dry-run')).send({ action: 'onu.edit.name', params: { onu: '1/2/1:1', name: 'x\nreload' } });
        assert.equal(bad.status, 400);
        assert.equal((await request(app).post(api('/1/dry-run')).send({ action: 'hack' })).status, 400);
    });

    it('POST execute: ditolak saat mode baca saja', async () => {
        const dr = (await request(app).post(api('/1/dry-run')).send({ action: 'onu.edit.name', params: { onu: '1/2/1:1', name: 'Budi' } })).body.data;
        const res = await request(app).post(api('/1/execute')).send({ action: 'onu.edit.name', params: { onu: '1/2/1:1', name: 'Budi' }, planHash: dr.planHash });
        assert.equal(res.status, 403);
        assert.match(res.body.message, /mode baca saja/);
    });

    it('POST execute: role NOC ditolak, planHash wajib, token konfirmasi aksi berisiko', async () => {
        process.env.ZTE_CENTER_WRITE_ENABLED = 'true';
        session.adminRole = 'noc';
        assert.equal((await request(app).post(api('/1/execute')).send({ action: 'onu.edit.name', params: { onu: '1/2/1:1', name: 'Budi' } })).status, 403);
        session.adminRole = 'super_admin';
        assert.equal((await request(app).post(api('/1/execute')).send({ action: 'onu.edit.name', params: { onu: '1/2/1:1', name: 'Budi' }, planHash: 'beda' })).status, 409);
        const params = { onu: '1/2/1:1' };
        const dr = (await request(app).post(api('/1/dry-run')).send({ action: 'onu.deregister', params })).body.data;
        assert.equal(dr.confirmToken, 'gpon-onu_1/2/1:1');
        const noTok = await request(app).post(api('/1/execute')).send({ action: 'onu.deregister', params, planHash: dr.planHash, confirmText: 'salah' });
        assert.equal(noTok.status, 400);
        assert.match(noTok.body.message, /ketik "gpon-onu_1\/2\/1:1"/);
    });

    it('POST execute sukses → audit tersensor, flag unsaved, lalu write membersihkan flag', async () => {
        process.env.ZTE_CENTER_WRITE_ENABLED = 'true';
        mock.state.received.length = 0;
        const params = { onu: '1/2/1:1', user: 'budi', pass: 'BaruBanget1', vlanProfile: '200' };
        const dr = (await request(app).post(api('/1/dry-run')).send({ action: 'onu.edit.wan', params })).body.data;
        const ex = await request(app).post(api('/1/execute')).send({ action: 'onu.edit.wan', params, planHash: dr.planHash });
        assert.equal(ex.status, 200, JSON.stringify(ex.body));
        assert.equal(ex.body.data.success, true);
        assert.ok(mock.state.received.includes('wan-ip 1 mode pppoe username budi password BaruBanget1 vlan-profile 200 host 1'));
        const h = (await request(app).get(api('/1/header?force=1'))).body.data;
        assert.equal(h.unsaved, true);
        const logs = (await request(app).get(api('/audit?oltId=1&action=onu.edit.wan'))).body.data;
        assert.equal(logs[0].status, 'success');
        assert.equal(logs[0].admin_username, 'superadmin');
        assert.doesNotMatch(JSON.stringify(logs), /BaruBanget1/);
        const w = (await request(app).post(api('/1/dry-run')).send({ action: 'config.write', params: {} })).body.data;
        const wr = await request(app).post(api('/1/execute')).send({ action: 'config.write', params: {}, planHash: w.planHash });
        assert.equal(wr.body.data.success, true);
        assert.equal((await request(app).get(api('/1/header?force=1'))).body.data.unsaved, false);
    });

    it('POST execute provisioning menautkan pelanggan billing', async () => {
        process.env.ZTE_CENTER_WRITE_ENABLED = 'true';
        const params = { pon: '1/2/1', onuId: 5, sn: 'ZTEGC1234567', onuType: 'XPON', name: 'Budi Santoso', vlan: 200, mode: 'pppoe', pppoeUser: 'budi', pppoePass: 'pppoe-rahasia', customerId: 10 };
        const dr = (await request(app).post(api('/1/dry-run')).send({ action: 'provision', params })).body.data;
        const ex = await request(app).post(api('/1/execute')).send({ action: 'provision', params, planHash: dr.planHash });
        assert.equal(ex.body.data.success, true, JSON.stringify(ex.body));
        const c = await db.dbGet('SELECT olt_id, onu_sn, olt_slot, onu_index FROM customers WHERE id = 10');
        assert.deepEqual(c, { olt_id: 1, onu_sn: 'ZTEGC1234567', olt_slot: 2, onu_index: '1/2/1:5' });
        const logs = await db.dbAll("SELECT commands, output FROM zte_cli_audit_logs WHERE action = 'provision.pppoe'");
        assert.doesNotMatch(JSON.stringify(logs), /pppoe-rahasia/);
    });

    it('POST console: show diizinkan, destruktif & config diblokir + diaudit', async () => {
        delete process.env.ZTE_CENTER_WRITE_ENABLED;
        const ok = await request(app).post(api('/1/console')).send({ command: 'show clock' });
        assert.equal(ok.body.data.output, '02:07:21 Tue Jun 14 2022 GMT');
        const bad = await request(app).post(api('/1/console')).send({ command: 'reload' });
        assert.equal(bad.status, 403);
        const cfg = await request(app).post(api('/1/console')).send({ command: 'configure terminal' });
        assert.equal(cfg.status, 403);
        const inj = await request(app).post(api('/1/console')).send({ command: 'show clock\nreload' });
        assert.equal(inj.status, 400);
        const blocked = await db.dbAll("SELECT status FROM zte_cli_audit_logs WHERE action = 'console' AND status = 'blocked'");
        assert.ok(blocked.length >= 2);
    });

    it('snapshot running-config (tersensor), daftar, diff, unduh .cfg', async () => {
        const a = await request(app).post(api('/1/snapshots')).send({ note: 'awal' });
        assert.equal(a.status, 200, JSON.stringify(a.body));
        const b = await request(app).post(api('/1/snapshots')).send({ note: 'kedua' });
        const list = (await request(app).get(api('/1/snapshots'))).body.data;
        assert.equal(list.length, 2);
        assert.equal(list[0].content, undefined);
        const diff = (await request(app).get(api(`/1/snapshots/diff?a=${a.body.data.id}&b=${b.body.data.id}`))).body.data;
        assert.equal(diff.added, 0);
        const dl = await request(app).get(api(`/1/snapshots/${a.body.data.id}/download`));
        assert.equal(dl.status, 200);
        assert.match(dl.headers['content-disposition'], /\.cfg"/);
        assert.match(dl.text, /switchport vlan 1,200,250 tag/);
        assert.doesNotMatch(dl.text, /rahasia-snmp/);
        assert.equal((await request(app).get(api('/1/snapshots/999/download'))).status, 404);
    });

    it('job latar belakang: start → poll → hasil; jenis tak dikenal ditolak', async () => {
        const st = await request(app).post(api('/1/jobs')).send({ kind: 'optical', params: { pon: '1/2/1' } });
        assert.equal(st.status, 200, JSON.stringify(st.body));
        let job = st.body.data;
        for (let i = 0; i < 50 && job.status === 'running'; i++) {
            await new Promise((r) => setTimeout(r, 50));
            job = (await request(app).get(api('/jobs/' + job.id))).body.data;
        }
        assert.equal(job.status, 'done');
        assert.equal(job.result.rows.length, 3);
        assert.equal((await request(app).post(api('/1/jobs')).send({ kind: 'reload' })).status, 400);
        assert.equal((await request(app).get(api('/jobs/tidak-ada'))).status, 404);
    });

    it('template provisioning: default otomatis, simpan tanpa rahasia, validasi, role, hapus', async () => {
        const list = (await request(app).get(api('/1/templates'))).body.data;
        assert.equal(list.length, 1);
        assert.equal(list[0].isDefault, true);
        assert.deepEqual([list[0].params.mode, list[0].params.vlan, list[0].params.tcont, list[0].params.onuType, list[0].params.idStrategy], ['pppoe', 200, '1G', 'XPON', 'last']);

        const saved = await request(app).post(api('/1/templates')).send({ name: 'Bridge VLAN 300', isDefault: true, params: { mode: 'bridge', vlan: '300', tcont: '1G', bridgeTarget: 'veip', idStrategy: 'gap', pppoePass: 'Rahasia1', password: 'x' } });
        assert.equal(saved.status, 200, JSON.stringify(saved.body));
        const t = saved.body.data;
        assert.equal(t.params.vlan, 300);
        assert.equal(t.params.idStrategy, 'gap');
        assert.equal('pppoePass' in t.params || 'password' in t.params, false, 'template tidak boleh menyimpan password');
        const after = (await request(app).get(api('/1/templates'))).body.data;
        assert.equal(after.length, 2);
        assert.equal(after.filter((x) => x.isDefault).length, 1);
        assert.equal(after[0].id, t.id, 'template default tampil pertama');

        assert.equal((await request(app).post(api('/1/templates')).send({ name: 'X', params: { mode: 'pppoe', vlan: '5000' } })).status, 400);
        assert.equal((await request(app).post(api('/1/templates')).send({ name: 'X', params: { mode: 'pppoe', tcont: '1G\nreload' } })).status, 400);
        assert.equal((await request(app).post(api('/1/templates')).send({ name: '', params: {} })).status, 400);

        session.adminRole = 'noc';
        assert.equal((await request(app).post(api('/1/templates')).send({ name: 'NOC', params: { mode: 'pppoe' } })).status, 403);
        assert.equal((await request(app).delete(api('/templates/' + t.id))).status, 403);
        session.adminRole = 'super_admin';

        assert.equal((await request(app).delete(api('/templates/' + t.id))).status, 200);
        const last = (await request(app).get(api('/1/templates'))).body.data;
        assert.equal(last.length, 1);
        assert.equal((await request(app).delete(api('/templates/' + last[0].id))).status, 400, 'template terakhir tidak boleh dihapus');
    });

    it('halaman memuat template, Token Teknisi & wizard template', async () => {
        const r = await request(app).get('/admin/network/zte-center?olt=1&tab=discovery');
        assert.equal(r.status, 200);
        assert.match(r.text, /id="zcTplChips"/);
        assert.match(r.text, /id="zcWzTpl"/);
        assert.match(r.text, /data-act="tech-token"/);
        assert.match(r.text, /data-act="tpl-save"/);
    });

    it('status live menimpa cache basi; port tak terbaca tetap memakai cache', async () => {
        await db.dbRun("INSERT INTO olt_onus (olt_id, onu_index, name, sn, status) VALUES (1, '1/2/4:1', 'P4', 'CIOT00000044', 'DOWN')");
        for (let k = 1; k <= 8; k++) await db.dbRun("INSERT INTO olt_onus (olt_id, onu_index, name, sn, status) VALUES (1, ?, 'P6', ?, 'UP')", [`1/2/6:${k}`, `CIOT0000006${k}`]);
        try {
        const before = (await request(app).get(api('/1/onus'))).body.data;
        assert.equal(before.stats.source, 'cache');
        assert.ok('cacheAt' in before.stats);

        const st = await request(app).post(api('/1/jobs')).send({ kind: 'livestatus' });
        assert.equal(st.status, 200, JSON.stringify(st.body));
        let job = st.body.data;
        for (let i = 0; i < 100 && job.status === 'running'; i++) {
            await new Promise((r) => setTimeout(r, 50));
            job = (await request(app).get(api('/jobs/' + job.id))).body.data;
        }
        assert.equal(job.status, 'done', job.error);
        assert.equal(job.result.pons['1/2/1'].ok, true);
        assert.equal(job.result.pons['1/2/2'].ok, false, 'output tanpa ringkasan ONU Number dianggap gagal, bukan 0 ONU');
        assert.ok(job.result.failedPons.includes('1/2/2'));
        assert.equal(job.result.pons['1/2/4'].ok, false, '"No related information" padahal cache punya ONU → gagal, bukan 0');
        assert.match(job.result.pons['1/2/4'].error, /tidak ada data/);
        assert.equal(job.result.pons['1/2/5'].ok, false, 'baris milik port lain → jawaban tertukar, bukan ONU hilang');
        assert.match(job.result.pons['1/2/5'].error, /tertukar/);
        assert.equal(job.result.pons['1/2/6'].ok, false, 'turun 8→2 dibanding cache → tidak dipercaya');
        assert.match(job.result.pons['1/2/6'].error, /turun drastis/);
        assert.equal(job.result.pons['1/2/14'].ok, true, 'port memang kosong (cache 0) → 0 ONU');
        assert.equal(job.result.pons['1/2/14'].total, 0);
        assert.equal('phases' in job.result, false, 'hasil job ringkas');


        const d = (await request(app).get(api('/1/onus'))).body.data;
        const by = Object.fromEntries(d.onus.map((o) => [o.onu, o]));
        assert.equal(d.stats.source, 'live');
        assert.equal(by['1/2/1:1'].status, 'offline', 'cache UP tapi live LOS');
        assert.equal(by['1/2/1:1'].livePhase, 'LOS');
        assert.equal(by['1/2/1:1'].rx, null);
        assert.equal(by['1/2/1:2'].status, 'online', 'cache DOWN tapi live working');
        assert.equal(by['1/2/1:7'].notInCache, true);
        assert.equal(by['1/2/3:4'].status, 'hilang', 'ada di cache, tidak ada di OLT');
        assert.equal(d.stats.missing, 1);
        assert.equal(by['1/2/4:1'].status, 'offline', 'port gagal dibaca → status dari cache');
        assert.equal(by['1/2/4:1'].livePhase, undefined);
        const onlyMissing = (await request(app).get(api('/1/onus?status=hilang'))).body.data.onus;
        assert.deepEqual(onlyMissing.map((o) => o.onu), ['1/2/3:4']);
        const cacheOnly = (await request(app).get(api('/1/onus?live=0'))).body.data;
        assert.equal(cacheOnly.stats.source, 'cache');
        } finally {
            await db.dbRun("DELETE FROM olt_onus WHERE onu_index = '1/2/4:1'");
            await db.dbRun("DELETE FROM olt_onus WHERE onu_index LIKE '1/2/6:%'");
        }
    });

    it('pemetaan: scan MAC OLT + caller-id → usulan, simpan ke billing, konflik, lepas, rename memperbarui cache', async () => {
        for (const sql of ['ALTER TABLE olt_onus ADD COLUMN mac TEXT', 'ALTER TABLE customers ADD COLUMN mac_address TEXT']) { try { await db.dbRun(sql); } catch (_) { /* sudah ada */ } }
        await db.dbRun("INSERT INTO customers (id, name, pppoe_username) VALUES (11, 'Siti Aminah', '8-SitiAminah')");
        const orig = { ...zc.mappingDeps };
        zc.mappingDeps.routers = async () => [{ id: 3, name: 'UTAMA', is_active: 1 }, { id: 4, name: 'ZTE-PPPOE', is_active: 0 }, { id: 5, name: 'MATI', is_active: 0 }];
        zc.mappingDeps.pppoeSessions = async (r) => {
            if (r.id === 3) return [{ name: 'tidak-ada', 'caller-id': '64:58:AD:00:00:77' }];
            if (r.id === 4) return [{ name: '8-sitiaminah', 'caller-id': '64:58:AD:00:00:11' }];
            throw new Error('timeout');
        };
        try {
            const st = (await request(app).post(api('/1/jobs')).send({ kind: 'mapping' })).body.data;
            let job = st;
            for (let i = 0; i < 100 && job.status === 'running'; i++) {
                await new Promise((r) => setTimeout(r, 50));
                job = (await request(app).get(api('/jobs/' + st.id))).body.data;
            }
            assert.equal(job.status, 'done', job.error);
            assert.equal(job.result.sources.pppoe.ok, true);
            assert.equal(job.result.sources.pppoe.matched, 1);
            const rs = Object.fromEntries(job.result.sources.pppoe.routers.map((r) => [r.name, r]));
            assert.equal(rs['ZTE-PPPOE'].matched, 1, 'router nonaktif tetap dibaca sebagai sumber caller-id');
            assert.equal(rs['ZTE-PPPOE'].active, false);
            assert.equal(rs.MATI.ok, false);
            assert.equal(rs.UTAMA.sessions, 1);
            assert.ok(job.result.sources.failedPons.some((x) => x.pon === '1/2/3'), 'port berisi ONU tapi MAC tak terbaca dilaporkan');

            const m = (await request(app).get(api('/1/mapping'))).body.data;
            const by = Object.fromEntries(m.rows.map((r) => [r.onu, r]));
            assert.equal(by['1/2/1:2'].suggestion.customerId, 11);
            assert.equal(by['1/2/1:2'].suggestion.confidence, 'pasti');
            assert.deepEqual(by['1/2/1:1'].macs, ['64:58:AD:00:00:99']);
            assert.equal(by['1/2/1:1'].suggestion, null, 'MAC tanpa pasangan caller-id → belum ketemu');

            session.adminRole = 'noc';
            assert.equal((await request(app).post(api('/1/mapping')).send({ items: [{ onu: '1/2/1:2', customerId: 11 }] })).status, 403);
            session.adminRole = 'super_admin';

            const sv = await request(app).post(api('/1/mapping')).send({ items: [{ onu: '1/2/1:2', customerId: 11, mac: '6458.ad00.0011' }, { onu: '1/2/9:9', customerId: 11 }, { onu: '1/2/1:2;reload', customerId: 11 }] });
            assert.equal(sv.status, 200, JSON.stringify(sv.body));
            assert.equal(sv.body.data.saved, 1);
            assert.equal(sv.body.data.skipped.length, 2);
            const row = await db.dbGet("SELECT customer_id, mac FROM olt_onus WHERE olt_id = 1 AND onu_index = '1/2/1:2'");
            assert.equal(row.customer_id, 11);
            assert.equal(row.mac, '64:58:AD:00:00:11');

            const dup = (await request(app).post(api('/1/mapping')).send({ items: [{ onu: '1/2/3:4', customerId: 11 }] })).body.data;
            assert.equal(dup.saved, 0);
            assert.match(dup.skipped[0].reason, /sudah tertaut/);

            const names = (await request(app).get(api('/1/batch/name-candidates'))).body.data;
            const siti = names.find((x) => x.onu === '1/2/1:2');
            assert.equal(siti.target, 'Siti_Aminah');
            assert.equal(siti.current, 'CUST2');

            process.env.ZTE_CENTER_WRITE_ENABLED = 'true';
            const items = [{ onu: '1/2/1:2', name: 'Siti_Aminah' }];
            const dr = (await request(app).post(api('/1/dry-run')).send({ action: 'batch.names', params: { items } })).body.data;
            assert.match(dr.script, /interface gpon-onu_1\/2\/1:2\nname Siti_Aminah\ndescription Siti_Aminah/);
            const ex = await request(app).post(api('/1/execute')).send({ action: 'batch.names', params: { items }, planHash: dr.planHash });
            assert.equal(ex.body.data.success, true, JSON.stringify(ex.body));
            assert.equal((await db.dbGet("SELECT name FROM olt_onus WHERE olt_id = 1 AND onu_index = '1/2/1:2'")).name, 'Siti_Aminah', 'cache nama ikut diperbarui');
            const after = (await request(app).get(api('/1/batch/name-candidates'))).body.data;
            assert.equal(after.some((x) => x.onu === '1/2/1:2'), false, 'tidak muncul lagi setelah rename');

            const un = (await request(app).post(api('/1/mapping')).send({ items: [{ onu: '1/2/1:2', customerId: null }] })).body.data;
            assert.equal(un.saved, 1);
            assert.equal((await db.dbGet("SELECT customer_id FROM olt_onus WHERE olt_id = 1 AND onu_index = '1/2/1:2'")).customer_id, null);
            const logs = (await request(app).get(api('/audit?oltId=1&action=mapping.save'))).body.data;
            assert.ok(logs.length >= 2);
        } finally {
            Object.assign(zc.mappingDeps, orig);
            await db.dbRun("UPDATE olt_onus SET customer_id = NULL, mac = NULL, name = 'CUST2' WHERE olt_id = 1 AND onu_index = '1/2/1:2'");
            await db.dbRun('DELETE FROM customers WHERE id = 11');
        }
    });

    it('status live per port: perintah admin lain diproses di sela-sela, bukan menunggu semua port', async () => {
        mock.state.received.length = 0;
        let liveDone = false;
        const lp = zc.liveStatus(1, { retries: 0 }).then(() => { liveDone = true; });
        for (let i = 0; i < 200 && !mock.state.received.some((x) => x.startsWith('show gpon onu state')); i++) await new Promise((r) => setTimeout(r, 5));
        await zc.manager.run(await zc.getOlt(1), ['show clock']);
        assert.equal(liveDone, false, 'detail/aksi admin tidak menunggu 16 port selesai');
        await lp;
        const idx = mock.state.received.indexOf('show clock');
        assert.ok(mock.state.received.slice(idx + 1).some((x) => x.startsWith('show gpon onu state')), 'pembacaan port berlanjut setelahnya');
    });

    it('setelah aksi tulis, port yang terkena dibaca ulang agar status live tidak basi', async () => {
        assert.deepEqual(zc.affectedPons({ pon: 'gpon-olt_1/2/3', onuId: 5 }), ['1/2/3']);
        assert.deepEqual(zc.affectedPons({ items: [{ onu: '1/2/1:1' }, { onu: '1/2/1:2' }, { onu: '1/2/4:9' }] }), ['1/2/1', '1/2/4']);
        await zc.liveStatus(1, { retries: 0 });
        const olt = await zc.getOlt(1);
        const live = (await request(app).get(api('/1/onus'))).body.data;
        assert.equal(live.stats.source, 'live');
        // Simulasikan data live basi: ONU 1/2/1:2 "belum ada" saat dibaca
        const store = zc.getLive(1);
        delete store.phases['1/2/1:2'];
        const r = await zc.refreshLivePons(olt, ['1/2/1']);
        assert.deepEqual(r, ['1/2/1']);
        assert.equal(zc.getLive(1).phases['1/2/1:2'], 'working', 'port dibaca ulang dari OLT');
        assert.equal(zc.getLive(1).pons['1/2/1'].ok, true);
    });

    it('GET audit dengan filter', async () => {
        const res = await request(app).get(api('/audit?oltId=1&status=blocked'));
        assert.ok(res.body.data.length >= 2);
        assert.ok(res.body.data.every((x) => x.status === 'blocked'));
    });
});
