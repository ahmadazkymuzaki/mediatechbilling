/**
 * MikroTikAdapter — Reuse config/mikrotik.js (RouterOS API / REST)
 * - Timeout ketat agar gangguan router tidak pernah memblokir Billing.
 * - Tidak pernah mengarang data jika router offline / tidak terjangkau.
 * - Allowlisted operational actions ONLY (tidak ada arbitrary command execution).
 */
const mikrotik = require('../../../config/mikrotik');

const ALLOWLIST_COMMANDS = {
    ping: { permission: 'noc.router.command.execute', risk: 'low', requiresApproval: false },
    pppoe_disconnect: { permission: 'noc.router.pppoe.disconnect', risk: 'medium', requiresApproval: false },
    interface_enable: { permission: 'noc.router.interface.manage', risk: 'high', requiresApproval: true },
    interface_disable: { permission: 'noc.router.interface.manage', risk: 'high', requiresApproval: true }
};

function withTimeout(promise, ms = 6000, label = 'MikroTik timeout') {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(label)), ms))
    ]);
}

function validateSafeHost(host) {
    const clean = String(host || '').trim();
    // IPv4 atau hostname standar saja — menolak metakarakter shell/CLI
    if (!/^[a-zA-Z0-9.-]{1,120}$/.test(clean)) {
        throw new Error('Format alamat target ping tidak valid.');
    }
    return clean;
}

