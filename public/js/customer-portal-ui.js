/**
 * MediaTech Digital — Customer Portal Shared UI Utilities
 * Provides accessible toast notifications & confirmation modals so pages
 * never rely on jarring browser alert() / confirm() dialogs.
 */
(function () {
    'use strict';

    function ensureToastStack() {
        let stack = document.getElementById('cpToastStack');
        if (!stack) {
            stack = document.createElement('div');
            stack.id = 'cpToastStack';
            stack.className = 'cp-toast-stack';
            stack.setAttribute('aria-live', 'polite');
            document.body.appendChild(stack);
        }
        return stack;
    }

    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function toast(type, title, message, durationMs) {
        const stack = ensureToastStack();
        const kind = ['success', 'error', 'warning', 'info'].includes(type) ? type : 'info';
        const iconMap = {
            success: 'bi-check-circle-fill text-success',
            error: 'bi-exclamation-circle-fill text-danger',
            warning: 'bi-exclamation-triangle-fill text-warning',
            info: 'bi-info-circle-fill text-primary'
        };

        const item = document.createElement('div');
        item.className = 'cp-toast cp-toast--' + kind;
        item.setAttribute('role', 'status');
        item.innerHTML =
            '<i class="bi ' + iconMap[kind] + ' mt-1"></i>' +
            '<div class="cp-toast__body">' +
                '<div class="cp-toast__title">' + escapeHtml(title) + '</div>' +
                (message ? '<div class="cp-toast__msg">' + escapeHtml(message) + '</div>' : '') +
            '</div>' +
            '<button type="button" class="cp-toast__close" aria-label="Tutup">&times;</button>';

        const remove = function () {
            if (item.parentNode) item.parentNode.removeChild(item);
        };
        item.querySelector('.cp-toast__close').addEventListener('click', remove);
        stack.appendChild(item);

        setTimeout(remove, durationMs || 4200);
    }

    function confirmAction(options) {
        const opts = options || {};
        const title = opts.title || 'Konfirmasi Tindakan';
        const message = opts.message || 'Apakah Anda yakin ingin melanjutkan tindakan ini?';
        const confirmLabel = opts.confirmText || 'Lanjutkan';
        const cancelLabel = opts.cancelText || 'Batal';
        const danger = Boolean(opts.danger);

        return new Promise(function (resolve) {
            if (!window.bootstrap || !window.bootstrap.Modal) {
                resolve(window.confirm(message));
                return;
            }

            let modalEl = document.getElementById('cpGlobalConfirmModal');
            if (!modalEl) {
                modalEl = document.createElement('div');
                modalEl.id = 'cpGlobalConfirmModal';
                modalEl.className = 'modal fade';
                modalEl.tabIndex = -1;
                modalEl.setAttribute('aria-hidden', 'true');
                modalEl.innerHTML =
                    '<div class="modal-dialog modal-dialog-centered" style="max-width:400px;">' +
                        '<div class="modal-content p-4">' +
                            '<h5 class="fw-800 mb-2" id="cpConfirmTitle"></h5>' +
                            '<p class="text-muted small mb-4" id="cpConfirmMsg"></p>' +
                            '<div class="d-flex gap-2 justify-content-end">' +
                                '<button type="button" class="btn btn-outline-primary-cp px-3" data-bs-dismiss="modal" id="cpConfirmCancelBtn"></button>' +
                                '<button type="button" class="btn px-4" id="cpConfirmOkBtn"></button>' +
                            '</div>' +
                        '</div>' +
                    '</div>';
                document.body.appendChild(modalEl);
            }

            modalEl.querySelector('#cpConfirmTitle').textContent = title;
            modalEl.querySelector('#cpConfirmMsg').textContent = message;
            modalEl.querySelector('#cpConfirmCancelBtn').textContent = cancelLabel;

            const okBtn = modalEl.querySelector('#cpConfirmOkBtn');
            okBtn.textContent = confirmLabel;
            okBtn.className = danger ? 'btn btn-danger px-4 fw-bold' : 'btn btn-primary px-4';

            const modal = window.bootstrap.Modal.getOrCreateInstance(modalEl);
            let settled = false;

            const handleOk = function () {
                settled = true;
                modal.hide();
                resolve(true);
            };

            const handleHidden = function () {
                okBtn.removeEventListener('click', handleOk);
                modalEl.removeEventListener('hidden.bs.modal', handleHidden);
                if (!settled) resolve(false);
            };

            okBtn.addEventListener('click', handleOk, { once: true });
            modalEl.addEventListener('hidden.bs.modal', handleHidden, { once: true });
            modal.show();
        });
    }

    // Bind declarative logout confirmation links ([data-cp-logout])
    document.addEventListener('click', function (e) {
        const logoutTrigger = e.target.closest('[data-cp-logout]');
        if (!logoutTrigger) return;
        e.preventDefault();
        const targetHref = logoutTrigger.getAttribute('href') || '/customer/logout';
        confirmAction({
            title: 'Keluar dari Sesi?',
            message: 'Anda perlu masuk kembali menggunakan nomor WhatsApp terdaftar untuk mengakses portal pelanggan.',
            confirmText: 'Ya, Keluar',
            cancelText: 'Batal',
            danger: true
        }).then(function (confirmed) {
            if (confirmed) window.location.href = targetHref;
        });
    });

    window.CPUI = {
        toast: toast,
        confirm: confirmAction
    };
})();
