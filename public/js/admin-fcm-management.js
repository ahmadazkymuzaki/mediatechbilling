/**
 * MediaTech Billing — Admin FCM Management Center Interactive Controller
 * Connects to /admin/monitoring-center/fcm/api/* (zero simulated data; all live DB & FCM queries).
 */
(function () {
    const INIT = window.__FCM_INITIAL_STATE__ || {};
    const API_BASE = `${INIT.basePath || '/admin/monitoring-center/fcm'}/api`;
    const CAN_MANAGE = Boolean(INIT.canManage);

    let charts = {};
    let deviceModal = null;
    let genericModal = null;

    function esc(val) {
        return String(val ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    async function apiFetch(subPath, opts = {}) {
        const resp = await fetch(`${API_BASE}${subPath}`, {
            headers: {
                'Accept': 'application/json',
                'X-Requested-With': 'XMLHttpRequest',
                ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
                ...(opts.headers || {})
            },
            credentials: 'same-origin',
            ...opts
        });
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok || json.success === false) {
            throw new Error(json.message || `HTTP ${resp.status}`);
        }
        return json;
    }

    function statusBadgeHtml(status) {
        const s = String(status || '').toLowerCase();
        if (s === 'active' || s === 'sent' || s === 'completed') {
            return `<span class="mc-badge mc-badge-verified">${esc(status)}</span>`;
        }
        if (s === 'inactive' || s === 'unlinked' || s === 'skipped' || s === 'partial') {
            return `<span class="mc-badge mc-badge-warning">${esc(status)}</span>`;
        }
        return `<span class="mc-badge mc-badge-critical">${esc(status || 'Unknown')}</span>`;
    }

    function telemetryBadgeHtml(telemetryStatus) {
        const map = {
            fcm_accepted: '<span class="badge bg-primary-subtle text-primary border border-primary-subtle">Diterima FCM</span>',
            device_delivered: '<span class="badge bg-info-subtle text-info-emphasis border border-info-subtle">Tiba di HP</span>',
            user_opened: '<span class="badge bg-success-subtle text-success border border-success-subtle">Dibuka User</span>',
            skipped: '<span class="badge bg-secondary-subtle text-secondary">Dilewati</span>',
            failed: '<span class="badge bg-danger-subtle text-danger">Gagal</span>'
        };
        return map[telemetryStatus] || '';
    }

    // -------------------------------------------------------------------------
    // TAB NAVIGATION
    // -------------------------------------------------------------------------
    window.switchFcmTab = function (tabName) {
        document.querySelectorAll('.fcm-tab-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.fcmTab === tabName);
        });
        document.querySelectorAll('.fcm-panel-section').forEach(sec => {
            sec.classList.toggle('active', sec.id === `fcmPanel-${tabName}`);
        });

        try {
            const url = new URL(window.location.href);
            url.searchParams.set('tab', tabName);
            window.history.replaceState({}, '', url.toString());
        } catch (_) {}

        if (tabName === 'devices') loadDevices(1);
        else if (tabName === 'logs') loadLogs(1);
        else if (tabName === 'batches') loadBatches(1);
        else if (tabName === 'diagnostics') {
            searchDiagnosticUsers();
            syncTestUserDropdown();
        } else if (tabName === 'maintenance') {
            refreshMaintenanceData();
        }
    };

    // -------------------------------------------------------------------------
    // CHARTS (OVERVIEW)
    // -------------------------------------------------------------------------
    function renderOverviewCharts(overview) {
        if (typeof Chart === 'undefined' || !overview || !overview.charts) return;

        const trend = overview.charts.deliveryTrend || [];
        const roles = overview.charts.roleBreakdown || [];
        const growth = overview.charts.deviceGrowth || [];

        const destroyIfExists = (k) => { if (charts[k]) { charts[k].destroy(); delete charts[k]; } };

        // 1. Delivery Trend Line Chart
        const ctx1 = document.getElementById('chartDeliveryTrend');
        if (ctx1) {
            destroyIfExists('trend');
            charts.trend = new Chart(ctx1, {
                type: 'line',
                data: {
                    labels: trend.length ? trend.map(r => r.day) : ['Hari Ini'],
                    datasets: [
                        {
                            label: 'Sent (Diterima FCM)',
                            data: trend.length ? trend.map(r => r.sent) : [overview.kpis?.sentToday || 0],
                            borderColor: '#10b981',
                            backgroundColor: 'rgba(16, 185, 129, 0.12)',
                            fill: true,
                            tension: 0.3
                        },
                        {
                            label: 'Failed / Invalid',
                            data: trend.length ? trend.map(r => r.failed) : [overview.kpis?.failedToday || 0],
                            borderColor: '#ef4444',
                            backgroundColor: 'rgba(239, 68, 68, 0.08)',
                            fill: true,
                            tension: 0.3
                        }
                    ]
                },
                options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } } }
            });
        }

        // 2. Success vs Failed Doughnut
        const ctx2 = document.getElementById('chartSuccessVsFailed');
        if (ctx2) {
            destroyIfExists('ratio');
            const totalSent = trend.reduce((s, r) => s + (r.sent || 0), 0) || overview.kpis?.sentToday || 0;
            const totalInvalid = trend.reduce((s, r) => s + (r.invalid_token || 0), 0) || overview.kpis?.invalidToday || 0;
            const totalOtherFail = Math.max(0, (trend.reduce((s, r) => s + (r.failed || 0), 0) || overview.kpis?.failedToday || 0) - totalInvalid);

            charts.ratio = new Chart(ctx2, {
                type: 'doughnut',
                data: {
                    labels: ['Sent', 'Invalid Token', 'Failed Lainnya'],
                    datasets: [{
                        data: (totalSent + totalInvalid + totalOtherFail) > 0 ? [totalSent, totalInvalid, totalOtherFail] : [1, 0, 0],
                        backgroundColor: ['#10b981', '#f59e0b', '#ef4444']
                    }]
                },
                options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } } }
            });
        }

        // 3. Devices per Role Bar Chart
        const ctx3 = document.getElementById('chartRoleDevices');
        if (ctx3) {
            destroyIfExists('roles');
            charts.roles = new Chart(ctx3, {
                type: 'bar',
                data: {
                    labels: roles.map(r => r.role),
                    datasets: [
                        {
                            label: 'Perangkat Aktif',
                            data: roles.map(r => r.active),
                            backgroundColor: '#0b5ed7',
                            borderRadius: 6
                        },
                        {
                            label: 'Total Terdaftar',
                            data: roles.map(r => r.total),
                            backgroundColor: '#cbd5e1',
                            borderRadius: 6
                        }
                    ]
                },
                options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } } }
            });
        }

        // 4. Device Registration Growth Bar/Line
        const ctx4 = document.getElementById('chartDeviceGrowth');
        if (ctx4) {
            destroyIfExists('growth');
            charts.growth = new Chart(ctx4, {
                type: 'bar',
                data: {
                    labels: growth.length ? growth.map(g => g.day) : ['Total Saat Ini'],
                    datasets: [{
                        label: 'Perangkat Terdaftar',
                        data: growth.length ? growth.map(g => g.registered) : [overview.kpis?.totalDevices || 0],
                        backgroundColor: '#6366f1',
                        borderRadius: 6
                    }]
                },
                options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } } }
            });
        }
    }

    // -------------------------------------------------------------------------
    // PAGINATION HELPER
    // -------------------------------------------------------------------------
    function renderPagination(infoElId, btnsElId, pg, onPageClickName) {
        const infoEl = document.getElementById(infoElId);
        const btnsEl = document.getElementById(btnsElId);
        if (!infoEl || !btnsEl || !pg) return;

        const start = pg.total === 0 ? 0 : (pg.page - 1) * pg.limit + 1;
        const end = Math.min(pg.total, pg.page * pg.limit);
        infoEl.textContent = `Menampilkan ${start}–${end} dari ${pg.total} data (Hal ${pg.page}/${pg.totalPages})`;

        let html = '';
        html += `<button type="button" class="btn btn-outline-secondary" ${pg.page <= 1 ? 'disabled' : ''} onclick="${onPageClickName}(${pg.page - 1})">&laquo;</button>`;
        const maxButtons = 5;
        let pStart = Math.max(1, pg.page - 2);
        let pEnd = Math.min(pg.totalPages, pStart + maxButtons - 1);
        if (pEnd - pStart < maxButtons - 1) pStart = Math.max(1, pEnd - maxButtons + 1);
        for (let p = pStart; p <= pEnd; p++) {
            html += `<button type="button" class="btn ${p === pg.page ? 'btn-primary' : 'btn-outline-secondary'}" onclick="${onPageClickName}(${p})">${p}</button>`;
        }
        html += `<button type="button" class="btn btn-outline-secondary" ${pg.page >= pg.totalPages ? 'disabled' : ''} onclick="${onPageClickName}(${pg.page + 1})">&raquo;</button>`;
        btnsEl.innerHTML = html;
    }

    // -------------------------------------------------------------------------
    // TAB 2: DEVICE DATABASE & DETAIL MODAL
    // -------------------------------------------------------------------------
    function renderDevicesRows(data) {
        const tbody = document.getElementById('devicesTableBody');
        if (!tbody) return;
        const items = data.items || [];
        if (items.length === 0) {
            tbody.innerHTML = `<tr><td colspan="11" class="text-center text-muted py-4">Tidak ada perangkat yang cocok dengan filter pencarian.</td></tr>`;
        } else {
            tbody.innerHTML = items.map(d => `
                <tr>
                    <td>
                        <div class="fw-semibold">${esc(d.user_name)}</div>
                        <div class="small text-muted mc-mono">ID #${esc(d.user_id)}</div>
                    </td>
                    <td><span class="mc-badge mc-badge-info">${esc(d.role_label)}</span></td>
                    <td>
                        <div class="fw-semibold">${esc(d.device_name || '-')}</div>
                        <div class="small text-muted">${esc(d.manufacturer || '')} ${esc(d.device_model || '')}</div>
                    </td>
                    <td class="text-uppercase small fw-semibold">${esc(d.platform || '-')}</td>
                    <td>
                        <div>${esc(d.app_name || '-')}</div>
                        <div class="small text-muted mc-mono">${esc(d.package_name || '-')}</div>
                    </td>
                    <td class="mc-mono small">${esc(d.app_version || '-')}</td>
                    <td><span class="fcm-token-pill">${esc(d.masked_token)}</span></td>
                    <td>${statusBadgeHtml(d.token_status)}</td>
                    <td>
                        <span class="badge ${d.notification_permission === 'granted' ? 'bg-success-subtle text-success' : d.notification_permission === 'denied' ? 'bg-danger-subtle text-danger' : 'bg-secondary-subtle text-secondary'}">
                            ${esc(d.notification_permission || 'unknown')}
                        </span>
                    </td>
                    <td class="small">
                        <div title="Registrasi Terakhir">${esc(d.last_registered_at || '-')}</div>
                        <div class="text-muted" title="Aktif Terakhir">Aktif: ${esc(d.last_seen_at || '-')}</div>
                    </td>
                    <td class="text-end">
                        <div class="btn-group btn-group-sm">
                            <button type="button" class="btn btn-outline-primary" onclick="openDeviceDetail(${d.id})" title="Detail & Aksi">
                                <i class="bi bi-eye"></i> Detail
                            </button>
                            <button type="button" class="btn btn-outline-secondary" onclick="quickDiagnoseDevice(${d.id})" title="Diagnostik">
                                <i class="bi bi-stethoscope"></i>
                            </button>
                        </div>
                    </td>
                </tr>
            `).join('');
        }
        renderPagination('devicesPaginationInfo', 'devicesPaginationBtns', data.pagination, 'loadDevices');
    }

    window.loadDevices = async function (page = 1) {
        try {
            const qs = new URLSearchParams({
                page: String(page),
                limit: '20',
                search: document.getElementById('devFilterSearch')?.value || '',
                role: document.getElementById('devFilterRole')?.value || '',
                token_status: document.getElementById('devFilterStatus')?.value || '',
                app_name: document.getElementById('devFilterApp')?.value || '',
                platform: document.getElementById('devFilterPlatform')?.value || '',
                sort_by: document.getElementById('devFilterSort')?.value || 'updated_at'
            });
            const data = await apiFetch(`/devices?${qs.toString()}`);
            renderDevicesRows(data);
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Gagal Memuat Perangkat', text: err.message });
        }
    };

    window.openDeviceDetail = async function (deviceId) {
        try {
            const { device: d } = await apiFetch(`/devices/${deviceId}`);
            const bodyEl = document.getElementById('deviceDetailModalBody');
            const footerEl = document.getElementById('deviceDetailModalFooter');

            const logsHtml = (d.recentLogs || []).length
                ? d.recentLogs.map(l => `
                    <tr>
                        <td class="mc-mono small">${esc(l.created_at)}</td>
                        <td>${esc(l.notification_type)}</td>
                        <td>${esc(l.title)}</td>
                        <td>${statusBadgeHtml(l.delivery_status)} ${telemetryBadgeHtml(l.telemetry_status)}</td>
                        <td class="small text-muted mc-mono">${esc(l.firebase_message_id || l.error_code || '-')}</td>
                    </tr>
                `).join('')
                : `<tr><td colspan="5" class="text-center text-muted py-2">Belum ada riwayat pengiriman ke perangkat ini.</td></tr>`;

            const errHtml = (d.errorHistory || []).length
                ? d.errorHistory.map(e => `<li class="list-group-item small"><span class="mc-mono text-danger fw-bold">${esc(e.error_code || e.delivery_status)}</span> (${esc(e.created_at)}): ${esc(e.error_message || '-')}</li>`).join('')
                : `<li class="list-group-item small text-muted">Tidak ada error pengiriman tercatat.</li>`;

            bodyEl.innerHTML = `
                <div class="row g-3 mb-3">
                    <div class="col-md-6">
                        <div class="p-3 rounded border bg-light bg-opacity-50 h-100 small">
                            <div class="fw-bold text-uppercase text-muted mb-2">Identitas Pengguna</div>
                            <div><strong>Nama:</strong> ${esc(d.user_name)}</div>
                            <div><strong>Role / User ID:</strong> ${esc(d.role_label)} (#${esc(d.user_id)})</div>
                            <div><strong>Telepon:</strong> ${esc(d.user_phone || '-')}</div>
                            <div><strong>Perangkat Aktif Akun Ini:</strong> <span class="badge bg-primary">${esc(d.activeSiblingDevices)} HP/Perangkat</span></div>
                        </div>
                    </div>
                    <div class="col-md-6">
                        <div class="p-3 rounded border bg-light bg-opacity-50 h-100 small">
                            <div class="fw-bold text-uppercase text-muted mb-2">Informasi Perangkat &amp; Token</div>
                            <div><strong>Device ID:</strong> #${esc(d.id)} · <span class="mc-mono">${esc(d.installation_id)}</span></div>
                            <div><strong>Model:</strong> ${esc(d.manufacturer || '')} ${esc(d.device_model || '')} (${esc(d.platform)})</div>
                            <div><strong>Aplikasi:</strong> ${esc(d.app_name || '-')} v${esc(d.app_version || '-')}</div>
                            <div><strong>Package:</strong> <span class="mc-mono">${esc(d.package_name || '-')}</span></div>
                            <div><strong>Project ID APK:</strong> <span class="mc-mono">${esc(d.firebase_project_id || '-')}</span></div>
                            <div class="mt-1"><strong>Token Masked:</strong> <span class="fcm-token-pill">${esc(d.masked_token)}</span></div>
                        </div>
                    </div>
                </div>

                <div class="row g-2 mb-3 small">
                    <div class="col-sm-3"><div class="p-2 border rounded">Status Token:<br>${statusBadgeHtml(d.token_status)}</div></div>
                    <div class="col-sm-3"><div class="p-2 border rounded">Izin Notifikasi:<br><strong>${esc(d.notification_permission)}</strong></div></div>
                    <div class="col-sm-3"><div class="p-2 border rounded">Registrasi / Refresh:<br><span class="mc-mono">${esc(d.last_token_refresh_at || d.last_registered_at || '-')}</span></div></div>
                    <div class="col-sm-3"><div class="p-2 border rounded">Terakhir Aktif:<br><span class="mc-mono">${esc(d.last_seen_at || '-')}</span></div></div>
                </div>

                <h6 class="fw-bold small text-uppercase mb-2">Riwayat Pengiriman Terakhir (Maks 25)</h6>
                <div class="table-responsive border rounded mb-3">
                    <table class="table table-sm mc-table mb-0">
                        <thead><tr><th>Waktu</th><th>Tipe</th><th>Judul</th><th>Status</th><th>Message ID / Kode</th></tr></thead>
                        <tbody>${logsHtml}</tbody>
                    </table>
                </div>

                <h6 class="fw-bold small text-uppercase mb-2">Riwayat Error Firebase</h6>
                <ul class="list-group">${errHtml}</ul>
            `;

            if (CAN_MANAGE) {
                const toggleBtn = d.token_status === 'active'
                    ? `<button type="button" class="btn btn-warning btn-sm" onclick="performDeviceAction(${d.id}, 'deactivate')">Nonaktifkan Perangkat</button>`
                    : (d.token_status !== 'invalid'
                        ? `<button type="button" class="btn btn-success btn-sm" onclick="performDeviceAction(${d.id}, 'activate')">Aktifkan Kembali</button>`
                        : '');

                footerEl.innerHTML = `
                    <div class="d-flex flex-wrap gap-2">
                        <button type="button" class="btn btn-primary btn-sm" onclick="sendQuickTestToDevice(${d.id})">
                            <i class="bi bi-send-check me-1"></i>Kirim Test Notification
                        </button>
                        ${toggleBtn}
                    </div>
                    <button type="button" class="btn btn-outline-danger btn-sm" onclick="performDeviceAction(${d.id}, 'unlink')">
                        <i class="bi bi-link-45deg me-1"></i>Hapus Hubungan Perangkat
                    </button>
                `;
            } else {
                footerEl.innerHTML = `<button type="button" class="btn btn-secondary btn-sm" data-bs-dismiss="modal">Tutup</button>`;
            }

            if (!deviceModal) deviceModal = new bootstrap.Modal(document.getElementById('deviceDetailModal'));
            deviceModal.show();
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Gagal Memuat Detail', text: err.message });
        }
    };

    window.performDeviceAction = async function (deviceId, action) {
        const labels = {
            deactivate: 'Menonaktifkan perangkat ini akan menghentikan push notification ke HP tersebut hingga diaktifkan ulang.',
            activate: 'Aktifkan kembali pengiriman push notification ke perangkat ini?',
            unlink: 'Menghapus hubungan perangkat akan mencabut token perangkat ini dari akun pengguna (perangkat lain milik akun tersebut tetap aman).'
        };
        const confirmRes = await Swal.fire({
            icon: 'warning',
            title: 'Konfirmasi Tindakan',
            text: labels[action] || 'Lanjutkan tindakan?',
            showCancelButton: true,
            confirmButtonText: 'Ya, Lanjutkan',
            cancelButtonText: 'Batal'
        });
        if (!confirmRes.isConfirmed) return;

        try {
            const res = await apiFetch(`/devices/${deviceId}/action`, {
                method: 'POST',
                body: JSON.stringify({ action })
            });
            Swal.fire({ icon: 'success', title: 'Berhasil', text: res.message, timer: 1800, showConfirmButton: false });
            if (deviceModal) deviceModal.hide();
            loadDevices(1);
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Gagal', text: err.message });
        }
    };

    window.sendQuickTestToDevice = async function (deviceId) {
        const confirmRes = await Swal.fire({
            icon: 'question',
            title: `Kirim Test ke Perangkat #${deviceId}?`,
            text: 'Notifikasi berlabel [TEST] akan dikirim langsung melalui Firebase Cloud Messaging.',
            showCancelButton: true,
            confirmButtonText: 'Kirim Sekarang',
            cancelButtonText: 'Batal'
        });
        if (!confirmRes.isConfirmed) return;

        try {
            const res = await apiFetch('/test-notification', {
                method: 'POST',
                body: JSON.stringify({
                    target_type: 'device',
                    device_id: deviceId,
                    title: '[TEST] Uji Perangkat MediaTech Billing',
                    body: `Pengujian langsung ke Perangkat #${deviceId} berhasil diproses.`
                })
            });
            const d = res.dispatch;
            Swal.fire({
                icon: d.successCount > 0 ? 'success' : 'warning',
                title: d.successCount > 0 ? 'Test Terkirim ke FCM' : 'Pengiriman Gagal / Ditolak',
                text: `Berhasil: ${d.successCount}/${d.totalDevices} perangkat (Gagal: ${d.failedCount}).`
            });
            openDeviceDetail(deviceId);
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Gagal Mengirim Test', text: err.message });
        }
    };

    window.quickDiagnoseDevice = async function (deviceId) {
        switchFcmTab('diagnostics');
        try {
            const { diagnostics } = await apiFetch(`/diagnostics?device_id=${encodeURIComponent(deviceId)}`);
            renderDiagnosticsOutput(diagnostics);
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Diagnostik Gagal', text: err.message });
        }
    };

    // -------------------------------------------------------------------------
    // TAB 3: NOTIFICATION LOGS
    // -------------------------------------------------------------------------
    let cachedLogsMap = new Map();

    window.loadLogs = async function (page = 1) {
        try {
            const qs = new URLSearchParams({
                page: String(page),
                limit: '25',
                from: document.getElementById('logFilterFrom')?.value || '',
                to: document.getElementById('logFilterTo')?.value || '',
                role: document.getElementById('logFilterRole')?.value || '',
                status: document.getElementById('logFilterStatus')?.value || '',
                notification_type: document.getElementById('logFilterType')?.value || '',
                search: document.getElementById('logFilterSearch')?.value || ''
            });
            const data = await apiFetch(`/logs?${qs.toString()}`);

            const typeSelect = document.getElementById('logFilterType');
            if (typeSelect && typeSelect.options.length <= 1 && Array.isArray(data.distinctTypes)) {
                data.distinctTypes.forEach(t => {
                    const opt = document.createElement('option');
                    opt.value = t;
                    opt.textContent = t;
                    typeSelect.appendChild(opt);
                });
            }

            cachedLogsMap.clear();
            const tbody = document.getElementById('logsTableBody');
            const items = data.items || [];
            if (items.length === 0) {
                tbody.innerHTML = `<tr><td colspan="8" class="text-center text-muted py-4">Belum ada log pengiriman pada filter ini.</td></tr>`;
            } else {
                tbody.innerHTML = items.map(l => {
                    cachedLogsMap.set(l.id, l);
                    return `
                        <tr>
                            <td class="mc-mono small">${esc(l.created_at)}</td>
                            <td>
                                <div class="fw-semibold">${esc(l.recipient_name)}</div>
                                <div class="small text-muted mc-mono">User #${esc(l.user_id || '-')}</div>
                            </td>
                            <td><span class="mc-badge mc-badge-info">${esc(l.role_label)}</span></td>
                            <td>
                                <div class="fw-semibold">${esc(l.title)}</div>
                                <div class="small text-muted mc-mono">${esc(l.notification_type)}</div>
                            </td>
                            <td class="small">${esc(l.device_name || (l.device_id ? `Device #${l.device_id}` : '-'))}</td>
                            <td>
                                <div>${statusBadgeHtml(l.delivery_status)}</div>
                                <div class="mt-1">${telemetryBadgeHtml(l.telemetry_status)}</div>
                            </td>
                            <td class="small mc-mono text-truncate" style="max-width: 210px;" title="${esc(l.firebase_message_id || l.error_message || '')}">
                                ${l.firebase_message_id ? esc(l.firebase_message_id) : `<span class="text-danger">${esc(l.error_code || '')} ${esc(l.error_message || '')}</span>`}
                            </td>
                            <td class="text-end">
                                <button type="button" class="btn btn-outline-secondary btn-sm" onclick="openLogDetail(${l.id})">Detail</button>
                            </td>
                        </tr>
                    `;
                }).join('');
            }
            renderPagination('logsPaginationInfo', 'logsPaginationBtns', data.pagination, 'loadLogs');
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Gagal Memuat Log', text: err.message });
        }
    };

    window.openLogDetail = function (logId) {
        const l = cachedLogsMap.get(logId);
        if (!l) return;
        document.getElementById('genericFcmModalTitle').textContent = `Detail Pengiriman #${l.id}`;
        document.getElementById('genericFcmModalBody').innerHTML = `
            <div class="row g-2 small mb-3">
                <div class="col-sm-6"><strong>Notification ID:</strong> <span class="mc-mono">${esc(l.notification_id)}</span></div>
                <div class="col-sm-6"><strong>Batch ID:</strong> <span class="mc-mono">${esc(l.batch_id || '-')}</span></div>
                <div class="col-sm-6"><strong>Penerima:</strong> ${esc(l.recipient_name)} (${esc(l.role_label)} #${esc(l.user_id || '-')})</div>
                <div class="col-sm-6"><strong>Perangkat:</strong> ${esc(l.device_name || '-')} (${esc(l.package_name || '-')})</div>
                <div class="col-sm-4"><strong>Status FCM:</strong> ${statusBadgeHtml(l.delivery_status)}</div>
                <div class="col-sm-4"><strong>Status Telemetri:</strong> ${telemetryBadgeHtml(l.telemetry_status)}</div>
                <div class="col-sm-4"><strong>Retry:</strong> ${esc(l.retry_count || 0)}x</div>
                <div class="col-sm-4"><strong>Sent At:</strong> <span class="mc-mono">${esc(l.sent_at || '-')}</span></div>
                <div class="col-sm-4"><strong>Delivered At:</strong> <span class="mc-mono">${esc(l.delivered_at || '-')}</span></div>
                <div class="col-sm-4"><strong>Opened At:</strong> <span class="mc-mono">${esc(l.opened_at || '-')}</span></div>
            </div>
            <div class="p-3 rounded border bg-light mb-3">
                <div class="fw-bold">${esc(l.title)}</div>
                <div class="small mt-1" style="white-space:pre-wrap;">${esc(l.body || '-')}</div>
            </div>
            <div class="small">
                <div><strong>Firebase Message ID:</strong> <span class="mc-mono">${esc(l.firebase_message_id || '-')}</span></div>
                ${l.error_code || l.error_message ? `<div class="text-danger mt-1"><strong>Error:</strong> <span class="mc-mono">${esc(l.error_code || '')}</span> — ${esc(l.error_message || '')}</div>` : ''}
            </div>
        `;
        if (!genericModal) genericModal = new bootstrap.Modal(document.getElementById('genericFcmModal'));
        genericModal.show();
    };

    // -------------------------------------------------------------------------
    // TAB 4: BATCH HISTORY
    // -------------------------------------------------------------------------
    window.loadBatches = async function (page = 1) {
        try {
            const qs = new URLSearchParams({
                page: String(page),
                limit: '20',
                role: document.getElementById('batchFilterRole')?.value || '',
                status: document.getElementById('batchFilterStatus')?.value || ''
            });
            const data = await apiFetch(`/batches?${qs.toString()}`);
            const tbody = document.getElementById('batchesTableBody');
            const items = data.items || [];
            if (items.length === 0) {
                tbody.innerHTML = `<tr><td colspan="10" class="text-center text-muted py-4">Belum ada riwayat pengiriman batch.</td></tr>`;
            } else {
                tbody.innerHTML = items.map(b => `
                    <tr>
                        <td class="mc-mono small fw-semibold">${esc(b.batch_id)}</td>
                        <td class="small mc-mono">
                            <div>${esc(b.started_at || b.created_at)}</div>
                            <div class="text-muted">${esc(b.completed_at || '-')}</div>
                        </td>
                        <td>
                            <div class="fw-semibold">${esc(b.notification_type)}</div>
                            <div class="small text-muted text-truncate" style="max-width:200px;">${esc(b.title || '')}</div>
                        </td>
                        <td class="text-uppercase small fw-bold">${esc(b.target_role || '-')}</td>
                        <td class="fw-bold">${esc(b.total_devices)}</td>
                        <td class="text-success fw-bold">${esc(b.success_count)}</td>
                        <td class="text-danger fw-bold">${esc(b.failed_count)}</td>
                        <td class="text-warning fw-bold">${esc(b.invalid_token_count)}</td>
                        <td>${statusBadgeHtml(b.status)}</td>
                        <td class="text-end">
                            <button type="button" class="btn btn-outline-primary btn-sm" onclick="openBatchDetail('${esc(b.batch_id)}')">Buka</button>
                        </td>
                    </tr>
                `).join('');
            }
            renderPagination('batchesPaginationInfo', 'batchesPaginationBtns', data.pagination, 'loadBatches');
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Gagal Memuat Batch', text: err.message });
        }
    };

    window.openBatchDetail = async function (batchId) {
        try {
            const data = await apiFetch(`/batches/${encodeURIComponent(batchId)}`);
            const b = data.batch;
            const rowsHtml = (data.items || []).map(it => `
                <tr>
                    <td>#${esc(it.device_id || '-')} · ${esc(it.device_name || '-')}</td>
                    <td>${esc(it.role_label)} #${esc(it.user_id || '-')}</td>
                    <td><span class="fcm-token-pill">${esc(it.masked_token)}</span></td>
                    <td>${statusBadgeHtml(it.delivery_status)}</td>
                    <td class="small mc-mono">${esc(it.firebase_message_id || it.error_code || '-')}</td>
                </tr>
            `).join('');

            document.getElementById('genericFcmModalTitle').textContent = `Rincian Batch ${b.batch_id}`;
            document.getElementById('genericFcmModalBody').innerHTML = `
                <div class="p-3 rounded border bg-light mb-3 small">
                    <div><strong>Judul:</strong> ${esc(b.title || '-')}</div>
                    <div><strong>Ringkasan:</strong> ${esc(b.body_summary || '-')}</div>
                    <div class="mt-1"><strong>Total Perangkat:</strong> ${esc(b.total_devices)} · <span class="text-success">Berhasil: ${esc(b.success_count)}</span> · <span class="text-danger">Gagal: ${esc(b.failed_count)}</span> · <span class="text-warning">Invalid: ${esc(b.invalid_token_count)}</span></div>
                </div>
                <div class="table-responsive border rounded">
                    <table class="table table-sm mc-table mb-0">
                        <thead><tr><th>Perangkat</th><th>Akun</th><th>Token Masked</th><th>Status</th><th>Message ID / Error</th></tr></thead>
                        <tbody>${rowsHtml}</tbody>
                    </table>
                </div>
            `;
            if (!genericModal) genericModal = new bootstrap.Modal(document.getElementById('genericFcmModal'));
            genericModal.show();
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Gagal Memuat Rincian Batch', text: err.message });
        }
    };

    // -------------------------------------------------------------------------
    // TAB 5: DIAGNOSTICS & TEST NOTIFICATION
    // -------------------------------------------------------------------------
    window.searchDiagnosticUsers = async function () {
        const role = document.getElementById('diagRoleSelect')?.value || 'customer';
        const q = document.getElementById('diagUserSearch')?.value || '';
        const sel = document.getElementById('diagUserIdSelect');
        if (!sel) return;
        try {
            const data = await apiFetch(`/users-lookup?role=${encodeURIComponent(role)}&q=${encodeURIComponent(q)}`);
            sel.innerHTML = (data.users || []).map(u => `<option value="${u.id}">#${u.id} — ${esc(u.label)} ${u.sub ? `(${esc(u.sub)})` : ''}</option>`).join('')
                || `<option value="">Tidak ditemukan</option>`;
        } catch (_) {}
    };

    window.syncTestUserDropdown = async function () {
        const role = document.getElementById('testRoleSelect')?.value || 'admin';
        const q = document.getElementById('testUserSearch')?.value || '';
        const sel = document.getElementById('testUserIdSelect');
        if (!sel) return;
        try {
            const data = await apiFetch(`/users-lookup?role=${encodeURIComponent(role)}&q=${encodeURIComponent(q)}`);
            sel.innerHTML = (data.users || []).map(u => `<option value="${u.id}">#${u.id} — ${esc(u.label)} ${u.sub ? `(${esc(u.sub)})` : ''}</option>`).join('')
                || `<option value="">Tidak ditemukan</option>`;
        } catch (_) {}
    };

    window.toggleTestTargetInputs = function () {
        const mode = document.getElementById('testTargetType')?.value || 'user';
        document.getElementById('testRoleWrap')?.classList.toggle('d-none', mode === 'device');
        document.getElementById('testUserWrap')?.classList.toggle('d-none', mode !== 'user');
        document.getElementById('testDeviceIdWrap')?.classList.toggle('d-none', mode !== 'device');
    };

    function renderDiagnosticsOutput(diag) {
        const area = document.getElementById('diagnosticsResultArea');
        if (!area) return;

        const issuesHtml = (diag.issues || []).length
            ? diag.issues.map(i => `
                <div class="alert alert-${i.severity === 'critical' || i.severity === 'high' ? 'danger' : 'warning'} py-2 px-3 mb-2">
                    <strong>[${esc(i.code)}]</strong> ${esc(i.message)}
                </div>
            `).join('')
            : `<div class="alert alert-success py-2 px-3 mb-2"><i class="bi bi-check-circle-fill me-1"></i>Seluruh pemeriksaan lolos! Target memiliki ${esc(diag.activeDevicesCount)} perangkat aktif dan siap menerima push notification.</div>`;

        const recsHtml = (diag.recommendations || []).length
            ? `<div class="mt-2"><strong>Rekomendasi Perbaikan:</strong><ul class="mb-2 mt-1">${diag.recommendations.map(r => `<li>${esc(r)}</li>`).join('')}</ul></div>`
            : '';

        const devsHtml = (diag.devices || []).map(d => `
            <div class="p-2 border rounded bg-white mb-2">
                <div class="d-flex justify-content-between align-items-center">
                    <strong>#${esc(d.id)} ${esc(d.device_name || d.device_model)}</strong>
                    ${statusBadgeHtml(d.token_status)}
                </div>
                <div class="text-muted mc-mono mt-1" style="font-size:11px;">
                    Pkg: ${esc(d.package_name || '-')} v${esc(d.app_version || '-')} · Perm: ${esc(d.notification_permission)} · Project: ${esc(d.firebase_project_id || '-')}
                </div>
                <div class="mt-1"><span class="fcm-token-pill">${esc(d.masked_token)}</span></div>
                ${d.last_error_code ? `<div class="text-danger mt-1">Last Error: <code>${esc(d.last_error_code)}</code> — ${esc(d.last_error_message || '')}</div>` : ''}
            </div>
        `).join('');

        area.innerHTML = `
            <div class="d-flex justify-content-between align-items-center mb-2 pb-2 border-bottom">
                <span>Backend Firebase Project: <strong class="mc-mono">${esc(diag.backendFirebaseProject)}</strong></span>
                <span class="badge ${diag.healthy ? 'bg-success' : 'bg-warning text-dark'}">${diag.healthy ? 'SEHAT' : 'PERLU PERHATIAN'}</span>
            </div>
            ${issuesHtml}
            ${recsHtml}
            ${devsHtml ? `<div class="mt-2"><strong>Perangkat Terkait (${diag.devicesCount}):</strong><div class="mt-1">${devsHtml}</div></div>` : ''}
        `;
    }

    window.runAccountDiagnostics = async function () {
        const role = document.getElementById('diagRoleSelect')?.value || 'customer';
        const userId = document.getElementById('diagUserIdSelect')?.value || '';
        if (!userId) {
            Swal.fire({ icon: 'warning', title: 'Pilih Akun', text: 'Silakan pilih akun pengguna terlebih dahulu.' });
            return;
        }
        try {
            const { diagnostics } = await apiFetch(`/diagnostics?role=${encodeURIComponent(role)}&user_id=${encodeURIComponent(userId)}`);
            renderDiagnosticsOutput(diagnostics);
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Gagal Diagnostik', text: err.message });
        }
    };

    // -------------------------------------------------------------------------
    // TAB 6: DATABASE MAINTENANCE
    // -------------------------------------------------------------------------
    window.refreshMaintenanceData = async function () {
        try {
            const { summary: m } = await apiFetch('/maintenance');
            document.getElementById('maintDevicesRows').textContent = `${m.tables.fcm_devices.rows} baris`;
            document.getElementById('maintLogsRows').textContent = `${m.tables.fcm_notification_logs.rows} baris`;
            document.getElementById('maintBatchesRows').textContent = `${m.tables.fcm_notification_batches.rows} baris`;
            document.getElementById('maintAuditRows').textContent = `${m.tables.fcm_audit_logs.rows} baris`;
            document.getElementById('maintActiveDevs').textContent = m.activeDevices;
            document.getElementById('maintInvalidDevs').textContent = m.invalidDevices;
            document.getElementById('maintExpiredLogs').textContent = m.expiredLogsEligibleForCleanup;

            const auditBody = document.getElementById('auditTableBody');
            if (auditBody) {
                auditBody.innerHTML = (m.recentAudits || []).map(a => `
                    <tr>
                        <td class="mc-mono small">${esc(a.created_at)}</td>
                        <td><strong>${esc(a.actor_name)}</strong> <span class="text-muted small">(${esc(a.actor_role)})</span></td>
                        <td><span class="mc-badge mc-badge-info">${esc(a.action_type)}</span></td>
                        <td>${esc(a.summary)}</td>
                        <td class="mc-mono small text-muted">${esc(a.ip_address || '-')}</td>
                    </tr>
                `).join('') || `<tr><td colspan="5" class="text-center text-muted py-3">Belum ada log audit FCM.</td></tr>`;
            }
        } catch (_) {}
    };

    window.saveFcmRetentionPolicy = async function () {
        const days = document.getElementById('maintRetentionDays')?.value;
        try {
            const res = await apiFetch('/maintenance/retention', {
                method: 'POST',
                body: JSON.stringify({ retention_days: days })
            });
            Swal.fire({ icon: 'success', title: 'Tersimpan', text: `Retensi log diatur ke ${res.retentionDays} hari.`, timer: 1600, showConfirmButton: false });
            refreshMaintenanceData();
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Gagal', text: err.message });
        }
    };

    window.confirmCleanupOldLogs = async function () {
        const days = document.getElementById('maintRetentionDays')?.value || 60;
        const ok = await Swal.fire({
            icon: 'warning',
            title: 'Bersihkan Log Pengiriman Lama?',
            text: `Hanya log pengiriman dan batch yang lebih lama dari ${days} hari yang akan dihapus. Perangkat aktif dan audit log tetap aman.`,
            showCancelButton: true,
            confirmButtonText: 'Ya, Bersihkan',
            cancelButtonText: 'Batal'
        });
        if (!ok.isConfirmed) return;

        try {
            const res = await apiFetch('/maintenance/cleanup-logs', {
                method: 'POST',
                body: JSON.stringify({ retention_days: days })
            });
            Swal.fire({ icon: 'success', title: 'Pembersihan Selesai', text: `${res.deletedLogs} log pengiriman & ${res.deletedBatches} batch lama dihapus.` });
            refreshMaintenanceData();
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Gagal', text: err.message });
        }
    };

    window.confirmPurgeInvalidTokens = async function () {
        const ok = await Swal.fire({
            icon: 'warning',
            title: 'Hapus Record Token Invalid?',
            text: 'Hanya record perangkat berstatus Invalid Token yang akan dihapus permanen. Seluruh perangkat Active tetap utuh.',
            showCancelButton: true,
            confirmButtonText: 'Ya, Hapus Token Invalid',
            cancelButtonText: 'Batal'
        });
        if (!ok.isConfirmed) return;

        try {
            const res = await apiFetch('/maintenance/purge-invalid', { method: 'POST', body: '{}' });
            Swal.fire({ icon: 'success', title: 'Selesai', text: `${res.deletedInvalidDevices} record token invalid berhasil dibersihkan.` });
            refreshMaintenanceData();
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Gagal', text: err.message });
        }
    };

    window.checkMaintenanceDateRange = async function () {
        const from = document.getElementById('maintRangeFrom')?.value || '';
        const to = document.getElementById('maintRangeTo')?.value || '';
        try {
            const { summary } = await apiFetch(`/maintenance?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
            const r = summary.rangeSummary;
            const el = document.getElementById('maintRangeResult');
            if (el && r) {
                el.innerHTML = `Rentang <strong>${esc(from || 'awal')} s/d ${esc(to || 'kini')}</strong>: <strong>${r.logsInRange}</strong> log pengiriman &amp; <strong>${r.batchesInRange}</strong> batch.`;
            }
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Gagal', text: err.message });
        }
    };

    // -------------------------------------------------------------------------
    // DOM READY BINDINGS
    // -------------------------------------------------------------------------
    document.addEventListener('DOMContentLoaded', () => {
        renderOverviewCharts(INIT.overview);
        if (INIT.initialDevices) {
            renderDevicesRows(INIT.initialDevices);
        }

        document.getElementById('formFilterDevices')?.addEventListener('submit', (e) => {
            e.preventDefault();
            loadDevices(1);
        });
        document.getElementById('formFilterLogs')?.addEventListener('submit', (e) => {
            e.preventDefault();
            loadLogs(1);
        });

        document.getElementById('btnVerifyFirebaseSdk')?.addEventListener('click', async function () {
            const btn = this;
            btn.disabled = true;
            try {
                const res = await apiFetch('/verify-sdk', { method: 'POST', body: '{}' });
                Swal.fire({
                    icon: res.success ? 'success' : 'error',
                    title: res.success ? 'Kredensial Google FCM Valid' : 'Verifikasi Gagal',
                    text: res.result?.note || res.result?.message || 'Koneksi Firebase Admin SDK terverifikasi.'
                });
            } catch (err) {
                Swal.fire({ icon: 'error', title: 'Verifikasi Gagal', text: err.message });
            } finally {
                btn.disabled = false;
            }
        });

        document.getElementById('formSendTestNotification')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const btn = document.getElementById('btnSubmitTestNotif');
            const outBox = document.getElementById('testNotifOutput');
            const mode = document.getElementById('testTargetType').value;
            const payload = {
                target_type: mode,
                role: document.getElementById('testRoleSelect')?.value || null,
                user_id: mode === 'user' ? document.getElementById('testUserIdSelect')?.value : null,
                device_id: mode === 'device' ? document.getElementById('testDeviceIdInput')?.value : null,
                title: document.getElementById('testNotifTitle').value,
                body: document.getElementById('testNotifBody').value
            };

            btn.disabled = true;
            try {
                const res = await apiFetch('/test-notification', {
                    method: 'POST',
                    body: JSON.stringify(payload)
                });
                const d = res.dispatch;
                outBox.className = `mt-3 alert ${d.successCount > 0 ? 'alert-success' : 'alert-warning'} small py-2 px-3`;
                outBox.innerHTML = `
                    <strong>Hasil Pengiriman Test:</strong> Target ${d.totalDevices} perangkat ·
                    Berhasil diterima FCM: <strong>${d.successCount}</strong> ·
                    Gagal: <strong>${d.failedCount}</strong> ·
                    Invalid Token: <strong>${d.invalidTokenCount}</strong>
                    (Notification ID: <code class="mc-mono">${esc(d.notificationId)}</code>)
                `;
            } catch (err) {
                outBox.className = 'mt-3 alert alert-danger small py-2 px-3';
                outBox.textContent = `Gagal mengirim Test Notification: ${err.message}`;
            } finally {
                btn.disabled = false;
            }
        });

        if (INIT.activeTab && INIT.activeTab !== 'overview') {
            window.switchFcmTab(INIT.activeTab);
        }
    });
})();
