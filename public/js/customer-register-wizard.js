/**
 * MediaTechBilling — Multi-Step Customer Registration Wizard
 * Features:
 * - 5-step client-side wizard without page reload
 * - Backend encrypted SQLite draft autosave (debounced + step transition + pagehide flush)
 * - Automatic draft & private file restoration after refresh / browser reopen
 * - Client + Backend per-step validation with inline field error targeting
 * - Double-submit / idempotency protection
 * - Full preservation of Scan KTP (Gemini AI + Tesseract), Camera, GPS + Leaflet Map,
 *   MikroTik PPPoE search, Static IP conflict check, ODP/Port, OLT ZTE, Invoice & Technician Expense
 */
(function () {
    'use strict';

    const TOTAL_STEPS = 5;
    const AUTOSAVE_DEBOUNCE_MS = 700;

    const state = {
        currentStep: 1,
        completedSteps: new Set(),
        draftToken: null,
        pendingId: null,
        idempotencyKey: null,
        isSaving: false,
        isSubmitting: false,
        isRestoring: false,
        autosaveTimer: null,
        dirty: false,
        draftFiles: {}, // { ktp_file, foto_rumah, foto_modem } -> { previewUrl, originalName, mimeType, size }
        map: null,
        mapMarker: null,
        cameraStream: null,
        currentCameraTarget: null
    };

    const STEP_META = {
        1: { title: 'Biodata Pelanggan', desc: 'Lengkapi identitas pelanggan, nomor WhatsApp, username login, dan dokumen KTP.' },
        2: { title: 'Alamat & Lokasi', desc: 'Tentukan alamat pemasangan, wilayah coverage area, dan titik koordinat GPS.' },
        3: { title: 'Paket & Jaringan', desc: 'Konfigurasi paket internet, router MikroTik, ODP/Port, PPPoE, Static IP, foto lokasi, dan OLT ZTE.' },
        4: { title: 'Keuangan & Instalasi', desc: 'Atur jadwal penagihan, tagihan registrasi awal, dan penugasan teknisi pasang.' },
        5: { title: 'Review & Konfirmasi', desc: 'Periksa kembali seluruh data pelanggan sebelum melakukan aktivasi layanan.' }
    };

    const FIELD_STEP_MAP = {
        name: 1, nik: 1, phone: 1, username: 1, email: 1, ktp_file: 1,
        address: 2, coverage_area_id: 2, latitude: 2, longitude: 2,
        package_id: 3, router_id: 3, odp_id: 3, port_number: 3, join_date: 3,
        cable_type: 3, cable_length: 3, foto_rumah: 3, foto_modem: 3,
        create_mikrotik: 3, pppoe_username: 3, pppoe_password: 3, static_ip: 3,
        enable_provisioning: 3, olt_id: 3, onu_sn: 3, onu_type: 3, pon_port: 3,
        onu_index: 3, tcont_profile: 3, traffic_profile: 3, vlan_id: 3, service_port_id: 3,
        billing_day: 4, create_invoice: 4, invoice_amount: 4, technician_id: 4, technician_fee: 4,
        confirm_review: 5
    };

    // -------------------------------------------------------------------------
    // Utility Helpers
    // -------------------------------------------------------------------------
    function generateIdempotencyKey() {
        if (window.crypto && typeof window.crypto.randomUUID === 'function') {
            return 'reg-' + window.crypto.randomUUID();
        }
        return 'reg-' + Date.now() + '-' + Math.random().toString(36).slice(2, 12);
    }

    function escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatRupiah(num) {
        const n = Number(num);
        if (!Number.isFinite(n) || n === 0) return 'Rp 0';
        return 'Rp ' + n.toLocaleString('id-ID');
    }

    function formatTimeNow() {
        const d = new Date();
        return d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function setAutosaveStatus(status, detail) {
        const badge = document.getElementById('autosaveBadge');
        const text = document.getElementById('autosaveText');
        const icon = document.getElementById('autosaveIcon');
        if (!badge || !text || !icon) return;

        badge.classList.remove('autosave-idle', 'autosave-saving', 'autosave-saved', 'autosave-error', 'autosave-restored');

        if (status === 'saving') {
            badge.classList.add('autosave-saving');
            icon.className = 'spinner-border spinner-border-sm me-1';
            text.textContent = detail || 'Menyimpan...';
        } else if (status === 'saved') {
            badge.classList.add('autosave-saved');
            icon.className = 'bi bi-cloud-check-fill me-1';
            text.textContent = detail || ('Tersimpan ' + formatTimeNow());
        } else if (status === 'error') {
            badge.classList.add('autosave-error');
            icon.className = 'bi bi-cloud-slash-fill me-1';
            text.textContent = detail || 'Gagal menyimpan';
        } else if (status === 'restored') {
            badge.classList.add('autosave-restored');
            icon.className = 'bi bi-arrow-clockwise me-1';
            text.textContent = detail || 'Draft dipulihkan';
        } else {
            badge.classList.add('autosave-idle');
            icon.className = 'bi bi-cloud me-1';
            text.textContent = detail || 'Autosave aktif';
        }
    }

    // -------------------------------------------------------------------------
    // Form Data Collection & Restoration
    // -------------------------------------------------------------------------
    function collectFormData() {
        const form = document.getElementById('registrationForm');
        if (!form) return {};

        const data = {};
        const elements = form.querySelectorAll('input, select, textarea');
        elements.forEach((el) => {
            const name = el.name || el.dataset.draftKey;
            if (!name || el.type === 'file') return;
            if (el.type === 'checkbox') {
                data[name] = el.checked;
            } else if (el.type === 'radio') {
                if (el.checked) data[name] = el.value;
            } else if (name === 'phone' && window.MTBPhone && window.MTBPhone.getInstance(el)) {
                data[name] = window.MTBPhone.getNumber(el);
                data.phone_country_code = window.MTBPhone.getCountryCode(el);
            } else {
                data[name] = el.value;
            }
        });

        // Handle custom ONU type consistently
        const onuSelect = document.getElementById('onu_type_select');
        const onuCustom = document.getElementById('onu_type_custom');
        if (onuSelect && onuCustom) {
            data.onu_type = onuSelect.value === 'custom' ? (onuCustom.value || 'custom') : onuSelect.value;
            data.onu_type_custom = onuCustom.value || '';
        }

        return data;
    }

    function applyFormData(formData) {
        if (!formData || typeof formData !== 'object') return;
        state.isRestoring = true;
        try {
            const form = document.getElementById('registrationForm');
            if (!form) return;

            Object.entries(formData).forEach(([key, val]) => {
                if (key === 'onu_type' || key === 'onu_type_custom') return;
                const el = form.querySelector(`[name="${key}"]`) || form.querySelector(`[data-draft-key="${key}"]`);
                if (!el || el.type === 'file') return;

                if (el.type === 'checkbox') {
                    el.checked = val === true || val === 'true' || val === 'on' || val === '1' || val === 1;
                } else if (key === 'phone' && window.MTBPhone) {
                    window.MTBPhone.setNumber(el, val !== null && val !== undefined ? String(val) : '');
                } else {
                    el.value = val !== null && val !== undefined ? String(val) : '';
                }
            });

            // Restore ONU type (standard vs custom)
            if (formData.onu_type !== undefined) {
                const onuSelect = document.getElementById('onu_type_select');
                const onuCustom = document.getElementById('onu_type_custom');
                if (onuSelect && onuCustom) {
                    const hasOption = Array.from(onuSelect.options).some(o => o.value === formData.onu_type && o.value !== 'custom');
                    if (hasOption) {
                        onuSelect.value = formData.onu_type;
                        onuCustom.value = '';
                    } else if (formData.onu_type) {
                        onuSelect.value = 'custom';
                        onuCustom.value = formData.onu_type_custom || formData.onu_type;
                    }
                    window.toggleManualOnuType();
                }
            }

            // Mark username/email as manually set if restored with values so name typing won't overwrite
            if (formData.username) $('#username').data('auto', false);
            if (formData.email) $('#email').data('auto', false);
            if (formData.pppoe_username) {
                const pppoeEl = document.getElementById('pppoe_username');
                if (pppoeEl) pppoeEl.dataset.autoGenerated = 'false';
            }

            // Sync dependent UI toggles
            window.toggleMikrotikSection();
            window.toggleOltSection();
            window.toggleInvoiceConfig();
            updateNikCounter();
            syncMapFromInputs();

            const routerVal = $('select[name="router_id"]').val();
            if (routerVal && typeof window.checkRouterConnection === 'function') {
                window.checkRouterConnection(routerVal);
            }
        } finally {
            state.isRestoring = false;
        }
    }

    // -------------------------------------------------------------------------
    // Backend Draft Autosave & Restoration
    // -------------------------------------------------------------------------
    async function saveDraftToServer({ silent = false } = {}) {
        if (state.isRestoring || state.isSubmitting) return null;
        if (state.autosaveTimer) {
            clearTimeout(state.autosaveTimer);
            state.autosaveTimer = null;
        }

        const payload = {
            draft_token: state.draftToken,
            pending_id: state.pendingId,
            current_step: state.currentStep,
            completed_steps: Array.from(state.completedSteps),
            form_data: collectFormData()
        };

        state.isSaving = true;
        if (!silent) setAutosaveStatus('saving');

        try {
            const resp = await fetch('/admin/billing/customers/register/drafts', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest'
                },
                credentials: 'same-origin',
                body: JSON.stringify(payload)
            });

            if (!resp.ok) {
                throw new Error('HTTP ' + resp.status);
            }
            const json = await resp.json();
            if (json.success && json.draft) {
                state.draftToken = json.draft.draft_token;
                state.dirty = false;
                if (json.draft.files) {
                    state.draftFiles = json.draft.files;
                }
                const tokenInput = document.getElementById('draft_token_input');
                if (tokenInput) tokenInput.value = state.draftToken;

                // Store ONLY the opaque non-sensitive draft token in sessionStorage (never PII)
                try {
                    sessionStorage.setItem('mtb_reg_draft_token', state.draftToken);
                } catch (_) {}

                setAutosaveStatus('saved');
                return json.draft;
            }
            throw new Error(json.message || 'Gagal menyimpan');
        } catch (err) {
            console.warn('[WIZARD] Autosave error:', err.message);
            setAutosaveStatus('error', 'Gagal menyimpan (offline?)');
            return null;
        } finally {
            state.isSaving = false;
        }
    }

    function scheduleAutosave() {
        if (state.isRestoring || state.isSubmitting) return;
        state.dirty = true;
        if (state.autosaveTimer) clearTimeout(state.autosaveTimer);
        state.autosaveTimer = setTimeout(() => {
            saveDraftToServer();
        }, AUTOSAVE_DEBOUNCE_MS);
    }

    function flushAutosaveOnUnload() {
        if (!state.dirty || state.isSubmitting) return;
        try {
            const payload = JSON.stringify({
                draft_token: state.draftToken,
                pending_id: state.pendingId,
                current_step: state.currentStep,
                completed_steps: Array.from(state.completedSteps),
                form_data: collectFormData()
            });
            fetch('/admin/billing/customers/register/drafts', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                credentials: 'same-origin',
                keepalive: true,
                body: payload
            }).catch(() => {});
        } catch (_) {}
    }

    async function ensureDraftExists() {
        if (state.draftToken) return state.draftToken;
        const draft = await saveDraftToServer({ silent: true });
        return draft ? draft.draft_token : null;
    }

    async function restoreActiveDraft() {
        try {
            const q = state.pendingId ? `?pending_id=${encodeURIComponent(state.pendingId)}` : '';
            const resp = await fetch(`/admin/billing/customers/register/drafts/active${q}`, {
                method: 'GET',
                headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                credentials: 'same-origin'
            });
            if (!resp.ok) return;
            const json = await resp.json();
            if (!json.success || !json.draft) return;

            const draft = json.draft;
            state.draftToken = draft.draft_token;
            state.draftFiles = draft.files || {};
            state.completedSteps = new Set(draft.completed_steps || []);

            const tokenInput = document.getElementById('draft_token_input');
            if (tokenInput) tokenInput.value = state.draftToken;

            applyFormData(draft.form_data || {});
            renderAllFilePreviews();

            const targetStep = Math.min(Math.max(parseInt(draft.current_step, 10) || 1, 1), TOTAL_STEPS);
            goToStep(targetStep, { skipSave: true });

            setAutosaveStatus('restored', 'Draft dipulihkan');

            const banner = document.getElementById('draftRestoredBanner');
            const bannerTime = document.getElementById('draftRestoredTime');
            if (banner) {
                if (bannerTime && draft.updated_at) {
                    bannerTime.textContent = draft.updated_at;
                }
                banner.classList.remove('d-none');
            }
        } catch (err) {
            console.warn('[WIZARD] Could not restore active draft:', err.message);
        }
    }

    async function discardCurrentDraft() {
        const confirmRes = await Swal.fire({
            icon: 'warning',
            title: 'Mulai Formulir Baru?',
            text: 'Seluruh isian draft dan file sementara yang belum dikirim akan dihapus.',
            showCancelButton: true,
            confirmButtonText: 'Ya, Bersihkan Draft',
            cancelButtonText: 'Batal',
            confirmButtonColor: '#dc3545'
        });
        if (!confirmRes.isConfirmed) return;

        if (state.draftToken) {
            try {
                await fetch(`/admin/billing/customers/register/drafts/${encodeURIComponent(state.draftToken)}`, {
                    method: 'DELETE',
                    headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                    credentials: 'same-origin'
                });
            } catch (_) {}
        }

        state.draftToken = null;
        state.draftFiles = {};
        state.completedSteps.clear();
        state.dirty = false;
        state.idempotencyKey = generateIdempotencyKey();

        try { sessionStorage.removeItem('mtb_reg_draft_token'); } catch (_) {}

        const form = document.getElementById('registrationForm');
        if (form) form.reset();
        const tokenInput = document.getElementById('draft_token_input');
        if (tokenInput) tokenInput.value = '';

        // Restore defaults
        const today = new Date().toISOString().split('T')[0];
        $('#join_date').val(today);
        $('#createMikrotik').prop('checked', true);
        $('#createInvoice').prop('checked', true);
        $('#enableProvisioning').prop('checked', false);
        $('#pppoe_password').val('123456');
        window.toggleMikrotikSection();
        window.toggleOltSection();
        window.toggleInvoiceConfig();
        clearAllFieldErrors();
        renderAllFilePreviews();
        $('#draftRestoredBanner').addClass('d-none');
        goToStep(1, { skipSave: true });
        setAutosaveStatus('idle', 'Draft dibersihkan');
    }

    // -------------------------------------------------------------------------
    // Client-Side Image Normalization & Safe JSON Proxy Response Parser
    // (Prevents Nginx 413 Request Entity Too Large, EXIF orientation bugs, and HTML 502/504 JSON parse crashes!)
    // -------------------------------------------------------------------------
    async function parseApiJsonSafe(resp, contextLabel = 'Server') {
        const rawText = await resp.text();
        if (resp.status === 413) {
            throw new Error('Ukuran foto terlalu besar untuk batas proxy server (HTTP 413). Sistem akan mengompresi foto otomatis, silakan coba sekali lagi.');
        }
        if (resp.status === 502 || resp.status === 503) {
            const err = new Error(`${contextLabel} sedang memulai ulang worker pemrosesan (HTTP ${resp.status}). Silakan klik Scan Ulang.`);
            err.retryable = true;
            throw err;
        }
        if (resp.status === 504) {
            const err = new Error(`Waktu pemrosesan ${contextLabel} melewati batas proxy server (HTTP 504). Silakan klik Scan Ulang.`);
            err.retryable = false;
            throw err;
        }
        if (resp.status === 401 || resp.status === 403) {
            throw new Error('Sesi login Admin telah berakhir. Silakan muat ulang halaman dan login kembali.');
        }
        try {
            return JSON.parse(rawText);
        } catch (_) {
            if (rawText && rawText.trim().startsWith('<')) {
                const titleMatch = rawText.match(/<title[^>]*>([^<]+)<\/title>/i);
                const hint = titleMatch ? titleMatch[1].trim() : `HTTP ${resp.status}`;
                const err = new Error(`Respons proxy server bukan JSON (${hint}). Silakan klik Scan Ulang.`);
                err.retryable = resp.status === 502 || resp.status === 503;
                throw err;
            }
            throw new Error(`Respons ${contextLabel} tidak valid (HTTP ${resp.status}).`);
        }
    }

    async function normalizeImageViaCanvas(fileOrBlob, { maxDim = 1500, mimeType = 'image/jpeg', quality = 0.86 } = {}) {
        if (!fileOrBlob || typeof document === 'undefined') return null;
        try {
            let source = null;
            let srcW = 0;
            let srcH = 0;

            if (typeof createImageBitmap === 'function') {
                source = await createImageBitmap(fileOrBlob);
                srcW = source.width;
                srcH = source.height;
            } else {
                source = await new Promise((resolve, reject) => {
                    const img = new Image();
                    const url = URL.createObjectURL(fileOrBlob);
                    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
                    img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
                    img.src = url;
                });
                srcW = source.naturalWidth || source.width;
                srcH = source.naturalHeight || source.height;
            }

            if (!srcW || !srcH) return null;
            const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
            const dstW = Math.max(1, Math.round(srcW * scale));
            const dstH = Math.max(1, Math.round(srcH * scale));

            const canvas = document.createElement('canvas');
            canvas.width = dstW;
            canvas.height = dstH;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(source, 0, 0, dstW, dstH);
            if (source && typeof source.close === 'function') {
                try { source.close(); } catch (_) {}
            }

            const blob = await new Promise((resolve) => canvas.toBlob(resolve, mimeType, quality));
            if (!blob) return null;
            const ext = mimeType === 'image/png' ? '.png' : '.jpg';
            const baseName = String(fileOrBlob.name || 'ktp').replace(/\.[^.]+$/, '');
            return new File([blob], `${baseName}${ext}`, { type: mimeType });
        } catch (_) {
            return null;
        }
    }

    // -------------------------------------------------------------------------
    // Temporary Private File Upload & Preview Management
    // -------------------------------------------------------------------------
    async function uploadFileToDraft(field, file) {
        if (!file) return null;
        const token = await ensureDraftExists();
        if (!token) {
            Swal.fire({ icon: 'error', title: 'Gagal', text: 'Tidak dapat membuat sesi draft untuk menyimpan file.' });
            return null;
        }

        // Auto-compress oversized camera images (> 850 KB) so default Nginx 1MB client_max_body_size NEVER rejects upload!
        let uploadCandidate = file;
        if (file.type && file.type.startsWith('image/') && !file.type.includes('pdf') && file.size > 850 * 1024) {
            const compressed = await normalizeImageViaCanvas(file, { maxDim: 1600, mimeType: 'image/jpeg', quality: 0.85 });
            if (compressed && compressed.size < file.size) {
                uploadCandidate = compressed;
            }
        }

        setAutosaveStatus('saving', 'Mengunggah file...');
        const fd = new FormData();
        fd.append('field', field);
        fd.append('file', uploadCandidate);

        try {
            const resp = await fetch(`/admin/billing/customers/register/drafts/${encodeURIComponent(token)}/upload`, {
                method: 'POST',
                headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                credentials: 'same-origin',
                body: fd
            });
            const json = await parseApiJsonSafe(resp, 'Server Draft');
            if (!resp.ok || !json.success) {
                throw new Error(json.message || 'Gagal mengunggah file');
            }

            state.draftFiles[field] = json.file;
            renderFilePreview(field);
            setAutosaveStatus('saved', 'File tersimpan di draft');
            return json.file;
        } catch (err) {
            setAutosaveStatus('error', 'Upload file gagal');
            Swal.fire({ icon: 'error', title: 'Upload Gagal', text: err.message });
            return null;
        }
    }

    async function removeFileFromDraft(field) {
        if (state.draftToken && state.draftFiles[field]) {
            try {
                await fetch(`/admin/billing/customers/register/drafts/${encodeURIComponent(state.draftToken)}/files/${encodeURIComponent(field)}`, {
                    method: 'DELETE',
                    headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                    credentials: 'same-origin'
                });
            } catch (_) {}
        }

        delete state.draftFiles[field];
        const fileInput = document.getElementById(field);
        if (fileInput) fileInput.value = '';
        if (field === 'ktp_file') {
            $('#ocrPreviewArea').addClass('d-none');
        }
        renderFilePreview(field);
        setAutosaveStatus('saved', 'File dihapus dari draft');
    }

    function renderFilePreview(field) {
        const container = document.getElementById(`preview_${field}`);
        if (!container) return;

        const draftFile = state.draftFiles[field];
        const existingHidden = document.querySelector(`input[name="existing_${field === 'ktp_file' ? 'ktp_filename' : field}"]`);
        const existingName = existingHidden ? existingHidden.value : '';

        if (draftFile && draftFile.previewUrl) {
            const isPdf = (draftFile.mimeType || '').includes('pdf');
            const thumbHtml = isPdf
                ? `<div class="draft-file-pdf-icon"><i class="bi bi-file-earmark-pdf-fill text-danger fs-2"></i></div>`
                : `<img src="${escapeHtml(draftFile.previewUrl)}" class="draft-file-thumb" alt="Preview ${escapeHtml(field)}">`;

            container.innerHTML = `
                <div class="draft-file-card">
                    ${thumbHtml}
                    <div class="draft-file-meta">
                        <div class="fw-semibold text-truncate" title="${escapeHtml(draftFile.originalName)}">${escapeHtml(draftFile.originalName)}</div>
                        <div class="small text-success"><i class="bi bi-shield-lock-fill me-1"></i>Tersimpan aman di draft</div>
                        <div class="mt-2 d-flex gap-2 flex-wrap">
                            <a href="${escapeHtml(draftFile.previewUrl)}" target="_blank" class="btn btn-xs btn-outline-primary">
                                <i class="bi bi-eye me-1"></i>Lihat
                            </a>
                            <button type="button" class="btn btn-xs btn-outline-secondary" data-action="replace-file" data-field="${field}">
                                <i class="bi bi-arrow-repeat me-1"></i>Ganti
                            </button>
                            <button type="button" class="btn btn-xs btn-outline-danger" data-action="remove-file" data-field="${field}">
                                <i class="bi bi-trash me-1"></i>Hapus
                            </button>
                        </div>
                    </div>
                </div>
            `;
            container.classList.remove('d-none');
            return;
        }

        if (existingName) {
            const baseUrl = field === 'ktp_file' ? '/uploads/ktp/' : '/uploads/customers/';
            container.innerHTML = `
                <div class="draft-file-card">
                    <img src="${baseUrl}${escapeHtml(existingName)}" class="draft-file-thumb" alt="Existing ${escapeHtml(field)}">
                    <div class="draft-file-meta">
                        <div class="fw-semibold text-truncate">${escapeHtml(existingName)}</div>
                        <div class="small text-muted"><i class="bi bi-check-circle me-1"></i>File terlampir dari pendaftaran</div>
                        <div class="mt-2 d-flex gap-2">
                            <a href="${baseUrl}${escapeHtml(existingName)}" target="_blank" class="btn btn-xs btn-outline-primary">
                                <i class="bi bi-box-arrow-up-right me-1"></i>Lihat Full
                            </a>
                        </div>
                    </div>
                </div>
            `;
            container.classList.remove('d-none');
            return;
        }

        container.innerHTML = '';
        container.classList.add('d-none');
    }

    function renderAllFilePreviews() {
        ['ktp_file', 'foto_rumah', 'foto_modem'].forEach(renderFilePreview);
    }

    // -------------------------------------------------------------------------
    // Inline Field Error Management
    // -------------------------------------------------------------------------
    function clearStepErrors(step) {
        const panel = document.querySelector(`.wizard-step-panel[data-step="${step}"]`);
        if (!panel) return;
        panel.querySelectorAll('.is-invalid').forEach(el => el.classList.remove('is-invalid'));
        panel.querySelectorAll('.wizard-field-error').forEach(el => el.remove());
        const alertBox = document.getElementById('wizardStepErrorBanner');
        if (alertBox) alertBox.classList.add('d-none');
    }

    function clearAllFieldErrors() {
        document.querySelectorAll('.is-invalid').forEach(el => el.classList.remove('is-invalid'));
        document.querySelectorAll('.wizard-field-error').forEach(el => el.remove());
        const alertBox = document.getElementById('wizardStepErrorBanner');
        if (alertBox) alertBox.classList.add('d-none');
    }

    function showFieldErrors(errors) {
        if (!Array.isArray(errors) || errors.length === 0) return;

        let firstEl = null;
        errors.forEach((err) => {
            if (!err.field) return;
            const fieldEl = document.querySelector(`#registrationForm [name="${err.field}"]`) || document.getElementById(err.field);
            if (!fieldEl) return;

            fieldEl.classList.add('is-invalid');
            const wrapper = fieldEl.closest('.input-group') || fieldEl;
            const parent = wrapper.parentElement;
            if (parent) {
                const existing = parent.querySelector(`.wizard-field-error[data-for="${err.field}"]`);
                if (existing) existing.remove();
                const msgEl = document.createElement('div');
                msgEl.className = 'wizard-field-error text-danger small mt-1 fw-medium';
                msgEl.dataset.for = err.field;
                msgEl.innerHTML = `<i class="bi bi-exclamation-circle-fill me-1"></i>${escapeHtml(err.message)}`;
                wrapper.insertAdjacentElement('afterend', msgEl);
            }
            if (!firstEl) firstEl = fieldEl;
        });

        const alertBox = document.getElementById('wizardStepErrorBanner');
        const alertList = document.getElementById('wizardStepErrorList');
        if (alertBox && alertList) {
            alertList.innerHTML = errors.map(e => `<li>${escapeHtml(e.message)}</li>`).join('');
            alertBox.classList.remove('d-none');
        }

        if (firstEl) {
            firstEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            setTimeout(() => { try { firstEl.focus(); } catch (_) {} }, 250);
        }
    }

    // -------------------------------------------------------------------------
    // Client + Server Validation per Step
    // -------------------------------------------------------------------------
    function validateStepClient(step) {
        const errors = [];
        const data = collectFormData();

        if (step === 1) {
            if (!String(data.name || '').trim()) {
                errors.push({ step: 1, field: 'name', message: 'Nama lengkap wajib diisi.' });
            }
            const nik = String(data.nik || '').trim();
            if (!nik) {
                errors.push({ step: 1, field: 'nik', message: 'NIK (KTP) wajib diisi (16 digit angka).' });
            } else if (!/^\d{16}$/.test(nik)) {
                errors.push({ step: 1, field: 'nik', message: `NIK harus tepat 16 digit angka (saat ini ${nik.length} karakter).` });
            }
            const phoneEl = document.getElementById('phone');
            if (window.MTBPhone && phoneEl && window.MTBPhone.getInstance(phoneEl)) {
                const check = window.MTBPhone.validate(phoneEl, { showUI: true });
                if (!check.valid) {
                    errors.push({ step: 1, field: 'phone', message: check.message || 'Format nomor telepon internasional tidak valid.' });
                }
            } else {
                const phone = String(data.phone || '').trim().replace(/(?!^\+)[^\d]/g, '');
                if (!phone) {
                    errors.push({ step: 1, field: 'phone', message: 'Nomor WhatsApp / No. HP wajib diisi.' });
                } else if (!/^\+?[0-9]{8,15}$/.test(phone)) {
                    errors.push({ step: 1, field: 'phone', message: 'Nomor WhatsApp harus berisi 8-15 digit angka.' });
                }
            }
            const username = String(data.username || '').trim();
            if (!username) {
                errors.push({ step: 1, field: 'username', message: 'Username login wajib diisi.' });
            } else if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
                errors.push({ step: 1, field: 'username', message: 'Username hanya boleh berisi huruf, angka, _ atau -.' });
            }
            const email = String(data.email || '').trim();
            if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                errors.push({ step: 1, field: 'email', message: 'Format email tidak valid.' });
            }
        } else if (step === 2) {
            const lat = String(data.latitude || '').trim();
            const lng = String(data.longitude || '').trim();
            if (lat !== '' && (isNaN(Number(lat)) || Number(lat) < -90 || Number(lat) > 90)) {
                errors.push({ step: 2, field: 'latitude', message: 'Latitude tidak valid (-90 sampai 90).' });
            }
            if (lng !== '' && (isNaN(Number(lng)) || Number(lng) < -180 || Number(lng) > 180)) {
                errors.push({ step: 2, field: 'longitude', message: 'Longitude tidak valid (-180 sampai 180).' });
            }
            if ((lat !== '' && lng === '') || (lat === '' && lng !== '')) {
                errors.push({ step: 2, field: lat === '' ? 'latitude' : 'longitude', message: 'Lengkapi kedua koordinat Latitude dan Longitude.' });
            }
        } else if (step === 3) {
            if (!String(data.package_id || '').trim()) {
                errors.push({ step: 3, field: 'package_id', message: 'Paket internet wajib dipilih.' });
            }
            if (!String(data.router_id || '').trim()) {
                errors.push({ step: 3, field: 'router_id', message: 'Router MikroTik wajib dipilih.' });
            }
            const staticIp = String(data.static_ip || '').trim();
            if (staticIp && !/^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(staticIp)) {
                errors.push({ step: 3, field: 'static_ip', message: 'Format Static IP tidak valid (contoh: 10.10.20.50).' });
            }
            if (data.enable_provisioning) {
                if (!String(data.olt_id || '').trim()) {
                    errors.push({ step: 3, field: 'olt_id', message: 'Pilih OLT Target saat provisioning ZTE diaktifkan.' });
                }
                if (!String(data.onu_sn || '').trim()) {
                    errors.push({ step: 3, field: 'onu_sn', message: 'Serial Number (SN) wajib diisi.' });
                }
                const pon = String(data.pon_port || '').trim();
                if (!pon || !/^\d+\/\d+\/\d+(\/\d+)?$/.test(pon)) {
                    errors.push({ step: 3, field: 'pon_port', message: 'Format PON Port tidak valid (contoh: 1/1/1/1).' });
                }
            }
        } else if (step === 4) {
            const bDay = String(data.billing_day || '').trim();
            if (bDay !== '' && (isNaN(parseInt(bDay, 10)) || parseInt(bDay, 10) < 1 || parseInt(bDay, 10) > 28)) {
                errors.push({ step: 4, field: 'billing_day', message: 'Tanggal penagihan harus antara 1 sampai 28.' });
            }
            if (data.create_invoice) {
                const amt = Number(data.invoice_amount);
                if (String(data.invoice_amount || '').trim() === '' || !Number.isFinite(amt) || amt <= 0) {
                    errors.push({ step: 4, field: 'invoice_amount', message: 'Nominal Invoice Pertama wajib diisi lebih dari Rp 0.' });
                }
            }
            const fee = String(data.technician_fee || '').trim();
            if (fee !== '' && (isNaN(Number(fee)) || Number(fee) < 0)) {
                errors.push({ step: 4, field: 'technician_fee', message: 'Upah teknisi tidak boleh negatif.' });
            }
        }

        return errors;
    }

    async function validateStepWithBackend(step) {
        clearStepErrors(step);
        const clientErrors = validateStepClient(step);
        if (clientErrors.length > 0) {
            showFieldErrors(clientErrors);
            return false;
        }

        try {
            const resp = await fetch('/admin/billing/customers/register/validate-step', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest'
                },
                credentials: 'same-origin',
                body: JSON.stringify({
                    step,
                    pending_id: state.pendingId,
                    form_data: collectFormData()
                })
            });
            const json = await resp.json();
            if (!resp.ok || !json.success) {
                showFieldErrors(json.errors || [{ step, field: json.field, message: json.message || 'Data belum valid.' }]);
                return false;
            }
            return true;
        } catch (err) {
            // If offline during next click, client validation already passed; allow moving forward while showing offline warning
            setAutosaveStatus('error', 'Koneksi terputus saat validasi');
            return true;
        }
    }

    // -------------------------------------------------------------------------
    // Wizard Step Navigation
    // -------------------------------------------------------------------------
    function updateStepperUI() {
        const items = document.querySelectorAll('.wizard-stepper-item');
        items.forEach((item) => {
            const s = parseInt(item.dataset.step, 10);
            item.classList.remove('active', 'completed', 'pending');
            if (s === state.currentStep) {
                item.classList.add('active');
            } else if (state.completedSteps.has(s)) {
                item.classList.add('completed');
            } else {
                item.classList.add('pending');
            }
        });

        // Update progress bar fill
        const pct = ((state.currentStep - 1) / (TOTAL_STEPS - 1)) * 100;
        const bar = document.getElementById('wizardProgressFill');
        if (bar) bar.style.width = `${pct}%`;

        // Update active step title & description
        const meta = STEP_META[state.currentStep] || STEP_META[1];
        const stepBadge = document.getElementById('activeStepCounter');
        const stepTitle = document.getElementById('activeStepTitle');
        const stepDesc = document.getElementById('activeStepDesc');
        if (stepBadge) stepBadge.textContent = `Tahap ${state.currentStep} dari ${TOTAL_STEPS}`;
        if (stepTitle) stepTitle.textContent = meta.title;
        if (stepDesc) stepDesc.textContent = meta.desc;

        // Show/hide panels
        document.querySelectorAll('.wizard-step-panel').forEach((panel) => {
            const pStep = parseInt(panel.dataset.step, 10);
            if (pStep === state.currentStep) {
                panel.classList.remove('d-none');
            } else {
                panel.classList.add('d-none');
            }
        });

        // Bottom navigation button visibility
        const btnPrev = document.getElementById('btnPrevStep');
        const btnNext = document.getElementById('btnNextStep');
        const btnBackEdit = document.getElementById('btnBackToEdit');
        const btnSubmit = document.getElementById('submitBtn');

        if (state.currentStep === 1) {
            btnPrev?.classList.add('d-none');
        } else if (state.currentStep < TOTAL_STEPS) {
            btnPrev?.classList.remove('d-none');
        } else {
            btnPrev?.classList.add('d-none');
        }

        if (state.currentStep < TOTAL_STEPS) {
            btnNext?.classList.remove('d-none');
            btnBackEdit?.classList.add('d-none');
            btnSubmit?.classList.add('d-none');
        } else {
            btnNext?.classList.add('d-none');
            btnBackEdit?.classList.remove('d-none');
            btnSubmit?.classList.remove('d-none');
            renderReviewSummary();
        }

        // Refresh Leaflet map size when entering Step 2
        if (state.currentStep === 2) {
            setTimeout(() => {
                initLocationMap();
                if (state.map) state.map.invalidateSize();
            }, 120);
        }
    }

    function goToStep(targetStep, { skipSave = false } = {}) {
        const clamped = Math.min(Math.max(parseInt(targetStep, 10) || 1, 1), TOTAL_STEPS);
        state.currentStep = clamped;
        updateStepperUI();
        if (!skipSave) {
            saveDraftToServer();
        }
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    async function handleNextStep() {
        const btnNext = document.getElementById('btnNextStep');
        const origHtml = btnNext ? btnNext.innerHTML : '';
        if (btnNext) {
            btnNext.disabled = true;
            btnNext.innerHTML = '<span class="spinner-border spinner-border-sm me-2"></span>Memvalidasi...';
        }
        try {
            const valid = await validateStepWithBackend(state.currentStep);
            if (!valid) return;

            state.completedSteps.add(state.currentStep);
            goToStep(state.currentStep + 1);
        } finally {
            if (btnNext) {
                btnNext.disabled = false;
                btnNext.innerHTML = origHtml;
            }
        }
    }

    function handlePrevStep() {
        if (state.currentStep > 1) {
            goToStep(state.currentStep - 1);
        }
    }

    // -------------------------------------------------------------------------
    // Step 5: Review & Konfirmasi Renderer
    // -------------------------------------------------------------------------
    function getSelectedOptionText(selector, fallback = '-') {
        const el = document.querySelector(selector);
        if (!el || !el.value) return fallback;
        const opt = el.options[el.selectedIndex];
        return opt ? opt.textContent.trim() : el.value;
    }

    function renderFileStatusBadge(field, existingInputName) {
        if (state.draftFiles[field]) {
            const f = state.draftFiles[field];
            return `<span class="badge bg-success-subtle text-success border border-success-subtle"><i class="bi bi-check-circle-fill me-1"></i>${escapeHtml(f.originalName)}</span>`;
        }
        const existingEl = document.querySelector(`input[name="${existingInputName}"]`);
        if (existingEl && existingEl.value) {
            return `<span class="badge bg-info-subtle text-info border border-info-subtle"><i class="bi bi-paperclip me-1"></i>${escapeHtml(existingEl.value)}</span>`;
        }
        return `<span class="text-muted">Belum diunggah</span>`;
    }

    function renderReviewSummary() {
        const d = collectFormData();

        // 1. Biodata
        const bioEl = document.getElementById('reviewBiodata');
        if (bioEl) {
            bioEl.innerHTML = `
                <div class="review-row"><span>Nama Lengkap</span><strong>${escapeHtml(d.name || '-')}</strong></div>
                <div class="review-row"><span>NIK (KTP)</span><strong class="font-monospace">${escapeHtml(d.nik || '-')}</strong></div>
                <div class="review-row"><span>WhatsApp / No. HP</span><strong>${escapeHtml(d.phone || '-')}</strong></div>
                <div class="review-row"><span>Username Login</span><strong class="font-monospace">${escapeHtml(d.username || '-')}</strong></div>
                <div class="review-row"><span>Email</span><strong>${escapeHtml(d.email || '-')}</strong></div>
                <div class="review-row"><span>Dokumen KTP</span><div>${renderFileStatusBadge('ktp_file', 'existing_ktp_filename')}</div></div>
            `;
        }

        // 2. Alamat & Lokasi
        const addrEl = document.getElementById('reviewAlamat');
        if (addrEl) {
            const coords = (d.latitude && d.longitude) ? `${d.latitude}, ${d.longitude}` : 'Default / Belum diisi';
            addrEl.innerHTML = `
                <div class="review-row"><span>Alamat Pemasangan</span><strong>${escapeHtml(d.address || '-')}</strong></div>
                <div class="review-row"><span>Wilayah (Coverage Area)</span><strong>${escapeHtml(getSelectedOptionText('select[name="coverage_area_id"]', 'Tidak dipilih'))}</strong></div>
                <div class="review-row"><span>Koordinat GPS</span><strong class="font-monospace">${escapeHtml(coords)}</strong></div>
            `;
        }

        // 3. Paket & Jaringan
        const netEl = document.getElementById('reviewJaringan');
        if (netEl) {
            const odpText = getSelectedOptionText('select[name="odp_id"]', 'Tidak dipilih');
            const odpFull = d.port_number ? `${odpText} — Port #${d.port_number}` : odpText;
            const pppoeStatus = d.create_mikrotik
                ? `<span class="badge bg-primary-subtle text-primary">Aktif (${escapeHtml(d.pppoe_username || d.username || '-')})</span>`
                : `<span class="badge bg-secondary-subtle text-secondary">Tidak dibuat</span>`;
            const oltStatus = d.enable_provisioning
                ? `<span class="badge bg-indigo-subtle text-primary">Aktif (${escapeHtml(getSelectedOptionText('#oltSelect', '-'))} | SN: ${escapeHtml(d.onu_sn || '-')} | PON: ${escapeHtml(d.pon_port || '-')})</span>`
                : `<span class="badge bg-secondary-subtle text-secondary">Tidak diaktifkan</span>`;

            netEl.innerHTML = `
                <div class="review-row"><span>Paket Internet</span><strong>${escapeHtml(getSelectedOptionText('#packageSelect', '-'))}</strong></div>
                <div class="review-row"><span>Router MikroTik</span><strong>${escapeHtml(getSelectedOptionText('select[name="router_id"]', '-'))}</strong></div>
                <div class="review-row"><span>Mapping ODP & Port</span><strong>${escapeHtml(odpFull)}</strong></div>
                <div class="review-row"><span>Tanggal Aktivasi</span><strong>${escapeHtml(d.join_date || 'Hari ini (Otomatis)')}</strong></div>
                <div class="review-row"><span>Tipe Koneksi & Kabel</span><strong>${escapeHtml(d.cable_type || 'Fiber Optic')} (${escapeHtml(d.cable_length || '0')} m)</strong></div>
                <div class="review-row"><span>MikroTik PPPoE</span><div>${pppoeStatus}</div></div>
                <div class="review-row"><span>Static IP</span><strong class="font-monospace">${escapeHtml(d.static_ip || 'Dinamis (Pool)')}</strong></div>
                <div class="review-row"><span>Integrasi OLT ZTE</span><div>${oltStatus}</div></div>
                <div class="review-row"><span>Foto Rumah</span><div>${renderFileStatusBadge('foto_rumah', 'existing_foto_rumah')}</div></div>
                <div class="review-row"><span>Foto Modem / Redaman</span><div>${renderFileStatusBadge('foto_modem', 'existing_foto_modem')}</div></div>
            `;
        }

        // 4. Keuangan & Instalasi
        const finEl = document.getElementById('reviewKeuangan');
        if (finEl) {
            const invDisplay = d.create_invoice
                ? `<strong class="text-primary">${formatRupiah(d.invoice_amount)}</strong>`
                : `<span class="badge bg-secondary-subtle text-secondary">Tidak ditagih sekarang</span>`;
            const techName = getSelectedOptionText('select[name="technician_id"]', 'Tanpa Teknisi');
            const techFee = d.technician_fee ? formatRupiah(d.technician_fee) : 'Rp 0';

            finEl.innerHTML = `
                <div class="review-row"><span>Tanggal Penagihan Bulanan</span><strong>Tanggal ${escapeHtml(d.billing_day || '-')} setiap bulan</strong></div>
                <div class="review-row"><span>Invoice Registrasi Awal</span><div>${invDisplay}</div></div>
                <div class="review-row"><span>Teknisi Pasang</span><strong>${escapeHtml(techName)}</strong></div>
                <div class="review-row"><span>Upah / Jasa Teknisi (Expense)</span><strong>${escapeHtml(techFee)}</strong></div>
            `;
        }
    }

    // -------------------------------------------------------------------------
    // Leaflet Interactive Map (Step 2)
    // -------------------------------------------------------------------------
    function initLocationMap() {
        const container = document.getElementById('locationMap');
        if (!container || typeof L === 'undefined') return;
        if (state.map) {
            syncMapFromInputs();
            return;
        }

        const latVal = parseFloat($('#lat').val());
        const lngVal = parseFloat($('#lng').val());
        const hasCoords = Number.isFinite(latVal) && Number.isFinite(lngVal);
        const startLat = hasCoords ? latVal : -6.2088;
        const startLng = hasCoords ? lngVal : 106.8456;

        state.map = L.map(container).setView([startLat, startLng], hasCoords ? 16 : 11);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            maxZoom: 19,
            attribution: '&copy; OpenStreetMap'
        }).addTo(state.map);

        if (hasCoords) {
            state.mapMarker = L.marker([startLat, startLng], { draggable: true }).addTo(state.map);
            bindMarkerDrag(state.mapMarker);
        }

        state.map.on('click', function (e) {
            const lat = e.latlng.lat.toFixed(6);
            const lng = e.latlng.lng.toFixed(6);
            $('#lat').val(lat);
            $('#lng').val(lng);
            setMapPin(parseFloat(lat), parseFloat(lng));
            scheduleAutosave();
        });
    }

    function bindMarkerDrag(marker) {
        marker.on('dragend', function () {
            const pos = marker.getLatLng();
            $('#lat').val(pos.lat.toFixed(6));
            $('#lng').val(pos.lng.toFixed(6));
            scheduleAutosave();
        });
    }

    function setMapPin(lat, lng) {
        if (!state.map || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
        if (state.mapMarker) {
            state.mapMarker.setLatLng([lat, lng]);
        } else {
            state.mapMarker = L.marker([lat, lng], { draggable: true }).addTo(state.map);
            bindMarkerDrag(state.mapMarker);
        }
        state.map.setView([lat, lng], Math.max(state.map.getZoom(), 15));
    }

    function syncMapFromInputs() {
        const lat = parseFloat($('#lat').val());
        const lng = parseFloat($('#lng').val());
        if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
            setMapPin(lat, lng);
        }
    }

    // -------------------------------------------------------------------------
    // Final Submission with Idempotency & Error-to-Step Routing
    // -------------------------------------------------------------------------
    async function handleFinalSubmit(e) {
        e.preventDefault();
        if (state.isSubmitting) return;

        // Require review confirmation checkbox on Step 5
        const confirmCheck = document.getElementById('confirmReviewCheck');
        if (confirmCheck && !confirmCheck.checked) {
            showFieldErrors([{ step: 5, field: 'confirmReviewCheck', message: 'Centang pernyataan konfirmasi sebelum mengaktifkan pelanggan.' }]);
            return;
        }

        // Save latest draft snapshot before confirmation modal
        await saveDraftToServer({ silent: true });

        const confirmRes = await Swal.fire({
            title: 'Konfirmasi & Aktivasi Pelanggan?',
            html: 'Pastikan seluruh data sudah benar.<br><small class="text-muted">Sistem akan memvalidasi ulang seluruh data, menyimpan pelanggan, membuat invoice, serta menjalankan integrasi MikroTik/OLT/WhatsApp sesuai konfigurasi.</small>',
            icon: 'question',
            showCancelButton: true,
            confirmButtonColor: '#6366f1',
            cancelButtonColor: '#64748b',
            confirmButtonText: 'Ya, Konfirmasi & Aktivasi',
            cancelButtonText: 'Periksa Kembali'
        });
        if (!confirmRes.isConfirmed) return;

        const btn = $('#submitBtn');
        const normal = btn.find('.normal-state');
        const loading = btn.find('.loading-state');

        state.isSubmitting = true;
        btn.prop('disabled', true);
        normal.addClass('d-none');
        loading.removeClass('d-none');

        const formEl = document.getElementById('registrationForm');
        const formData = new FormData(formEl);

        if (state.draftToken) {
            formData.set('draft_token', state.draftToken);
        }
        if (!state.idempotencyKey) {
            state.idempotencyKey = generateIdempotencyKey();
        }
        formData.set('idempotency_key', state.idempotencyKey);

        // Ensure unchecked checkboxes are not accidentally treated as on; checked ones send 'on'
        if (!$('#createMikrotik').is(':checked')) formData.delete('create_mikrotik');
        if (!$('#createInvoice').is(':checked')) formData.delete('create_invoice');
        if (!$('#enableProvisioning').is(':checked')) formData.delete('enable_provisioning');

        // Do not re-upload raw file input if already uploaded to draft (avoids double upload & keeps draft file)
        ['ktp_file', 'foto_rumah', 'foto_modem'].forEach((field) => {
            if (state.draftFiles[field]) {
                formData.delete(field);
            }
        });

        try {
            const resp = await fetch('/admin/billing/customers/register', {
                method: 'POST',
                headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                credentials: 'same-origin',
                body: formData
            });
            const res = await resp.json().catch(() => ({}));

            if (resp.ok && res.success) {
                state.dirty = false;
                try { sessionStorage.removeItem('mtb_reg_draft_token'); } catch (_) {}

                const newCustomerId = res.customer && res.customer.id;
                const warningHtml = (res.warnings && res.warnings.length > 0)
                    ? `<div class="alert alert-warning text-start mt-3 mb-0 py-2 px-3" style="font-size:0.85rem;">
                            <strong><i class="bi bi-exclamation-triangle-fill me-1"></i>Peringatan Integrasi:</strong>
                            <ul class="mb-0 mt-1 ps-3">${res.warnings.map(w => `<li class="text-start small">${escapeHtml(w)}</li>`).join('')}</ul>
                        </div>`
                    : '';

                await Swal.fire({
                    icon: 'success',
                    title: 'Registrasi Berhasil!',
                    html: `<p class="mb-2">${escapeHtml(res.message)}</p>
                           <div id="regWaResult" class="small mt-2"></div>${warningHtml}`,
                    showDenyButton: !!newCustomerId,
                    denyButtonText: '<i class="bi bi-whatsapp me-1"></i>Kirim WhatsApp',
                    denyButtonColor: '#16a34a',
                    confirmButtonText: 'Lihat Data Pelanggan',
                    confirmButtonColor: '#6366f1',
                    allowOutsideClick: false,
                    // Tombol kirim WhatsApp: jalankan pengiriman tanpa menutup dialog (bisa diklik ulang)
                    preDeny: async () => {
                        const resultEl = document.getElementById('regWaResult');
                        const denyBtn = Swal.getDenyButton();
                        if (denyBtn) denyBtn.disabled = true;
                        if (resultEl) resultEl.innerHTML = '<span class="text-muted"><span class="spinner-border spinner-border-sm me-1"></span>Mengirim pesan WhatsApp...</span>';
                        try {
                            const waResp = await fetch(`/admin/billing/customers/${newCustomerId}/send-welcome-wa`, {
                                method: 'POST',
                                headers: { 'Accept': 'application/json', 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                                credentials: 'same-origin',
                                body: JSON.stringify({})
                            });
                            const waJson = await waResp.json().catch(() => ({}));
                            if (waResp.ok && waJson.success) {
                                if (resultEl) resultEl.innerHTML = `<span class="text-success fw-semibold"><i class="bi bi-check-circle-fill me-1"></i>${escapeHtml(waJson.message)}</span>`;
                            } else {
                                const link = waJson.manual_link
                                    ? ` <a href="${escapeHtml(waJson.manual_link)}" target="_blank" rel="noopener" class="fw-semibold">Buka chat WhatsApp manual</a>`
                                    : '';
                                if (resultEl) resultEl.innerHTML = `<span class="text-danger"><i class="bi bi-x-circle-fill me-1"></i>${escapeHtml(waJson.message || 'Gagal mengirim WhatsApp.')}</span>${link}`;
                            }
                        } catch (e) {
                            if (resultEl) resultEl.innerHTML = '<span class="text-danger"><i class="bi bi-x-circle-fill me-1"></i>Gagal menghubungi server.</span>';
                        }
                        if (denyBtn) {
                            denyBtn.disabled = false;
                            denyBtn.innerHTML = '<i class="bi bi-whatsapp me-1"></i>Kirim Ulang WhatsApp';
                        }
                        return false; // jaga dialog tetap terbuka
                    }
                });
                window.location.href = '/admin/billing/customers';
                return;
            }

            // Registration failed — NEVER clear form, NEVER delete draft!
            // Generate a fresh idempotency key for the next corrected attempt (only if not 409 in-progress)
            if (resp.status !== 409) {
                state.idempotencyKey = generateIdempotencyKey();
            }

            const errors = Array.isArray(res.errors) && res.errors.length > 0
                ? res.errors
                : (res.field ? [{ step: res.step || FIELD_STEP_MAP[res.field] || 1, field: res.field, message: res.message }] : []);

            const targetStep = res.step || (errors[0] && errors[0].step) || null;

            await Swal.fire({
                icon: 'error',
                title: 'Registrasi Belum Berhasil',
                html: `
                    <p class="mb-2 fw-semibold">${escapeHtml(res.message || 'Periksa kembali data yang diinput.')}</p>
                    <p class="small text-muted mb-0"><i class="bi bi-shield-check text-success me-1"></i>Seluruh data dan file draft Anda tetap tersimpan aman.</p>
                `,
                confirmButtonText: targetStep ? `Perbaiki di Tahap ${targetStep}` : 'Perbaiki Data',
                confirmButtonColor: '#6366f1'
            });

            if (targetStep && targetStep >= 1 && targetStep <= TOTAL_STEPS) {
                goToStep(targetStep, { skipSave: true });
                setTimeout(() => showFieldErrors(errors), 150);
            } else if (errors.length > 0) {
                showFieldErrors(errors);
            }
        } catch (err) {
            state.idempotencyKey = generateIdempotencyKey();
            Swal.fire({
                icon: 'error',
                title: 'Koneksi Gagal',
                html: `<p class="mb-1">Gagal menghubungi server: ${escapeHtml(err.message)}</p><small class="text-muted">Draft Anda tetap aman. Silakan coba kirim ulang saat koneksi stabil.</small>`,
                confirmButtonColor: '#dc3545'
            });
        } finally {
            state.isSubmitting = false;
            btn.prop('disabled', false);
            normal.removeClass('d-none');
            loading.addClass('d-none');
        }
    }

    // -------------------------------------------------------------------------
    // Preserved Legacy Helpers & Integrations
    // -------------------------------------------------------------------------
    function updateNikCounter() {
        const nikEl = document.getElementById('nik');
        const counter = document.getElementById('nikCounter');
        if (!nikEl || !counter) return;
        const len = (nikEl.value || '').trim().length;
        counter.textContent = `${len}/16 digit`;
        counter.className = len === 16 ? 'small fw-semibold text-success' : 'small text-muted';
    }

    window.handlePackageChange = function () {
        if ($('#createInvoice').is(':checked')) {
            window.fillPriceFromPackage();
        }
    };

    window.fillPriceFromPackage = function () {
        const selected = $('#packageSelect option:selected');
        const price = selected.data('price');
        if (price !== undefined && price !== '') {
            $('#invoiceAmount').val(price).trigger('change');
        }
    };

    window.toggleInvoiceConfig = function () {
        $('#invoiceConfig').toggle($('#createInvoice').is(':checked'));
    };

    window.toggleMikrotikSection = function () {
        $('#mikrotikSection').toggle($('#createMikrotik').is(':checked'));
    };

    window.toggleOltSection = function () {
        const isEnabled = document.getElementById('enableProvisioning')?.checked;
        const section = document.getElementById('oltSection');
        if (section) section.classList.toggle('d-none', !isEnabled);
    };

    window.toggleManualOnuType = function () {
        const select = document.getElementById('onu_type_select');
        const customInput = document.getElementById('onu_type_custom');
        if (!select || !customInput) return;
        if (select.value === 'custom') {
            customInput.classList.remove('d-none');
            customInput.name = 'onu_type';
            select.name = '';
        } else {
            customInput.classList.add('d-none');
            customInput.name = '';
            select.name = 'onu_type';
        }
    };

    function generatePppoeUsername() {
        if (state.isRestoring) return;
        const nameInput = document.getElementById('name');
        const areaSelect = document.querySelector('select[name="coverage_area_id"]');
        const pppoeInput = document.getElementById('pppoe_username');
        const passwordInput = document.getElementById('pppoe_password');
        if (!nameInput || !areaSelect || !pppoeInput || !passwordInput) return;

        if (pppoeInput.value && pppoeInput.dataset.autoGenerated === 'false') return;

        const selectedOption = areaSelect.options[areaSelect.selectedIndex];
        if (!selectedOption || !selectedOption.value) return;

        const areaCode = selectedOption.getAttribute('data-code') || '';
        const areaName = selectedOption.getAttribute('data-area-name') || '';
        const customerName = nameInput.value.trim();

        if (customerName && areaName) {
            const cleanName = customerName.replace(/\s+/g, '').replace(/[^a-zA-Z0-9]/g, '');
            const cleanArea = areaName.replace(/\s+/g, '').replace(/[^a-zA-Z0-9]/g, '');
            const generated = `${areaCode}${cleanName}${cleanArea}`;
            pppoeInput.value = generated;
            pppoeInput.dataset.autoGenerated = 'true';
            passwordInput.value = generated;
        }
    }

    // -------------------------------------------------------------------------
    // Camera & OCR KTP Logic (Preserved + Integrated with Draft Upload)
    // -------------------------------------------------------------------------
    let cameraModalInstance = null;

    window.openCameraFor = async function (targetId) {
        state.currentCameraTarget = targetId;
        const video = document.getElementById('cameraVideo');
        try {
            state.cameraStream = await navigator.mediaDevices.getUserMedia({
                video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } }
            });
            video.srcObject = state.cameraStream;

            let title = 'Ambil Foto KTP';
            if (targetId === 'foto_rumah') title = 'Ambil Foto Depan Rumah';
            if (targetId === 'foto_modem') title = 'Ambil Foto Modem / Redaman';
            $('#cameraModal .modal-title span').text(title);

            if (!cameraModalInstance) {
                cameraModalInstance = new bootstrap.Modal(document.getElementById('cameraModal'));
            }
            cameraModalInstance.show();
        } catch (err) {
            Swal.fire({ icon: 'error', title: 'Akses Kamera Gagal', text: 'Tidak dapat mengakses kamera. Pastikan izin kamera diberikan.' });
        }
    };

    let lastOcrResult = null;
    let ocrInFlight = false;
    let lastPreviewObjectUrl = null;
    const manualEditedFields = new Set();

    function setOcrStage(stageLabel, pct) {
        $('#ocrProgressWrap').removeClass('d-none');
        $('#ocrStageText').html(
            `<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>${escapeHtml(stageLabel)}`
        );
        $('#ocrStagePercent').text(`${pct}%`);
        $('#ocrProgressBar').css('width', `${pct}%`);
    }

    function hideOcrStage() {
        $('#ocrProgressWrap').addClass('d-none');
    }

    function renderEngineBadge() {
        // Technical engine, duration, and confidence badges intentionally hidden for cleaner UI
    }

    function renderExtractedKtpSummary(res) {
        const f = res.fields || {};
        const v = res.validation || {};
        const ambiguous = new Set(Array.isArray(v.ambiguousFields) ? v.ambiguousFields : []);

        const ttl = [f.tempat_lahir, f.tanggal_lahir].filter(Boolean).join(', ');
        const jkGol = [f.jenis_kelamin, f.golongan_darah ? `Gol. ${f.golongan_darah}` : ''].filter(Boolean).join(' · ');

        const items = [
            { key: 'nik', label: 'NIK (16 Digit)', val: f.nik || res.nik || '', mono: true, valid: v.nikValid && v.nikStructureValid },
            { key: 'nama', label: 'Nama Lengkap', val: f.nama || res.name || '' },
            { key: 'tanggal_lahir', label: 'Tempat, Tgl Lahir', val: ttl },
            { key: 'jenis_kelamin', label: 'Jenis Kelamin / Gol.', val: jkGol },
            { key: 'alamat', label: 'Alamat Jalan/Dusun', val: f.alamat || '' },
            { key: 'rt_rw', label: 'RT / RW', val: f.rt_rw || '', mono: true },
            { key: 'kel_desa', label: 'Kelurahan / Desa', val: f.kel_desa || '' },
            { key: 'kecamatan', label: 'Kecamatan', val: f.kecamatan || '' },
            { key: 'agama', label: 'Agama', val: f.agama || '' },
            { key: 'status_perkawinan', label: 'Status Kawin', val: f.status_perkawinan || '' },
            { key: 'pekerjaan', label: 'Pekerjaan', val: f.pekerjaan || '' },
            { key: 'kewarganegaraan', label: 'Kewarganegaraan', val: f.kewarganegaraan || '' }
        ];

        const html = items.map((item) => {
            const isAmb = ambiguous.has(item.key);
            const hasVal = Boolean(item.val && String(item.val).trim().length > 0);
            let statusChip = '';
            if (item.key === 'nik' && hasVal) {
                statusChip = item.valid
                    ? '<span class="badge bg-success-subtle text-success ms-1">16 Digit Valid</span>'
                    : '<span class="badge bg-warning-subtle text-warning-emphasis ms-1">Periksa NIK</span>';
            } else if (isAmb) {
                statusChip = '<span class="badge bg-warning-subtle text-warning-emphasis ms-1">Perlu dicek</span>';
            }
            const valHtml = hasVal
                ? `<span class="${item.mono ? 'font-monospace fw-semibold' : 'fw-semibold'} text-dark">${escapeHtml(String(item.val))}</span>`
                : '<span class="text-muted fst-italic">Tidak terbaca</span>';

            return `
                <div class="col-6 col-xl-4">
                    <div class="p-2 rounded border ${isAmb ? 'border-warning bg-warning-subtle bg-opacity-10' : 'bg-light bg-opacity-50'} h-100">
                        <div class="text-muted" style="font-size: 11px;">${escapeHtml(item.label)}${statusChip}</div>
                        <div class="text-truncate mt-1" title="${escapeHtml(String(item.val || ''))}">${valHtml}</div>
                    </div>
                </div>
            `;
        }).join('');

        $('#ocrExtractedGrid').html(html);

        const banner = $('#ocrAlertBanner');
        if (res.fallbackStatus === 'rate_limited') {
            banner
                .attr('class', 'alert alert-warning py-2 px-3 small mb-3')
                .html('<i class="bi bi-exclamation-triangle-fill me-1"></i>Hasil ditampilkan dari <strong>OCR Lokal</strong> (AI cadangan sedang batas kuota). Silakan periksa field yang ditandai kuning.');
        } else if (res.warning) {
            banner
                .attr('class', 'alert alert-warning py-2 px-3 small mb-3')
                .html(`<i class="bi bi-info-circle-fill me-1"></i>${escapeHtml(res.warning)}`);
        } else if (res.success) {
            banner
                .attr('class', 'alert alert-success py-2 px-3 small mb-3')
                .html('<i class="bi bi-check-circle-fill me-1"></i>Identitas KTP berhasil diekstrak secara lokal dan diisikan ke formulir. Anda tetap dapat menyunting kolom secara manual.');
        } else {
            banner.addClass('d-none');
        }
    }

    function flashAutofilledField($el) {
        $el.addClass('border-success');
        setTimeout(() => $el.removeClass('border-success'), 1800);
    }

    function applyOcrResultToForm(res, options = {}) {
        if (!res) return;
        const forceOverwrite = Boolean(options.overwriteManual);

        // Progressive non-blocking field population (strictly preserves NIK as 16-char string!)
        if (res.nik) {
            const $nik = $('#nik');
            if (forceOverwrite || !manualEditedFields.has('nik') || !$nik.val()) {
                $nik.val(String(res.nik));
                updateNikCounter();
                flashAutofilledField($nik);
            }
        }

        setTimeout(() => {
            if (res.name) {
                const $name = $('#name');
                if (forceOverwrite || !manualEditedFields.has('name') || !$name.val()) {
                    $name.val(res.name);
                    // Trigger username auto-suggestion if username not manually edited
                    $name.trigger('ocr:populated');
                    const currentUser = $('#username').val();
                    if (!currentUser) {
                        $name.trigger('input', [{ fromOcr: true }]);
                    }
                    flashAutofilledField($name);
                }
            }
        }, 45);

        setTimeout(() => {
            if (res.address) {
                const $addr = $('#address');
                if (forceOverwrite || !manualEditedFields.has('address') || !$addr.val()) {
                    $addr.val(res.address);
                    flashAutofilledField($addr);
                }
            }
            scheduleAutosave();
        }, 90);
    }

    async function processOCRWithFile(file, options = {}) {
        if (ocrInFlight) return;
        const forceRescan = Boolean(options.forceRescan);
        const skipDraftUpload = Boolean(options.skipDraftUpload);

        // Skip PDF documents cleanly without error
        if (file && file.type && file.type.includes('pdf')) {
            $('#ocrPreviewArea').addClass('d-none');
            return;
        }

        ocrInFlight = true;
        const btn = $('#btnScanKtp');
        const rescanBtn = $('#btnRescanKtp');
        const originalHtml = '<i class="bi bi-qr-code-scan me-1"></i>Scan KTP';
        btn.prop('disabled', true).html('<span class="spinner-border spinner-border-sm me-1"></span>Memindai...');
        rescanBtn.prop('disabled', true);

        try {
            // 1. Immediate KTP image preview (0ms main-thread non-blocking ObjectURL)
            if (file) {
                if (lastPreviewObjectUrl) {
                    try { URL.revokeObjectURL(lastPreviewObjectUrl); } catch (_) {}
                }
                lastPreviewObjectUrl = URL.createObjectURL(file);
                $('#ocrImgPreview').attr('src', lastPreviewObjectUrl);
            } else if (state.draftFiles.ktp_file && state.draftFiles.ktp_file.previewUrl) {
                $('#ocrImgPreview').attr('src', state.draftFiles.ktp_file.previewUrl);
            }
            $('#ocrPreviewArea').removeClass('d-none');
            $('#ocrAlertBanner').addClass('d-none');

            // 2. Save KTP to private draft storage once (unless already saved!)
            if (file && !skipDraftUpload) {
                setOcrStage('Menyimpan dokumen KTP ke penyimpanan privat...', 25);
                await uploadFileToDraft('ktp_file', file);
            }

            // 3. Prepare compact, crisp <= 1150px JPEG frame (~140-230 KB) when scanning a newly picked file;
            //    or scan saved draft file directly on server (0 upload bytes, decoded in ~15ms via pure-JS jpeg-js!)
            setOcrStage('Menjalankan ekstraksi PaddleOCR Mobile Lokal...', 60);

            let ocrFrameFile = null;
            if (file && file.type && file.type.startsWith('image/') && !file.type.includes('pdf')) {
                ocrFrameFile = await normalizeImageViaCanvas(file, { maxDim: 1150, mimeType: 'image/jpeg', quality: 0.90 });
                if (ocrFrameFile && ocrFrameFile.size > 820 * 1024) {
                    const compactJpg = await normalizeImageViaCanvas(file, { maxDim: 1024, mimeType: 'image/jpeg', quality: 0.82 });
                    if (compactJpg) ocrFrameFile = compactJpg;
                }
            }

            const fetchWithTimeout = async (url, opts, timeoutMs = 35000) => {
                const controller = typeof AbortController === 'function' ? new AbortController() : null;
                const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
                try {
                    return await fetch(url, controller ? { ...opts, signal: controller.signal } : opts);
                } catch (fetchErr) {
                    if (fetchErr && fetchErr.name === 'AbortError') {
                        throw new Error('Permintaan OCR melebihi batas waktu 35 detik. Silakan klik Scan Ulang.');
                    }
                    throw fetchErr;
                } finally {
                    if (timer) clearTimeout(timer);
                }
            };

            const sendOcrRequestOnce = async () => {
                if (state.draftToken && state.draftFiles.ktp_file && (!file || !skipDraftUpload)) {
                    // Draft already saved on server disk -> 0 bytes upload, instant local PaddleOCR!
                    const resp = await fetchWithTimeout('/admin/billing/api/ocr/scan-ktp', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Accept': 'application/json',
                            'X-Requested-With': 'XMLHttpRequest'
                        },
                        credentials: 'same-origin',
                        body: JSON.stringify({
                            draft_token: state.draftToken,
                            force_rescan: forceRescan
                        })
                    });
                    return parseApiJsonSafe(resp, 'OCR Server');
                }
                if (ocrFrameFile || file) {
                    const fd = new FormData();
                    fd.append('ktp_file', ocrFrameFile || file);
                    if (state.draftToken) fd.append('draft_token', state.draftToken);
                    fd.append('force_rescan', forceRescan ? 'true' : 'false');
                    const resp = await fetchWithTimeout('/admin/billing/api/ocr/scan-ktp', {
                        method: 'POST',
                        headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                        credentials: 'same-origin',
                        body: fd
                    });
                    return parseApiJsonSafe(resp, 'OCR Server');
                }
                return null;
            };

            let responseJson = null;
            try {
                responseJson = await sendOcrRequestOnce();
            } catch (firstErr) {
                if (firstErr && firstErr.retryable) {
                    setOcrStage('Menyambungkan ulang ke engine OCR lokal...', 75);
                    await new Promise((r) => setTimeout(r, 1200));
                    responseJson = await sendOcrRequestOnce();
                } else {
                    throw firstErr;
                }
            }

            setOcrStage('Memvalidasi field identitas & mengisi formulir...', 92);

            if (responseJson) {
                lastOcrResult = responseJson;
                renderEngineBadge(responseJson);
                renderExtractedKtpSummary(responseJson);
                if (responseJson.success) {
                    $('#btnApplyOcrFields').removeClass('d-none');
                    applyOcrResultToForm(responseJson, { overwriteManual: forceRescan });
                }
            }
        } catch (err) {
            $('#ocrAlertBanner')
                .attr('class', 'alert alert-danger py-2 px-3 small mb-3')
                .html(`<i class="bi bi-x-circle-fill me-1"></i>Gagal memproses OCR KTP: ${escapeHtml(err.message || 'Kesalahan jaringan')}. Silakan isi manual atau klik Scan Ulang.`);
        } finally {
            hideOcrStage();
            btn.prop('disabled', false).html(originalHtml);
            rescanBtn.prop('disabled', false);
            ocrInFlight = false;
        }
    }

    // -------------------------------------------------------------------------
    // Status Checkers (WhatsApp & MikroTik)
    // -------------------------------------------------------------------------
    function checkWaConnection() {
        const badge = $('#waStatusBadge');
        const textSpan = $('#waStatusText');
        $.get('/admin/billing/whatsapp-settings/status', function (res) {
            if (res.success && (res.rawStatus === 'connected' || res.whatsappStatus === 'Connected')) {
                badge.removeClass('status-pill-neutral status-pill-error').addClass('status-pill-ok');
                textSpan.text('WhatsApp: Terhubung');
            } else {
                badge.removeClass('status-pill-neutral status-pill-ok').addClass('status-pill-error');
                textSpan.text('WhatsApp: Terputus / Scan QR');
            }
        }).fail(function () {
            badge.removeClass('status-pill-neutral status-pill-ok').addClass('status-pill-error');
            textSpan.text('WhatsApp: Gagal cek status');
        });
    }

    window.checkRouterConnection = function (routerId) {
        const badge = $('#mikrotikStatusBadge');
        const textSpan = $('#mikrotikStatusText');
        if (!routerId) {
            badge.removeClass('status-pill-ok status-pill-error').addClass('status-pill-neutral');
            textSpan.text('Pilih Router untuk cek koneksi');
            return;
        }
        badge.removeClass('status-pill-ok status-pill-error').addClass('status-pill-neutral');
        textSpan.text('Mengecek Router...');
        $.get(`/admin/routers/${routerId}/status`, function (res) {
            if (res.success) {
                badge.removeClass('status-pill-neutral status-pill-error').addClass('status-pill-ok');
                textSpan.text('MikroTik: Terhubung');
            } else {
                badge.removeClass('status-pill-neutral status-pill-ok').addClass('status-pill-error');
                textSpan.text('MikroTik: Gagal (' + (res.message || 'Offline') + ')');
            }
        }).fail(function () {
            badge.removeClass('status-pill-neutral status-pill-ok').addClass('status-pill-error');
            textSpan.text('MikroTik: Gagal cek status');
        });
    };

    // -------------------------------------------------------------------------
    // Initialization & Event Bindings
    // -------------------------------------------------------------------------
    document.addEventListener('DOMContentLoaded', async function () {
        state.idempotencyKey = generateIdempotencyKey();
        const pendingInput = document.querySelector('input[name="pending_id"]');
        state.pendingId = pendingInput && pendingInput.value ? parseInt(pendingInput.value, 10) : null;

        // Default join_date to today if empty
        if (!$('#join_date').val()) {
            $('#join_date').val(new Date().toISOString().split('T')[0]);
        }

        // URL params auto-fill for OLT discovery
        const urlParams = new URLSearchParams(window.location.search);
        const sn = urlParams.get('sn');
        const olt_id = urlParams.get('olt_id');
        const port = urlParams.get('port');
        const onu_index = urlParams.get('onu_index');
        if (sn || olt_id || port || onu_index) {
            const checkProv = document.getElementById('enableProvisioning');
            if (checkProv) { checkProv.checked = true; window.toggleOltSection(); }
            if (sn) $('#onu_sn').val(sn);
            if (olt_id) $('#oltSelect').val(olt_id);
            if (port) $('#pon_port').val(port);
            if (onu_index) $('#onu_index').val(onu_index);
        }

        // Wizard Stepper clicks (allow jumping to completed or previous steps)
        document.querySelectorAll('.wizard-stepper-item').forEach((item) => {
            item.addEventListener('click', async () => {
                const targetStep = parseInt(item.dataset.step, 10);
                if (targetStep === state.currentStep) return;
                if (targetStep < state.currentStep || state.completedSteps.has(targetStep)) {
                    goToStep(targetStep);
                } else if (targetStep === state.currentStep + 1) {
                    await handleNextStep();
                }
            });
        });

        // Navigation buttons
        document.getElementById('btnNextStep')?.addEventListener('click', handleNextStep);
        document.getElementById('btnPrevStep')?.addEventListener('click', handlePrevStep);
        document.getElementById('btnBackToEdit')?.addEventListener('click', () => goToStep(4));
        document.getElementById('btnResetDraft')?.addEventListener('click', discardCurrentDraft);
        document.getElementById('btnDiscardRestoredDraft')?.addEventListener('click', discardCurrentDraft);

        // Review "Edit" buttons
        document.querySelectorAll('[data-edit-step]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const step = parseInt(btn.dataset.editStep, 10);
                if (step >= 1 && step <= 4) goToStep(step);
            });
        });

        // Form submit
        document.getElementById('registrationForm')?.addEventListener('submit', handleFinalSubmit);

        // Autosave on any input/change inside form
        const formEl = document.getElementById('registrationForm');
        if (formEl) {
            formEl.addEventListener('input', (e) => {
                if (e.target.type === 'file') return;
                e.target.classList.remove('is-invalid');
                scheduleAutosave();
            });
            formEl.addEventListener('change', (e) => {
                if (e.target.type === 'file') return;
                e.target.classList.remove('is-invalid');
                scheduleAutosave();
            });
        }

        // Flush draft on pagehide / tab close / refresh
        window.addEventListener('pagehide', flushAutosaveOnUnload);
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') flushAutosaveOnUnload();
        });

        // Name -> Username / Email auto-fill
        $('#name').on('input', function () {
            if (state.isRestoring) return;
            const name = $(this).val();
            const cleanUsername = name.toLowerCase().replace(/\s+/g, '').replace(/[^a-z0-9]/g, '');
            const usernameInput = $('#username');
            const emailInput = $('#email');

            if (!usernameInput.val() || usernameInput.data('auto')) {
                usernameInput.val(cleanUsername).trigger('input');
                usernameInput.data('auto', true);
            }
            if (!emailInput.val() || emailInput.data('auto')) {
                emailInput.val(cleanUsername ? cleanUsername + '@mail.com' : '');
                emailInput.data('auto', true);
            }
            generatePppoeUsername();
        });

        $('#username, #email').on('change', function () {
            if ($(this).val()) $(this).data('auto', false);
        });

        $('#username').on('input', function () {
            if (state.isRestoring) return;
            const pppoeEl = document.getElementById('pppoe_username');
            if (pppoeEl && pppoeEl.dataset.autoGenerated !== 'false') {
                pppoeEl.value = $(this).val();
            }
        });

        $('#pppoe_username').on('change', function () {
            this.dataset.autoGenerated = 'false';
        });

        $('select[name="coverage_area_id"]').on('change', generatePppoeUsername);

        // NIK numeric-only & counter
        $('#nik').on('input', function () {
            const digits = this.value.replace(/\D/g, '').slice(0, 16);
            if (digits !== this.value) this.value = digits;
            updateNikCounter();
        });

        // Phone sanitizer (delegated to MTBPhone when initialized)
        $('#phone').on('input countrychange', function () {
            if (window.MTBPhone && window.MTBPhone.getInstance(this)) {
                scheduleAutosave();
                return;
            }
            const cleaned = this.value.replace(/(?!^\+)[^\d]/g, '');
            if (cleaned !== this.value) this.value = cleaned;
        });

        // Lat/Lng -> sync map
        $('#lat, #lng').on('change', syncMapFromInputs);

        // Password visibility toggle
        $('#btnTogglePppoePass').on('click', function () {
            const input = document.getElementById('pppoe_password');
            const icon = this.querySelector('i');
            if (!input) return;
            if (input.type === 'password') {
                input.type = 'text';
                if (icon) icon.className = 'bi bi-eye-slash';
            } else {
                input.type = 'password';
                if (icon) icon.className = 'bi bi-eye';
            }
        });

        // Track genuine manual edits on identity fields so OCR never overwrites user edits unexpectedly
        ['name', 'nik', 'address'].forEach((id) => {
            $(`#${id}`).on('input', function (e, extra) {
                if (extra && extra.fromOcr) return;
                if (e.originalEvent) {
                    manualEditedFields.add(id);
                }
            });
        });

        // File inputs -> upload directly to private draft storage (and auto-run local KTP OCR immediately!)
        ['ktp_file', 'foto_rumah', 'foto_modem'].forEach((field) => {
            const input = document.getElementById(field);
            if (!input) return;
            input.addEventListener('change', async function () {
                const file = this.files && this.files[0];
                if (!file) return;
                if (field === 'ktp_file' && file.type && file.type.startsWith('image/')) {
                    await processOCRWithFile(file, { forceRescan: false, skipDraftUpload: false });
                } else {
                    await uploadFileToDraft(field, file);
                }
            });
        });

        // Delegated Replace / Remove file buttons
        document.addEventListener('click', (e) => {
            const replaceBtn = e.target.closest('[data-action="replace-file"]');
            if (replaceBtn) {
                const field = replaceBtn.dataset.field;
                const input = document.getElementById(field);
                if (input) input.click();
                return;
            }
            const removeBtn = e.target.closest('[data-action="remove-file"]');
            if (removeBtn) {
                const field = removeBtn.dataset.field;
                removeFileFromDraft(field);
            }
        });

        // Camera modal bindings
        $('#btnOpenCamera').on('click', () => window.openCameraFor('ktp_file'));
        $('#cameraModal').on('hidden.bs.modal', function () {
            if (state.cameraStream) {
                state.cameraStream.getTracks().forEach(t => t.stop());
                state.cameraStream = null;
            }
        });
        $('#btnCapturePhoto').on('click', function () {
            const video = document.getElementById('cameraVideo');
            const canvas = document.getElementById('ktpCanvas');
            const ctx = canvas.getContext('2d');
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            canvas.toBlob(async function (blob) {
                const target = state.currentCameraTarget || 'ktp_file';
                const file = new File([blob], `${target}_captured_${Date.now()}.jpg`, { type: 'image/jpeg' });
                if (cameraModalInstance) cameraModalInstance.hide();
                if (target === 'ktp_file') {
                    await processOCRWithFile(file);
                } else {
                    await uploadFileToDraft(target, file);
                    Swal.fire({ icon: 'success', title: 'Foto Tersimpan', text: 'Foto berhasil diambil dan disimpan ke draft.', timer: 1500, showConfirmButton: false });
                }
            }, 'image/jpeg', 0.9);
        });

        // Scan KTP & Rescan buttons (uses saved draft KTP directly without re-uploading when available)
        async function triggerKtpScanButton(forceRescan) {
            const fileInput = document.getElementById('ktp_file');
            const selectedFile = fileInput && fileInput.files && fileInput.files[0];
            const hasDraftKtp = Boolean(state.draftToken && state.draftFiles.ktp_file);

            if (hasDraftKtp && !selectedFile) {
                await processOCRWithFile(null, { forceRescan, skipDraftUpload: true });
                return;
            }
            if (selectedFile) {
                await processOCRWithFile(selectedFile, {
                    forceRescan,
                    skipDraftUpload: Boolean(hasDraftKtp)
                });
                return;
            }

            Swal.fire({ icon: 'warning', title: 'Pilih File KTP', text: 'Silakan pilih file atau ambil foto KTP terlebih dahulu.' });
        }

        $('#btnScanKtp').on('click', () => triggerKtpScanButton(false));
        $('#btnRescanKtp').on('click', () => triggerKtpScanButton(true));
        $('#btnApplyOcrFields').on('click', function () {
            if (lastOcrResult) {
                applyOcrResultToForm(lastOcrResult, { overwriteManual: true });
            }
        });

        // GPS button
        $('#btnGetGps').on('click', function () {
            const btn = $(this);
            const origHtml = btn.html();
            if (!navigator.geolocation) {
                Swal.fire({ icon: 'error', title: 'Tidak Mendukung', text: 'Browser Anda tidak mendukung fitur GPS.' });
                return;
            }
            btn.prop('disabled', true).html('<span class="spinner-border spinner-border-sm me-1"></span> Mencari GPS...');
            navigator.geolocation.getCurrentPosition(
                (pos) => {
                    const lat = pos.coords.latitude.toFixed(6);
                    const lng = pos.coords.longitude.toFixed(6);
                    $('#lat').val(lat);
                    $('#lng').val(lng);
                    setMapPin(parseFloat(lat), parseFloat(lng));
                    scheduleAutosave();
                    Swal.fire({ icon: 'success', title: 'Lokasi Ditemukan', text: `Koordinat: ${lat}, ${lng}`, timer: 1800, showConfirmButton: false });
                    btn.prop('disabled', false).html(origHtml);
                },
                (err) => {
                    let msg = 'Gagal mendapatkan lokasi. Pastikan GPS aktif dan izin diberikan.';
                    if (err.code === 1) msg = 'Izin lokasi ditolak oleh pengguna.';
                    Swal.fire({ icon: 'error', title: 'GPS Gagal', text: msg });
                    btn.prop('disabled', false).html(origHtml);
                },
                { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
            );
        });

        // PPPoE Search button (MikroTik)
        $('#btnCheckPppoe').on('click', function () {
            const username = $('#pppoe_username').val();
            const router_id = $('select[name="router_id"]').val();
            if (!username) {
                Swal.fire({ icon: 'warning', title: 'Oops...', text: 'Masukkan username PPPoE terlebih dahulu.' });
                return;
            }
            if (!router_id) {
                Swal.fire({ icon: 'warning', title: 'Oops...', text: 'Pilih router MikroTik terlebih dahulu.' });
                return;
            }

            const btn = $(this);
            const status = $('#pppoeStatus');
            const icon = btn.find('i');
            btn.prop('disabled', true);
            icon.removeClass('bi-search').addClass('spinner-border spinner-border-sm');
            status.hide().removeClass('text-success text-danger text-info');

            $.get(`/admin/billing/customers/pppoe-search/${encodeURIComponent(username)}?router_id=${encodeURIComponent(router_id)}`, function (res) {
                if (res.success && res.exists) {
                    const user = res.user;
                    $('#pppoe_password').val(user.password || '');
                    if (user['remote-address']) $('input[name="static_ip"]').val(user['remote-address']);
                    $('#pppoe_profile_hidden').val(user.profile || '');
                    status.html(`<i class="bi bi-check-circle-fill me-1"></i>Terdaftar di MikroTik (${escapeHtml(user.profile)})`).addClass('text-success').fadeIn();
                    scheduleAutosave();
                } else if (res.success && !res.exists) {
                    status.html(`<i class="bi bi-plus-circle-fill me-1"></i>User baru (belum ada di MikroTik)`).addClass('text-info').fadeIn();
                    $('#pppoe_profile_hidden').val('');
                } else {
                    status.html(`<i class="bi bi-exclamation-triangle-fill me-1"></i>Gagal cek: ${escapeHtml(res.message)}`).addClass('text-danger').fadeIn();
                }
            }).fail(function () {
                status.html(`<i class="bi bi-exclamation-triangle-fill me-1"></i>Error koneksi API MikroTik`).addClass('text-danger').fadeIn();
            }).always(function () {
                btn.prop('disabled', false);
                icon.removeClass('spinner-border spinner-border-sm').addClass('bi-search');
            });
        });

        // Static IP Conflict Check button
        $('#btnCheckStaticIp').on('click', async function () {
            const ip = ($('#static_ip').val() || '').trim();
            const status = $('#staticIpStatus');
            if (!ip) {
                status.html('<span class="text-muted">Kosong (menggunakan IP dinamis dari pool).</span>');
                return;
            }
            status.html('<span class="text-muted"><span class="spinner-border spinner-border-sm me-1"></span>Memeriksa IP...</span>');
            try {
                const q = state.pendingId ? `&pending_id=${state.pendingId}` : '';
                const resp = await fetch(`/admin/billing/customers/register/check-static-ip?ip=${encodeURIComponent(ip)}${q}`, { credentials: 'same-origin' });
                const json = await resp.json();
                if (!json.valid) {
                    status.html(`<span class="text-danger"><i class="bi bi-x-circle-fill me-1"></i>${escapeHtml(json.message)}</span>`);
                } else if (json.conflict) {
                    status.html(`<span class="text-danger"><i class="bi bi-exclamation-triangle-fill me-1"></i>${escapeHtml(json.message)}</span>`);
                } else {
                    status.html(`<span class="text-success"><i class="bi bi-check-circle-fill me-1"></i>${escapeHtml(json.message)}</span>`);
                }
            } catch (_) {
                status.html('<span class="text-danger">Gagal memeriksa konflik IP.</span>');
            }
        });

        // Router status listener
        const routerSelect = $('select[name="router_id"]');
        routerSelect.on('change', function () {
            window.checkRouterConnection($(this).val());
        });

        // Initial UI & status checks
        updateNikCounter();
        renderAllFilePreviews();
        updateStepperUI();
        checkWaConnection();
        if (routerSelect.val()) window.checkRouterConnection(routerSelect.val());
        if ($('#packageSelect').val() && !$('#invoiceAmount').val()) window.handlePackageChange();

        // Restore active draft from backend SQLite
        await restoreActiveDraft();
    });
})();
