const snmp = require('net-snmp');
const logger = require('../config/logger');
const crypto = require('crypto');
const axios = require('axios');
const hiosoTelnetService = require('./hiosoTelnetService');

/**
 * Tabel "All ONU" halaman web OLT Hioso EPON (onuAllPonOnuList.asp): 22 kolom per ONU.
 * Nilai '--' berarti OLT tidak melaporkan (biasanya ONU offline) dan disimpan sebagai null.
 * SN: ONU EPON diidentifikasi lewat MAC; OLT tidak menyediakan serial number terpisah.
 */
const HIOSO_ONU_FIELDS = 22;
const HIOSO_OFF_REASONS = ['Other', 'TIMEOUT', 'ONU-init', 'OLT-init', 'RejectByBlackList', 'RejectByWhiteList'];

// Rumus jarak disalin dari JavaScript halaman web OLT (perkiraan, satuan meter)
function rttToMeters(rtt) {
    if (!rtt) return null;
    const d = rtt * 1.6393 - 157;
    return Math.round(d > 157 ? d - 157 : 1);
}

// Kolom SNMP OLT Hioso EPON (sysObjectID .25355.4.x / HA7304), index = 1.<pon>.<onu>
const EPON_SNMP_BASE = '1.3.6.1.4.1.25355.3.2.6.';
const EPON_SNMP_COLUMNS = {
    status: '3.2.1.39', name: '3.2.1.37', mac: '3.2.1.11', rtt: '3.2.1.25', fw: '3.2.1.9',
    tx: '14.2.1.4', voltage: '14.2.1.5', bias: '14.2.1.6', temp: '14.2.1.7', rx: '14.2.1.8'
};
const EPON_CORE_COLUMNS = ['status', 'name', 'mac', 'rtt', 'fw'];
const EPON_OPTIC_COLUMNS = ['rx', 'tx', 'temp', 'voltage', 'bias'];
const EPON_PONS = [1, 2, 3, 4];
const EPON_SNMP_MAX_ONU = 64; // fallback brute-force limit
const EPON_SNMP_MAX_PASS = 12;
const EPON_SNMP_RETRY_DELAY_MS = 3000;
const EPON_SNMP_BUDGET_MS = 35 * 1000; // ketat < 60s agar tidak pernah timeout HTTP/Nginx

function formatEponMac(value) {
    if (!value) return null;
    const hex = Buffer.isBuffer(value) && value.length === 6 ? value.toString('hex') : String(value).replace(/[\0:\s-]/g, '');
    return /^[0-9a-f]{12}$/i.test(hex) ? hex.match(/.{2}/g).join(':').toUpperCase() : null;
}

/**
 * Baca tabel ONU lewat SNMP. Agen SNMP OLT ini sering menjawab "tidak ada" untuk baris yang sebenarnya ada,
 * jadi hanya sel yang masih kosong yang dibaca ulang beberapa kali.
 * @param {Function} get async (oids[]) => varbinds[] | null (null = tidak ada jawaban)
 * @param {string[]} knownIds index "1.pon.onu" yang sudah pernah terlihat
 */
async function collectEponCells(get, knownIds = []) {
    const cells = {};
    for (const key of Object.keys(EPON_SNMP_COLUMNS)) cells[key] = {};
    const allIds = [];
    for (const pon of EPON_PONS) for (let onu = 1; onu <= EPON_SNMP_MAX_ONU; onu++) allIds.push(`1.${pon}.${onu}`);

    const started = Date.now();
    const read = async (key, ids) => {
        for (let i = 0; i < ids.length && Date.now() - started < EPON_SNMP_BUDGET_MS; i += 16) {
            const part = ids.slice(i, i + 16);
            const varbinds = await get(part.map(id => `${EPON_SNMP_BASE}${EPON_SNMP_COLUMNS[key]}.${id}`));
            if (varbinds === null) {
                if (key === 'status' && i === 0 && Object.keys(cells.status).length === 0) {
                    throw new Error('SNMP OLT tidak menjawab (periksa SNMP aktif dan community di OLT)');
                }
                continue;
            }
            varbinds.forEach((vb, j) => { if (!snmp.isVarbindError(vb)) cells[key][part[j]] = vb.value; });
        }
    };

    for (let pass = 1; pass <= EPON_SNMP_MAX_PASS && Date.now() - started < EPON_SNMP_BUDGET_MS; pass++) {
        if (pass > 2) await new Promise(resolve => setTimeout(resolve, EPON_SNMP_RETRY_DELAY_MS));
        // Lintasan 1-2 menyisir semua index; sesudahnya hanya yang sudah pernah terlihat
        const wanted = pass <= 2 ? allIds : knownIds.filter(id => allIds.includes(id));
        await read('status', wanted.filter(id => !(id in cells.status)));

        const found = Object.keys(cells.status);
        const online = found.filter(id => String(cells.status[id]) === '1');
        let missing = knownIds.filter(id => allIds.includes(id) && !(id in cells.status)).length;
        for (const key of Object.keys(EPON_SNMP_COLUMNS).filter(k => k !== 'status')) {
            const ids = (EPON_OPTIC_COLUMNS.includes(key) ? online : found).filter(id => !(id in cells[key]));
            if (ids.length) await read(key, ids);
            missing += ids.filter(id => !(id in cells[key])).length;
        }
        if (pass >= 2 && missing === 0) break;
    }
    return cells;
}

const eponIndexId = (index) => {
    const m = String(index || '').match(/^0\/(\d+):(\d+)$/);
    return m ? `1.${m[1]}.${m[2]}` : null;
};

/**
 * Gabungkan hasil SNMP dengan cache sebelumnya.
 * - Waktu/alasan putus hanya ada di web: dipertahankan, dan dihapus bila ONU putus lagi (sudah usang).
 * - ONU yang tidak terbaca SNMP (termasuk ID > 64) tidak dihapus, hanya ditandai stale_since.
 */
function buildEponOnus(cells, cachedRows = [], opts = {}) {
    const pruneMissing = opts && opts.pruneMissing === true;
    const cache = new Map(cachedRows.map(r => [r.onu_index, r]));
    const num = v => {
        const n = parseFloat(String(v === undefined ? '' : v));
        return Number.isFinite(n) ? n.toFixed(2) : null;
    };
    const keepWeb = prev => ({
        last_online: prev.olt_last_online, last_offline: prev.olt_last_offline,
        offline_reason: prev.olt_offline_reason, offline_count: prev.offline_count
    });
    const onus = [];
    const seen = new Set();

    for (const id of Object.keys(cells.status)) {
        const [, pon, onuNo] = id.split('.');
        const index = `0/${pon}:${onuNo}`;
        const cached = cache.get(index);
        const mac = formatEponMac(cells.mac[id]) || (cached && formatEponMac(cached.mac || cached.sn));
        if (!mac) continue; // tanpa MAC tidak bisa dikenali; baris cache (bila ada) dipertahankan di bawah
        seen.add(index);

        // Slot yang sekarang ditempati ONU lain tidak boleh mewarisi data lama
        const prev = cached && formatEponMac(cached.mac || cached.sn) === mac ? cached : null;
        const up = String(cells.status[id]) === '1';
        const wentDown = prev && !up && ['up', 'online'].includes(String(prev.status).toLowerCase());
        const rtt = parseInt(cells.rtt[id], 10);

        const snmpName = cells.name && cells.name[id] ? String(cells.name[id]).replace(/\0/g, '').trim() : '';
        onus.push({
            index,
            onu_id: prev ? prev.onu_id : null,
            name: snmpName || (prev && prev.name ? prev.name : 'Unknown'),
            sn: mac,
            mac,
            status: up ? 'Up' : 'Down',
            fw_version: cells.fw[id] ? String(cells.fw[id]).replace(/\0/g, '') : (prev && prev.fw_version) || null,
            distance_m: rttToMeters(rtt) || (prev && prev.distance_m) || null,
            temperature: up ? num(cells.temp[id]) : null,
            voltage: up ? num(cells.voltage[id]) : null,
            bias_current: up ? num(cells.bias[id]) : null,
            tx_power: (up && num(cells.tx[id])) || 'N/A',
            rx_power: (up && num(cells.rx[id])) || 'N/A',
            ...(prev && !wentDown ? keepWeb(prev) : {})
        });
    }

    if (!pruneMissing) {
        for (const row of cachedRows) {
            if (seen.has(row.onu_index) || !eponIndexId(row.onu_index)) continue;
            onus.push({
                index: row.onu_index, onu_id: row.onu_id, name: row.name, sn: row.sn, mac: row.mac, status: row.status,
                fw_version: row.fw_version, distance_m: row.distance_m, temperature: row.temperature,
                voltage: row.voltage, bias_current: row.bias_current, tx_power: row.tx_power, rx_power: row.rx_power,
                ...keepWeb(row),
                stale_since: row.stale_since || (row.last_updated ? `${String(row.last_updated).replace(' ', 'T')}Z` : new Date().toISOString())
            });
        }
    }
    return onus;
}

const eponInFlight = new Map(); // satu pembacaan per OLT pada satu waktu

