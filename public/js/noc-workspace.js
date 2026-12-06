/**
 * MediaTech NOC Workspace Frontend Controller (Fungsional Penuh & Tanpa Data Dummy)
 */
(function (window, document) {
    'use strict';

    const ctx = window.NOC_CONTEXT || { actor: {}, permissions: [], categories: [], technicians: [] };
    const permSet = new Set(ctx.permissions || []);
    const canAdmin = Boolean(ctx.actor && ctx.actor.canAccessAdmin);
    let trafficChart = null;
    let currentSection = 'dashboard';

    function esc(s) {
        return String(s === null || s === undefined ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function statusBadge(st) {
        const s = String(st || 'unknown').toLowerCase();
        const map = {
            online: ['bg-success-subtle text-success', 'st-online', 'Online'],
            up: ['bg-success-subtle text-success', 'st-online', 'Up'],
            working: ['bg-success-subtle text-success', 'st-online', 'Online'],
            degraded: ['bg-warning-subtle text-warning-emphasis', 'st-degraded', 'Degraded'],
            offline: ['bg-danger-subtle text-danger', 'st-offline', 'Offline'],
            down: ['bg-danger-subtle text-danger', 'st-offline', 'Down'],
            not_configured: ['bg-secondary-subtle text-secondary', 'st-not_configured', 'Not Configured'],
            unknown: ['bg-secondary-subtle text-secondary', 'st-unknown', 'Unknown']
        };
        const [cls, dot, label] = map[s] || map.unknown;
        return `<span class="badge ${cls} border"><span class="status-dot ${dot}"></span>${label}</span>`;
    }

    function fmtBps(bps) {
        if (bps === null || bps === undefined) return '-';
        const n = Number(bps);
        if (!Number.isFinite(n) || n <= 0) return '0 bps';
        if (n >= 1e9) return (n / 1e9).toFixed(2) + ' Gbps';
        if (n >= 1e6) return (n / 1e6).toFixed(2) + ' Mbps';
        if (n >= 1e3) return (n / 1e3).toFixed(1) + ' Kbps';
        return Math.round(n) + ' bps';
    }

    function toast(type, msg) {
        const area = document.getElementById('nocToastArea');
        const el = document.createElement('div');
        el.className = `alert alert-${type === 'error' ? 'danger' : type} shadow-sm py-2 px-3 small mb-2`;
        el.textContent = msg;
        area.appendChild(el);
        setTimeout(() => el.remove(), 4000);
    }

    async function api(url, opts = {}) {
        const resp = await fetch(url, {
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
            ...opts
        });
        const json = await resp.json().catch(() => ({ success: false, message: 'Respons tidak valid' }));
        if (!resp.ok || !json.success) {
            throw new Error(json.message || `HTTP ${resp.status}`);
        }
        return json;
    }

    function openActionModal({ title, deviceType, deviceId, targetRef, commandKey, extraLabel, extraDefault }) {
        document.getElementById('nocActionModalTitle').textContent = title;
        document.getElementById('actDeviceType').value = deviceType;
        document.getElementById('actDeviceId').value = deviceId || '';
        document.getElementById('actTargetRef').value = targetRef || '';
        document.getElementById('actCommandKey').value = commandKey;
        document.getElementById('actReason').value = '';
        const wrap = document.getElementById('actExtraParamWrap');
        if (extraLabel) {
            wrap.classList.remove('d-none');
            document.getElementById('actExtraParamLabel').textContent = extraLabel;
            document.getElementById('actExtraParamVal').value = extraDefault || '';
        } else {
            wrap.classList.add('d-none');
            document.getElementById('actExtraParamVal').value = '';
        }
        bootstrap.Modal.getOrCreateInstance(document.getElementById('nocActionModal')).show();
    }

    /* ---------------- 1. DASHBOARD NOC (TANPA DATA DUMMY!) ---------------- */
    async function loadDashboard() {
        const hours = document.getElementById('dashPeriod').value;
        const areaId = document.getElementById('dashAreaFilter').value;
        const qs = new URLSearchParams({ hours });
        if (areaId) qs.set('area_id', areaId);
        const { data } = await api('/noc/api/dashboard?' + qs.toString());

        const ds = data.devices_summary;
        document.getElementById('kpiMikrotik').textContent = `${ds.mikrotik_total} (${ds.mikrotik_online}/${ds.mikrotik_offline}/${ds.mikrotik_unknown})`;
        document.getElementById('kpiOlt').textContent = `${ds.olt_total} (${ds.olt_online}/${ds.olt_offline}/${ds.olt_unknown})`;
        document.getElementById('kpiOnu').textContent = `${ds.onu_total} / ${ds.onu_online} / ${ds.onu_offline}`;
        document.getElementById('kpiDevIssues').textContent = ds.devices_with_issues;

        const cs = data.customers_summary;
        document.getElementById('kpiCustActive').textContent = cs.active_customers;
        document.getElementById('kpiPppoe').textContent = `${cs.pppoe_online} / ${cs.pppoe_offline}`;
        document.getElementById('kpiCustAffected').textContent = cs.affected_customers;
        document.getElementById('kpiMassAffected').textContent = cs.mass_outage_affected;

        const ns = data.network_summary;
        document.getElementById('kpiMetroStatus').innerHTML = statusBadge(ns.metro_status);
        document.getElementById('kpiLatLoss').textContent = `${ns.avg_latency_ms !== null ? ns.avg_latency_ms + ' ms' : '-'} / ${ns.avg_packet_loss !== null ? ns.avg_packet_loss + '%' : '-'}`;
        const utilStr = ns.max_utilization_pct !== null ? ` (${ns.max_utilization_pct}%)` : '';
        document.getElementById('kpiTraffic').textContent = `${fmtBps(ns.total_rx_bps)} / ${fmtBps(ns.total_tx_bps)}${utilStr}`;
        document.getElementById('kpiIfDown').textContent = ns.interfaces_down;

        const is = data.incidents_summary;
        document.getElementById('kpiIncCritHigh').textContent = `${is.critical} / ${is.high}`;
        document.getElementById('kpiIncMedLow').textContent = `${is.medium} / ${is.low}`;
        document.getElementById('kpiIncOpenInv').textContent = `${is.open} / ${is.investigating}`;
        document.getElementById('kpiIncResApp').textContent = `${is.resolved} / ${data.pending_approvals}`;

        const w = data.worker || {};
        const lastPollText = w.lastRunAt ? new Date(w.lastRunAt).toLocaleString('id-ID') : 'Belum pernah berjalan';
        document.getElementById('nocWorkerStatusBadge').textContent = `Worker: ${String(w.status || 'idle').toUpperCase()} • Poll: ${lastPollText}`;
        document.getElementById('dashWorkerInfoLine').textContent = `Status Worker: ${String(w.status || 'idle').toUpperCase()} | Siklus: ${w.totalCycles || 0} | Polling terakhir: ${lastPollText}`;

        const alertsEl = document.getElementById('dashAlertsList');
        if (!data.open_alerts || data.open_alerts.length === 0) {
            alertsEl.innerHTML = '<div class="text-muted text-center py-4">Tidak ada alert aktif saat ini.</div>';
        } else {
            alertsEl.innerHTML = data.open_alerts.map((a) => `
                <div class="p-2 mb-2 border rounded-3 bg-light-subtle">
                    <div class="d-flex justify-content-between">
                        <span class="badge bg-${a.priority === 'critical' ? 'danger' : (a.priority === 'high' ? 'warning text-dark' : 'secondary')}">${esc(a.priority)}</span>
                        <span class="text-muted" style="font-size:0.72rem;">${esc(a.triggered_at)}</span>
                    </div>
                    <div class="fw-semibold mt-1">${esc(a.title)}</div>
                    <div class="text-muted" style="font-size:0.78rem;">${esc(a.trigger_condition || '')}</div>
                </div>
            `).join('');
        }

        // Grafik: JANGAN merender angka nol statis jika belum ada snapshot aktual!
        const series = Array.isArray(data.traffic_series) ? data.traffic_series : [];
        const emptyBox = document.getElementById('nocChartEmptyState');
        const chartWrap = document.getElementById('nocChartWrap');
        if (trafficChart) {
            trafficChart.destroy();
            trafficChart = null;
        }
        if (series.length === 0) {
            emptyBox.classList.remove('d-none');
            chartWrap.classList.add('d-none');
        } else {
            emptyBox.classList.add('d-none');
            chartWrap.classList.remove('d-none');
            trafficChart = new Chart(document.getElementById('nocTrafficChart'), {
                type: 'line',
                data: {
                    labels: series.map((s) => s.label),
                    datasets: [
                        { label: 'RX (Mbps)', data: series.map((s) => Math.round((Number(s.rx_bps) || 0) / 1e6 * 100) / 100), borderColor: '#4f46e5', tension: 0.25 },
                        { label: 'TX (Mbps)', data: series.map((s) => Math.round((Number(s.tx_bps) || 0) / 1e6 * 100) / 100), borderColor: '#10b981', tension: 0.25 }
                    ]
                },
                options: { responsive: true, maintainAspectRatio: false }
            });
        }
    }

    /* ---------------- 2. NETWORK MONITORING ---------------- */
    async function loadMonitoring() {
        const { worker, devices, recent_snapshots } = await api('/noc/api/monitoring');
        document.getElementById('nocMonitoringWorkerBox').innerHTML = `
            <div class="col-6 col-md-3"><div class="p-2 border rounded-3"><strong>Status:</strong> ${esc(String(worker.status).toUpperCase())} (${worker.schedulerActive ? 'Scheduler Aktif' : 'Manual/On-Demand'})</div></div>
            <div class="col-6 col-md-3"><div class="p-2 border rounded-3"><strong>Siklus Selesai:</strong> ${worker.totalCycles || 0} (Job aktif: ${worker.activeJobs || 0})</div></div>
            <div class="col-6 col-md-3"><div class="p-2 border rounded-3"><strong>Poll Terakhir:</strong> ${esc(worker.lastRunAt || 'Belum ada')}</div></div>
            <div class="col-6 col-md-3"><div class="p-2 border rounded-3"><strong>Durasi / Error:</strong> ${worker.lastDurationMs !== null ? worker.lastDurationMs + ' ms' : '-'} ${worker.error ? '• ' + esc(worker.error) : ''}</div></div>
        `;
        document.getElementById('nocMonDevicesBody').innerHTML = (devices || []).map((d) => `
            <tr>
                <td class="fw-semibold">${esc(d.name)}</td>
                <td class="small">${esc(d.device_type)}</td>
                <td class="font-monospace small">${esc(d.host || '-')}</td>
                <td>${statusBadge(d.status)}</td>
                <td class="small">${d.cpu_load !== null ? d.cpu_load + '%' : '-'} / ${d.memory_usage !== null ? d.memory_usage + '%' : '-'}</td>
                <td class="small">${d.latency_ms !== null ? d.latency_ms + ' ms' : '-'}</td>
                <td class="small">${esc(d.last_checked_at || '-')}</td>
                <td class="small text-muted">${esc(d.last_error || 'OK')}</td>
            </tr>
        `).join('') || '<tr><td colspan="8" class="text-center text-muted py-3">Belum ada perangkat terdaftar.</td></tr>';

        document.getElementById('nocMonSnapshotsBody').innerHTML = (recent_snapshots || []).map((s) => `
            <tr>
                <td class="small font-monospace">${esc(s.captured_at)}</td>
                <td class="small fw-semibold">${esc(s.device_name)}</td>
                <td>${statusBadge(s.status)}</td>
                <td class="small">${s.cpu_load ?? '-'}% / ${s.memory_usage ?? '-'}%</td>
                <td class="small">${s.latency_ms !== null ? s.latency_ms + ' ms' : '-'}</td>
                <td class="small">${fmtBps(s.rx_bps)} / ${fmtBps(s.tx_bps)}</td>
            </tr>
        `).join('') || '<tr><td colspan="6" class="text-center text-muted py-3">Belum tersedia snapshot monitoring.</td></tr>';
    }

    /* ---------------- 3. MIKROTIK ROUTERS (LENGKAP) ---------------- */
    async function loadRouters() {
        const { routers } = await api('/noc/api/routers');
        const body = document.getElementById('nocRoutersBody');
        body.innerHTML = (routers || []).map((r) => `
            <tr>
                <td class="fw-semibold">${esc(r.name)}</td>
                <td class="font-monospace small">${esc(r.host)}:${r.port || 8728}</td>
                <td>${statusBadge(r.status)}</td>
                <td class="small">${esc(r.version || '-')} / ${esc(r.uptime || '-')}</td>
                <td class="small">${r.cpu_load !== null ? r.cpu_load + '%' : '-'} / ${r.memory_usage !== null ? r.memory_usage + '%' : '-'}</td>
                <td>${r.active_pppoe !== null ? r.active_pppoe : '-'}</td>
                <td>${r.interfaces_down !== null ? r.interfaces_down : '-'}</td>
                <td class="text-end">
                    <button class="btn btn-sm btn-outline-primary py-0" onclick="window.NOC.viewRouter(${r.id})">Detail Lengkap</button>
                    <button class="btn btn-sm btn-outline-secondary py-0" onclick="window.NOC.pollDevice(${r.id})" title="Refresh Monitoring"><i class="bi bi-arrow-clockwise"></i></button>
                </td>
            </tr>
        `).join('') || '<tr><td colspan="8" class="text-center text-muted py-3">Belum ada router terdaftar.</td></tr>';
    }

    async function viewRouter(id) {
        const res = await api(`/noc/api/routers/${id}`);
        const r = res.router;
        const det = res.details || {};
        const card = document.getElementById('nocRouterDetailCard');
        card.classList.remove('d-none');

        const ifRows = (res.interfaces || []).map((i) => `
            <tr>
                <td class="font-monospace">${esc(i.interface_name)}</td>
                <td>${esc(i.interface_type)}</td>
                <td>${i.disabled ? '<span class="badge bg-secondary">Disabled</span>' : (i.running ? '<span class="badge bg-success">Up</span>' : '<span class="badge bg-danger">Down</span>')}</td>
                <td>${fmtBps(i.rx_bps)} / ${fmtBps(i.tx_bps)}</td>
                <td class="text-end">
                    ${permSet.has('noc.router.interface.manage') ? `<button class="btn btn-xs btn-sm btn-outline-warning py-0" onclick="window.NOC.triggerIfAction(${r.id}, '${esc(i.interface_name)}', '${i.disabled ? 'interface_enable' : 'interface_disable'}')">${i.disabled ? 'Enable' : 'Disable'}</button>` : '-'}
                </td>
            </tr>
        `).join('') || '<tr><td colspan="5" class="text-muted text-center">Belum ada data interface.</td></tr>';

        const pppRows = (det.active_pppoe_list || []).slice(0, 80).map((p) => `
            <tr>
                <td class="font-monospace">${esc(p.name)}</td>
                <td class="font-monospace">${esc(p.address)}</td>
                <td class="small">${esc(p.caller_id)}</td>
                <td class="small">${esc(p.uptime)}</td>
                <td class="text-end">
                    ${permSet.has('noc.router.pppoe.disconnect') ? `<button class="btn btn-sm btn-outline-danger py-0" onclick="window.NOC.disconnectPppoe(${r.id}, '${esc(p.name)}')">Disconnect</button>` : '-'}
                </td>
            </tr>
        `).join('') || '<tr><td colspan="5" class="text-muted text-center">Tidak ada sesi PPPoE aktif terbaca.</td></tr>';

        const logRows = (det.recent_logs || []).map((l) => `
            <tr><td class="small font-monospace">${esc(l.time)}</td><td class="small">${esc(l.topics)}</td><td class="small">${esc(l.message)}</td></tr>
        `).join('') || '<tr><td colspan="3" class="text-muted text-center">Belum ada log router terbaca.</td></tr>';

        const snapRows = (res.snapshots || []).slice(-15).reverse().map((s) => `
            <tr><td class="small font-monospace">${esc(s.captured_at)}</td><td>${statusBadge(s.status)}</td><td class="small">${s.cpu_load ?? '-'}% / ${s.memory_usage ?? '-'}%</td><td class="small">${s.latency_ms ?? '-'} ms</td><td class="small">${fmtBps(s.rx_bps)} / ${fmtBps(s.tx_bps)}</td></tr>
        `).join('') || '<tr><td colspan="5" class="text-muted text-center">Belum ada histori monitoring.</td></tr>';

        card.innerHTML = `
            <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
                <div>
                    <span class="fw-bold">${esc(r.name)}</span> (${esc(r.host)}) ${statusBadge(r.status)}
                    <div class="small text-muted">Identity: ${esc(r.identity || '-')} • Version: ${esc(r.version || '-')} • Uptime: ${esc(r.uptime || '-')} • CPU: ${r.cpu_load ?? '-'}% • RAM: ${r.memory_usage ?? '-'}% • Storage: ${r.storage_usage ?? '-'}%</div>
                </div>
                <div class="d-flex gap-2">
                    ${permSet.has('noc.router.command.execute') ? `<button class="btn btn-sm btn-outline-primary" onclick="window.NOC.openPing(${r.id}, '${esc(r.name)}')"><i class="bi bi-broadcast me-1"></i>Ping</button>` : ''}
                    <button class="btn btn-sm btn-light border" onclick="document.getElementById('nocRouterDetailCard').classList.add('d-none')">Tutup</button>
                </div>
            </div>
            ${r.last_error ? `<div class="alert alert-warning py-1 px-2 small">${esc(r.last_error)}</div>` : ''}
            <ul class="nav nav-tabs nav-sm mb-2">
                <li class="nav-item"><button class="nav-link active py-1 small fw-bold" data-bs-toggle="tab" data-bs-target="#rtTabIf">Interfaces (${(res.interfaces || []).length})</button></li>
                <li class="nav-item"><button class="nav-link py-1 small fw-bold" data-bs-toggle="tab" data-bs-target="#rtTabPpp">PPPoE Active (${(det.active_pppoe_list || []).length})</button></li>
                <li class="nav-item"><button class="nav-link py-1 small fw-bold" data-bs-toggle="tab" data-bs-target="#rtTabLog">System Logs</button></li>
                <li class="nav-item"><button class="nav-link py-1 small fw-bold" data-bs-toggle="tab" data-bs-target="#rtTabHist">Histori Monitoring</button></li>
            </ul>
            <div class="tab-content">
                <div class="tab-pane fade show active table-responsive" id="rtTabIf" style="max-height:280px;"><table class="table table-sm mb-0"><thead class="table-light"><tr><th>Interface</th><th>Tipe</th><th>Status</th><th>RX / TX</th><th class="text-end">Aksi</th></tr></thead><tbody>${ifRows}</tbody></table></div>
                <div class="tab-pane fade table-responsive" id="rtTabPpp" style="max-height:280px;"><table class="table table-sm mb-0"><thead class="table-light"><tr><th>Username PPPoE</th><th>IP</th><th>MAC / Caller</th><th>Uptime</th><th class="text-end">Aksi</th></tr></thead><tbody>${pppRows}</tbody></table></div>
                <div class="tab-pane fade table-responsive" id="rtTabLog" style="max-height:280px;"><table class="table table-sm mb-0"><thead class="table-light"><tr><th>Waktu</th><th>Topik</th><th>Pesan</th></tr></thead><tbody>${logRows}</tbody></table></div>
                <div class="tab-pane fade table-responsive" id="rtTabHist" style="max-height:280px;"><table class="table table-sm mb-0"><thead class="table-light"><tr><th>Waktu</th><th>Status</th><th>CPU / RAM</th><th>Latency</th><th>RX / TX</th></tr></thead><tbody>${snapRows}</tbody></table></div>
            </div>
        `;
    }

    /* ---------------- 4. OLT ZTE C300 ---------------- */
    async function loadOlts() {
        const { olts } = await api('/noc/api/olts');
        document.getElementById('nocOltsBody').innerHTML = (olts || []).map((o) => `
            <tr>
                <td class="fw-semibold">${esc(o.name)}</td>
                <td class="font-monospace small">${esc(o.host)}</td>
                <td>${esc(o.model || 'ZTE C300')}</td>
                <td>${statusBadge(o.status)}</td>
                <td>${o.onu_total ?? '-'} / ${o.onu_online ?? '-'} / ${o.onu_offline ?? '-'}</td>
                <td class="small">${esc(o.last_checked_at || '-')}</td>
                <td class="text-end">
                    <button class="btn btn-sm btn-outline-primary py-0" onclick="window.NOC.viewOlt(${o.id})">Board / PON / ONU</button>
                    <button class="btn btn-sm btn-outline-secondary py-0" onclick="window.NOC.pollDevice(${o.id})"><i class="bi bi-arrow-clockwise"></i></button>
                </td>
            </tr>
        `).join('') || '<tr><td colspan="7" class="text-center text-muted py-3">Belum ada OLT ZTE C300 terdaftar.</td></tr>';
    }

    async function viewOlt(id) {
        const { device, hierarchy, snapshots } = await api(`/noc/api/olts/${id}`);
        const card = document.getElementById('nocOltDetailCard');
        card.classList.remove('d-none');
        const onuRows = ((hierarchy && hierarchy.onus) || []).slice(0, 100).map((u) => `
            <tr>
                <td class="font-monospace small">${esc(u.board)} / ${esc(u.pon_port)}</td>
                <td class="font-monospace small">${esc(u.onu_index)}</td>
                <td class="font-monospace small">${esc(u.serial_number)}</td>
                <td>${statusBadge(u.status)}</td>
                <td>${u.rx_power !== null ? u.rx_power + ' dBm' : 'N/A'} / ${u.tx_power !== null ? u.tx_power + ' dBm' : 'N/A'}</td>
                <td class="small">${u.customer ? esc(u.customer.name) + ' (' + esc(u.customer.pppoe_username || '-') + ')' : '-'}</td>
                <td class="text-end">
                    ${permSet.has('noc.olt.command.execute') ? `<button class="btn btn-xs btn-sm btn-outline-danger py-0" onclick="window.NOC.rebootOltOnu(${device.id}, '${esc(u.onu_index)}')">Reboot ONU</button>` : '-'}
                </td>
            </tr>
        `).join('') || '<tr><td colspan="7" class="text-center text-muted">Belum ada data ONU (optical/status tidak disimulasikan).</td></tr>';

        const histHtml = (snapshots || []).slice(0, 8).map((s) => `<span class="badge bg-light text-dark border me-1">${esc(s.captured_at)}: ${esc(s.status)}</span>`).join('') || '-';

        card.innerHTML = `
            <div class="d-flex justify-content-between align-items-center mb-2">
                <div class="fw-bold">OLT: ${esc(device.name)} (${esc(device.host)}) ${statusBadge(device.status)}</div>
                <button class="btn btn-sm btn-light border" onclick="document.getElementById('nocOltDetailCard').classList.add('d-none')">Tutup</button>
            </div>
            ${device.last_error ? `<div class="alert alert-warning py-1 px-2 small">${esc(device.last_error)}</div>` : ''}
            <div class="small mb-2">Boards: <strong>${(hierarchy && hierarchy.boards.length) || 0}</strong> • PON Ports: <strong>${(hierarchy && hierarchy.pons.length) || 0}</strong> • ONU: <strong>${(hierarchy && hierarchy.onus.length) || 0}</strong></div>
            <div class="small mb-2"><strong>Histori Status OLT:</strong> ${histHtml}</div>
            <div class="table-responsive" style="max-height:300px;"><table class="table table-sm mb-0"><thead class="table-light sticky-top"><tr><th>Board/PON</th><th>ONU Index</th><th>SN</th><th>Status</th><th>RX / TX Power</th><th>Pelanggan</th><th class="text-end">Aksi</th></tr></thead><tbody>${onuRows}</tbody></table></div>
        `;
    }

    /* ---------------- 5. GENIEACS ---------------- */
    async function loadGenie() {
        const q = document.getElementById('nocGenieSearch').value;
        const res = await api('/noc/api/genieacs/devices?search=' + encodeURIComponent(q));
        const banner = document.getElementById('nocGenieStatusBanner');
        if (res.status !== 'online') {
            banner.classList.remove('d-none');
            banner.innerHTML = `${statusBadge(res.status)} ${esc(res.error || 'GenieACS belum terhubung.')}`;
        } else {
            banner.classList.add('d-none');
        }
        document.getElementById('nocGenieBody').innerHTML = (res.devices || []).map((d) => `
            <tr>
                <td class="font-monospace small">${esc(d.serial_number)}</td>
                <td class="small">${esc(d.manufacturer)} / ${esc(d.product_class)}</td>
                <td class="small">${esc(d.software_version)}</td>
                <td>${statusBadge(d.inform_status)}</td>
                <td class="small">${esc(d.last_inform || '-')}</td>
                <td class="small">${d.rx_power !== null ? esc(d.rx_power) + ' dBm' : 'N/A'}</td>
                <td class="text-end">
                    ${permSet.has('noc.genieacs.device.view') ? `<button class="btn btn-sm btn-outline-secondary py-0" onclick="window.NOC.viewGenieDetail('${esc(d.device_id)}')">Detail</button>` : ''}
                    ${permSet.has('noc.genieacs.task.execute') ? `
                        <button class="btn btn-sm btn-outline-primary py-0" onclick="window.NOC.genieTask('${esc(d.device_id)}','refresh_device')">Refresh</button>
                        <button class="btn btn-sm btn-outline-danger py-0" onclick="window.NOC.genieTask('${esc(d.device_id)}','reboot_onu')">Reboot</button>
                    ` : ''}
                </td>
            </tr>
        `).join('') || '<tr><td colspan="7" class="text-center text-muted py-3">Tidak ada perangkat GenieACS ditemukan.</td></tr>';
    }

    async function viewGenieDetail(devId) {
        const res = await api('/noc/api/genieacs/devices/' + encodeURIComponent(devId));
        const card = document.getElementById('nocGenieDetailCard');
        card.classList.remove('d-none');
        if (!res.device) {
            card.innerHTML = '<div class="text-muted">Detail perangkat tidak ditemukan.</div>';
            return;
        }
        const d = res.device;
        const tasksHtml = (res.tasks || []).map((t) => `<span class="badge bg-light text-dark border me-1">${esc(t.name)} (${esc(t.timestamp || 'antrean')})</span>`).join('') || 'Tidak ada antrean task.';
        card.innerHTML = `
            <div class="d-flex justify-content-between align-items-center mb-2">
                <div class="fw-bold">Perangkat GenieACS: ${esc(d.serial_number)} (${esc(d.device_id)})</div>
                <button class="btn btn-sm btn-light border" onclick="document.getElementById('nocGenieDetailCard').classList.add('d-none')">Tutup</button>
            </div>
            <div class="small mb-2">Vendor/Class: <strong>${esc(d.manufacturer)} / ${esc(d.product_class)}</strong> • SW: <strong>${esc(d.software_version)}</strong> • PPPoE: <code>${esc(d.pppoe_username || '-')}</code> • RX: <strong>${d.rx_power !== null ? esc(d.rx_power) + ' dBm' : 'N/A'}</strong></div>
            <div class="small"><strong>Status Task GenieACS:</strong> ${tasksHtml}</div>
        `;
    }

    /* ---------------- 6. CUSTOMERS & PPPoE ---------------- */
    async function loadCustomers() {
        const q = document.getElementById('nocCustSearchInput').value;
        const { customers } = await api('/noc/api/customers/search?q=' + encodeURIComponent(q));
        document.getElementById('nocCustBody').innerHTML = (customers || []).map((c) => `
            <tr>
                <td><div class="fw-semibold">${esc(c.name)}</div><div class="small text-muted">${esc(c.phone_masked)} • #${c.id}</div></td>
                <td class="small">${esc(c.package_name)}<div class="text-muted">${esc(c.package_speed)}</div></td>
                <td class="font-monospace small">${esc(c.pppoe_username)}<div class="text-muted">${esc(c.ip_address)}</div></td>
                <td>${statusBadge(c.pppoe_status)}</td>
                <td class="small">${c.router ? esc(c.router.name) : '-'} / ${c.olt ? esc(c.olt.name) : '-'} / ${esc(c.area_name)}</td>
                <td class="text-end"><button class="btn btn-sm btn-outline-primary py-0" onclick="window.NOC.viewCustomer(${c.id})">Troubleshoot</button></td>
            </tr>
        `).join('') || '<tr><td colspan="6" class="text-center text-muted py-3">Tidak ada pelanggan cocok.</td></tr>';
    }

    async function viewCustomer(id) {
        const { customer, optical, incidents, actions } = await api(`/noc/api/customers/${id}`);
        const card = document.getElementById('nocCustDetailCard');
        card.classList.remove('d-none');
        card.innerHTML = `
            <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
                <div class="fw-bold">Operasional Pelanggan: ${esc(customer.name)} (${esc(customer.pppoe_username)}) ${statusBadge(customer.pppoe_status)}</div>
                <div class="d-flex gap-2">
                    ${permSet.has('noc.router.pppoe.disconnect') && customer.router && customer.pppoe_username !== '-' ? `<button class="btn btn-sm btn-outline-danger" onclick="window.NOC.disconnectPppoe(${customer.router.id}, '${esc(customer.pppoe_username)}')">Disconnect PPPoE</button>` : ''}
                    <button class="btn btn-sm btn-light border" onclick="document.getElementById('nocCustDetailCard').classList.add('d-none')">Tutup</button>
                </div>
            </div>
            <div class="row g-2 small">
                <div class="col-md-4"><strong>Status Layanan:</strong> ${esc(customer.service_status)} | <strong>Paket:</strong> ${esc(customer.package_name)}</div>
                <div class="col-md-4"><strong>IP / MAC:</strong> ${esc(customer.ip_address)} / ${esc(customer.mac_address)}</div>
                <div class="col-md-4"><strong>ONU SN / Optical:</strong> ${esc(customer.onu_sn)} / ${optical && optical.rx_power !== null ? optical.rx_power + ' dBm' : 'N/A'}</div>
                <div class="col-md-6 mt-2"><strong>Riwayat Incident (${incidents.length}):</strong> ${incidents.map((i) => `<span class="badge bg-light text-dark border me-1">${esc(i.incident_number)} (${esc(i.status)})</span>`).join('') || '-'}</div>
                <div class="col-md-6 mt-2"><strong>Histori Disconnect / Tindakan (${actions.length}):</strong> ${actions.map((a) => `<span class="badge bg-light text-dark border me-1">${esc(a.command_key)}: ${esc(a.status)}</span>`).join('') || '-'}</div>
            </div>
        `;
    }

    /* ---------------- 7. UPSTREAMS ---------------- */
    async function loadUpstreams() {
        const { targets } = await api('/noc/api/upstreams');
        document.getElementById('nocUpstreamsBody').innerHTML = (targets || []).map((t) => `
            <tr>
                <td><div class="fw-semibold">${esc(t.name)}</div><div class="small text-muted">${esc(t.provider || '-')} • GW: ${esc(t.gateway_ip || '-')}</div></td>
                <td>${statusBadge(t.status)}</td>
                <td class="small">${t.targets_reachable || 0} / ${t.targets_total || 0}</td>
                <td class="small">${t.latency_ms !== null ? t.latency_ms + ' ms' : '-'} / ${t.packet_loss !== null ? t.packet_loss + '%' : '-'}</td>
                <td class="small">${fmtBps(t.rx_bps)} / ${fmtBps(t.tx_bps)} ${t.utilization_pct !== null ? '(' + t.utilization_pct + '%)' : ''}</td>
                <td class="small">${esc(t.location || '-')}</td>
                <td class="text-end">
                    <button class="btn btn-sm btn-outline-primary py-0" onclick="window.NOC.pollUpstream(${t.id})">Cek</button>
                    ${canAdmin ? `<button class="btn btn-sm btn-outline-danger py-0" onclick="window.NOC.delUpstream(${t.id})"><i class="bi bi-trash"></i></button>` : ''}
                </td>
            </tr>
        `).join('') || '<tr><td colspan="7" class="text-center text-muted py-3">Belum ada target Metro/Upstream didaftarkan (Not Configured).</td></tr>';
    }

    /* ---------------- 8. TOPOLOGY ---------------- */
    async function loadTopology() {
        const areaId = document.getElementById('nocTopoAreaFilter').value;
        const { nodes, edges } = await api('/noc/api/topology' + (areaId ? '?area_id=' + areaId : ''));
        const canvas = document.getElementById('nocTopoCanvas');
        if (canAdmin) {
            const opts = nodes.map((n) => `<option value="${n.id}">${esc(n.label)} (${esc(n.node_type)})</option>`).join('');
            const pSel = document.getElementById('nocTopoParentSel');
            const cSel = document.getElementById('nocTopoChildSel');
            if (pSel) pSel.innerHTML = opts;
            if (cSel) cSel.innerHTML = opts;
        }
        if (!nodes.length) {
            canvas.innerHTML = '<div class="text-center text-muted py-4">Belum ada node topologi dikonfigurasi.</div>';
            return;
        }
        const byType = ['upstream', 'core_router', 'distribution_router', 'olt', 'odc', 'odp', 'onu'];
        let html = '';
        for (const t of byType) {
            const group = nodes.filter((n) => n.node_type === t);
            if (!group.length) continue;
            html += `<div class="mb-3"><div class="small fw-bold text-uppercase text-muted mb-1">${t.replace('_', ' ')}</div><div class="d-flex flex-wrap gap-2">`;
            html += group.map((n) => `
                <div class="topo-node ${esc(n.device_status)}">
                    <div class="d-flex justify-content-between align-items-center mb-1"><strong class="small">${esc(n.label)}</strong>${statusBadge(n.device_status)}</div>
                    <div class="text-muted" style="font-size:0.75rem;">Pelanggan terdampak: <strong>${n.affected_customers || 0}</strong></div>
                </div>
            `).join('');
            html += '</div></div>';
        }
        if (edges.length) {
            const nameMap = Object.fromEntries(nodes.map((n) => [n.id, n.label]));
            html += `<div class="mt-3 pt-2 border-top small"><strong>Jalur Koneksi (${edges.length}):</strong> ` +
                edges.map((e) => `<span class="badge bg-light text-dark border me-1 mb-1">${esc(nameMap[e.parent_node_id] || e.parent_node_id)} → ${esc(nameMap[e.child_node_id] || e.child_node_id)}</span>`).join('') +
                '</div>';
        }
        canvas.innerHTML = html;
    }

    /* ---------------- 9. INCIDENTS (CREATE, EDIT PENUH, ASSIGN, COMMENT, CLOSE) ---------------- */
    async function loadIncidents() {
        const { incidents } = await api('/noc/api/incidents');
        document.getElementById('nocIncidentsBody').innerHTML = (incidents || []).map((i) => `
            <tr>
                <td class="font-monospace small fw-bold">${esc(i.incident_number)}</td>
                <td>${esc(i.title)} ${i.is_mass_outage ? '<span class="badge bg-danger ms-1">MASS OUTAGE</span>' : ''}</td>
                <td class="small">${esc(i.category)}</td>
                <td><span class="badge bg-${i.priority === 'critical' ? 'danger' : (i.priority === 'high' ? 'warning text-dark' : 'secondary')}">${esc(i.priority)}</span></td>
                <td><span class="badge bg-info-subtle text-dark border">${esc(i.status)}</span></td>
                <td class="small">${esc(i.assigned_to || i.technician_name || '-')}</td>
                <td>${i.affected_customers_count || 0}</td>
                <td class="small">${esc(i.occurred_at)}</td>
                <td class="text-end"><button class="btn btn-sm btn-outline-primary py-0" onclick="window.NOC.viewIncident(${i.id})">Kelola</button></td>
            </tr>
        `).join('') || '<tr><td colspan="9" class="text-center text-muted py-3">Belum ada tiket incident.</td></tr>';
    }

    async function viewIncident(id) {
        const { incident } = await api(`/noc/api/incidents/${id}`);
        const card = document.getElementById('nocIncidentDetailCard');
        card.classList.remove('d-none');
        const canManage = permSet.has('noc.incident.manage');
        card.innerHTML = `
            <div class="d-flex justify-content-between align-items-center mb-2">
                <div class="fw-bold">${esc(incident.incident_number)} — ${esc(incident.title)}</div>
                <button class="btn btn-sm btn-light border" onclick="document.getElementById('nocIncidentDetailCard').classList.add('d-none')">Tutup Panel</button>
            </div>
            ${canManage ? `
            <form id="incEditForm" class="row g-2 p-2 bg-light border rounded-3 mb-2 small" onsubmit="return window.NOC.saveIncidentEdit(event, ${incident.id})">
                <div class="col-md-4"><label class="fw-bold">Judul</label><input class="form-control form-control-sm" id="incEdTitle" value="${esc(incident.title)}"></div>
                <div class="col-md-2"><label class="fw-bold">Prioritas</label><select class="form-select form-select-sm" id="incEdPrio">${['critical','high','medium','low'].map((p) => `<option value="${p}" ${incident.priority === p ? 'selected' : ''}>${p}</option>`).join('')}</select></div>
                <div class="col-md-2"><label class="fw-bold">Status</label><select class="form-select form-select-sm" id="incEdStatus">${['open','acknowledged','investigating','escalated','resolved','closed'].map((s) => `<option value="${s}" ${incident.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
                <div class="col-md-2"><label class="fw-bold">Petugas PJ</label><input class="form-control form-control-sm" id="incEdAssign" value="${esc(incident.assigned_to || '')}" placeholder="Username NOC"></div>
                <div class="col-md-2"><label class="fw-bold">Terdampak</label><input type="number" class="form-control form-control-sm" id="incEdAff" value="${incident.affected_customers_count || 0}"></div>
                <div class="col-md-4"><label class="fw-bold">Kronologi</label><input class="form-control form-control-sm" id="incEdChron" value="${esc(incident.chronology || '')}"></div>
                <div class="col-md-4"><label class="fw-bold">Troubleshooting</label><input class="form-control form-control-sm" id="incEdTs" value="${esc(incident.troubleshooting_steps || '')}"></div>
                <div class="col-md-4"><label class="fw-bold">Hasil Pemeriksaan</label><input class="form-control form-control-sm" id="incEdRes" value="${esc(incident.inspection_result || '')}"></div>
                <div class="col-12 text-end">
                    <button type="button" class="btn btn-sm btn-outline-secondary me-1" onclick="window.NOC.closeIncidentNow(${incident.id})">Tutup Incident (Closed)</button>
                    <button type="submit" class="btn btn-sm btn-primary fw-bold">Simpan Perubahan Incident</button>
                </div>
            </form>` : ''}
            <div class="fw-bold small mb-1">Histori &amp; Komentar Incident:</div>
            <div class="border rounded-3 p-2 bg-light-subtle mb-2" style="max-height:180px;overflow-y:auto;">
                ${(incident.comments || []).map((c) => `<div class="small mb-1"><strong>${esc(c.author_username)}</strong> <span class="badge bg-white text-dark border">${esc(c.action_type)}</span> <span class="text-muted">(${esc(c.created_at)})</span>: ${esc(c.body)}</div>`).join('')}
            </div>
            <div class="input-group input-group-sm">
                <input class="form-control" id="incNewComment" placeholder="Tambah catatan kronologi / komentar / laporan lapangan...">
                <button class="btn btn-outline-primary" onclick="window.NOC.addIncidentComment(${incident.id})">Kirim</button>
            </div>
        `;
    }

    /* ---------------- 10. ALERTS & RULES ---------------- */
    async function loadAlerts() {
        const [{ alerts }, { rules }] = await Promise.all([api('/noc/api/alerts'), api('/noc/api/alert-rules')]);
        document.getElementById('nocAlertsBody').innerHTML = (alerts || []).map((a) => `
            <tr>
                <td><span class="badge bg-${a.priority === 'critical' ? 'danger' : (a.priority === 'high' ? 'warning text-dark' : 'secondary')}">${esc(a.priority)}</span></td>
                <td><div class="fw-semibold">${esc(a.title)}</div><div class="small text-muted">${esc(a.trigger_condition || '')}</div></td>
                <td class="small">${esc(a.category)}</td>
                <td><span class="badge bg-light text-dark border">${esc(a.status)}</span></td>
                <td class="small">${esc(a.triggered_at)}</td>
                <td class="text-end">
                    ${a.status === 'open' ? `<button class="btn btn-sm btn-outline-warning py-0" onclick="window.NOC.setAlertStatus(${a.id},'acknowledged')">Ack</button>` : ''}
                    ${a.status !== 'resolved' ? `<button class="btn btn-sm btn-outline-success py-0" onclick="window.NOC.setAlertStatus(${a.id},'resolved')">Resolve</button>` : ''}
                </td>
            </tr>
        `).join('') || '<tr><td colspan="6" class="text-center text-muted py-3">Belum ada alert monitoring aktual.</td></tr>';

        document.getElementById('nocAlertRulesBody').innerHTML = (rules || []).map((r) => `
            <tr>
                <td class="fw-semibold small">${esc(r.name)}</td>
                <td class="font-monospace small">${esc(r.metric)}</td>
                <td>${canAdmin ? `<input type="number" class="form-control form-control-sm" style="width:85px;" id="rlThr_${r.id}" value="${r.threshold}">` : r.threshold}</td>
                <td>${canAdmin ? `<input type="number" class="form-control form-control-sm" style="width:95px;" id="rlCd_${r.id}" value="${r.cooldown_sec}">` : r.cooldown_sec + 's'}</td>
                <td>${canAdmin ? `<input type="checkbox" class="form-check-input" id="rlWa_${r.id}" ${r.notify_whatsapp ? 'checked' : ''}>` : (r.notify_whatsapp ? 'Aktif' : 'Nonaktif')}</td>
                <td>${canAdmin ? `<input type="checkbox" class="form-check-input" id="rlAct_${r.id}" ${r.is_active ? 'checked' : ''}>` : (r.is_active ? 'Ya' : 'Tidak')}</td>
                ${canAdmin ? `<td class="text-end"><button class="btn btn-sm btn-outline-primary py-0" onclick="window.NOC.saveRule(${r.id})">Simpan</button></td>` : ''}
            </tr>
        `).join('');
    }

    /* ---------------- 11. MAINTENANCE & HANDOVER ---------------- */
    async function loadMaintenance() {
        const [{ maintenances }, { handovers }] = await Promise.all([api('/noc/api/maintenances'), api('/noc/api/handovers')]);
        document.getElementById('nocMaintList').innerHTML = (maintenances || []).map((m) => `
            <div class="p-2 mb-2 border rounded-3">
                <div class="d-flex justify-content-between"><strong>${esc(m.title)}</strong><span class="badge bg-info-subtle text-dark border">${esc(m.status)}</span></div>
                <div class="text-muted">${esc(m.target_label || '-')} • ${esc(m.scheduled_start)} s/d ${esc(m.scheduled_end)}</div>
                <div>${esc(m.service_impact || '')}</div>
            </div>
        `).join('') || '<div class="text-muted text-center py-3">Belum ada jadwal maintenance.</div>';

        document.getElementById('nocHandoverList').innerHTML = (handovers || []).map((h) => `
            <div class="p-2 mb-2 border rounded-3">
                <div class="d-flex justify-content-between"><strong>${esc(h.outgoing_staff)} → ${esc(h.incoming_staff)}</strong><span class="text-muted">${esc(h.handover_at)}</span></div>
                <div>${esc(h.ongoing_issues || '-')}</div>
                <div class="text-muted">Lanjutan: ${esc(h.pending_tasks || '-')}</div>
            </div>
        `).join('') || '<div class="text-muted text-center py-3">Belum ada catatan handover.</div>';
    }

    /* ---------------- 12. COMMANDS & APPROVALS ---------------- */
    async function loadCommands() {
        const { commands } = await api('/noc/api/commands');
        document.getElementById('nocCommandsBody').innerHTML = (commands || []).map((c) => `
            <tr>
                <td class="small">${esc(c.created_at)}</td>
                <td class="small">${esc(c.device_name || c.device_type)} <div class="text-muted font-monospace">${esc(c.target_ref || '')}</div></td>
                <td class="font-monospace small">${esc(c.command_key)}</td>
                <td><span class="badge bg-${c.risk_level === 'high' ? 'danger' : (c.risk_level === 'medium' ? 'warning text-dark' : 'secondary')}">${esc(c.risk_level)}</span></td>
                <td class="small"><strong>${esc(c.requested_by)}</strong><div class="text-muted">${esc(c.reason)}</div></td>
                <td class="small"><span class="badge bg-light text-dark border">${esc(c.status)}</span><div class="text-muted">${esc(c.result_summary || '')}</div></td>
                <td class="text-end">
                    ${canAdmin && c.approval_status === 'pending' ? `
                        <button class="btn btn-sm btn-success py-0" onclick="window.NOC.decideCmd(${c.id},'approve')">Approve</button>
                        <button class="btn btn-sm btn-outline-danger py-0" onclick="window.NOC.decideCmd(${c.id},'reject')">Reject</button>
                    ` : `<span class="small text-muted">${esc(c.approval_status)}</span>`}
                </td>
            </tr>
        `).join('') || '<tr><td colspan="7" class="text-center text-muted py-3">Belum ada riwayat tindakan perangkat.</td></tr>';
    }

    /* ---------------- 13. REPORTS & AUDIT ---------------- */
    async function loadReports() {
        const days = document.getElementById('nocReportDays').value;
        const [repRes, audRes] = await Promise.all([
            permSet.has('noc.report.view') ? api('/noc/api/reports?days=' + days) : Promise.resolve({ report: { mttr: {}, device_uptime: [] } }),
            permSet.has('noc.audit.view') ? api('/noc/api/audit-logs') : Promise.resolve({ logs: [] })
        ]);
        const report = repRes.report || {};
        const m = report.mttr || {};
        document.getElementById('nocReportSummary').innerHTML = `
            <div class="col-6 col-md-3"><div class="p-2 border rounded-3 text-center"><div class="small text-muted">Total Incident</div><div class="fs-5 fw-bold">${m.total_incidents || 0}</div></div></div>
            <div class="col-6 col-md-3"><div class="p-2 border rounded-3 text-center"><div class="small text-muted">Rata-rata Respons</div><div class="fs-5 fw-bold">${m.avg_response_min !== null && m.avg_response_min !== undefined ? m.avg_response_min + ' mnt' : '-'}</div></div></div>
            <div class="col-6 col-md-3"><div class="p-2 border rounded-3 text-center"><div class="small text-muted">Rata-rata Selesai (MTTR)</div><div class="fs-5 fw-bold">${m.avg_resolution_min !== null && m.avg_resolution_min !== undefined ? m.avg_resolution_min + ' mnt' : '-'}</div></div></div>
            <div class="col-6 col-md-3"><div class="p-2 border rounded-3 text-center"><div class="small text-muted">Pelanggan Terdampak</div><div class="fs-5 fw-bold">${m.total_affected_customers || 0}</div></div></div>
        `;
        document.getElementById('nocReportUptimeBody').innerHTML = (report.device_uptime || []).map((u) => `
            <tr>
                <td class="fw-semibold">${esc(u.name)}</td>
                <td class="small">${esc(u.device_type)}</td>
                <td>${u.total_samples}</td>
                <td class="text-success fw-bold">${u.uptime_pct !== null ? u.uptime_pct + '%' : 'Belum ada snapshot'}</td>
                <td class="text-danger">${u.downtime_pct !== null ? u.downtime_pct + '%' : '-'}</td>
                <td>${u.avg_latency_ms !== null ? u.avg_latency_ms + ' ms' : '-'}</td>
            </tr>
        `).join('') || '<tr><td colspan="6" class="text-center text-muted">Belum ada data uptime.</td></tr>';

        document.getElementById('nocAuditBody').innerHTML = (audRes.logs || []).map((l) => `
            <tr>
                <td class="small font-monospace">${esc(l.created_at)}</td>
                <td class="small"><strong>${esc(l.actor_username)}</strong> (${esc(l.actor_role)})</td>
                <td class="font-monospace small">${esc(l.action_type)}</td>
                <td class="small">${esc(l.device_label || '-')}</td>
                <td class="small">${esc(l.reason || '-')}</td>
                <td><span class="badge bg-${l.result_status === 'success' ? 'success' : (l.result_status === 'pending_approval' ? 'warning text-dark' : 'danger')}">${esc(l.result_status)}</span></td>
            </tr>
        `).join('') || '<tr><td colspan="6" class="text-center text-muted">Belum ada audit log NOC.</td></tr>';
    }

    const sectionLoaders = {
        dashboard: loadDashboard,
        monitoring: loadMonitoring,
        routers: loadRouters,
        olts: loadOlts,
        genieacs: loadGenie,
        customers: loadCustomers,
        upstreams: loadUpstreams,
        topology: loadTopology,
        incidents: loadIncidents,
        alerts: loadAlerts,
        maintenance: loadMaintenance,
        commands: loadCommands,
        reports: loadReports
    };

    function showSection(name) {
        currentSection = name;
        document.querySelectorAll('.noc-section').forEach((el) => el.classList.add('d-none'));
        const target = document.getElementById('sec-' + name);
        if (target) target.classList.remove('d-none');
        document.querySelectorAll('.noc-nav-btn[data-noc-section]').forEach((btn) => {
            btn.classList.toggle('active', btn.getAttribute('data-noc-section') === name);
        });
        const activeBtn = document.querySelector(`.noc-nav-btn[data-noc-section="${name}"]`);
        if (activeBtn) document.getElementById('nocTopTitle').textContent = activeBtn.textContent.trim();
        document.getElementById('nocSidebar').classList.remove('show');
        if (sectionLoaders[name]) {
            sectionLoaders[name]().catch((err) => toast('error', err.message));
        }
    }

    window.NOC = {
        viewRouter,
        viewOlt,
        viewGenieDetail,
        viewCustomer,
        viewIncident,
        pollDevice: async (id) => { try { await api(`/noc/api/devices/${id}/poll`, { method: 'POST' }); toast('success', 'Polling perangkat selesai.'); showSection(currentSection); } catch (e) { toast('error', e.message); } },
        pollUpstream: async (id) => { try { await api(`/noc/api/upstreams/${id}/poll`, { method: 'POST' }); toast('success', 'Pengecekan upstream selesai.'); loadUpstreams(); } catch (e) { toast('error', e.message); } },
        delUpstream: async (id) => { if (!confirm('Hapus target monitoring ini?')) return; try { await api(`/noc/api/upstreams/${id}`, { method: 'DELETE' }); loadUpstreams(); } catch (e) { toast('error', e.message); } },
        openPing: (devId, name) => openActionModal({ title: `Ping dari Router ${name}`, deviceType: 'mikrotik', deviceId: devId, targetRef: name, commandKey: 'ping', extraLabel: 'Target IP / Host', extraDefault: '8.8.8.8' }),
        triggerIfAction: (devId, ifName, cmdKey) => openActionModal({ title: `${cmdKey === 'interface_enable' ? 'Enable' : 'Disable'} Interface ${ifName} (Berisiko Tinggi)`, deviceType: 'mikrotik', deviceId: devId, targetRef: ifName, commandKey: cmdKey }),
        rebootOltOnu: (devId, onuIdx) => openActionModal({ title: `Reboot ONU ${onuIdx} via OLT (Berisiko Tinggi)`, deviceType: 'olt_zte_c300', deviceId: devId, targetRef: onuIdx, commandKey: 'reboot_onu' }),
        genieTask: (devId, taskKey) => openActionModal({ title: `GenieACS Task: ${taskKey} (${devId})`, deviceType: 'genieacs', targetRef: devId, commandKey: taskKey }),
        disconnectPppoe: (routerId, user) => openActionModal({ title: `Disconnect PPPoE: ${user}`, deviceType: 'mikrotik', deviceId: routerId, targetRef: user, commandKey: 'pppoe_disconnect' }),
        decideCmd: async (id, decision) => { try { await api(`/noc/api/commands/${id}/decide`, { method: 'POST', body: JSON.stringify({ decision }) }); toast('success', `Perintah di-${decision}.`); loadCommands(); } catch (e) { toast('error', e.message); } },
        setAlertStatus: async (id, status) => { try { await api(`/noc/api/alerts/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) }); loadAlerts(); } catch (e) { toast('error', e.message); } },
        saveRule: async (id) => {
            try {
                await api(`/noc/api/alert-rules/${id}`, {
                    method: 'PUT',
                    body: JSON.stringify({
                        threshold: Number(document.getElementById('rlThr_' + id).value),
                        cooldown_sec: Number(document.getElementById('rlCd_' + id).value),
                        notify_whatsapp: document.getElementById('rlWa_' + id).checked,
                        is_active: document.getElementById('rlAct_' + id).checked
                    })
                });
                toast('success', 'Aturan alert disimpan.');
            } catch (e) { toast('error', e.message); }
        },
        saveIncidentEdit: async (ev, id) => {
            ev.preventDefault();
            try {
                await api(`/noc/api/incidents/${id}`, {
                    method: 'PUT',
                    body: JSON.stringify({
                        title: document.getElementById('incEdTitle').value,
                        priority: document.getElementById('incEdPrio').value,
                        status: document.getElementById('incEdStatus').value,
                        assigned_to: document.getElementById('incEdAssign').value,
                        affected_customers_count: Number(document.getElementById('incEdAff').value) || 0,
                        chronology: document.getElementById('incEdChron').value,
                        troubleshooting_steps: document.getElementById('incEdTs').value,
                        inspection_result: document.getElementById('incEdRes').value
                    })
                });
                toast('success', 'Incident berhasil diperbarui.');
                viewIncident(id);
                loadIncidents();
            } catch (e) { toast('error', e.message); }
            return false;
        },
        closeIncidentNow: async (id) => {
            try {
                await api(`/noc/api/incidents/${id}`, { method: 'PUT', body: JSON.stringify({ status: 'closed', comment: 'Incident ditutup setelah verifikasi pemulihan.' }) });
                toast('success', 'Incident ditutup.');
                viewIncident(id);
                loadIncidents();
            } catch (e) { toast('error', e.message); }
        },
        addIncidentComment: async (id) => { try { const body = document.getElementById('incNewComment').value; await api(`/noc/api/incidents/${id}/comments`, { method: 'POST', body: JSON.stringify({ body }) }); viewIncident(id); } catch (e) { toast('error', e.message); } }
    };

    document.addEventListener('DOMContentLoaded', () => {
        document.querySelectorAll('[data-noc-section]').forEach((el) => {
            el.addEventListener('click', () => showSection(el.getAttribute('data-noc-section')));
        });
        document.getElementById('nocSidebarToggle').addEventListener('click', () => {
            document.getElementById('nocSidebar').classList.toggle('show');
        });
        const pollBtn = document.getElementById('nocTriggerPollBtn');
        if (pollBtn) {
            pollBtn.addEventListener('click', async () => {
                try { toast('info', 'Menjalankan polling latar belakang...'); await api('/noc/api/poll/run', { method: 'POST' }); toast('success', 'Polling selesai.'); showSection(currentSection); } catch (e) { toast('error', e.message); }
            });
        }
        document.getElementById('dashPeriod').addEventListener('change', loadDashboard);
        document.getElementById('dashAreaFilter').addEventListener('change', loadDashboard);
        document.getElementById('nocGenieSearchBtn').addEventListener('click', loadGenie);
        document.getElementById('nocCustSearchBtn').addEventListener('click', loadCustomers);
        document.getElementById('nocTopoAreaFilter').addEventListener('change', loadTopology);
        document.getElementById('nocReportDays').addEventListener('change', loadReports);
        document.getElementById('nocScanMassOutageBtn').addEventListener('click', async () => {
            try { const r = await api('/noc/api/mass-outage/scan', { method: 'POST' }); toast('info', `Scan selesai: ${r.detected.length} indikasi mass outage (threshold >= ${r.threshold}).`); loadAlerts(); } catch (e) { toast('error', e.message); }
        });

        document.getElementById('nocActionForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const cmdKey = document.getElementById('actCommandKey').value;
            const targetRef = document.getElementById('actTargetRef').value;
            const extra = document.getElementById('actExtraParamVal').value;
            const params = {};
            if (cmdKey === 'ping') params.target = extra;
            if (cmdKey === 'interface_enable' || cmdKey === 'interface_disable') params.interface_name = targetRef;
            if (cmdKey === 'pppoe_disconnect') params.pppoe_username = targetRef;
            if (cmdKey === 'reboot_onu') params.onu_index = targetRef;
            try {
                const { command } = await api('/noc/api/commands/execute', {
                    method: 'POST',
                    body: JSON.stringify({
                        device_type: document.getElementById('actDeviceType').value,
                        device_id: document.getElementById('actDeviceId').value || null,
                        target_ref: targetRef,
                        command_key: cmdKey,
                        params,
                        reason: document.getElementById('actReason').value
                    })
                });
                bootstrap.Modal.getInstance(document.getElementById('nocActionModal')).hide();
                toast(command.status === 'failed' ? 'warning' : 'success', `Status: ${command.status} — ${command.result_summary || 'Menunggu persetujuan Admin'}`);
            } catch (err) {
                toast('error', err.message);
            }
        });

        const bindForm = (id, url, onDone) => {
            const f = document.getElementById(id);
            if (!f) return;
            f.addEventListener('submit', async (e) => {
                e.preventDefault();
                const fd = Object.fromEntries(new FormData(f).entries());
                try { await api(url, { method: 'POST', body: JSON.stringify(fd) }); f.reset(); toast('success', 'Berhasil disimpan.'); onDone(); } catch (err) { toast('error', err.message); }
            });
        };
        bindForm('nocUpstreamCreateForm', '/noc/api/upstreams', loadUpstreams);
        bindForm('nocTopoNodeForm', '/noc/api/topology/nodes', loadTopology);
        bindForm('nocTopoEdgeForm', '/noc/api/topology/connections', loadTopology);
        bindForm('nocCreateIncidentForm', '/noc/api/incidents', loadIncidents);
        bindForm('nocMaintForm', '/noc/api/maintenances', loadMaintenance);
        bindForm('nocHandoverForm', '/noc/api/handovers', loadMaintenance);

        const firstBtn = document.querySelector('.noc-nav-btn[data-noc-section]');
        showSection(firstBtn ? firstBtn.getAttribute('data-noc-section') : 'dashboard');
    });
})(window, document);
