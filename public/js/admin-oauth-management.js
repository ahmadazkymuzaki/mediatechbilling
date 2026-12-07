/**
 * MediaTech Billing — Admin Dashboard Controller for Authentication & Google OAuth
 */
(function () {
    'use strict';

    const state = window.__OAUTH_ADMIN_STATE__ || {};
    const BASE = state.basePath || '/admin/oauth-management';
    let cfg = state.config || {};
    let accountsData = state.connectedAccounts || { items: [], page: 1, totalPages: 1, total: 0 };
    let logsData = state.loginLogs || { items: [], page: 1, totalPages: 1, total: 0 };

    function esc(v) {
        return String(v ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function notify(icon, title, text) {
        if (window.Swal) Swal.fire({ icon, title, text: text || undefined });
        else alert(`${title}${text ? '\n' + text : ''}`);
    }

    async function api(url, opts = {}) {
        const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
        if (opts.body && typeof opts.body === 'object') {
            headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(opts.body);
        }
        const res = await fetch(url, Object.assign({}, opts, { headers, credentials: 'same-origin' }));
        const json = await res.json().catch(() => ({ success: false, message: `HTTP ${res.status}` }));
        if (!res.ok || json.success === false) throw new Error(json.message || `HTTP ${res.status}`);
        return json;
    }

    function renderConfig() {
        const badge = document.getElementById('hdrOAuthBadge');
        if (cfg.configured) {
            badge.className = 'oa-badge oa-badge-ok';
            badge.innerHTML = '<i class="bi bi-check-circle-fill"></i> Google OAuth Aktif &amp; Siap';
        } else if (!cfg.enabled) {
            badge.className = 'oa-badge oa-badge-muted';
            badge.innerHTML = '<i class="bi bi-pause-circle"></i> Dinonaktifkan';
        } else {
            badge.className = 'oa-badge oa-badge-warn';
            badge.innerHTML = '<i class="bi bi-exclamation-triangle-fill"></i> Client ID / Secret Belum Diisi';
        }

        document.getElementById('inpOAuthEnabled').checked = cfg.enabled !== false;
        document.getElementById('inpClientId').value = cfg.clientId || '';
        document.getElementById('inpClientSecret').value = '';
        document.getElementById('txtSecretStatus').textContent = cfg.hasClientSecret
            ? 'Status Secret: Tersimpan terenkripsi di server (tidak ditampilkan demi keamanan).'
            : 'Status Secret: Belum diatur.';
        document.getElementById('inpRedirectUri').value = cfg.redirectUri || '';
        document.getElementById('inpLegacyCallback').value = cfg.legacyCustomerCallbackUri || '';
        document.getElementById('txtUpdatedAt').textContent = `Pembaruan terakhir: ${cfg.updatedAt || 'Default (.env)'}`;

        const ra = cfg.roleAccess || {};
        document.getElementById('raCustomerSignup').checked = ra.customer_signup !== false;
        document.getElementById('raCustomerLogin').checked = ra.customer_login !== false;
        document.getElementById('raAdminLogin').checked = ra.admin_login !== false;
        document.getElementById('raTechnicianLogin').checked = ra.technician_login !== false;
        document.getElementById('raCollectorLogin').checked = ra.collector_login !== false;
        document.getElementById('raCashierLogin').checked = ra.cashier_login !== false;
        document.getElementById('raAgentLogin').checked = ra.agent_login !== false;
        document.getElementById('raNocLogin').checked = ra.noc_login !== false;
    }

    function renderAccounts() {
        const items = accountsData.items || [];
        document.getElementById('connectedAccountsTbody').innerHTML = items.length === 0
            ? '<tr><td colspan="8" class="text-center text-muted py-4">Belum ada akun Google yang terhubung.</td></tr>'
            : items.map((a) => `
                <tr>
                    <td class="small fw-semibold">${esc(a.provider_name || '—')}</td>
                    <td class="oa-mono small">${esc(a.user_id)}</td>
                    <td><span class="oa-badge oa-badge-info text-uppercase">${esc(a.role_type)}</span></td>
                    <td class="oa-mono small">${esc(a.provider_email || '—')}</td>
                    <td>${a.provider_email_verified ? '<span class="oa-badge oa-badge-ok">Verified</span>' : '<span class="oa-badge oa-badge-warn">Unverified</span>'}</td>
                    <td class="small">${esc(a.linked_at || '—')}</td>
                    <td class="small">${esc(a.last_login_at || '—')}</td>
                    <td class="text-end">
                        <button type="button" class="btn btn-outline-danger btn-sm" data-unlink-id="${esc(a.id)}">
                            <i class="bi bi-plug"></i> Unlink
                        </button>
                    </td>
                </tr>
            `).join('');

        document.getElementById('accountsPaginationBar').innerHTML = `
            <span>Total: <strong>${accountsData.total || 0}</strong> akun terhubung (Halaman ${accountsData.page} / ${accountsData.totalPages})</span>
            <div class="btn-group btn-group-sm">
                <button type="button" class="btn btn-outline-secondary" id="btnAccPrev" ${accountsData.page <= 1 ? 'disabled' : ''}>Prev</button>
                <button type="button" class="btn btn-outline-secondary" id="btnAccNext" ${accountsData.page >= accountsData.totalPages ? 'disabled' : ''}>Next</button>
            </div>
        `;
        document.getElementById('btnAccPrev')?.addEventListener('click', () => loadAccounts(accountsData.page - 1));
        document.getElementById('btnAccNext')?.addEventListener('click', () => loadAccounts(accountsData.page + 1));
    }

    function renderLogs() {
        const items = logsData.items || [];
        document.getElementById('oauthLogsTbody').innerHTML = items.length === 0
            ? '<tr><td colspan="7" class="text-center text-muted py-4">Belum ada log autentikasi OAuth.</td></tr>'
            : items.map((l) => `
                <tr>
                    <td class="small text-nowrap">${esc(l.created_at)}</td>
                    <td class="small fw-semibold">${esc(l.username || l.user_id || '—')}</td>
                    <td><span class="oa-badge oa-badge-muted text-uppercase">${esc(l.role)}</span></td>
                    <td class="oa-mono small">${esc(l.action)} (${esc(l.provider)})</td>
                    <td>${l.login_status === 'success' ? '<span class="oa-badge oa-badge-ok">Success</span>' : '<span class="oa-badge oa-badge-err">Failed</span>'}</td>
                    <td class="oa-mono small">${esc(l.ip_address || '—')}</td>
                    <td class="small text-muted">${esc(l.failure_reason || 'OK')}</td>
                </tr>
            `).join('');

        document.getElementById('logsPaginationBar').innerHTML = `
            <span>Total: <strong>${logsData.total || 0}</strong> log (Halaman ${logsData.page} / ${logsData.totalPages})</span>
            <div class="btn-group btn-group-sm">
                <button type="button" class="btn btn-outline-secondary" id="btnLogPrev" ${logsData.page <= 1 ? 'disabled' : ''}>Prev</button>
                <button type="button" class="btn btn-outline-secondary" id="btnLogNext" ${logsData.page >= logsData.totalPages ? 'disabled' : ''}>Next</button>
            </div>
        `;
        document.getElementById('btnLogPrev')?.addEventListener('click', () => loadLogs(logsData.page - 1));
        document.getElementById('btnLogNext')?.addEventListener('click', () => loadLogs(logsData.page + 1));
    }

    async function loadAccounts(page = 1) {
        const role = document.getElementById('fltAccRole').value;
        const search = document.getElementById('fltAccSearch').value.trim();
        const qs = new URLSearchParams({ page: String(page), role, search });
        accountsData = await api(`${BASE}/api/accounts?${qs.toString()}`);
        renderAccounts();
    }

    async function loadLogs(page = 1) {
        const role = document.getElementById('fltLogRole').value;
        const status = document.getElementById('fltLogStatus').value;
        const search = document.getElementById('fltLogSearch').value.trim();
        const qs = new URLSearchParams({ page: String(page), role, status, search });
        logsData = await api(`${BASE}/api/logs?${qs.toString()}`);
        renderLogs();
    }

    document.addEventListener('DOMContentLoaded', () => {
        renderConfig();
        renderAccounts();
        renderLogs();

        document.querySelectorAll('[data-oa-tab]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const target = btn.getAttribute('data-oa-tab');
                document.querySelectorAll('[data-oa-tab]').forEach((b) => b.classList.toggle('active', b === btn));
                document.querySelectorAll('.oa-pane').forEach((p) => p.classList.toggle('active', p.id === `oaPane-${target}`));
            });
        });

        document.getElementById('formOAuthConfig')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await api(`${BASE}/api/config`, {
                    method: 'POST',
                    body: {
                        enabled: document.getElementById('inpOAuthEnabled').checked,
                        clientId: document.getElementById('inpClientId').value.trim(),
                        clientSecret: document.getElementById('inpClientSecret').value.trim(),
                        redirectUri: document.getElementById('inpRedirectUri').value.trim()
                    }
                });
                cfg = res.config;
                renderConfig();
                notify('success', 'Konfigurasi Disimpan', res.message);
            } catch (err) {
                notify('error', 'Gagal menyimpan', err.message);
            }
        });

        document.getElementById('formRoleAccess')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await api(`${BASE}/api/config`, {
                    method: 'POST',
                    body: {
                        roleAccess: {
                            customer_signup: document.getElementById('raCustomerSignup').checked,
                            customer_login: document.getElementById('raCustomerLogin').checked,
                            admin_login: document.getElementById('raAdminLogin').checked,
                            technician_login: document.getElementById('raTechnicianLogin').checked,
                            collector_login: document.getElementById('raCollectorLogin').checked,
                            cashier_login: document.getElementById('raCashierLogin').checked,
                            agent_login: document.getElementById('raAgentLogin').checked,
                            noc_login: document.getElementById('raNocLogin').checked
                        }
                    }
                });
                cfg = res.config;
                renderConfig();
                notify('success', 'Kebijakan Role Disimpan', res.message);
            } catch (err) {
                notify('error', 'Gagal menyimpan kebijakan', err.message);
            }
        });

        document.getElementById('btnFilterAccounts')?.addEventListener('click', () => loadAccounts(1));
        document.getElementById('btnFilterLogs')?.addEventListener('click', () => loadLogs(1));

        document.getElementById('connectedAccountsTbody')?.addEventListener('click', async (e) => {
            const btn = e.target.closest('[data-unlink-id]');
            if (!btn) return;
            const id = btn.getAttribute('data-unlink-id');
            if (!confirm('Putuskan hubungan akun Google ini? Akun internal pengguna tidak akan dihapus.')) return;
            try {
                await api(`${BASE}/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
                await loadAccounts(accountsData.page);
                notify('success', 'Berhasil Diputuskan');
            } catch (err) {
                notify('error', 'Gagal memutuskan hubungan', err.message);
            }
        });
    });
})();