function parseHiosoOnuTable(html) {
    const match = String(html).match(/var\s+onutable\s*=\s*new\s+Array\(([\s\S]*?)\);/);
    if (!match) return null;
    const items = Array.from(match[1].matchAll(/'([^']*)'/g), m => m[1].trim());
    if (items.length % HIOSO_ONU_FIELDS !== 0) {
        // Firmware dengan susunan kolom lain: batalkan agar cache tidak ditimpa data yang bergeser
        throw new Error(`Format tabel ONU tidak dikenali (${items.length} kolom, bukan kelipatan ${HIOSO_ONU_FIELDS})`);
    }

    const text = v => (v && v !== '--' ? v : null);
    const int = v => (/^\d+$/.test(v) ? parseInt(v, 10) : null);
    const onus = [];

    for (let i = 0; i < items.length; i += HIOSO_ONU_FIELDS) {
        const f = items.slice(i, i + HIOSO_ONU_FIELDS);
        if (!f[0]) continue;
        const up = f[3] === 'Up';
        const mac = f[2].toUpperCase();
        const rtt = int(f[10]);

        const distance = rttToMeters(rtt);

        let reason = null;
        if (!up && f[21] === '1') {
            reason = 'Dying_gasp';
        } else if (text(f[17])) {
            reason = f[21] === '1' ? 'Dying_gasp' : (HIOSO_OFF_REASONS[Number(f[18])] || text(f[18]));
        }

        const isPowerDown = !up && f[21] === '1';
        const isLosDown = !up && f[21] !== '1';

        onus.push({
            index: f[0],
            onu_id: (i / HIOSO_ONU_FIELDS) + 1, // Row index for Web API reboot fallback
            name: f[1] === 'NA' ? 'Unknown' : f[1],
            sn: mac, // dipertahankan: kunci pencocokan pelanggan yang sudah ada
            mac,
            status: up ? 'Up' : 'Down',
            fw_version: text(f[4]),
            distance_m: distance,
            temperature: text(f[11]),
            voltage: text(f[12]),
            bias_current: text(f[13]),
            tx_power: f[14],
            rx_power: f[15],
            last_online: text(f[16]),   // jam internal OLT
            last_offline: text(f[17]),  // jam internal OLT
            offline_reason: isLosDown ? (reason || 'LOS') : reason,
            uptime: f[19],
            offline_count: int(f[20]),
            // PwrDown (f[21]=1) = Dying_gasp (adaptor/listrik); Down tanpa Dying_gasp = LOS / indikasi FO Cut
            down_reason: isPowerDown ? 'power_down' : (isLosDown ? 'los' : null),
            down_evidence: isPowerDown
                ? 'OLT melaporkan PwrDown (Dying_gasp / adaptor mati)'
                : (isLosDown ? 'OLT melaporkan Down tanpa Dying_gasp (indikasi LOS / FO Cut)' : null)
        });
    }
    return onus;
}

// GoAhead di OLT Hioso membatasi sesi web. Saat penuh, jeda dulu agar tidak terus memukul OLT.
const WEB_BUSY_PAUSE_MS = 30 * 60 * 1000;
const webBusyUntil = new Map(); // "ip:port" -> timestamp

function webBusyError(until) {
    const jam = new Date(until).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Jakarta' }).replace('.', ':');
    return new Error(`Sesi web OLT penuh ("Too many connection"). Billing berhenti mencoba OLT ini sampai ${jam} WIB. Tutup halaman web OLT yang terbuka.`);
}

const isWebBusyPage = (body) => /too many connection/i.test(String(body || ''));

// Cache counter trafik port terakhir per IP OLT untuk menghitung rate Mbps antar polling
const lastOltPortCounters = new Map();

function snmpCounterToBigInt(v) {
    if (v === undefined || v === null) return null;
    if (Buffer.isBuffer(v)) {
        if (v.length === 0) return 0n;
        return BigInt('0x' + v.toString('hex'));
    }
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? BigInt(Math.floor(n)) : null;
}

class HiosoSnmpService {
    constructor() {
        // Expanded OID Map for different chipsets / brands
        this.oidSets = {
            hioso: {
                enterpriseId: '34501',
                onuName: "1.3.6.1.4.1.34501.1.4.1.1.1.2",
                onuStatus: "1.3.6.1.4.1.34501.1.4.1.1.1.3",
                onuTxPower: "1.3.6.1.4.1.34501.1.4.1.1.1.4",
                onuRxPower: "1.3.6.1.4.1.34501.1.4.1.1.1.5",
                onuRxPowerAtOnu: "1.3.6.1.4.1.34501.1.4.1.1.1.28",
                onuSn: "1.3.6.1.4.1.34501.1.4.1.1.1.24",
                onuReboot: "1.3.6.1.4.1.34501.1.4.1.1.1.25",
                divider: 10
            },
            vsol: {
                enterpriseId: '25355',
                onuName: "1.3.6.1.4.1.25355.3.2.1.2.1.1.2",
                onuStatus: "1.3.6.1.4.1.25355.3.2.1.2.1.1.3",
                onuTxPower: "1.3.6.1.4.1.25355.3.2.1.2.1.5.1.1.3",
                onuRxPower: "1.3.6.1.4.1.25355.3.2.1.2.1.5.1.1.4",
                onuSn: "1.3.6.1.4.1.25355.3.2.1.2.1.1.16",
                onuReboot: "1.3.6.1.4.1.25355.3.2.1.2.1.1.13",
                divider: 100
            },
            hioso_c: {
                onuName: '1.3.6.1.4.1.25355.3.2.6.3.2.1.37',
                onuStatus: '1.3.6.1.4.1.25355.3.2.6.3.2.1.39',
                onuTxPower: '1.3.6.1.4.1.25355.3.2.6.14.2.1.4',
                onuRxPower: '1.3.6.1.4.1.25355.3.2.6.14.2.1.8',
                onuMac: '1.3.6.1.4.1.25355.3.2.6.3.2.1.11',
                divider: 1
            },
            hioso_gpon: {
                onuName: '1.3.6.1.4.1.25355.3.3.1.1.1.2',
                onuStatus: '1.3.6.1.4.1.25355.3.3.1.1.1.11',
                onuTxPower: '1.3.6.1.4.1.25355.3.3.1.1.4.1.2',
                onuRxPower: '1.3.6.1.4.1.25355.3.3.1.1.4.1.1',
                onuMac: '1.3.6.1.4.1.25355.3.3.1.1.1.5',
                divider: 100
            },
            zte: {
                enterpriseId: '3902',
                onuName: '1.3.6.1.4.1.3902.1012.3.28.1.1.2',
                onuSn: '1.3.6.1.4.1.3902.1012.3.28.1.1.5',
                onuStatus: '1.3.6.1.4.1.3902.1012.3.28.2.1.4',
                onuTxPower: '1.3.6.1.4.1.3902.1012.3.50.12.1.1.9',
                onuRxPower: '1.3.6.1.4.1.3902.1012.3.50.12.1.1.10',
                divider: 'zte'
            },
            huawei: {
                enterpriseId: '2011',
                onuName: '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.9',
                onuStatus: '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.10',
                onuTxPower: '1.3.6.1.4.1.2011.6.128.1.1.2.51.1.3',
                onuRxPower: '1.3.6.1.4.1.2011.6.128.1.1.2.51.1.4',
                onuSn: '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.3',
                divider: 100
            },
            hsgq_gpon: {
                onuName: '1.3.6.1.4.1.55047.1.3.2.1.2.1.5',
                onuStatus: '1.3.6.1.4.1.55047.1.3.2.1.2.1.13',
                onuTxPower: '1.3.6.1.4.1.55047.1.3.2.1.2.1.19',
                onuRxPower: '1.3.6.1.4.1.55047.1.3.2.1.2.1.20',
                onuSn: '1.3.6.1.4.1.55047.1.3.2.1.2.1.2',
                divider: 100
            },
            cdata: {
                enterpriseId: '3320',
                onuName: "1.3.6.1.4.1.3320.101.10.1.1.2",
                onuStatus: "1.3.6.1.4.1.3320.101.10.1.1.26",
                onuTxPower: "1.3.6.1.4.1.3320.101.10.5.1.5",
                onuRxPower: "1.3.6.1.4.1.3320.101.10.5.1.6",
                onuSn: "1.3.6.1.4.1.3320.101.10.1.1.4",
                onuReboot: "1.3.6.1.4.1.3320.101.10.1.1.29",
                divider: 10
            },
            hsgq: {
                enterpriseId: '44479',
                onuName: "1.3.6.1.4.1.44479.1.1.2.1.1.2",
                onuStatus: "1.3.6.1.4.1.44479.1.1.2.1.1.3",
                onuTxPower: "1.3.6.1.4.1.44479.1.1.2.1.1.4",
                onuRxPower: "1.3.6.1.4.1.44479.1.1.2.1.1.5",
                onuRxPowerAtOnu: "1.3.6.1.4.1.44479.1.1.2.1.1.28",
                onuSn: "1.3.6.1.4.1.44479.1.1.2.1.1.24",
                onuReboot: "1.3.6.1.4.1.44479.1.1.2.1.1.25",
                divider: 10
            }
        };
    }

    /**
     * Detect which OID set to use by checking the OLT's Enterprise ID
     * @param {Object} session 
     */
    async detectOidSet(session) {
        return new Promise((resolve) => {
            const sysObjectId = "1.3.6.1.2.1.1.2.0";
            session.get([sysObjectId], (err, vbs) => {
                if (err || !vbs || !vbs[0]) {
                    logger.warn(`[SNMP-DETECTION] Could not detect sysObjectId for ${session.target}: ${err ? err.message : 'No value'}. Using default Hioso set.`);
                    return resolve({ ...this.oidSets.hioso, model: 'unknown' });
                }
                const oid = vbs[0].value.toString();
                logger.info(`[SNMP-DETECTION] Detected sysObjectId: ${oid}`);
                
                let result = { ...this.oidSets.hioso, model: oid };
                
                if (oid.includes('.34501.')) result = this.oidSets.hioso;
                else if (oid.includes('.25355.3.3')) result = this.oidSets.hioso_gpon;
                else if (oid.includes('.25355.')) result = this.oidSets.vsol;
                else if (oid.includes('.3320.')) result = this.oidSets.cdata;
                else if (oid.includes('.44479.')) result = this.oidSets.hsgq;
                else if (oid.includes('.3902.')) result = this.oidSets.zte;
                else if (oid.includes('.2011.')) result = this.oidSets.huawei;
                else if (oid.includes('.55047.')) result = this.oidSets.hsgq_gpon;
                else if (oid.includes('.34592.')) result = this.oidSets.hsgq;
                
                resolve({ ...result, model: oid });
            });
        });
    }

