/**
 * MediaTechBilling — Centralized User Management Client Controller
 * Standardized Light-Theme UI, Role-Based Dynamic Forms, Draft Preservation,
 * Unsaved-Changes Guard, Separate Password Reset, and Operational Role Actions.
 */
(function () {
    'use strict';

    const ROLE_META = {
        admin: {
            label: 'Admin',
            addTitle: 'Tambah Akun Admin',
            editTitle: 'Edit Akun Admin',
            subtitle: 'Kelola kredensial login portal utama, level Super Admin, izin monitoring, dan nomor 2FA.',
            icon: 'bi-shield-lock-fill'
        },
        cashier: {
            label: 'Kasir',
            addTitle: 'Tambah Akun Kasir',
            editTitle: 'Edit Akun Kasir',
            subtitle: 'Kelola akun operator loket pembayaran tagihan pelanggan.',
            icon: 'bi-pc-display-horizontal'
        },
        collector: {
            label: 'Kolektor',
            addTitle: 'Tambah Akun Kolektor',
            editTitle: 'Edit Akun Kolektor',
            subtitle: 'Kelola petugas penagihan lapangan, komisi, dan area cakupan tugas.',
            icon: 'bi-cash-coin'
        },
        technician: {
            label: 'Teknisi',
            addTitle: 'Tambah Akun Teknisi',
            editTitle: 'Edit Akun Teknisi',
            subtitle: 'Kelola teknisi instalasi jaringan, cakupan area, grup WhatsApp, dan gaji pokok HRIS.',
            icon: 'bi-tools'
        },
        agent: {
            label: 'Agen',
            addTitle: 'Tambah Akun Agen',
            editTitle: 'Edit Akun Agen',
            subtitle: 'Kelola mitra agen penjualan voucher hotspot dan pembayaran tagihan bulanan.',
            icon: 'bi-shop'
        },
        telegram: {
            label: 'Telegram User',
            addTitle: 'Tambah Akun Telegram Bot',
            editTitle: 'Edit Akun Telegram Bot',
            subtitle: 'Kelola otorisasi Telegram User ID dan tautan role operasional bot.',
            icon: 'bi-telegram'
        }
    };

    function esc(val) {
        if (val === null || val === undefined) return '';
        return String(val)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function initials(name) {
        const parts = String(name || 'U').trim().split(/\s+/).filter(Boolean);
        if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
        return String(parts[0] || 'U').slice(0, 2).toUpperCase();
    }

    function formatDate(dt) {
        if (!dt) return '-';
        const d = new Date(String(dt).replace(' ', 'T'));
        if (Number.isNaN(d.getTime())) return String(dt);
        return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
    }

    const root = document.getElementById('umAppRoot');
    if (!root) return;

    let bootstrapMeta = { coverageAreas: [], linkableAccounts: { admin: [], technician: [], collector: [] }, initialData: null };
    try {
        const metaEl = document.getElementById('umBootstrapMeta');
        if (metaEl && metaEl.textContent) {
            bootstrapMeta = JSON.parse(metaEl.textContent);
        }
    } catch (_) {}

    const lockedRole = root.dataset.lockedRole || '';
    const currentAdminId = root.dataset.currentAdminId ? Number(root.dataset.currentAdminId) : null;

    const state = {
        role: lockedRole || root.dataset.initialRole || 'all',
        status: 'all',
        search: '',
        page: 1,
        limit: 15,
        coverageAreas: Array.isArray(bootstrapMeta.coverageAreas) ? bootstrapMeta.coverageAreas : [],
        linkableAccounts: bootstrapMeta.linkableAccounts || { admin: [], technician: [], collector: [] },
        // Modal state
        formMode: 'add', // 'add' | 'edit'
        formRole: lockedRole || (root.dataset.initialRole && root.dataset.initialRole !== 'all' ? root.dataset.initialRole : 'admin'),
        editingId: null,
        editingSnapshot: '',
        dirtyTouched: false,
        draftByRole: {},
        submitting: false,
        resetTarget: null
    };

    // Bootstrap Modal instances
    const formModalEl = document.getElementById('umUserFormModal');
    const detailModalEl = document.getElementById('umUserDetailModal');
    const resetModalEl = document.getElementById('umResetPasswordModal');
    const confirmModalEl = document.getElementById('umConfirmModal');
    const balanceModalEl = document.getElementById('umAgentBalanceModal');
    const cashierHistModalEl = document.getElementById('umCashierHistoryModal');

    const bsFormModal = formModalEl ? new bootstrap.Modal(formModalEl) : null;
    const bsDetailModal = detailModalEl ? new bootstrap.Modal(detailModalEl) : null;
    const bsResetModal = resetModalEl ? new bootstrap.Modal(resetModalEl) : null;
    const bsConfirmModal = confirmModalEl ? new bootstrap.Modal(confirmModalEl) : null;
    const bsBalanceModal = balanceModalEl ? new bootstrap.Modal(balanceModalEl) : null;
    const bsCashierHistModal = cashierHistModalEl ? new bootstrap.Modal(cashierHistModalEl) : null;

    // ---------- Unified Toast Notification ----------
    function notify(type, message, title) {
        const stack = document.getElementById('umToastStack');
        if (!stack) return;
        const iconMap = {
            success: 'bi-check-circle-fill text-success',
            error: 'bi-x-circle-fill text-danger',
            warning: 'bi-exclamation-triangle-fill text-warning',
            info: 'bi-info-circle-fill text-primary'
        };
        const defaultTitle = {
            success: 'Berhasil',
            error: 'Gagal',
            warning: 'Perhatian',
            info: 'Informasi'
        };
        const toast = document.createElement('div');
        toast.className = `um-toast ${type || 'info'}`;
        toast.innerHTML = `
            <i class="bi ${iconMap[type] || iconMap.info} fs-5 mt-1"></i>
            <div style="flex:1; min-width:0;">
                <div style="font-weight:800; font-size:0.86rem;">${esc(title || defaultTitle[type] || 'Info')}</div>
                <div style="font-size:0.82rem; color:var(--um-text-secondary); margin-top:2px;">${esc(message)}</div>
            </div>
        `;
        stack.appendChild(toast);
        setTimeout(() => {
            toast.style.opacity = '0';
            toast.style.transition = 'opacity 0.2s ease';
            setTimeout(() => toast.remove(), 220);
        }, 4200);
    }

    // ---------- Custom Confirm Dialog ----------
    let confirmResolver = null;
    function askConfirm({ title = 'Konfirmasi Tindakan', subtitle = 'Pastikan tindakan ini sudah sesuai.', message = '', confirmText = 'Ya, Lanjutkan', variant = 'danger' }) {
        return new Promise((resolve) => {
            const modalEl = document.getElementById('umConfirmModal');
            const openModal = () => {
                confirmResolver = resolve;
                document.getElementById('umConfirmTitle').textContent = title;
                document.getElementById('umConfirmSubtitle').textContent = subtitle;
                document.getElementById('umConfirmMessage').textContent = message;
                const iconBox = document.getElementById('umConfirmIcon');
                iconBox.className = `um-modal-icon ${variant === 'warning' ? 'warning' : (variant === 'primary' ? '' : 'danger')}`;
                const okBtn = document.getElementById('umBtnConfirmOk');
                okBtn.textContent = confirmText;
                okBtn.className = `um-btn ${variant === 'primary' ? 'um-btn-primary' : 'um-btn-danger'}`;
                bsConfirmModal.show();
            };

            // Bootstrap 5 ignores .show() if the modal is still mid-transition hiding from a prior confirm.
            if (modalEl && (modalEl.classList.contains('show') || bsConfirmModal._isTransitioning)) {
                let opened = false;
                const onHidden = () => {
                    if (opened) return;
                    opened = true;
                    setTimeout(openModal, 30);
                };
                modalEl.addEventListener('hidden.bs.modal', onHidden, { once: true });
                setTimeout(onHidden, 380);
            } else {
                openModal();
            }
        });
    }

    document.getElementById('umBtnConfirmCancel')?.addEventListener('click', () => {
        bsConfirmModal.hide();
        if (confirmResolver) { const r = confirmResolver; confirmResolver = null; r(false); }
    });
    document.getElementById('umBtnConfirmOk')?.addEventListener('click', () => {
        bsConfirmModal.hide();
        if (confirmResolver) { const r = confirmResolver; confirmResolver = null; r(true); }
    });

    // ---------- Fetch Metadata if Missing ----------
    async function ensureMetaLoaded() {
        const hasAreas = state.coverageAreas.length > 0;
        const hasLinkables = state.linkableAccounts && (
            (state.linkableAccounts.admin && state.linkableAccounts.admin.length > 0) ||
            (state.linkableAccounts.technician && state.linkableAccounts.technician.length > 0) ||
            (state.linkableAccounts.collector && state.linkableAccounts.collector.length > 0)
        );
        if (hasAreas && (lockedRole !== '' || hasLinkables)) {
            return;
        }
        try {
            const res = await fetch('/admin/users/api/meta', { headers: { Accept: 'application/json' } });
            const json = await res.json();
            if (json.success) {
                if (Array.isArray(json.coverageAreas) && json.coverageAreas.length > 0) {
                    state.coverageAreas = json.coverageAreas;
                }
                if (json.linkableAccounts) {
                    state.linkableAccounts = json.linkableAccounts;
                }
            }
        } catch (_) {}
    }

    // ---------- Render Stats, Table & Pagination ----------
    function updateStatsUI(stats) {
        if (!stats) return;
        const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
        setTxt('umStatTotal', stats.total ?? 0);
        setTxt('umStatActive', stats.active ?? 0);
        setTxt('umStatInactive', stats.inactive ?? 0);
        const byRole = stats.byRole || {};
        setTxt('umStatField', (byRole.technician || 0) + (byRole.collector || 0) + (byRole.cashier || 0));

        document.querySelectorAll('[data-role-count]').forEach((badge) => {
            const r = badge.getAttribute('data-role-count');
            if (byRole[r] !== undefined) badge.textContent = byRole[r];
        });
    }

    function renderStatusBadge(status) {
        if (status === 'active') {
            return `<span class="um-badge um-status-active"><span class="um-badge-dot"></span>Aktif</span>`;
        }
        if (status === 'suspended') {
            return `<span class="um-badge um-status-suspended"><span class="um-badge-dot"></span>Suspended</span>`;
        }
        return `<span class="um-badge um-status-inactive"><span class="um-badge-dot"></span>Nonaktif</span>`;
    }

    function renderRoleBadge(u) {
        const cls = `um-role-badge-${u.role_badge || u.role}`;
        return `<span class="um-badge ${esc(cls)}">${esc(u.role_label)}</span>`;
    }

    function renderTableRows(users) {
        const tbody = document.getElementById('umTableBody');
        if (!tbody) return;

        if (!Array.isArray(users) || users.length === 0) {
            tbody.innerHTML = `
                <tr>
                    <td colspan="6">
                        <div class="um-empty-state">
                            <div class="um-empty-icon"><i class="bi bi-people"></i></div>
                            <h6 class="fw-bold mb-1" style="color:var(--um-text-primary);">Tidak ada akun pengguna yang cocok</h6>
                            <p class="small mb-3" style="color:var(--um-text-muted);">Ubah kata kunci pencarian/filter atau tambahkan akun pengguna baru.</p>
                            <button type="button" class="um-btn um-btn-primary um-btn-sm" data-um-empty-add="1">
                                <i class="bi bi-plus-lg"></i> Tambah Pengguna Baru
                            </button>
                        </div>
                    </td>
                </tr>
            `;
            return;
        }

        tbody.innerHTML = users.map((u) => {
            const isSelfAdmin = u.role === 'admin' && currentAdminId && Number(u.id) === currentAdminId;
            const toggleTargetStatus = u.status === 'active' ? 'inactive' : 'active';
            const toggleIcon = u.status === 'active' ? 'bi-pause-circle' : 'bi-play-circle';
            const toggleTitle = u.status === 'active' ? 'Nonaktifkan Akun' : 'Aktifkan Akun';

            let extraBtn = '';
            if (u.role === 'agent') {
                extraBtn = `<button type="button" class="um-btn-icon success" data-action="agent-balance" data-id="${u.id}" data-name="${esc(u.name)}" title="Kelola Saldo Agen"><i class="bi bi-wallet2"></i></button>`;
            } else if (u.role === 'cashier') {
                extraBtn = `<button type="button" class="um-btn-icon" data-action="cashier-history" data-id="${u.id}" data-name="${esc(u.name)}" title="Riwayat Pembayaran Kasir"><i class="bi bi-receipt"></i></button>`;
            } else if (u.role === 'telegram' && u.has_active_session) {
                extraBtn = `<button type="button" class="um-btn-icon warning" data-action="revoke-tg" data-id="${u.id}" data-name="${esc(u.name)}" title="Putuskan Sesi Bot Aktif"><i class="bi bi-plug"></i></button>`;
            }

            const resetBtn = u.supports_password
                ? `<button type="button" class="um-btn-icon warning" data-action="reset-pwd" data-role="${esc(u.role)}" data-id="${u.id}" data-name="${esc(u.name)}" title="Reset Password"><i class="bi bi-key"></i></button>`
                : '';

            return `
                <tr>
                    <td>
                        <div class="um-user-cell">
                            <div class="um-avatar">${esc(initials(u.name))}</div>
                            <div>
                                <div class="um-user-name">
                                    ${esc(u.name)}
                                    ${isSelfAdmin ? '<span class="badge bg-primary-subtle text-primary ms-1" style="font-size:0.68rem;">Anda</span>' : ''}
                                </div>
                                <div class="um-user-sub">Dibuat: ${esc(formatDate(u.created_at))}</div>
                            </div>
                        </div>
                    </td>
                    <td>
                        <div>${renderRoleBadge(u)}</div>
                        <div class="um-user-sub mt-1">${esc(u.meta_badge || '')}</div>
                    </td>
                    <td>
                        <div class="fw-semibold" style="font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:0.83rem;">${esc(u.identifier_label || u.identifier)}</div>
                        <div class="um-user-sub">
                            ${u.phone ? `<i class="bi bi-whatsapp text-success me-1"></i>${esc(u.phone)}` : ''}
                            ${u.email ? `${u.phone ? ' • ' : ''}${esc(u.email)}` : ''}
                            ${!u.phone && !u.email ? 'Tidak ada kontak tambahan' : ''}
                        </div>
                    </td>
                    <td>
                        <div class="fw-medium">${esc(u.area_summary || '-')}</div>
                    </td>
                    <td>${renderStatusBadge(u.status)}</td>
                    <td class="text-end">
                        <div class="d-inline-flex align-items-center gap-1">
                            <button type="button" class="um-btn-icon" data-action="detail" data-role="${esc(u.role)}" data-id="${u.id}" title="Detail Pengguna">
                                <i class="bi bi-eye"></i>
                            </button>
                            <button type="button" class="um-btn-icon" data-action="edit" data-role="${esc(u.role)}" data-id="${u.id}" title="Edit Pengguna">
                                <i class="bi bi-pencil-square"></i>
                            </button>
                            ${resetBtn}
                            ${extraBtn}
                            <button type="button" class="um-btn-icon ${u.status === 'active' ? 'warning' : 'success'}"
                                    data-action="toggle-status" data-role="${esc(u.role)}" data-id="${u.id}"
                                    data-target-status="${toggleTargetStatus}" data-name="${esc(u.name)}"
                                    ${isSelfAdmin ? 'disabled' : ''} title="${toggleTitle}">
                                <i class="bi ${toggleIcon}"></i>
                            </button>
                            <button type="button" class="um-btn-icon danger"
                                    data-action="delete" data-role="${esc(u.role)}" data-id="${u.id}" data-name="${esc(u.name)}"
                                    ${isSelfAdmin ? 'disabled' : ''} title="Hapus Akun">
                                <i class="bi bi-trash3"></i>
                            </button>
                        </div>
                    </td>
                </tr>
            `;
        }).join('');
    }

    function renderPagination(pagination) {
        const sumEl = document.getElementById('umPaginationSummary');
        const btnWrap = document.getElementById('umPaginationButtons');
        if (!sumEl || !btnWrap || !pagination) return;

        const { page, limit, total, totalPages } = pagination;
        const start = total === 0 ? 0 : (page - 1) * limit + 1;
        const end = Math.min(page * limit, total);
        sumEl.textContent = `Menampilkan ${start}–${end} dari ${total} akun pengguna`;

        if (totalPages <= 1) {
            btnWrap.innerHTML = '';
            return;
        }

        let html = `<button type="button" class="um-page-btn" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}><i class="bi bi-chevron-left"></i></button>`;
        const minP = Math.max(1, page - 2);
        const maxP = Math.min(totalPages, page + 2);
        for (let p = minP; p <= maxP; p++) {
            html += `<button type="button" class="um-page-btn ${p === page ? 'active' : ''}" data-page="${p}">${p}</button>`;
        }
        html += `<button type="button" class="um-page-btn" data-page="${page + 1}" ${page >= totalPages ? 'disabled' : ''}><i class="bi bi-chevron-right"></i></button>`;
        btnWrap.innerHTML = html;
    }

    async function loadList() {
        const tbody = document.getElementById('umTableBody');
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="6" class="text-center py-4 text-muted"><span class="spinner-border spinner-border-sm text-primary me-2"></span>Memperbarui daftar pengguna...</td></tr>`;
        }
        try {
            const qs = new URLSearchParams({
                role: lockedRole || state.role,
                status: state.status,
                search: state.search,
                page: String(state.page),
                limit: String(state.limit)
            });
            const res = await fetch(`/admin/users/api/list?${qs.toString()}`, { headers: { Accept: 'application/json' } });
            const json = await res.json();
            if (!json.success) throw new Error(json.message || 'Gagal memuat pengguna');
            updateStatsUI(json.stats);
            renderTableRows(json.users);
            renderPagination(json.pagination);
        } catch (err) {
            notify('error', err.message || 'Gagal memuat daftar pengguna');
        }
    }

    // ---------- Role-Based Dynamic Form Renderer ----------
    function renderPasswordSection(minLen) {
        return `
            <div class="um-form-section">
                <div class="um-form-section-title"><i class="bi bi-shield-lock"></i> Kredensial Keamanan Awal</div>
                <div class="um-form-grid">
                    <div class="um-field">
                        <label class="um-label" for="f_password">Password Login <span class="um-req">*</span></label>
                        <div class="um-pwd-wrap">
                            <input type="password" class="um-input" id="f_password" name="password" placeholder="Minimal ${minLen} karakter" autocomplete="new-password">
                            <button type="button" class="um-pwd-toggle" data-toggle-pwd="f_password"><i class="bi bi-eye"></i></button>
                        </div>
                        <div class="um-help">Disimpan menggunakan hash bcrypt satu arah.</div>
                        <div class="um-error" data-err-for="password"></div>
                    </div>
                    <div class="um-field">
                        <label class="um-label" for="f_confirm_password">Konfirmasi Password <span class="um-req">*</span></label>
                        <div class="um-pwd-wrap">
                            <input type="password" class="um-input" id="f_confirm_password" name="confirm_password" placeholder="Ulangi password" autocomplete="new-password">
                            <button type="button" class="um-pwd-toggle" data-toggle-pwd="f_confirm_password"><i class="bi bi-eye"></i></button>
                        </div>
                        <div class="um-error" data-err-for="confirm_password"></div>
                    </div>
                </div>
            </div>
        `;
    }

    function renderEditPasswordNotice(role, id, displayName) {
        return `
            <div class="um-form-section" style="background: var(--um-primary-soft); border-color: rgba(99,102,241,0.25);">
                <div class="d-flex flex-wrap align-items-center justify-content-between gap-2">
                    <div>
                        <div class="fw-bold" style="font-size:0.86rem; color:var(--um-text-primary);">
                            <i class="bi bi-shield-check text-primary me-1"></i> Keamanan Password Terpisah
                        </div>
                        <div class="small" style="color:var(--um-text-secondary);">
                            Demi keamanan, password tidak ditampilkan pada form edit. Gunakan fitur Reset Password terpisah jika ingin mengganti password.
                        </div>
                    </div>
                    <button type="button" class="um-btn um-btn-secondary um-btn-sm" id="umBtnSwitchToResetPwd"
                            data-role="${esc(role)}" data-id="${esc(id)}" data-name="${esc(displayName)}">
                        <i class="bi bi-key"></i> Reset Password
                    </button>
                </div>
            </div>
        `;
    }

    function renderAreaMultiSelect(selectedIds, includeAllToggle, allAreasChecked) {
        const selectedSet = new Set((selectedIds || []).map(Number));
        const areaItems = state.coverageAreas.length > 0
            ? state.coverageAreas.map((a) => `
                <label class="um-check-item">
                    <input type="checkbox" class="form-check-input m-0 um-area-checkbox" name="area_ids" value="${a.id}"
                           ${selectedSet.has(Number(a.id)) ? 'checked' : ''} ${allAreasChecked ? 'disabled' : ''}>
                    <span>${esc(a.name)}${a.code ? ` <small class="text-muted">(${esc(a.code)})</small>` : ''}</span>
                </label>
            `).join('')
            : `<div class="text-muted small py-2">Belum ada data Coverage Area terdaftar.</div>`;

        return `
            <div class="um-area-picker">
                <div class="um-area-picker-head">
                    <div class="d-flex align-items-center gap-3">
                        ${includeAllToggle ? `
                            <label class="d-inline-flex align-items-center gap-2 fw-bold small mb-0" style="cursor:pointer;">
                                <input type="checkbox" class="form-check-input m-0" id="f_all_areas" name="all_areas" ${allAreasChecked ? 'checked' : ''}>
                                <span>Cakup Semua Area Layanan</span>
                            </label>
                        ` : `<span class="small fw-bold text-muted">Pilih Area Tugas (${state.coverageAreas.length} tersedia)</span>`}
                    </div>
                    <div class="d-flex gap-2">
                        <button type="button" class="btn btn-link btn-sm p-0 text-decoration-none fw-bold" id="umBtnSelectAllAreas">Pilih Semua</button>
                        <span class="text-muted">•</span>
                        <button type="button" class="btn btn-link btn-sm p-0 text-decoration-none text-secondary" id="umBtnClearAllAreas">Reset</button>
                    </div>
                </div>
                <div class="um-area-list" id="umAreaCheckboxList">
                    ${areaItems}
                </div>
            </div>
        `;
    }

    function buildRoleFormHtml(role, data, isEdit) {
        const d = data || {};
        if (role === 'admin') {
            const perms = d.permissions || { monitoring_view: true, monitoring_export: false, monitoring_verify: false, monitoring_alerts_config: false };
            const isSuper = (d.admin_role || 'admin') === 'super_admin';
            return `
                <div class="um-form-section">
                    <div class="um-form-section-title"><i class="bi bi-person-badge"></i> Informasi Akun Admin</div>
                    <div class="um-form-grid">
                        <div class="um-field">
                            <label class="um-label" for="f_username">Username Login <span class="um-req">*</span></label>
                            <input type="text" class="um-input" id="f_username" name="username" value="${esc(d.username || '')}" placeholder="Contoh: admin_pusat">
                            <div class="um-help">Unik, 3–50 karakter tanpa spasi.</div>
                            <div class="um-error" data-err-for="username"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_name">Nama Tampilan</label>
                            <input type="text" class="um-input" id="f_name" name="name" value="${esc(d.name || '')}" placeholder="Contoh: Administrator Utama">
                            <div class="um-error" data-err-for="name"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_phone_number">Nomor WhatsApp (2FA OTP)</label>
                            <input type="text" class="um-input" id="f_phone_number" name="phone_number" value="${esc(d.phone_number || '')}" placeholder="Contoh: 081234567890">
                            <div class="um-help">Digunakan untuk pengiriman kode OTP cadangan.</div>
                            <div class="um-error" data-err-for="phone_number"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_status">Status Akun <span class="um-req">*</span></label>
                            <select class="um-select" id="f_status" name="status">
                                <option value="active" ${(d.status || 'active') === 'active' ? 'selected' : ''}>Aktif</option>
                                <option value="inactive" ${d.status === 'inactive' ? 'selected' : ''}>Nonaktif</option>
                            </select>
                            <div class="um-error" data-err-for="status"></div>
                        </div>
                    </div>
                </div>

                <div class="um-form-section">
                    <div class="um-form-section-title"><i class="bi bi-sliders"></i> Level Role & Hak Akses Monitoring</div>
                    <div class="um-form-grid">
                        <div class="um-field um-col-full">
                            <label class="um-label" for="f_admin_role">Level Otorisasi Admin <span class="um-req">*</span></label>
                            <select class="um-select" id="f_admin_role" name="admin_role">
                                <option value="admin" ${!isSuper ? 'selected' : ''}>Admin Operasional (Sesuai Hak Akses)</option>
                                <option value="super_admin" ${isSuper ? 'selected' : ''}>Super Admin (Akses Penuh Seluruh Modul)</option>
                            </select>
                            <div class="um-error" data-err-for="admin_role"></div>
                        </div>
                        <div class="um-field um-col-full" id="umAdminPermsWrap">
                            <label class="um-label">Hak Akses Monitoring Center & Keamanan</label>
                            <div class="um-area-list" style="border:1px solid var(--um-border); border-radius:10px; background:var(--um-input-bg); max-height:none;">
                                <label class="um-check-item">
                                    <input type="checkbox" class="form-check-input m-0 um-perm-chk" data-perm="monitoring_view" ${isSuper || perms.monitoring_view ? 'checked' : ''} ${isSuper ? 'disabled' : ''}>
                                    <span>Lihat Monitoring & Log</span>
                                </label>
                                <label class="um-check-item">
                                    <input type="checkbox" class="form-check-input m-0 um-perm-chk" data-perm="monitoring_export" ${isSuper || perms.monitoring_export ? 'checked' : ''} ${isSuper ? 'disabled' : ''}>
                                    <span>Ekspor Audit CSV/JSON</span>
                                </label>
                                <label class="um-check-item">
                                    <input type="checkbox" class="form-check-input m-0 um-perm-chk" data-perm="monitoring_verify" ${isSuper || perms.monitoring_verify ? 'checked' : ''} ${isSuper ? 'disabled' : ''}>
                                    <span>Verifikasi Integritas Hash</span>
                                </label>
                                <label class="um-check-item">
                                    <input type="checkbox" class="form-check-input m-0 um-perm-chk" data-perm="monitoring_alerts_config" ${isSuper || perms.monitoring_alerts_config ? 'checked' : ''} ${isSuper ? 'disabled' : ''}>
                                    <span>Kelola Insiden & Alert</span>
                                </label>
                            </div>
                        </div>
                    </div>
                </div>
                ${isEdit ? renderEditPasswordNotice('admin', d.id, d.username) : renderPasswordSection(8)}
            `;
        }

        if (role === 'cashier') {
            return `
                <div class="um-form-section">
                    <div class="um-form-section-title"><i class="bi bi-person-vcard"></i> Identitas & Kontak Kasir</div>
                    <div class="um-form-grid">
                        <div class="um-field">
                            <label class="um-label" for="f_name">Nama Lengkap Kasir <span class="um-req">*</span></label>
                            <input type="text" class="um-input" id="f_name" name="name" value="${esc(d.name || '')}" placeholder="Contoh: Siti Rahmawati">
                            <div class="um-error" data-err-for="name"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_username">Username Login <span class="um-req">*</span></label>
                            <input type="text" class="um-input" id="f_username" name="username" value="${esc(d.username || '')}" placeholder="Contoh: kasir_loket1">
                            <div class="um-help">Digunakan login di Portal Kasir (/cashier/login).</div>
                            <div class="um-error" data-err-for="username"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_phone">Nomor WhatsApp</label>
                            <input type="text" class="um-input" id="f_phone" name="phone" value="${esc(d.phone || '')}" placeholder="Contoh: 081234567890">
                            <div class="um-error" data-err-for="phone"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_email">Email</label>
                            <input type="email" class="um-input" id="f_email" name="email" value="${esc(d.email || '')}" placeholder="kasir@perusahaan.com">
                            <div class="um-error" data-err-for="email"></div>
                        </div>
                        <div class="um-field um-col-full">
                            <label class="um-label" for="f_status">Status Akun <span class="um-req">*</span></label>
                            <select class="um-select" id="f_status" name="status">
                                <option value="active" ${(d.status || 'active') === 'active' ? 'selected' : ''}>Aktif</option>
                                <option value="inactive" ${d.status === 'inactive' ? 'selected' : ''}>Nonaktif</option>
                            </select>
                            <div class="um-error" data-err-for="status"></div>
                        </div>
                    </div>
                </div>
                ${isEdit ? renderEditPasswordNotice('cashier', d.id, d.name) : renderPasswordSection(6)}
            `;
        }

        if (role === 'collector') {
            return `
                <div class="um-form-section">
                    <div class="um-form-section-title"><i class="bi bi-person-vcard"></i> Data Petugas Kolektor</div>
                    <div class="um-form-grid">
                        <div class="um-field">
                            <label class="um-label" for="f_name">Nama Lengkap Kolektor <span class="um-req">*</span></label>
                            <input type="text" class="um-input" id="f_name" name="name" value="${esc(d.name || '')}" placeholder="Contoh: Budi Santoso">
                            <div class="um-error" data-err-for="name"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_phone">Nomor WhatsApp (ID Login) <span class="um-req">*</span></label>
                            <input type="text" class="um-input" id="f_phone" name="phone" value="${esc(d.phone || '')}" placeholder="Contoh: 081234567890">
                            <div class="um-help">Otomatis dinormalisasi ke 628xxx untuk login Portal Kolektor.</div>
                            <div class="um-error" data-err-for="phone"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_email">Email</label>
                            <input type="email" class="um-input" id="f_email" name="email" value="${esc(d.email || '')}" placeholder="kolektor@isp.id">
                            <div class="um-error" data-err-for="email"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_commission_rate">Komisi Penagihan (%)</label>
                            <input type="number" class="um-input" id="f_commission_rate" name="commission_rate" min="0" max="100" step="0.5" value="${esc(d.commission_rate ?? 5)}">
                            <div class="um-help">Persentase komisi per tagihan lunas (0 – 100%).</div>
                            <div class="um-error" data-err-for="commission_rate"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_status">Status Akun <span class="um-req">*</span></label>
                            <select class="um-select" id="f_status" name="status">
                                <option value="active" ${(d.status || 'active') === 'active' ? 'selected' : ''}>Aktif</option>
                                <option value="inactive" ${d.status === 'inactive' ? 'selected' : ''}>Nonaktif</option>
                            </select>
                            <div class="um-error" data-err-for="status"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_address">Alamat Domisili</label>
                            <input type="text" class="um-input" id="f_address" name="address" value="${esc(d.address || '')}" placeholder="Alamat tempat tinggal kolektor">
                            <div class="um-error" data-err-for="address"></div>
                        </div>
                    </div>
                </div>

                <div class="um-form-section">
                    <div class="um-form-section-title"><i class="bi bi-geo-alt-fill"></i> Wilayah Tugas (Coverage Area)</div>
                    ${renderAreaMultiSelect(d.area_ids || [], false, false)}
                </div>
                ${isEdit ? renderEditPasswordNotice('collector', d.id, d.name) : renderPasswordSection(6)}
            `;
        }

        if (role === 'technician') {
            return `
                <div class="um-form-section">
                    <div class="um-form-section-title"><i class="bi bi-person-gear"></i> Identitas & Spesialisasi Teknisi</div>
                    <div class="um-form-grid">
                        <div class="um-field">
                            <label class="um-label" for="f_name">Nama Lengkap Teknisi <span class="um-req">*</span></label>
                            <input type="text" class="um-input" id="f_name" name="name" value="${esc(d.name || '')}" placeholder="Contoh: Andi Pratama">
                            <div class="um-error" data-err-for="name"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_phone">Nomor WhatsApp <span class="um-req">*</span></label>
                            <input type="text" class="um-input" id="f_phone" name="phone" value="${esc(d.phone || '')}" placeholder="Contoh: 081234567890">
                            <div class="um-help">Digunakan untuk login Portal Teknisi & notifikasi tiket WA.</div>
                            <div class="um-error" data-err-for="phone"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_username">Username (Opsional)</label>
                            <input type="text" class="um-input" id="f_username" name="username" value="${esc(d.username || '')}" placeholder="Contoh: tek_andi">
                            <div class="um-error" data-err-for="username"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_email">Email</label>
                            <input type="email" class="um-input" id="f_email" name="email" value="${esc(d.email || '')}" placeholder="teknisi@isp.id">
                            <div class="um-error" data-err-for="email"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_tech_role">Sub-Role Lapangan <span class="um-req">*</span></label>
                            <select class="um-select" id="f_tech_role" name="tech_role">
                                <option value="technician" ${(d.tech_role || 'technician') === 'technician' ? 'selected' : ''}>Teknisi Jaringan & Instalasi</option>
                                <option value="field_officer" ${d.tech_role === 'field_officer' ? 'selected' : ''}>Field Officer (Survey & Maintenance)</option>
                                <option value="collector" ${d.tech_role === 'collector' ? 'selected' : ''}>Teknisi & Kolektor</option>
                            </select>
                            <div class="um-error" data-err-for="tech_role"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_status">Status Akun <span class="um-req">*</span></label>
                            <select class="um-select" id="f_status" name="status">
                                <option value="active" ${(d.status || 'active') === 'active' ? 'selected' : ''}>Aktif</option>
                                <option value="inactive" ${d.status === 'inactive' ? 'selected' : ''}>Nonaktif</option>
                            </select>
                            <div class="um-error" data-err-for="status"></div>
                        </div>
                    </div>
                </div>

                <div class="um-form-section">
                    <div class="um-form-section-title"><i class="bi bi-broadcast-pin"></i> Area Kerja, Grup WA & Kompensasi HRIS</div>
                    <div class="um-form-grid">
                        <div class="um-field um-col-full">
                            <label class="um-label">Cakupan Area Layanan</label>
                            ${renderAreaMultiSelect(d.area_ids || [], true, Boolean(d.all_areas))}
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_whatsapp_group_id">ID Grup WhatsApp Tim</label>
                            <input type="text" class="um-input" id="f_whatsapp_group_id" name="whatsapp_group_id" value="${esc(d.whatsapp_group_id || '')}" placeholder="Contoh: 1203630xxxx@g.us">
                            <div class="um-error" data-err-for="whatsapp_group_id"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_base_salary">Gaji Pokok Bulanan (Rp)</label>
                            <input type="number" class="um-input" id="f_base_salary" name="base_salary" min="0" step="50000" value="${esc(d.base_salary ?? 0)}">
                            <div class="um-error" data-err-for="base_salary"></div>
                        </div>
                        <div class="um-field um-col-full">
                            <label class="um-label" for="f_notes">Alamat Domisili / Catatan Kerja</label>
                            <textarea class="um-textarea" id="f_notes" name="notes" placeholder="Catatan domisili, keahlian OLT/MikroTik, atau jadwal piket">${esc(d.notes || '')}</textarea>
                            <div class="um-error" data-err-for="notes"></div>
                        </div>
                    </div>
                </div>
                ${isEdit ? renderEditPasswordNotice('technician', d.id, d.name) : renderPasswordSection(6)}
            `;
        }

        if (role === 'agent') {
            return `
                <div class="um-form-section">
                    <div class="um-form-section-title"><i class="bi bi-shop"></i> Profil & Kontak Mitra Agen</div>
                    <div class="um-form-grid">
                        <div class="um-field">
                            <label class="um-label" for="f_name">Nama Lengkap / Nama Konter <span class="um-req">*</span></label>
                            <input type="text" class="um-input" id="f_name" name="name" value="${esc(d.name || '')}" placeholder="Contoh: Konter Maju Jaya">
                            <div class="um-error" data-err-for="name"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_username">Username Login Agen <span class="um-req">*</span></label>
                            <input type="text" class="um-input" id="f_username" name="username" value="${esc(d.username || '')}" placeholder="Contoh: agen_majujaya">
                            <div class="um-error" data-err-for="username"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_phone">Nomor WhatsApp <span class="um-req">*</span></label>
                            <input type="text" class="um-input" id="f_phone" name="phone" value="${esc(d.phone || '')}" placeholder="Contoh: 081234567890">
                            <div class="um-error" data-err-for="phone"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_email">Email</label>
                            <input type="email" class="um-input" id="f_email" name="email" value="${esc(d.email || '')}" placeholder="agen@email.com">
                            <div class="um-error" data-err-for="email"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_commission_rate">Komisi Transaksi (%)</label>
                            <input type="number" class="um-input" id="f_commission_rate" name="commission_rate" min="0" max="100" step="0.5" value="${esc(d.commission_rate ?? 5)}">
                            <div class="um-error" data-err-for="commission_rate"></div>
                        </div>
                        <div class="um-field">
                            <label class="um-label" for="f_status">Status Kemitraan <span class="um-req">*</span></label>
                            <select class="um-select" id="f_status" name="status">
                                <option value="active" ${(d.status || 'active') === 'active' ? 'selected' : ''}>Aktif</option>
                                <option value="inactive" ${d.status === 'inactive' ? 'selected' : ''}>Nonaktif</option>
                                <option value="suspended" ${d.status === 'suspended' ? 'selected' : ''}>Suspended (Dibekukan)</option>
                            </select>
                            <div class="um-error" data-err-for="status"></div>
                        </div>
                        ${!isEdit ? `
                        <div class="um-field">
                            <label class="um-label" for="f_initial_balance">Deposit Saldo Awal (Rp)</label>
                            <input type="number" class="um-input" id="f_initial_balance" name="initial_balance" min="0" step="5000" value="${esc(d.initial_balance ?? 0)}">
                            <div class="um-help">Opsional. Otomatis tercatat ke mutasi deposit awal.</div>
                            <div class="um-error" data-err-for="initial_balance"></div>
                        </div>
                        ` : ''}
                        <div class="um-field ${!isEdit ? '' : 'um-col-full'}">
                            <label class="um-label" for="f_address">Alamat Lokasi Agen</label>
                            <input type="text" class="um-input" id="f_address" name="address" value="${esc(d.address || '')}" placeholder="Alamat konter / lokasi operasional agen">
                            <div class="um-error" data-err-for="address"></div>
                        </div>
                    </div>
                </div>
                ${isEdit ? renderEditPasswordNotice('agent', d.id, d.name) : renderPasswordSection(6)}
            `;
        }

        // telegram
        const selectedLinkRole = d.linked_role || 'admin';
        const candidates = state.linkableAccounts[selectedLinkRole] || [];
        const candidateOpts = `<option value="">-- Opsional: Pilih Akun Terkait --</option>` + candidates.map((c) => {
            const label = c.username ? `${c.name} (@${c.username})` : `${c.name} (${c.phone || '#'+c.id})`;
            return `<option value="${c.id}" ${Number(d.linked_user_id) === Number(c.id) ? 'selected' : ''}>${esc(label)}</option>`;
        }).join('');

        return `
            <div class="um-form-section">
                <div class="um-form-section-title"><i class="bi bi-telegram"></i> Identitas & Otorisasi Bot Telegram</div>
                <div class="um-form-grid">
                    <div class="um-field">
                        <label class="um-label" for="f_telegram_user_id">Telegram User ID <span class="um-req">*</span></label>
                        <input type="text" class="um-input" id="f_telegram_user_id" name="telegram_user_id" value="${esc(d.telegram_user_id || '')}" placeholder="Contoh: 123456789">
                        <div class="um-help">ID numerik akun Telegram (cek melalui @userinfobot).</div>
                        <div class="um-error" data-err-for="telegram_user_id"></div>
                    </div>
                    <div class="um-field">
                        <label class="um-label" for="f_name">Nama Pengguna <span class="um-req">*</span></label>
                        <input type="text" class="um-input" id="f_name" name="name" value="${esc(d.name || '')}" placeholder="Contoh: Hendra NOC">
                        <div class="um-error" data-err-for="name"></div>
                    </div>
                    <div class="um-field">
                        <label class="um-label" for="f_username">Username Telegram (@handle)</label>
                        <input type="text" class="um-input" id="f_username" name="username" value="${esc(d.username || '')}" placeholder="Tanpa @, contoh: hendra_noc">
                        <div class="um-error" data-err-for="username"></div>
                    </div>
                    <div class="um-field">
                        <label class="um-label" for="f_status">Status Akses Bot <span class="um-req">*</span></label>
                        <select class="um-select" id="f_status" name="status">
                            <option value="active" ${(d.status || 'active') === 'active' ? 'selected' : ''}>Aktif (Diizinkan)</option>
                            <option value="inactive" ${d.status === 'inactive' ? 'selected' : ''}>Nonaktif (Blokir Sesi Bot)</option>
                        </select>
                        <div class="um-error" data-err-for="status"></div>
                    </div>
                    <div class="um-field">
                        <label class="um-label" for="f_linked_role">Role Otorisasi di Bot <span class="um-req">*</span></label>
                        <select class="um-select" id="f_linked_role" name="linked_role">
                            <option value="admin" ${selectedLinkRole === 'admin' ? 'selected' : ''}>Admin</option>
                            <option value="technician" ${selectedLinkRole === 'technician' ? 'selected' : ''}>Teknisi</option>
                            <option value="collector" ${selectedLinkRole === 'collector' ? 'selected' : ''}>Kolektor</option>
                        </select>
                    </div>
                    <div class="um-field">
                        <label class="um-label" for="f_linked_user_id">Tautkan ke Akun Internal</label>
                        <select class="um-select" id="f_linked_user_id" name="linked_user_id">
                            ${candidateOpts}
                        </select>
                    </div>
                    <div class="um-field um-col-full">
                        <label class="um-label" for="f_notes">Catatan Otorisasi</label>
                        <textarea class="um-textarea" id="f_notes" name="notes" placeholder="Catatan perangkat atau divisi pengguna bot">${esc(d.notes || '')}</textarea>
                    </div>
                </div>
            </div>
        `;
    }

    function collectFormPayload() {
        const container = document.getElementById('umDynamicFieldsContainer');
        if (!container) return {};
        const payload = {};

        container.querySelectorAll('input, select, textarea').forEach((el) => {
            const name = el.name;
            if (!name) return;
            if (name === 'area_ids') return;
            if (el.type === 'checkbox') {
                payload[name] = el.checked;
            } else if ((name === 'phone' || name === 'phone_number') && window.MTBPhone && window.MTBPhone.getInstance(el)) {
                payload[name] = window.MTBPhone.getNumber(el);
                payload.phone_country_code = window.MTBPhone.getCountryCode(el);
            } else {
                payload[name] = el.value;
            }
        });

        const areaBoxes = container.querySelectorAll('input.um-area-checkbox:checked');
        if (areaBoxes.length > 0 || container.querySelector('input.um-area-checkbox')) {
            payload.area_ids = Array.from(areaBoxes).map((cb) => Number(cb.value));
        }

        if (state.formRole === 'admin') {
            const perms = {};
            container.querySelectorAll('.um-perm-chk').forEach((cb) => {
                perms[cb.dataset.perm] = cb.checked;
            });
            payload.permissions = perms;
        }

        return payload;
    }

    function snapshotFormState() {
        return JSON.stringify(collectFormPayload());
    }

    function isFormDirty() {
        return state.dirtyTouched || snapshotFormState() !== state.editingSnapshot;
    }

    function bindDynamicFieldBehaviors() {
        const container = document.getElementById('umDynamicFieldsContainer');
        if (!container) return;

        if (window.MTBPhone && typeof window.MTBPhone.initAll === 'function') {
            window.MTBPhone.initAll(container);
        }

        // Admin super_admin permission auto-check
        const adminRoleSel = container.querySelector('#f_admin_role');
        if (adminRoleSel) {
            adminRoleSel.addEventListener('change', () => {
                const isSuper = adminRoleSel.value === 'super_admin';
                container.querySelectorAll('.um-perm-chk').forEach((cb) => {
                    if (isSuper) cb.checked = true;
                    cb.disabled = isSuper;
                });
            });
        }

        // All areas toggle for technician
        const allAreasChk = container.querySelector('#f_all_areas');
        if (allAreasChk) {
            allAreasChk.addEventListener('change', () => {
                container.querySelectorAll('.um-area-checkbox').forEach((cb) => {
                    cb.disabled = allAreasChk.checked;
                });
            });
        }

        container.querySelector('#umBtnSelectAllAreas')?.addEventListener('click', () => {
            if (allAreasChk && allAreasChk.checked) return;
            container.querySelectorAll('.um-area-checkbox').forEach((cb) => { cb.checked = true; });
        });
        container.querySelector('#umBtnClearAllAreas')?.addEventListener('click', () => {
            if (allAreasChk) allAreasChk.checked = false;
            container.querySelectorAll('.um-area-checkbox').forEach((cb) => { cb.disabled = false; cb.checked = false; });
        });

        // Telegram linked_role -> repopulate linked_user_id options
        const tgRoleSel = container.querySelector('#f_linked_role');
        const tgUserSel = container.querySelector('#f_linked_user_id');
        if (tgRoleSel && tgUserSel) {
            tgRoleSel.addEventListener('change', () => {
                const list = state.linkableAccounts[tgRoleSel.value] || [];
                tgUserSel.innerHTML = `<option value="">-- Opsional: Pilih Akun Terkait --</option>` + list.map((c) => {
                    const label = c.username ? `${c.name} (@${c.username})` : `${c.name} (${c.phone || '#' + c.id})`;
                    return `<option value="${c.id}">${esc(label)}</option>`;
                }).join('');
            });
        }

        // Switch from Edit modal to Reset Password modal
        container.querySelector('#umBtnSwitchToResetPwd')?.addEventListener('click', async (ev) => {
            const btn = ev.currentTarget;
            if (isFormDirty()) {
                const ok = await askConfirm({
                    title: 'Perubahan Belum Disimpan',
                    subtitle: 'Beralih ke Reset Password',
                    message: 'Perubahan pada form edit belum disimpan. Lanjutkan membuka Reset Password?',
                    confirmText: 'Lanjutkan',
                    variant: 'warning'
                });
                if (!ok) return;
            }
            bsFormModal.hide();
            openResetPasswordModal(btn.dataset.role, Number(btn.dataset.id), btn.dataset.name);
        });

        // Clear inline error as user types + track dirty edits
        container.querySelectorAll('input, select, textarea').forEach((el) => {
            const markDirty = () => { state.dirtyTouched = true; };
            el.addEventListener('change', markDirty);
            el.addEventListener('input', () => {
                markDirty();
                el.classList.remove('is-invalid');
                const errEl = container.querySelector(`[data-err-for="${el.name}"]`);
                if (errEl) { errEl.textContent = ''; errEl.classList.remove('visible'); }
            });
        });
    }

    function updateModalHeaderForRole(role, isEdit) {
        const meta = ROLE_META[role] || ROLE_META.admin;
        document.getElementById('umUserFormModalTitle').textContent = isEdit ? meta.editTitle : meta.addTitle;
        document.getElementById('umUserFormModalSubtitle').textContent = meta.subtitle;
        document.getElementById('umFormModalIcon').innerHTML = `<i class="bi ${meta.icon}"></i>`;
        document.getElementById('umBtnSubmitText').textContent = isEdit ? 'Simpan Perubahan' : `Tambah ${meta.label}`;
    }

    async function openAddModal(preferredRole) {
        await ensureMetaLoaded();
        state.formMode = 'add';
        state.editingId = null;

        const targetRole = lockedRole || (preferredRole && preferredRole !== 'all' ? preferredRole : (state.role !== 'all' ? state.role : 'admin'));
        state.formRole = targetRole;

        const selectorSec = document.getElementById('umRoleSelectorSection');
        const roleSel = document.getElementById('umFormRoleSelect');
        if (selectorSec) selectorSec.style.display = lockedRole ? 'none' : '';
        if (roleSel) roleSel.value = targetRole;

        updateModalHeaderForRole(targetRole, false);
        const draft = state.draftByRole[targetRole] || {};
        document.getElementById('umDynamicFieldsContainer').innerHTML = buildRoleFormHtml(targetRole, draft, false);
        bindDynamicFieldBehaviors();
        state.dirtyTouched = false;
        state.editingSnapshot = snapshotFormState();
        bsFormModal.show();
    }

    async function openEditModal(role, id) {
        await ensureMetaLoaded();
        try {
            const res = await fetch(`/admin/users/api/${encodeURIComponent(role)}/${encodeURIComponent(id)}`, {
                headers: { Accept: 'application/json' }
            });
            const json = await res.json();
            if (!json.success) throw new Error(json.message || 'Gagal memuat data pengguna');

            state.formMode = 'edit';
            state.formRole = role;
            state.editingId = id;

            const selectorSec = document.getElementById('umRoleSelectorSection');
            if (selectorSec) selectorSec.style.display = 'none';

            updateModalHeaderForRole(role, true);
            document.getElementById('umDynamicFieldsContainer').innerHTML = buildRoleFormHtml(role, json.user, true);
            bindDynamicFieldBehaviors();
            state.dirtyTouched = false;
            state.editingSnapshot = snapshotFormState();
            bsFormModal.show();
        } catch (err) {
            notify('error', err.message || 'Tidak dapat membuka form edit pengguna');
        }
    }

    // Preserve draft when switching role in Add Modal
    document.getElementById('umFormRoleSelect')?.addEventListener('change', (e) => {
        if (state.formMode !== 'add') return;
        state.draftByRole[state.formRole] = collectFormPayload();
        const nextRole = e.target.value;
        state.formRole = nextRole;
        updateModalHeaderForRole(nextRole, false);
        const savedDraft = state.draftByRole[nextRole] || {};
        document.getElementById('umDynamicFieldsContainer').innerHTML = buildRoleFormHtml(nextRole, savedDraft, false);
        bindDynamicFieldBehaviors();
        state.editingSnapshot = snapshotFormState();
    });

    async function requestCloseFormModal() {
        if (state.submitting) return;
        if (state.formMode === 'add') {
            // Save draft for current role automatically
            state.draftByRole[state.formRole] = collectFormPayload();
        }
        if (isFormDirty()) {
            const ok = await askConfirm({
                title: 'Perubahan Belum Disimpan',
                subtitle: 'Konfirmasi menutup formulir',
                message: state.formMode === 'add'
                    ? 'Data yang sedang Anda isi belum disimpan ke server (draft sementara tetap tersimpan jika Anda membuka kembali role ini). Tutup jendela sekarang?'
                    : 'Perubahan pada data pengguna belum disimpan dan akan dibatalkan. Tutup jendela sekarang?',
                confirmText: 'Ya, Tutup Form',
                variant: 'warning'
            });
            if (!ok) return;
        }
        bsFormModal.hide();
    }

    document.getElementById('umBtnCloseFormModal')?.addEventListener('click', requestCloseFormModal);
    document.getElementById('umBtnCancelFormModal')?.addEventListener('click', requestCloseFormModal);

    // Show inline field errors
    function applyFieldErrors(container, fieldErrors) {
        if (!fieldErrors || typeof fieldErrors !== 'object') return;
        let firstInput = null;
        Object.entries(fieldErrors).forEach(([field, msg]) => {
            const input = container.querySelector(`[name="${field}"]`);
            if (input) {
                input.classList.add('is-invalid');
                if (!firstInput) firstInput = input;
            }
            const errEl = container.querySelector(`[data-err-for="${field}"]`);
            if (errEl) {
                errEl.textContent = msg;
                errEl.classList.add('visible');
            }
        });
        if (firstInput) firstInput.focus();
    }

    // Submit Create / Update Form
    document.getElementById('umBtnSubmitFormModal')?.addEventListener('click', async () => {
        if (state.submitting) return;
        const container = document.getElementById('umDynamicFieldsContainer');
        container.querySelectorAll('.is-invalid').forEach((el) => el.classList.remove('is-invalid'));
        container.querySelectorAll('.um-error.visible').forEach((el) => { el.textContent = ''; el.classList.remove('visible'); });

        const payload = collectFormPayload();
        const isEdit = state.formMode === 'edit';
        const url = isEdit
            ? `/admin/users/api/${encodeURIComponent(state.formRole)}/${encodeURIComponent(state.editingId)}`
            : `/admin/users/api/${encodeURIComponent(state.formRole)}`;
        const method = isEdit ? 'PUT' : 'POST';

        const btn = document.getElementById('umBtnSubmitFormModal');
        const prevHtml = btn.innerHTML;
        state.submitting = true;
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner-border spinner-border-sm"></span> Menyimpan...`;

        try {
            const res = await fetch(url, {
                method,
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify(payload)
            });
            const json = await res.json();
            if (!res.ok || !json.success) {
                if (json.fieldErrors) applyFieldErrors(container, json.fieldErrors);
                notify('error', json.message || 'Validasi gagal. Periksa kembali field yang ditandai merah.');
                return;
            }

            if (!isEdit) {
                delete state.draftByRole[state.formRole];
            }
            state.dirtyTouched = false;
            state.editingSnapshot = snapshotFormState();
            bsFormModal.hide();
            notify('success', json.message || 'Data pengguna berhasil disimpan');
            await loadList();
        } catch (err) {
            notify('error', err.message || 'Gagal menghubungi server');
        } finally {
            state.submitting = false;
            btn.disabled = false;
            btn.innerHTML = prevHtml;
        }
    });

    // ---------- Separate Reset Password Flow ----------
    function openResetPasswordModal(role, id, name) {
        state.resetTarget = { role, id, name };
        const meta = ROLE_META[role] || { label: role };
        document.getElementById('umResetPwdTitle').textContent = `Reset Password ${meta.label}`;
        document.getElementById('umResetPwdSubtitle').textContent = `Akun: ${name}`;
        document.getElementById('umResetPwdHelp').textContent = role === 'admin'
            ? 'Wajib minimal 8 karakter untuk keamanan akun Admin.'
            : 'Wajib minimal 6 karakter.';
        const form = document.getElementById('umResetPasswordForm');
        form.reset();
        form.querySelectorAll('.is-invalid').forEach((el) => el.classList.remove('is-invalid'));
        form.querySelectorAll('.um-error').forEach((el) => { el.textContent = ''; el.classList.remove('visible'); });
        bsResetModal.show();
    }

    document.getElementById('umBtnSubmitResetPwd')?.addEventListener('click', async () => {
        if (!state.resetTarget || state.submitting) return;
        const form = document.getElementById('umResetPasswordForm');
        form.querySelectorAll('.is-invalid').forEach((el) => el.classList.remove('is-invalid'));
        form.querySelectorAll('.um-error').forEach((el) => { el.textContent = ''; el.classList.remove('visible'); });

        const new_password = document.getElementById('umResetNewPassword').value;
        const confirm_password = document.getElementById('umResetConfirmPassword').value;

        const btn = document.getElementById('umBtnSubmitResetPwd');
        const prevHtml = btn.innerHTML;
        state.submitting = true;
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner-border spinner-border-sm"></span> Menyimpan...`;

        try {
            const res = await fetch(`/admin/users/api/${encodeURIComponent(state.resetTarget.role)}/${encodeURIComponent(state.resetTarget.id)}/reset-password`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ new_password, confirm_password })
            });
            const json = await res.json();
            if (!res.ok || !json.success) {
                if (json.fieldErrors) applyFieldErrors(form, json.fieldErrors);
                notify('error', json.message || 'Gagal mereset password');
                return;
            }
            bsResetModal.hide();
            notify('success', json.message || 'Password berhasil diperbarui');
        } catch (err) {
            notify('error', err.message || 'Gagal menghubungi server');
        } finally {
            state.submitting = false;
            btn.disabled = false;
            btn.innerHTML = prevHtml;
        }
    });

    // ---------- User Detail Modal ----------
    async function openDetailModal(role, id) {
        try {
            const res = await fetch(`/admin/users/api/${encodeURIComponent(role)}/${encodeURIComponent(id)}`, {
                headers: { Accept: 'application/json' }
            });
            const json = await res.json();
            if (!json.success) throw new Error(json.message || 'Gagal memuat detail pengguna');

            const u = json.user;
            const meta = ROLE_META[role] || { label: role, icon: 'bi-person-vcard-fill' };
            document.getElementById('umDetailModalTitle').textContent = u.name || u.username || 'Detail Pengguna';
            document.getElementById('umDetailModalSubtitle').textContent = `Role: ${meta.label} • ID #${u.id}`;
            document.getElementById('umDetailIcon').innerHTML = `<i class="bi ${meta.icon}"></i>`;

            const items = [];
            const add = (label, val) => items.push(`<div class="um-detail-item"><div class="um-detail-label">${esc(label)}</div><div class="um-detail-value">${val}</div></div>`);

            add('Status Akun', renderStatusBadge(u.status));
            if (u.username) add('Username', `@${esc(u.username)}`);
            if (u.telegram_user_id) add('Telegram User ID', esc(u.telegram_user_id));
            if (u.phone || u.phone_number) add('Nomor WhatsApp', esc(u.phone || u.phone_number));
            if (u.email) add('Email', esc(u.email));
            if (role === 'admin') {
                add('Level Otorisasi', u.admin_role === 'super_admin' ? 'Super Admin' : 'Admin Operasional');
                add('Keamanan 2FA', u.is_two_factor_enabled ? 'Aktif (TOTP + WA OTP)' : 'Standar');
            }
            if (role === 'cashier') {
                add('Total Transaksi Kasir', `${u.total_payments || 0} pembayaran`);
                add('Total Penerimaan', `Rp ${Number(u.total_collected || 0).toLocaleString('id-ID')}`);
            }
            if (role === 'collector') {
                add('Komisi Penagihan', `${u.commission_rate || 0}%`);
                add('Area Tugas', (u.areas && u.areas.length > 0) ? u.areas.map(a => esc(a.name)).join(', ') : 'Belum ditentukan');
                if (u.address) add('Alamat', esc(u.address));
            }
            if (role === 'technician') {
                add('Sub-Role Lapangan', esc(u.tech_role));
                add('Cakupan Area', u.all_areas ? 'Semua Area Layanan' : ((u.areas && u.areas.length > 0) ? u.areas.map(a => esc(a.name)).join(', ') : (esc(u.area_coverage) || 'Belum ditentukan')));
                add('Gaji Pokok HRIS', `Rp ${Number(u.base_salary || 0).toLocaleString('id-ID')}`);
                if (u.notes) add('Catatan / Alamat', esc(u.notes));
            }
            if (role === 'agent') {
                add('Saldo Dompet Agen', `Rp ${Number(u.balance || 0).toLocaleString('id-ID')}`);
                add('Komisi Kemitraan', `${u.commission_rate || 0}%`);
                if (u.address) add('Alamat Konter', esc(u.address));
            }
            if (role === 'telegram') {
                add('Role Terkait Bot', esc(u.linked_role));
                add('Akun Internal Terkait', esc(u.linked_username || 'Tidak ditautkan spesifik'));
                add('Sesi Bot Saat Ini', u.active_session ? 'Aktif (Online)' : 'Tidak ada sesi aktif');
                if (u.notes) add('Catatan', esc(u.notes));
            }
            add('Terdaftar Pada', esc(formatDate(u.created_at)));
            add('Pembaruan Terakhir', esc(formatDate(u.updated_at)));

            document.getElementById('umDetailModalBody').innerHTML = `<div class="um-detail-grid">${items.join('')}</div>`;

            let extraFooter = '';
            if (role === 'agent') {
                extraFooter = `<a href="/admin/agents/${u.id}" class="um-btn um-btn-secondary"><i class="bi bi-bar-chart-line"></i> Detail Transaksi Agen</a>`;
            }
            document.getElementById('umDetailModalFooter').innerHTML = `
                ${extraFooter}
                <button type="button" class="um-btn um-btn-secondary" data-bs-dismiss="modal">Tutup</button>
                <button type="button" class="um-btn um-btn-primary" id="umDetailEditBtn"><i class="bi bi-pencil-square"></i> Edit Akun</button>
            `;
            document.getElementById('umDetailEditBtn')?.addEventListener('click', () => {
                bsDetailModal.hide();
                openEditModal(role, id);
            });

            bsDetailModal.show();
        } catch (err) {
            notify('error', err.message || 'Gagal membuka detail akun');
        }
    }

    // ---------- Operational Modals: Agent Balance & Cashier History ----------
    function openAgentBalanceModal(agentId, agentName) {
        document.getElementById('umBalanceAgentId').value = agentId;
        document.getElementById('umAgentBalanceSubtitle').textContent = `Mitra Agen: ${agentName}`;
        document.getElementById('umAgentBalanceForm').reset();
        document.getElementById('umBalanceAgentId').value = agentId;
        bsBalanceModal.show();
    }

    document.getElementById('umBtnSubmitAgentBalance')?.addEventListener('click', async () => {
        const agentId = document.getElementById('umBalanceAgentId').value;
        const action = document.getElementById('umBalanceActionType').value;
        const amount = Number(document.getElementById('umBalanceAmount').value);
        const notes = document.getElementById('umBalanceNotes').value.trim();

        if (!amount || amount <= 0) {
            notify('warning', 'Masukkan nominal saldo yang valid (> 0)');
            return;
        }
        if (!notes) {
            notify('warning', 'Catatan transaksi saldo wajib diisi');
            return;
        }

        const btn = document.getElementById('umBtnSubmitAgentBalance');
        const prev = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner-border spinner-border-sm"></span> Memproses...`;
        try {
            const res = await fetch('/admin/agents/update-balance', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ agentId, action, amount, notes })
            });
            const json = await res.json();
            if (!res.ok || !json.success) throw new Error(json.message || 'Gagal memperbarui saldo agen');
            bsBalanceModal.hide();
            notify('success', json.message || 'Saldo agen berhasil diperbarui');
            await loadList();
        } catch (err) {
            notify('error', err.message);
        } finally {
            btn.disabled = false;
            btn.innerHTML = prev;
        }
    });

    async function openCashierHistoryModal(cashierId, cashierName) {
        document.getElementById('umCashierHistoryTitle').textContent = `Riwayat Pembayaran: ${cashierName}`;
        const body = document.getElementById('umCashierHistoryBody');
        body.innerHTML = `<div class="p-4 text-center text-muted"><span class="spinner-border spinner-border-sm text-primary me-2"></span>Memuat riwayat pembayaran...</div>`;
        bsCashierHistModal.show();
        try {
            const res = await fetch(`/admin/cashiers/api/payments?cashierId=${encodeURIComponent(cashierId)}`, {
                headers: { Accept: 'application/json' }
            });
            const json = await res.json();
            const list = json.payments || [];
            if (list.length === 0) {
                body.innerHTML = `<div class="p-5 text-center text-muted">Belum ada transaksi pembayaran yang dicatat oleh kasir ini.</div>`;
                return;
            }
            body.innerHTML = `
                <div class="um-table-wrap">
                    <table class="um-table">
                        <thead>
                            <tr>
                                <th>Tanggal</th>
                                <th>No. Invoice</th>
                                <th>Pelanggan</th>
                                <th>Metode</th>
                                <th class="text-end">Nominal</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${list.map(p => `
                                <tr>
                                    <td>${esc(formatDate(p.payment_date))}</td>
                                    <td class="fw-bold">${esc(p.invoice_number || '-')}</td>
                                    <td>${esc(p.customer_name || '-')}</td>
                                    <td><span class="um-badge um-status-active">${esc(p.payment_method || 'cash')}</span></td>
                                    <td class="text-end fw-bold">Rp ${Number(p.amount || 0).toLocaleString('id-ID')}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                </div>
            `;
        } catch (err) {
            body.innerHTML = `<div class="p-4 text-center text-danger">${esc(err.message)}</div>`;
        }
    }

    // ---------- Delegated Event Listeners ----------
    document.addEventListener('click', async (e) => {
        // Password visibility eye toggle
        const pwdBtn = e.target.closest('[data-toggle-pwd]');
        if (pwdBtn) {
            const input = document.getElementById(pwdBtn.getAttribute('data-toggle-pwd'));
            if (input) {
                input.type = input.type === 'password' ? 'text' : 'password';
                pwdBtn.innerHTML = `<i class="bi ${input.type === 'password' ? 'bi-eye' : 'bi-eye-slash'}"></i>`;
            }
            return;
        }

        if (e.target.closest('[data-um-empty-add]')) {
            openAddModal();
            return;
        }

        // Pagination button
        const pageBtn = e.target.closest('.um-page-btn[data-page]');
        if (pageBtn && !pageBtn.disabled) {
            state.page = Number(pageBtn.dataset.page) || 1;
            loadList();
            return;
        }

        // Role tab switch
        const tabBtn = e.target.closest('[data-role-tab]');
        if (tabBtn) {
            document.querySelectorAll('[data-role-tab]').forEach((b) => b.classList.remove('active'));
            tabBtn.classList.add('active');
            state.role = tabBtn.getAttribute('data-role-tab') || 'all';
            state.page = 1;
            loadList();
            return;
        }

        // Table action buttons
        const actBtn = e.target.closest('[data-action]');
        if (!actBtn || actBtn.disabled) return;
        const action = actBtn.dataset.action;
        const role = actBtn.dataset.role;
        const id = Number(actBtn.dataset.id);
        const name = actBtn.dataset.name || '';

        if (action === 'detail') {
            openDetailModal(role, id);
        } else if (action === 'edit') {
            openEditModal(role, id);
        } else if (action === 'reset-pwd') {
            openResetPasswordModal(role, id, name);
        } else if (action === 'agent-balance') {
            openAgentBalanceModal(id, name);
        } else if (action === 'cashier-history') {
            openCashierHistoryModal(id, name);
        } else if (action === 'revoke-tg') {
            const ok = await askConfirm({
                title: 'Putuskan Sesi Bot Telegram',
                subtitle: `Akun: ${name}`,
                message: 'Sesi aktif pada Bot Telegram akan segera dihentikan dan pengguna harus login ulang. Lanjutkan?',
                confirmText: 'Putuskan Sesi',
                variant: 'warning'
            });
            if (!ok) return;
            const res = await fetch(`/admin/users/api/telegram/${id}/revoke-session`, { method: 'POST', headers: { Accept: 'application/json' } });
            const json = await res.json();
            if (json.success) { notify('success', json.message); loadList(); }
            else notify('error', json.message || 'Gagal memutus sesi');
        } else if (action === 'toggle-status') {
            const targetStatus = actBtn.dataset.targetStatus;
            const isDeactivating = targetStatus !== 'active';
            const ok = await askConfirm({
                title: isDeactivating ? 'Nonaktifkan Akun Pengguna' : 'Aktifkan Akun Pengguna',
                subtitle: `${ROLE_META[role]?.label || role}: ${name}`,
                message: isDeactivating
                    ? `Akun "${name}" tidak akan dapat login ke sistem/bot selama berstatus Nonaktif. Lanjutkan?`
                    : `Aktifkan kembali akses login untuk akun "${name}"?`,
                confirmText: isDeactivating ? 'Ya, Nonaktifkan' : 'Ya, Aktifkan',
                variant: isDeactivating ? 'warning' : 'primary'
            });
            if (!ok) return;
            const res = await fetch(`/admin/users/api/${encodeURIComponent(role)}/${id}/status`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ status: targetStatus })
            });
            const json = await res.json();
            if (json.success) { notify('success', json.message); loadList(); }
            else notify('error', json.message || 'Gagal mengubah status akun');
        } else if (action === 'delete') {
            const ok = await askConfirm({
                title: 'Hapus Akun Pengguna',
                subtitle: `${ROLE_META[role]?.label || role}: ${name}`,
                message: `Apakah Anda yakin ingin menghapus permanen akun "${name}"? Jika akun memiliki histori keuangan/operasional, sistem akan menolak penghapusan demi keamanan audit.`,
                confirmText: 'Hapus Permanen',
                variant: 'danger'
            });
            if (!ok) return;
            const res = await fetch(`/admin/users/api/${encodeURIComponent(role)}/${id}`, {
                method: 'DELETE',
                headers: { Accept: 'application/json' }
            });
            const json = await res.json();
            if (json.success) {
                notify('success', json.message);
                loadList();
            } else if (json.canForceDelete) {
                const forceOk = await askConfirm({
                    title: 'Konfirmasi Hapus Paksa',
                    subtitle: `${ROLE_META[role]?.label || role}: ${name}`,
                    message: `${json.message}\n\nTindakan ini akan menghapus akun beserta saldo/mutasi terkait secara permanen dan tidak dapat dibatalkan.`,
                    confirmText: 'Ya, Hapus Paksa',
                    variant: 'danger'
                });
                if (!forceOk) return;
                const forceRes = await fetch(`/admin/users/api/${encodeURIComponent(role)}/${id}?force=1`, {
                    method: 'DELETE',
                    headers: { Accept: 'application/json' }
                });
                const forceJson = await forceRes.json();
                if (forceJson.success) { notify('success', forceJson.message); loadList(); }
                else notify('error', forceJson.message || 'Gagal menghapus paksa akun');
            } else {
                notify('error', json.message || 'Penghapusan ditolak oleh sistem');
            }
        }
    });

    // Header & Filter Controls
    document.getElementById('umBtnOpenAddModal')?.addEventListener('click', () => openAddModal());
    document.getElementById('umBtnRefreshList')?.addEventListener('click', () => loadList());
    document.getElementById('umBtnResetFilter')?.addEventListener('click', () => {
        state.search = '';
        state.status = 'all';
        state.page = 1;
        const sInput = document.getElementById('umSearchInput');
        const stSel = document.getElementById('umStatusFilter');
        if (sInput) sInput.value = '';
        if (stSel) stSel.value = 'all';
        loadList();
    });

    let searchTimer = null;
    document.getElementById('umSearchInput')?.addEventListener('input', (e) => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
            state.search = e.target.value.trim();
            state.page = 1;
            loadList();
        }, 280);
    });

    document.getElementById('umStatusFilter')?.addEventListener('change', (e) => {
        state.status = e.target.value;
        state.page = 1;
        loadList();
    });

    document.getElementById('umLimitSelect')?.addEventListener('change', (e) => {
        state.limit = Number(e.target.value) || 15;
        state.page = 1;
        loadList();
    });

    // ---------- Initial Bootstrap Render & Deep-Link Action Handler ----------
    if (bootstrapMeta.initialData && bootstrapMeta.initialData.users) {
        updateStatsUI(bootstrapMeta.initialData.stats);
        renderTableRows(bootstrapMeta.initialData.users);
        renderPagination(bootstrapMeta.initialData.pagination);
    } else {
        loadList();
    }

    const initAction = root.dataset.initialAction;
    const initTargetId = root.dataset.initialTargetId ? Number(root.dataset.initialTargetId) : null;
    if (initAction === 'add') {
        openAddModal(state.role);
    } else if (initAction === 'edit' && initTargetId && state.role !== 'all') {
        openEditModal(state.role, initTargetId);
    }
})();
