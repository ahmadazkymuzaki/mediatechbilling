/**
 * Data penjualan voucher hotspot publik, terpisah dari pelanggan bulanan.
 *
 * voucher_purchases tetap menjadi catatan pesanan yang dipakai webhook. Tabel di
 * sini (pembeli, transaksi, voucher terbit, riwayat) diturunkan darinya secara
 * idempoten: sync() boleh dipanggil berulang tanpa menggandakan data.
 */
const fs = require('fs');
const path = require('path');
const billingManager = require('../config/billing');
const logger = require('../config/logger');

const SCHEMA_FILE = path.join(__dirname, '../migrations/voucher_buyer_separation.sql');
const PAGE_SIZE = 25;
// Waktu disimpan UTC; laporan memakai WIB seperti bagian lain aplikasi
const LOCAL = (column) => `datetime(${column}, '+7 hours')`;
// Transaksi menunggu yang batas waktunya lewat dianggap kedaluwarsa
const PAYMENT_STATE = `CASE WHEN t.payment_status = 'pending' AND t.expires_at IS NOT NULL
    AND t.expires_at < datetime('now') THEN 'expired' ELSE t.payment_status END`;

function query(method, sql, params = []) {
    return new Promise((resolve, reject) => {
        if (method === 'run') {
            billingManager.db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
        } else if (method === 'exec') {
            billingManager.db.exec(sql, (err) => (err ? reject(err) : resolve()));
        } else {
            billingManager.db[method](sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
        }
    });
}
const get = (sql, params) => query('get', sql, params);
const all = (sql, params) => query('all', sql, params);
const run = (sql, params) => query('run', sql, params);

let schemaReady = null;
function ensureSchema() {
    if (!schemaReady) {
        schemaReady = query('exec', fs.readFileSync(SCHEMA_FILE, 'utf8')).catch((error) => {
            schemaReady = null;
            throw error;
        });
    }
    return schemaReady;
}

function normalizePhone(value) {
    const digits = String(value || '').replace(/\D/g, '');
    if (digits.startsWith('0')) return `62${digits.slice(1)}`;
    if (digits.startsWith('8')) return `62${digits}`;
    return digits;
}

function parseJson(text, fallback) {
    try {
        return JSON.parse(text) || fallback;
    } catch (_) {
        return fallback;
    }
}

async function upsertCustomer(name, phone, purchaseId) {
    const whatsapp = normalizePhone(phone) || `tanpa-nomor-${purchaseId}`;
    await run(`INSERT INTO voucher_customers (name, whatsapp) VALUES (?, ?)
               ON CONFLICT(whatsapp) DO NOTHING`, [String(name || 'Tanpa nama').trim().slice(0, 100), whatsapp]);
    return get('SELECT * FROM voucher_customers WHERE whatsapp = ?', [whatsapp]);
}

/** Pesanan lama (sebelum pemisahan) menyimpan data pembayarannya di invoices. */
async function legacyPayment(purchase) {
    if (!purchase.invoice_id) return null;
    return get(`SELECT p.gateway, p.payment_type, p.payment_url, p.payment_data, i.status AS invoice_status, i.payment_date
                FROM invoices i LEFT JOIN payment_gateway_transactions p ON p.invoice_id = i.id
                WHERE i.invoice_number = ? ORDER BY p.id DESC LIMIT 1`, [purchase.invoice_id]);
}

function paymentFields(data) {
    const number = (value) => (value === undefined || value === null || value === '' || isNaN(Number(value)) ? null : Math.round(Number(value)));
    const expired = number(data.expired_time);
    return {
        admin_fee: number(data.fee_customer),
        total_amount: number(data.amount),
        net_amount: number(data.amount_received),
        payment_method: data.payment_name || null,
        expires_at: expired ? new Date(expired * 1000).toISOString().slice(0, 19).replace('T', ' ') : null
    };
}

async function addHistory(transactionId, status, note = null) {
    await run('INSERT INTO voucher_status_history (transaction_id, status, note) VALUES (?, ?, ?)', [transactionId, status, note]);
}

/**
 * Samakan data penjualan dengan satu baris voucher_purchases.
 * extra: { paymentStatus, payment: { gateway, method, url, data }, validity, packageName }
 */
async function sync(purchaseId, extra = {}) {
    await ensureSchema();
    const purchase = await get('SELECT * FROM voucher_purchases WHERE id = ?', [purchaseId]);
    if (!purchase) return null;

    let tx = await get('SELECT * FROM voucher_transactions WHERE purchase_id = ?', [purchase.id]);
    const vouchers = parseJson(purchase.voucher_data, []);

    if (!tx) {
        const buyer = await upsertCustomer(purchase.customer_name, purchase.customer_phone, purchase.id);
        const named = String(purchase.description || '').match(/^Voucher Hotspot (.+?) x\d+$/);
        const inserted = await run(`INSERT OR IGNORE INTO voucher_transactions
                (purchase_id, customer_id, transaction_code, package_id, package_name, quantity, amount, payment_status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', COALESCE(?, datetime('now')))`,
            [purchase.id, buyer.id, purchase.invoice_id || `VCR-${purchase.id}`, purchase.voucher_package,
                extra.packageName || (named ? named[1] : purchase.voucher_package),
                Number(purchase.voucher_quantity) || 1, Math.round(Number(purchase.amount) || 0), purchase.created_at]);
        // Nama pembeli mengikuti pesanan terbaru
        await run("UPDATE voucher_customers SET name = ?, updated_at = datetime('now') WHERE id = ? AND name != ?",
            [String(purchase.customer_name || buyer.name).trim().slice(0, 100), buyer.id, String(purchase.customer_name || buyer.name).trim().slice(0, 100)]);
        tx = await get('SELECT * FROM voucher_transactions WHERE purchase_id = ?', [purchase.id]);
        if (inserted.changes) await addHistory(tx.id, 'pending', 'Pesanan dibuat');

        // Pesanan lama: ambil data pembayaran dari invoice-nya
        const legacy = await legacyPayment(purchase);
        if (legacy) {
            if (!extra.payment && legacy.gateway) {
                extra.payment = { gateway: legacy.gateway, method: legacy.payment_type, url: legacy.payment_url, data: parseJson(legacy.payment_data, {}) };
            }
            if (!extra.paymentStatus && legacy.invoice_status === 'paid') extra.paymentStatus = 'paid';
        }
    }

    if (purchase.invoice_id && tx.transaction_code !== purchase.invoice_id) {
        await run('UPDATE voucher_transactions SET transaction_code = ? WHERE id = ?', [purchase.invoice_id, tx.id]);
    }

    if (extra.payment) {
        const { gateway, method, url, data = {} } = extra.payment;
        const fields = paymentFields(data);
        await run(`UPDATE voucher_transactions SET gateway = ?, payment_method = ?, payment_url = ?, payment_data = ?,
                       admin_fee = ?, total_amount = ?, net_amount = ?, expires_at = ?, updated_at = datetime('now')
                   WHERE id = ?`,
            [gateway || null, fields.payment_method || method || null, url || null, JSON.stringify(data),
                fields.admin_fee, fields.total_amount, fields.net_amount, fields.expires_at, tx.id]);
    }

    // Voucher hanya dibuat setelah pembayaran diterima
    let paymentStatus = extra.paymentStatus
        || ({ completed: 'paid', failed: 'failed', cancelled: 'cancelled' })[purchase.status]
        || (vouchers.length ? 'paid' : null);
    if (paymentStatus && paymentStatus !== tx.payment_status && tx.payment_status !== 'paid') {
        const changed = await run(`UPDATE voucher_transactions SET payment_status = ?,
                paid_at = CASE WHEN ? = 'paid' THEN COALESCE(paid_at, ?, datetime('now')) ELSE paid_at END,
                updated_at = datetime('now')
            WHERE id = ? AND payment_status != 'paid' AND payment_status != ?`,
            [paymentStatus, paymentStatus, purchase.status === 'completed' ? purchase.completed_at : null, tx.id, paymentStatus]);
        if (changed.changes) await addHistory(tx.id, paymentStatus, 'Status pembayaran');
    }

    for (const voucher of vouchers) {
        if (!voucher || !voucher.username) continue;
        await run(`INSERT OR IGNORE INTO voucher_issued
                (transaction_id, customer_id, mikrotik_username, mikrotik_password, package_id, package_name, price, profile, validity_text)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [tx.id, tx.customer_id, voucher.username, voucher.password || voucher.username, tx.package_id, tx.package_name,
                Math.round(tx.amount / (tx.quantity || 1)), purchase.voucher_profile, extra.validity || null]);
    }

    const current = await get('SELECT payment_status, issue_status FROM voucher_transactions WHERE id = ?', [tx.id]);
    let issueStatus = 'waiting';
    if (vouchers.length >= tx.quantity) issueStatus = 'issued';
    else if (current.payment_status === 'paid') issueStatus = vouchers.length ? 'partial' : 'failed';
    if (issueStatus !== current.issue_status) {
        await run("UPDATE voucher_transactions SET issue_status = ?, updated_at = datetime('now') WHERE id = ?", [issueStatus, tx.id]);
        const notes = { issued: 'Voucher diterbitkan', partial: `Baru ${vouchers.length}/${tx.quantity} voucher dibuat`, failed: 'Voucher gagal dibuat' };
        await addHistory(tx.id, `voucher_${issueStatus}`, notes[issueStatus] || null);
    }
    return tx.id;
}

/** sync() yang tidak pernah menggagalkan pembelian atau webhook. */
async function safeSync(purchaseId, extra) {
    try {
        return await sync(purchaseId, extra);
    } catch (error) {
        logger.error(`[VOUCHER-SALES] Gagal mencatat purchase ${purchaseId}: ${error.message}`);
        return null;
    }
}

/** Susulkan pesanan yang belum tercatat atau tertinggal statusnya (data lama / sync gagal). */
async function backfill() {
    await ensureSchema();
    const rows = await all(`SELECT p.id FROM voucher_purchases p
        LEFT JOIN voucher_transactions t ON t.purchase_id = p.id
        WHERE t.id IS NULL
           OR (p.status = 'completed' AND t.issue_status != 'issued')
        LIMIT 500`);
    for (const row of rows) await safeSync(row.id);
    return rows.length;
}

async function getByPurchase(purchaseId) {
    await ensureSchema();
    return get('SELECT * FROM voucher_transactions WHERE purchase_id = ?', [purchaseId]);
}

/* ---------- Daftar untuk halaman admin ---------- */

const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
const likeTerm = (value) => `%${String(value).trim().slice(0, 100).replace(/[\\%_]/g, '\\$&')}%`;

function searchClause(q, columns, where, params) {
    if (!q || !String(q).trim()) return;
    const parts = columns.map((c) => `${c} LIKE ? ESCAPE '\\'`);
    columns.forEach(() => params.push(likeTerm(q)));
    // Cari nomor 08xx tetap menemukan yang tersimpan 628xx
    const phone = normalizePhone(q);
    if (/^[\d+\s-]{4,}$/.test(String(q).trim()) && phone) {
        parts.push('c.whatsapp LIKE ?');
        params.push(`%${phone}%`);
    }
    where.push(`(${parts.join(' OR ')})`);
}

async function paginate(selectSql, countSql, params, page, paged) {
    const total = (await get(countSql, params)).total;
    if (!paged) return { rows: await all(selectSql, params), total, page: 1, pages: 1 };
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const current = Math.min(Math.max(1, parseInt(page, 10) || 1), pages);
    const rows = await all(`${selectSql} LIMIT ${PAGE_SIZE} OFFSET ${(current - 1) * PAGE_SIZE}`, params);
    return { rows, total, page: current, pages };
}

/** status pembeli: 'aktif' = punya voucher yang belum habis, 'pernah' = pernah membayar, 'belum' = belum pernah. */
async function listCustomers(filters = {}, { paged = true } = {}) {
    await ensureSchema();
    const base = `
        SELECT c.id, c.name, c.whatsapp, c.created_at,
            COUNT(t.id) AS total_transactions,
            COALESCE(SUM(CASE WHEN t.payment_status = 'paid' THEN t.amount END), 0) AS total_purchase,
            ${LOCAL('MAX(t.created_at)')} AS last_purchase,
            (SELECT x.package_name FROM voucher_transactions x WHERE x.customer_id = c.id AND x.payment_status = 'paid'
              ORDER BY x.paid_at DESC, x.id DESC LIMIT 1) AS last_voucher,
            CASE
                WHEN EXISTS (SELECT 1 FROM voucher_issued v WHERE v.customer_id = c.id AND v.usage_status IN ('unused','active')) THEN 'aktif'
                WHEN SUM(CASE WHEN t.payment_status = 'paid' THEN 1 ELSE 0 END) > 0 THEN 'pernah'
                ELSE 'belum'
            END AS buyer_status
        FROM voucher_customers c
        LEFT JOIN voucher_transactions t ON t.customer_id = c.id`;
    const where = [];
    const params = [];
    searchClause(filters.q, ['c.name', 'c.whatsapp'], where, params);
    const having = [];
    if (isDate(filters.from)) { having.push(`date(${LOCAL('MAX(t.created_at)')}) >= ?`); params.push(filters.from); }
    if (isDate(filters.to)) { having.push(`date(${LOCAL('MAX(t.created_at)')}) <= ?`); params.push(filters.to); }
    if (['aktif', 'pernah', 'belum'].includes(filters.status)) { having.push('buyer_status = ?'); params.push(filters.status); }
    const grouped = `${base} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} GROUP BY c.id ${having.length ? `HAVING ${having.join(' AND ')}` : ''}`;
    return paginate(`${grouped} ORDER BY MAX(t.created_at) DESC, c.id DESC`,
        `SELECT COUNT(*) AS total FROM (${grouped})`, params, filters.page, paged);
}

const TX_COLUMNS = `t.id, t.purchase_id, t.customer_id, t.transaction_code, t.package_name, t.quantity, t.amount,
    t.admin_fee, t.total_amount, t.net_amount, t.gateway, t.payment_method, t.issue_status,
    ${PAYMENT_STATE} AS payment_status, ${LOCAL('t.created_at')} AS created_local, ${LOCAL('t.paid_at')} AS paid_local,
    c.name AS buyer_name, c.whatsapp AS buyer_phone`;

const TX_FILTERS = {
    pending: `${PAYMENT_STATE} = 'pending'`,
    paid: "t.payment_status = 'paid'",
    failed: "t.payment_status IN ('failed','cancelled')",
    expired: `${PAYMENT_STATE} = 'expired'`,
    issued: "t.issue_status = 'issued'",
    issue_failed: "t.issue_status IN ('failed','partial')"
};

async function listTransactions(filters = {}, { paged = true } = {}) {
    await ensureSchema();
    const from = 'FROM voucher_transactions t JOIN voucher_customers c ON c.id = t.customer_id';
    const where = [];
    const params = [];
    searchClause(filters.q, ['c.name', 'c.whatsapp', 't.transaction_code', 't.package_name'], where, params);
    if (Object.prototype.hasOwnProperty.call(TX_FILTERS, filters.status)) where.push(TX_FILTERS[filters.status]);
    if (isDate(filters.from)) { where.push(`date(${LOCAL('t.created_at')}) >= ?`); params.push(filters.from); }
    if (isDate(filters.to)) { where.push(`date(${LOCAL('t.created_at')}) <= ?`); params.push(filters.to); }
    if (Number.isInteger(Number(filters.customerId)) && Number(filters.customerId) > 0) {
        where.push('t.customer_id = ?');
        params.push(Number(filters.customerId));
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return paginate(`SELECT ${TX_COLUMNS} ${from} ${clause} ORDER BY t.created_at DESC, t.id DESC`,
        `SELECT COUNT(*) AS total ${from} ${clause}`, params, filters.page, paged);
}

async function getCustomer(id) {
    await ensureSchema();
    const customer = await get(`SELECT c.*, ${LOCAL('c.created_at')} AS created_local FROM voucher_customers c WHERE c.id = ?`, [id]);
    if (!customer) return null;
    const transactions = (await listTransactions({ customerId: customer.id }, { paged: false })).rows;
    const paid = transactions.filter((t) => t.payment_status === 'paid');
    return { customer, transactions, totalPurchase: paid.reduce((sum, t) => sum + t.amount, 0), paidCount: paid.length };
}

async function getTransaction(id) {
    await ensureSchema();
    const transaction = await get(`SELECT ${TX_COLUMNS}, t.package_id FROM voucher_transactions t
        JOIN voucher_customers c ON c.id = t.customer_id WHERE t.id = ?`, [id]);
    if (!transaction) return null;
    const [vouchers, history, deliveries] = await Promise.all([
        listIssued({ transactionId: transaction.id }, { paged: false }),
        all(`SELECT status, note, ${LOCAL('created_at')} AS at FROM voucher_status_history WHERE transaction_id = ? ORDER BY id`, [transaction.id]),
        all(`SELECT status, error_message, ${LOCAL('created_at')} AS at FROM voucher_delivery_logs WHERE purchase_id = ? ORDER BY id`,
            [transaction.purchase_id]).catch(() => [])
    ]);
    return { transaction, vouchers: vouchers.rows, history, deliveries };
}

const ISSUED_FILTERS = {
    unused: "v.usage_status = 'unused'",
    active: "v.usage_status = 'active'",
    expired: "v.usage_status = 'expired'",
    cancelled: "v.usage_status = 'cancelled'",
    unknown: 'v.usage_status IS NULL'
};

async function listIssued(filters = {}, { paged = true } = {}) {
    await ensureSchema();
    const from = `FROM voucher_issued v JOIN voucher_customers c ON c.id = v.customer_id
                  JOIN voucher_transactions t ON t.id = v.transaction_id`;
    const where = [];
    const params = [];
    searchClause(filters.q, ['v.mikrotik_username', 'c.name', 'c.whatsapp', 'v.package_name'], where, params);
    if (Object.prototype.hasOwnProperty.call(ISSUED_FILTERS, filters.status)) where.push(ISSUED_FILTERS[filters.status]);
    if (isDate(filters.from)) { where.push(`date(${LOCAL('v.created_at')}) >= ?`); params.push(filters.from); }
    if (isDate(filters.to)) { where.push(`date(${LOCAL('v.created_at')}) <= ?`); params.push(filters.to); }
    if (filters.transactionId) { where.push('v.transaction_id = ?'); params.push(filters.transactionId); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return paginate(`SELECT v.id, v.transaction_id, v.customer_id, v.mikrotik_username, v.mikrotik_password, v.package_name,
            v.price, v.profile, v.validity_text, v.usage_status, v.router_state, t.transaction_code,
            ${LOCAL('v.created_at')} AS issued_local, ${LOCAL('v.activated_at')} AS activated_local,
            ${LOCAL('v.expired_at')} AS expired_local, ${LOCAL('v.last_synced_at')} AS synced_local,
            c.name AS buyer_name, c.whatsapp AS buyer_phone
        ${from} ${clause} ORDER BY v.created_at DESC, v.id DESC`,
        `SELECT COUNT(*) AS total ${from} ${clause}`, params, filters.page, paged);
}

/* ---------- Statistik dan laporan ---------- */

async function dashboardStats() {
    await ensureSchema();
    const today = "date('now', '+7 hours')";
    const month = "strftime('%Y-%m', 'now', '+7 hours')";
    const [buyers, tx, vouchers] = await Promise.all([
        get('SELECT COUNT(*) AS total FROM voucher_customers'),
        get(`SELECT
                SUM(CASE WHEN date(${LOCAL('created_at')}) = ${today} THEN 1 ELSE 0 END) AS today,
                SUM(CASE WHEN strftime('%Y-%m', ${LOCAL('created_at')}) = ${month} THEN 1 ELSE 0 END) AS month,
                SUM(CASE WHEN payment_status = 'paid' AND date(${LOCAL('paid_at')}) = ${today} THEN amount ELSE 0 END) AS revenue_today,
                SUM(CASE WHEN payment_status = 'paid' AND strftime('%Y-%m', ${LOCAL('paid_at')}) = ${month} THEN amount ELSE 0 END) AS revenue_month,
                SUM(CASE WHEN payment_status IN ('failed','cancelled') THEN 1 ELSE 0 END) AS payment_failed,
                SUM(CASE WHEN issue_status IN ('failed','partial') THEN 1 ELSE 0 END) AS issue_failed
             FROM voucher_transactions`),
        get(`SELECT COUNT(*) AS issued,
                SUM(CASE WHEN usage_status = 'unused' THEN 1 ELSE 0 END) AS unused,
                SUM(CASE WHEN usage_status = 'active' THEN 1 ELSE 0 END) AS active,
                SUM(CASE WHEN usage_status = 'expired' THEN 1 ELSE 0 END) AS expired,
                SUM(CASE WHEN usage_status IS NULL THEN 1 ELSE 0 END) AS unknown
             FROM voucher_issued`)
    ]);
    const merged = { buyers: buyers.total, ...tx, ...vouchers };
    Object.keys(merged).forEach((key) => { merged[key] = Number(merged[key]) || 0; });
    return merged;
}

const PERIODS = { daily: '%Y-%m-%d', weekly: '%Y-W%W', monthly: '%Y-%m' };

/** Hanya pembayaran berhasil. Pendapatan bulanan internet ditampilkan terpisah sebagai pembanding. */
async function report({ period = 'daily', from, to } = {}) {
    await ensureSchema();
    const key = Object.prototype.hasOwnProperty.call(PERIODS, period) ? period : 'daily';
    const local = (await get("SELECT date('now', '+7 hours') AS today, date('now', '+7 hours', 'start of month') AS first, date('now', '+7 hours', 'start of year') AS year"));
    const range = {
        from: isDate(from) ? from : (key === 'daily' ? local.first : local.year),
        to: isDate(to) ? to : local.today
    };
    const where = `payment_status = 'paid' AND date(${LOCAL('paid_at')}) BETWEEN ? AND ?`;
    const params = [range.from, range.to];
    const sums = `COUNT(*) AS transactions, COALESCE(SUM(quantity), 0) AS vouchers, COALESCE(SUM(amount), 0) AS sales,
        COALESCE(SUM(admin_fee), 0) AS admin_fee,
        COALESCE(SUM(COALESCE(total_amount, amount)), 0) AS paid_by_buyer,
        COALESCE(SUM(COALESCE(net_amount, amount)), 0) AS net`;

    const [totals, rows, packages, methods, monthly] = await Promise.all([
        get(`SELECT ${sums} FROM voucher_transactions WHERE ${where}`, params),
        all(`SELECT strftime('${PERIODS[key]}', ${LOCAL('paid_at')}) AS label, ${sums}
             FROM voucher_transactions WHERE ${where} GROUP BY label ORDER BY label DESC`, params),
        all(`SELECT package_name AS label, ${sums} FROM voucher_transactions WHERE ${where}
             GROUP BY package_name ORDER BY vouchers DESC, sales DESC`, params),
        all(`SELECT COALESCE(payment_method, gateway, 'Tidak tercatat') AS label, ${sums} FROM voucher_transactions WHERE ${where}
             GROUP BY label ORDER BY transactions DESC`, params),
        all(`SELECT strftime('${PERIODS[key]}', payment_date) AS label, COUNT(*) AS invoices,
                COALESCE(SUM(amount - COALESCE(discount, 0)), 0) AS revenue
             FROM invoices
             WHERE LOWER(status) = 'paid' AND COALESCE(invoice_type, '') != 'voucher' AND date(payment_date) BETWEEN ? AND ?
             GROUP BY label ORDER BY label DESC`, params)
    ]);
    return { period: key, ...range, totals, rows, packages, methods, monthly,
        monthlyTotal: monthly.reduce((sum, row) => sum + Number(row.revenue), 0) };
}

/* ---------- Status pemakaian dari MikroTik ---------- */

/** "1w2d3h4m5s" milik RouterOS menjadi detik. */
function routerSeconds(value) {
    const units = { w: 604800, d: 86400, h: 3600, m: 60, s: 1 };
    let total = 0;
    for (const [, amount, unit] of String(value || '').matchAll(/(\d+)([wdhms])(?!s)/g)) total += Number(amount) * units[unit];
    return total;
}

let lastUsageSync = 0;

/** Hanya membaca router. Voucher yang tidak ada di router tidak diubah statusnya. */
async function syncUsage({ maxAgeMs = 0 } = {}) {
    await ensureSchema();
    if (maxAgeMs && Date.now() - lastUsageSync < maxAgeMs) return { success: true, skipped: true };

    const pending = await all("SELECT id, mikrotik_username FROM voucher_issued WHERE usage_status IS NULL OR usage_status IN ('unused','active')");
    if (!pending.length) return { success: true, checked: 0, updated: 0, missing: 0 };

    const { getSetting } = require('../config/settingsManager');
    if (getSetting('user_auth_mode', 'mikrotik') === 'radius') {
        return { success: false, message: 'Mode RADIUS: data pemakaian voucher belum tersedia.' };
    }
    const { getMikrotikConnection } = require('../config/mikrotik');
    const connection = await getMikrotikConnection();
    if (!connection) return { success: false, message: 'Tidak dapat terhubung ke MikroTik.' };

    const users = await connection.write('/ip/hotspot/user/print');
    const active = await connection.write('/ip/hotspot/active/print');
    const byName = new Map((users || []).map((user) => [user.name, user]));
    const online = new Set((active || []).map((session) => session.user));

    let updated = 0;
    let missing = 0;
    for (const voucher of pending) {
        const user = byName.get(voucher.mikrotik_username);
        if (!user) {
            missing += 1;
            await run("UPDATE voucher_issued SET router_state = 'missing', last_synced_at = datetime('now') WHERE id = ?", [voucher.id]);
            continue;
        }
        const used = routerSeconds(user.uptime);
        const limit = routerSeconds(user['limit-uptime']);
        let status = 'unused';
        if (String(user.disabled) === 'true') status = 'cancelled';
        else if (limit > 0 && used >= limit) status = 'expired';
        else if (online.has(voucher.mikrotik_username) || used > 0) status = 'active';

        await run(`UPDATE voucher_issued SET usage_status = ?, router_state = 'found', last_synced_at = datetime('now'),
                activated_at = CASE WHEN ? IN ('active','expired') THEN COALESCE(activated_at, datetime('now')) ELSE activated_at END,
                expired_at = CASE WHEN ? = 'expired' THEN COALESCE(expired_at, datetime('now')) ELSE expired_at END
            WHERE id = ?`, [status, status, status, voucher.id]);
        updated += 1;
    }
    lastUsageSync = Date.now();
    return { success: true, checked: pending.length, updated, missing };
}

module.exports = {
    PAGE_SIZE,
    ensureSchema,
    normalizePhone,
    routerSeconds,
    sync,
    safeSync,
    backfill,
    getByPurchase,
    listCustomers,
    getCustomer,
    listTransactions,
    getTransaction,
    listIssued,
    dashboardStats,
    report,
    syncUsage
};