    /**
     * Fetch all ONU data from a Hioso/V-Sol/C-Data OLT
     * Falls back to Web API for OLTs with limited SNMP (e.g. HA7304)
     * @param {Object} olt 
     */
    /**
     * OLT Hioso EPON (HA7304 / HA7302): sync cepat hanya lewat SNMP (~10-20 detik, tanpa menyentuh web).
     * 1. Walk kolom inti (status, name, mac, rtt, fw) via SNMP subtree (< 1 detik untuk 100+ ONU).
     * 2. Ambil metrik optik (rx, tx, temp, voltage, bias) secara batch gabungan per ONU online.
     */
    async fetchOnusViaHiosoEponSnmp(olt) {
        const key = `${olt.ip_address}:${olt.snmp_port || 161}`;
        if (eponInFlight.has(key)) return eponInFlight.get(key);

        const job = (async () => {
            const started = Date.now();
            const cached = olt.id ? await require('./oltService').getOnuCache(olt.id) : [];
            const session = snmp.createSession(olt.ip_address, olt.snmp_community || 'public', {
                port: olt.snmp_port || 161, timeout: 4000, retries: 1, version: snmp.Version2c
            });

            const walkCol = (colKey) => new Promise((resolve) => {
                const baseOid = `${EPON_SNMP_BASE}${EPON_SNMP_COLUMNS[colKey]}`;
                const out = {};
                let hadError = false;
                session.subtree(baseOid, 20, (vbs) => {
                    for (const vb of vbs) {
                        if (!snmp.isVarbindError(vb) && vb.oid.startsWith(baseOid + '.')) {
                            out[vb.oid.slice(baseOid.length + 1)] = vb.value;
                        }
                    }
                }, (err) => {
                    if (err) hadError = true;
                    resolve({ out, ok: !hadError });
                });
            });

            const getBatch = (oids) => new Promise((resolve) => {
                session.get(oids, (err, vbs) => resolve(err ? null : vbs));
            });

            try {
                const cells = {};
                for (const k of Object.keys(EPON_SNMP_COLUMNS)) cells[k] = {};

                // 1. Walk kolom inti (status, name, mac, rtt, fw)
                let statusWalk = await walkCol('status');
                cells.status = statusWalk.out;
                if (Object.keys(cells.status).length === 0) {
                    // Coba ulang 1x bila agen SNMP sempat sibuk
                    await new Promise((r) => setTimeout(r, 1500));
                    statusWalk = await walkCol('status');
                    cells.status = statusWalk.out;
                }
                if (Object.keys(cells.status).length === 0) {
                    throw new Error('SNMP OLT tidak mengembalikan data ONU (periksa SNMP v2c aktif & community di OLT)');
                }

                for (const colKey of EPON_CORE_COLUMNS.filter((k) => k !== 'status')) {
                    const colWalk = await walkCol(colKey);
                    cells[colKey] = colWalk.out;
                }

                // 2. Ambil metrik optik untuk ONU yang online secara batch gabungan (5 ONU x 3 OID prioritas dulu, lalu voltage/bias)
                const onlineIds = Object.keys(cells.status).filter((id) => String(cells.status[id]) === '1');
                const readOpticalGroup = async (keys, batchSize) => {
                    for (let pass = 1; pass <= 2 && Date.now() - started < EPON_SNMP_BUDGET_MS; pass++) {
                        const missing = onlineIds.filter((id) => keys.some((k) => !(id in cells[k])));
                        if (!missing.length) break;
                        if (pass > 1) await new Promise((r) => setTimeout(r, 800));
                        for (let i = 0; i < missing.length && Date.now() - started < EPON_SNMP_BUDGET_MS; i += batchSize) {
                            const chunk = missing.slice(i, i + batchSize);
                            const oids = [];
                            for (const id of chunk) {
                                for (const k of keys) oids.push(`${EPON_SNMP_BASE}${EPON_SNMP_COLUMNS[k]}.${id}`);
                            }
                            const vbs = await getBatch(oids);
                            if (!vbs) continue;
                            for (let j = 0; j < chunk.length; j++) {
                                const id = chunk[j];
                                for (let m = 0; m < keys.length; m++) {
                                    const vb = vbs[j * keys.length + m];
                                    if (vb && !snmp.isVarbindError(vb)) cells[keys[m]][id] = vb.value;
                                }
                            }
                        }
                    }
                };

                await readOpticalGroup(['rx', 'tx', 'temp'], 5);
                if (Date.now() - started < EPON_SNMP_BUDGET_MS - 3000) {
                    await readOpticalGroup(['voltage', 'bias'], 6);
                }

                // Karena subtree walk membaca 100% ONU terdaftar di OLT, buang ONU lama yang sudah dihapus di OLT
                const onus = buildEponOnus(cells, cached, { pruneMissing: statusWalk.ok });

                // Perkaya penyebab offline (PwrDown / Dying_gasp vs Down / LOS) & Last-offtime:
                // HiOSO SNMP (.3.2.1.39) & Telnet CLI tidak membedakan PwrDown vs Down,
                // hanya halaman onuAllPonOnuList.asp (f[21]=1) yang melaporkan Dying_gasp.
                // Cukup 1 request ringan (Connection: close) HANYA bila ada ONU offline; fallback ke Telnet bila web sibuk.
                const hasOffline = onus.some((o) => !['up', 'online'].includes(String(o.status || '').toLowerCase()) && !o.stale_since);
                let webEnriched = false;
                if (hasOffline) {
                    const webRes = await this.enrichOfflineOnusViaHiosoWeb(olt, onus);
                    webEnriched = webRes.ok;
                }
                if (hasOffline && !webEnriched) {
                    const telnetBudgetMs = Math.min(12000, Math.max(5000, 48000 - (Date.now() - started)));
                    try {
                        await hiosoTelnetService.enrichOfflineOnus(olt, onus, { budgetMs: telnetBudgetMs });
                    } catch (telnetErr) {
                        logger.warn(`[HIOSO] Telnet enrichment dilewati untuk ${olt.ip_address}: ${telnetErr.message}`);
                    }
                }
                const elapsedSec = ((Date.now() - started) / 1000).toFixed(1);
                const withRx = onus.filter((o) => o.rx_power && o.rx_power !== 'N/A').length;
                const withLastOff = onus.filter((o) => !!o.last_offline).length;
                const pwrDownCnt = onus.filter((o) => o.down_reason === 'power_down').length;
                const losCnt = onus.filter((o) => o.down_reason === 'los').length;
                logger.info(`[HIOSO] SNMP sync ${olt.ip_address} selesai dalam ${elapsedSec}s: ${onus.length} ONU (${withRx} RX, ${withLastOff} Last-offtime, ${pwrDownCnt} PwrDown, ${losCnt} LOS/Down)`);
                return onus;
            } finally {
                try { session.close(); } catch (e) {}
            }
        })().finally(() => eponInFlight.delete(key));
        eponInFlight.set(key, job);
        return job;
    }

    async fetchAllOnus(olt) {
        const brand = olt.brand ? olt.brand.toLowerCase() : '';
        if (brand === 'zte') {
            logger.info(`[HIOSO] ZTE brand OLT detected, bypassing SNMP walk and jumping directly to Telnet sync...`);
            const zteService = require('./zteService');
            return await zteService.fetchAllOnus(olt);
        }

        let session = null;
        let webAttempted = false;
        const viaWeb = () => { webAttempted = true; return this.fetchOnusViaWeb(olt); };
        try {
            // 1. Single session for both detection and walks
            const options = { 
                port: olt.snmp_port || 161, 
                version: snmp.Version2c,
                timeout: 3000, // Shorter timeout for initial check
                retries: brand === 'hioso' ? 2 : 0
            };
            session = snmp.createSession(olt.ip_address, olt.snmp_community || 'public', options);
            
            const oidInfo = await this.detectOidSet(session);
            
            // Close initial short-timeout session
            try { session.close(); } catch(e) {}

            // HSGQ EPON/GPON (.50224.x atau brand hsgq): langsung pakai HSGQ REST API (/onutable ~0.5s)
            if (oidInfo.model.includes('.50224.') || brand === 'hsgq') {
                logger.info(`[HSGQ] Terdeteksi OLT HSGQ (${oidInfo.model}) pada ${olt.ip_address}, menjalankan sinkronisasi /onutable...`);
                return await this.fetchOnusViaHsgqWeb(olt);
            }

            // HA7304 / HA7302 / HA7302CST / Hioso EPON (.25355.4.x atau brand hioso non-GPON, termasuk yang sysObjectID .8072 Net-SNMP):
            // langsung pakai SNMP EPON cepat (.25355.3.2.6.*)
            if (oidInfo.model.includes('.25355.4.') || (brand === 'hioso' && !oidInfo.model.includes('.25355.3.3') && !oidInfo.model.includes('.50224.') && oidInfo.model !== 'unknown')) {
                return await this.fetchOnusViaHiosoEponSnmp(olt);
            }
            if (brand === 'hioso' && oidInfo.model === 'unknown') {
                throw new Error('SNMP OLT tidak menjawab (periksa SNMP aktif dan community di OLT)');
            }

            // 2. Try SNMP First using a fresh resilient session (5s timeout, 2 retries)
            const onusSnmp = await this.fetchOnusViaSnmp(olt, oidInfo, null);
            if (onusSnmp && onusSnmp.length > 0) {
                return onusSnmp;
            }

            // 3. Brand specific Fallbacks
            if (brand === 'hsgq') {
                logger.info(`[HIOSO] SNMP sync failed for HSGQ, attempting Web API...`);
                return await this.fetchOnusViaHsgqWeb(olt);
            } else if (brand === 'zte') {
                logger.info(`[SNMP-SYNC] SNMP sync failed for ZTE, attempting Telnet fallback...`);
                const zteService = require('./zteService');
                return await zteService.fetchAllOnus(olt);
            }

            // Hioso tidak pernah jatuh ke web secara otomatis; web hanya lewat tombol "Ambil dari Web"
            if (brand === 'hioso') throw new Error('SNMP OLT tidak mengembalikan data ONU');

            // 4. Fallback to Web API
            logger.info(`[HIOSO] SNMP sync returned 0 results, attempting Web API fallback...`);
            return await viaWeb();
        } catch (err) {
            // webAttempted: web sudah dicoba, jangan memukul OLT dua kali
            if (webAttempted || brand === 'hioso') {
                if (session) { try { session.close(); } catch (e) {} }
                throw err;
            }
            logger.info(`[HIOSO] SNMP check failed (${err.message}), trying Web API fallback...`);
            if (session) { try { session.close(); } catch (e) {} }
            return await this.fetchOnusViaWeb(olt);
        }
    }

