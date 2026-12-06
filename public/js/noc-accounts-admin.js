/**
 * Frontend Controller: Administrasi -> Akun & Permission NOC (/admin/noc-accounts)
 */
(function (window, document) {
    'use strict';

    const BASE = '/admin/noc-accounts';
    const init = window.NOC_ADMIN_INIT || { accounts: [], matrix: {} };
    let accountsCache = init.accounts || [];
    let matrixCache = init.matrix || { permissions: [], noc_role_defaults: {}, admin_noc_permissions: {} };

    function esc(s) {
        return String(s === null || s === undefined ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function notify(type, msg) {
        if (typeof window.showToast === 'function') window.showToast(type, msg);
        else alert(msg);
    }

    async function api(path, opts = {}) {
        const resp = await fetch(BASE + path, {
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
            ...opts
        });
        const json = await resp.json().catch(() => ({ success: false, message: 'Respons tidak valid' }));
        if (!resp.ok || !json.success) throw new Error(json.message || `HTTP ${resp.status}`);
        return json;
    }

    function updateSummaryUI(s) {
        if (!s) return;
        document.getElementById('kpiNocTotal').textContent = s.total;
        document.getElementById('kpiNocActive').textContent = s.active;
        document.getElementById('kpiNocInactive').textContent = s.inactive;
        document.getElementById('kpiNocOnline').textContent = s.currently_online;
        const lastEl = document.getElementById('kpiNocLastAct');
        if (s.last_activity) {
            lastEl.innerHTML = `@${esc(s.last_activity.username)} — <code>${esc(s.last_activity.action)}</code><div class="text-muted fw-normal" style="font-size:0.75rem;">${esc(s.last_activity.at)}</div>`;
        } else {
            lastEl.innerHTML = '<span class="text-muted fw-normal">Belum ada aktivitas terekam</span>';
        }
    }

    function renderAccountsTable(list) {
        const tbody = document.getElementById('nocAccTableBody');
        if (!list.length) {
            tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted py-4">Belum ada akun petugas NOC terdaftar.</td></tr>';
            return;
        }
        tbody.innerHTML = list.map((a) => `
            <tr>
                <td class="ps-3">
                    <div class="fw-bold">${esc(a.name)} ${a.is_online ? '<span class="badge bg-success-subtle text-success border ms-1">Online</span>' : ''}</div>
                    <div class="small text-muted font-monospace">@${esc(a.username)} • Role: NOC</div>
                </td>
                <td class="small">
                    <div>${esc(a.email || '-')}</div>
                    <div class="text-muted font-monospace">${esc(a.phone_number || '-')}</div>
                </td>
                <td class="small"><span class="badge bg-primary-subtle text-primary border">${esc(a.permission_group_label)}</span></td>
                <td>
                    ${a.is_active
                        ? '<span class="badge bg-success">Aktif</span>'
                        : '<span class="badge bg-secondary">Nonaktif</span>'}
                </td>
                <td class="small">
                    <div>Login: ${esc(a.last_login_at || '-')}</div>
                    <div class="text-muted">Aktif: ${esc(a.last_active_at || '-')}</div>
                </td>
                <td class="text-end pe-3">
                    <div class="btn-group btn-group-sm">
                        <button class="btn btn-light border" onclick="window.NocAdmin.viewDetail(${a.id})" title="Detail, Riwayat Login & Aktivitas"><i class="bi bi-eye text-primary"></i></button>
                        <button class="btn btn-light border" onclick="window.NocAdmin.openEdit(${a.id})" title="Edit Akun & Permission"><i class="bi bi-pencil-square text-info"></i></button>
                        <button class="btn btn-light border" onclick="window.NocAdmin.openReset(${a.id}, '${esc(a.username)}')" title="Reset Password"><i class="bi bi-key text-warning"></i></button>
                        <button class="btn btn-light border" onclick="window.NocAdmin.toggleStatus(${a.id}, ${!a.is_active})" title="${a.is_active ? 'Nonaktifkan' : 'Aktifkan'}">
                            <i class="bi ${a.is_active ? 'bi-slash-circle text-danger' : 'bi-check-circle text-success'}"></i>
                        </button>
                    </div>
                </td>
            </tr>
        `).join('');
    }

    async function reloadAccounts() {
        const search = document.getElementById('nocAccSearch').value;
        const status = document.getElementById('nocAccStatusFilter').value;
        const qs = new URLSearchParams({ search, status });
        const res = await api('/api/accounts?' + qs.toString());
        accountsCache = res.accounts || [];
        renderAccountsTable(accountsCache);
        updateSummaryUI(res.summary);
    }

    function renderPermCheckboxes(containerId, cls, checkedMap = {}) {
        const el = document.getElementById(containerId);
        if (!el) return;
        const perms = matrixCache.permissions || [];
        el.innerHTML = perms.map((p) => `
            <div class="col-md-6">
                <label class="d-flex align-items-start gap-2 p-2 border rounded-3 bg-light-subtle small h-100" style="cursor:pointer;">
                    <input type="checkbox" class="form-check-input mt-1 ${cls}" value="${esc(p.code)}" ${checkedMap[p.code] ? 'checked' : ''}>
                    <div>
                        <code class="fw-bold">${esc(p.code)}</code>
                        <span class="badge bg-white text-dark border ms-1">${esc(p.category)}</span>
                        <div class="text-muted">${esc(p.description)}</div>
                    </div>
                </label>
            </div>
        `).join('');
    }

    function openCreateModal() {
        document.getElementById('nocAccountFormTitle').textContent = 'Tambah Akun NOC Baru';
        document.getElementById('nocFormId').value = '';
        document.getElementById('nocAccountForm').reset();
        document.getElementById('nocFormPasswordWrap').classList.remove('d-none');
        document.getElementById('nocFormPassword').required = true;
        document.getElementById('nocFormStatusWrap').classList.remove('d-none');
        const groupPerms = (matrixCache.permission_groups && matrixCache.permission_groups.noc_operator && matrixCache.permission_groups.noc_operator.permissions) || [];
        const map = Object.fromEntries(groupPerms.map((c) => [c, true]));
        renderPermCheckboxes('nocFormPermsList', 'noc-form-perm-cb', map);
        bootstrap.Modal.getOrCreateInstance(document.getElementById('nocAccountFormModal')).show();
    }

    async function openEditModal(id) {
        const detail = await api(`/api/accounts/${id}`);
        const a = detail.account;
        document.getElementById('nocAccountFormTitle').textContent = `Edit Akun NOC — @${a.username}`;
        document.getElementById('nocFormId').value = a.id;
        document.getElementById('nocFormName').value = a.name;
        document.getElementById('nocFormUsername').value = a.username;
        document.getElementById('nocFormEmail').value = a.email || '';
        document.getElementById('nocFormPhone').value = a.phone_number || '';
        document.getElementById('nocFormGroup').value = a.permission_group || 'noc_operator';
        document.getElementById('nocFormPasswordWrap').classList.add('d-none');
        document.getElementById('nocFormPassword').required = false;
        document.getElementById('nocFormStatusWrap').classList.add('d-none');

        const effMap = Object.fromEntries((detail.effective_permissions || []).map((c) => [c, true]));
        renderPermCheckboxes('nocFormPermsList', 'noc-form-perm-cb', effMap);
        bootstrap.Modal.getOrCreateInstance(document.getElementById('nocAccountFormModal')).show();
    }

    async function viewDetail(id) {
        const d = await api(`/api/accounts/${id}`);
        const a = d.account;
        document.getElementById('nocDetailTitle').textContent = `Detail Akun NOC: ${a.name} (@${a.username})`;
        const permsBadges = (d.effective_permissions || []).map((c) => `<code class="badge bg-primary-subtle text-primary border me-1 mb-1">${esc(c)}</code>`).join('') || '<span class="text-muted">Tidak ada permission aktif</span>';
        const loginRows = (d.login_history || []).map((l) => `
            <tr>
                <td class="small font-monospace">${esc(l.login_time)}</td>
                <td><span class="badge bg-${l.status === 'success' ? 'success' : 'danger'}">${esc(l.status)}</span></td>
                <td class="small font-monospace">${esc(l.ip_address || '-')}</td>
                <td class="small">${esc(l.message || '-')}</td>
            </tr>
        `).join('') || '<tr><td colspan="4" class="text-center text-muted py-2">Belum ada riwayat login.</td></tr>';

        const actRows = (d.activity_logs || []).map((x) => `
            <tr>
                <td class="small font-monospace">${esc(x.created_at)}</td>
                <td class="small font-monospace">${esc(x.action_type)}</td>
                <td class="small">${esc(x.device_label || '-')}</td>
                <td class="small">${esc(x.reason || '-')}</td>
                <td><span class="badge bg-${x.result_status === 'success' ? 'success' : 'secondary'}">${esc(x.result_status)}</span></td>
            </tr>
        `).join('') || '<tr><td colspan="5" class="text-center text-muted py-2">Belum ada log aktivitas NOC.</td></tr>';

        document.getElementById('nocDetailBody').innerHTML = `
            <div class="row g-3 mb-3 small">
                <div class="col-md-4"><strong>Nama:</strong> ${esc(a.name)}<br><strong>Username:</strong> @${esc(a.username)}</div>
                <div class="col-md-4"><strong>Email:</strong> ${esc(a.email || '-')}<br><strong>WhatsApp:</strong> ${esc(a.phone_number || '-')}</div>
                <div class="col-md-4"><strong>Status:</strong> ${a.is_active ? 'Aktif' : 'Nonaktif'}<br><strong>Grup:</strong> ${esc(a.permission_group_label)}</div>
            </div>
            <div class="mb-3"><div class="fw-bold small mb-1">Permission Efektif (${(d.effective_permissions || []).length}):</div>${permsBadges}</div>
            <div class="row g-3">
                <div class="col-lg-5">
                    <div class="fw-bold small mb-1">Riwayat Login Akun NOC</div>
                    <div class="table-responsive border rounded-3" style="max-height:240px;">
                        <table class="table table-sm mb-0"><thead class="table-light"><tr><th>Waktu</th><th>Status</th><th>IP</th><th>Keterangan</th></tr></thead><tbody>${loginRows}</tbody></table>
                    </div>
                </div>
                <div class="col-lg-7">
                    <div class="fw-bold small mb-1">Log Aktivitas Operasional NOC</div>
                    <div class="table-responsive border rounded-3" style="max-height:240px;">
                        <table class="table table-sm mb-0"><thead class="table-light"><tr><th>Waktu</th><th>Aksi</th><th>Target</th><th>Alasan</th><th>Hasil</th></tr></thead><tbody>${actRows}</tbody></table>
                    </div>
                </div>
            </div>
        `;
        bootstrap.Modal.getOrCreateInstance(document.getElementById('nocDetailModal')).show();
    }

    window.NocAdmin = {
        viewDetail,
        openEdit: openEditModal,
        openReset: (id, username) => {
            document.getElementById('resetNocId').value = id;
            document.getElementById('resetNocLabel').textContent = `Akun: @${username}`;
            document.getElementById('resetNocPassword').value = '';
            bootstrap.Modal.getOrCreateInstance(document.getElementById('nocResetPwdModal')).show();
        },
        toggleStatus: async (id, nextActive) => {
            if (!confirm(`${nextActive ? 'Aktifkan' : 'Nonaktifkan'} akun NOC ini?`)) return;
            try {
                const r = await api(`/api/accounts/${id}/status`, { method: 'POST', body: JSON.stringify({ is_active: nextActive }) });
                notify('success', r.message);
                reloadAccounts();
            } catch (e) { notify('error', e.message); }
        }
    };

    document.addEventListener('DOMContentLoaded', () => {
        renderAccountsTable(accountsCache);
        renderPermCheckboxes('nocDefaultPermsGrid', 'noc-role-def-cb', matrixCache.noc_role_defaults || {});
        renderPermCheckboxes('adminDelegationPermsGrid', 'admin-del-cb', {});

        document.getElementById('btnOpenCreateNoc').addEventListener('click', openCreateModal);
        document.getElementById('nocAccSearch').addEventListener('input', () => reloadAccounts().catch(() => {}));
        document.getElementById('nocAccStatusFilter').addEventListener('change', () => reloadAccounts().catch(() => {}));

        document.getElementById('nocFormGroup').addEventListener('change', (e) => {
            const g = e.target.value;
            if (matrixCache.permission_groups && matrixCache.permission_groups[g]) {
                const map = Object.fromEntries(matrixCache.permission_groups[g].permissions.map((c) => [c, true]));
                renderPermCheckboxes('nocFormPermsList', 'noc-form-perm-cb', map);
            }
        });

        document.getElementById('nocAccountForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const id = document.getElementById('nocFormId').value;
            const perms = {};
            document.querySelectorAll('.noc-form-perm-cb').forEach((cb) => { perms[cb.value] = cb.checked; });
            const payload = {
                name: document.getElementById('nocFormName').value,
                username: document.getElementById('nocFormUsername').value,
                email: document.getElementById('nocFormEmail').value,
                phone_number: document.getElementById('nocFormPhone').value,
                permission_group: document.getElementById('nocFormGroup').value,
                permissions: perms
            };
            try {
                if (id) {
                    const r = await api(`/api/accounts/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
                    notify('success', r.message);
                } else {
                    payload.password = document.getElementById('nocFormPassword').value;
                    payload.status = document.getElementById('nocFormStatus').value;
                    const r = await api('/api/accounts', { method: 'POST', body: JSON.stringify(payload) });
                    notify('success', r.message);
                }
                bootstrap.Modal.getInstance(document.getElementById('nocAccountFormModal')).hide();
                reloadAccounts();
            } catch (err) {
                notify('error', err.message);
            }
        });

        document.getElementById('nocResetPwdForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const id = document.getElementById('resetNocId').value;
            const password = document.getElementById('resetNocPassword').value;
            try {
                const r = await api(`/api/accounts/${id}/reset-password`, { method: 'POST', body: JSON.stringify({ password }) });
                bootstrap.Modal.getInstance(document.getElementById('nocResetPwdModal')).hide();
                notify('success', r.message);
            } catch (err) { notify('error', err.message); }
        });

        document.getElementById('btnSaveNocRoleDefaults').addEventListener('click', async () => {
            const perms = {};
            document.querySelectorAll('.noc-role-def-cb').forEach((cb) => { perms[cb.value] = cb.checked; });
            try {
                const r = await api('/api/permissions/role-noc', { method: 'PUT', body: JSON.stringify({ permissions: perms }) });
                matrixCache.noc_role_defaults = perms;
                notify('success', r.message);
            } catch (err) { notify('error', err.message); }
        });

        const delSel = document.getElementById('delegateAdminSelect');
        if (delSel) {
            delSel.addEventListener('change', () => {
                const admId = delSel.value;
                const map = (admId && matrixCache.admin_noc_permissions && matrixCache.admin_noc_permissions[admId]) || {};
                renderPermCheckboxes('adminDelegationPermsGrid', 'admin-del-cb', map);
            });
            document.getElementById('btnGrantAllAdminNoc').addEventListener('click', () => {
                document.querySelectorAll('.admin-del-cb').forEach((cb) => { cb.checked = true; });
            });
            document.getElementById('btnRevokeAllAdminNoc').addEventListener('click', () => {
                document.querySelectorAll('.admin-del-cb').forEach((cb) => { cb.checked = false; });
            });
            document.getElementById('btnSaveAdminDelegation').addEventListener('click', async () => {
                const admId = delSel.value;
                if (!admId) { notify('warning', 'Pilih akun Admin terlebih dahulu.'); return; }
                const perms = {};
                document.querySelectorAll('.admin-del-cb').forEach((cb) => { perms[cb.value] = cb.checked; });
                try {
                    const r = await api(`/api/permissions/admin/${admId}`, { method: 'PUT', body: JSON.stringify({ permissions: perms }) });
                    if (!matrixCache.admin_noc_permissions) matrixCache.admin_noc_permissions = {};
                    matrixCache.admin_noc_permissions[admId] = perms;
                    notify('success', r.message);
                } catch (err) { notify('error', err.message); }
            });
        }
    });
})(window, document);
