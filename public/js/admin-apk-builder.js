/**
 * MediaTech APK Builder — Frontend Controller
 * Enforces 1 PORTAL = 1 BUILD = 1 FILE APK with live background job polling.
 */
(function () {
    'use strict';

    const state = window.__APK_BUILDER_STATE__ || {};
    const BASE = state.basePath || '/admin/apk-builder';
    const isSuperAdmin = Boolean(state.actor && state.actor.isSuperAdmin);

    let overviewData = state.overview || { portals: [], recentAudits: [], environment: {} };
    let selectedPortal = state.initialPortal || 'customer';
    let currentDetail = state.initialDetail || null;
    let activeTab = 'general';
    let pollTimer = null;
    let iconCacheBust = Date.now();

    const PORTAL_ICONS = {
        customer: 'bi-person-heart',
        admin: 'bi-shield-check',
        collector: 'bi-wallet2'
    };

    function esc(val) {
        return String(val ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function toast(icon, title, text) {
        if (window.Swal) {
            Swal.fire({
                icon,
                title,
                text: text || undefined,
                timer: icon === 'success' ? 2400 : undefined,
                showConfirmButton: icon !== 'success'
            });
        } else {
            alert(`${title}${text ? '\n' + text : ''}`);
        }
    }

    async function apiJson(url, opts = {}) {
        const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
        if (opts.body && !(opts.body instanceof FormData) && typeof opts.body === 'object') {
            headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(opts.body);
        }
        const res = await fetch(url, Object.assign({}, opts, { headers, credentials: 'same-origin' }));
        const json = await res.json().catch(() => ({ success: false, message: `HTTP ${res.status}` }));
        if (!res.ok || json.success === false) {
            throw new Error(json.message || `Permintaan gagal (HTTP ${res.status})`);
        }
        return json;
    }

    function statusBadgeHtml(status) {
        const s = String(status || '');
        if (s === 'Completed') return '<span class="apkb-badge apkb-badge-ok"><i class="bi bi-check-circle-fill"></i> Completed</span>';
        if (s === 'Failed') return '<span class="apkb-badge apkb-badge-err"><i class="bi bi-x-circle-fill"></i> Failed</span>';
        if (['Queued', 'Preparing', 'Building', 'Signing'].includes(s)) {
            return `<span class="apkb-badge apkb-badge-info"><span class="spinner-border spinner-border-sm" style="width:11px;height:11px;"></span> ${esc(s)}</span>`;
        }
        return '<span class="apkb-badge apkb-badge-muted">Belum Pernah Build</span>';
    }

    function portalAvatarHtml(p) {
        if (p.has_custom_icon) {
            return `<img src="${BASE}/api/portals/${encodeURIComponent(p.portal_type)}/branding/icon?t=${iconCacheBust}" alt="${esc(p.app_name)}">`;
        }
        const ic = PORTAL_ICONS[p.portal_type] || 'bi-android2';
        return `<i class="bi ${ic}"></i>`;
    }

    // =========================================================================
    // RENDER 3 PORTAL CARDS
    // =========================================================================
    function renderPortalCards() {
        const grid = document.getElementById('portalCardsGrid');
        if (!grid) return;

        const portals = overviewData.portals || [];
        grid.innerHTML = portals.map((p) => {
            const isSel = p.portal_type === selectedPortal;
            const fbOk = p.firebase && p.firebase.configured && p.firebase.package_matches_app;
            const fbBadge = fbOk
                ? `<span class="apkb-badge apkb-badge-ok"><i class="bi bi-check-circle-fill"></i> ${esc(p.firebase.project_id)}</span>`
                : `<span class="apkb-badge apkb-badge-err"><i class="bi bi-exclamation-circle-fill"></i> Belum Valid</span>`;

            const lastJob = p.latest_job;
            const lastArtifact = p.latest_artifact;
            const canDownload = Boolean(lastArtifact && lastArtifact.file_available);
            const isRunning = Boolean(lastJob && ['Queued', 'Preparing', 'Building', 'Signing'].includes(lastJob.build_status));

            return `
                <div class="col-lg-4 col-md-6">
                    <div class="apkb-portal-card ${isSel ? 'selected' : ''}" data-card-portal="${esc(p.portal_type)}">
                        <div class="d-flex justify-content-between align-items-start gap-3 mb-3">
                            <div class="d-flex align-items-center gap-3 overflow-hidden">
                                <div class="apkb-app-icon" style="background:${esc(p.primary_color || '#0B5ED7')}">
                                    ${portalAvatarHtml(p)}
                                </div>
                                <div class="overflow-hidden">
                                    <div class="text-uppercase text-muted fw-bold" style="font-size:0.7rem;letter-spacing:0.04em;">${esc(p.portal_label)}</div>
                                    <h6 class="fw-bold mb-0 text-truncate">${esc(p.app_name)}</h6>
                                    <div class="apkb-mono text-muted text-truncate">${esc(p.package_name)}</div>
                                </div>
                            </div>
                            ${statusBadgeHtml(lastJob ? lastJob.build_status : null)}
                        </div>

                        <div class="apkb-meta-list mb-3 flex-grow-1">
                            <div class="apkb-meta-row">
                                <span class="text-muted">Firebase FCM</span>
                                ${fbBadge}
                            </div>
                            <div class="apkb-meta-row">
                                <span class="text-muted">Versi Konfigurasi</span>
                                <span class="fw-semibold apkb-mono">v${esc(p.version_name)} (Code ${esc(p.version_code)})</span>
                            </div>
                            <div class="apkb-meta-row">
                                <span class="text-muted">APK Signing</span>
                                ${p.signing && p.signing.configured
                                    ? `<span class="apkb-badge apkb-badge-ok"><i class="bi bi-key-fill"></i> Siap (${esc(p.signing.key_alias)})</span>`
                                    : `<span class="apkb-badge apkb-badge-warn">Belum Diatur</span>`}
                            </div>
                            <div class="apkb-meta-row">
                                <span class="text-muted">Build Terakhir</span>
                                <span class="fw-medium">${lastJob ? esc(lastJob.build_completed_at || lastJob.created_at) : '—'}</span>
                            </div>
                        </div>

                        <div class="d-flex flex-wrap gap-2 mt-auto">
                            <button type="button" class="btn ${isSel ? 'btn-dark' : 'btn-outline-dark'} btn-sm flex-grow-1" data-action="config" data-portal="${esc(p.portal_type)}">
                                <i class="bi bi-gear me-1"></i>Configuration
                            </button>
                            <button type="button" class="btn btn-primary btn-sm flex-grow-1" data-action="build" data-portal="${esc(p.portal_type)}" ${isRunning ? 'disabled' : ''}>
                                <i class="bi bi-hammer me-1"></i>${isRunning ? 'Building...' : 'Build APK'}
                            </button>
                            ${canDownload
                                ? `<a href="${BASE}/download/${encodeURIComponent(lastArtifact.id)}" class="btn btn-success btn-sm w-100">
                                       <i class="bi bi-download me-1"></i>Download APK (v${esc(lastArtifact.version_name)} • ${esc(lastArtifact.file_size_mb)} MB)
                                   </a>`
                                : `<button type="button" class="btn btn-outline-secondary btn-sm w-100" disabled>
                                       <i class="bi bi-download me-1"></i>Download APK (Belum Tersedia)
                                   </button>`
                            }
                        </div>
                    </div>
                </div>
            `;
        }).join('');
    }

    // =========================================================================
    // LOAD & RENDER SINGLE PORTAL DETAIL WORKSPACE
    // =========================================================================
    async function selectPortal(portalType, scrollIntoView = false) {
        selectedPortal = portalType;
        renderPortalCards();

        document.querySelectorAll('[data-select-portal]').forEach((btn) => {
            btn.classList.toggle('active', btn.getAttribute('data-select-portal') === selectedPortal);
        });

        try {
            const res = await apiJson(`${BASE}/api/portals/${encodeURIComponent(portalType)}`);
            currentDetail = res.detail;
            renderPortalWorkspace();
            if (scrollIntoView) {
                document.getElementById('portalDetailWorkspace')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
        } catch (err) {
            toast('error', 'Gagal memuat detail portal', err.message);
        }
    }

    function switchTab(tabName) {
        activeTab = tabName;
        document.querySelectorAll('[data-apkb-tab]').forEach((btn) => {
            btn.classList.toggle('active', btn.getAttribute('data-apkb-tab') === tabName);
        });
        document.querySelectorAll('.apkb-tab-pane').forEach((pane) => {
            pane.classList.toggle('active', pane.id === `apkbPane-${tabName}`);
        });
    }

    function renderPortalWorkspace() {
        if (!currentDetail || !currentDetail.config) return;
        const cfg = currentDetail.config;

        // Header
        const wsIcon = document.getElementById('wsPortalIcon');
        if (wsIcon) {
            wsIcon.style.background = cfg.primary_color || '#0B5ED7';
            wsIcon.innerHTML = portalAvatarHtml(cfg);
        }
        document.getElementById('wsPortalTitle').textContent = `${cfg.portal_label} — ${cfg.app_name}`;
        document.getElementById('wsPortalPackage').textContent = cfg.package_name;
        document.getElementById('btnHeaderBuildLabel').textContent = `Build ${cfg.portal_label}`;
        document.querySelectorAll('[data-select-portal]').forEach((btn) => {
            btn.classList.toggle('active', btn.getAttribute('data-select-portal') === cfg.portal_type);
        });

        // Tab 1: General
        document.getElementById('inpAppName').value = cfg.app_name || '';
        document.getElementById('inpPortalUrl').value = cfg.portal_url || '';
        const pkgInput = document.getElementById('inpPackageName');
        pkgInput.value = cfg.package_name || '';
        pkgInput.readOnly = true;
        pkgInput.classList.add('bg-light');
        document.getElementById('wrapConfirmPkgChange').classList.add('d-none');
        document.getElementById('chkConfirmPkgChange').checked = false;
        document.getElementById('inpVersionName').value = cfg.version_name || '1.0.0';
        document.getElementById('inpVersionCode').value = cfg.version_code || 1;
        document.getElementById('inpAppDescription').value = cfg.app_description || '';

        // Tab 2: Firebase
        const fb = cfg.firebase || {};
        document.getElementById('fbHistoryPortalLabel').textContent = cfg.portal_label;
        document.getElementById('firebaseSummaryBox').innerHTML = `
            <div class="apkb-meta-row">
                <span class="text-muted">Status Konfigurasi</span>
                ${fb.configured && fb.package_matches_app
                    ? '<span class="apkb-badge apkb-badge-ok"><i class="bi bi-check-circle-fill"></i> Valid &amp; Terisolasi</span>'
                    : '<span class="apkb-badge apkb-badge-err"><i class="bi bi-x-circle-fill"></i> Belum Valid</span>'}
            </div>
            <div class="apkb-meta-row">
                <span class="text-muted">Firebase Project ID</span>
                <span class="apkb-mono fw-semibold">${esc(fb.project_id || '—')}</span>
            </div>
            <div class="apkb-meta-row">
                <span class="text-muted">Project Number (Sender ID)</span>
                <span class="apkb-mono">${esc(fb.project_number || '—')}</span>
            </div>
            <div class="apkb-meta-row">
                <span class="text-muted">Mobile SDK App ID</span>
                <span class="apkb-mono text-truncate" style="max-width:230px;" title="${esc(fb.mobilesdk_app_id || '')}">${esc(fb.mobilesdk_app_id || '—')}</span>
            </div>
            <div class="apkb-meta-row">
                <span class="text-muted">Package di google-services.json</span>
                <span class="apkb-mono ${fb.package_matches_app ? 'text-success fw-semibold' : 'text-danger fw-bold'}">${esc(fb.package_name || '—')}</span>
            </div>
            <div class="apkb-meta-row">
                <span class="text-muted">Sinkron dgn Server FCM</span>
                ${fb.matches_backend_fcm
                    ? `<span class="apkb-badge apkb-badge-ok">Cocok (${esc(fb.backend_fcm_project_id || fb.project_id)})</span>`
                    : `<span class="apkb-badge apkb-badge-warn">Berbeda dgn Server (${esc(fb.backend_fcm_project_id || 'N/A')})</span>`}
            </div>
            <div class="apkb-meta-row">
                <span class="text-muted">Diperbarui Terakhir</span>
                <span>${esc(fb.updated_at || '—')}</span>
            </div>
        `;

        const fbHist = currentDetail.firebaseHistory || [];
        const fbTbody = document.getElementById('firebaseHistoryTbody');
        fbTbody.innerHTML = fbHist.length === 0
            ? '<tr><td colspan="6" class="text-center text-muted py-3">Belum ada riwayat unggahan Firebase untuk portal ini.</td></tr>'
            : fbHist.map((h) => `
                <tr>
                    <td class="small">${esc(h.created_at)}</td>
                    <td class="apkb-mono fw-semibold">${esc(h.firebase_project_id)}</td>
                    <td class="apkb-mono">${esc(h.firebase_project_number)}</td>
                    <td class="apkb-mono">${esc(h.package_name)}</td>
                    <td class="apkb-mono text-muted" title="${esc(h.file_sha256)}">${esc(String(h.file_sha256 || '').slice(0, 16))}…</td>
                    <td class="small">${esc(h.uploaded_by)}</td>
                </tr>
            `).join('');

        // Tab 3: Branding
        ['icon', 'logo', 'splash'].forEach((type) => {
            const box = document.getElementById(`previewBox-${type}`);
            if (!box) return;
            const hasFlag = cfg[`has_custom_${type}`];
            if (hasFlag) {
                box.innerHTML = `<img src="${BASE}/api/portals/${encodeURIComponent(cfg.portal_type)}/branding/${type}?t=${iconCacheBust}" alt="${type}">`;
            } else {
                box.innerHTML = `<div class="text-muted small"><i class="bi bi-image fs-4 d-block mb-1"></i>Default Template</div>`;
            }
        });
        document.getElementById('pickerPrimaryColor').value = cfg.primary_color || '#0B5ED7';
        document.getElementById('inpPrimaryColor').value = cfg.primary_color || '#0B5ED7';
        document.getElementById('pickerSplashBg').value = cfg.splash_bg_color || '#FFFFFF';
        document.getElementById('inpSplashBg').value = cfg.splash_bg_color || '#FFFFFF';

        // Tab 4: Android Configuration
        document.getElementById('inpMinSdk').value = cfg.min_sdk || 24;
        document.getElementById('inpTargetSdk').value = cfg.target_sdk || 36;
        document.getElementById('inpNotifChannelId').value = cfg.notification_channel_id || 'sibango_fcm_notifications';
        document.getElementById('inpNotifChannelName').value = cfg.notification_channel_name || 'MediaTech Push Notifications';
        const perms = cfg.permissions || {};
        document.getElementById('permPostNotif').checked = perms.post_notifications !== false;
        document.getElementById('permCamera').checked = perms.camera !== false;
        document.getElementById('permLocation').checked = perms.location !== false;
        document.getElementById('permMediaUpload').checked = perms.media_upload !== false;
        document.getElementById('permFileDownload').checked = perms.file_download !== false;
        document.getElementById('permRecordAudio').checked = Boolean(perms.record_audio);

        // Tab 5: Signing Configuration (Super Admin)
        if (isSuperAdmin) {
            const sg = cfg.signing || {};
            const sgBox = document.getElementById('signingSummaryBox');
            if (sgBox) {
                sgBox.innerHTML = `
                    <div class="apkb-meta-row">
                        <span class="text-muted">Status Keystore</span>
                        ${sg.configured
                            ? '<span class="apkb-badge apkb-badge-ok"><i class="bi bi-check-circle-fill"></i> Aktif &amp; Terenkripsi</span>'
                            : '<span class="apkb-badge apkb-badge-err">Belum Diatur</span>'}
                    </div>
                    <div class="apkb-meta-row">
                        <span class="text-muted">Mode Signing</span>
                        <span class="fw-semibold">${sg.mode === 'custom' ? 'Custom Production Keystore' : (sg.mode === 'preserved_legacy' ? 'Preserved Legacy Keystore (In-Place Upgrade)' : 'Unconfigured')}</span>
                    </div>
                    <div class="apkb-meta-row">
                        <span class="text-muted">Key Alias</span>
                        <span class="apkb-mono fw-semibold">${esc(sg.key_alias || '—')}</span>
                    </div>
                    <div class="apkb-meta-row">
                        <span class="text-muted">Cert SHA-256</span>
                        <span class="apkb-mono text-muted" title="${esc(sg.cert_sha256 || '')}">${sg.cert_sha256 ? esc(sg.cert_sha256.slice(0, 20)) + '…' : '—'}</span>
                    </div>
                    <div class="apkb-meta-row">
                        <span class="text-muted">Diperbarui</span>
                        <span>${esc(sg.updated_at || '—')}</span>
                    </div>
                    ${sg.upgrade_warning ? `<div class="alert alert-warning py-2 px-3 mt-2 mb-0 small"><i class="bi bi-exclamation-triangle-fill me-1"></i>${esc(sg.upgrade_warning)}</div>` : ''}
                `;
            }
            const aliasInput = document.getElementById('inpKeyAlias');
            if (aliasInput) aliasInput.value = sg.key_alias || '';
            const sp = document.getElementById('inpStorePassword');
            const kp = document.getElementById('inpKeyPassword');
            if (sp) sp.value = '';
            if (kp) kp.value = '';
        }

        // Tab 6: Build History
        document.getElementById('historyPortalLabel').textContent = cfg.portal_label;
        const jobs = currentDetail.buildHistory || [];
        const histTbody = document.getElementById('buildHistoryTbody');
        histTbody.innerHTML = jobs.length === 0
            ? '<tr><td colspan="7" class="text-center text-muted py-4">Belum ada riwayat build APK untuk portal ini. Klik tombol <strong>Build APK</strong> untuk memulai.</td></tr>'
            : jobs.map((j) => {
                const art = j.artifact;
                return `
                    <tr>
                        <td class="apkb-mono fw-semibold">${esc(j.build_id)}</td>
                        <td class="apkb-mono">v${esc(j.version_name)} <span class="text-muted">(Code ${esc(j.version_code)})</span></td>
                        <td>${statusBadgeHtml(j.build_status)}</td>
                        <td class="small">
                            <div>${esc(j.build_completed_at || j.created_at)}</div>
                            ${j.duration ? `<div class="text-muted">Durasi: ${esc(j.duration)} detik</div>` : ''}
                        </td>
                        <td class="small">
                            ${art
                                ? `<div class="fw-semibold">${esc(art.file_size_mb)} MB</div>
                                   <div class="apkb-mono text-muted" title="SHA-256: ${esc(art.checksum)}">SHA256: ${esc(String(art.checksum || '').slice(0, 16))}…</div>`
                                : (j.error_summary ? `<span class="text-danger small">${esc(j.error_summary)}</span>` : '<span class="text-muted">—</span>')}
                        </td>
                        <td class="small">${esc(j.created_by)}</td>
                        <td class="text-end">
                            <div class="d-inline-flex gap-1">
                                <button type="button" class="btn btn-outline-secondary btn-sm" data-view-log="${esc(j.build_id)}">
                                    <i class="bi bi-terminal"></i> Log
                                </button>
                                ${art && art.file_available
                                    ? `<a href="${BASE}/download/${encodeURIComponent(art.id)}" class="btn btn-success btn-sm">
                                           <i class="bi bi-download"></i> APK
                                       </a>`
                                    : ''}
                            </div>
                        </td>
                    </tr>
                `;
            }).join('');

        // Check if latest job is currently running -> auto-poll!
        const latest = jobs[0];
        if (latest && ['Queued', 'Preparing', 'Building', 'Signing'].includes(latest.build_status)) {
            startPollingJob(latest.build_id);
        }
    }

    // =========================================================================
    // LIVE BACKGROUND BUILD POLLING
    // =========================================================================
    function updateLiveBanner(job) {
        const banner = document.getElementById('liveBuildBanner');
        if (!banner || !job) return;
        banner.classList.remove('d-none');

        const isRunning = ['Queued', 'Preparing', 'Building', 'Signing'].includes(job.build_status);
        document.getElementById('liveBuildSpinner').classList.toggle('d-none', !isRunning);
        document.getElementById('liveBuildHeading').textContent = isRunning
            ? `Membangun ${job.portal_label} (v${job.version_name}) — ${job.build_status}`
            : (job.build_status === 'Completed'
                ? `Build ${job.portal_label} Selesai (${job.duration || 0} detik)`
                : `Build ${job.portal_label} Gagal`);
        document.getElementById('liveBuildJobId').textContent = job.build_id;
        document.getElementById('liveBuildTimer').textContent = job.duration ? `Durasi: ${job.duration} detik` : '';

        const dlBtn = document.getElementById('liveBuildDownloadBtn');
        if (job.build_status === 'Completed' && job.artifact && job.artifact.file_available) {
            dlBtn.href = `${BASE}/download/${encodeURIComponent(job.artifact.id)}`;
            dlBtn.innerHTML = `<i class="bi bi-download me-1"></i>Download ${esc(job.artifact.file_name)} (${esc(job.artifact.file_size_mb)} MB)`;
            dlBtn.classList.remove('d-none');
        } else {
            dlBtn.classList.add('d-none');
        }

        const stages = ['Queued', 'Preparing', 'Building', 'Signing', 'Completed'];
        const curIdx = stages.indexOf(job.build_status);
        document.querySelectorAll('#liveBuildStepTrack .apkb-step-item').forEach((el) => {
            const st = el.getAttribute('data-stage');
            const idx = stages.indexOf(st);
            el.classList.remove('done', 'current', 'failed');
            if (job.build_status === 'Failed') {
                if (idx === 0 || idx === 1) el.classList.add('done');
                else if (idx === 2) el.classList.add('failed');
            } else if (job.build_status === 'Completed') {
                el.classList.add('done');
            } else if (curIdx >= 0) {
                if (idx < curIdx) el.classList.add('done');
                else if (idx === curIdx) el.classList.add('current');
            }
        });

        const pre = document.getElementById('liveBuildLogPre');
        pre.textContent = job.log_summary || 'Menunggu output Gradle...';
        pre.scrollTop = pre.scrollHeight;
    }

    function stopPolling() {
        if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
    }

    function startPollingJob(buildId) {
        stopPolling();
        const tick = async () => {
            try {
                const res = await apiJson(`${BASE}/api/jobs/${encodeURIComponent(buildId)}`);
                const job = res.job;
                if (!job) return;
                updateLiveBanner(job);
                if (job.build_status === 'Completed' || job.build_status === 'Failed') {
                    stopPolling();
                    await refreshOverviewAndCurrentPortal();
                    if (job.build_status === 'Completed') {
                        toast('success', 'Build APK Selesai!', `File APK ${job.portal_label} v${job.version_name} siap diunduh.`);
                    } else {
                        toast('error', 'Build APK Gagal', job.error_summary || 'Periksa log build untuk detail kesalahan.');
                    }
                }
            } catch (_) {}
        };
        tick();
        pollTimer = setInterval(tick, 2200);
    }

    async function refreshOverviewAndCurrentPortal() {
        const ov = await apiJson(`${BASE}/api/overview`);
        overviewData = ov;
        renderPortalCards();
        const dt = await apiJson(`${BASE}/api/portals/${encodeURIComponent(selectedPortal)}`);
        currentDetail = dt.detail;
        renderPortalWorkspace();
    }

    // =========================================================================
    // OPEN PRE-BUILD CONFIRMATION MODAL (SINGLE PORTAL ONLY)
    // =========================================================================
    function openBuildModal(portalType) {
        const p = (overviewData.portals || []).find((x) => x.portal_type === portalType);
        if (!p) return;

        document.getElementById('mdlBuildPortalType').value = p.portal_type;
        document.getElementById('mdlBuildPortalLabel').textContent = p.portal_label;
        document.getElementById('mdlBuildOnlyLabel').textContent = p.portal_label;
        document.getElementById('mdlVersionName').value = p.version_name || '1.0.1';
        document.getElementById('mdlVersionCode').value = Number(p.version_code || 1);

        document.getElementById('mdlBuildSummary').innerHTML = `
            <div class="apkb-meta-row"><span class="text-muted">Nama Aplikasi</span><span class="fw-bold">${esc(p.app_name)}</span></div>
            <div class="apkb-meta-row"><span class="text-muted">Package Name</span><span class="apkb-mono">${esc(p.package_name)}</span></div>
            <div class="apkb-meta-row"><span class="text-muted">Portal URL</span><span class="apkb-mono text-truncate" style="max-width:240px;">${esc(p.portal_url)}</span></div>
            <div class="apkb-meta-row"><span class="text-muted">Firebase Project</span><span class="apkb-mono fw-semibold">${esc(p.firebase?.project_id || 'Belum Valid')}</span></div>
            <div class="apkb-meta-row"><span class="text-muted">Keystore Alias</span><span class="apkb-mono">${esc(p.signing?.key_alias || 'Belum Diatur')}</span></div>
        `;

        const modalEl = document.getElementById('startBuildModal');
        bootstrap.Modal.getOrCreateInstance(modalEl).show();
    }

    // =========================================================================
    // EVENT LISTENERS
    // =========================================================================
    document.addEventListener('DOMContentLoaded', async () => {
        renderPortalCards();
        if (!currentDetail) {
            await selectPortal(selectedPortal, false);
        } else {
            renderPortalWorkspace();
        }

        // Delegated clicks on 3 portal cards
        document.getElementById('portalCardsGrid')?.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-action]');
            if (!btn) return;
            const action = btn.getAttribute('data-action');
            const portal = btn.getAttribute('data-portal');
            if (action === 'config') {
                selectPortal(portal, true);
            } else if (action === 'build') {
                selectPortal(portal, false).then(() => openBuildModal(portal));
            }
        });

        // Portal switcher pills inside workspace
        document.querySelectorAll('[data-select-portal]').forEach((btn) => {
            btn.addEventListener('click', () => selectPortal(btn.getAttribute('data-select-portal'), false));
        });

        // Header Build button
        document.getElementById('btnHeaderBuildPortal')?.addEventListener('click', () => {
            openBuildModal(selectedPortal);
        });

        // 6 Tab buttons
        document.querySelectorAll('[data-apkb-tab]').forEach((btn) => {
            btn.addEventListener('click', () => switchTab(btn.getAttribute('data-apkb-tab')));
        });

        // Refresh buttons
        document.getElementById('btnRefreshOverview')?.addEventListener('click', () => {
            refreshOverviewAndCurrentPortal().then(() => toast('success', 'Status diperbarui'));
        });
        document.getElementById('btnRefreshPortalHistory')?.addEventListener('click', () => {
            refreshOverviewAndCurrentPortal();
        });

        // Package ID unlock toggle
        document.getElementById('btnTogglePkgEdit')?.addEventListener('click', () => {
            const inp = document.getElementById('inpPackageName');
            const wrap = document.getElementById('wrapConfirmPkgChange');
            inp.readOnly = !inp.readOnly;
            inp.classList.toggle('bg-light', inp.readOnly);
            wrap.classList.toggle('d-none', inp.readOnly);
        });

        // Color picker <-> hex input sync
        const syncColorPair = (pickerId, inputId) => {
            const picker = document.getElementById(pickerId);
            const inp = document.getElementById(inputId);
            if (!picker || !inp) return;
            picker.addEventListener('input', () => { inp.value = picker.value.toUpperCase(); });
            inp.addEventListener('input', () => {
                if (/^#[0-9a-fA-F]{6}$/.test(inp.value)) picker.value = inp.value;
            });
        };
        syncColorPair('pickerPrimaryColor', 'inpPrimaryColor');
        syncColorPair('pickerSplashBg', 'inpSplashBg');

        // Form 1: General Config
        document.getElementById('formGeneralConfig')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const payload = {
                    app_name: document.getElementById('inpAppName').value.trim(),
                    portal_url: document.getElementById('inpPortalUrl').value.trim(),
                    package_name: document.getElementById('inpPackageName').value.trim(),
                    confirm_package_change: document.getElementById('chkConfirmPkgChange').checked,
                    version_name: document.getElementById('inpVersionName').value.trim(),
                    version_code: Number(document.getElementById('inpVersionCode').value),
                    app_description: document.getElementById('inpAppDescription').value.trim()
                };
                const res = await apiJson(`${BASE}/api/portals/${encodeURIComponent(selectedPortal)}/config`, {
                    method: 'POST',
                    body: payload
                });
                currentDetail = res.detail;
                await refreshOverviewAndCurrentPortal();
                toast('success', 'Berhasil', res.message);
            } catch (err) {
                toast('error', 'Gagal menyimpan konfigurasi', err.message);
            }
        });

        // Form 2: Upload google-services.json
        document.getElementById('formUploadFirebase')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const fileInput = document.getElementById('inpFirebaseFile');
            if (!fileInput.files || !fileInput.files[0]) {
                return toast('warning', 'Pilih file google-services.json terlebih dahulu');
            }
            try {
                const fd = new FormData();
                fd.append('firebase_file', fileInput.files[0]);
                const res = await apiJson(`${BASE}/api/portals/${encodeURIComponent(selectedPortal)}/firebase`, {
                    method: 'POST',
                    body: fd
                });
                fileInput.value = '';
                await refreshOverviewAndCurrentPortal();
                if (res.warning) {
                    toast('warning', 'Tersimpan dengan Catatan', res.warning);
                } else {
                    toast('success', 'Firebase Tervalidasi', res.message);
                }
            } catch (err) {
                toast('error', 'Validasi Firebase Ditolak', err.message);
            }
        });

        // Branding image upload buttons
        document.querySelectorAll('[data-upload-branding]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const assetType = btn.getAttribute('data-upload-branding');
                const fileInput = document.getElementById(`fileBranding-${assetType}`);
                if (!fileInput || !fileInput.files || !fileInput.files[0]) {
                    return toast('warning', 'Pilih file gambar terlebih dahulu');
                }
                try {
                    const fd = new FormData();
                    fd.append('image_file', fileInput.files[0]);
                    const res = await apiJson(`${BASE}/api/portals/${encodeURIComponent(selectedPortal)}/branding/${assetType}`, {
                        method: 'POST',
                        body: fd
                    });
                    fileInput.value = '';
                    iconCacheBust = Date.now();
                    await refreshOverviewAndCurrentPortal();
                    toast('success', 'Aset Branding Diperbarui', res.message);
                } catch (err) {
                    toast('error', 'Gagal mengunggah gambar', err.message);
                }
            });
        });

        // Form 3: Branding Colors
        document.getElementById('formBrandingColors')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await apiJson(`${BASE}/api/portals/${encodeURIComponent(selectedPortal)}/config`, {
                    method: 'POST',
                    body: {
                        primary_color: document.getElementById('inpPrimaryColor').value.trim(),
                        splash_bg_color: document.getElementById('inpSplashBg').value.trim()
                    }
                });
                await refreshOverviewAndCurrentPortal();
                toast('success', 'Warna tema disimpan', res.message);
            } catch (err) {
                toast('error', 'Gagal menyimpan warna', err.message);
            }
        });

        // Form 4: Android Config
        document.getElementById('formAndroidConfig')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const payload = {
                    min_sdk: Number(document.getElementById('inpMinSdk').value),
                    target_sdk: Number(document.getElementById('inpTargetSdk').value),
                    notification_channel_id: document.getElementById('inpNotifChannelId').value.trim(),
                    notification_channel_name: document.getElementById('inpNotifChannelName').value.trim(),
                    permissions: {
                        post_notifications: document.getElementById('permPostNotif').checked,
                        camera: document.getElementById('permCamera').checked,
                        location: document.getElementById('permLocation').checked,
                        media_upload: document.getElementById('permMediaUpload').checked,
                        file_download: document.getElementById('permFileDownload').checked,
                        record_audio: document.getElementById('permRecordAudio').checked
                    }
                };
                const res = await apiJson(`${BASE}/api/portals/${encodeURIComponent(selectedPortal)}/config`, {
                    method: 'POST',
                    body: payload
                });
                await refreshOverviewAndCurrentPortal();
                toast('success', 'Konfigurasi Android disimpan', res.message);
            } catch (err) {
                toast('error', 'Gagal menyimpan konfigurasi Android', err.message);
            }
        });

        // Form 5: Signing Keystore (Super Admin)
        document.getElementById('formSigningConfig')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const fd = new FormData();
                const ksFile = document.getElementById('inpKeystoreFile');
                if (ksFile && ksFile.files && ksFile.files[0]) {
                    fd.append('keystore_file', ksFile.files[0]);
                }
                fd.append('key_alias', document.getElementById('inpKeyAlias').value.trim());
                fd.append('store_password', document.getElementById('inpStorePassword').value);
                fd.append('key_password', document.getElementById('inpKeyPassword').value);

                const res = await apiJson(`${BASE}/api/portals/${encodeURIComponent(selectedPortal)}/signing`, {
                    method: 'POST',
                    body: fd
                });
                if (ksFile) ksFile.value = '';
                await refreshOverviewAndCurrentPortal();
                toast('success', 'Keystore Terverifikasi', res.message);
            } catch (err) {
                toast('error', 'Validasi Keystore Gagal', err.message);
            }
        });

        // Confirm & Trigger Single-Portal Build
        document.getElementById('formConfirmBuild')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const portal = document.getElementById('mdlBuildPortalType').value;
            const btn = document.getElementById('btnSubmitStartBuild');
            btn.disabled = true;
            try {
                const res = await apiJson(`${BASE}/api/portals/${encodeURIComponent(portal)}/build`, {
                    method: 'POST',
                    body: {
                        version_name: document.getElementById('mdlVersionName').value.trim(),
                        version_code: Number(document.getElementById('mdlVersionCode').value)
                    }
                });
                bootstrap.Modal.getInstance(document.getElementById('startBuildModal'))?.hide();
                selectedPortal = portal;
                await refreshOverviewAndCurrentPortal();
                switchTab('history');
                document.getElementById('portalDetailWorkspace')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                if (res.job && res.job.buildId) {
                    startPollingJob(res.job.buildId);
                }
            } catch (err) {
                toast('error', 'Tidak Dapat Memulai Build', err.message);
            } finally {
                btn.disabled = false;
            }
        });

        // View Build Job Log Modal
        document.getElementById('buildHistoryTbody')?.addEventListener('click', async (e) => {
            const btn = e.target.closest('[data-view-log]');
            if (!btn) return;
            const buildId = btn.getAttribute('data-view-log');
            try {
                const res = await apiJson(`${BASE}/api/jobs/${encodeURIComponent(buildId)}`);
                const j = res.job;
                document.getElementById('jobLogModalTitle').textContent = `Log Build — ${j.build_id}`;
                document.getElementById('jobLogModalMeta').innerHTML = `
                    <span class="me-3"><strong>Portal:</strong> ${esc(j.portal_label)}</span>
                    <span class="me-3"><strong>Versi:</strong> v${esc(j.version_name)} (Code ${esc(j.version_code)})</span>
                    <span><strong>Status:</strong> ${statusBadgeHtml(j.build_status)}</span>
                `;
                document.getElementById('jobLogModalPre').textContent = j.log_summary || 'Log kosong.';
                bootstrap.Modal.getOrCreateInstance(document.getElementById('jobLogModal')).show();
            } catch (err) {
                toast('error', 'Gagal memuat log', err.message);
            }
        });

        // Open Audit Trail Modal
        document.getElementById('btnOpenAuditModal')?.addEventListener('click', async () => {
            try {
                const res = await apiJson(`${BASE}/api/overview`);
                overviewData = res;
                const audits = res.recentAudits || [];
                document.getElementById('apkAuditTbody').innerHTML = audits.length === 0
                    ? '<tr><td colspan="5" class="text-center text-muted py-4">Belum ada log aktivitas APK Builder.</td></tr>'
                    : audits.map((a) => `
                        <tr>
                            <td class="ps-3 small text-nowrap">${esc(a.created_at)}</td>
                            <td class="small fw-semibold">${esc(a.actor_name)}</td>
                            <td><span class="apkb-badge apkb-badge-muted apkb-mono">${esc(a.action)}</span></td>
                            <td class="small text-uppercase">${esc(a.portal_type || '—')}</td>
                            <td class="pe-3 small">${esc(a.description)}</td>
                        </tr>
                    `).join('');
                bootstrap.Modal.getOrCreateInstance(document.getElementById('apkAuditModal')).show();
            } catch (err) {
                toast('error', 'Gagal memuat audit log', err.message);
            }
        });
    });
})();