    async fetchOnusViaSnmp(olt, existingOidSet = null, existingSession = null) {
        return new Promise(async (resolve, reject) => {
            const session = existingSession || snmp.createSession(olt.ip_address, olt.snmp_community || 'public', {
                port: olt.snmp_port || 161,
                retries: 2,
                timeout: 5000,
                version: snmp.Version2c
            });
            const onus = {};

            try {
                const currentOids = existingOidSet || await this.detectOidSet(session);
                
                const parseSignal = (val) => {
                    let num = parseFloat(val);
                    if (isNaN(num) || num === 0 || num === 65535 || num === -65535) return "0.00";
                    if (currentOids.divider === 'zte') return ((num - 15000) / 500).toFixed(2);
                    const div = currentOids.divider || 1;
                    if (Math.abs(num) > 500 && div === 1) return (num / 100).toFixed(2);
                    return (num / div).toFixed(2);
                };

                const formatMac = (val) => {
                    if (!val) return '';
                    if (Buffer.isBuffer(val)) {
                        if (val.length === 6) return Array.from(val).map(b => b.toString(16).padStart(2, '0')).join(':').toUpperCase();
                        const s = val.toString().trim();
                        if (/^[0-9A-Fa-f]{12}$/.test(s)) return s.match(/.{2}/g).join(':').toUpperCase();
                        return s.toUpperCase();
                    }
                    return val.toString().trim().toUpperCase();
                };

                const walk = (oid, name, callback) => {
                    return new Promise((res) => {
                        session.walk(oid, 20, (varbinds) => {
                            for (let i = 0; i < varbinds.length; i++) {
                                if (snmp.isVarbindError(varbinds[i])) continue;
                                callback(varbinds[i]);
                            }
                        }, (err) => {
                            res();
                        });
                    });
                };

                const extractIndex = (vbOid, baseOid) => {
                    if (vbOid.startsWith(baseOid)) {
                        return vbOid.substring(baseOid.length).replace(/^\./, '');
                    }
                    return vbOid.split('.').slice(-1)[0];
                };

                const taskConfigs = [
                    { oid: currentOids.onuName, name: 'ONU Name', cb: (vb) => {
                        const index = extractIndex(vb.oid, currentOids.onuName);
                        if (!onus[index]) onus[index] = { index, onu_id: index }; 
                        onus[index].name = vb.value.toString().replace(/[^\x20-\x7E]/g, '').trim();
                    }},
                    { oid: currentOids.onuStatus, name: 'ONU Status', cb: (vb) => {
                        const index = extractIndex(vb.oid, currentOids.onuStatus);
                        if (!onus[index]) onus[index] = { index, onu_id: index };
                        const v = parseInt(vb.value);
                        // Multi-brand status mapping
                        if (currentOids.enterpriseId === '3902') onus[index].status = (v === 3) ? 'Up' : 'Down'; // ZTE
                        else if (currentOids.enterpriseId === '2011') onus[index].status = (v === 1) ? 'Up' : 'Down'; // Huawei
                        else onus[index].status = (v === 1 || v === 3 || v === 4) ? 'Up' : 'Down'; // Generic/Hioso
                    }},
                    { oid: currentOids.onuRxPower, name: 'Rx Power', cb: (vb) => {
                        let index = extractIndex(vb.oid, currentOids.onuRxPower);
                        if (currentOids.enterpriseId === '3902' && index.endsWith('.1')) {
                            index = index.slice(0, -2);
                        }
                        if (!onus[index]) onus[index] = { index, onu_id: index }; 
                        if (onus[index].rx_power && onus[index].rx_power !== '--' && onus[index].rx_power !== '0.00') return;
                        onus[index].rx_power = parseSignal(vb.value);
                    }},
                    { oid: currentOids.onuRxPowerAtOnu, name: 'Rx Power (At ONU)', cb: (vb) => {
                        if (!vb || !vb.oid) return;
                        const index = extractIndex(vb.oid, currentOids.onuRxPowerAtOnu);
                        if (!onus[index]) onus[index] = { index, onu_id: index };
                        const sig = parseSignal(vb.value);
                        if (sig !== '0.00') onus[index].rx_power = sig;
                    }},
                    { oid: currentOids.onuTxPower, name: 'Tx Power', cb: (vb) => {
                        let index = extractIndex(vb.oid, currentOids.onuTxPower);
                        if (currentOids.enterpriseId === '3902' && index.endsWith('.1')) {
                            index = index.slice(0, -2);
                        }
                        if (!onus[index]) onus[index] = { index, onu_id: index };
                        onus[index].tx_power = parseSignal(vb.value);
                    }},
                    { oid: currentOids.onuSn, name: 'Serial Number', cb: (vb) => {
                        const index = extractIndex(vb.oid, currentOids.onuSn);
                        if (!onus[index]) onus[index] = { index, onu_id: index };
                        onus[index].sn = vb.value.toString().trim();
                    }},
                    { oid: currentOids.onuMac, name: 'MAC Address', cb: (vb) => {
                        const index = extractIndex(vb.oid, currentOids.onuMac);
                        if (!onus[index]) onus[index] = { index, onu_id: index };
                        onus[index].mac = formatMac(vb.value);
                    }}
                ].filter(t => t.oid); // Only walk if OID exists for this brand

                // Run all walks sequentially for ZTE to prevent packet drop/congestion, others in parallel
                if (currentOids.enterpriseId === '3902') {
                    for (const task of taskConfigs) {
                        await walk(task.oid, task.name, task.cb);
                    }
                } else {
                    await Promise.all(taskConfigs.map(task => walk(task.oid, task.name, task.cb)));
                }

                session.close();
                resolve(Object.values(onus).filter(o => o.name || o.sn || o.mac));
            } catch (err) {
                session.close();
                reject(err);
            }
        });
    }

    /**
     * Perkaya ONU offline HiOSO EPON dengan penyebab akurat (PwrDown / Dying_gasp vs Down / LOS)
     * & Last-offtime menggunakan 1 HTTP GET ringan ke onuAllPonOnuList.asp (Connection: close).
     * Aman terhadap "Too many connection": hanya dipanggil bila ada ONU offline & otomatis jeda 30 menit bila web sibuk.
     */
    async enrichOfflineOnusViaHiosoWeb(olt, onus) {
        const busyKey = `${olt.ip_address}:${olt.web_port || 80}`;
        const pausedUntil = webBusyUntil.get(busyKey);
        if (pausedUntil && pausedUntil > Date.now()) {
            return { ok: false, reason: 'busy_paused' };
        }
        try {
            const baseUrl = `http://${olt.ip_address}:${olt.web_port || 80}`;
            const auth = {
                username: olt.username || 'admin',
                password: olt.password || 'admin'
            };
            const reqOpts = {
                auth,
                timeout: 6000,
                headers: { Referer: `${baseUrl}/`, Connection: 'close' }
            };
            let res;
            try {
                res = await axios.get(`${baseUrl}/onuAllPonOnuList.asp`, reqOpts);
            } catch (err) {
                if (!err.response || err.response.status !== 401) throw err;
                res = await axios.get(`${baseUrl}/onuAllPonOnuList.asp`, reqOpts);
            }
            if (isWebBusyPage(res.data)) {
                webBusyUntil.set(busyKey, Date.now() + WEB_BUSY_PAUSE_MS);
                return { ok: false, reason: 'too_many_connection' };
            }
            if (res.status !== 200) return { ok: false, reason: `http_${res.status}` };
            const webOnus = parseHiosoOnuTable(res.data);
            if (!webOnus || !webOnus.length) return { ok: false, reason: 'empty_table' };

            const byIdx = new Map(webOnus.map((w) => [String(w.index), w]));
            let enriched = 0;
            for (const onu of onus) {
                const isUp = ['up', 'online'].includes(String(onu.status || '').toLowerCase());
                if (isUp || onu.stale_since) continue;
                const w = byIdx.get(String(onu.index));
                if (!w) continue;
                if (w.last_online) onu.last_online = w.last_online;
                if (w.last_offline) onu.last_offline = w.last_offline;
                if (w.offline_reason) onu.offline_reason = w.offline_reason;
                if (w.offline_count != null) onu.offline_count = w.offline_count;
                if (w.uptime) onu.uptime = w.uptime;
                if (w.down_reason) onu.down_reason = w.down_reason;
                if (w.down_evidence) onu.down_evidence = w.down_evidence;
                enriched++;
            }
            return { ok: true, enriched };
        } catch (err) {
            if (err.response && isWebBusyPage(err.response.data)) {
                webBusyUntil.set(busyKey, Date.now() + WEB_BUSY_PAUSE_MS);
            }
            logger.debug(`[HIOSO-WEB-ENRICH] ${olt.ip_address} dilewati (${err.message}), fallback ke Telnet`);
            return { ok: false, reason: err.message };
        }
    }

