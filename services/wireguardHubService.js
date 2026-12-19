/**
 * Auto WireGuard Hub Service (Option A: WireGuard Server on Central MikroTik RouterOS v7+)
 * - Generates RFC 7748 X25519 WireGuard keypairs natively in Node.js (zero external binary deps).
 * - Automates Hub interface setup + Peer provisioning on the central MikroTik via RouterOS API.
 * - Supports optional 1:1 Netmap Virtual Subnet (10.200.<X>.0/24 -> branch local subnet) so
 *   modems/OLTs behind a branch router can be reached even when the branch uses the SAME IP
 *   segment as the central office.
 */
const crypto = require('crypto');
const db = require('./dbService');
const logger = require('../config/logger');
const { getSetting, setSetting } = require('../config/settingsManager');
const mikrotik = require('../config/mikrotik');

const SETTING_KEY = 'wireguard_hub';
let tableReady = false;

function sanitizeRosStr(val, maxLen = 64) {
    return String(val ?? '')
        .replace(/[\r\n"\\$`[\];]/g, '')
        .trim()
        .slice(0, maxLen);
}

/**
 * Generate a standard WireGuard X25519 keypair (base64, 32 bytes each).
 */
function generateKeyPair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
    const privDer = privateKey.export({ format: 'der', type: 'pkcs8' });
    const pubDer = publicKey.export({ format: 'der', type: 'spki' });
    // PKCS8 DER for X25519 ends with the 32-byte raw private key; SPKI DER ends with the 32-byte raw public key
    const rawPriv = privDer.subarray(privDer.length - 32);
    const rawPub = pubDer.subarray(pubDer.length - 32);
    return {
        privateKey: rawPriv.toString('base64'),
        publicKey: rawPub.toString('base64')
    };
}

async function ensureTable() {
    if (tableReady) return;
    await db.dbRun(`
        CREATE TABLE IF NOT EXISTS wireguard_peers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            router_id INTEGER,
            hub_router_id INTEGER NOT NULL,
            branch_name TEXT NOT NULL,
            tunnel_ip TEXT NOT NULL UNIQUE,
            client_public_key TEXT NOT NULL,
            hub_peer_ros_id TEXT,
            virtual_subnet TEXT,
            remote_local_subnet TEXT,
            api_port INTEGER DEFAULT 8728,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);
    tableReady = true;
}

function getHubConfig() {
    const saved = getSetting(SETTING_KEY, null) || {};
    return {
        hub_router_id: saved.hub_router_id ? Number(saved.hub_router_id) : null,
        interface_name: sanitizeRosStr(saved.interface_name || 'wg-billing', 32) || 'wg-billing',
        listen_port: Number(saved.listen_port) || 51820,
        endpoint_host: sanitizeRosStr(saved.endpoint_host || '', 120),
        subnet_prefix: sanitizeRosStr(saved.subnet_prefix || '10.100.0', 15) || '10.100.0',
        hub_public_key: String(saved.hub_public_key || '').trim()
    };
}

function saveHubConfig(patch = {}) {
    const cur = getHubConfig();
    const next = {
        hub_router_id: patch.hub_router_id !== undefined ? Number(patch.hub_router_id) || null : cur.hub_router_id,
        interface_name: patch.interface_name !== undefined ? (sanitizeRosStr(patch.interface_name, 32) || 'wg-billing') : cur.interface_name,
        listen_port: patch.listen_port !== undefined ? Math.max(1024, Math.min(65535, Number(patch.listen_port) || 51820)) : cur.listen_port,
        endpoint_host: patch.endpoint_host !== undefined ? sanitizeRosStr(patch.endpoint_host, 120) : cur.endpoint_host,
        subnet_prefix: patch.subnet_prefix !== undefined
            ? (/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(String(patch.subnet_prefix).trim()) ? String(patch.subnet_prefix).trim() : cur.subnet_prefix)
            : cur.subnet_prefix,
        hub_public_key: patch.hub_public_key !== undefined ? String(patch.hub_public_key || '').trim() : cur.hub_public_key
    };
    setSetting(SETTING_KEY, next);
    return next;
}

async function resolveHubRouter(hubRouterId = null) {
    const cfg = getHubConfig();
    const id = hubRouterId ? Number(hubRouterId) : cfg.hub_router_id;
    let router = null;
    if (id) {
        router = await db.dbGet('SELECT * FROM routers WHERE id = ?', [id]);
    }
    if (!router) {
        router = await db.dbGet('SELECT * FROM routers WHERE is_active = 1 ORDER BY id ASC LIMIT 1');
    }
    if (!router) {
        throw new Error('Belum ada router MikroTik Pusat yang aktif di database.');
    }
    return router;
}

/**
 * Pastikan interface WireGuard Hub (`wg-billing`) + IP `10.100.0.1/24` + Firewall UDP port
 * sudah aktif di MikroTik Pusat. Mengembalikan public key Hub.
 */
async function ensureHubInterface(input = {}) {
    await ensureTable();
    const hubRouter = await resolveHubRouter(input.hub_router_id);
    const cfg = saveHubConfig({
        hub_router_id: hubRouter.id,
        interface_name: input.interface_name,
        listen_port: input.listen_port,
        endpoint_host: input.endpoint_host || getHubConfig().endpoint_host || hubRouter.ip_address,
        subnet_prefix: input.subnet_prefix
    });

    const conn = await mikrotik.getMikrotikConnection(hubRouter);
    if (!conn) throw new Error(`Gagal terhubung ke MikroTik Pusat (${hubRouter.ip_address}:${hubRouter.api_port})`);

    // 1. Cek apakah interface WireGuard sudah ada
    const wgList = await conn.write('/interface/wireguard/print').catch(() => []);
    let wg = (wgList || []).find((i) => i.name === cfg.interface_name);

    if (!wg) {
        logger.info(`[WG-HUB] Membuat interface WireGuard "${cfg.interface_name}" (UDP ${cfg.listen_port}) di ${hubRouter.name}...`);
        await conn.write('/interface/wireguard/add', [
            `=name=${cfg.interface_name}`,
            `=listen-port=${cfg.listen_port}`,
            `=mtu=1420`,
            `=comment=MediaTech Billing Auto-WireGuard Hub`
        ]);
        const refreshed = await conn.write('/interface/wireguard/print');
        wg = (refreshed || []).find((i) => i.name === cfg.interface_name);
    }
    if (!wg || !wg['public-key']) {
        throw new Error('MikroTik Pusat tidak mengembalikan public-key WireGuard (pastikan RouterOS v7+).');
    }

    // 2. Pastikan IP address Hub (misal 10.100.0.1/24) terpasang pada interface WireGuard
    const hubAddr = `${cfg.subnet_prefix}.1/24`;
    const addrs = await conn.write('/ip/address/print').catch(() => []);
    const hasAddr = (addrs || []).some((a) => a.interface === cfg.interface_name && String(a.address || '').startsWith(`${cfg.subnet_prefix}.`));
    if (!hasAddr) {
        await conn.write('/ip/address/add', [
            `=address=${hubAddr}`,
            `=interface=${cfg.interface_name}`,
            `=comment=MediaTech Billing WG Hub`
        ]);
    }

    // 3. Pastikan Firewall Input mengizinkan UDP listen_port
    const fwRules = await conn.write('/ip/firewall/filter/print', ['?chain=input']).catch(() => []);
    const hasFw = (fwRules || []).some((r) => String(r.comment || '').includes('MTBilling-WG-Hub'));
    if (!hasFw) {
        await conn.write('/ip/firewall/filter/add', [
            '=chain=input',
            '=protocol=udp',
            `=dst-port=${wg['listen-port'] || cfg.listen_port}`,
            '=action=accept',
            '=place-before=0',
            '=comment=MTBilling-WG-Hub Allow WireGuard'
        ]).catch((e) => logger.warn(`[WG-HUB] Firewall rule optional skip: ${e.message}`));
    }

    const updatedCfg = saveHubConfig({
        hub_router_id: hubRouter.id,
        listen_port: Number(wg['listen-port']) || cfg.listen_port,
        endpoint_host: cfg.endpoint_host || hubRouter.ip_address,
        hub_public_key: wg['public-key']
    });

    return {
        hubRouter: { id: hubRouter.id, name: hubRouter.name, ip_address: hubRouter.ip_address },
        config: updatedCfg,
        hubAddress: hubAddr
    };
}

/**
 * Cari octet IP bebas berikutnya (2..254) di subnet WireGuard.
 */
async function allocateNextOctet(subnetPrefix, conn, interfaceName) {
    const used = new Set([1]);
    const dbPeers = await db.dbAll('SELECT tunnel_ip FROM wireguard_peers');
    for (const p of (dbPeers || [])) {
        if (String(p.tunnel_ip || '').startsWith(subnetPrefix + '.')) {
            used.add(Number(String(p.tunnel_ip).split('.')[3]));
        }
    }
    const rosPeers = await conn.write('/interface/wireguard/peers/print', [`?interface=${interfaceName}`]).catch(() => []);
    for (const rp of (rosPeers || [])) {
        const m = String(rp['allowed-address'] || '').match(new RegExp(`^${subnetPrefix.replace(/\./g, '\\.')}\\.(\\d+)`));
        if (m) used.add(Number(m[1]));
    }
    for (let i = 2; i <= 254; i++) {
        if (!used.has(i)) return i;
    }
    throw new Error('Subnet WireGuard penuh (maksimal 253 router cabang).');
}

/**
 * Generate script RouterOS v7 siap copy-paste untuk MikroTik Cabang.
 */
function buildBranchScript({
    branchName,
    interfaceName,
    clientPrivateKey,
    hubPublicKey,
    endpointHost,
    listenPort,
    tunnelIp,
    subnetPrefix,
    apiPort,
    apiUser,
    apiPass,
    virtualSubnet,
    remoteLocalSubnet
}) {
    const safeName = sanitizeRosStr(branchName, 40);
    const safeIf = sanitizeRosStr(interfaceName, 32) || 'wg-billing';
    const lines = [
        `# ============================================================`,
        `# AUTO WIREGUARD SCRIPT — ${safeName}`,
        `# Paste langsung di Terminal MikroTik Cabang (RouterOS v7+)`,
        `# ============================================================`,
        `/interface wireguard add name="${safeIf}" private-key="${clientPrivateKey}" mtu=1420 comment="Tunnel ke Billing Pusat"`,
        `/interface wireguard peers add interface="${safeIf}" public-key="${hubPublicKey}" endpoint-address=${endpointHost} endpoint-port=${listenPort} allowed-address=${subnetPrefix}.0/24 persistent-keepalive=25s comment="Hub Billing Pusat"`,
        `/ip address add address=${tunnelIp}/24 interface="${safeIf}" comment="IP Tunnel Billing"`,
        `/ip firewall filter add chain=input in-interface="${safeIf}" action=accept place-before=0 comment="Allow Billing WireGuard"`,
        `/ip service set api disabled=no port=${apiPort}`,
        `/snmp set enabled=yes`,
        `/snmp community set [find default=yes] read-access=yes write-access=no`
    ];

    if (apiUser && apiPass) {
        lines.push(`# (Opsional) Buat user khusus billing jika belum ada:`);
        lines.push(`:if ([:len [/user find name="${sanitizeRosStr(apiUser, 32)}"]] = 0) do={ /user add name="${sanitizeRosStr(apiUser, 32)}" password="${sanitizeRosStr(apiPass, 64)}" group=full comment="MediaTech Billing" }`);
    }

    if (virtualSubnet && remoteLocalSubnet) {
        lines.push('');
        lines.push(`# ============================================================`);
        lines.push(`# REMOTE MODEM / OLT ANTI-BENTROK (NETMAP 1:1)`);
        lines.push(`# Akses dari Pusat/Billing: ${virtualSubnet} -> otomatis ke ${remoteLocalSubnet} di cabang`);
        lines.push(`# Contoh: jika modem di cabang IP .10, akses dari pusat pakai IP virtual .10`);
        lines.push(`# ============================================================`);
        lines.push(`/ip firewall nat add chain=dstnat in-interface="${safeIf}" dst-address=${virtualSubnet} action=netmap to-addresses=${remoteLocalSubnet} comment="MTBilling-WG Netmap Remote Modem"`);
        lines.push(`/ip firewall nat add chain=srcnat src-address=${subnetPrefix}.0/24 dst-address=${remoteLocalSubnet} action=masquerade comment="MTBilling-WG Masq Remote Modem"`);
    }

    return lines.join('\n');
}

/**
 * Provision router cabang baru secara otomatis:
 * 1. Pastikan Hub WireGuard siap di MikroTik Pusat
 * 2. Generate keypair X25519 + alokasi IP tunnel
 * 3. Tambah Peer (+ route virtual subnet jika diisi) di MikroTik Pusat
 * 4. Simpan ke tabel `routers` & `wireguard_peers`
 * 5. Return script copy-paste untuk MikroTik Cabang
 */
async function provisionBranchRouter(input = {}) {
    await ensureTable();
    const branchName = sanitizeRosStr(input.name || input.branch_name, 48);
    if (!branchName) throw new Error('Nama router cabang wajib diisi.');

    const apiPort = Number(input.api_port) || 8728;
    const apiUser = sanitizeRosStr(input.username || 'billing', 32);
    const apiPass = String(input.password || '').trim();
    if (!apiPass) throw new Error('Password API MikroTik cabang wajib diisi.');

    const remoteLocalSubnet = String(input.remote_local_subnet || '').trim();
    if (remoteLocalSubnet && !/^\d{1,3}(\.\d{1,3}){3}\/24$/.test(remoteLocalSubnet)) {
        throw new Error('Format subnet lokal cabang harus CIDR /24 (contoh: 192.168.1.0/24).');
    }

    const hub = await ensureHubInterface({
        hub_router_id: input.hub_router_id,
        endpoint_host: input.endpoint_host,
        listen_port: input.listen_port,
        interface_name: input.interface_name
    });
    const cfg = hub.config;
    const hubRouter = await resolveHubRouter(cfg.hub_router_id);
    const conn = await mikrotik.getMikrotikConnection(hubRouter);
    if (!conn) throw new Error('Gagal membuka koneksi API ke MikroTik Pusat.');

    const octet = await allocateNextOctet(cfg.subnet_prefix, conn, cfg.interface_name);
    const tunnelIp = `${cfg.subnet_prefix}.${octet}`;
    const virtualSubnet = remoteLocalSubnet ? `10.200.${octet}.0/24` : null;
    const { privateKey: clientPrivateKey, publicKey: clientPublicKey } = generateKeyPair();

    const allowedAddress = virtualSubnet ? `${tunnelIp}/32,${virtualSubnet}` : `${tunnelIp}/32`;

    // 1. Tambah Peer di MikroTik Pusat
    await conn.write('/interface/wireguard/peers/add', [
        `=interface=${cfg.interface_name}`,
        `=public-key=${clientPublicKey}`,
        `=allowed-address=${allowedAddress}`,
        `=comment=MTBilling: ${branchName}`
    ]);

    // Ambil .id peer yang baru dibuat
    const peersAfter = await conn.write('/interface/wireguard/peers/print', [`?interface=${cfg.interface_name}`]).catch(() => []);
    const createdPeer = (peersAfter || []).find((p) => p['public-key'] === clientPublicKey);
    const hubPeerRosId = createdPeer ? createdPeer['.id'] : null;

    // 2. Jika ada virtualSubnet, tambah static route di MikroTik Pusat agar server billing bisa langsung menjangkau 10.200.X.0/24
    if (virtualSubnet) {
        await conn.write('/ip/route/add', [
            `=dst-address=${virtualSubnet}`,
            `=gateway=${tunnelIp}`,
            `=comment=MTBilling-WG: ${branchName}`
        ]).catch((e) => logger.warn(`[WG-HUB] Route add warning: ${e.message}`));
    }

    // 3. Simpan router cabang ke tabel `routers`
    const desc = [
        'Auto WireGuard Tunnel',
        virtualSubnet ? `Remote Modem: ${virtualSubnet} -> ${remoteLocalSubnet}` : null
    ].filter(Boolean).join(' | ');

    const routerInsert = await db.dbRun(
        `INSERT INTO routers (name, ip_address, api_port, username, password, description, is_active, auth_mode)
         VALUES (?, ?, ?, ?, ?, ?, 1, 'mikrotik')`,
        [branchName, tunnelIp, apiPort, apiUser, apiPass, desc]
    );
    const routerId = routerInsert && routerInsert.lastID ? routerInsert.lastID : null;

    // 4. Simpan ke tabel `wireguard_peers`
    await db.dbRun(
        `INSERT INTO wireguard_peers (router_id, hub_router_id, branch_name, tunnel_ip, client_public_key, hub_peer_ros_id, virtual_subnet, remote_local_subnet, api_port)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [routerId, hubRouter.id, branchName, tunnelIp, clientPublicKey, hubPeerRosId, virtualSubnet, remoteLocalSubnet || null, apiPort]
    );

    const script = buildBranchScript({
        branchName,
        interfaceName: cfg.interface_name,
        clientPrivateKey,
        hubPublicKey: cfg.hub_public_key,
        endpointHost: cfg.endpoint_host,
        listenPort: cfg.listen_port,
        tunnelIp,
        subnetPrefix: cfg.subnet_prefix,
        apiPort,
        apiUser,
        apiPass,
        virtualSubnet,
        remoteLocalSubnet
    });

    return {
        router_id: routerId,
        branch_name: branchName,
        tunnel_ip: tunnelIp,
        virtual_subnet: virtualSubnet,
        remote_local_subnet: remoteLocalSubnet || null,
        client_public_key: clientPublicKey,
        hub_endpoint: `${cfg.endpoint_host}:${cfg.listen_port}`,
        script
    };
}

/**
 * Daftar semua peer WireGuard + status handshake live dari MikroTik Pusat.
 */
async function listPeersWithLiveStatus() {
    await ensureTable();
    const cfg = getHubConfig();
    const peers = await db.dbAll('SELECT * FROM wireguard_peers ORDER BY id DESC');
    const liveMap = new Map();

    if (cfg.hub_router_id && peers && peers.length > 0) {
        try {
            const hubRouter = await resolveHubRouter(cfg.hub_router_id);
            const conn = await mikrotik.getMikrotikConnection(hubRouter);
            if (conn) {
                const rosPeers = await conn.write('/interface/wireguard/peers/print', [`?interface=${cfg.interface_name}`]).catch(() => []);
                for (const rp of (rosPeers || [])) {
                    liveMap.set(rp['public-key'], {
                        ros_id: rp['.id'],
                        last_handshake: rp['last-handshake'] || null,
                        rx_bytes: Number(rp.rx || 0),
                        tx_bytes: Number(rp.tx || 0),
                        endpoint: rp['current-endpoint-address'] ? `${rp['current-endpoint-address']}:${rp['current-endpoint-port'] || ''}` : null
                    });
                }
            }
        } catch (err) {
            logger.warn(`[WG-HUB] Live peer status skipped: ${err.message}`);
        }
    }

    return {
        config: cfg,
        peers: (peers || []).map((p) => {
            const live = liveMap.get(p.client_public_key) || null;
            return {
                ...p,
                live_handshake: live ? live.last_handshake : null,
                live_endpoint: live ? live.endpoint : null,
                live_rx_bytes: live ? live.rx_bytes : 0,
                live_tx_bytes: live ? live.tx_bytes : 0
            };
        })
    };
}

/**
 * Hapus peer WireGuard dari MikroTik Pusat (beserta route virtual subnet) dan dari SQLite.
 */
async function deletePeer(peerId) {
    await ensureTable();
    const peer = await db.dbGet('SELECT * FROM wireguard_peers WHERE id = ?', [Number(peerId)]);
    if (!peer) throw new Error('Peer WireGuard tidak ditemukan.');

    try {
        const hubRouter = await resolveHubRouter(peer.hub_router_id);
        const conn = await mikrotik.getMikrotikConnection(hubRouter);
        if (conn) {
            const rosPeers = await conn.write('/interface/wireguard/peers/print').catch(() => []);
            const target = (rosPeers || []).find((rp) => rp['public-key'] === peer.client_public_key);
            if (target && target['.id']) {
                await conn.write('/interface/wireguard/peers/remove', [`=.id=${target['.id']}`]);
            }
            if (peer.virtual_subnet) {
                const routes = await conn.write('/ip/route/print', [`?dst-address=${peer.virtual_subnet}`]).catch(() => []);
                for (const rt of (routes || [])) {
                    if (rt['.id'] && String(rt.comment || '').includes('MTBilling-WG')) {
                        await conn.write('/ip/route/remove', [`=.id=${rt['.id']}`]).catch(() => {});
                    }
                }
            }
        }
    } catch (err) {
        logger.warn(`[WG-HUB] Cleanup peer di MikroTik Pusat warning: ${err.message}`);
    }

    await db.dbRun('DELETE FROM wireguard_peers WHERE id = ?', [peer.id]);
    return { deleted: true, peer };
}

module.exports = {
    generateKeyPair,
    buildBranchScript,
    ensureTable,
    getHubConfig,
    saveHubConfig,
    ensureHubInterface,
    provisionBranchRouter,
    listPeersWithLiveStatus,
    deletePeer
};
