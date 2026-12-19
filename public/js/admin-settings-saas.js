/**
 * MediaTechBilling — Modern SaaS System Settings Controller
 * Preserves 100% of existing configuration keys, masked secret behavior,
 * and backend endpoints while adding:
 * - Structured sub-section grouping for all 10 modules
 * - Real Global Search Settings across all categories
 * - Dirty-state tracking + Sticky Save Bar + Reset Form
 * - Live FCM Status, Live DB Telemetry
 * - Trouble Report Tag Editor + Customer Preview
 * - Sidebar Visibility Batch Controls (Enable All / Disable All / Reset Default)
 */
(function () {
    'use strict';

    const ACTIVE_SECTION = window.SETTINGS_ACTIVE_SECTION || 'umum';

    const HIDDEN_KEYS = [
        'pppoe_notifications.monitorInterval', 'reconnect_interval',
        'log_level', 'rx_power_notification_interval', 'whatsapp_log_level',
        'pppoe_monitor_interval', 'server_port', 'whatsapp_session_path',
        'admin_enabled', 'admin_username', 'admin_password', 'admin_phone_number',
        'customer_otp_enabled',
        'logo_filename', 'sidebar_logo_filename', '_cached', '_dummy', '_error', '_loadTime', 'section_',
        'payment_', 'invoice_', 'payment_gateway', 'telegram_bot.bot_token',
        'active_section_identifier', 'mikrotik', 'radius', 'user_auth_mode',
        'whatsapp_daily_count', 'admins', 'genieacs_'
    ];

    const CATEGORY_MAP = {
        'whatsapp_': 'whatsapp',
        'wablas': 'whatsapp',
        'meta_api': 'whatsapp',
        'rx_power_': 'notifikasi',
        'rxpower_': 'notifikasi',
        'offline_notification_': 'notifikasi',
        'offline_device_threshold_hours': 'notifikasi',
        'pppoe_notifications.': 'notifikasi',
        'push_on_': 'notifikasi',
        'olt_notifications_': 'notifikasi',
        'auto_suspension': 'otomasi',
        'auto_restoration': 'otomasi',
        'suspension_': 'otomasi',
        'voucher_cleanup.': 'otomasi',
        'otp_': 'otomasi',
        'customerPortalOtp': 'otomasi',
        'technicianPortalOtp': 'otomasi',
        'zte_provisioning_': 'otomasi',
        'billing_': 'otomasi',
        'mikrotik_backup_schedule': 'otomasi',
        'trouble_report.': 'trouble',
        'telegram_bot.': 'telegram',
        'sidebar_visibility': 'sidebar',
        'bot_ai.': 'bot_ai'
    };

    // Sub-group assignment per key inside each section
    const SUBGROUP_RULES = {
        umum: (k) => {
            if (k.startsWith('company_') || k.startsWith('contact_') || k === 'app_name' || k === 'footer_info' || k === 'default_email_domain' || k.startsWith('app_version') || k.startsWith('version_') || k === 'build_number') return 'umum_company';
            if (k.startsWith('technician_')) return 'umum_technician';
            if (k.startsWith('server_') || k === 'app_base_url') return 'umum_server';
            if (k.startsWith('sch_') || k === 'broadcast_auto_enabled') return 'umum_scheduler';
            if (k === 'security_2fa_master_enabled') return 'umum_security';
            return 'umum_network';
        },
        whatsapp: (k) => (k.startsWith('whatsapp_rate_limit') ? 'whatsapp_ratelimit' : 'whatsapp_gateway'),
        notifikasi: (k) => {
            if (k.startsWith('pppoe_notifications.')) return 'notifikasi_pppoe';
            if (k.startsWith('push_on_')) return 'notifikasi_event';
            return 'notifikasi_network';
        },
        otomasi: (k) => {
            if (k === 'customerPortalOtp' || k === 'technicianPortalOtp' || k.startsWith('otp_')) return 'otomasi_otp';
            if (k.startsWith('auto_suspension') || k.startsWith('auto_restoration') || k.startsWith('suspension_')) return 'otomasi_suspension';
            if (k.startsWith('voucher_cleanup.') || k === 'mikrotik_backup_schedule') return 'otomasi_tasks';
            return 'otomasi_billing';
        },
        trouble: (k) => {
            if (k === 'trouble_report.enabled') return 'trouble_general';
            if (k === 'trouble_report.categories') return 'trouble_categories';
            return 'trouble_automation';
        },
        telegram: () => 'telegram_config',
        sidebar: () => 'sidebar_menus'
    };

    const FIELD_METADATA = {
        company_header: { label: 'Company Header / Name', help: 'Nama perusahaan yang tampil pada header, invoice, dan notifikasi.' },
        app_name: { label: 'App Name', help: 'Nama aplikasi portal billing.' },
        footer_info: { label: 'Footer Info', help: 'Teks footer pada portal dan cetakan tagihan.' },
        default_email_domain: { label: 'Default Email Domain', help: 'Domain email otomatis saat registrasi pelanggan.' },
        main_interface: { label: 'Main Interface', help: 'Interface utama router untuk pemantauan trafik.' },
        pppoe_monitor_enable: { label: 'PPPoE Monitor Enable', help: 'Aktifkan pemantauan sesi PPPoE aktif secara berkala.' },
        server_host: { label: 'Server Host', help: 'Domain atau IP publik server billing.' },
        server_protocol: { label: 'Server Protocol', help: 'Protokol akses server (http atau https).' },
        app_base_url: { label: 'App Base URL', help: 'URL penuh aplikasi untuk tautan callback dan notifikasi.' },
        'whatsapp_rate_limit.maxMessagesPerBatch': { label: 'Max Messages Per Batch', unit: 'pesan' },
        'whatsapp_rate_limit.delayBetweenBatches': { label: 'Delay Between Batches', unit: 'ms' },
        'whatsapp_rate_limit.delayBetweenMessages': { label: 'Delay Between Messages', unit: 'ms' },
        'whatsapp_rate_limit.maxRetries': { label: 'Max Retries', unit: 'kali' },
        'whatsapp_rate_limit.dailyMessageLimit': { label: 'Daily Message Limit', unit: 'pesan/hari' },
        rx_power_warning: { label: 'RX Power Warning', unit: 'dBm', help: 'Batas redaman sinyal optik peringatan (mis. -25).' },
        rx_power_critical: { label: 'RX Power Critical', unit: 'dBm', help: 'Batas redaman sinyal optik kritis (mis. -28).' },
        rx_power_warning_interval_hours: { label: 'RX Power Warning Interval', unit: 'jam' },
        offline_device_threshold_hours: { label: 'Offline Device Threshold', unit: 'jam' },
        customerPortalOtp: { label: 'Customer Portal OTP', help: 'Wajibkan verifikasi kode OTP WhatsApp saat pelanggan login.' },
        technicianPortalOtp: { label: 'Technician Portal OTP', help: 'Aktifkan login via OTP WhatsApp di Portal Teknisi. Jika dimatikan, teknisi login memakai Password.' },
        otp_length: { label: 'OTP Length', unit: 'digit' },
        otp_expiry_minutes: { label: 'OTP Expiry', unit: 'menit' },
        suspension_grace_period_days: { label: 'Suspension Grace Period', unit: 'hari' },
        auto_suspension_time: { label: 'Auto Suspension Time', help: 'Jam eksekusi isolir otomatis harian (HH:MM).' },
        auto_suspension_enabled: { label: 'Auto Suspension Enabled', help: 'Aktifkan isolir otomatis pelanggan menunggak.' },
        suspension_bandwidth_limit: { label: 'Suspension Bandwidth Limit', help: 'Limit bandwidth saat status isolir aktif.' },
        billing_api_token: { label: 'Billing API Token', help: 'Token API internal (masked). Kosongkan/biarkan masked untuk mempertahankan.' },
        'trouble_report.enabled': { label: 'Trouble Report Enabled', help: 'Aktifkan fitur pelaporan gangguan oleh pelanggan.' },
        'trouble_report.auto_ticket': { label: 'Trouble Report Auto Ticket', help: 'Buat tiket gangguan otomatis dari laporan pelanggan.' },
        'sidebar_visibility.customer_management': { label: 'Customer Management', help: 'Menu database pelanggan, registrasi baru, dan persetujuan.' },
        'sidebar_visibility.invoice_management': { label: 'Invoice Management', help: 'Menu daftar tagihan, invoice otomatis, dan verifikasi pembayaran.' },
        'sidebar_visibility.finance': { label: 'Finance & Accounting', help: 'Menu laporan keuangan, pengeluaran, kolektor, dan kasir.' },
        'sidebar_visibility.network_mikrotik': { label: 'Network MikroTik', help: 'Menu router MikroTik, PPPoE, hotspot, dan trafik.' },
        'sidebar_visibility.inventory_network': { label: 'Inventory Network', help: 'Menu ODP, kabel, OLT, dan peta jaringan.' },
        'sidebar_visibility.ai_automation': { label: 'AI Automation', help: 'Menu chatbot AI, broadcast otomatis, dan otomasi.' },
        'sidebar_visibility.settings_layanan': { label: 'Settings & Services', help: 'Menu pengaturan sistem, WhatsApp, dan layanan.' }
    };

    // Global Search Index covering all 10 categories
    const STATIC_SEARCH_ITEMS = [
        { key: 'company_header', label: 'Company Name / Header', section: 'umum', sectionLabel: 'Umum' },
        { key: 'app_name', label: 'App Name & Branding Logo', section: 'umum', sectionLabel: 'Umum' },
        { key: 'main_interface', label: 'Main Interface & PPPoE Monitor', section: 'umum', sectionLabel: 'Umum' },
        { key: 'technician_group_id', label: 'Technician Numbers & Group ID', section: 'umum', sectionLabel: 'Umum' },
        { key: 'app_base_url', label: 'Server Host, Protocol & Base URL', section: 'umum', sectionLabel: 'Umum' },
        { key: 'sch_on_iso', label: 'Scheduler Broadcast & Isolir (SCH)', section: 'umum', sectionLabel: 'Umum' },
        { key: 'security_2fa_master_enabled', label: 'Admin Security & Dual 2FA', section: 'umum', sectionLabel: 'Umum' },
        { key: 'whatsapp_rate_limit.maxMessagesPerBatch', label: 'WhatsApp Rate Limit & Batching', section: 'whatsapp', sectionLabel: 'WhatsApp' },
        { key: 'whatsapp_keep_alive', label: 'WhatsApp Keep Alive & QR Scanner', section: 'whatsapp', sectionLabel: 'WhatsApp' },
        { key: 'rx_power_warning', label: 'RX Power Warning & Critical', section: 'notifikasi', sectionLabel: 'Notifikasi' },
        { key: 'pppoe_notifications.enabled', label: 'PPPoE Login/Logout Notifications', section: 'notifikasi', sectionLabel: 'Notifikasi' },
        { key: 'push_on_payment_success', label: 'Event Push Notifications', section: 'notifikasi', sectionLabel: 'Notifikasi' },
        { key: 'fcmJsonInput', label: 'Firebase Cloud Messaging (FCM) Service Account', section: 'notifikasi', sectionLabel: 'Notifikasi' },
        { key: 'customerPortalOtp', label: 'Customer Portal OTP', section: 'otomasi', sectionLabel: 'Otomasi' },
        { key: 'technicianPortalOtp', label: 'Technician Portal OTP', section: 'otomasi', sectionLabel: 'Otomasi' },
        { key: 'auto_suspension_enabled', label: 'Auto Suspension & Grace Period', section: 'otomasi', sectionLabel: 'Otomasi' },
        { key: 'billing_api_token', label: 'Billing Automation & API Token', section: 'otomasi', sectionLabel: 'Otomasi' },
        { key: 'voucher_cleanup.enabled', label: 'Scheduled Tasks & Voucher Cleanup', section: 'otomasi', sectionLabel: 'Otomasi' },
        { key: 'trouble_report.categories', label: 'Trouble Report Categories & Auto Ticket', section: 'trouble', sectionLabel: 'Trouble Report' },
        { key: 'manual_bot_token', label: 'Telegram Bot Token & Test Message', section: 'telegram', sectionLabel: 'Telegram' },
        { key: 'btnDownloadBackup', label: 'Database Backup & Restore (.sqlite)', section: 'database', sectionLabel: 'Database' },
        { key: 'sidebar_visibility.customer_management', label: 'Sidebar Navigation Menu Visibility', section: 'sidebar', sectionLabel: 'Sidebar' },
        { key: '__update__', label: 'System Update & Deployment Center', section: 'update', sectionLabel: 'Update', directUrl: '/admin/update' }
    ];

    let initialSnapshot = {};
    let loadedRawData = {};
    let dynamicSearchItems = [...STATIC_SEARCH_ITEMS];
    let isDirty = false;
    let isSaving = false;
    let lastRenderedQr = null;

    function esc(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function formatLabel(key) {
        if (FIELD_METADATA[key]?.label) return FIELD_METADATA[key].label;
        return key.split(/[._]/).map((w) => w ? w.charAt(0).toUpperCase() + w.slice(1) : '').join(' ');
    }

    function getCategory(key) {
        for (const [prefix, cat] of Object.entries(CATEGORY_MAP)) {
            if (key.startsWith(prefix)) return cat;
        }
        return 'umum';
    }

    function isHiddenKey(key) {
        return HIDDEN_KEYS.some((hf) => key === hf || key.startsWith(hf));
    }

    function parseBooleanExplicit(val) {
        if (typeof val === 'boolean') return val;
        if (typeof val === 'string') {
            const norm = val.trim().toLowerCase();
            if (norm === 'true') return true;
            if (norm === 'false') return false;
        }
        return undefined;
    }

    function flattenObjectRaw(obj, prefix = '') {
        const out = [];
        Object.entries(obj || {}).forEach(([k, v]) => {
            const fullKey = prefix ? `${prefix}.${k}` : k;
            if (isHiddenKey(fullKey)) return;
            if (v && typeof v === 'object' && !Array.isArray(v)) {
                const subKeys = Object.keys(v);
                if (subKeys.length === 0) {
                    out.push([fullKey, '', Boolean(prefix)]);
                } else {
                    out.push(...flattenObjectRaw(v, fullKey));
                }
            } else {
                out.push([fullKey, v, Boolean(prefix)]);
            }
        });
        return out;
    }

    function flattenObject(obj) {
        const rawEntries = flattenObjectRaw(obj, '');
        const deduped = new Map();
        rawEntries.forEach(([fullKey, v, fromNested]) => {
            if (!deduped.has(fullKey) || fromNested) {
                const parsedBool = parseBooleanExplicit(v);
                deduped.set(fullKey, [fullKey, typeof parsedBool === 'boolean' ? parsedBool : v]);
            }
        });
        return Array.from(deduped.values());
    }

    window.showNotification = function (type, message) {
        const id = 'toast-' + Date.now();
        let icon = 'bi-info-circle-fill';
        let bg = 'text-bg-primary';
        if (type === 'success') { icon = 'bi-check-circle-fill'; bg = 'text-bg-success'; }
        if (type === 'danger' || type === 'error') { icon = 'bi-x-circle-fill'; bg = 'text-bg-danger'; }
        if (type === 'warning') { icon = 'bi-exclamation-triangle-fill'; bg = 'bg-warning text-dark'; }
        const title = type === 'success' ? 'Berhasil' : (type === 'danger' || type === 'error') ? 'Gagal' : 'Info';

        const html = `
            <div id="${id}" class="toast align-items-center ${bg} border-0 shadow-lg mb-2" role="alert" style="border-radius: 12px;">
                <div class="d-flex">
                    <div class="toast-body d-flex align-items-center gap-2 py-3 px-3">
                        <i class="${icon} fs-5"></i>
                        <div><strong class="d-block">${title}</strong><span class="small">${esc(message)}</span></div>
                    </div>
                    <button type="button" class="btn-close ${type === 'warning' ? '' : 'btn-close-white'} me-3 m-auto" data-bs-dismiss="toast"></button>
                </div>
            </div>`;
        $('#toastContainer').append(html);
        const toastEl = document.getElementById(id);
        if (toastEl) {
            new bootstrap.Toast(toastEl, { delay: 4000 }).show();
            setTimeout(() => $(toastEl).remove(), 4500);
        }
    };

    // -------------------------------------------------------------------------
    // Global Dirty State & Sticky Save Bar
    // -------------------------------------------------------------------------
    function captureFormState() {
        const state = {};
        $('#settingsForm').find('input, select, textarea').each(function () {
            if (!this.name || this.type === 'file') return;
            if (this.type === 'checkbox') state[this.name] = this.checked;
            else if (this.type === 'radio') { if (this.checked) state[this.name] = this.value; }
            else state[this.name] = this.value;
        });
        return state;
    }

    function setDirtyState(dirty, statusText) {
        isDirty = dirty;
        const badge = document.getElementById('saveStateBadge');
        const btnSave = document.getElementById('btnSaveSettings');
        const btnReset = document.getElementById('btnResetSettings');

        if (badge) {
            badge.className = 'badge rounded-pill px-3 py-2 fw-semibold ' +
                (dirty ? 'bg-warning-subtle text-warning-emphasis border border-warning-subtle'
                    : 'bg-success-subtle text-success border border-success-subtle');
            badge.innerHTML = dirty
                ? `<i class="bi bi-dot fs-6"></i>${statusText || 'Unsaved Changes'}`
                : `<i class="bi bi-check-circle-fill me-1"></i>${statusText || 'Semua Tersimpan'}`;
        }
        if (btnSave) btnSave.disabled = !dirty || isSaving;
        if (btnReset) btnReset.disabled = !dirty || isSaving;
    }

    function checkDirty() {
        const current = captureFormState();
        const changed = Object.keys(current).some((k) => current[k] !== initialSnapshot[k]);
        setDirtyState(changed, changed ? 'Unsaved Changes' : 'Semua Tersimpan');
    }

    // -------------------------------------------------------------------------
    // Field Renderer (Modern SaaS Inputs, Toggles, Units, Masked Passwords)
    // -------------------------------------------------------------------------
    function renderFieldHtml(key, val) {
        const meta = FIELD_METADATA[key] || {};
        const label = formatLabel(key);
        const safeId = 'f_' + key.replace(/[^a-zA-Z0-9_]/g, '_');
        const cleanVal = (val === null || val === undefined || val === 'null') ? '' : String(val);
        const parsedBool = parseBooleanExplicit(val);
        const isBool = typeof parsedBool === 'boolean';

        // Special: Trouble Report Categories Tag Editor
        if (key === 'trouble_report.categories') {
            return `
                <div class="col-12" data-field-key="${esc(key)}">
                    <input type="hidden" name="${esc(key)}" id="${safeId}" value="${esc(cleanVal)}">
                    <div class="saas-field-label"><span>Daftar Kategori Gangguan</span><span class="small text-muted">Tekan Enter untuk menambah</span></div>
                    <div class="tag-editor-wrap mb-2" id="troubleTagContainer"></div>
                    <div class="input-group input-group-sm" style="max-width: 420px;">
                        <input type="text" id="newTroubleTagInput" class="form-control" placeholder="Tambah kategori baru (mis. Kabel Putus)...">
                        <button type="button" class="btn btn-primary fw-semibold" id="btnAddTroubleTag"><i class="bi bi-plus-lg me-1"></i>Tambah</button>
                    </div>
                    <div class="mt-3 p-3 rounded-3 border bg-light-subtle">
                        <div class="small fw-semibold text-muted mb-2"><i class="bi bi-eye me-1"></i>Pratinjau Pilihan di Portal Pelanggan:</div>
                        <div id="troubleCategoryPreview" class="d-flex flex-wrap gap-2"></div>
                    </div>
                </div>`;
        }

        // Special: WhatsApp Provider Select
        if (key === 'whatsapp_provider') {
            return `
                <div class="col-md-6" data-field-key="${esc(key)}">
                    <label class="saas-field-label" for="${safeId}">${esc(label)}</label>
                    <select class="form-select" name="${esc(key)}" id="${safeId}">
                        <option value="baileys" ${cleanVal === 'baileys' ? 'selected' : ''}>Baileys (Socket / Scan QR)</option>
                        <option value="meta" ${cleanVal === 'meta' ? 'selected' : ''}>Meta API Official</option>
                        <option value="wablas" ${cleanVal === 'wablas' ? 'selected' : ''}>Wablas.com API</option>
                    </select>
                </div>`;
        }

        // Special: ZTE Provisioning Key (Masked + Generate + Test)
        if (key === 'zte_provisioning_key') {
            return `
                <div class="col-12" data-field-key="${esc(key)}">
                    <label class="saas-field-label" for="${safeId}"><span>${esc(label)}</span><span class="badge bg-light text-muted border">Secret</span></label>
                    <div class="input-group">
                        <span class="input-group-text"><i class="bi bi-shield-lock"></i></span>
                        <input type="password" class="form-control font-monospace" name="${esc(key)}" id="${safeId}" value="${esc(cleanVal)}" autocomplete="new-password" placeholder="Opsional">
                        <button class="btn btn-outline-secondary" type="button" onclick="toggleSecretField('${safeId}', this)"><i class="bi bi-eye"></i></button>
                        <button class="btn btn-outline-primary fw-semibold" type="button" onclick="generateNewProvisioningKey('${safeId}')"><i class="bi bi-arrow-repeat me-1"></i>Generate</button>
                        <button class="btn btn-primary fw-semibold" type="button" id="btnTestZte"><i class="bi bi-broadcast me-1"></i>Test ZTE</button>
                    </div>
                </div>`;
        }

        // Boolean Toggle Switch
        if (isBool) {
            const checked = parsedBool === true;
            return `
                <div class="col-md-6" data-field-key="${esc(key)}">
                    <div class="saas-toggle-row">
                        <div>
                            <label class="fw-semibold text-main small d-block mb-0" style="cursor:pointer;" for="${safeId}">${esc(label)}</label>
                            ${meta.help ? `<span class="saas-field-help d-block mt-0">${esc(meta.help)}</span>` : ''}
                        </div>
                        <div class="form-check form-switch m-0">
                            <input class="form-check-input" type="checkbox" name="${esc(key)}" id="${safeId}" ${checked ? 'checked' : ''}>
                        </div>
                    </div>
                </div>`;
        }

        // Password / Token / Secret field
        const isSecret = /(password|pass|token|secret|api_key|private_key)/i.test(key);
        if (isSecret) {
            return `
                <div class="col-md-6" data-field-key="${esc(key)}">
                    <label class="saas-field-label" for="${safeId}">
                        <span>${esc(label)}</span>
                        <span class="badge bg-light text-muted border fw-normal">${cleanVal ? 'Tersimpan' : 'Optional'}</span>
                    </label>
                    <div class="input-group">
                        <input type="password" class="form-control font-monospace" name="${esc(key)}" id="${safeId}" value="${esc(cleanVal)}" autocomplete="new-password" placeholder="Optional — kosong/masked pertahankan nilai lama">
                        <button class="btn btn-outline-secondary" type="button" onclick="toggleSecretField('${safeId}', this)" title="Tampilkan/Sembunyikan"><i class="bi bi-eye"></i></button>
                    </div>
                    ${meta.help ? `<div class="saas-field-help">${esc(meta.help)}</div>` : ''}
                </div>`;
        }

        // Standard Input (with optional unit suffix)
        const colClass = (key.includes('address') || key.includes('notes') || key.includes('footer') || key.includes('persona')) ? 'col-12' : 'col-md-6';
        return `
            <div class="${colClass}" data-field-key="${esc(key)}">
                <label class="saas-field-label" for="${safeId}">
                    <span>${esc(label)}</span>
                    ${!cleanVal ? '<span class="small text-muted fw-normal">Optional</span>' : ''}
                </label>
                <div class="input-group">
                    <input type="text" class="form-control" name="${esc(key)}" id="${safeId}" value="${esc(cleanVal)}" placeholder="Optional">
                    ${meta.unit ? `<span class="input-group-text small text-muted">${esc(meta.unit)}</span>` : ''}
                </div>
                ${meta.help ? `<div class="saas-field-help">${esc(meta.help)}</div>` : ''}
            </div>`;
    }

    window.toggleSecretField = function (id, btn) {
        const el = document.getElementById(id);
        if (!el) return;
        const isPass = el.type === 'password';
        el.type = isPass ? 'text' : 'password';
        const icon = btn && btn.querySelector('i');
        if (icon) icon.className = isPass ? 'bi bi-eye-slash' : 'bi bi-eye';
    };

    window.generateNewProvisioningKey = function (inputId) {
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        let result = 'mediatech_';
        for (let i = 0; i < 24; i++) result += chars.charAt(Math.floor(Math.random() * chars.length));
        const el = document.getElementById(inputId);
        if (el) {
            el.value = result;
            el.type = 'text';
            $(el).trigger('input');
        }
        showNotification('info', 'Token baru dibuat. Klik "Simpan Perubahan" untuk menerapkan.');
    };

    // -------------------------------------------------------------------------
    // Trouble Report Tag Editor
    // -------------------------------------------------------------------------
    function initTroubleTagEditor() {
        const hidden = document.getElementById('f_trouble_report_categories');
        const container = document.getElementById('troubleTagContainer');
        const preview = document.getElementById('troubleCategoryPreview');
        if (!hidden || !container || !preview) return;

        function getTags() {
            return String(hidden.value || '').split(',').map((s) => s.trim()).filter(Boolean);
        }

        function setTags(tags) {
            hidden.value = tags.join(',');
            renderTags();
            checkDirty();
        }

        function renderTags() {
            const tags = getTags();
            container.innerHTML = tags.length
                ? tags.map((t, idx) => `<span class="tag-pill">${esc(t)}<button type="button" data-remove-tag="${idx}" aria-label="Hapus"><i class="bi bi-x"></i></button></span>`).join('')
                : '<span class="text-muted small">Belum ada kategori.</span>';
            preview.innerHTML = tags.length
                ? tags.map((t) => `<span class="badge bg-white text-dark border px-3 py-2 rounded-pill fw-medium">${esc(t)}</span>`).join('')
                : '<span class="text-muted small">Tidak ada pilihan kategori.</span>';
        }

        function addTag() {
            const inp = document.getElementById('newTroubleTagInput');
            if (!inp) return;
            const val = inp.value.trim().replace(/,/g, '');
            if (!val) return;
            const tags = getTags();
            if (!tags.includes(val)) {
                tags.push(val);
                setTags(tags);
            }
            inp.value = '';
        }

        container.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-remove-tag]');
            if (!btn) return;
            const idx = parseInt(btn.dataset.removeTag, 10);
            const tags = getTags();
            tags.splice(idx, 1);
            setTags(tags);
        });

        document.getElementById('btnAddTroubleTag')?.addEventListener('click', addTag);
        document.getElementById('newTroubleTagInput')?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); addTag(); }
        });

        renderTags();
    }

    // -------------------------------------------------------------------------
    // Load Settings Data & Populate Grouped Containers
    // -------------------------------------------------------------------------
    function populateSectionFields(data) {
        const flat = flattenObject(data);
        const ruleFn = SUBGROUP_RULES[ACTIVE_SECTION];

        // Clear skeletons
        document.querySelectorAll('[data-subgroup]').forEach((el) => { el.innerHTML = ''; });

        // Also enrich global search index with actual keys
        const seenKeys = new Set(STATIC_SEARCH_ITEMS.map((i) => i.key));
        const sectionNames = {
            umum: 'Umum', whatsapp: 'WhatsApp',
            notifikasi: 'Notifikasi', otomasi: 'Otomasi', trouble: 'Trouble Report',
            telegram: 'Telegram', database: 'Database', sidebar: 'Sidebar'
        };

        flat.forEach(([key, val]) => {
            const cat = getCategory(key);
            if (!seenKeys.has(key) && sectionNames[cat]) {
                dynamicSearchItems.push({ key, label: formatLabel(key), section: cat, sectionLabel: sectionNames[cat] });
                seenKeys.add(key);
            }
            if (cat !== ACTIVE_SECTION || !ruleFn) return;

            const subgroupId = ruleFn(key);
            const target = document.querySelector(`[data-subgroup="${subgroupId}"]`);
            if (target) {
                target.insertAdjacentHTML('beforeend', renderFieldHtml(key, val));
            }
        });

        // Show subtle empty message if any subgroup has no fields
        document.querySelectorAll('[data-subgroup]').forEach((el) => {
            if (!el.innerHTML.trim()) {
                el.innerHTML = '<div class="col-12 text-muted small">Tidak ada parameter tambahan pada grup ini.</div>';
            }
        });

        if (ACTIVE_SECTION === 'trouble') {
            initTroubleTagEditor();
        }

        if (ACTIVE_SECTION === 'whatsapp') {
            const p = $('#f_whatsapp_provider').val();
            if (p && p !== 'baileys') $('#wa-scanner-section').hide();
        }

        initialSnapshot = captureFormState();
        setDirtyState(false, 'Semua Tersimpan');

        // Focus field if navigated via Search (?focus=key)
        const focusKey = new URLSearchParams(window.location.search).get('focus');
        if (focusKey) {
            setTimeout(() => focusFieldByKey(focusKey), 150);
        }
    }

    function unwrapApiPayload(res) {
        if (res && typeof res === 'object' && res.success !== undefined && 'data' in res) {
            if (Array.isArray(res.data)) {
                return res.data.length > 0 ? res.data[0] : res;
            }
            if (res.data && typeof res.data === 'object') {
                return res.data;
            }
        }
        return res;
    }

    function loadSettings() {
        $.ajax({
            url: '/admin/settings/data',
            method: 'GET',
            cache: false,
            data: { _ts: Date.now() },
            headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' }
        }).done(function (res) {
            const data = unwrapApiPayload(res);
            loadedRawData = (data && typeof data === 'object') ? data : {};
            populateSectionFields(loadedRawData);
        }).fail(() => showNotification('danger', 'Gagal memuat pengaturan dari server.'));
    }

    function focusFieldByKey(key) {
        const el = document.querySelector(`[data-field-key="${key}"]`) || document.getElementById(key);
        if (!el) return;
        // Expand accordion if inside collapsed rate-limit panel
        const collapse = el.closest('.collapse');
        if (collapse && !collapse.classList.contains('show')) {
            new bootstrap.Collapse(collapse, { toggle: true });
        }
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.add('saas-field-highlight');
        setTimeout(() => el.classList.remove('saas-field-highlight'), 2200);
    }

    // -------------------------------------------------------------------------
    // Global Search Settings
    // -------------------------------------------------------------------------
    function initGlobalSearch() {
        const input = document.getElementById('globalSettingsSearch');
        const resultsBox = document.getElementById('globalSettingsSearchResults');
        if (!input || !resultsBox) return;

        input.addEventListener('input', function () {
            const q = this.value.trim().toLowerCase();
            if (!q) {
                resultsBox.classList.add('d-none');
                resultsBox.innerHTML = '';
                return;
            }
            const matches = dynamicSearchItems.filter((item) =>
                item.label.toLowerCase().includes(q) ||
                item.key.toLowerCase().includes(q) ||
                item.sectionLabel.toLowerCase().includes(q)
            ).slice(0, 10);

            if (matches.length === 0) {
                resultsBox.innerHTML = '<div class="p-3 text-muted small text-center">Pengaturan tidak ditemukan.</div>';
            } else {
                resultsBox.innerHTML = matches.map((m) => `
                    <a href="${m.directUrl || `/admin/settings?section=${encodeURIComponent(m.section)}&focus=${encodeURIComponent(m.key)}`}"
                       class="settings-search-item" data-search-section="${esc(m.section)}" data-search-key="${esc(m.key)}">
                        <div>
                            <div class="fw-semibold small">${esc(m.label)}</div>
                            <div class="text-muted" style="font-size:0.72rem;"><code>${esc(m.key)}</code></div>
                        </div>
                        <span class="badge bg-primary-subtle text-primary rounded-pill">${esc(m.sectionLabel)}</span>
                    </a>
                `).join('');
            }
            resultsBox.classList.remove('d-none');
        });

        resultsBox.addEventListener('click', (e) => {
            const link = e.target.closest('.settings-search-item');
            if (!link) return;
            const sec = link.dataset.searchSection;
            const key = link.dataset.searchKey;
            if (sec === ACTIVE_SECTION) {
                e.preventDefault();
                resultsBox.classList.add('d-none');
                input.value = '';
                focusFieldByKey(key);
            }
        });

        document.addEventListener('click', (e) => {
            if (!e.target.closest('.settings-search-box')) {
                resultsBox.classList.add('d-none');
            }
        });
    }

    // -------------------------------------------------------------------------
    // Live Telemetry Loaders (FCM Status, Database Info, WhatsApp Status)
    // -------------------------------------------------------------------------
    function loadFcmStatus() {
        if (ACTIVE_SECTION !== 'notifikasi') return;
        $.get('/admin/settings/fcm-status', function (res) {
            if (!res || !res.success || !res.status) return;
            const st = res.status;
            const badge = document.getElementById('fcmStatusBadge');
            if (badge) {
                if (st.initialized) {
                    badge.className = 'badge bg-success-subtle text-success border border-success-subtle rounded-pill px-3 py-2';
                    badge.innerHTML = '<i class="bi bi-check-circle-fill me-1"></i>Firebase Aktif';
                } else if (st.configured) {
                    badge.className = 'badge bg-danger-subtle text-danger border border-danger-subtle rounded-pill px-3 py-2';
                    badge.innerHTML = '<i class="bi bi-x-circle-fill me-1"></i>Gagal Inisialisasi';
                } else {
                    badge.className = 'badge bg-secondary-subtle text-secondary border rounded-pill px-3 py-2';
                    badge.innerHTML = '<i class="bi bi-dash-circle me-1"></i>Belum Dikonfigurasi';
                }
            }
            $('#fcmProjectIdText').text(st.projectId || '-');
            $('#fcmClientEmailText').text(st.clientEmail || '-');
            $('#fcmUpdatedText').text(st.initializedAt ? new Date(st.initializedAt).toLocaleString('id-ID') : '-');
            $('#fcmDevicesText').text(`${st.registeredDevices || 0} perangkat`);
        });
    }

    function loadDatabaseInfo() {
        if (ACTIVE_SECTION !== 'database') return;
        $.get('/admin/settings/database/info', function (res) {
            if (!res || !res.success || !res.info) return;
            const info = res.info;
            const mb = (info.sizeBytes / (1024 * 1024)).toFixed(2);
            $('#dbFilenameText').text(info.filename || 'billing.db');
            $('#dbSizeText').text(`${mb} MB`);
            if (info.logsDb && info.logsDb.attached) {
                $('#logsDbSizeText').text(`${info.logsDb.filename} (${info.logsDb.size_mb} MB · ${Number(info.logsDb.total_rows || 0).toLocaleString('id-ID')} baris)`);
            } else {
                $('#logsDbSizeText').text('Belum terpisah');
            }
            $('#dbWalText').text(String(info.walMode || '-').toUpperCase());
            $('#dbStatsText').text(`${info.customersCount} pelanggan · ${info.invoicesCount} invoice`);
            if (info.latestBackup) {
                const bMb = (info.latestBackup.sizeBytes / (1024 * 1024)).toFixed(2);
                $('#dbLatestBackupText').text(`${new Date(info.latestBackup.createdAt).toLocaleString('id-ID')} (${bMb} MB)`);
            } else {
                $('#dbLatestBackupText').text('Belum ada backup lokal di folder backups/');
            }
        });
    }

    function fmtTimeShort(iso) {
        if (!iso) return '-';
        const d = new Date(iso);
        return isNaN(d.getTime()) ? String(iso) : d.toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function updateWAStatus() {
        if (ACTIVE_SECTION !== 'whatsapp') return;
        $.get('/admin/settings/wa-status', function (res) {
            const statusDiv = $('#wa-status');
            const errorBox = $('#wa-error-box');
            const canonical = res.state || (res.connected ? 'CONNECTED' : 'DISCONNECTED');
            const badgeMap = {
                CONNECTED: 'bg-success-subtle text-success border-success-subtle',
                CONNECTING: 'bg-info-subtle text-info-emphasis border-info-subtle',
                RECONNECTING: 'bg-warning-subtle text-warning-emphasis border-warning-subtle',
                RECOVERY_REQUIRED: 'bg-warning-subtle text-warning-emphasis border-warning-subtle',
                DISCONNECTED: 'bg-secondary-subtle text-secondary border-secondary-subtle',
                LOGGED_OUT: 'bg-danger-subtle text-danger border-danger-subtle',
                SESSION_INVALID: 'bg-danger-subtle text-danger border-danger-subtle'
            };
            const badgeCls = badgeMap[canonical] || badgeMap.DISCONNECTED;

            // Update telemetry fields if present
            $('#waTelPhone').text(res.phoneNumber ? `+${res.phoneNumber}` : '-');
            $('#waTelConnectedAt').text(fmtTimeShort(res.lastConnectedAt || res.connectedSince));
            $('#waTelHeartbeat').text(fmtTimeShort(res.lastHeartbeatAt));
            const qTotal = res.queue ? (res.queue.total || 0) : 0;
            const wkActive = res.worker && res.worker.running ? 'Aktif' : 'Siaga';
            $('#waTelWorkerQueue').text(`${wkActive} • ${qTotal} antrean`);
            if (Array.isArray(res.reconnectHistory) && res.reconnectHistory.length > 0) {
                $('#waTelHistory').html(res.reconnectHistory.map((ev) =>
                    `<div>[${esc(fmtTimeShort(ev.at))}] <b>${esc(ev.state || ev.event)}</b>${ev.statusCode ? ` (${esc(ev.statusCode)})` : ''}${ev.detail ? ` - ${esc(ev.detail)}` : ''}</div>`
                ).join(''));
            }

            if (res.connected) {
                lastRenderedQr = null;
                statusDiv.html(`<span class="badge ${badgeCls} border rounded-pill px-3 py-2"><i class="bi bi-check-circle-fill me-1"></i>CONNECTED (${esc(res.phoneNumber || 'Aktif')})</span>`);
                $('#wa-qr-container').addClass('d-none');
                errorBox.addClass('d-none').text('');
            } else if (res.qrDataUrl || res.qr) {
                statusDiv.html(`<span class="badge ${badgeCls} border rounded-pill px-3 py-2"><i class="bi bi-qr-code-scan me-1"></i>CONNECTING — Menunggu Scan QR</span>`);
                $('#wa-qr-container').removeClass('d-none');
                errorBox.addClass('d-none').text('');
                const qrKey = res.qr || res.qrDataUrl;
                if (qrKey !== lastRenderedQr) {
                    lastRenderedQr = qrKey;
                    $('#wa-qr-div').empty();
                    if (res.qrDataUrl) {
                        $('#wa-qr-div').html(`<img src="${res.qrDataUrl}" alt="QR Code WhatsApp" style="width:210px;height:210px;display:block;">`);
                    } else if (typeof QRCode !== 'undefined') {
                        new QRCode(document.getElementById('wa-qr-div'), { text: res.qr, width: 210, height: 210 });
                    }
                }
            } else {
                lastRenderedQr = null;
                $('#wa-qr-container').addClass('d-none');
                statusDiv.html(`<span class="badge ${badgeCls} border rounded-pill px-3 py-2"><i class="bi bi-plug me-1"></i>${esc(canonical)}${res.reconnectAttempt ? ` (#${res.reconnectAttempt})` : ''}</span>`);
                if (res.lastError) {
                    const transient = canonical === 'RECONNECTING' || canonical === 'RECOVERY_REQUIRED';
                    errorBox.removeClass('d-none alert-danger alert-warning').addClass(transient ? 'alert-warning' : 'alert-danger').text(res.lastError);
                } else {
                    errorBox.addClass('d-none').text('');
                }
            }
        });
    }

    // -------------------------------------------------------------------------
    // Init & Event Handlers
    // -------------------------------------------------------------------------
    $(function () {
        initGlobalSearch();
        loadSettings();
        loadFcmStatus();
        loadDatabaseInfo();

        if (ACTIVE_SECTION === 'whatsapp') {
            updateWAStatus();
            setInterval(updateWAStatus, 4000);
        }

        // Track dirty state on any form input/change
        $('#settingsForm').on('input change', 'input, select, textarea', checkDirty);

        // Mobile section selector
        $('#mobileSectionSelect').on('change', function () {
            const val = $(this).val();
            if (val === 'update') window.location.href = '/admin/update';
            else window.location.href = `/admin/settings?section=${encodeURIComponent(val)}`;
        });

        // Reset Form to last saved values
        $('#btnResetSettings').on('click', function () {
            populateSectionFields(loadedRawData);
            if ($('#manual_bot_token').length && initialSnapshot['telegram_bot.bot_token'] !== undefined) {
                $('#manual_bot_token').val(initialSnapshot['telegram_bot.bot_token']);
            }
            showNotification('info', 'Perubahan dibatalkan dan dikembalikan ke konfigurasi tersimpan.');
        });

        // Save Settings Form (JSON payload preserving native boolean true/false + backend state sync)
        $('#settingsForm').on('submit', function (e) {
            e.preventDefault();
            if (isSaving) return;
            isSaving = true;
            const btn = $('#btnSaveSettings');
            const origHtml = btn.html();
            btn.prop('disabled', true).html('<span class="spinner-border spinner-border-sm me-2"></span>Menyimpan...');
            setDirtyState(true, 'Saving...');

            const formData = captureFormState();
            $.ajax({
                url: '/admin/settings/save',
                method: 'POST',
                contentType: 'application/json; charset=utf-8',
                dataType: 'json',
                cache: false,
                data: JSON.stringify(formData)
            })
                .done((res) => {
                    const unwrapped = unwrapApiPayload(res);
                    const confirmed = (res && res.settings) || (unwrapped && unwrapped.settings) || null;
                    if (confirmed && typeof confirmed === 'object') {
                        loadedRawData = confirmed;
                        populateSectionFields(loadedRawData);
                        if ($('#manual_bot_token').length && confirmed.telegram_bot && typeof confirmed.telegram_bot.bot_token === 'string') {
                            $('#manual_bot_token').val(confirmed.telegram_bot.bot_token);
                        }
                    }
                    initialSnapshot = captureFormState();
                    setDirtyState(false, 'Saved');
                    showNotification('success', (res && res.message) || 'Pengaturan berhasil disimpan!');
                })
                .fail((err) => {
                    setDirtyState(true, 'Save Failed');
                    showNotification('danger', 'Gagal menyimpan: ' + (err.responseJSON?.error || err.responseJSON?.message || err.statusText));
                })
                .always(() => {
                    isSaving = false;
                    btn.html(origHtml);
                    checkDirty();
                });
        });

        // Logo Upload
        $('#btnUploadLogo').on('click', function () {
            const file = $('#logoInput')[0]?.files?.[0];
            if (!file) return showNotification('warning', 'Pilih file gambar logo terlebih dahulu.');
            const fd = new FormData();
            fd.append('logo', file);
            const btn = $(this).prop('disabled', true).html('<span class="spinner-border spinner-border-sm"></span>');
            $.ajax({
                url: '/admin/settings/upload-logo', type: 'POST', data: fd, contentType: false, processData: false,
                success: (res) => {
                    showNotification('success', 'Logo sistem berhasil diperbarui.');
                    if (res.filename) $('#logoPreview').attr('src', `/img/${res.filename}?v=${Date.now()}`);
                },
                error: () => showNotification('danger', 'Gagal mengunggah logo.'),
                complete: () => btn.prop('disabled', false).html('<i class="bi bi-upload me-1"></i>Upload')
            });
        });

        // Sidebar Logo Upload (Ikon 1:1 khusus sidebar)
        $('#btnUploadSidebarLogo').on('click', function () {
            const file = $('#sidebarLogoInput')[0]?.files?.[0];
            if (!file) return showNotification('warning', 'Pilih file gambar logo sidebar terlebih dahulu.');
            const fd = new FormData();
            fd.append('sidebar_logo', file);
            const btn = $(this).prop('disabled', true).html('<span class="spinner-border spinner-border-sm"></span>');
            $.ajax({
                url: '/admin/settings/upload-sidebar-logo', type: 'POST', data: fd, contentType: false, processData: false,
                success: (res) => {
                    showNotification('success', 'Logo sidebar berhasil diperbarui.');
                    if (res.filename) {
                        const url = `/img/${encodeURIComponent(res.filename)}?v=${Date.now()}`;
                        $('#sidebarLogoPreview').attr('src', url).removeClass('d-none');
                        $('#sidebarLogoFallback').addClass('d-none');
                        $('#btnResetSidebarLogo').removeClass('d-none');
                        // Update live sidebar logo on current page
                        $('.sidebar-brand .brand-icon-box, .d-md-none .brand-icon-box').each(function () {
                            const $box = $(this).addClass('brand-logo-custom');
                            let $img = $box.find('img.brand-logo-img');
                            if (!$img.length) {
                                $img = $('<img class="brand-logo-img" alt="Logo">').prependTo($box);
                            }
                            $img.attr('src', url).show();
                            $box.find('i.bi').addClass('d-none');
                        });
                    }
                },
                error: (xhr) => showNotification('danger', xhr?.responseJSON?.error || 'Gagal mengunggah logo sidebar.'),
                complete: () => btn.prop('disabled', false).html('<i class="bi bi-upload me-1"></i>Upload')
            });
        });

        // Reset Sidebar Logo ke default
        $('#btnResetSidebarLogo').on('click', function () {
            const btn = $(this).prop('disabled', true);
            $.post('/admin/settings/reset-sidebar-logo', () => {
                showNotification('success', 'Logo sidebar dikembalikan ke ikon default.');
                $('#sidebarLogoPreview').attr('src', '').addClass('d-none');
                $('#sidebarLogoFallback').removeClass('d-none');
                $('#sidebarLogoInput').val('');
                btn.addClass('d-none');
                $('.sidebar-brand .brand-icon-box, .d-md-none .brand-icon-box').each(function () {
                    const $box = $(this).removeClass('brand-logo-custom');
                    $box.find('img.brand-logo-img').remove();
                    $box.find('i.bi').removeClass('d-none');
                });
            }).fail(() => showNotification('danger', 'Gagal mereset logo sidebar.'))
              .always(() => btn.prop('disabled', false));
        });

        // WhatsApp Operational Buttons
        $('#btnConnectWA').on('click', function () {
            const btn = $(this).prop('disabled', true);
            $.post('/admin/settings/wa-connect', (res) => {
                showNotification(res.success ? 'success' : 'danger', res.message || 'Memulai koneksi WhatsApp...');
                updateWAStatus();
            }).always(() => btn.prop('disabled', false));
        });
        $('#btnDisconnectWA').on('click', function () {
            const btn = $(this).prop('disabled', true);
            $.post('/admin/settings/wa-disconnect', (res) => {
                showNotification(res.success ? 'warning' : 'danger', res.message || 'Koneksi diputuskan.');
                updateWAStatus();
            }).always(() => btn.prop('disabled', false));
        });
        $('#btnRefreshQR').on('click', function () {
            const btn = $(this).prop('disabled', true);
            $.post('/admin/settings/wa-refresh', () => updateWAStatus()).always(() => btn.prop('disabled', false));
        });
        $('#btnDeleteSession').on('click', async function () {
            const res = await Swal.fire({
                icon: 'warning', title: 'Hapus Sesi WhatsApp?',
                text: 'Sesi WhatsApp yang tersimpan di server akan dihapus. Anda perlu scan QR ulang untuk menghubungkan kembali.',
                showCancelButton: true, confirmButtonColor: '#dc3545', confirmButtonText: 'Ya, Hapus Sesi', cancelButtonText: 'Batal'
            });
            if (res.isConfirmed) {
                $.post('/admin/settings/wa-delete', () => {
                    showNotification('warning', 'Sesi WhatsApp dihapus.');
                    updateWAStatus();
                });
            }
        });
        $('#btnLoadGroups').on('click', function () {
            const btn = $(this).prop('disabled', true).html('<span class="spinner-border spinner-border-sm"></span>');
            $.get('/admin/settings/whatsapp-groups', (res) => {
                const container = $('#groupsContainer').empty();
                if (res.success && res.groups && res.groups.length > 0) {
                    res.groups.forEach((g) => {
                        container.append(`<div class="list-group-item d-flex justify-content-between align-items-center">
                            <div><div class="fw-semibold small">${esc(g.name)}</div><div class="text-muted font-monospace" style="font-size:0.74rem;">${esc(g.id)}</div></div>
                            <button type="button" class="btn btn-sm btn-outline-primary" onclick="navigator.clipboard.writeText('${esc(g.id)}'); showNotification('success', 'ID Grup disalin');"><i class="bi bi-clipboard"></i></button>
                        </div>`);
                    });
                } else {
                    container.html('<div class="p-3 text-center text-muted small">Tidak ada grup ditemukan.</div>');
                }
            }).always(() => btn.prop('disabled', false).text('Muat Grup'));
        });
        $('#btnTestConnection').on('click', function () {
            const btn = $(this).prop('disabled', true).html('<span class="spinner-border spinner-border-sm me-1"></span>Mengirim...');
            $.get('/admin/settings/wa-test-connection', (res) => {
                showNotification(res.success ? 'success' : 'danger', res.message);
            }).always(() => btn.prop('disabled', false).html('<i class="bi bi-send me-1"></i>Kirim Pesan Uji Coba ke Nomor Utama'));
        });
        $(document).off('change.mtbSettings', '#f_whatsapp_provider').on('change.mtbSettings', '#f_whatsapp_provider', function () {
            $('#wa-scanner-section').toggle($(this).val() === 'baileys');
        });

        // ZTE Test Connection
        $(document).off('click.mtbSettings', '#btnTestZte').on('click.mtbSettings', '#btnTestZte', function () {
            const url = $('#f_zte_provisioning_url').val();
            const key = $('#f_zte_provisioning_key').val();
            if (!url || !key) return showNotification('warning', 'URL dan Key ZTE harus diisi untuk test koneksi.');
            const btn = $(this).prop('disabled', true).html('<span class="spinner-border spinner-border-sm"></span>');
            $.post('/admin/settings/zte-test-connection', { url, key })
                .done((res) => showNotification(res.success ? 'success' : 'danger', res.message || res.error))
                .fail((err) => showNotification('danger', err.responseJSON?.error || 'Gagal menghubungi server ZTE.'))
                .always(() => btn.prop('disabled', false).html('<i class="bi bi-broadcast me-1"></i>Test ZTE'));
        });

        // Firebase FCM Upload & Test Push
        $('#btnUploadFcmJson').on('click', function () {
            const fileInput = $('#fcmJsonInput')[0];
            if (!fileInput || !fileInput.files.length) return showNotification('warning', 'Pilih file service-account.json terlebih dahulu.');
            const fd = new FormData();
            fd.append('fcmJson', fileInput.files[0]);
            const btn = $(this).prop('disabled', true).html('<span class="spinner-border spinner-border-sm me-1"></span>Memvalidasi...');
            $.ajax({
                url: '/admin/settings/upload-fcm-json', type: 'POST', data: fd, contentType: false, processData: false,
                success: (res) => {
                    if (res.success) {
                        showNotification('success', res.message + (res.warning ? ` (${res.warning})` : ''));
                        fileInput.value = '';
                        loadFcmStatus();
                    } else {
                        showNotification('danger', `${res.code ? '[' + res.code + '] ' : ''}${res.message}`);
                    }
                },
                error: (err) => {
                    const r = err.responseJSON || {};
                    showNotification('danger', `${r.code ? '[' + r.code + '] ' : ''}${r.message || err.statusText}`);
                },
                complete: () => btn.prop('disabled', false).html('<i class="bi bi-cloud-upload me-1"></i>Upload & Aktifkan')
            });
        });

        $('#btnTestPush').on('click', function () {
            const btn = $(this).prop('disabled', true);
            const orig = btn.html();
            btn.html('<span class="spinner-border spinner-border-sm me-1"></span>Mengirim...');
            $.post('/admin/settings/test-push')
                .done((res) => showNotification(res.success ? 'success' : 'danger', res.message || 'Notifikasi uji coba diproses.'))
                .fail((err) => showNotification('danger', err.responseJSON?.message || 'Gagal mengirim test push.'))
                .always(() => btn.prop('disabled', false).html(orig));
        });

        // Telegram Test Message (Inline Chat ID input)
        $('#btnTestTele').on('click', function () {
            const chatId = ($('#telegramTestChatId').val() || '').trim();
            if (!chatId) return showNotification('warning', 'Masukkan Chat ID tujuan terlebih dahulu.');
            const btn = $(this).prop('disabled', true);
            const orig = btn.html();
            btn.html('<span class="spinner-border spinner-border-sm me-1"></span>Mengirim...');
            $.post('/admin/settings/telegram/test', { chatId })
                .done(() => showNotification('success', 'Pesan uji coba Telegram berhasil dikirim!'))
                .fail((err) => showNotification('danger', 'Gagal: ' + (err.responseJSON?.error || err.responseJSON?.message || err.statusText)))
                .always(() => btn.prop('disabled', false).html(orig));
        });

        // Database Restore (High-Risk Confirmation Modal + File Validation)
        $('#btnRestoreDb').on('click', async function () {
            const fileInput = $('#restoreFile')[0];
            const file = fileInput && fileInput.files && fileInput.files[0];
            if (!file) return showNotification('warning', 'Pilih file backup (.sqlite atau .db) terlebih dahulu.');
            if (!/\.(sqlite|db)$/i.test(file.name)) return showNotification('danger', 'Format file tidak valid. Hanya file .sqlite atau .db yang diizinkan.');
            if (file.size < 4096) return showNotification('danger', 'Ukuran file terlalu kecil untuk menjadi database SQLite yang valid.');

            const confirmRes = await Swal.fire({
                icon: 'warning',
                title: 'Konfirmasi Restore Database',
                html: `
                    <p class="small text-start mb-2">Anda akan memulihkan database dari file <strong>${esc(file.name)}</strong> (${(file.size / 1024 / 1024).toFixed(2)} MB).</p>
                    <div class="alert alert-danger small text-start py-2 mb-0">
                        <strong>PERINGATAN:</strong> Seluruh data pelanggan, tagihan, dan pengaturan aktif saat ini akan ditimpa. Pastikan Anda sudah mengunduh backup terlebih dahulu.
                    </div>`,
                showCancelButton: true,
                confirmButtonColor: '#dc3545',
                confirmButtonText: 'Ya, Eksekusi Restore',
                cancelButtonText: 'Batal'
            });
            if (!confirmRes.isConfirmed) return;

            const fd = new FormData();
            fd.append('backup', file);
            const btn = $(this).prop('disabled', true).html('<span class="spinner-border spinner-border-sm me-1"></span>Memulihkan...');
            $.ajax({
                url: '/admin/settings/database/restore', type: 'POST', data: fd, contentType: false, processData: false,
                success: () => {
                    Swal.fire({ icon: 'success', title: 'Restore Berhasil', text: 'Database berhasil dipulihkan. Halaman akan dimuat ulang.' })
                        .then(() => location.reload());
                },
                error: (err) => showNotification('danger', 'Gagal restore: ' + (err.responseJSON?.error || err.statusText)),
                complete: () => btn.prop('disabled', false).html('<i class="bi bi-cloud-upload me-1"></i>Upload & Eksekusi Restore')
            });
        });

        // Sidebar Batch Actions
        $('#btnSidebarEnableAll').on('click', function () {
            $('[data-subgroup="sidebar_menus"] input[type="checkbox"]').prop('checked', true);
            checkDirty();
        });
        $('#btnSidebarDisableAll').on('click', function () {
            $('[data-subgroup="sidebar_menus"] input[type="checkbox"]').prop('checked', false);
            checkDirty();
        });
        $('#btnSidebarResetDefault').on('click', async function () {
            const res = await Swal.fire({
                icon: 'question', title: 'Reset Visibilitas Menu ke Default?',
                text: 'Seluruh grup menu sidebar akan diaktifkan kembali seperti bawaan.',
                showCancelButton: true, confirmButtonText: 'Ya, Reset Default', cancelButtonText: 'Batal'
            });
            if (res.isConfirmed) {
                $('[data-subgroup="sidebar_menus"] input[type="checkbox"]').prop('checked', true);
                checkDirty();
            }
        });
    });
})();