    /**
     * Web API / Scraping implementation for Hioso HA7304
     */
    async fetchOnusViaWeb(olt) {
        const busyKey = `${olt.ip_address}:${olt.web_port || 80}`;
        const pausedUntil = webBusyUntil.get(busyKey);
        if (pausedUntil && pausedUntil > Date.now()) throw webBusyError(pausedUntil);

        try {
            const axios = require('axios');
            const auth = { 
                username: olt.username || 'admin', 
                password: olt.password || 'admin' 
            };
            // Ensure IP address is correct
            const baseUrl = `http://${olt.ip_address}:${olt.web_port || 80}`;
            
            logger.info(`[HIOSO] Scraping Web UI for ${olt.ip_address} (HA7304 fallback)...`);
            
            const getList = () => axios.get(`${baseUrl}/onuAllPonOnuList.asp`, {
                auth,
                timeout: 20000,
                headers: { 'Referer': `${baseUrl}/` }
            });
            let res;
            try {
                res = await getList();
            } catch (err) {
                // GoAhead OLT ini kerap menolak (401) permintaan pertama sesi baru walau password benar
                if (!err.response || err.response.status !== 401) throw err;
                res = await getList();
            }

            if (isWebBusyPage(res.data)) {
                const err = new Error('Too many connection');
                err.response = { data: res.data };
                throw err;
            }

            if (res.status !== 200) {
                throw new Error(`Web UI returned status ${res.status}`);
            }

            const onus = parseHiosoOnuTable(res.data);
            if (onus === null) {
                logger.warn(`[HIOSO] onutable array not found in Web UI for ${olt.ip_address}`);
                return [];
            }

            logger.info(`[HIOSO] Web Sync complete. Found ${onus.length} ONUs.`);
            return onus;

        } catch (err) {
            if (err.response && isWebBusyPage(err.response.data)) {
                const until = Date.now() + WEB_BUSY_PAUSE_MS;
                webBusyUntil.set(busyKey, until);
                err = webBusyError(until);
            }
            logger.error(`[HIOSO] Web API fallback failed for ${olt.ip_address}: ${err.message}`);
            throw err;
        }
    }

    /**
     * Reboot ONU via SNMP (Preferred) or Web API (Fallback)
     * @param {Object} olt { ip_address, web_port, snmp_community, username, password }
     * @param {string|number} onuId Numeric ID (e.g. 1025 or 1)
     * @param {string} onuIndex Display Index (e.g. 0/4:1)
     */
    async rebootOnu(olt, onuId, onuIndex) {
        // Use onuId (numeric) for all technical operations if available
        const techIndex = onuId || onuIndex;
        const brand = olt.brand ? olt.brand.toLowerCase() : '';

        // 0. Untuk HSGQ: langsung pakai HSGQ REST API
        if (brand === 'hsgq' && onuIndex) {
            return await this.rebootOnuHsgqWeb(olt, onuIndex);
        }

        // 0b. Untuk HiOSO EPON: utamakan Telnet CLI (bebas "Too many connection" & tidak butuh SNMP write)
        if (brand === 'hioso' && onuIndex) {
            const telnetRes = await hiosoTelnetService.rebootOnu(olt, onuIndex);
            if (telnetRes.success) return true;
            logger.warn(`[HIOSO] Telnet reboot gagal untuk ${onuIndex} (${telnetRes.error}), lanjut fallback...`);
        }

        // 1. Try SNMP First
        try {
            logger.info(`[HIOSO] Attempting ONU reboot via SNMP: ${techIndex} on ${olt.ip_address}`);
            const result = await this.rebootOnuSnmp(olt, techIndex);
            if (result) {
                logger.info(`[HIOSO] Reboot via SNMP successful for ${techIndex}`);
                return true;
            }
        } catch (err) {
            logger.warn(`[HIOSO] SNMP reboot failed for ${techIndex}: ${err.message}. Trying Web API...`);
        }

        // 2. Brand specific Fallback to Web API
        try {
            if (olt.brand && olt.brand.toLowerCase() === 'hsgq') {
                return await this.rebootOnuHsgqWeb(olt, techIndex);
            }
            
            // Default Hioso Fallback
            const auth = { 
                username: olt.username || 'admin', 
                password: olt.password || 'admin' 
            };
            const baseUrl = `http://${olt.ip_address}:${olt.web_port || 80}`;

            logger.info(`[HIOSO] Sending reboot command via Web API (POST) to ONU ${techIndex} on OLT ${olt.ip_address}`);

            // Many V-Sol/Hioso actually prefer POST for goform
            const params = new URLSearchParams();
            params.append('index', techIndex);

            const res = await axios.post(`${baseUrl}/goform/formOnuReboot`, params, {
                auth,
                timeout: 10000,
                headers: {
                    'Referer': `${baseUrl}/onuAllPonOnuList.asp`,
                    'Content-Type': 'application/x-www-form-urlencoded'
                }
            });

            if (res.status === 200) {
                logger.info(`[HIOSO] Web Reboot command sent successfully to ${techIndex}`);
                return true;
            } else {
                logger.error(`[HIOSO] Web Reboot failed for ${techIndex}, OLT status: ${res.status}`);
                return false;
            }
        } catch (err) {
            logger.error(`[HIOSO] Full Reboot Failure for ${techIndex}: ${err.message}`);
            return false;
        }
    }

