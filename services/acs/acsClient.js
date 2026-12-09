/**
 * Klien NBI GenieACS (resmi). NBI hanya internal/loopback; modul ini hanya dipakai backend.
 * Tidak pernah mencatat kredensial. Selalu memakai projection/limit (tidak ada GET /devices penuh).
 */
const axios = require('axios');
const { getConfig } = require('./acsConfig');

function http() {
    const c = getConfig();
    if (!c.url) {
        const e = new Error('ACS belum dikonfigurasi (set ACS_NBI_URL atau genieacs_url).');
        e.code = 'ACS_NOT_CONFIGURED';
        throw e;
    }
    return axios.create({
        baseURL: c.url,
        timeout: c.timeoutMs,
        auth: c.username ? { username: c.username, password: c.password } : undefined,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        maxRedirects: 0
    });
}

/** Error aman (tanpa header Authorization / config axios). */
function safeError(err) {
    const e = new Error(err.response
        ? `NBI HTTP ${err.response.status}: ${typeof err.response.data === 'string' ? err.response.data.slice(0, 200) : (err.response.statusText || 'error')}`
        : `NBI tidak dapat dihubungi: ${err.code || err.message}`);
    e.status = err.response ? err.response.status : 502;
    e.code = err.code || 'ACS_ERROR';
    return e;
}

async function call(fn) {
    try { return await fn(http()); } catch (err) {
        if (err.code === 'ACS_NOT_CONFIGURED') throw err;
        throw safeError(err);
    }
}

function qs(obj) {
    const p = [];
    for (const [k, v] of Object.entries(obj)) {
        if (v === undefined || v === null || v === '') continue;
        p.push(`${encodeURIComponent(k)}=${encodeURIComponent(typeof v === 'object' ? JSON.stringify(v) : v)}`);
    }
    return p.join('&');
}

const acsClient = {
    qs,
    /** Daftar device dengan projection. Mengembalikan {items,total}. */
    listDevices({ query, projection, skip = 0, limit = 100, sort } = {}) {
        return call(async (h) => {
            const r = await h.get(`/devices/?${qs({
                query, projection: Array.isArray(projection) ? projection.join(',') : projection,
                skip, limit: Math.min(limit, 1000), sort
            })}`);
            // NBI GenieACS 1.2.x memakai header `total` (terverifikasi pada NBI asli); x-total-count sebagai cadangan
            const total = Number(r.headers.total !== undefined ? r.headers.total : r.headers['x-total-count']);
            return { items: Array.isArray(r.data) ? r.data : [], total: Number.isFinite(total) ? total : null };
        });
    },
    async getDevice(deviceId, projection) {
        const { items } = await this.listDevices({ query: { _id: deviceId }, projection, limit: 1 });
        return items[0] || null;
    },
    /** Kirim task resmi. connectionRequest=true => ACS langsung mencoba menghubungi CPE. */
    postTask(deviceId, task, { connectionRequest = true, timeoutMs } = {}) {
        return call(async (h) => {
            const c = getConfig();
            const q = [];
            if (connectionRequest) q.push('connection_request');
            q.push(`timeout=${timeoutMs || c.connectionRequestTimeoutMs}`);
            const r = await h.post(`/devices/${encodeURIComponent(deviceId)}/tasks?${q.join('&')}`, task, { validateStatus: (s) => s === 200 || s === 202 });
            return { immediate: r.status === 200, task: r.data || null };
        });
    },
    listTasks(query) {
        return call(async (h) => (await h.get(`/tasks/?${qs({ query })}`)).data || []);
    },
    deleteTask(taskId) {
        return call(async (h) => { await h.delete(`/tasks/${encodeURIComponent(taskId)}`); return true; });
    },
    listFaults(query) {
        return call(async (h) => (await h.get(`/faults/?${qs({ query })}`)).data || []);
    },
    addTag(deviceId, tag) {
        return call(async (h) => { await h.post(`/devices/${encodeURIComponent(deviceId)}/tags/${encodeURIComponent(tag)}`); return true; });
    },
    removeTag(deviceId, tag) {
        return call(async (h) => { await h.delete(`/devices/${encodeURIComponent(deviceId)}/tags/${encodeURIComponent(tag)}`); return true; });
    },
    listCollection(name) {
        if (!['presets', 'provisions', 'virtual_parameters', 'files'].includes(name)) throw new Error('Koleksi tidak diizinkan');
        return call(async (h) => (await h.get(`/${name}/`)).data || []);
    },
    ping() {
        return call(async (h) => { const r = await h.get('/devices/?limit=1&projection=_id'); return { ok: true, total: Number(r.headers.total !== undefined ? r.headers.total : r.headers['x-total-count']) || 0 }; });
    }
};

module.exports = acsClient;