function validateSafeIdentifier(val, fieldName) {
    const clean = String(val || '').trim();
    if (!clean || clean.length > 128 || /[\r\n\t;`$]/.test(clean)) {
        throw new Error(`Parameter ${fieldName} tidak valid.`);
    }
    return clean;
}

function calcPercent(used, total) {
    const u = Number(used);
    const t = Number(total);
    if (!Number.isFinite(u) || !Number.isFinite(t) || t <= 0) return null;
    return Math.round((u / t) * 1000) / 10;
}

async function pollRouter(routerConfig) {
    if (!routerConfig || !routerConfig.ip_address) {
        return { status: 'not_configured', error: 'IP router belum dikonfigurasi.' };
    }
    const started = Date.now();
    try {
        const conn = await withTimeout(
            mikrotik.getMikrotikConnection(routerConfig),
            5500,
            `Koneksi ke router ${routerConfig.name || routerConfig.ip_address} timeout`
        );
        if (!conn) {
            return {
                status: 'offline',
                latency_ms: null,
                error: 'Tidak dapat membuka koneksi ke MikroTik.'
            };
        }

        const safeWrite = async (cmd, args = []) => {
            try {
                const res = await withTimeout(conn.write(cmd, args), 4500, `Timeout ${cmd}`);
                return Array.isArray(res) ? res : [];
            } catch (_) {
                return [];
            }
        };

        const [identityRes, resourceRes, ifaceRes, pppActiveRes, ipAddrRes, dhcpRes, queueRes, logRes] = await Promise.all([
            safeWrite('/system/identity/print'),
            safeWrite('/system/resource/print'),
            safeWrite('/interface/print'),
            safeWrite('/ppp/active/print'),
            safeWrite('/ip/address/print'),
            safeWrite('/ip/dhcp-server/lease/print'),
            safeWrite('/queue/simple/print'),
            safeWrite('/log/print')
        ]);

        const latencyMs = Date.now() - started;
        const res0 = resourceRes[0] || {};
        const totalMem = Number(res0['total-memory'] || 0);
        const freeMem = Number(res0['free-memory'] || 0);
        const totalHdd = Number(res0['total-hdd-space'] || 0);
        const freeHdd = Number(res0['free-hdd-space'] || 0);
        const cpuLoad = res0['cpu-load'] !== undefined ? Number(res0['cpu-load']) : null;
        const memUsage = totalMem > 0 ? calcPercent(totalMem - freeMem, totalMem) : null;
        const storageUsage = totalHdd > 0 ? calcPercent(totalHdd - freeHdd, totalHdd) : null;

        const interfaces = ifaceRes.map((i) => ({
            name: i.name || '',
            type: i.type || '',
            running: i.running === 'true' || i.running === true,
            disabled: i.disabled === 'true' || i.disabled === true,
            rx_bps: Number(i['rx-byte'] || 0),
            tx_bps: Number(i['tx-byte'] || 0),
            mac_address: i['mac-address'] || '',
            comment: i.comment || ''
        }));

        const interfacesDown = interfaces.filter((i) => !i.disabled && !i.running).length;
        const totalRx = interfaces.reduce((acc, i) => acc + (Number(i.rx_bps) || 0), 0);
        const totalTx = interfaces.reduce((acc, i) => acc + (Number(i.tx_bps) || 0), 0);

        const activePppoe = pppActiveRes.map((p) => ({
            id: p['.id'] || '',
            name: p.name || '',
            address: p.address || '',
            caller_id: p['caller-id'] || '',
            uptime: p.uptime || '',
            service: p.service || 'pppoe'
        }));

        const isDegraded = (cpuLoad !== null && cpuLoad >= 85) || (memUsage !== null && memUsage >= 85) || interfacesDown > 0;

        return {
            status: isDegraded ? 'degraded' : 'online',
            identity: (identityRes[0] && identityRes[0].name) || routerConfig.name || null,
            version: res0.version || null,
            uptime: res0.uptime || null,
            cpu_load: cpuLoad,
            memory_usage: memUsage,
            storage_usage: storageUsage,
            latency_ms: latencyMs,
            packet_loss: 0,
            rx_bps: totalRx,
            tx_bps: totalTx,
            active_pppoe: activePppoe.length,
            interfaces_down: interfacesDown,
            interfaces,
            details: {
                board_name: res0['board-name'] || null,
                architecture: res0['architecture-name'] || null,
                ip_addresses: ipAddrRes.slice(0, 50).map((a) => ({
                    address: a.address || '',
                    interface: a.interface || '',
                    disabled: a.disabled === 'true' || a.disabled === true
                })),
                active_pppoe_list: activePppoe.slice(0, 200),
                dhcp_leases_count: dhcpRes.length,
                simple_queues_count: queueRes.length,
                recent_logs: logRes.slice(-40).reverse().map((l) => ({
                    time: l.time || '',
                    topics: l.topics || '',
                    message: l.message || ''
                }))
            },
            error: null
        };
    } catch (err) {
        return {
            status: 'offline',
            latency_ms: null,
            error: err.message || 'Gagal menghubungi router MikroTik.'
        };
    }
}

async function executeAllowlistedCommand(routerConfig, commandKey, params = {}) {
    if (!ALLOWLIST_COMMANDS[commandKey]) {
        throw new Error(`Perintah "${commandKey}" tidak ada dalam allowlist NOC.`);
    }
    const conn = await withTimeout(
        mikrotik.getMikrotikConnection(routerConfig),
        6000,
        'Koneksi MikroTik timeout saat eksekusi perintah'
    );
    if (!conn) {
        throw new Error('Router MikroTik sedang tidak dapat dijangkau.');
    }

    if (commandKey === 'ping') {
        const target = validateSafeHost(params.target);
        const count = Math.min(Math.max(Number.parseInt(params.count, 10) || 3, 1), 5);
        const res = await withTimeout(
            conn.write('/ping', [`=address=${target}`, `=count=${count}`]),
            8000,
            'Ping dari router timeout'
        );
        return {
            summary: `Ping ke ${target} (${count} paket) selesai`,
            data: Array.isArray(res) ? res.slice(0, 10) : res
        };
    }

    if (commandKey === 'pppoe_disconnect') {
        const username = validateSafeIdentifier(params.pppoe_username, 'pppoe_username');
        const actives = await withTimeout(conn.write('/ppp/active/print', [`?name=${username}`]), 5000);
        const match = Array.isArray(actives) ? actives[0] : null;
        if (!match || !match['.id']) {
            return { summary: `Sesi PPPoE "${username}" tidak ditemukan aktif di router`, data: { disconnected: false } };
        }
        await withTimeout(conn.write('/ppp/active/remove', [`=.id=${match['.id']}`]), 5000);
        return { summary: `Sesi PPPoE "${username}" berhasil diputus`, data: { disconnected: true, sessionId: match['.id'] } };
    }

    if (commandKey === 'interface_enable' || commandKey === 'interface_disable') {
        const ifaceName = validateSafeIdentifier(params.interface_name, 'interface_name');
        const list = await withTimeout(conn.write('/interface/print', [`?name=${ifaceName}`]), 5000);
        const target = Array.isArray(list) ? list[0] : null;
        if (!target || !target['.id']) {
            throw new Error(`Interface "${ifaceName}" tidak ditemukan di router.`);
        }
        const actionPath = commandKey === 'interface_enable' ? '/interface/enable' : '/interface/disable';
        await withTimeout(conn.write(actionPath, [`=.id=${target['.id']}`]), 5000);
        return {
            summary: `Interface "${ifaceName}" berhasil di-${commandKey === 'interface_enable' ? 'enable' : 'disable'}`,
            data: { interface: ifaceName, action: commandKey }
        };
    }

    throw new Error('Perintah tidak didukung.');
}

module.exports = {
    ALLOWLIST_COMMANDS,
    pollRouter,
    executeAllowlistedCommand
};
