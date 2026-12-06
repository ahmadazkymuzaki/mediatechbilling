/**
 * MediaTech Billing — Frontend Controller for System Management -> Backup & Restore
 */
(function () {
    'use strict';

    const state = window.__BACKUP_DR_STATE__ || {};
    const BASE = state.basePath || '/admin/backup-restore';
    const canRestore = Boolean(state.actor && state.actor.canRestore);

    let data = Object.assign({}, state.overview || {}, { scheduleSummary: state.scheduleSummary || {} });
    let currentPreview = null;
    let pollTimer = null;

    function esc(v) {
        return String(v ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function fmtBytes(bytes) {
        const n = Number(bytes || 0);
        if (n <= 0) return '0 B';
        if (n < 1024) return `${n} B`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
        if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
        return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    }

    function notify(icon, title, text) {
        if (window.Swal) {
            Swal.fire({ icon, title, text: text || undefined });
        } else {
            alert(`${title}${text ? '\n' + text : ''}`);
        }
    }

    async function api(url, opts = {}) {
        const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
        if (opts.body && typeof opts.body === 'object') {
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

    function statusBadge(st) {
        const s = String(st || '');
        if (s === 'Completed' || s === 'Applied_Production' || s === 'Staged_Verified') {
            return `<span class="bdr-badge bdr-badge-ok"><i class="bi bi-check-circle-fill"></i> ${esc(s)}</span>`;
        }
        if (s === 'Failed') {
            return '<span class="bdr-badge bdr-badge-err"><i class="bi bi-x-circle-fill"></i> Failed</span>';
        }
        if (['Queued', 'Preparing', 'Running', 'Compressing', 'Uploading', 'Verifying', 'Downloading', 'Validating', 'Staging'].includes(s)) {
            return `<span class="bdr-badge bdr-badge-info"><span class="spinner-border spinner-border-sm" style="width:10px;height:10px;"></span> ${esc(s)}</span>`;
        }
        return `<span class="bdr-badge bdr-badge-muted">${esc(s || 'Belum Pernah')}</span>`;
    }

    function renderAll() {
        const drv = data.drive || {};
        const met = data.metrics || {};
        const cfg = data.config || {};
        const sch = data.scheduleSummary || {};

        // Header Drive Badge
        const hdrBadge = document.getElementById('hdrDriveBadge');
        if (drv.connectionStatus === 'connected') {
            hdrBadge.className = 'bdr-badge bdr-badge-ok';
            hdrBadge.innerHTML = `<i class="bi bi-cloud-check-fill"></i> Google Drive Terhubung (${esc(drv.driveEmail || drv.driveAccount)})`;
        } else if (drv.configured) {
            hdrBadge.className = 'bdr-badge bdr-badge-warn';
            hdrBadge.innerHTML = '<i class="bi bi-exclamation-circle-fill"></i> Drive Dikonfigurasi (Perlu Verifikasi)';
        } else {
            hdrBadge.className = 'bdr-badge bdr-badge-err';
            hdrBadge.innerHTML = '<i class="bi bi-cloud-slash-fill"></i> Google Drive Belum Terhubung';
        }

        // Overview KPIs
        const lastOk = met.lastSuccessfulBackup;
        document.getElementById('kpiLastSuccessTime').textContent = lastOk ? (lastOk.completed_at || lastOk.created_at) : 'Belum Ada';
        document.getElementById('kpiLastSuccessId').textContent = lastOk ? `${lastOk.backup_id} (${lastOk.backup_type})` : 'Jalankan backup pertama';
        document.getElementById('kpiLastStatusBadge').outerHTML = `<span id="kpiLastStatusBadge">${statusBadge(met.lastJobStatus)}</span>`;
        document.getElementById('kpiSuccessRate').textContent = `${met.successRate ?? 100}%`;
        document.getElementById('kpiRunsSummary').textContent = `${met.totalRuns || 0} job (${met.failedRuns || 0} gagal)`;
        document.getElementById('kpiTotalDbCount').textContent = String(met.totalDatabaseBackups || 0);
        document.getElementById('kpiTotalFilesCount').textContent = String(met.totalCustomerFilesBackedUp || 0);
        document.getElementById('kpiTotalSize').textContent = fmtBytes(met.totalBackupSizeBytes || 0);
        document.getElementById('kpiDriveAccount').textContent = drv.driveEmail || drv.driveAccount || 'Belum Terhubung';
        document.getElementById('kpiNextSchedule').textContent = sch.nextScheduledRun
            ? `Berikutnya: ${sch.nextScheduledRun}`
            : 'Scheduler otomatis nonaktif';

        // Backup History Table
        const hist = data.history || [];
        document.getElementById('backupHistoryTbody').innerHTML = hist.length === 0
            ? '<tr><td colspan="8" class="text-center text-muted py-4">Belum ada riwayat backup.</td></tr>'
            : hist.map((j) => `
                <tr>
                    <td class="bdr-mono fw-semibold">${esc(j.backup_id)}</td>
                    <td class="small">${esc(j.completed_at || j.created_at)}</td>
                    <td class="small">
                        <span class="fw-semibold">${esc(j.backup_type)}</span>
                        <span class="text-muted">(${esc(j.backup_mode)} • ${esc(j.tier)})</span>
                    </td>
                    <td class="small bdr-mono">${Number(j.total_files || 0)} (${Number(j.uploaded_files || 0)} baru / ${Number(j.skipped_files || 0)} skip)</td>
                    <td class="small">${fmtBytes(j.total_size)}</td>
                    <td class="small">${j.duration ? `${esc(j.duration)} dtk` : '—'}</td>
                    <td>
                        ${statusBadge(j.status)}
                        ${j.error_message ? `<div class="text-danger small mt-1">${esc(j.error_message)}</div>` : ''}
                    </td>
                    <td class="text-end">
                        ${j.status === 'Completed'
                            ? `<button type="button" class="btn btn-sm ${j.is_pinned ? 'btn-warning' : 'btn-outline-secondary'}" data-pin-backup="${esc(j.backup_id)}" data-pinned="${j.is_pinned ? '1' : '0'}" title="Kecualikan dari penghapusan retensi">
                                   <i class="bi ${j.is_pinned ? 'bi-pin-angle-fill' : 'bi-pin-angle'}"></i> ${j.is_pinned ? 'Pinned' : 'Pin'}
                               </button>`
                            : '—'}
                    </td>
                </tr>
            `).join('');

        // Google Drive Summary Box
        const quotaPct = drv.quotaTotal > 0 ? Math.min(100, Math.round((drv.quotaUsed / drv.quotaTotal) * 100)) : 0;
        document.getElementById('driveDetailSummary').innerHTML = `
            <div class="d-flex justify-content-between py-1 border-bottom small"><span class="text-muted">Status</span><strong>${esc(drv.connectionStatus)}</strong></div>
            <div class="d-flex justify-content-between py-1 border-bottom small"><span class="text-muted">Metode Autentikasi</span><span class="bdr-mono">${esc(drv.authMode)}</span></div>
            <div class="d-flex justify-content-between py-1 border-bottom small"><span class="text-muted">Akun Terhubung</span><span>${esc(drv.driveEmail || drv.driveAccount || '—')}</span></div>
            <div class="d-flex justify-content-between py-1 border-bottom small"><span class="text-muted">Root Folder</span><span class="bdr-mono text-truncate" style="max-width:200px;" title="${esc(drv.rootFolderId || '')}">${esc(drv.rootFolderName || '—')}</span></div>
            <div class="d-flex justify-content-between py-1 small"><span class="text-muted">Kapasitas Drive</span><span>${drv.quotaTotal > 0 ? `${fmtBytes(drv.quotaUsed)} / ${fmtBytes(drv.quotaTotal)} (${quotaPct}%)` : '—'}</span></div>
        `;
        if (drv.rootFolderId) {
            document.getElementById('inpOauthFolderId').value = drv.rootFolderId;
            document.getElementById('inpSaFolderId').value = drv.rootFolderId;
        }

        // Config Form
        document.getElementById('cfgDbCron').value = cfg.dbCron || '0 2 * * *';
        document.getElementById('cfgFilesCron').value = cfg.filesCron || '30 2 * * *';
        document.getElementById('cfgWeeklyCron').value = cfg.weeklyCron || '0 3 * * 0';
        document.getElementById('cfgMonthlyCron').value = cfg.monthlyCron || '30 3 1 * *';
        document.getElementById('cfgRetDaily').value = cfg.retention?.dailyKeep || 7;
        document.getElementById('cfgRetWeekly').value = cfg.retention?.weeklyKeep || 4;
        document.getElementById('cfgRetMonthly').value = cfg.retention?.monthlyKeep || 12;
        document.getElementById('cfgDefaultMode').value = cfg.defaultMode || 'incremental';
        document.getElementById('cfgEncryptDb').checked = cfg.encryptDatabase !== false;
        document.getElementById('cfgEncryptFiles').checked = Boolean(cfg.encryptCustomerFiles);
        document.getElementById('cfgAutoEnabled').checked = cfg.autoEnabled !== false;
        document.getElementById('cfgNotifySuccess').checked = cfg.notifyOnSuccess !== false;
        document.getElementById('cfgNotifyFailure').checked = cfg.notifyOnFailure !== false;
        document.getElementById('cfgNotifyTelegram').checked = cfg.notifyTelegram !== false;

        const encBadge = document.getElementById('badgeEncKeyStatus');
        if (cfg.hasEncryptionKey) {
            encBadge.className = 'bdr-badge bdr-badge-ok';
            encBadge.textContent = `Key Aktif (${cfg.encryptionKeySource === 'env' ? 'ENV' : 'Encrypted Store'})`;
        } else {
            encBadge.className = 'bdr-badge bdr-badge-warn';
            encBadge.textContent = 'Key Belum Diatur';
        }

        document.getElementById('monitoredDirsList').innerHTML = (cfg.monitoredSources || []).map((s) => `
            <span class="bdr-badge ${s.exists ? 'bdr-badge-ok' : 'bdr-badge-muted'} bdr-mono">
                <i class="bi ${s.exists ? 'bi-folder-check' : 'bi-folder'}"></i> ${esc(s.relDir)} → ${esc(s.category)}
            </span>
        `).join('');

        // Recovery History & Audit Logs
        const recs = data.recoveryHistory || [];
        document.getElementById('recoveryHistoryTbody').innerHTML = recs.length === 0
            ? '<tr><td colspan="8" class="text-center text-muted py-3">Belum ada riwayat recovery.</td></tr>'
            : recs.map((r) => `
                <tr>
                    <td class="bdr-mono fw-semibold">${esc(r.recovery_id)}</td>
                    <td class="bdr-mono small">${esc(r.backup_id)}</td>
                    <td class="small">${esc(r.completed_at || r.created_at)}</td>
                    <td class="small">${esc(r.recovery_type)}</td>
                    <td class="small bdr-mono">${Number(r.files_verified || 0)} / ${Number(r.files_total || 0)}</td>
                    <td>
                        ${statusBadge(r.status)}
                        ${r.error_message ? `<div class="text-danger small">${esc(r.error_message)}</div>` : ''}
                    </td>
                    <td class="small">${esc(r.created_by)}</td>
                    <td class="text-end">
                        ${canRestore && r.status === 'Staged_Verified'
                            ? `<button type="button" class="btn btn-outline-danger btn-sm" data-promote-rec="${esc(r.recovery_id)}">
                                   <i class="bi bi-box-arrow-in-down-right"></i> Promote Produksi
                               </button>`
                            : '<span class="text-muted small">—</span>'}
                    </td>
                </tr>
            `).join('');

        const audits = data.auditLogs || [];
        document.getElementById('backupAuditTbody').innerHTML = audits.length === 0
            ? '<tr><td colspan="5" class="text-center text-muted py-3">Belum ada log audit.</td></tr>'
            : audits.map((a) => `
                <tr>
                    <td class="small text-nowrap">${esc(a.created_at)}</td>
                    <td class="small fw-semibold">${esc(a.actor_name)}</td>
                    <td><span class="bdr-badge bdr-badge-muted bdr-mono">${esc(a.action)}</span></td>
                    <td class="small bdr-mono">${esc(a.backup_id || a.recovery_id || '—')}</td>
                    <td class="small">${esc(a.description)}</td>
                </tr>
            `).join('');

        // Auto-poll if latest job is currently running
        const latest = met.lastJob;
        if (latest && ['Queued', 'Preparing', 'Running', 'Compressing', 'Uploading', 'Verifying'].includes(latest.status)) {
            startJobPolling(latest.backup_id);
        }
    }

    async function refreshOverview() {
        const res = await api(`${BASE}/api/overview`);
        data = res;
        renderAll();
    }

    function startJobPolling(backupId) {
        if (pollTimer) clearInterval(pollTimer);
        const banner = document.getElementById('liveBackupBanner');
        banner.classList.remove('d-none');

        const tick = async () => {
            try {
                const res = await api(`${BASE}/api/jobs/${encodeURIComponent(backupId)}`);
                const j = res.job;
                const prog = res.liveProgress;
                document.getElementById('liveBackupId').textContent = j.backup_id;
                document.getElementById('liveBackupStage').textContent = j.status;
                if (prog && prog.totalCandidateFiles > 0) {
                    document.getElementById('liveBackupDetail').textContent = `Memproses file pelanggan: ${prog.processedFiles} / ${prog.totalCandidateFiles}...`;
                } else {
                    document.getElementById('liveBackupDetail').textContent = `Tahap aktif: ${j.status} (${j.backup_type})`;
                }

                if (j.status === 'Completed' || j.status === 'Failed') {
                    clearInterval(pollTimer);
                    pollTimer = null;
                    banner.classList.add('d-none');
                    await refreshOverview();
                    if (j.status === 'Completed') {
                        notify('success', 'Backup Selesai & Terverifikasi', `Backup ${j.backup_id} berhasil disimpan ke Google Drive.`);
                    } else {
                        notify('error', 'Backup Gagal', j.error_message || 'Periksa konfigurasi Google Drive.');
                    }
                }
            } catch (_) {}
        };
        tick();
        pollTimer = setInterval(tick, 2200);
    }

    function renderManifestFilesList(filterText = '') {
        const box = document.getElementById('manifestFilesChecklist');
        if (!currentPreview || !box) return;
        const q = String(filterText || '').trim().toLowerCase();
        const files = (currentPreview.files || []).filter((f) =>
            !q ||
            f.original_path.toLowerCase().includes(q) ||
            (f.customer_ref && f.customer_ref.toLowerCase().includes(q)) ||
            f.category.toLowerCase().includes(q)
        );
        document.getElementById('lblPreviewFileCount').textContent = String(files.length);

        if (files.length === 0) {
            box.innerHTML = '<div class="text-muted small text-center py-3">Tidak ada file yang cocok dengan pencarian.</div>';
            return;
        }
        box.innerHTML = files.slice(0, 200).map((f, idx) => `
            <div class="form-check py-1 border-bottom small">
                <input class="form-check-input rec-file-chk" type="checkbox" value="${esc(f.original_path)}" id="rf_${idx}">
                <label class="form-check-label d-flex justify-content-between align-items-center gap-2" for="rf_${idx}">
                    <span class="bdr-mono text-truncate" style="max-width:340px;" title="${esc(f.original_path)}">${esc(f.original_path)}</span>
                    <span class="text-muted text-nowrap">${esc(f.category)} • ${fmtBytes(f.file_size)}</span>
                </label>
            </div>
        `).join('');
    }

    document.addEventListener('DOMContentLoaded', () => {
        renderAll();

        // Tab switching
        document.querySelectorAll('[data-bdr-tab]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const target = btn.getAttribute('data-bdr-tab');
                document.querySelectorAll('[data-bdr-tab]').forEach((b) => b.classList.toggle('active', b === btn));
                document.querySelectorAll('.bdr-pane').forEach((p) => p.classList.toggle('active', p.id === `bdrPane-${target}`));
            });
        });

        document.getElementById('btnRefreshAll')?.addEventListener('click', () => {
            refreshOverview().then(() => notify('success', 'Status diperbarui'));
        });

        // Manual backup triggers
        const runManual = async (backupType, backupMode) => {
            try {
                const res = await api(`${BASE}/api/manual-backup`, {
                    method: 'POST',
                    body: { backupType, backupMode }
                });
                await refreshOverview();
                if (res.job?.backup_id) startJobPolling(res.job.backup_id);
            } catch (err) {
                notify('error', 'Tidak dapat memulai backup', err.message);
            }
        };

        document.getElementById('btnQuickFullBackup')?.addEventListener('click', () => runManual('full', 'incremental'));
        document.querySelectorAll('[data-trigger-backup]').forEach((btn) => {
            btn.addEventListener('click', () => {
                runManual(btn.getAttribute('data-trigger-backup'), btn.getAttribute('data-mode'));
            });
        });

        // Pin / unpin backup retention exemption
        document.getElementById('backupHistoryTbody')?.addEventListener('click', async (e) => {
            const btn = e.target.closest('[data-pin-backup]');
            if (!btn) return;
            const id = btn.getAttribute('data-pin-backup');
            const currentlyPinned = btn.getAttribute('data-pinned') === '1';
            try {
                await api(`${BASE}/api/backups/${encodeURIComponent(id)}/pin`, {
                    method: 'POST',
                    body: { pinned: !currentlyPinned }
                });
                await refreshOverview();
            } catch (err) {
                notify('error', 'Gagal mengubah status pin retensi', err.message);
            }
        });

        // OAuth vs Service Account form toggle
        document.getElementById('pillAuthOauth')?.addEventListener('click', (e) => {
            e.currentTarget.classList.replace('btn-outline-secondary', 'btn-outline-primary');
            e.currentTarget.classList.add('active');
            document.getElementById('pillAuthSa').classList.remove('active');
            document.getElementById('formConnectOauth').classList.remove('d-none');
            document.getElementById('formConnectSa').classList.add('d-none');
        });
        document.getElementById('pillAuthSa')?.addEventListener('click', (e) => {
            e.currentTarget.classList.add('active');
            document.getElementById('pillAuthOauth').classList.remove('active');
            document.getElementById('formConnectSa').classList.remove('d-none');
            document.getElementById('formConnectOauth').classList.add('d-none');
        });

        // Generate OAuth URL
        document.getElementById('btnGenAuthUrl')?.addEventListener('click', async () => {
            try {
                const res = await api(`${BASE}/api/drive/oauth-url`, {
                    method: 'POST',
                    body: {
                        clientId: document.getElementById('inpOauthClientId').value.trim(),
                        clientSecret: document.getElementById('inpOauthClientSecret').value.trim(),
                        redirectUri: document.getElementById('inpOauthRedirectUri').value.trim()
                    }
                });
                const box = document.getElementById('boxGeneratedAuthUrl');
                box.innerHTML = `<a href="${esc(res.authUrl)}" target="_blank" rel="noopener noreferrer">${esc(res.authUrl)}</a>`;
                box.classList.remove('d-none');
            } catch (err) {
                notify('error', 'Gagal membuat link otorisasi', err.message);
            }
        });

        // Connect OAuth2
        document.getElementById('formConnectOauth')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await api(`${BASE}/api/drive/connect-oauth`, {
                    method: 'POST',
                    body: {
                        clientId: document.getElementById('inpOauthClientId').value.trim(),
                        clientSecret: document.getElementById('inpOauthClientSecret').value.trim(),
                        redirectUri: document.getElementById('inpOauthRedirectUri').value.trim(),
                        rootFolderId: document.getElementById('inpOauthFolderId').value.trim(),
                        authCode: document.getElementById('inpOauthCode').value.trim(),
                        refreshToken: document.getElementById('inpOauthRefresh').value.trim()
                    }
                });
                document.getElementById('inpOauthClientSecret').value = '';
                document.getElementById('inpOauthCode').value = '';
                document.getElementById('inpOauthRefresh').value = '';
                await refreshOverview();
                notify('success', 'Google Drive Terhubung', res.message);
            } catch (err) {
                notify('error', 'Koneksi OAuth2 Gagal', err.message);
            }
        });

        // Connect Service Account
        document.getElementById('formConnectSa')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await api(`${BASE}/api/drive/connect-service-account`, {
                    method: 'POST',
                    body: {
                        rootFolderId: document.getElementById('inpSaFolderId').value.trim(),
                        serviceAccountJson: document.getElementById('inpSaJson').value.trim()
                    }
                });
                document.getElementById('inpSaJson').value = '';
                await refreshOverview();
                notify('success', 'Service Account Terhubung', res.message);
            } catch (err) {
                notify('error', 'Koneksi Service Account Gagal', err.message);
            }
        });

        document.getElementById('btnVerifyDrive')?.addEventListener('click', async () => {
            try {
                const res = await api(`${BASE}/api/drive/verify`, { method: 'POST' });
                await refreshOverview();
                notify('success', 'Verifikasi Berhasil', res.message);
            } catch (err) {
                notify('error', 'Verifikasi Gagal', err.message);
            }
        });

        document.getElementById('btnDisconnectDrive')?.addEventListener('click', async () => {
            try {
                const res = await api(`${BASE}/api/drive/disconnect`, { method: 'POST' });
                await refreshOverview();
                notify('info', 'Terputus', res.message);
            } catch (err) {
                notify('error', 'Gagal memutuskan koneksi', err.message);
            }
        });

        // Browse Drive Folders Modal
        document.getElementById('btnBrowseFolders')?.addEventListener('click', async () => {
            try {
                const res = await api(`${BASE}/api/drive/folders`);
                const grp = document.getElementById('driveFolderListGroup');
                grp.innerHTML = (res.folders || []).length === 0
                    ? '<div class="text-muted small py-2">Tidak ada folder ditemukan di root Drive.</div>'
                    : res.folders.map((f) => `
                        <button type="button" class="list-group-item list-group-item-action d-flex justify-content-between align-items-center small" data-pick-folder="${esc(f.id)}">
                            <span><i class="bi bi-folder-fill text-warning me-2"></i>${esc(f.name)}</span>
                            <span class="bdr-mono text-muted">${esc(f.id.slice(0, 10))}…</span>
                        </button>
                    `).join('');
                bootstrap.Modal.getOrCreateInstance(document.getElementById('driveFolderModal')).show();
            } catch (err) {
                notify('error', 'Gagal membaca daftar folder Drive', err.message);
            }
        });

        document.getElementById('driveFolderListGroup')?.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-pick-folder]');
            if (!btn) return;
            document.getElementById('inpManualFolderPick').value = btn.getAttribute('data-pick-folder');
        });

        document.getElementById('btnSavePickedFolder')?.addEventListener('click', async () => {
            try {
                const fid = document.getElementById('inpManualFolderPick').value.trim();
                const res = await api(`${BASE}/api/drive/select-folder`, {
                    method: 'POST',
                    body: { folderId: fid }
                });
                bootstrap.Modal.getInstance(document.getElementById('driveFolderModal'))?.hide();
                await refreshOverview();
                notify('success', 'Folder Tujuan Disimpan', res.message);
            } catch (err) {
                notify('error', 'Gagal memilih folder', err.message);
            }
        });

        // Save Backup & Retention Configuration
        document.getElementById('formBackupConfig')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await api(`${BASE}/api/config`, {
                    method: 'POST',
                    body: {
                        dbCron: document.getElementById('cfgDbCron').value.trim(),
                        filesCron: document.getElementById('cfgFilesCron').value.trim(),
                        weeklyCron: document.getElementById('cfgWeeklyCron').value.trim(),
                        monthlyCron: document.getElementById('cfgMonthlyCron').value.trim(),
                        defaultMode: document.getElementById('cfgDefaultMode').value,
                        encryptDatabase: document.getElementById('cfgEncryptDb').checked,
                        encryptCustomerFiles: document.getElementById('cfgEncryptFiles').checked,
                        newEncryptionKey: document.getElementById('cfgNewEncKey').value,
                        autoEnabled: document.getElementById('cfgAutoEnabled').checked,
                        notifyOnSuccess: document.getElementById('cfgNotifySuccess').checked,
                        notifyOnFailure: document.getElementById('cfgNotifyFailure').checked,
                        notifyTelegram: document.getElementById('cfgNotifyTelegram').checked,
                        retention: {
                            dailyKeep: Number(document.getElementById('cfgRetDaily').value),
                            weeklyKeep: Number(document.getElementById('cfgRetWeekly').value),
                            monthlyKeep: Number(document.getElementById('cfgRetMonthly').value)
                        }
                    }
                });
                document.getElementById('cfgNewEncKey').value = '';
                await refreshOverview();
                notify('success', 'Konfigurasi Tersimpan', res.message);
            } catch (err) {
                notify('error', 'Gagal menyimpan konfigurasi', err.message);
            }
        });

        // Disaster Recovery: Browse Snapshots from Google Drive
        document.getElementById('btnBrowseSnapshots')?.addEventListener('click', async () => {
            try {
                const res = await api(`${BASE}/api/recovery/snapshots`);
                const sel = document.getElementById('selRecoverySnapshot');
                const list = res.snapshots || [];
                if (list.length === 0) {
                    sel.innerHTML = '<option value="">Tidak ditemukan manifest backup di Google Drive maupun lokal</option>';
                    return notify('info', 'Belum Ada Manifest', 'Tidak ditemukan file manifest di folder Manifests Google Drive.');
                }
                sel.innerHTML = list.map((s) => `
                    <option value="${esc(s.backup_id)}" data-drive-id="${esc(s.manifest_drive_file_id || '')}">
                        [${esc(s.source === 'google_drive' ? 'Google Drive' : 'Local')}] ${esc(s.backup_id)} — ${esc(s.created_at || '')} (${esc(s.backup_type)})
                    </option>
                `).join('');
                notify('success', 'Daftar Snapshot Dimuat', `Ditemukan ${list.length} manifest backup siap dipulihkan.`);
            } catch (err) {
                notify('error', 'Gagal menelusuri Google Drive', err.message);
            }
        });

        // Disaster Recovery: Preview & Validate Snapshot
        document.getElementById('btnPreviewSnapshot')?.addEventListener('click', async () => {
            const sel = document.getElementById('selRecoverySnapshot');
            const opt = sel.options[sel.selectedIndex];
            if (!opt || !opt.value) {
                return notify('warning', 'Pilih snapshot manifest terlebih dahulu');
            }
            const backupId = opt.value;
            const manifestDriveFileId = opt.getAttribute('data-drive-id') || null;
            try {
                const res = await api(`${BASE}/api/recovery/preview`, {
                    method: 'POST',
                    body: { backupId, manifestDriveFileId, verifyRemoteFiles: true }
                });
                currentPreview = res.preview;
                const pv = currentPreview;
                document.getElementById('recoveryPreviewBox').classList.remove('d-none');

                document.getElementById('recoveryPreviewHeader').innerHTML = `
                    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 pb-2 border-bottom">
                        <div>
                            <strong class="bdr-mono">${esc(pv.backup_id)}</strong>
                            <span class="text-muted small ms-2">${esc(pv.backup_timestamp)} WIB • App v${esc(pv.app_version)} (${esc(pv.schema_version)})</span>
                        </div>
                        ${pv.manifest_valid
                            ? '<span class="bdr-badge bdr-badge-ok"><i class="bi bi-shield-check"></i> Manifest &amp; Checksum Valid</span>'
                            : '<span class="bdr-badge bdr-badge-err"><i class="bi bi-exclamation-octagon"></i> Peringatan Integritas</span>'}
                    </div>
                    <div class="row g-2 mt-1 small">
                        <div class="col-md-3"><strong>Database Snapshot:</strong> ${pv.database_snapshot ? (pv.database_snapshot.remote_available ? '✅ Tersedia' : '❌ Hilang') : 'Tidak Dicakup'}</div>
                        <div class="col-md-3"><strong>Total Ukuran:</strong> ${fmtBytes(pv.total_size_bytes)}</div>
                        <div class="col-md-3"><strong>File Valid:</strong> <span class="text-success fw-bold">${pv.valid_files_count}</span> / ${pv.total_files}</div>
                        <div class="col-md-3"><strong>Hilang / Mismatch:</strong> <span class="${(pv.missing_files_count + pv.checksum_mismatch_count) > 0 ? 'text-danger fw-bold' : ''}">${pv.missing_files_count} / ${pv.checksum_mismatch_count}</span></div>
                    </div>
                `;

                const warnBox = document.getElementById('recoveryPreviewWarnings');
                warnBox.innerHTML = (pv.warnings || []).length > 0
                    ? `<div class="alert alert-warning py-2 px-3 small mb-2">${pv.warnings.map((w) => `<div>• ${esc(w)}</div>`).join('')}</div>`
                    : '';

                const catSel = document.getElementById('selRecCategory');
                const cats = Object.keys(pv.categories || {});
                catSel.innerHTML = cats.map((c) => `<option value="${esc(c)}">${esc(c)} (${pv.categories[c]} file)</option>`).join('');

                renderManifestFilesList('');
            } catch (err) {
                notify('error', 'Validasi Manifest Gagal', err.message);
            }
        });

        document.getElementById('selRecoveryType')?.addEventListener('change', (e) => {
            document.getElementById('wrapRecCategory').classList.toggle('d-none', e.target.value !== 'category_files');
        });

        document.getElementById('inpFilterManifestFiles')?.addEventListener('input', (e) => {
            renderManifestFilesList(e.target.value);
        });

        // Execute Safe Staged Restore
        document.getElementById('btnRunStagedRestore')?.addEventListener('click', async (e) => {
            if (!currentPreview) return;
            const btn = e.currentTarget;
            btn.disabled = true;
            try {
                const sel = document.getElementById('selRecoverySnapshot');
                const opt = sel.options[sel.selectedIndex];
                const recoveryType = document.getElementById('selRecoveryType').value;
                const selectedPaths = Array.from(document.querySelectorAll('.rec-file-chk:checked')).map((el) => el.value);

                const res = await api(`${BASE}/api/recovery/stage-restore`, {
                    method: 'POST',
                    body: {
                        backupId: currentPreview.backup_id,
                        manifestDriveFileId: opt ? opt.getAttribute('data-drive-id') : null,
                        recoveryType,
                        selectedPaths,
                        selectedCategory: document.getElementById('selRecCategory').value || null,
                        decryptionKey: document.getElementById('inpRecDecryptKey').value || null
                    }
                });
                document.getElementById('inpRecDecryptKey').value = '';
                await refreshOverview();
                notify('success', 'Staged Recovery Berhasil Diverifikasi!', `${res.message}\nLokasi Staging: ${res.result.summary.staging_root}`);
            } catch (err) {
                notify('error', 'Staged Restore Gagal', err.message);
            } finally {
                btn.disabled = false;
            }
        });

        // Promote Staged Recovery Modal
        document.getElementById('recoveryHistoryTbody')?.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-promote-rec]');
            if (!btn) return;
            const recId = btn.getAttribute('data-promote-rec');
            document.getElementById('mdlPromoteRecId').value = recId;
            document.getElementById('mdlPromoteLabel').textContent = recId;
            document.getElementById('inpConfirmPhrase').value = '';
            bootstrap.Modal.getOrCreateInstance(document.getElementById('promoteProdModal')).show();
        });

        document.getElementById('formPromoteProd')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const recId = document.getElementById('mdlPromoteRecId').value;
            try {
                const res = await api(`${BASE}/api/recovery/${encodeURIComponent(recId)}/promote`, {
                    method: 'POST',
                    body: { confirmPhrase: document.getElementById('inpConfirmPhrase').value.trim() }
                });
                bootstrap.Modal.getInstance(document.getElementById('promoteProdModal'))?.hide();
                await refreshOverview();
                notify('success', 'Berhasil Diterapkan ke Produksi', res.message);
            } catch (err) {
                notify('error', 'Promosi Produksi Ditolak', err.message);
            }
        });
    });
})();
