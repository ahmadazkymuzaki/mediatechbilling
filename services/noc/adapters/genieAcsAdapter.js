/**
 * GenieAcsAdapter — Reuse config/genieacs.js (NBI API)
 * - Tidak pernah mengarang data perangkat atau status online.
 * - Allowlisted tasks ONLY: refresh_device, get_parameters, reboot_onu.
 */
const { genieacsApi } = require('../../../config/genieacs');
const { getSetting } = require('../../../config/settingsManager');

const ALLOWLIST_GENIEACS_TASKS = {
    refresh_device: { permission: 'noc.genieacs.task.execute', risk: 'low', requiresApproval: false },
    get_parameters: { permission: 'noc.genieacs.task.execute', risk: 'low', requiresApproval: false },
    reboot_onu: { permission: 'noc.genieacs.task.execute', risk: 'medium', requiresApproval: false }
};

function isConfigured() {
    const url = getSetting('genieacs_url', process.env.GENIEACS_URL || '');
    return Boolean(String(url || '').trim());
}

function extractParamValue(device, paths = []) {
    for (const p of paths) {
        const parts = p.split('.');
        let cur = device;
        for (const seg of parts) {
            if (!cur || typeof cur !== 'object') { cur = null; break; }
            cur = cur[seg];
        }
        if (cur !== null && cur !== undefined) {
            if (typeof cur === 'object' && '_value' in cur) return cur._value;
            if (typeof cur !== 'object') return cur;
        }
    }
    return null;
}

function mapGenieDevice(d) {
    const idInfo = d._deviceId || {};
    const lastInform = d._lastInform || null;
    const informAgeMs = lastInform ? (Date.now() - new Date(lastInform).getTime()) : null;
    const informStatus = informAgeMs === null
        ? 'unknown'
        : (informAgeMs <= 15 * 60 * 1000 ? 'online' : 'offline');

    return {
        device_id: d._id,
        serial_number: idInfo._SerialNumber || extractParamValue(d, ['InternetGatewayDevice.DeviceInfo.SerialNumber', 'Device.DeviceInfo.SerialNumber']) || '-',
        manufacturer: idInfo._Manufacturer || '-',
        product_class: idInfo._ProductClass || '-',
        software_version: extractParamValue(d, ['InternetGatewayDevice.DeviceInfo.SoftwareVersion', 'Device.DeviceInfo.SoftwareVersion']) || '-',
        last_inform: lastInform,
        inform_status: informStatus,
        tags: Array.isArray(d._tags) ? d._tags : [],
        rx_power: extractParamValue(d, [
            'VirtualParameters.RXPower',
            'InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig.RXPower',
            'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.RXPower'
        ]),
        pppoe_username: extractParamValue(d, [
            'VirtualParameters.pppoeUsername',
            'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username'
        ])
    };
}

async function listDevices({ search = '', limit = 100 } = {}) {
    if (!isConfigured()) {
        return { configured: false, status: 'not_configured', devices: [], error: 'URL GenieACS belum dikonfigurasi.' };
    }
    try {
        const projection = '_id,_deviceId,_lastInform,_tags,InternetGatewayDevice.DeviceInfo.SoftwareVersion,VirtualParameters.RXPower,VirtualParameters.pppoeUsername';
        const resp = await genieacsApi.get('/devices', {
            params: { projection, limit: Math.min(Number(limit) || 100, 300) },
            timeout: 5000
        });
        let items = (Array.isArray(resp.data) ? resp.data : []).map(mapGenieDevice);
        if (search) {
            const q = String(search).toLowerCase();
            items = items.filter((d) =>
                String(d.serial_number).toLowerCase().includes(q)
                || String(d.device_id).toLowerCase().includes(q)
                || String(d.pppoe_username || '').toLowerCase().includes(q)
                || d.tags.some((t) => String(t).toLowerCase().includes(q))
            );
        }
        return { configured: true, status: 'online', devices: items, error: null };
    } catch (err) {
        return {
            configured: true,
            status: 'offline',
            devices: [],
            error: err.message || 'Gagal menghubungi server GenieACS.'
        };
    }
}

async function getDeviceDetail(deviceId) {
    if (!isConfigured()) {
        return { configured: false, status: 'not_configured', device: null, tasks: [] };
    }
    const cleanId = String(deviceId || '').trim();
    if (!cleanId) throw new Error('Device ID wajib diisi.');

    const [devResp, taskResp] = await Promise.all([
        genieacsApi.get('/devices', { params: { query: JSON.stringify({ _id: cleanId }) }, timeout: 5000 }),
        genieacsApi.get('/tasks', { params: { query: JSON.stringify({ device: cleanId }) }, timeout: 5000 }).catch(() => ({ data: [] }))
    ]);
    const raw = Array.isArray(devResp.data) ? devResp.data[0] : null;
    if (!raw) return { configured: true, status: 'online', device: null, tasks: [] };
    return {
        configured: true,
        status: 'online',
        device: mapGenieDevice(raw),
        tasks: Array.isArray(taskResp.data) ? taskResp.data.slice(0, 30) : []
    };
}

async function executeAllowlistedTask(deviceId, taskKey, params = {}) {
    if (!ALLOWLIST_GENIEACS_TASKS[taskKey]) {
        throw new Error(`Task GenieACS "${taskKey}" tidak ada dalam allowlist.`);
    }
    if (!isConfigured()) {
        throw new Error('GenieACS belum dikonfigurasi.');
    }
    const cleanId = String(deviceId || '').trim();
    if (!cleanId) throw new Error('Device ID wajib diisi.');

    let body;
    if (taskKey === 'refresh_device') {
        body = { name: 'refreshObject', objectName: 'InternetGatewayDevice.DeviceInfo' };
    } else if (taskKey === 'get_parameters') {
        const paramNames = Array.isArray(params.parameterNames) && params.parameterNames.length > 0
            ? params.parameterNames.slice(0, 10).map(String)
            : ['InternetGatewayDevice.DeviceInfo.UpTime', 'InternetGatewayDevice.DeviceInfo.SoftwareVersion'];
        body = { name: 'getParameterValues', parameterNames: paramNames };
    } else if (taskKey === 'reboot_onu') {
        body = { name: 'reboot' };
    }

    const resp = await genieacsApi.post(
        `/devices/${encodeURIComponent(cleanId)}/tasks?connection_request`,
        body,
        { timeout: 8000 }
    );
    return {
        summary: `Task "${taskKey}" dikirim ke perangkat ${cleanId}`,
        data: resp.data || { queued: true }
    };
}

module.exports = {
    ALLOWLIST_GENIEACS_TASKS,
    isConfigured,
    listDevices,
    getDeviceDetail,
    executeAllowlistedTask
};
