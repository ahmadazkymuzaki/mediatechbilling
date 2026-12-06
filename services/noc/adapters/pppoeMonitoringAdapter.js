/**
 * PppoeMonitoringAdapter — Pencarian & Troubleshooting Pelanggan Khusus NOC
 * Hanya mengekspos informasi operasional jaringan (TIDAK mengekspos data tagihan, harga, atau mengubah billing).
 */
const billingManager = require('../../../config/billing');

const db = () => billingManager.db;
const dbAll = (sql, params = []) => new Promise((resolve, reject) =>
    db().all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
const dbGet = (sql, params = []) => new Promise((resolve, reject) =>
    db().get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null))));

function maskPhoneForNoc(phone) {
    const s = String(phone || '').trim();
    if (s.length <= 6) return s || '-';
    return s.slice(0, 4) + '****' + s.slice(-3);
}

async function searchCustomersForNoc(query, limit = 30) {
    const q = String(query || '').trim();
    const max = Math.min(Math.max(Number(limit) || 30, 1), 100);
    const params = [];
    let where = '1=1';

    if (q) {
        const like = `%${q.toLowerCase()}%`;
        where = `(
            LOWER(c.name) LIKE ? OR
            CAST(c.id AS TEXT) LIKE ? OR
            LOWER(COALESCE(c.username, '')) LIKE ? OR
            LOWER(COALESCE(c.pppoe_username, '')) LIKE ? OR
            LOWER(COALESCE(c.phone, '')) LIKE ? OR
            LOWER(COALESCE(c.assigned_ip, '')) LIKE ? OR
            LOWER(COALESCE(c.static_ip, '')) LIKE ? OR
            LOWER(COALESCE(c.onu_sn, '')) LIKE ? OR
            LOWER(COALESCE(c.mac_address, '')) LIKE ?
        )`;
        params.push(like, like, like, like, like, like, like, like, like);
    }
    params.push(max);

    const rows = await dbAll(
        `SELECT
            c.id, c.name, c.username, c.phone, c.status, c.address,
            c.pppoe_username, c.assigned_ip, c.static_ip, c.mac_address,
            c.onu_sn, c.onu_index, c.olt_id, c.router_id, c.odp_id, c.coverage_area_id,
            c.is_online, c.last_seen,
            p.name AS package_name, p.speed AS package_speed,
            r.name AS router_name, r.ip_address AS router_ip,
            o.name AS olt_name, o.ip_address AS olt_ip,
            ca.name AS area_name,
            odp.name AS odp_name
         FROM customers c
         LEFT JOIN packages p ON p.id = c.package_id
         LEFT JOIN routers r ON r.id = c.router_id
         LEFT JOIN olts o ON o.id = c.olt_id
         LEFT JOIN coverage_areas ca ON ca.id = c.coverage_area_id
         LEFT JOIN odps odp ON odp.id = c.odp_id
         WHERE ${where}
         ORDER BY c.id DESC
         LIMIT ?`,
        params
    );

    return rows.map((r) => ({
        id: r.id,
        name: r.name,
        username: r.username,
        phone_masked: maskPhoneForNoc(r.phone),
        service_status: r.status,
        address: r.address || '-',
        package_name: r.package_name || '-',
        package_speed: r.package_speed || '-',
        pppoe_username: r.pppoe_username || '-',
        ip_address: r.assigned_ip || r.static_ip || '-',
        mac_address: r.mac_address || '-',
        pppoe_status: r.is_online === 1 ? 'online' : (r.is_online === 0 ? 'offline' : 'unknown'),
        last_seen: r.last_seen || null,
        router: r.router_id ? { id: r.router_id, name: r.router_name, ip: r.router_ip } : null,
        olt: r.olt_id ? { id: r.olt_id, name: r.olt_name, ip: r.olt_ip } : null,
        onu_sn: r.onu_sn || '-',
        onu_index: r.onu_index || '-',
        odp_name: r.odp_name || '-',
        area_name: r.area_name || '-'
    }));
}

async function getCustomerOperationalDetail(customerId) {
    const list = await searchCustomersForNoc(String(customerId), 5);
    const customer = list.find((c) => Number(c.id) === Number(customerId));
    if (!customer) return null;

    // Cari optical power aktual dari tabel olt_onus bila ada
    let onuOptical = null;
    if (customer.onu_sn !== '-' || customer.onu_index !== '-') {
        try {
            onuOptical = await dbGet(
                `SELECT status, rx_power, tx_power, updated_at FROM olt_onus
                 WHERE (sn = ? AND ? != '-') OR (onu_index = ? AND ? != '-') LIMIT 1`,
                [customer.onu_sn, customer.onu_sn, customer.onu_index, customer.onu_index]
            );
        } catch (_) {}
    }

    // Riwayat incident terkait pelanggan
    const incidents = await dbAll(
        `SELECT i.id, i.incident_number, i.title, i.category, i.priority, i.status, i.occurred_at, i.resolved_at
         FROM noc_incidents i
         INNER JOIN noc_incident_customers ic ON ic.incident_id = i.id
         WHERE ic.customer_id = ?
         ORDER BY i.occurred_at DESC
         LIMIT 15`,
        [customer.id]
    ).catch(() => []);

    // Riwayat tindakan NOC terhadap pelanggan (mis. disconnect PPPoE)
    const actions = await dbAll(
        `SELECT id, command_key, status, requested_by, reason, result_summary, created_at, executed_at
         FROM noc_device_commands
         WHERE target_ref = ? OR params_json LIKE ?
         ORDER BY created_at DESC
         LIMIT 15`,
        [customer.pppoe_username, `%${customer.pppoe_username}%`]
    ).catch(() => []);

    return {
        customer,
        optical: onuOptical ? {
            status: onuOptical.status || 'unknown',
            rx_power: onuOptical.rx_power ?? null,
            tx_power: onuOptical.tx_power ?? null,
            updated_at: onuOptical.updated_at || null
        } : null,
        incidents,
        actions
    };
}

module.exports = {
    searchCustomersForNoc,
    getCustomerOperationalDetail
};
