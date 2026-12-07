/**
 * MediaTech Billing — Admin Security Management Center Client Controller
 */
(function () {
    'use strict';

    function esc(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function showToast(type, title, message) {
        const id = 'sec-toast-' + Date.now();
        const bg = type === 'success' ? '#059669' : type === 'error' ? '#dc2626' : '#2563eb';
        const icon = type === 'success' ? 'bi-check-circle-fill' : type === 'error' ? 'bi-x-circle-fill' : 'bi-info-circle-fill';

        if (!document.getElementById('sec-toast-container')) {
            const c = document.createElement('div');
            c.id = 'sec-toast-container';
            c.className = 'toast-container position-fixed top-0 end-0 p-3';
            c.style.zIndex = '1090';
            document.body.appendChild(c);
        }

        const wrap = document.createElement('div');
        wrap.innerHTML = `
            <div id="${id}" class="toast align-items-center text-white border-0 shadow mb-2" role="alert" style="border-radius:12px;background:${bg};">
                <div class="d-flex p-2">
                    <div class="toast-body d-flex align-items-center gap-2">
                        <i class="bi ${icon} fs-5"></i>
                        <div>
                            <strong class="d-block small text-uppercase">${esc(title)}</strong>
                            <span class="small">${esc(message)}</span>
                        </div>
                    </div>
                    <button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button>
                </div>
            </div>`;
        const el = wrap.firstElementChild;
        document.getElementById('sec-toast-container').appendChild(el);
        const t = new bootstrap.Toast(el, { delay: 4200 });
        t.show();
        el.addEventListener('hidden.bs.toast', () => el.remove());
    }

    async function apiJson(url, method = 'GET', body = null) {
        const opts = {
            method,
            credentials: 'same-origin',
            headers: {
                'Accept': 'application/json',
                'X-Requested-With': 'XMLHttpRequest'
            }
        };
        if (body !== null) {
            opts.headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        }
        const res = await fetch(url, opts);
        const data = await res.json().catch(() => ({ success: false, message: `HTTP ${res.status}` }));
        if (!res.ok || data.success === false) {
            throw new Error(data.message || `Gagal memproses permintaan (HTTP ${res.status})`);
        }
        return data;
    }

    function sevBadge(sev) {
        const s = String(sev || 'INFO').toUpperCase();
        if (s === 'CRITICAL') return '<span class="badge bg-danger">CRITICAL</span>';
        if (s === 'HIGH') return '<span class="badge bg-warning text-dark">HIGH</span>';
        if (s === 'WARNING') return '<span class="badge bg-warning-subtle text-warning-emphasis border border-warning-subtle">WARNING</span>';
        return '<span class="badge bg-info-subtle text-info-emphasis border border-info-subtle">INFO</span>';
    }

    document.addEventListener('DOMContentLoaded', function () {
        // 1. Initialize Audit DataTable if present
        if (window.jQuery && jQuery.fn.DataTable && document.getElementById('auditTable')) {
            jQuery('#auditTable').DataTable({
                order: [[0, 'desc']],
                pageLength: 15,
                language: {
                    search: 'Cari Audit:',
                    lengthMenu: 'Tampilkan _MENU_ baris',
                    info: 'Menampilkan _START_ - _END_ dari _TOTAL_ log',
                    zeroRecords: 'Tidak ada data yang cocok'
                }
            });
        }

        // 2. Manual Telegram Backup Button
        const btnBackup = document.getElementById('btnManualBackup');
        if (btnBackup) {
            btnBackup.addEventListener('click', async function () {
                if (!confirm('Lakukan pencadangan database sekarang dan kirim ke Telegram?')) return;
                const origHtml = btnBackup.innerHTML;
                btnBackup.disabled = true;
                btnBackup.innerHTML = '<span class="spinner-border spinner-border-sm me-2"></span>Menjalankan Backup...';
                try {
                    const out = await apiJson('/admin/security/backup/manual', 'POST', {});
                    showToast('success', 'Backup Berhasil', out.message);
                } catch (err) {
                    showToast('error', 'Backup Gagal', err.message);
                } finally {
                    btnBackup.disabled = false;
                    btnBackup.innerHTML = origHtml;
                }
            });
        }

        // 3. Global 2FA Master Switch
        const master2fa = document.getElementById('master2FAToggle');
        if (master2fa) {
            master2fa.addEventListener('change', async function () {
                const enabled = master2fa.checked;
                try {
                    const out = await apiJson('/admin/security/2fa/toggle', 'POST', { enabled });
                    showToast('success', '2FA Diperbarui', out.message);
                } catch (err) {
                    master2fa.checked = !enabled;
                    showToast('error', 'Gagal', err.message);
                }
            });
        }

        // 4. Add / Edit Whitelist Modal
        const wlModalEl = document.getElementById('whitelistModal');
        const wlModal = wlModalEl ? new bootstrap.Modal(wlModalEl) : null;
        const wlForm = document.getElementById('whitelistForm');

        document.getElementById('btnOpenAddWhitelist')?.addEventListener('click', function () {
            if (!wlForm || !wlModal) return;
            wlForm.reset();
            document.getElementById('wlId').value = '';
            document.getElementById('wlModalTitle').textContent = 'Tambah IP Whitelist / CIDR / Trusted Network';
            document.getElementById('wlActive').checked = true;
            wlModal.show();
        });

        document.getElementById('btnFillMyIp')?.addEventListener('click', function () {
            const myIp = this.getAttribute('data-ip');
            if (myIp) {
                document.getElementById('wlIpOrCidr').value = myIp;
                if (!document.getElementById('wlName').value) {
                    document.getElementById('wlName').value = 'IP Admin Saat Ini';
                }
                document.getElementById('wlCategory').value = 'ADMIN_NETWORK';
            }
        });

        document.querySelectorAll('.js-edit-whitelist').forEach((btn) => {
            btn.addEventListener('click', function () {
                if (!wlModal) return;
                document.getElementById('wlId').value = this.dataset.id || '';
                document.getElementById('wlIpOrCidr').value = this.dataset.ip || '';
                document.getElementById('wlName').value = this.dataset.name || '';
                document.getElementById('wlCategory').value = this.dataset.category || 'CUSTOMER_NETWORK';
                document.getElementById('wlDescription').value = this.dataset.desc || '';
                const rawExp = this.dataset.expires || '';
                document.getElementById('wlExpiresAt').value = rawExp ? rawExp.replace(' ', 'T').slice(0, 16) : '';
                document.getElementById('wlActive').checked = this.dataset.active === '1' || this.dataset.active === 'true';
                document.getElementById('wlModalTitle').textContent = 'Edit IP Whitelist / Trusted Network';
                wlModal.show();
            });
        });

        wlForm?.addEventListener('submit', async function (e) {
            e.preventDefault();
            const id = document.getElementById('wlId').value.trim();
            const payload = {
                ip_or_cidr: document.getElementById('wlIpOrCidr').value.trim(),
                network_name: document.getElementById('wlName').value.trim(),
                category: document.getElementById('wlCategory').value,
                description: document.getElementById('wlDescription').value.trim(),
                expires_at: document.getElementById('wlExpiresAt').value || null,
                is_active: document.getElementById('wlActive').checked
            };
            try {
                if (id) {
                    const out = await apiJson(`/admin/security/api/whitelist/${encodeURIComponent(id)}/update`, 'POST', payload);
                    showToast('success', 'Whitelist Diperbarui', out.message);
                } else {
                    const out = await apiJson('/admin/security/api/whitelist', 'POST', payload);
                    showToast('success', 'Whitelist Ditambahkan', out.message);
                }
                wlModal?.hide();
                setTimeout(() => window.location.reload(), 650);
            } catch (err) {
                showToast('error', 'Validasi Gagal', err.message);
            }
        });

        // Toggle & Delete Whitelist buttons
        document.querySelectorAll('.js-toggle-whitelist').forEach((chk) => {
            chk.addEventListener('change', async function () {
                const id = this.dataset.id;
                const nextActive = this.checked;
                try {
                    const out = await apiJson(`/admin/security/api/whitelist/${encodeURIComponent(id)}/toggle`, 'POST', { is_active: nextActive });
                    showToast('success', 'Status Diubah', out.message);
                } catch (err) {
                    this.checked = !nextActive;
                    showToast('error', 'Gagal', err.message);
                }
            });
        });

        document.querySelectorAll('.js-delete-whitelist').forEach((btn) => {
            btn.addEventListener('click', async function () {
                const id = this.dataset.id;
                const label = this.dataset.ip || id;
                if (!confirm(`Hapus "${label}" dari daftar IP Whitelist?`)) return;
                try {
                    const out = await apiJson(`/admin/security/api/whitelist/${encodeURIComponent(id)}/delete`, 'POST', {});
                    showToast('success', 'Whitelist Dihapus', out.message);
                    setTimeout(() => window.location.reload(), 600);
                } catch (err) {
                    showToast('error', 'Gagal Menghapus', err.message);
                }
            });
        });

        // 5. Unlock Account / Unblock IP
        document.querySelectorAll('.js-unlock-lockout').forEach((btn) => {
            btn.addEventListener('click', async function () {
                const id = this.dataset.id;
                const target = this.dataset.target || '';
                if (!confirm(`Buka kunci / blokir keamanan untuk "${target}" sekarang?`)) return;
                try {
                    const out = await apiJson(`/admin/security/api/lockouts/${encodeURIComponent(id)}/unlock`, 'POST', {});
                    showToast('success', 'Berhasil Dibuka', out.message);
                    setTimeout(() => window.location.reload(), 600);
                } catch (err) {
                    showToast('error', 'Gagal Membuka Kunci', err.message);
                }
            });
        });

        // 6. Manual Emergency IP Block Form
        const blockIpForm = document.getElementById('manualBlockIpForm');
        blockIpForm?.addEventListener('submit', async function (e) {
            e.preventDefault();
            const ipOrCidr = document.getElementById('blockIpInput').value.trim();
            const durationMinutes = Number(document.getElementById('blockDurationInput').value || 0);
            const reason = document.getElementById('blockReasonInput').value.trim() || 'Blokir manual oleh Admin';
            if (!ipOrCidr) return;
            if (!confirm(`Blokir akses autentikasi dari IP/CIDR "${ipOrCidr}"?`)) return;

            try {
                const out = await apiJson('/admin/security/api/ip-block', 'POST', {
                    ip_or_cidr: ipOrCidr,
                    duration_minutes: durationMinutes,
                    reason
                });
                showToast('success', 'IP Diblokir', out.message);
                setTimeout(() => window.location.reload(), 650);
            } catch (err) {
                showToast('error', 'Gagal Memblokir IP', err.message);
            }
        });

        // 7. Save Global Security Policy & Turnstile Form
        const policyForm = document.getElementById('securityPolicyForm');
        policyForm?.addEventListener('submit', async function (e) {
            e.preventDefault();
            const fd = new FormData(policyForm);
            const payload = {
                accountMaxAttempts: fd.get('accountMaxAttempts'),
                accountWindowMinutes: fd.get('accountWindowMinutes'),
                accountLockoutMinutes: fd.get('accountLockoutMinutes'),
                ipMaxAttempts: fd.get('ipMaxAttempts'),
                ipWindowMinutes: fd.get('ipWindowMinutes'),
                ipLockoutMinutes: fd.get('ipLockoutMinutes'),
                otpSendMaxPerTarget: fd.get('otpSendMaxPerTarget'),
                registrationMaxPerIp: fd.get('registrationMaxPerIp'),
                passwordResetMaxPerIp: fd.get('passwordResetMaxPerIp'),
                notificationCooldownMinutes: fd.get('notificationCooldownMinutes'),
                progressiveDelayEnabled: document.getElementById('cfgProgressiveDelay').checked,
                sharedNatProtectionEnabled: document.getElementById('cfgSharedNat').checked,
                notificationsEnabled: document.getElementById('cfgNotifications').checked,
                turnstileEnabled: document.getElementById('cfgTurnstileEnabled').checked,
                turnstileThreshold: fd.get('turnstileThreshold'),
                turnstileSiteKey: fd.get('turnstileSiteKey'),
                turnstileSecretKey: fd.get('turnstileSecretKey'),
                turnstileAllowedHostnames: fd.get('turnstileAllowedHostnames')
            };

            const btn = document.getElementById('btnSaveSecurityConfig');
            if (btn) btn.disabled = true;
            try {
                const out = await apiJson('/admin/security/api/config', 'POST', payload);
                showToast('success', 'Konfigurasi Tersimpan', out.message);
                setTimeout(() => window.location.reload(), 700);
            } catch (err) {
                showToast('error', 'Gagal Menyimpan', err.message);
            } finally {
                if (btn) btn.disabled = false;
            }
        });

        // 8. Filter Security Event Logs Live
        const filterForm = document.getElementById('eventFilterForm');
        const eventsTbody = document.getElementById('securityEventsTbody');

        async function loadFilteredEvents() {
            if (!filterForm || !eventsTbody) return;
            const params = new URLSearchParams({
                event_type: document.getElementById('fltEventType').value || '',
                portal: document.getElementById('fltPortal').value || '',
                severity: document.getElementById('fltSeverity').value || '',
                ip: document.getElementById('fltIp').value.trim(),
                username: document.getElementById('fltUsername').value.trim(),
                limit: '150'
            });
            try {
                const out = await apiJson('/admin/security/api/events?' + params.toString());
                if (!out.events || out.events.length === 0) {
                    eventsTbody.innerHTML = '<tr><td colspan="8" class="text-center py-4 text-muted">Tidak ada event keamanan yang cocok dengan filter.</td></tr>';
                    return;
                }
                eventsTbody.innerHTML = out.events.map((ev) => `
                    <tr>
                        <td class="small text-nowrap font-monospace">${esc(ev.timestamp_wib)} WIB</td>
                        <td><span class="badge bg-dark-subtle text-dark font-monospace">${esc(ev.event_type)}</span></td>
                        <td>${sevBadge(ev.severity)}</td>
                        <td class="small fw-semibold">${esc(ev.username || '-')}</td>
                        <td class="small text-uppercase">${esc(ev.portal || '-')}</td>
                        <td class="small font-monospace">
                            ${esc(ev.ip_address || '-')}
                            ${Number(ev.is_whitelisted) === 1 ? '<span class="badge bg-success-subtle text-success ms-1" title="IP Whitelisted">WL</span>' : ''}
                        </td>
                        <td class="small text-truncate" style="max-width:240px;" title="${esc(ev.reason || '')}">${esc(ev.reason || '-')}</td>
                        <td class="text-end">
                            <button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2 js-inspect-event" data-id="${ev.id}">
                                <i class="bi bi-eye"></i> Detail
                            </button>
                        </td>
                    </tr>
                `).join('');
                bindEventDetailButtons();
            } catch (err) {
                showToast('error', 'Filter Gagal', err.message);
            }
        }

        filterForm?.addEventListener('submit', function (e) {
            e.preventDefault();
            loadFilteredEvents();
        });

        document.getElementById('btnResetEventFilter')?.addEventListener('click', function () {
            filterForm?.reset();
            loadFilteredEvents();
        });

        // 9. Inspect Event Detail Modal
        const detailModalEl = document.getElementById('eventDetailModal');
        const detailModal = detailModalEl ? new bootstrap.Modal(detailModalEl) : null;

        function bindEventDetailButtons() {
            document.querySelectorAll('.js-inspect-event').forEach((btn) => {
                if (btn._bound) return;
                btn._bound = true;
                btn.addEventListener('click', async function () {
                    try {
                        const out = await apiJson(`/admin/security/api/events/${encodeURIComponent(this.dataset.id)}`);
                        const ev = out.event;
                        const body = document.getElementById('eventDetailBody');
                        if (!body || !detailModal) return;
                        body.innerHTML = `
                            <div class="row g-2 small">
                                <div class="col-sm-4 text-muted fw-semibold">Waktu (WIB)</div>
                                <div class="col-sm-8 font-monospace">${esc(ev.timestamp_wib)} WIB</div>
                                <div class="col-sm-4 text-muted fw-semibold">Event Type</div>
                                <div class="col-sm-8"><span class="badge bg-dark font-monospace">${esc(ev.event_type)}</span> ${sevBadge(ev.severity)}</div>
                                <div class="col-sm-4 text-muted fw-semibold">Identitas / Akun</div>
                                <div class="col-sm-8 fw-bold">${esc(ev.username || '(Tidak ada)')} <span class="text-muted">(${esc(ev.role || '-')} / Portal: ${esc(ev.portal || '-')})</span></div>
                                <div class="col-sm-4 text-muted fw-semibold">IP Sumber</div>
                                <div class="col-sm-8 font-monospace">${esc(ev.ip_address || '-')} <span class="badge bg-secondary-subtle text-secondary">${esc(ev.ip_scope || 'PUBLIC')}</span></div>
                                <div class="col-sm-4 text-muted fw-semibold">Status Whitelist</div>
                                <div class="col-sm-8">${Number(ev.is_whitelisted) === 1 ? `<span class="badge bg-success">Ya (${esc(ev.whitelist_category || 'WHITELIST')})</span>` : '<span class="badge bg-light text-dark border">Tidak</span>'}</div>
                                <div class="col-sm-4 text-muted fw-semibold">Endpoint</div>
                                <div class="col-sm-8 font-monospace text-break">${esc(ev.endpoint || '-')}</div>
                                <div class="col-sm-4 text-muted fw-semibold">Status Autentikasi</div>
                                <div class="col-sm-8 fw-semibold">${esc(ev.auth_status || '-')}</div>
                                <div class="col-sm-4 text-muted fw-semibold">Alasan / Deskripsi</div>
                                <div class="col-sm-8">${esc(ev.reason || '-')}</div>
                                <div class="col-sm-4 text-muted fw-semibold">User-Agent</div>
                                <div class="col-sm-8 font-monospace text-break" style="font-size:11.5px;">${esc(ev.user_agent || '-')}</div>
                                ${ev.metadata ? `
                                <div class="col-12 mt-2">
                                    <div class="text-muted fw-semibold mb-1">Metadata Tambahan (Telah Diredaksi dari Data Sensitif)</div>
                                    <pre class="bg-light border rounded p-2 mb-0 small font-monospace" style="max-height:160px;overflow:auto;">${esc(JSON.stringify(ev.metadata, null, 2))}</pre>
                                </div>` : ''}
                            </div>
                        `;
                        detailModal.show();
                    } catch (err) {
                        showToast('error', 'Gagal Memuat Detail', err.message);
                    }
                });
            });
        }
        bindEventDetailButtons();
    });
})();
