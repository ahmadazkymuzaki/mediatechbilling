/**
 * Megadata Migration Frontend Controller
 * Mengelola popup Konfigurasi -> Validasi -> Preview -> Generate & Download + Riwayat Export.
 * Hanya memproses pelanggan yang dicentang pada halaman Data Pelanggan.
 */
(function (window, $) {
    'use strict';

    const API_BASE = '/admin/billing/megadata-migration';

    const state = {
        step: 1,
        activeTab: 'process',
        selectedIds: [],
        prepared: null,
        validation: null,
        perCustomer: {
            connection: {},
            serviceType: {},
            billingGroup: {}
        }
    };

    function notify(type, message) {
        if (typeof window.showToast === 'function') {
            window.showToast(type, message);
        } else {
            alert(message);
        }
    }

    function esc(str) {
        return String(str === null || str === undefined ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function showAlert(type, message) {
        const $box = $('#mgAlertBox');
        if (!message) {
            $box.addClass('d-none').text('');
            return;
        }
        $box.removeClass('d-none alert-success alert-danger alert-warning alert-info')
            .addClass('alert-' + type)
            .text(message);
    }

    function setLoading(loading, text) {
        $('#mgLoadingText').text(text || 'Memproses...');
        $('#mgLoadingBox').toggleClass('d-none', !loading);
        if (loading) {
            $('#mgStep1, #mgStep2, #mgStep3').addClass('d-none');
        }
    }

    function switchTab(tabName) {
        state.activeTab = tabName;
        const isHistory = tabName === 'history';
        $('#mgTabProcessBtn').toggleClass('active', !isHistory);
        $('#mgTabHistoryBtn').toggleClass('active', isHistory);
        $('#mgPanelProcess').toggleClass('d-none', isHistory);
        $('#mgPanelHistory').toggleClass('d-none', !isHistory);
        $('#mgFooterRight').toggleClass('d-none', isHistory);
        $('#mgBackToConfigBtn').toggleClass('d-none', isHistory || state.step === 1);
        if (isHistory) {
            loadHistory();
        }
    }

    function setStep(step) {
        state.step = step;
        $('#mgStep1').toggleClass('d-none', step !== 1);
        $('#mgStep2').toggleClass('d-none', step !== 2);
        $('#mgStep3').toggleClass('d-none', step !== 3);

        $('[data-mg-step-indicator]').each(function () {
            const s = Number($(this).attr('data-mg-step-indicator'));
            const $badge = $(this).find('.badge');
            $(this).toggleClass('text-muted', s !== step);
            $badge.removeClass('bg-primary bg-success bg-secondary');
            if (s < step) $badge.addClass('bg-success');
            else if (s === step) $badge.addClass('bg-primary');
            else $badge.addClass('bg-secondary');
        });

        $('#mgBackToConfigBtn').toggleClass('d-none', step === 1 || state.activeTab === 'history');
        $('#mgSaveConfigBtn').toggleClass('d-none', step !== 1);
        $('#mgNextToValidateBtn').toggleClass('d-none', step !== 1);
        $('#mgProceedPreviewBtn').toggleClass('d-none', step !== 2);
        $('#mgConfirmExportBtn').toggleClass('d-none', step !== 3);
    }

    function collectConfigFromUI() {
        const kodeMitra = String($('#mgKodeMitra').val() || '').trim();
        const packageMappings = {};
        $('.mg-pkg-id-input').each(function () {
            const key = String($(this).attr('data-pkg-key'));
            packageMappings[key] = String($(this).val() || '').trim();
        });

        return {
            kode_mitra: kodeMitra,
            package_mappings: packageMappings,
            default_connection: String($('#mgDefaultConnection').val() || '').trim(),
            default_service_type: String($('#mgDefaultServiceType').val() || '').trim(),
            default_billing_group: String($('#mgDefaultBillingGroup').val() || '').trim(),
            connections_by_customer: { ...state.perCustomer.connection },
            service_types_by_customer: { ...state.perCustomer.serviceType },
            billing_groups_by_customer: { ...state.perCustomer.billingGroup }
        };
    }

    function updateSummaryAndReadiness() {
        if (!state.prepared) return;
        const cfg = collectConfigFromUI();
        const missing = [];

        if (!cfg.kode_mitra) missing.push('ID Mitra');

        let unmappedPkgCount = 0;
        for (const pkg of state.prepared.packages) {
            const v = cfg.package_mappings[pkg.package_key];
            if (!v || !/^\d+$/.test(v)) unmappedPkgCount += 1;
        }
        if (unmappedPkgCount > 0) missing.push(`${unmappedPkgCount} paket belum dipetakan`);

        let unsetConn = 0;
        let unsetSvc = 0;
        let unsetBg = 0;
        for (const c of state.prepared.customers) {
            const idKey = String(c.id);
            if (!cfg.connections_by_customer[idKey]) unsetConn += 1;
            if (!cfg.service_types_by_customer[idKey]) unsetSvc += 1;
            if (!cfg.billing_groups_by_customer[idKey]) unsetBg += 1;
        }
        if (unsetConn > 0) missing.push(`${unsetConn} jenis koneksi`);
        if (unsetSvc > 0) missing.push(`${unsetSvc} jenis layanan`);
        if (unsetBg > 0) missing.push(`${unsetBg} billing group`);

        $('#mgSumSelected').text(state.prepared.selectedCount);
        $('#mgSumPackages').text(state.prepared.packages.length);
        $('#mgSumMitra').text(cfg.kode_mitra || '-');

        const isReady = missing.length === 0;
        if (isReady) {
            $('#mgSumReadiness').html('<span class="text-success"><i class="bi bi-check-circle-fill me-1"></i>Siap divalidasi</span>');
        } else {
            $('#mgSumReadiness').html(`<span class="text-danger"><i class="bi bi-exclamation-circle me-1"></i>Kurang: ${esc(missing.join(', '))}</span>`);
        }
        $('#mgNextToValidateBtn').prop('disabled', !isReady);
    }

    function renderStep1(prepared) {
        state.prepared = prepared;
        state.perCustomer = { connection: {}, serviceType: {}, billingGroup: {} };

        $('#mgKodeMitra').val((prepared.config && prepared.config.kode_mitra) || '0857');
        $('#mgDefaultConnection').val((prepared.config && prepared.config.connection_defaults && prepared.config.connection_defaults.default) || '');
        $('#mgDefaultServiceType').val((prepared.config && prepared.config.service_type_defaults && prepared.config.service_type_defaults.default) || '');
        $('#mgDefaultBillingGroup').val((prepared.config && prepared.config.billing_group_defaults && prepared.config.billing_group_defaults.default) || '');
        $('#mgUniquePkgCountBadge').text(`${prepared.packages.length} Paket Unik`);

        // Render tabel mapping paket unik
        const pkgRowsHtml = prepared.packages.map((pkg) => {
            let badgeHtml = '<span class="badge bg-warning-subtle text-warning-emphasis border border-warning">Wajib diisi</span>';
            if (pkg.mapping_source === 'saved' && pkg.megadata_package_id) {
                badgeHtml = '<span class="badge bg-success-subtle text-success border border-success">Tersimpan</span>';
            } else if (pkg.mapping_source === 'default_rule' && pkg.megadata_package_id) {
                badgeHtml = '<span class="badge bg-info-subtle text-info-emphasis border border-info">Mapping Awal</span>';
            }
            return `
                <tr>
                    <td class="ps-3 fw-semibold">${esc(pkg.package_name)}</td>
                    <td class="small text-muted">${esc(pkg.package_speed || '-')}</td>
                    <td class="text-center"><span class="badge bg-secondary-subtle text-dark">${pkg.customer_count}</span></td>
                    <td>
                        <input type="text" class="form-control form-control-sm font-monospace mg-pkg-id-input"
                               data-pkg-key="${esc(pkg.package_key)}"
                               value="${esc(pkg.megadata_package_id)}"
                               placeholder="Isi ID Paket Megadata"
                               inputmode="numeric">
                    </td>
                    <td class="pe-3 mg-pkg-status-cell">${badgeHtml}</td>
                </tr>
            `;
        }).join('');
        $('#mgPackageMappingBody').html(pkgRowsHtml);

        // Render tabel per pelanggan
        const connOpts = prepared.options.connections;
        const svcOpts = prepared.options.serviceTypes;
        const bgOpts = prepared.options.billingGroups;

        const buildSelect = (cls, custId, options, selectedVal) => {
            const optsHtml = ['<option value="">-- Pilih --</option>']
                .concat(options.map((o) => `<option value="${esc(o.value)}" ${o.value === selectedVal ? 'selected' : ''}>${esc(o.label)}</option>`))
                .join('');
            return `<select class="form-select form-select-sm ${cls}" data-cust-id="${custId}">${optsHtml}</select>`;
        };

        const custRowsHtml = prepared.customers.map((c) => {
            const idKey = String(c.id);
            state.perCustomer.connection[idKey] = c.default_connection || '';
            state.perCustomer.serviceType[idKey] = c.default_service_type || '';
            state.perCustomer.billingGroup[idKey] = c.default_billing_group || '';
            return `
                <tr>
                    <td class="ps-3">
                        <div class="fw-semibold small">${esc(c.name)}</div>
                        <div class="text-muted" style="font-size: 0.74rem;">${esc(c.phone)} ${c.coverage_area_name ? '• ' + esc(c.coverage_area_name) : ''}</div>
                    </td>
                    <td>
                        <div class="small">${esc(c.package_name)}</div>
                        <div class="text-muted" style="font-size: 0.74rem;">Tempo: ${c.billing_day ? 'Tgl ' + c.billing_day : '-'} ${c.cable_type ? '• ' + esc(c.cable_type) : ''}</div>
                    </td>
                    <td>${buildSelect('mg-cust-conn', c.id, connOpts, c.default_connection)}</td>
                    <td>${buildSelect('mg-cust-svc', c.id, svcOpts, c.default_service_type)}</td>
                    <td class="pe-3">${buildSelect('mg-cust-bg', c.id, bgOpts, c.default_billing_group)}</td>
                </tr>
            `;
        }).join('');
        $('#mgPerCustomerBody').html(custRowsHtml);

        setStep(1);
        updateSummaryAndReadiness();
    }

    function renderStep2(validation) {
        state.validation = validation;
        $('#mgValSelected').text(validation.selectedCount);
        $('#mgValValid').text(validation.validCount);
        $('#mgValInvalid').text(validation.invalidCount);

        if (validation.invalidCount === 0) {
            $('#mgValidationAllGoodBox').removeClass('d-none');
            $('#mgValidationIssuesWrap').addClass('d-none');
            $('#mgProceedPreviewBtn').prop('disabled', false)
                .html('Lanjutkan ke Preview <i class="bi bi-eye ms-1"></i>');
        } else {
            $('#mgValidationAllGoodBox').addClass('d-none');
            $('#mgValidationIssuesWrap').removeClass('d-none');
            const rowsHtml = validation.invalidItems.map((item) => {
                const fields = item.errors.map((e) => `<span class="badge bg-danger-subtle text-danger me-1 mb-1">${esc(e.field)}</span>`).join('');
                const reasons = item.errors.map((e) => `<li>${esc(e.reason)}</li>`).join('');
                return `
                    <tr>
                        <td class="ps-3 fw-semibold">${esc(item.name)}<div class="small text-muted">${esc(item.phone)}</div></td>
                        <td class="small">${esc(item.package_name)}</td>
                        <td>${fields}</td>
                        <td class="pe-3"><ul class="mb-0 ps-3 small text-danger">${reasons}</ul></td>
                    </tr>
                `;
            }).join('');
            $('#mgValidationIssuesBody').html(rowsHtml);

            if (validation.validCount > 0) {
                $('#mgProceedPreviewBtn').prop('disabled', false)
                    .html(`Export Hanya Pelanggan Valid (${validation.validCount}) <i class="bi bi-eye ms-1"></i>`);
            } else {
                $('#mgProceedPreviewBtn').prop('disabled', true)
                    .html('Tidak Ada Pelanggan Valid');
            }
        }
        setStep(2);
    }

    function renderStep3(validation) {
        $('#mgPreviewCount').text(validation.previewRows.length);
        const rowsHtml = validation.previewRows.map((r) => `
            <tr>
                <td class="ps-2 font-monospace fw-semibold">${esc(r.nomor_pelanggan)}</td>
                <td>${esc(r.nama)}</td>
                <td class="font-monospace">${esc(r.phone)}</td>
                <td>${esc(r.package_name)}</td>
                <td class="font-monospace fw-bold text-primary">${esc(r.paket)}</td>
                <td class="font-monospace">${esc(r.kode_mitra)}</td>
                <td><span class="badge ${r.status === 1 ? 'bg-success' : 'bg-secondary'}">${esc(r.status_label)}</span></td>
                <td><span class="badge bg-info-subtle text-dark border">${esc(r.jenis_koneksi)}</span></td>
                <td>${esc(r.jenis_layanan)}</td>
                <td>${esc(r.billing_group)}</td>
                <td class="pe-2 font-monospace">${esc(r.pppoe_username)}</td>
            </tr>
        `).join('');
        $('#mgPreviewBody').html(rowsHtml);
        setStep(3);
    }

    async function loadHistory() {
        $('#mgHistoryDetailBox').addClass('d-none');
        $('#mgHistoryBody').html('<tr><td colspan="6" class="text-center text-muted py-4">Memuat riwayat...</td></tr>');
        try {
            const resp = await fetch(`${API_BASE}/history`, { credentials: 'same-origin' });
            const json = await resp.json();
            if (!json.success) throw new Error(json.message || 'Gagal memuat riwayat');
            if (!json.history || json.history.length === 0) {
                $('#mgHistoryBody').html('<tr><td colspan="6" class="text-center text-muted py-4">Belum ada riwayat export migrasi Megadata.</td></tr>');
                return;
            }
            const html = json.history.map((h) => {
                const statusBadge = h.status === 'completed'
                    ? '<span class="badge bg-success">Selesai</span>'
                    : (h.status === 'partial' ? '<span class="badge bg-warning text-dark">Sebagian</span>' : '<span class="badge bg-danger">Gagal</span>');
                const dlBtn = h.file_available
                    ? `<a href="${API_BASE}/history/${h.id}/download" class="btn btn-xs btn-sm btn-outline-success py-0 px-2" title="Download Ulang"><i class="bi bi-download"></i></a>`
                    : `<button class="btn btn-xs btn-sm btn-outline-secondary py-0 px-2" disabled title="File sudah tidak tersedia"><i class="bi bi-download"></i></button>`;
                return `
                    <tr>
                        <td class="ps-3 small font-monospace">${esc(h.exported_at)}</td>
                        <td class="small fw-semibold">${esc(h.admin_username)}</td>
                        <td class="text-center small"><span class="fw-bold">${h.exported_count}</span> / ${h.selected_count}</td>
                        <td class="small font-monospace">${esc(h.filename)}</td>
                        <td>${statusBadge}</td>
                        <td class="text-end pe-3">
                            <button type="button" class="btn btn-sm btn-outline-primary py-0 px-2 me-1 mg-history-detail-btn" data-id="${h.id}" title="Lihat Detail"><i class="bi bi-eye"></i></button>
                            ${dlBtn}
                        </td>
                    </tr>
                `;
            }).join('');
            $('#mgHistoryBody').html(html);
        } catch (err) {
            $('#mgHistoryBody').html(`<tr><td colspan="6" class="text-center text-danger py-3">${esc(err.message)}</td></tr>`);
        }
    }

    async function openHistoryDetail(historyId) {
        try {
            const resp = await fetch(`${API_BASE}/history/${historyId}`, { credentials: 'same-origin' });
            const json = await resp.json();
            if (!json.success) throw new Error(json.message);
            const d = json.detail;
            $('#mgHistoryDetailTitle').text(`Detail Export #${d.id} — ${d.filename}`);
            const custList = (d.customers || []).slice(0, 50).map((c) =>
                `<span class="badge bg-light text-dark border me-1 mb-1">${esc(c.nomor_pelanggan)} • ${esc(c.nama)} (Paket ${esc(c.paket)})</span>`
            ).join('');
            $('#mgHistoryDetailContent').html(`
                <div class="mb-2"><strong>Catatan:</strong> ${esc(d.notes || '-')}</div>
                <div class="mb-2"><strong>Konfigurasi:</strong> Kode Mitra <code>${esc(d.config && d.config.kode_mitra || '-')}</code></div>
                <div><strong>Pelanggan Diekspor (${(d.customers || []).length}):</strong><div class="mt-1">${custList || '-'}</div></div>
            `);
            $('#mgHistoryDetailBox').removeClass('d-none');
        } catch (err) {
            notify('error', err.message || 'Gagal memuat detail riwayat');
        }
    }

    async function openFromSelection() {
        const ids = typeof window.getSelectedCustomerIds === 'function'
            ? window.getSelectedCustomerIds()
            : $('.customer-checkbox:checked').map(function () { return Number($(this).data('id')); }).get();

        if (!ids || ids.length === 0) {
            notify('warning', 'Pilih minimal satu pelanggan menggunakan checkbox terlebih dahulu sebelum melakukan Migrasi Megadata.');
            return;
        }

        state.selectedIds = ids;
        showAlert(null, '');
        switchTab('process');

        const modalEl = document.getElementById('megadataMigrationModal');
        const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
        modal.show();

        setLoading(true, `Memuat konfigurasi untuk ${ids.length} pelanggan terpilih...`);
        try {
            const resp = await fetch(`${API_BASE}/prepare`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ customerIds: ids })
            });
            const json = await resp.json();
            if (!resp.ok || !json.success) {
                throw new Error(json.message || 'Gagal menyiapkan data migrasi');
            }
            setLoading(false);
            renderStep1(json.data);
        } catch (err) {
            setLoading(false);
            showAlert('danger', err.message || 'Terjadi kesalahan saat menyiapkan migrasi.');
        }
    }

    // Event bindings
    $(document).ready(function () {
        $(document).on('click', '[data-mg-tab]', function () {
            switchTab($(this).attr('data-mg-tab'));
        });

        $(document).on('input', '#mgKodeMitra, .mg-pkg-id-input', function () {
            if ($(this).hasClass('mg-pkg-id-input')) {
                const val = String($(this).val() || '').trim();
                const $cell = $(this).closest('tr').find('.mg-pkg-status-cell');
                if (val && /^\d+$/.test(val)) {
                    $cell.html('<span class="badge bg-primary-subtle text-primary border border-primary">Siap</span>');
                } else {
                    $cell.html('<span class="badge bg-warning-subtle text-warning-emphasis border border-warning">Wajib diisi</span>');
                }
            }
            updateSummaryAndReadiness();
        });

        // Default dropdown: terapkan hanya ke yang belum diisi
        $(document).on('change', '#mgDefaultConnection', function () {
            const val = $(this).val();
            if (!val) return;
            $('.mg-cust-conn').each(function () {
                if (!$(this).val()) {
                    $(this).val(val);
                    state.perCustomer.connection[String($(this).attr('data-cust-id'))] = val;
                }
            });
            updateSummaryAndReadiness();
        });
        $(document).on('click', '#mgApplyAllConnectionBtn', function () {
            const val = $('#mgDefaultConnection').val();
            if (!val) { notify('warning', 'Pilih Jenis Koneksi terlebih dahulu.'); return; }
            $('.mg-cust-conn').each(function () {
                $(this).val(val);
                state.perCustomer.connection[String($(this).attr('data-cust-id'))] = val;
            });
            updateSummaryAndReadiness();
        });

        $(document).on('change', '#mgDefaultServiceType', function () {
            const val = $(this).val();
            if (!val) return;
            $('.mg-cust-svc').each(function () {
                if (!$(this).val()) {
                    $(this).val(val);
                    state.perCustomer.serviceType[String($(this).attr('data-cust-id'))] = val;
                }
            });
            updateSummaryAndReadiness();
        });
        $(document).on('click', '#mgApplyAllServiceBtn', function () {
            const val = $('#mgDefaultServiceType').val();
            if (!val) { notify('warning', 'Pilih Jenis Layanan terlebih dahulu.'); return; }
            $('.mg-cust-svc').each(function () {
                $(this).val(val);
                state.perCustomer.serviceType[String($(this).attr('data-cust-id'))] = val;
            });
            updateSummaryAndReadiness();
        });

        $(document).on('change', '#mgDefaultBillingGroup', function () {
            const val = $(this).val();
            if (!val) return;
            $('.mg-cust-bg').each(function () {
                if (!$(this).val()) {
                    $(this).val(val);
                    state.perCustomer.billingGroup[String($(this).attr('data-cust-id'))] = val;
                }
            });
            updateSummaryAndReadiness();
        });
        $(document).on('click', '#mgApplyAllBillingGroupBtn', function () {
            const val = $('#mgDefaultBillingGroup').val();
            if (!val) { notify('warning', 'Pilih Billing Group terlebih dahulu.'); return; }
            $('.mg-cust-bg').each(function () {
                $(this).val(val);
                state.perCustomer.billingGroup[String($(this).attr('data-cust-id'))] = val;
            });
            updateSummaryAndReadiness();
        });

        $(document).on('change', '.mg-cust-conn', function () {
            state.perCustomer.connection[String($(this).attr('data-cust-id'))] = $(this).val();
            updateSummaryAndReadiness();
        });
        $(document).on('change', '.mg-cust-svc', function () {
            state.perCustomer.serviceType[String($(this).attr('data-cust-id'))] = $(this).val();
            updateSummaryAndReadiness();
        });
        $(document).on('change', '.mg-cust-bg', function () {
            state.perCustomer.billingGroup[String($(this).attr('data-cust-id'))] = $(this).val();
            updateSummaryAndReadiness();
        });

        // Simpan Konfigurasi
        $(document).on('click', '#mgSaveConfigBtn', async function () {
            const cfg = collectConfigFromUI();
            if (!cfg.kode_mitra) {
                notify('warning', 'ID Mitra wajib diisi sebelum menyimpan konfigurasi.');
                return;
            }
            const $btn = $(this);
            $btn.prop('disabled', true);
            try {
                const resp = await fetch(`${API_BASE}/config`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'same-origin',
                    body: JSON.stringify({
                        kode_mitra: cfg.kode_mitra,
                        package_mappings: cfg.package_mappings,
                        connection_defaults: { default: cfg.default_connection, byCustomer: cfg.connections_by_customer },
                        service_type_defaults: { default: cfg.default_service_type, byCustomer: cfg.service_types_by_customer },
                        billing_group_defaults: { default: cfg.default_billing_group, byCustomer: cfg.billing_groups_by_customer }
                    })
                });
                const json = await resp.json();
                if (!resp.ok || !json.success) throw new Error(json.message || 'Gagal menyimpan konfigurasi');
                notify('success', json.message);
            } catch (err) {
                notify('error', err.message);
            } finally {
                $btn.prop('disabled', false);
            }
        });

        // Lanjutkan ke Validasi
        $(document).on('click', '#mgNextToValidateBtn', async function () {
            const cfg = collectConfigFromUI();
            showAlert(null, '');
            setLoading(true, 'Memvalidasi data pelanggan terpilih...');
            try {
                const resp = await fetch(`${API_BASE}/validate`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'same-origin',
                    body: JSON.stringify({ customerIds: state.selectedIds, config: cfg })
                });
                const json = await resp.json();
                if (!resp.ok || !json.success) throw new Error(json.message || 'Validasi gagal');
                setLoading(false);
                renderStep2(json.validation);
            } catch (err) {
                setLoading(false);
                setStep(1);
                showAlert('danger', err.message);
            }
        });

        // Kembali ke Konfigurasi
        $(document).on('click', '#mgBackToConfigBtn', function () {
            showAlert(null, '');
            setStep(1);
            updateSummaryAndReadiness();
        });

        // Lanjutkan ke Preview
        $(document).on('click', '#mgProceedPreviewBtn', function () {
            if (!state.validation || state.validation.validCount === 0) return;
            renderStep3(state.validation);
        });

        // Konfirmasi & Generate Download Excel
        $(document).on('click', '#mgConfirmExportBtn', async function () {
            const cfg = collectConfigFromUI();
            const $btn = $(this);
            const origHtml = $btn.html();
            $btn.prop('disabled', true).html('<span class="spinner-border spinner-border-sm me-1"></span>Membuat Excel...');
            showAlert(null, '');
            try {
                const resp = await fetch(`${API_BASE}/export`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'same-origin',
                    body: JSON.stringify({
                        customerIds: state.selectedIds,
                        config: cfg,
                        mode: 'valid_only',
                        saveConfig: true
                    })
                });
                const json = await resp.json();
                if (!resp.ok || !json.success) throw new Error(json.message || 'Gagal mengekspor Excel');

                notify('success', `Berhasil membuat ${json.filename} (${json.exportedCount} pelanggan).`);
                // Trigger download file terproteksi
                window.location.href = json.downloadUrl;
                switchTab('history');
            } catch (err) {
                showAlert('danger', err.message);
            } finally {
                $btn.prop('disabled', false).html(origHtml);
            }
        });

        $(document).on('click', '#mgRefreshHistoryBtn', loadHistory);
        $(document).on('click', '.mg-history-detail-btn', function () {
            openHistoryDetail($(this).attr('data-id'));
        });
        $(document).on('click', '#mgCloseHistoryDetailBtn', function () {
            $('#mgHistoryDetailBox').addClass('d-none');
        });
    });

    window.MegadataMigration = {
        openFromSelection
    };
})(window, window.jQuery);
