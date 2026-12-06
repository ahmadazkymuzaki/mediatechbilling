/**
 * MediaTech Billing — Frontend Controller for System Management -> GitHub Integration
 */
(function () {
    'use strict';

    const state = window.__GITHUB_INTEGRATION_STATE__ || {};
    const BASE = state.basePath || '/admin/github-integration';
    let currentStatus = state.initialStatus || {};

    function esc(val) {
        return String(val ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function notify(icon, title, text) {
        if (window.Swal) {
            Swal.fire({ icon, title, text: text || undefined });
        } else {
            alert(`${title}${text ? '\n' + text : ''}`);
        }
    }

    async function apiCall(url, opts = {}) {
        const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
        if (opts.body && typeof opts.body === 'object') {
            headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(opts.body);
        }
        const res = await fetch(url, Object.assign({}, opts, { headers, credentials: 'same-origin' }));
        const json = await res.json().catch(() => ({ success: false, message: `HTTP ${res.status}` }));
        if (!res.ok || json.success === false) {
            if (json.status) {
                currentStatus = json.status;
                renderStatus();
            }
            throw new Error(json.message || `Permintaan gagal (HTTP ${res.status})`);
        }
        return json;
    }

    function syncBadgeHtml(st) {
        const map = {
            synced: '<span class="gh-badge gh-badge-ok"><i class="bi bi-check-circle-fill"></i> Synced</span>',
            ahead: `<span class="gh-badge gh-badge-info"><i class="bi bi-arrow-up-circle-fill"></i> Ahead (${esc(st.aheadCount)} commit)</span>`,
            behind: `<span class="gh-badge gh-badge-warn"><i class="bi bi-arrow-down-circle-fill"></i> Behind (${esc(st.behindCount)} commit)</span>`,
            diverged: '<span class="gh-badge gh-badge-err"><i class="bi bi-exclamation-octagon-fill"></i> Diverged</span>',
            conflict: '<span class="gh-badge gh-badge-err"><i class="bi bi-exclamation-triangle-fill"></i> Conflict</span>',
            dirty: '<span class="gh-badge gh-badge-warn"><i class="bi bi-pencil-square"></i> Uncommitted Changes</span>',
            initial_uncommitted: '<span class="gh-badge gh-badge-info"><i class="bi bi-hourglass-split"></i> Siap Commit Pertama</span>',
            no_remote: '<span class="gh-badge gh-badge-err">No Remote Origin</span>'
        };
        return map[st.syncState] || `<span class="gh-badge gh-badge-muted">${esc(st.syncState || 'Unknown')}</span>`;
    }

    function renderStatus() {
        const st = currentStatus || {};
        const hdrBadge = document.getElementById('hdrConnectionBadge');
        const authAlert = document.getElementById('authSetupAlert');

        if (st.connected) {
            hdrBadge.className = 'gh-badge gh-badge-ok';
            hdrBadge.innerHTML = `<i class="bi bi-check-circle-fill"></i> Terhubung (${esc(st.auth?.account || 'GitHub')})`;
            authAlert?.classList.add('d-none');
        } else if (st.repository?.remoteUrl) {
            hdrBadge.className = 'gh-badge gh-badge-warn';
            hdrBadge.innerHTML = '<i class="bi bi-key-fill"></i> Remote Siap • Menunggu Auth CLI';
            authAlert?.classList.remove('d-none');
        } else {
            hdrBadge.className = 'gh-badge gh-badge-err';
            hdrBadge.innerHTML = '<i class="bi bi-x-circle-fill"></i> Belum Dikonfigurasi';
        }

        document.getElementById('kpiRepoName').textContent = st.repository?.fullName || 'Belum Diatur';
        const urlEl = document.getElementById('kpiRepoUrl');
        urlEl.textContent = st.repository?.htmlUrl || st.repository?.remoteUrl || '—';
        urlEl.href = st.repository?.htmlUrl || '#';

        document.getElementById('kpiBranch').textContent = st.branch || 'main';
        document.getElementById('kpiSyncBadge').outerHTML = `<span id="kpiSyncBadge">${syncBadgeHtml(st)}</span>`;
        document.getElementById('kpiAuthMethod').textContent = `Auth: ${st.auth?.method || '—'}`;

        if (st.latestCommit) {
            document.getElementById('kpiLastCommit').textContent = `${st.latestCommit.shortHash} — ${st.latestCommit.subject}`;
        } else {
            document.getElementById('kpiLastCommit').textContent = 'Belum ada commit';
        }
        document.getElementById('kpiLastPushTime').textContent = st.lastPushAt
            ? `Push terakhir: ${st.lastPushAt.slice(0, 19).replace('T', ' ')}`
            : 'Push terakhir: Belum pernah push';

        const count = Number(st.uncommittedCount || 0);
        document.getElementById('kpiDirtyCount').textContent = `${count} file`;
        document.getElementById('badgeChangedFilesCount').textContent = String(count);
        const ch = st.changes || {};
        document.getElementById('kpiDirtyBreakdown').textContent = count === 0
            ? 'Working tree bersih'
            : `Staged: ${ch.staged || 0} • Modified: ${ch.modified || 0} • Baru: ${ch.untracked || 0}`;

        // Render file list
        const filesBox = document.getElementById('changedFilesBox');
        const files = ch.files || [];
        if (files.length === 0) {
            filesBox.innerHTML = '<div class="text-muted small py-3 text-center">Semua perubahan sudah tersimpan di dalam commit.</div>';
        } else {
            filesBox.innerHTML = files.map((f) => `
                <div class="gh-file-row">
                    <span class="gh-mono text-truncate" title="${esc(f.path)}">${esc(f.path)}</span>
                    <div class="d-flex align-items-center gap-1 flex-shrink-0">
                        ${f.excludedWarning ? '<span class="gh-badge gh-badge-err">Blocked Secret</span>' : ''}
                        <span class="gh-badge gh-badge-muted gh-mono">${esc(f.status)}</span>
                    </div>
                </div>
            `).join('') + (count > files.length ? `<div class="text-muted small text-center py-2">+ ${count - files.length} file lainnya</div>` : '');
        }

        renderCommits(st.commits || []);
    }

    function renderCommits(commits) {
        const tbody = document.getElementById('commitHistoryTbody');
        if (!tbody) return;
        if (!commits || commits.length === 0) {
            tbody.innerHTML = '<tr><td colspan="4" class="text-center text-muted py-4">Belum ada commit pada branch ini.</td></tr>';
            return;
        }
        const htmlBase = currentStatus.repository?.htmlUrl || '';
        tbody.innerHTML = commits.map((c) => `
            <tr>
                <td class="gh-mono fw-semibold">
                    ${htmlBase
                        ? `<a href="${esc(htmlBase)}/commit/${encodeURIComponent(c.hash)}" target="_blank" rel="noopener noreferrer" class="text-decoration-none">${esc(c.shortHash)}</a>`
                        : esc(c.shortHash)}
                </td>
                <td class="small fw-medium">${esc(c.subject)}</td>
                <td class="small text-muted">${esc(c.author)}</td>
                <td class="small text-muted text-end text-nowrap" title="${esc(c.isoDate)}">${esc(c.relativeDate)}</td>
            </tr>
        `).join('');
    }

    document.addEventListener('DOMContentLoaded', () => {
        renderStatus();

        document.getElementById('btnSyncRepo')?.addEventListener('click', async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            try {
                const res = await apiCall(`${BASE}/api/sync`, { method: 'POST' });
                currentStatus = res.status;
                renderStatus();
                notify('success', 'Sinkronisasi Selesai', res.message);
            } catch (err) {
                notify('warning', 'Sinkronisasi Membutuhkan Perhatian', err.message);
            } finally {
                btn.disabled = false;
            }
        });

        document.getElementById('btnPullLatest')?.addEventListener('click', async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            try {
                const res = await apiCall(`${BASE}/api/pull`, { method: 'POST' });
                currentStatus = res.status;
                renderStatus();
                notify('success', 'Pull Selesai', res.message);
            } catch (err) {
                notify('error', 'Pull Dihentikan', err.message);
            } finally {
                btn.disabled = false;
            }
        });

        document.getElementById('btnRefreshCommits')?.addEventListener('click', async () => {
            try {
                const res = await apiCall(`${BASE}/api/status`);
                currentStatus = res.status;
                renderStatus();
            } catch (err) {
                notify('error', 'Gagal memuat riwayat commit', err.message);
            }
        });

        document.getElementById('btnOpenPushModal')?.addEventListener('click', () => {
            document.getElementById('mdlPushRepo').textContent = currentStatus.repository?.fullName || 'origin';
            document.getElementById('mdlPushBranch').textContent = currentStatus.branch || 'main';
            const dirty = Number(currentStatus.uncommittedCount || 0);
            document.getElementById('mdlPushDirtyCount').textContent = `${dirty} file belum di-commit (${currentStatus.aheadCount || 0} commit siap push)`;
            document.getElementById('wrapCommitMsgInput').classList.toggle('d-none', dirty === 0);
            bootstrap.Modal.getOrCreateInstance(document.getElementById('pushChangesModal')).show();
        });

        document.getElementById('formPushChanges')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const btn = document.getElementById('btnSubmitPush');
            btn.disabled = true;
            try {
                const msg = document.getElementById('inpCommitMessage').value.trim();
                const res = await apiCall(`${BASE}/api/push`, {
                    method: 'POST',
                    body: { commitMessage: msg }
                });
                bootstrap.Modal.getInstance(document.getElementById('pushChangesModal'))?.hide();
                document.getElementById('inpCommitMessage').value = '';
                currentStatus = res.status;
                renderStatus();
                notify('success', 'Push Berhasil!', res.message);
            } catch (err) {
                notify('error', 'Push Dibatalkan', err.message);
            } finally {
                btn.disabled = false;
            }
        });
    });
})();