    /**
     * Internal helper for SNMP SET reboot
     */
    async rebootOnuSnmp(olt, onuIndex) {
        return new Promise(async (resolve, reject) => {
            const session = snmp.createSession(olt.ip_address, olt.snmp_community || 'public', {
                port: olt.snmp_port || 161,
                version: snmp.Version2c,
                timeout: 5000,
                retries: 1
            });

            try {
                const oidInfo = await this.detectOidSet(session);
                const rebootOid = `${oidInfo.onuReboot}.${onuIndex}`;
                
                const varbinds = [
                    {
                        oid: rebootOid,
                        type: snmp.ObjectType.Integer,
                        value: 1
                    }
                ];

                session.set(varbinds, (error, varbinds) => {
                    session.close();
                    if (error) {
                        reject(error);
                    } else {
                        resolve(true);
                    }
                });
            } catch (err) {
                if (session) { try { session.close(); } catch (e) {} }
                reject(err);
            }
        });
    }
    /**
     * Web API Scraper for HSGQ XE08ID (JSON based)
     */
    async fetchOnusViaHsgqWeb(olt) {
        try {
            const baseUrl = `http://${olt.ip_address}:${olt.web_port || 80}`;
            
            // 1. Login
            const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
            const base64 = (s) => Buffer.from(s).toString('base64');
            const username = olt.username || "root";
            
            const loginPayload = {
                method: "set",
                param: {
                    name: username,
                    key: md5(username + ":" + olt.password),
                    value: base64(olt.password),
                    captcha_v: "",
                    captcha_f: ""
                }
            };

            logger.info(`[HSGQ-WEB] Logging in to ${baseUrl} with user: ${username}...`);
            const loginRes = await axios.post(`${baseUrl}/userlogin?form=login`, loginPayload, {
                timeout: 10000,
                headers: {
                    'Content-Type': 'application/json;charset=UTF-8',
                    'Accept': 'application/json, text/plain, */*',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
                    'Referer': `${baseUrl}/`
                }
            });

            // The token is not in the body but usually in a cookie or sessionStorage.
            // However, the subagent said it's in sessionStorage.
            // In a Node.js context, we usually check cookies or see if it's returned in some way.
            // Wait, if it's a SPA, the token might be in the response headers or a specific field.
            // Let's re-check the subagent's finding: "stores an x-token in the sessionStorage after a successful login".
            // This usually means the API returns it in the response body or headers.
            
            // Re-evaluating login response: loginRes.data might have it?
            // Some HSGQ models return the token in the response body if 'method' is 'set' and 'form' is 'login'.
            
            // Let's try to find where the token comes from.
            // If it's not in the body, maybe it's in the cookies?
            
            let token = null;
            if (loginRes.headers['x-token']) {
                token = loginRes.headers['x-token'];
            } else if (loginRes.data && loginRes.data.token) {
                token = loginRes.data.token;
            } else if (loginRes.data && loginRes.data.data && loginRes.data.data.token) {
                token = loginRes.data.data.token;
            }
            
            if (!token) {
                logger.warn(`[HSGQ-WEB] Login response received but token not found. Code: ${loginRes.data.code}, Message: ${loginRes.data.message}`);
                throw new Error(`HSGQ Login Failed: ${loginRes.data.message || 'Token not found'}`);
            }

            const hdrs = { 'X-Token': token };
            const allOnus = [];
            const mapHsgqItem = (item) => {
                const portId = Number(item.port_id);
                const onuId = Number(item.onu_id);
                const isUp = String(item.status || '').toLowerCase() === 'online';
                const rxNum = parseFloat(item.receive_power);
                const rxPower = (isUp && Number.isFinite(rxNum) && rxNum < 0 && rxNum > -45)
                    ? rxNum.toFixed(2)
                    : 'N/A';
                const normTime = (t) => {
                    const s = String(t || '').trim();
                    if (!s || s === '-' || s === 'N/A' || s.startsWith('0000')) return null;
                    return s.replace(/\//g, '-');
                };
                return {
                    index: `0/${portId}:${onuId}`,
                    onu_id: onuId,
                    name: (item.onu_name || '').trim() || 'Unknown',
                    sn: String(item.macaddr || '').trim().toUpperCase(),
                    status: isUp ? 'UP' : 'DOWN',
                    tx_power: 'N/A',
                    rx_power: rxPower,
                    last_online: normTime(item.register_time),
                    last_offline: normTime(item.last_down_time),
                    last_down_cause: item.last_down_reason && item.last_down_reason !== '-' ? String(item.last_down_reason).trim() : null
                };
            };

            try {
                // 1. Prioritaskan /onutable (1 request tunggal untuk seluruh PON, ~0.5 detik)
                let usedBulk = false;
                try {
                    const bulkRes = await axios.get(`${baseUrl}/onutable`, { headers: hdrs, timeout: 10000 });
                    if (bulkRes.data && Array.isArray(bulkRes.data.data) && bulkRes.data.data.length > 0) {
                        bulkRes.data.data.forEach((item) => allOnus.push(mapHsgqItem(item)));
                        usedBulk = true;
                    }
                } catch (bulkErr) {
                    logger.warn(`[HSGQ-WEB] /onutable gagal (${bulkErr.message}), fallback per-port...`);
                }

                // 2. Fallback per-port hanya jika /onutable kosong
                if (!usedBulk) {
                    for (const portId of [1, 2, 3, 4, 5, 6, 7, 8]) {
                        try {
                            const res = await axios.get(`${baseUrl}/onu_allow_list?port_id=${portId}`, {
                                headers: hdrs,
                                timeout: 5000
                            });
                            if (res.data && Array.isArray(res.data.data)) {
                                res.data.data.forEach((item) => allOnus.push(mapHsgqItem(item)));
                            }
                        } catch (err) {
                            logger.warn(`[HSGQ-WEB] Failed to fetch port ${portId}: ${err.message}`);
                        }
                    }
                }
            } finally {
                // Selalu logout agar sesi web HSGQ tidak menumpuk
                await axios.post(`${baseUrl}/userlogin?form=logout`, {
                    method: 'set',
                    param: { name: username }
                }, { headers: hdrs, timeout: 3000, validateStatus: () => true }).catch(() => {});
            }

            logger.info(`[HSGQ-WEB] Sync complete for ${olt.ip_address}. Found ${allOnus.length} ONUs.`);
            return allOnus;

        } catch (err) {
            logger.error(`[HSGQ-WEB] Sync failed for ${olt.ip_address}: ${err.message}`);
            throw err;
        }
    }

    /**
     * Ambil CPU% dan RAM% HSGQ lewat /board?info=cpu dengan cache 30 detik
     * (karena firmware HSGQ I_V3.0.18 tidak mengekspos CPU/RAM via SNMP).
     */
    async fetchHsgqBoardCpuCached(olt) {
        if (!this._hsgqCpuCache) this._hsgqCpuCache = new Map();
        const cacheKey = `${olt.ip_address}:${olt.web_port || 80}`;
        const cached = this._hsgqCpuCache.get(cacheKey);
        if (cached && (Date.now() - cached.ts) < 30000) {
            return cached.data;
        }
        try {
            const baseUrl = `http://${olt.ip_address}:${olt.web_port || 80}`;
            const username = olt.username || 'root';
            const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
            const loginRes = await axios.post(`${baseUrl}/userlogin?form=login`, {
                method: 'set',
                param: {
                    name: username,
                    key: md5(`${username}:${olt.password || ''}`),
                    value: Buffer.from(olt.password || '').toString('base64'),
                    captcha_v: '',
                    captcha_f: ''
                }
            }, { timeout: 3500, validateStatus: () => true });
            const token = loginRes.headers['x-token'] || loginRes.headers['X-Token'];
            if (!token) return cached ? cached.data : null;
            const hdrs = { 'X-Token': token };
            try {
                const cpuRes = await axios.get(`${baseUrl}/board?info=cpu`, { headers: hdrs, timeout: 3500, validateStatus: () => true });
                const d = cpuRes.data && cpuRes.data.data;
                if (d && (d.cpu_usage != null || d.memory_usage != null)) {
                    const out = {
                        cpu_percent: d.cpu_usage != null ? Number(d.cpu_usage) : null,
                        ram_percent: d.memory_usage != null ? Number(d.memory_usage) : null
                    };
                    this._hsgqCpuCache.set(cacheKey, { ts: Date.now(), data: out });
                    return out;
                }
            } finally {
                await axios.post(`${baseUrl}/userlogin?form=logout`, {
                    method: 'set',
                    param: { name: username }
                }, { headers: hdrs, timeout: 2000, validateStatus: () => true }).catch(() => {});
            }
        } catch (_) {}
        return cached ? cached.data : null;
    }

    /**
     * Reboot ONU via HSGQ Web API (mendukung format index "0/1:5" maupun "1/5")
     */
    async rebootOnuHsgqWeb(olt, onuIndex) {
        let token = null;
        const baseUrl = `http://${olt.ip_address}:${olt.web_port || 80}`;
        const username = olt.username || 'root';
        try {
            const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
            const base64 = (s) => Buffer.from(s).toString('base64');
            
            const loginRes = await axios.post(`${baseUrl}/userlogin?form=login`, {
                method: "set",
                param: {
                    name: username,
                    key: md5(username + ":" + (olt.password || '')),
                    value: base64(olt.password || ''),
                    captcha_v: "",
                    captcha_f: ""
                }
            }, { timeout: 10000 });

            token = loginRes.headers['x-token'] || (loginRes.data && loginRes.data.token) || (loginRes.data && loginRes.data.data && loginRes.data.data.token);
            if (!token) throw new Error("Could not retrieve X-Token for reboot");

            // Parse port_id dan onu_id dari "0/1:5" atau "1/5"
            let port_id = null;
            let onu_id = null;
            const eponMatch = String(onuIndex || '').match(/(\d+):(\d+)$/);
            if (eponMatch) {
                port_id = parseInt(eponMatch[1], 10);
                onu_id = parseInt(eponMatch[2], 10);
            } else {
                const parts = String(onuIndex || '').split('/');
                if (parts.length >= 2) {
                    port_id = parseInt(parts[0], 10);
                    onu_id = parseInt(parts[1], 10);
                }
            }
            if (!Number.isFinite(port_id) || !Number.isFinite(onu_id)) {
                throw new Error(`Invalid ONU index format for HSGQ reboot: ${onuIndex}`);
            }

            const rebootPayload = {
                method: "reboot",
                param: {
                    port_id: port_id,
                    onu_id: [onu_id]
                }
            };

            logger.info(`[HSGQ-WEB] Rebooting ONU ${onuIndex} (PON ${port_id} ONU ${onu_id}) on ${olt.ip_address}...`);
            const res = await axios.post(`${baseUrl}/onu_allow_list?form=batch`, rebootPayload, {
                headers: { 'X-Token': token },
                timeout: 10000
            });

            return res.data && (res.data.code === 1 || res.data.message === 'success');

        } catch (err) {
            logger.error(`[HSGQ-WEB] Reboot failed for ${onuIndex} on ${olt.ip_address}: ${err.message}`);
            return false;
        } finally {
            if (token) {
                await axios.post(`${baseUrl}/userlogin?form=logout`, {
                    method: 'set',
                    param: { name: username }
                }, { headers: { 'X-Token': token }, timeout: 2500, validateStatus: () => true }).catch(() => {});
            }
        }
    }

    /**
     * Ambil statistik perangkat OLT secara ringan lewat SNMP murni (MIB-2 + HOST-RESOURCES + IF-MIB).
     * Mengembalikan CPU%, RAM%, Uptime, System Name, Model, dan status Link Port (PON & Uplink G1-G4).
     * Cepat (< 0.5 detik) dan sama sekali tidak menyentuh Web GUI atau Telnet.
     */
    async fetchOltSystemStats(olt) {
        const started = Date.now();
        const session = snmp.createSession(olt.ip_address, olt.snmp_community || 'public', {
            port: olt.snmp_port || 161,
            version: snmp.Version2c,
            timeout: 2500,
            retries: 1
        });

        const snmpGet = (oids) => new Promise((resolve) => {
            session.get(oids, (err, vbs) => resolve(err ? null : vbs));
        });

        const snmpWalk = (baseOid, max = 32) => new Promise((resolve) => {
            const out = {};
            let count = 0;
            session.subtree(baseOid, 20, (vbs) => {
                for (const vb of vbs) {
                    if (count >= max) return;
                    if (!snmp.isVarbindError(vb) && vb.oid.startsWith(baseOid + '.')) {
                        out[vb.oid.slice(baseOid.length + 1)] = vb.value;
                        count++;
                    }
                }
            }, () => resolve(out));
        });

        const cleanStr = (v) => {
            if (v === undefined || v === null) return '';
            const s = Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
            return s.replace(/\0/g, '').replace(/^"+|"+$/g, '').trim();
        };

        const formatUptime = (sec) => {
            if (!Number.isFinite(sec) || sec < 0) return '-';
            let s = Math.floor(sec);
            const d = Math.floor(s / 86400); s -= d * 86400;
            const h = Math.floor(s / 3600); s -= h * 3600;
            const m = Math.floor(s / 60);
            const parts = [];
            if (d) parts.push(`${d} hr`);
            if (h) parts.push(`${h} j`);
            parts.push(`${m} m`);
            return parts.join(' ');
        };

        try {
            // 1. Scalar OIDs (sysName, sysUpTime, sysObjectID, RAM total/used, sysDescr)
            const scalarOids = [
                '1.3.6.1.2.1.1.5.0',       // 0: sysName
                '1.3.6.1.2.1.1.3.0',       // 1: sysUpTime (centiseconds)
                '1.3.6.1.2.1.1.2.0',       // 2: sysObjectID
                '1.3.6.1.2.1.25.2.3.1.5.1',// 3: hrStorageSize.1 (KB)
                '1.3.6.1.2.1.25.2.3.1.6.1',// 4: hrStorageUsed.1 (KB)
                '1.3.6.1.2.1.1.1.0'        // 5: sysDescr
            ];
            const vbs = await snmpGet(scalarOids);
            if (!vbs) {
                return {
                    online: false,
                    latency_ms: Date.now() - started,
                    error: 'SNMP tidak merespons'
                };
            }

            const latencyMs = Date.now() - started;
            const valAt = (i) => (vbs[i] && !snmp.isVarbindError(vbs[i]) ? vbs[i].value : null);

            const sysName = cleanStr(valAt(0)) || olt.name;
            const uptimeTicks = Number(valAt(1));
            const uptimeSeconds = Number.isFinite(uptimeTicks) && uptimeTicks > 0 ? Math.floor(uptimeTicks / 100) : null;
            const sysObjId = cleanStr(valAt(2));
            const sysDescr = cleanStr(valAt(5));

            let model = olt.brand ? olt.brand.toUpperCase() : 'OLT';
            if (sysObjId.includes('25355.4.3')) model = 'HA7304';
            else if (sysObjId.includes('25355.4.2')) model = 'HA7302';
            else if (sysObjId.includes('25355.4.1')) model = 'HA7301';
            else if (sysObjId.includes('25355.3.3')) model = 'HiOSO GPON';
            else if (/2\s*pon|7302/i.test(sysDescr)) model = 'HA7302CST';
            else if (/4\s*pon|7304/i.test(sysDescr)) model = 'HA7304';
            else if (sysObjId.includes('3902.1082.1001.300') || sysObjId.includes('3902.1012.300')) model = 'ZTE C300';
            else if (sysObjId.includes('3902.1082.1001.320') || sysObjId.includes('3902.1012.320')) model = 'ZTE C320';
            else if (sysObjId.includes('3902.')) model = 'ZTE OLT';
            else if (sysObjId.includes('50224.')) model = 'HSGQ-XE08';

            const isZte = sysObjId.includes('3902.') || String(olt.brand || '').toLowerCase() === 'zte';
            const isHsgq = sysObjId.includes('50224.') || String(olt.brand || '').toLowerCase() === 'hsgq';

            const ramTotalKb = Number(valAt(3));
            const ramUsedKb = Number(valAt(4));
            const hasRam = Number.isFinite(ramTotalKb) && ramTotalKb > 0 && Number.isFinite(ramUsedKb) && ramUsedKb >= 0;
            const ramTotalMb = hasRam ? Number((ramTotalKb / 1024).toFixed(1)) : null;
            const ramUsedMb = hasRam ? Number((ramUsedKb / 1024).toFixed(1)) : null;
            let ramPercent = hasRam ? Number(((ramUsedKb / ramTotalKb) * 100).toFixed(1)) : null;

            // 2. CPU Load + Port Link Status + Traffic Counters (64-bit ifHC, fallback 32-bit)
            const [cpuMap, ifDescrMap, ifNameMap, ifOperMap, hcInMap, hcOutMap] = await Promise.all([
                isZte
                    ? snmpWalk('1.3.6.1.4.1.3902.1015.2.1.1.3.1.9.1.1', 32)
                    : (isHsgq ? Promise.resolve({}) : snmpWalk('1.3.6.1.2.1.25.3.3.1.2', 8)),
                snmpWalk('1.3.6.1.2.1.2.2.1.2', 64),
                snmpWalk('1.3.6.1.2.1.31.1.1.1.1', 64),
                snmpWalk('1.3.6.1.2.1.2.2.1.8', 64),
                snmpWalk('1.3.6.1.2.1.31.1.1.1.6', 64),
                snmpWalk('1.3.6.1.2.1.31.1.1.1.10', 64)
            ]);

            // Gabungkan ifDescr & ifName (ZTE C300 mengosongkan ifDescr dan memakai ifName: gpon_1/2/1, xgei_1/19/1)
            const portLabelMap = {};
            for (const idx of new Set([...Object.keys(ifDescrMap), ...Object.keys(ifNameMap)])) {
                const label = cleanStr(ifNameMap[idx]) || cleanStr(ifDescrMap[idx]);
                if (label) portLabelMap[idx] = label;
            }

            let tempC = null;
            if (isZte) {
                const [zteRamMap, zteTempMap] = await Promise.all([
                    snmpWalk('1.3.6.1.4.1.3902.1015.2.1.1.3.1.11.1.1', 32),
                    snmpWalk('1.3.6.1.4.1.3902.1082.10.10.2.1.6.1.2.1.1', 32)
                ]);
                // Prioritaskan main control card (slot 10/11) atau rata-rata kartu aktif
                const ramVals = Object.values(zteRamMap).map(Number).filter((n) => Number.isFinite(n) && n >= 0 && n <= 100);
                if (zteRamMap['10'] != null && Number.isFinite(Number(zteRamMap['10'])) && Number(zteRamMap['10']) <= 100) {
                    ramPercent = Number(zteRamMap['10']);
                } else if (ramVals.length > 0) {
                    ramPercent = Math.round(ramVals.reduce((a, b) => a + b, 0) / ramVals.length);
                }
                const tempVals = Object.values(zteTempMap).map(Number).filter((n) => Number.isFinite(n) && n > -50 && n < 150);
                if (tempVals.length > 0) tempC = Math.max(...tempVals);
            }

            const useHc = Object.keys(hcInMap).length > 0;
            let inMap = hcInMap;
            let outMap = hcOutMap;
            if (!useHc) {
                [inMap, outMap] = await Promise.all([
                    snmpWalk('1.3.6.1.2.1.2.2.1.10', 64),
                    snmpWalk('1.3.6.1.2.1.2.2.1.16', 64)
                ]);
            }

            const sampleTime = Date.now();
            const ipKey = String(olt.ip_address);
            const prevSnap = lastOltPortCounters.get(ipKey);
            const WRAP32 = 4294967296n;

            // Hitung ulang Mbps HANYA ketika counter benar-benar berubah agar tidak berkedip ke 0 Mbps!
            let anyChanged = false;
            if (prevSnap) {
                for (const idx of Object.keys(portLabelMap)) {
                    const cIn = snmpCounterToBigInt(inMap[idx]);
                    const pIn = snmpCounterToBigInt(prevSnap.inMap[idx]);
                    const cOut = snmpCounterToBigInt(outMap[idx]);
                    const pOut = snmpCounterToBigInt(prevSnap.outMap[idx]);
                    if ((cIn !== null && pIn !== null && cIn !== pIn) || (cOut !== null && pOut !== null && cOut !== pOut)) {
                        anyChanged = true;
                        break;
                    }
                }
            }

            let rateByIdx = (prevSnap && prevSnap.lastRates) ? prevSnap.lastRates : {};
            if (!prevSnap) {
                lastOltPortCounters.set(ipKey, { ts: sampleTime, useHc, inMap, outMap, lastRates: {} });
            } else if (anyChanged) {
                const dtSec = Math.max(1, (sampleTime - prevSnap.ts) / 1000);
                const calcMbps = (curRaw, prevRaw) => {
                    const cur = snmpCounterToBigInt(curRaw);
                    const prev = snmpCounterToBigInt(prevRaw);
                    if (cur === null || prev === null) return null;
                    let diff = cur - prev;
                    if (diff < 0n) diff = !useHc ? (diff + WRAP32) : 0n;
                    const mbps = (Number(diff) * 8) / (dtSec * 1e6);
                    return Number.isFinite(mbps) && mbps >= 0 ? Number(mbps.toFixed(2)) : 0;
                };
                const nextRates = {};
                for (const idx of Object.keys(portLabelMap)) {
                    nextRates[idx] = {
                        inMbps: calcMbps(inMap[idx], prevSnap.inMap[idx]),
                        outMbps: calcMbps(outMap[idx], prevSnap.outMap[idx])
                    };
                }
                rateByIdx = nextRates;
                lastOltPortCounters.set(ipKey, { ts: sampleTime, useHc, inMap, outMap, lastRates: nextRates });
            }

            const cpuVals = Object.values(cpuMap).map(Number).filter((n) => Number.isFinite(n) && n >= 0 && n <= 100);
            let cpuPercent = null;
            if (isZte && cpuMap['10'] != null && Number.isFinite(Number(cpuMap['10'])) && Number(cpuMap['10']) <= 100) {
                cpuPercent = Math.round(Number(cpuMap['10']));
            } else if (cpuVals.length > 0) {
                cpuPercent = Math.round(cpuVals.reduce((a, b) => a + b, 0) / cpuVals.length);
            }

            if (isHsgq && (cpuPercent === null || ramPercent === null)) {
                const hsgqBoard = await this.fetchHsgqBoardCpuCached(olt);
                if (hsgqBoard) {
                    if (cpuPercent === null && hsgqBoard.cpu_percent != null) cpuPercent = hsgqBoard.cpu_percent;
                    if (ramPercent === null && hsgqBoard.ram_percent != null) ramPercent = hsgqBoard.ram_percent;
                }
            }

            // 3. Ambil status modul optik SFP per port PON (HiOSO, ZTE C300, & HSGQ)
            const ponSfpByIdx = {};
            if (isHsgq) {
                // HSGQ PEN 50224: 1.3.6.1.4.1.50224.3.3.3.1.{5=Tx, 6=Bias, 7=Volt, 8=Temp}.<ponKey>.65535.65535 (÷ 100)
                const ponIndices = Object.keys(portLabelMap)
                    .map((idx) => ({ idx, m: portLabelMap[idx].match(/^pon[^0-9]*(\d+)$/i) }))
                    .filter((x) => x.m);
                const parseHsgqCenti = (vb) => {
                    if (!vb || snmp.isVarbindError(vb)) return null;
                    const n = Number(vb.value);
                    if (!Number.isFinite(n) || n <= -2000000000 || n >= 2000000000) return null;
                    return Number((n / 100).toFixed(2));
                };
                if (ponIndices.length > 0) {
                    const sfpOids = [];
                    for (const { m } of ponIndices) {
                        const ponNum = Number(m[1]);
                        const ponKey = ((1 << 24) + ((ponNum & 0xff) << 8)) >>> 0;
                        sfpOids.push(
                            `1.3.6.1.4.1.50224.3.3.3.1.5.${ponKey}.65535.65535`,
                            `1.3.6.1.4.1.50224.3.3.3.1.6.${ponKey}.65535.65535`,
                            `1.3.6.1.4.1.50224.3.3.3.1.7.${ponKey}.65535.65535`,
                            `1.3.6.1.4.1.50224.3.3.3.1.8.${ponKey}.65535.65535`
                        );
                    }
                    const sfpVbs = await snmpGet(sfpOids);
                    if (sfpVbs) {
                        ponIndices.forEach(({ idx }, i) => {
                            const base = i * 4;
                            const tx = parseHsgqCenti(sfpVbs[base]);
                            const bias = parseHsgqCenti(sfpVbs[base + 1]);
                            const volt = parseHsgqCenti(sfpVbs[base + 2]);
                            const temp = parseHsgqCenti(sfpVbs[base + 3]);
                            if (tx !== null || temp !== null || volt !== null || bias !== null) {
                                ponSfpByIdx[idx] = { tx_dbm: tx, voltage_v: volt, bias_ma: bias, temp_c: temp };
                            }
                        });
                    }
                }
            } else if (isZte) {
                const [txMap, biasMap, voltMap, sfpTempMap] = await Promise.all([
                    snmpWalk('1.3.6.1.4.1.3902.1082.30.40.2.4.1.3', 64),
                    snmpWalk('1.3.6.1.4.1.3902.1082.30.40.2.4.1.5', 64),
                    snmpWalk('1.3.6.1.4.1.3902.1082.30.40.2.4.1.6', 64),
                    snmpWalk('1.3.6.1.4.1.3902.1082.30.40.2.4.1.8', 64)
                ]);
                const parseZteMilli = (raw) => {
                    const n = Number(raw);
                    if (!Number.isFinite(n) || n >= 2147483000 || n <= -100000) return null;
                    return Number((n / 1000).toFixed(2));
                };
                for (const idx of Object.keys(portLabelMap)) {
                    const tx = parseZteMilli(txMap[idx]);
                    const bias = parseZteMilli(biasMap[idx]);
                    const volt = parseZteMilli(voltMap[idx]);
                    const temp = parseZteMilli(sfpTempMap[idx]);
                    if (tx !== null || temp !== null || volt !== null || bias !== null) {
                        ponSfpByIdx[idx] = { tx_dbm: tx, voltage_v: volt, bias_ma: bias, temp_c: temp };
                    }
                }
            } else if (sysObjId.includes('25355') || String(olt.brand || '').toLowerCase() === 'hioso') {
                const ponIndices = Object.keys(portLabelMap)
                    .map((idx) => ({ idx, m: portLabelMap[idx].match(/^pon[^0-9]*(\d+)$/i) }))
                    .filter((x) => x.m);
                const parseOptNum = (vb) => {
                    if (!vb || snmp.isVarbindError(vb)) return null;
                    const n = parseFloat(cleanStr(vb.value));
                    return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
                };
                for (const { idx, m } of ponIndices) {
                    const ponNum = Number(m[1]);
                    const sfpVbs = await snmpGet([
                        `${EPON_SNMP_BASE}14.1.1.3.1.${ponNum}`,
                        `${EPON_SNMP_BASE}14.1.1.4.1.${ponNum}`,
                        `${EPON_SNMP_BASE}14.1.1.5.1.${ponNum}`,
                        `${EPON_SNMP_BASE}14.1.1.6.1.${ponNum}`
                    ]);
                    if (sfpVbs) {
                        const tx = parseOptNum(sfpVbs[0]);
                        const volt = parseOptNum(sfpVbs[1]);
                        const bias = parseOptNum(sfpVbs[2]);
                        const temp = parseOptNum(sfpVbs[3]);
                        if (tx !== null || temp !== null || volt !== null || bias !== null) {
                            ponSfpByIdx[idx] = { tx_dbm: tx, voltage_v: volt, bias_ma: bias, temp_c: temp };
                        }
                    }
                }

                // HA7302CST / HiOSO Linux (IF-MIB hanya menampilkan eth0.x, tidak punya nama pon1/pon2):
                // baca PON1..PON2 langsung dari tabel SFP EPON (.25355.3.2.6.14.1.1.*)
                if (ponIndices.length === 0) {
                    const maxPons = /2\s*pon|7302/i.test(`${model} ${sysDescr}`) ? 2 : 4;
                    for (let ponNum = 1; ponNum <= maxPons; ponNum++) {
                        const sfpVbs = await snmpGet([
                            `${EPON_SNMP_BASE}14.1.1.3.1.${ponNum}`,
                            `${EPON_SNMP_BASE}14.1.1.4.1.${ponNum}`,
                            `${EPON_SNMP_BASE}14.1.1.5.1.${ponNum}`,
                            `${EPON_SNMP_BASE}14.1.1.6.1.${ponNum}`
                        ]);
                        if (sfpVbs) {
                            const tx = parseOptNum(sfpVbs[0]);
                            const volt = parseOptNum(sfpVbs[1]);
                            const bias = parseOptNum(sfpVbs[2]);
                            const temp = parseOptNum(sfpVbs[3]);
                            const synthIdx = String(900 + ponNum);
                            portLabelMap[synthIdx] = `PON0/${ponNum}`;
                            const hasSfp = (volt !== null && volt > 0) || (bias !== null && bias > 0) || (temp !== null && temp > 0);
                            ifOperMap[synthIdx] = hasSfp ? 1 : 2;
                            if (hasSfp) {
                                ponSfpByIdx[synthIdx] = { tx_dbm: tx, voltage_v: volt, bias_ma: bias, temp_c: temp };
                            }
                        }
                    }
                }
            }

            // Pada ZTE multi-slot: sembunyikan slot GPON yang 100% kosong/offline (mis. slot 1/3 offline tanpa SFP)
            const activeSlots = new Set();
            if (isZte) {
                for (const idx of Object.keys(portLabelMap)) {
                    const m = portLabelMap[idx].match(/^gpon_(\d+\/\d+)\/\d+$/i);
                    if (m && (Number(ifOperMap[idx]) === 1 || ponSfpByIdx[idx])) activeSlots.add(m[1]);
                }
            }

            const ports = Object.keys(portLabelMap)
                .map((idx) => {
                    const name = portLabelMap[idx];
                    const oper = Number(ifOperMap[idx]);
                    const isPon = /^(pon|gpon)/i.test(name);
                    if (isZte && /^mng|lo|null/i.test(name)) return null;
                    if (!isZte && !isHsgq && /^eth0\.\d+$/i.test(name)) return null;
                    if (isZte && isPon) {
                        const m = name.match(/^gpon_(\d+\/\d+)\/\d+$/i);
                        if (m && activeSlots.size > 0 && !activeSlots.has(m[1])) return null;
                    }
                    const rate = rateByIdx[idx] || {};
                    const sfp = isPon ? (ponSfpByIdx[idx] || null) : null;
                    const isUp = oper === 1 || (isHsgq && isPon && sfp && sfp.tx_dbm !== null && sfp.tx_dbm > -20);
                    return {
                        index: Number(idx),
                        name,
                        kind: isPon ? 'pon' : 'ge',
                        up: isUp,
                        upstream_mbps: rate.inMbps != null ? rate.inMbps : null,
                        downstream_mbps: rate.outMbps != null ? rate.outMbps : null,
                        sfp
                    };
                })
                .filter((p) => p && p.name && !/^lo$/i.test(p.name))
                .sort((a, b) => a.index - b.index);

            const ponPorts = ports.filter((p) => p.kind === 'pon');
            const totalUpMbps = Number(ponPorts.reduce((s, p) => s + (p.upstream_mbps || 0), 0).toFixed(2));
            const totalDownMbps = Number(ponPorts.reduce((s, p) => s + (p.downstream_mbps || 0), 0).toFixed(2));

            return {
                online: true,
                latency_ms: latencyMs,
                sys_name: sysName,
                model,
                uptime_seconds: uptimeSeconds,
                uptime_text: uptimeSeconds != null ? formatUptime(uptimeSeconds) : '-',
                cpu_percent: cpuPercent,
                ram_used_mb: ramUsedMb,
                ram_total_mb: ramTotalMb,
                ram_percent: ramPercent,
                temperature_c: tempC,
                total_upstream_mbps: totalUpMbps,
                total_downstream_mbps: totalDownMbps,
                ports
            };
        } catch (err) {
            return {
                online: false,
                latency_ms: Date.now() - started,
                error: err.message
            };
        } finally {
            try { session.close(); } catch (_) {}
        }
    }
}

module.exports = new HiosoSnmpService();
module.exports.parseHiosoOnuTable = parseHiosoOnuTable;
module.exports.buildEponOnus = buildEponOnus;
module.exports.collectEponCells = collectEponCells;
