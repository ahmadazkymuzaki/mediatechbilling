/**
 * UpstreamMonitoringAdapter — Metro & Upstream Multi-Target Reachability Monitor
 * - Mendukung lebih dari satu target IP agar tidak menyimpulkan Metro down hanya karena 1 host gagal merespons.
 * - Bedakan status: online | degraded | offline | unknown | not_configured.
 */
const ping = require('ping');
const billingManager = require('../../../config/billing');

const db = () => billingManager.db;
const dbGet = (sql, params = []) => new Promise((resolve, reject) =>
    db().get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null))));

function parseTargetIps(rawJson, gatewayIp) {
    let list = [];
    try {
        const parsed = JSON.parse(rawJson || '[]');
        if (Array.isArray(parsed)) list = parsed.map((x) => String(x || '').trim()).filter(Boolean);
    } catch (_) {}
    if (list.length === 0 && gatewayIp) list.push(String(gatewayIp).trim());
    return Array.from(new Set(list)).slice(0, 6);
}

async function probeHost(host) {
    try {
        const res = await ping.promise.probe(host, {
            timeout: 2,
            min_reply: 1
        });
        const alive = Boolean(res && res.alive);
        const latency = alive && res.time && res.time !== 'unknown' ? Number(res.time) : null;
        return { host, alive, latency_ms: Number.isFinite(latency) ? latency : null };
    } catch (_) {
        return { host, alive: false, latency_ms: null };
    }
}

async function pollTarget(targetRow) {
    const hosts = parseTargetIps(targetRow.target_ips_json, targetRow.gateway_ip);
    if (hosts.length === 0) {
        return {
            status: 'not_configured',
            latency_ms: null,
            packet_loss: null,
            targets_reachable: 0,
            targets_total: 0,
            rx_bps: null,
            tx_bps: null,
            utilization_pct: null,
            error: 'Belum ada IP target monitoring yang dikonfigurasi.'
        };
    }

    const results = await Promise.all(hosts.map(probeHost));
    const reachable = results.filter((r) => r.alive);
    const lossPct = Math.round(((hosts.length - reachable.length) / hosts.length) * 1000) / 10;
    const validLatencies = reachable.map((r) => r.latency_ms).filter((v) => v !== null);
    const avgLatency = validLatencies.length > 0
        ? Math.round((validLatencies.reduce((a, b) => a + b, 0) / validLatencies.length) * 10) / 10
        : null;

    // Cek metrik interface router jika terhubung ke router & interface
    let rxBps = null;
    let txBps = null;
    let utilPct = null;
    if (targetRow.router_id && targetRow.interface_name) {
        const dev = await dbGet(
            "SELECT id FROM noc_devices WHERE external_ref_table = 'routers' AND external_ref_id = ?",
            [targetRow.router_id]
        );
        if (dev) {
            const iface = await dbGet(
                'SELECT rx_bps, tx_bps FROM noc_interface_metrics WHERE device_id = ? AND interface_name = ?',
                [dev.id, targetRow.interface_name]
            );
            if (iface) {
                rxBps = Number(iface.rx_bps) || 0;
                txBps = Number(iface.tx_bps) || 0;
                if (targetRow.bandwidth_mbps && Number(targetRow.bandwidth_mbps) > 0) {
                    const maxBps = Number(targetRow.bandwidth_mbps) * 1000000;
                    utilPct = Math.min(100, Math.round((Math.max(rxBps, txBps) / maxBps) * 1000) / 10);
                }
            }
        }
    }

    let status = 'online';
    if (reachable.length === 0) {
        status = 'offline';
    } else if (reachable.length < hosts.length || (avgLatency !== null && avgLatency >= 120) || lossPct >= 10) {
        // Hanya sebagian target unreachable atau latency tinggi => degraded (bukan langsung Metro down!)
        status = 'degraded';
    }

    return {
        status,
        latency_ms: avgLatency,
        packet_loss: lossPct,
        targets_reachable: reachable.length,
        targets_total: hosts.length,
        rx_bps: rxBps,
        tx_bps: txBps,
        utilization_pct: utilPct,
        probes: results,
        error: reachable.length === 0 ? 'Semua target monitoring tidak merespons.' : null
    };
}

module.exports = {
    parseTargetIps,
    pollTarget
};
