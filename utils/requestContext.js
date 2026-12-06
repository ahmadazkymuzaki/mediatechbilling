const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');

const requestContextStorage = new AsyncLocalStorage();

function normalizeIp(rawIp) {
    if (!rawIp) return null;
    let ip = String(rawIp).split(',')[0].trim();
    if (ip.startsWith('::ffff:')) {
        ip = ip.slice(7);
    }
    if (ip === '::1') return '127.0.0.1';
    return ip.slice(0, 64) || null;
}

function getClientIp(req) {
    if (!req) {
        const ctx = requestContextStorage.getStore();
        return ctx?.ip || null;
    }
    const forwarded = req.headers?.['x-forwarded-for'];
    const realIp = req.headers?.['x-real-ip'];
    const direct = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress;
    return normalizeIp(forwarded || realIp || direct);
}

function getUserAgent(req) {
    if (!req) {
        const ctx = requestContextStorage.getStore();
        return ctx?.userAgent || null;
    }
    const ua = req.headers?.['user-agent'];
    return ua ? String(ua).replace(/[\r\n]+/g, ' ').slice(0, 500) : null;
}

function generateRequestId(prefix = 'req') {
    const id = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : crypto.randomBytes(16).toString('hex');
    return `${prefix}-${id}`;
}

function getRequestId(req = null) {
    if (req && req.requestId) return req.requestId;
    const headerId = req?.headers?.['x-request-id'];
    if (headerId && /^[a-zA-Z0-9._-]{4,64}$/.test(String(headerId))) {
        return String(headerId);
    }
    const ctx = requestContextStorage.getStore();
    return ctx?.requestId || null;
}

/**
 * Resolve actor identity and role cleanly, strictly separating human actors
 * across all 7 portals from system/scheduler/worker automated execution.
 */
function resolveActor(req = null, overrideActor = null) {
    if (overrideActor && overrideActor.actorRole) {
        return {
            actorType: overrideActor.actorType || 'human',
            actorRole: overrideActor.actorRole,
            actorId: overrideActor.actorId != null ? String(overrideActor.actorId) : null,
            actorName: overrideActor.actorName != null ? String(overrideActor.actorName) : null
        };
    }

    const ctx = requestContextStorage.getStore();
    const r = req || ctx?.req || null;

    if (!r) {
        if (ctx && ctx.actor) return ctx.actor;
        return {
            actorType: 'system',
            actorRole: 'System',
            actorId: 'system',
            actorName: 'System'
        };
    }

    // Explicitly attached Telegram user or agent/customer/technician/collector/cashier/admin
    if (r.telegramUser) {
        return {
            actorType: 'human',
            actorRole: 'Telegram',
            actorId: String(r.telegramUser.id || r.telegramUser.chatId || r.telegramUser.username || 'telegram'),
            actorName: String(r.telegramUser.username || r.telegramUser.first_name || r.telegramUser.chatId || 'Telegram User')
        };
    }

    const s = r.session || {};

    if (s.isAdmin || s.adminUser || s.adminId) {
        return {
            actorType: s.isApiToken ? 'integration' : 'human',
            actorRole: 'Admin',
            actorId: String(s.adminId || s.adminUser || 'admin'),
            actorName: String(s.adminUser || s.admin_username || 'Admin')
        };
    }

    if (r.collector || s.collectorId || s.isCollector || s.collectorToken) {
        const c = r.collector || {};
        return {
            actorType: 'human',
            actorRole: 'Collector',
            actorId: String(c.id || s.collectorId || c.phone || 'collector'),
            actorName: String(c.name || c.username || s.collectorName || 'Collector')
        };
    }

    if (r.cashier || s.cashierId || s.isCashier || s.cashierToken) {
        const c = r.cashier || {};
        return {
            actorType: 'human',
            actorRole: 'Cashier',
            actorId: String(c.id || s.cashierId || c.username || 'cashier'),
            actorName: String(c.name || c.username || s.cashierName || 'Cashier')
        };
    }

    if (r.technician || s.isTechnician || s.technicianSessionId || s.technicianPhone || s.technicianId) {
        const t = r.technician || {};
        return {
            actorType: 'human',
            actorRole: 'Technician',
            actorId: String(t.id || s.technicianId || t.phone || s.technicianPhone || 'technician'),
            actorName: String(t.name || s.technicianName || t.phone || s.technicianPhone || 'Technician')
        };
    }

    if (r.agent || s.agentId || s.isAgent) {
        const a = r.agent || {};
        return {
            actorType: 'human',
            actorRole: 'Agent',
            actorId: String(a.id || s.agentId || a.username || 'agent'),
            actorName: String(a.name || a.username || s.agentName || 'Agent')
        };
    }

    if (r.customer || s.customerId || s.isCustomer || s.customerPhone || s.customer_phone || s.phone || s.customer_username) {
        const cust = r.customer || {};
        return {
            actorType: 'human',
            actorRole: 'Customer',
            actorId: String(cust.id || s.customerId || cust.phone || s.customerPhone || s.phone || 'customer'),
            actorName: String(cust.name || cust.username || s.customerName || s.customer_username || cust.phone || s.phone || 'Customer')
        };
    }

    if (ctx && ctx.actor) {
        return ctx.actor;
    }

    return {
        actorType: 'anonymous',
        actorRole: 'Anonymous',
        actorId: null,
        actorName: 'Anonymous'
    };
}

function requestContextMiddleware(req, res, next) {
    const incomingId = req.headers?.['x-request-id'];
    const requestId = (incomingId && /^[a-zA-Z0-9._-]{4,64}$/.test(String(incomingId)))
        ? String(incomingId)
        : generateRequestId('req');

    req.requestId = requestId;
    if (res && typeof res.setHeader === 'function') {
        res.setHeader('X-Request-Id', requestId);
    }

    const store = {
        requestId,
        ip: getClientIp(req),
        userAgent: getUserAgent(req),
        method: req.method,
        path: req.originalUrl || req.url,
        startedAt: Date.now(),
        req
    };

    requestContextStorage.run(store, () => next());
}

function runWithContext(contextData, fn) {
    const parent = requestContextStorage.getStore() || {};
    const nextStore = {
        ...parent,
        requestId: contextData?.requestId || parent.requestId || generateRequestId(contextData?.prefix || 'sys'),
        ip: contextData?.ip || parent.ip || null,
        userAgent: contextData?.userAgent || parent.userAgent || null,
        actor: contextData?.actor || parent.actor || null,
        startedAt: Date.now()
    };
    return requestContextStorage.run(nextStore, fn);
}

function getContext() {
    return requestContextStorage.getStore() || null;
}

module.exports = {
    requestContextMiddleware,
    runWithContext,
    getContext,
    getRequestId,
    getClientIp,
    getUserAgent,
    normalizeIp,
    generateRequestId,
    resolveActor
};
