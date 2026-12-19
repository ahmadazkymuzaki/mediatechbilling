/**
 * Auto WireGuard Hub Service (Option A: WireGuard Server on Central MikroTik RouterOS v7+)
 * - Generates RFC 7748 X25519 WireGuard keypairs natively in Node.js (zero external binary deps).
 * - Automates Hub interface setup + Peer provisioning on the central MikroTik via RouterOS API.
 * - Supports optional 1:1 Netmap Virtual Subnet (10.200.<X>.0/24 -> branch local subnet) so
 *   modems/OLTs behind a branch router can be reached even when the branch uses the SAME IP
 *   segment as the central office.
 */
const crypto = require('crypto');
const QRCode = require('qrcode');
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
            peer_type TEXT NOT NULL DEFAULT 'router',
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
    // Backward-compatible migration for existing DBs
    const cols = await db.dbAll('PRAGMA table_info(wireguard_peers)').catch(() => []);
    if (!cols.some((c) => c.name === 'peer_type')) {
        await db.dbRun("ALTER TABLE wireguard_peers ADD COLUMN peer_type TEXT NOT NULL DEFAULT 'router'").catch(() => {});
    }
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

    // 1. Cek apakah interface WireGuard sudah ada; jika belum, pilih port UDP bebas otomatis (anti bentrok!)
    const wgList = await conn.write('/interface/wireguard/print').catch(() => []);
    let wg = (wgList || []).find((i) => i.name === cfg.interface_name);

    const usedPorts = new Set(
        (wgList || [])
            .filter((i) => i.name !== cfg.interface_name)
            .map((i) => Number(i['listen-port']))
            .filter((p) => Number.isFinite(p) && p > 0)
    );

    let chosenPort = Number(cfg.listen_port) || 51820;
    if (!wg) {
        while (usedPorts.has(chosenPort) && chosenPort < 65000) {
            chosenPort++;
        }
        logger.info(`[WG-HUB] Membuat interface WireGuard "${cfg.interface_name}" (UDP ${chosenPort}, auto anti-bentrok) di ${hubRouter.name}...`);
        await conn.write('/interface/wireguard/add', [
            `=name=${cfg.interface_name}`,
            `=listen-port=${chosenPort}`,
            `=mtu=1420`,
            `=comment=MediaTech Billing Auto-WireGuard Hub`
        ]);
        const refreshed = await conn.write('/interface/wireguard/print');
        wg = (refreshed || []).find((i) => i.name === cfg.interface_name);
    }
    if (!wg || !wg['public-key']) {
        throw new Error('MikroTik Pusat tidak mengembalikan public-key WireGuard (pastikan RouterOS v7+).');
    }

    // 2. Pastikan IP address Hub (misal 10.100.0.1/24) terpasang & tidak bentrok dengan interface lain
    const addrs = await conn.write('/ip/address/print').catch(() => []);
    let activeSubnetPrefix = cfg.subnet_prefix;
    const existingWgAddr = (addrs || []).find((a) => a.interface === cfg.interface_name && a.address);
    if (existingWgAddr) {
        const m = String(existingWgAddr.address).match(/^(\d+\.\d+\.\d+)\./);
        if (m) activeSubnetPrefix = m[1];
    } else {
        const usedPrefixes = new Set(
            (addrs || [])
                .map((a) => {
                    const m = String(a.address || '').match(/^(\d+\.\d+\.\d+)\./);
                    return m ? m[1] : null;
                })
                .filter(Boolean)
        );
        let secondOctet = Number(activeSubnetPrefix.split('.')[1]) || 100;
        while (usedPrefixes.has(activeSubnetPrefix) && secondOctet < 250) {
            secondOctet++;
            activeSubnetPrefix = `10.${secondOctet}.0`;
        }
        await conn.write('/ip/address/add', [
            `=address=${activeSubnetPrefix}.1/24`,
            `=interface=${cfg.interface_name}`,
            `=comment=MediaTech Billing WG Hub`
        ]);
    }
    const hubAddr = `${activeSubnetPrefix}.1/24`;

    // 3. Pastikan Firewall Input mengizinkan UDP listen_port
    const actualPort = Number(wg['listen-port']) || chosenPort;
    const fwRules = await conn.write('/ip/firewall/filter/print', ['?chain=input']).catch(() => []);
    const hasFw = (fwRules || []).some((r) => String(r.comment || '').includes('MTBilling-WG-Hub'));
    if (!hasFw) {
        await conn.write('/ip/firewall/filter/add', [
            '=chain=input',
            '=protocol=udp',
            `=dst-port=${actualPort}`,
            '=action=accept',
            '=place-before=0',
            '=comment=MTBilling-WG-Hub Allow WireGuard'
        ]).catch((e) => logger.warn(`[WG-HUB] Firewall rule optional skip: ${e.message}`));
    }

    // 4. Pastikan NAT Masquerade ke out-interface=wg-billing aktif agar PC Admin / LAN / Server Billing / VPN-Mediatech
    //    muncul sebagai 10.100.0.1 di sisi cabang (sesuai allowed-address=10.100.0.0/24, langsung bisa WinBox/API/Netmap!)
    const natRules = await conn.write('/ip/firewall/nat/print', ['?chain=srcnat']).catch(() => []);
    const hasWgMasq = (natRules || []).some(
        (r) => r['out-interface'] === cfg.interface_name && r.action === 'masquerade' && r.disabled !== 'true'
    );
    if (!hasWgMasq) {
        await conn.write('/ip/firewall/nat/add', [
            '=chain=srcnat',
            `=out-interface=${cfg.interface_name}`,
            '=action=masquerade',
            '=comment=MTBilling-WG-Hub Masquerade'
        ]).catch((e) => logger.warn(`[WG-HUB] NAT masquerade optional skip: ${e.message}`));
    }

    const updatedCfg = saveHubConfig({
        hub_router_id: hubRouter.id,
        listen_port: actualPort,
        subnet_prefix: activeSubnetPrefix,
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
 * Parse daftar subnet lokal cabang (dipisah koma atau baris baru, masing-masing CIDR /24).
 */
function parseRemoteSubnets(raw) {
    if (!raw) return [];
    const list = Array.isArray(raw)
        ? raw
        : String(raw).split(/[\n,;]+/);
    const clean = [];
    const seen = new Set();
    for (const item of list) {
        const s = String(item || '').trim();
        if (!s) continue;
        if (!/^\d{1,3}(\.\d{1,3}){3}\/24$/.test(s)) {
            throw new Error(`Format subnet "${s}" harus CIDR /24 (contoh: 192.168.1.0/24).`);
        }
        if (!seen.has(s)) {
            seen.add(s);
            clean.push(s);
        }
    }
    if (clean.length > 20) {
        throw new Error('Maksimal 20 subnet lokal per router cabang.');
    }
    return clean;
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
    netmapPairs = [],
    virtualSubnet,
    remoteLocalSubnet
}) {
    const safeName = sanitizeRosStr(branchName, 40);
    const safeIf = sanitizeRosStr(interfaceName, 32) || 'wg-billing';
    const pairs = Array.isArray(netmapPairs) && netmapPairs.length > 0
        ? netmapPairs
        : (virtualSubnet && remoteLocalSubnet ? [{ virtualSubnet, localSubnet: remoteLocalSubnet }] : []);

    const lines = [
        `# ============================================================`,
        `# AUTO WIREGUARD SCRIPT — ${safeName}`,
        `# Paste langsung di Terminal MikroTik Cabang (RouterOS v7+)`,
        `# ============================================================`,
        `/interface wireguard add name="${safeIf}" private-key="${clientPrivateKey}" mtu=1420 comment="Tunnel ke Billing Pusat"`,
        `/interface wireguard peers add interface="${safeIf}" public-key="${hubPublicKey}" endpoint-address=${endpointHost} endpoint-port=${listenPort} allowed-address=${subnetPrefix}.0/24 persistent-keepalive=25s comment="Hub Billing Pusat"`,
        `/ip address add address=${tunnelIp}/24 interface="${safeIf}" comment="IP Tunnel Billing"`,
        `/ip firewall filter add chain=input in-interface="${safeIf}" action=accept comment="Allow Billing WireGuard"`,
        `:do { /ip firewall filter move [find comment="Allow Billing WireGuard"] destination=0 } on-error={}`,
        `/ip service set api disabled=no port=${apiPort}`,
        `/snmp set enabled=yes`,
        `/snmp community set [find default=yes] read-access=yes write-access=no`
    ];

    if (apiUser && apiPass) {
        lines.push(`# (Opsional) Buat user khusus billing jika belum ada:`);
        lines.push(`:if ([:len [/user find name="${sanitizeRosStr(apiUser, 32)}"]] = 0) do={ /user add name="${sanitizeRosStr(apiUser, 32)}" password="${sanitizeRosStr(apiPass, 64)}" group=full comment="MediaTech Billing" }`);
    }

    if (pairs.length > 0) {
        lines.push('');
        lines.push(`# ============================================================`);
        lines.push(`# REMOTE MODEM / OLT ANTI-BENTROK (NETMAP 1:1 — ${pairs.length} SUBNET)`);
        for (const p of pairs) {
            lines.push(`# ${p.virtualSubnet} -> otomatis ke ${p.localSubnet} di cabang`);
        }
        lines.push(`# ============================================================`);
        for (const p of pairs) {
            lines.push(`/ip firewall nat add chain=dstnat in-interface="${safeIf}" dst-address=${p.virtualSubnet} action=netmap to-addresses=${p.localSubnet} comment="MTBilling-WG Netmap ${p.localSubnet}"`);
            lines.push(`/ip firewall nat add chain=srcnat src-address=${subnetPrefix}.0/24 dst-address=${p.localSubnet} action=masquerade comment="MTBilling-WG Masq ${p.localSubnet}"`);
        }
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

    const remoteSubnets = parseRemoteSubnets(input.remote_local_subnet);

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
    const netmapPairs = remoteSubnets.map((localSubnet, idx) => ({
        virtualSubnet: `10.${200 + idx}.${octet}.0/24`,
        localSubnet
    }));
    const virtualSubnetStr = netmapPairs.length > 0 ? netmapPairs.map((p) => p.virtualSubnet).join(', ') : null;
    const remoteLocalSubnetStr = netmapPairs.length > 0 ? netmapPairs.map((p) => p.localSubnet).join(', ') : null;
    const { privateKey: clientPrivateKey, publicKey: clientPublicKey } = generateKeyPair();

    const allowedAddress = netmapPairs.length > 0
        ? `${tunnelIp}/32,${netmapPairs.map((p) => p.virtualSubnet).join(',')}`
        : `${tunnelIp}/32`;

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

    // 2. Jika ada virtualSubnets, tambah static route di MikroTik Pusat untuk setiap subnet
    for (const pair of netmapPairs) {
        await conn.write('/ip/route/add', [
            `=dst-address=${pair.virtualSubnet}`,
            `=gateway=${tunnelIp}`,
            `=comment=MTBilling-WG: ${branchName} (${pair.localSubnet})`
        ]).catch((e) => logger.warn(`[WG-HUB] Route add warning (${pair.virtualSubnet}): ${e.message}`));
    }

    // 3. Simpan router cabang ke tabel `routers`
    const desc = [
        'Auto WireGuard Tunnel',
        netmapPairs.length > 0 ? `Netmap: ${netmapPairs.map((p) => `${p.virtualSubnet}->${p.localSubnet}`).join('; ')}` : null
    ].filter(Boolean).join(' | ');

    const routerInsert = await db.dbRun(
        `INSERT INTO routers (name, ip_address, api_port, username, password, description, is_active, auth_mode)
         VALUES (?, ?, ?, ?, ?, ?, 1, 'mikrotik')`,
        [branchName, tunnelIp, apiPort, apiUser, apiPass, desc]
    );
    const routerId = routerInsert && routerInsert.lastID ? routerInsert.lastID : null;

    // 4. Simpan ke tabel `wireguard_peers`
    await db.dbRun(
        `INSERT INTO wireguard_peers (router_id, hub_router_id, peer_type, branch_name, tunnel_ip, client_public_key, hub_peer_ros_id, virtual_subnet, remote_local_subnet, api_port)
         VALUES (?, ?, 'router', ?, ?, ?, ?, ?, ?, ?)`,
        [routerId, hubRouter.id, branchName, tunnelIp, clientPublicKey, hubPeerRosId, virtualSubnetStr, remoteLocalSubnetStr, apiPort]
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
        netmapPairs
    });

    return {
        router_id: routerId,
        branch_name: branchName,
        tunnel_ip: tunnelIp,
        virtual_subnet: virtualSubnetStr,
        remote_local_subnet: remoteLocalSubnetStr,
        netmap_pairs: netmapPairs,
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
                const vSubnets = String(peer.virtual_subnet).split(',').map((s) => s.trim()).filter(Boolean);
                for (const vs of vSubnets) {
                    const routes = await conn.write('/ip/route/print', [`?dst-address=${vs}`]).catch(() => []);
                    for (const rt of (routes || [])) {
                        if (rt['.id'] && String(rt.comment || '').includes('MTBilling-WG')) {
                            await conn.write('/ip/route/remove', [`=.id=${rt['.id']}`]).catch(() => {});
                        }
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

/**
 * Generate file konfigurasi WireGuard (.conf) standar untuk aplikasi HP Android/iOS & Laptop.
 */
function buildClientConf({
    clientPrivateKey,
    tunnelIp,
    hubPublicKey,
    endpointHost,
    listenPort,
    allowedIps,
    dns = '1.1.1.1, 8.8.8.8'
}) {
    return [
        '[Interface]',
        `PrivateKey = ${clientPrivateKey}`,
        `Address = ${tunnelIp}/32`,
        `DNS = ${dns}`,
        '',
        '[Peer]',
        `PublicKey = ${hubPublicKey}`,
        `Endpoint = ${endpointHost}:${listenPort}`,
        `AllowedIPs = ${allowedIps}`,
        'PersistentKeepalive = 25'
    ].join('\n');
}

/**
 * Provision Client HP / Laptop (untuk remote jaringan lokal, OLT, MikroTik pusat & cabang).
 * Mengembalikan `.conf` + QR Code Data URL siap scan langsung dari aplikasi WireGuard HP.
 */
async function provisionClientDevice(input = {}) {
    await ensureTable();
    const clientName = sanitizeRosStr(input.name || input.client_name, 48);
    if (!clientName) throw new Error('Nama perangkat client wajib diisi (contoh: HP-Ahmad).');

    const mode = String(input.tunnel_mode || 'split').toLowerCase();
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
    const { privateKey: clientPrivateKey, publicKey: clientPublicKey } = generateKeyPair();

    await conn.write('/interface/wireguard/peers/add', [
        `=interface=${cfg.interface_name}`,
        `=public-key=${clientPublicKey}`,
        `=allowed-address=${tunnelIp}/32`,
        `=comment=MTBilling-Client: ${clientName}`
    ]);

    const peersAfter = await conn.write('/interface/wireguard/peers/print', [`?interface=${cfg.interface_name}`]).catch(() => []);
    const createdPeer = (peersAfter || []).find((p) => p['public-key'] === clientPublicKey);
    const hubPeerRosId = createdPeer ? createdPeer['.id'] : null;

    await db.dbRun(
        `INSERT INTO wireguard_peers (router_id, hub_router_id, peer_type, branch_name, tunnel_ip, client_public_key, hub_peer_ros_id, virtual_subnet, remote_local_subnet, api_port)
         VALUES (NULL, ?, 'client', ?, ?, ?, ?, NULL, NULL, NULL)`,
        [hubRouter.id, clientName, tunnelIp, clientPublicKey, hubPeerRosId]
    );

    let allowedIps = `${cfg.subnet_prefix}.0/24, 10.200.0.0/16, 192.168.0.0/16, 172.16.0.0/12, 10.0.0.0/8`;
    if (mode === 'full') {
        allowedIps = '0.0.0.0/0, ::/0';
    } else if (input.custom_allowed_ips && String(input.custom_allowed_ips).trim()) {
        allowedIps = sanitizeRosStr(input.custom_allowed_ips, 200);
    }

    const conf = buildClientConf({
        clientPrivateKey,
        tunnelIp,
        hubPublicKey: cfg.hub_public_key,
        endpointHost: cfg.endpoint_host,
        listenPort: cfg.listen_port,
        allowedIps
    });

    const qrDataUrl = await QRCode.toDataURL(conf, { width: 260, margin: 2 });
    const fileName = `${clientName.replace(/[^a-zA-Z0-9_-]/g, '_')}.conf`;

    return {
        client_name: clientName,
        tunnel_ip: tunnelIp,
        hub_endpoint: `${cfg.endpoint_host}:${cfg.listen_port}`,
        allowed_ips: allowedIps,
        conf,
        file_name: fileName,
        qr_data_url: qrDataUrl
    };
}

/**
 * Ambil pasangan Netmap 1:1 [{ virtualSubnet, localSubnet }] untuk satu router_id.
 */
async function getNetmapPairsForRouter(routerId) {
    if (!routerId) return [];
    await ensureTable();
    const peer = await db.dbGet(
        'SELECT virtual_subnet, remote_local_subnet FROM wireguard_peers WHERE router_id = ? ORDER BY id DESC LIMIT 1',
        [Number(routerId)]
    ).catch(() => null);
    if (!peer || !peer.virtual_subnet || !peer.remote_local_subnet) return [];

    const vList = String(peer.virtual_subnet).split(',').map((s) => s.trim()).filter(Boolean);
    const lList = String(peer.remote_local_subnet).split(',').map((s) => s.trim()).filter(Boolean);
    const pairs = [];
    for (let i = 0; i < Math.min(vList.length, lList.length); i++) {
        pairs.push({ virtualSubnet: vList[i], localSubnet: lList[i] });
    }
    return pairs;
}

/**
 * Terjemahkan IP lokal cabang (mis. 10.20.20.45) ke IP virtual Netmap (mis. 10.200.2.45).
 */
function translateToVirtualIp(localIp, pairs = []) {
    if (!localIp || !Array.isArray(pairs) || pairs.length === 0) return null;
    const m = String(localIp).trim().match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    const prefix = m[1];
    const host = m[2];
    for (const p of pairs) {
        const lm = String(p.localSubnet || '').match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d+\/24$/);
        const vm = String(p.virtualSubnet || '').match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d+\/24$/);
        if (lm && vm && lm[1] === prefix) {
            return `${vm[1]}.${host}`;
        }
    }
    return null;
}

/**
 * Tambah 1 atau lebih subnet lokal baru ke peer WireGuard cabang yang sudah ada
 * (tanpa menghapus/mengulang tunnel). Otomatis update Hub Peer, Route Pusat, DB,
 * dan kembalikan script NAT tambahan untuk di-paste di MikroTik cabang.
 */
async function addSubnetsToPeer(peerId, rawSubnets) {
    await ensureTable();
    const peer = await db.dbGet('SELECT * FROM wireguard_peers WHERE id = ?', [Number(peerId)]);
    if (!peer) throw new Error('Peer WireGuard tidak ditemukan.');
    if (peer.peer_type === 'client') throw new Error('Penambahan subnet Netmap hanya untuk peer Router Cabang.');

    const incoming = parseRemoteSubnets(rawSubnets);
    if (incoming.length === 0) throw new Error('Masukkan minimal 1 subnet CIDR /24 (contoh: 192.168.88.0/24).');

    const existingVirt = String(peer.virtual_subnet || '').split(',').map((s) => s.trim()).filter(Boolean);
    const existingLocal = String(peer.remote_local_subnet || '').split(',').map((s) => s.trim()).filter(Boolean);
    const existingLocalSet = new Set(existingLocal);

    const toAddLocal = incoming.filter((s) => !existingLocalSet.has(s));
    if (toAddLocal.length === 0) {
        throw new Error('Semua subnet yang dimasukkan sudah terdaftar pada router cabang ini.');
    }
    if (existingLocal.length + toAddLocal.length > 20) {
        throw new Error('Total subnet melebihi batas maksimal 20 subnet per router cabang.');
    }

    const octet = Number(String(peer.tunnel_ip).split('.')[3]);
    const cfg = getHubConfig();
    const hubRouter = await resolveHubRouter(peer.hub_router_id);
    const conn = await mikrotik.getMikrotikConnection(hubRouter);
    if (!conn) throw new Error('Gagal membuka koneksi API ke MikroTik Pusat.');

    const usedSecondOctets = new Set(
        existingVirt.map((v) => Number(String(v).split('.')[1])).filter((n) => Number.isFinite(n))
    );
    const addedPairs = [];
    let nextSecond = 200;
    for (const localSubnet of toAddLocal) {
        while (usedSecondOctets.has(nextSecond) && nextSecond < 250) nextSecond++;
        usedSecondOctets.add(nextSecond);
        addedPairs.push({
            virtualSubnet: `10.${nextSecond}.${octet}.0/24`,
            localSubnet
        });
    }

    const allVirt = [...existingVirt, ...addedPairs.map((p) => p.virtualSubnet)];
    const allLocal = [...existingLocal, ...addedPairs.map((p) => p.localSubnet)];
    const allowedAddress = `${peer.tunnel_ip}/32,${allVirt.join(',')}`;

    // 1. Update allowed-address Peer di MikroTik Pusat
    const rosPeers = await conn.write('/interface/wireguard/peers/print', [`?interface=${cfg.interface_name}`]).catch(() => []);
    const target = (rosPeers || []).find((rp) => rp['public-key'] === peer.client_public_key);
    if (target && target['.id']) {
        await conn.write('/interface/wireguard/peers/set', [
            `=.id=${target['.id']}`,
            `=allowed-address=${allowedAddress}`
        ]);
    }

    // 2. Tambah static route di MikroTik Pusat untuk setiap subnet baru
    for (const p of addedPairs) {
        await conn.write('/ip/route/add', [
            `=dst-address=${p.virtualSubnet}`,
            `=gateway=${peer.tunnel_ip}`,
            `=comment=MTBilling-WG: ${peer.branch_name} (${p.localSubnet})`
        ]).catch((e) => logger.warn(`[WG-HUB] Route add warning (${p.virtualSubnet}): ${e.message}`));
    }

    // 3. Simpan ke SQLite
    await db.dbRun(
        'UPDATE wireguard_peers SET virtual_subnet = ?, remote_local_subnet = ? WHERE id = ?',
        [allVirt.join(', '), allLocal.join(', '), peer.id]
    );

    // 4. Generate script NAT tambahan khusus subnet baru untuk di-paste di MikroTik cabang
    const safeIf = sanitizeRosStr(cfg.interface_name, 32) || 'wg-billing';
    const scriptLines = [
        `# Tambahan Netmap Remote Modem untuk ${peer.branch_name} (paste di Terminal cabang):`,
        ...addedPairs.flatMap((p) => [
            `# ${p.virtualSubnet} -> ${p.localSubnet}`,
            `/ip firewall nat add chain=dstnat in-interface="${safeIf}" dst-address=${p.virtualSubnet} action=netmap to-addresses=${p.localSubnet} comment="MTBilling-WG Netmap ${p.localSubnet}"`,
            `/ip firewall nat add chain=srcnat src-address=${cfg.subnet_prefix}.0/24 dst-address=${p.localSubnet} action=masquerade comment="MTBilling-WG Masq ${p.localSubnet}"`
        ])
    ];

    return {
        peer_id: peer.id,
        branch_name: peer.branch_name,
        added_pairs: addedPairs,
        script: scriptLines.join('\n')
    };
}

module.exports = {
    generateKeyPair,
    buildBranchScript,
    buildClientConf,
    getNetmapPairsForRouter,
    translateToVirtualIp,
    ensureTable,
    getHubConfig,
    saveHubConfig,
    ensureHubInterface,
    provisionBranchRouter,
    provisionClientDevice,
    addSubnetsToPeer,
    listPeersWithLiveStatus,
    deletePeer
};
