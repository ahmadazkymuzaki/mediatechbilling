/**
 * MediaTechBilling — Universal InternationalPhoneInput Controller (window.MTBPhone)
 *
 * Features:
 * - Default country: Indonesia (+62)
 * - Dynamic 244-country list with flag, dial code, and live search by country name or dial code
 * - Dynamic dial-code width measurement (--mtb-iti-pad-left) so flag/+62 NEVER overlap placeholder
 * - Deterministic viewport-anchored dropdown engine (dropdownParent: document.body + getBoundingClientRect):
 *     * Always opens directly anchored to the input (never falls to bottom-left)
 *     * Tracks page & modal/container scrolling in real time
 *     * Automatically flips ABOVE or BELOW based on available viewport space
 *     * Never clipped by modals, offcanvas drawers, overflow:hidden cards, or CSS transforms
 * - Country-aware formatting & strict libphonenumber validation -> E.164 storage
 */
(function () {
    'use strict';

    const PHONE_INPUT_SELECTOR = [
        'input[type="tel"]:not([data-no-iti])',
        'input[name="phone"]:not([type="hidden"]):not([data-no-iti])',
        'input[name="phone_number"]:not([type="hidden"]):not([data-no-iti])',
        'input[name="customer_phone"]:not([type="hidden"]):not([data-no-iti])',
        'input[name="customerPhone"]:not([type="hidden"]):not([data-no-iti])',
        'input[name="contact_phone"]:not([type="hidden"]):not([data-no-iti])',
        'input[name="contact_whatsapp"]:not([type="hidden"]):not([data-no-iti])',
        'input[name="contact_wa"]:not([type="hidden"]):not([data-no-iti])',
        'input#testPhoneNumber:not([data-no-iti])',
        'input#profilePhone:not([data-no-iti])',
        'input#modalCustomerPhone:not([data-no-iti])',
        'input[data-intl-phone="true"]'
    ].join(', ');

    const instances = new WeakMap();
    const trackedInputs = new Set();
    let activeOpenInput = null;
    let rafPending = false;

    const ERROR_MESSAGES_ID = {
        1: 'Kode negara tidak valid.',
        2: 'Nomor telepon terlalu pendek untuk negara yang dipilih.',
        3: 'Nomor telepon terlalu panjang untuk negara yang dipilih.',
        4: 'Format nomor telepon lokal tidak lengkap untuk negara yang dipilih.',
        5: 'Panjang nomor telepon tidak sesuai standar negara yang dipilih.',
        INVALID_COUNTRY_CODE: 'Kode negara tidak valid.',
        TOO_SHORT: 'Nomor telepon terlalu pendek untuk negara yang dipilih.',
        TOO_LONG: 'Nomor telepon terlalu panjang untuk negara yang dipilih.',
        IS_POSSIBLE_LOCAL_ONLY: 'Format nomor telepon lokal tidak lengkap untuk negara yang dipilih.',
        INVALID_LENGTH: 'Panjang nomor telepon tidak sesuai standar negara yang dipilih.'
    };

    function getCountryObj(iti) {
        if (!iti) return null;
        if (typeof iti.getSelectedCountry === 'function') return iti.getSelectedCountry();
        if (typeof iti.getSelectedCountryData === 'function') return iti.getSelectedCountryData();
        return null;
    }

    function setCountryIso(iti, iso2) {
        if (!iti || !iso2) return;
        const code = String(iso2).toLowerCase();
        if (typeof iti.setSelectedCountry === 'function') {
            iti.setSelectedCountry(code);
        } else if (typeof iti.setCountry === 'function') {
            iti.setCountry(code);
        }
    }

    function preNormalizeForInit(raw) {
        if (!raw) return '';
        const trimmed = String(raw).trim();
        if (!trimmed) return '';
        if (trimmed.startsWith('+')) return '+' + trimmed.slice(1).replace(/\D/g, '');
        const digits = trimmed.replace(/\D/g, '');
        if (!digits) return '';
        if (digits.startsWith('00') && digits.length > 5) return '+' + digits.slice(2);
        if (digits.startsWith('62') && digits.length >= 10) return '+' + digits;
        if (digits.startsWith('0')) return '+62' + digits.slice(1);
        if (/^8\d{7,13}$/.test(digits)) return '+62' + digits;
        return trimmed;
    }

    function syncInputDialPadding(input) {
        if (!input) return;
        const wrapper = input.closest('.iti');
        if (!wrapper) return;
        const countryContainer = wrapper.querySelector('.iti__country-container');
        if (!countryContainer) return;

        const rect = countryContainer.getBoundingClientRect();
        const dialEl = countryContainer.querySelector('.iti__selected-dial-code');
        const dialChars = dialEl ? (dialEl.textContent || '+62').trim().length : 3;
        const fallbackWidth = 60 + dialChars * 9;
        const measured = rect.width > 24 ? Math.ceil(rect.width) + 14 : fallbackWidth + 14;
        const padLeft = Math.max(98, Math.min(156, measured));

        input.style.setProperty('--mtb-iti-pad-left', `${padLeft}px`);
        input.style.setProperty('padding-left', `${padLeft}px`, 'important');
    }

    function getDetachedDropdownEls(input, iti) {
        if (!iti) return null;
        let selectorEl = null;
        if (iti.id !== undefined && iti.id !== null) {
            selectorEl = document.getElementById(`iti-${iti.id}__country-selector`);
        }
        if (!selectorEl && input) {
            const btn = input.closest('.iti')?.querySelector('.iti__selected-country[aria-controls]');
            const ctrlId = btn ? btn.getAttribute('aria-controls') : null;
            if (ctrlId) selectorEl = document.getElementById(ctrlId);
        }
        if (!selectorEl) {
            selectorEl = document.querySelector('.iti--detached-country-selector .iti__country-selector:not(.iti__hide)');
        }
        if (!selectorEl) return null;
        const containerEl = selectorEl.closest('.iti--detached-country-selector') || selectorEl;
        const listEl = selectorEl.querySelector('.iti__country-list');
        return { containerEl, selectorEl, listEl };
    }

    function syncOpenDropdownPosition(targetInput) {
        const input = targetInput || activeOpenInput;
        if (!input || !document.body.contains(input)) {
            activeOpenInput = null;
            return;
        }
        const iti = instances.get(input);
        if (!iti) return;
        const els = getDetachedDropdownEls(input, iti);
        if (!els || els.selectorEl.classList.contains('iti__hide')) {
            return;
        }

        const wrapper = input.closest('.iti') || input;
        const rect = wrapper.getBoundingClientRect();
        const vw = document.documentElement.clientWidth || window.innerWidth;
        const vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
        const vvOffsetTop = (window.visualViewport && window.visualViewport.offsetTop) || 0;

        if (rect.bottom < -8 || rect.top > vh + 8 || (rect.width === 0 && rect.height === 0)) {
            if (typeof iti.closeCountrySelector === 'function') {
                try { iti.closeCountrySelector(); } catch (_) {}
            }
            activeOpenInput = null;
            return;
        }

        const margin = 10;
        const gap = 6;
        const desiredWidth = Math.min(Math.max(Math.round(rect.width), 280), vw - margin * 2);
        const left = Math.max(margin, Math.min(Math.round(rect.left), vw - desiredWidth - margin));

        const spaceBelow = vh - rect.bottom - margin;
        const spaceAbove = rect.top - margin;
        const flipAbove = spaceBelow < 220 && spaceAbove > spaceBelow;

        const cStyle = els.containerEl.style;
        cStyle.setProperty('position', 'fixed', 'important');
        cStyle.setProperty('left', `${left}px`, 'important');
        cStyle.setProperty('right', 'auto', 'important');
        cStyle.setProperty('width', `${desiredWidth}px`, 'important');
        cStyle.setProperty('z-index', '10900', 'important');

        const searchHeight = 46;
        if (flipAbove) {
            const bottomPx = Math.max(margin, Math.round(vh - rect.top + gap - vvOffsetTop));
            cStyle.setProperty('top', 'auto', 'important');
            cStyle.setProperty('bottom', `${bottomPx}px`, 'important');
            els.containerEl.setAttribute('data-placement', 'top');
            if (els.listEl) {
                const maxListH = Math.max(120, Math.min(250, Math.floor(spaceAbove - searchHeight - gap)));
                els.listEl.style.maxHeight = `${maxListH}px`;
            }
        } else {
            const topPx = Math.max(margin, Math.round(rect.bottom + gap + vvOffsetTop));
            cStyle.setProperty('bottom', 'auto', 'important');
            cStyle.setProperty('top', `${topPx}px`, 'important');
            els.containerEl.setAttribute('data-placement', 'bottom');
            if (els.listEl) {
                const maxListH = Math.max(120, Math.min(260, Math.floor(spaceBelow - searchHeight - gap)));
                els.listEl.style.maxHeight = `${maxListH}px`;
            }
        }
    }

    function scheduleDropdownReposition() {
        if (!activeOpenInput || rafPending) return;
        rafPending = true;
        window.requestAnimationFrame(function () {
            rafPending = false;
            if (activeOpenInput) syncOpenDropdownPosition(activeOpenInput);
        });
    }

    function computeE164(input, iti) {
        if (!input) return '';
        const rawVal = String(input.value || '').trim();
        if (!rawVal) return '';

        if (iti && typeof iti.getNumber === 'function') {
            const num = iti.getNumber();
            if (num && num.startsWith('+')) {
                return num.replace(/\s+/g, '');
            }
            const countryData = getCountryObj(iti);
            const dialCode = countryData && countryData.dialCode ? String(countryData.dialCode) : '62';
            const iso2 = countryData && countryData.iso2 ? String(countryData.iso2).toLowerCase() : 'id';

            if (rawVal.startsWith('+')) {
                return '+' + rawVal.slice(1).replace(/\D/g, '');
            }
            let digits = rawVal.replace(/\D/g, '');
            if (!digits) return '';
            if (iso2 === 'id') {
                if (digits.startsWith('0')) digits = digits.slice(1);
                else if (digits.startsWith('62') && digits.length >= 10) return '+' + digits;
            } else if (digits.startsWith('0')) {
                digits = digits.slice(1);
            }
            return `+${dialCode}${digits}`;
        }

        return preNormalizeForInit(rawVal);
    }

    function getOrCreateErrorEl(input) {
        const wrapper = input.closest('.iti') || input;
        const parent = wrapper.parentElement;
        if (!parent) return null;
        const container = wrapper.closest('.input-group') || wrapper;
        let next = container.nextElementSibling;
        if (next && next.classList && next.classList.contains('iti-error-feedback')) {
            return next;
        }
        const errEl = document.createElement('div');
        errEl.className = 'iti-error-feedback';
        errEl.setAttribute('role', 'alert');
        container.insertAdjacentElement('afterend', errEl);
        return errEl;
    }

    function syncHiddenMetadata(input, iti) {
        const e164 = computeE164(input, iti);
        const countryData = getCountryObj(iti);
        const iso2 = (countryData && countryData.iso2 ? countryData.iso2 : 'id').toUpperCase();
        const dialCode = countryData && countryData.dialCode ? `+${countryData.dialCode}` : '+62';

        input.dataset.e164 = e164;
        input.dataset.countryIso = iso2;
        input.dataset.dialCode = dialCode;

        const form = input.form;
        if (form) {
            let countryInput = form.querySelector('input[type="hidden"][name="phone_country_code"][data-iti-auto="1"]');
            if (!countryInput) {
                countryInput = document.createElement('input');
                countryInput.type = 'hidden';
                countryInput.name = 'phone_country_code';
                countryInput.setAttribute('data-iti-auto', '1');
                form.appendChild(countryInput);
            }
            countryInput.value = iso2;
        }
    }

    function validateInput(input, { showUI = true } = {}) {
        const iti = instances.get(input);
        const rawVal = String(input.value || '').trim();
        const errEl = showUI ? getOrCreateErrorEl(input) : null;

        const clearErr = () => {
            input.classList.remove('iti-invalid-input');
            if (typeof input.setCustomValidity === 'function') input.setCustomValidity('');
            if (errEl) {
                errEl.textContent = '';
                errEl.classList.remove('active');
            }
        };

        if (!rawVal) {
            clearErr();
            if (input.required) {
                const msg = 'Nomor telepon wajib diisi.';
                if (showUI) {
                    input.classList.add('iti-invalid-input');
                    if (errEl) { errEl.textContent = msg; errEl.classList.add('active'); }
                }
                return { valid: false, e164: '', country: 'ID', message: msg };
            }
            return { valid: true, e164: '', country: 'ID', message: '' };
        }

        if (!iti) {
            const fallback = preNormalizeForInit(rawVal);
            const ok = /^\+[1-9]\d{6,14}$/.test(fallback);
            if (!ok && showUI) {
                const msg = 'Format nomor telepon internasional tidak valid.';
                input.classList.add('iti-invalid-input');
                if (errEl) { errEl.textContent = msg; errEl.classList.add('active'); }
                return { valid: false, e164: '', country: 'ID', message: msg };
            }
            clearErr();
            return { valid: ok, e164: fallback, country: 'ID', message: '' };
        }

        const countryData = getCountryObj(iti) || { iso2: 'id', name: 'Indonesia', dialCode: '62' };
        let isValid = false;
        if (typeof iti.isValidNumberPrecise === 'function') {
            isValid = Boolean(iti.isValidNumberPrecise());
        } else if (typeof iti.isValidNumber === 'function') {
            isValid = Boolean(iti.isValidNumber());
        }

        const e164 = computeE164(input, iti);
        if (!isValid && countryData.iso2 === 'id' && /^\+628\d{8,13}$/.test(e164)) {
            isValid = typeof iti.isPossibleNumber === 'function' ? Boolean(iti.isPossibleNumber()) : true;
        }

        if (!isValid) {
            const errCode = typeof iti.getValidationError === 'function' ? iti.getValidationError() : 0;
            const countryLabel = countryData && countryData.name ? `${countryData.name} (+${countryData.dialCode})` : 'negara terpilih';
            const msg = ERROR_MESSAGES_ID[errCode] || `Nomor telepon tidak valid untuk ${countryLabel}.`;
            if (showUI) {
                input.classList.add('iti-invalid-input');
                if (errEl) {
                    errEl.textContent = msg;
                    errEl.classList.add('active');
                }
            }
            return {
                valid: false,
                e164: '',
                country: (countryData.iso2 || 'id').toUpperCase(),
                message: msg
            };
        }

        clearErr();
        syncHiddenMetadata(input, iti);
        return {
            valid: true,
            e164,
            country: (countryData.iso2 || 'id').toUpperCase(),
            dialCode: `+${countryData.dialCode || '62'}`,
            message: ''
        };
    }

    function bindFormHooks(form) {
        if (!form || form.dataset.itiFormBound === '1') return;
        form.dataset.itiFormBound = '1';

        form.addEventListener('submit', function (e) {
            const formPhoneInputs = Array.from(form.querySelectorAll('input')).filter((el) => instances.has(el));
            for (const input of formPhoneInputs) {
                if (input.disabled || input.readOnly) continue;
                if (input.offsetParent === null && !input.value) continue;
                const check = validateInput(input, { showUI: true });
                if (!check.valid) {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    try { input.focus(); } catch (_) {}
                    return false;
                }
                syncHiddenMetadata(input, instances.get(input));
            }
        }, true);

        form.addEventListener('formdata', function (e) {
            const fd = e.formData;
            if (!fd) return;
            const formPhoneInputs = Array.from(form.querySelectorAll('input')).filter((el) => instances.has(el));
            for (const input of formPhoneInputs) {
                if (!input.name || input.disabled) continue;
                const iti = instances.get(input);
                const e164 = computeE164(input, iti);
                if (e164) {
                    fd.set(input.name, e164);
                    const countryData = getCountryObj(iti);
                    if (countryData && countryData.iso2) {
                        fd.set('phone_country_code', countryData.iso2.toUpperCase());
                    }
                }
            }
        });
    }

    function initInput(input) {
        if (!input || !(input instanceof HTMLInputElement)) return null;
        if (instances.has(input)) return instances.get(input);
        if (input.readOnly || input.disabled || input.type === 'hidden') return null;
        if (typeof window.intlTelInput !== 'function') return null;

        if (input.hasAttribute('pattern')) {
            input.removeAttribute('pattern');
        }
        input.classList.remove('border-start-0', 'ps-0');

        const curPlaceholder = input.getAttribute('placeholder') || '';
        if (/^\s*nomor\s+whatsapp\s*\(contoh:/i.test(curPlaceholder)) {
            input.setAttribute('placeholder', '812-3456-7890');
        }

        const legacyGroup = input.closest('.custom-input-group');
        if (legacyGroup) {
            legacyGroup.style.height = 'auto';
            const icon = legacyGroup.querySelector(':scope > .input-icon');
            if (icon) icon.style.display = 'none';
        }

        const initialRaw = input.value || input.getAttribute('value') || '';
        const preNorm = preNormalizeForInit(initialRaw);
        if (preNorm) {
            input.value = preNorm;
        }

        const iti = window.intlTelInput(input, {
            initialCountry: 'id',
            countryOrder: ['id', 'my', 'sg', 'sa', 'hk', 'tw', 'jp', 'kr', 'au', 'us', 'gb'],
            countryNameLocale: 'id',
            countrySelectorMode: 'DROPDOWN',
            countrySearch: true,
            separateDialCode: true,
            showFlags: true,
            numberDisplayFormat: 'NATIONAL',
            formatAsYouType: true,
            strictMode: false,
            matchDropdownWidth: true,
            dropdownParent: document.body,
            uiTranslations: {
                selectedCountryAriaLabel: 'Pilih negara kode telepon',
                noCountrySelected: 'Pilih negara',
                countryListAriaLabel: 'Daftar kode telepon negara',
                searchPlaceholder: 'Cari negara atau kode (+62, +60, +1...)',
                clearSearchAriaLabel: 'Hapus pencarian',
                closeCountrySelectorAriaLabel: 'Tutup daftar negara',
                searchEmptyState: 'Negara tidak ditemukan'
            }
        });

        instances.set(input, iti);
        trackedInputs.add(input);

        if (preNorm) {
            try { iti.setNumber(preNorm); } catch (_) {}
        }

        syncInputDialPadding(input);
        window.requestAnimationFrame(() => syncInputDialPadding(input));
        const countryBox = input.closest('.iti')?.querySelector('.iti__country-container');
        if (countryBox && typeof ResizeObserver === 'function') {
            const ro = new ResizeObserver(() => syncInputDialPadding(input));
            ro.observe(countryBox);
        }

        syncHiddenMetadata(input, iti);

        const onOpenDropdown = function () {
            activeOpenInput = input;
            syncOpenDropdownPosition(input);
            window.requestAnimationFrame(() => syncOpenDropdownPosition(input));
            setTimeout(() => syncOpenDropdownPosition(input), 40);
        };
        const onCloseDropdown = function () {
            if (activeOpenInput === input) activeOpenInput = null;
        };
        input.addEventListener('open:countryselector', onOpenDropdown);
        input.addEventListener('open:countrydropdown', onOpenDropdown);
        input.addEventListener('close:countryselector', onCloseDropdown);
        input.addEventListener('close:countrydropdown', onCloseDropdown);

        const flagBtn = input.closest('.iti')?.querySelector('.iti__selected-country');
        if (flagBtn) {
            flagBtn.addEventListener('click', function () {
                setTimeout(() => {
                    const els = getDetachedDropdownEls(input, iti);
                    if (els && !els.selectorEl.classList.contains('iti__hide')) {
                        activeOpenInput = input;
                        syncOpenDropdownPosition(input);
                    }
                }, 0);
            });
        }

        input.addEventListener('input', function () {
            const v = String(input.value || '').trim();
            if (v.startsWith('+') && v.length > 3) {
                try { iti.setNumber(v); } catch (_) {}
                syncInputDialPadding(input);
            }
            syncHiddenMetadata(input, iti);
            if (input.classList.contains('iti-invalid-input')) {
                validateInput(input, { showUI: true });
            }
        });

        input.addEventListener('countrychange', function () {
            syncInputDialPadding(input);
            syncHiddenMetadata(input, iti);
            if (activeOpenInput === input) scheduleDropdownReposition();
            if (String(input.value || '').trim()) {
                validateInput(input, { showUI: true });
            }
        });

        input.addEventListener('blur', function () {
            if (String(input.value || '').trim()) {
                validateInput(input, { showUI: true });
            }
        });

        if (input.form) {
            bindFormHooks(input.form);
        }

        return iti;
    }

    function resolveEl(inputOrSelector) {
        if (!inputOrSelector) return null;
        if (typeof inputOrSelector === 'string') return document.querySelector(inputOrSelector);
        if (inputOrSelector.jquery) return inputOrSelector[0] || null;
        return inputOrSelector;
    }

    function initAll(root = document) {
        if (!root || typeof root.querySelectorAll !== 'function') return;
        const nodes = root.querySelectorAll(PHONE_INPUT_SELECTOR);
        nodes.forEach((el) => initInput(el));
    }

    function setNumber(inputOrSelector, rawNumber) {
        const el = resolveEl(inputOrSelector);
        if (!el) return;
        const iti = instances.get(el) || initInput(el);
        const norm = preNormalizeForInit(rawNumber);
        if (iti && typeof iti.setNumber === 'function') {
            iti.setNumber(norm || '');
            syncInputDialPadding(el);
            syncHiddenMetadata(el, iti);
        } else {
            el.value = norm || '';
        }
    }

    function getNumber(inputOrSelector) {
        const el = resolveEl(inputOrSelector);
        if (!el) return '';
        const iti = instances.get(el);
        return computeE164(el, iti);
    }

    function getCountryCode(inputOrSelector) {
        const el = resolveEl(inputOrSelector);
        if (!el) return 'ID';
        const iti = instances.get(el);
        const cd = getCountryObj(iti);
        return (cd && cd.iso2 ? cd.iso2 : (el.dataset.countryIso || 'ID')).toUpperCase();
    }

    function setCountry(inputOrSelector, iso2) {
        const el = resolveEl(inputOrSelector);
        if (!el) return;
        const iti = instances.get(el) || initInput(el);
        setCountryIso(iti, iso2);
        syncInputDialPadding(el);
        syncHiddenMetadata(el, iti);
    }

    function validate(inputOrSelector, opts = { showUI: true }) {
        const el = resolveEl(inputOrSelector);
        if (!el) return { valid: false, e164: '', country: 'ID', message: 'Input tidak ditemukan.' };
        if (!instances.has(el)) initInput(el);
        return validateInput(el, opts);
    }

    window.MTBPhone = {
        initInput,
        initAll,
        setNumber,
        setCountry,
        getNumber,
        getCountryCode,
        validate,
        repositionDropdown: syncOpenDropdownPosition,
        syncPadding: syncInputDialPadding,
        getInstance: (el) => instances.get(resolveEl(el)) || null
    };

    function boot() {
        initAll(document);

        window.addEventListener('scroll', scheduleDropdownReposition, true);
        window.addEventListener('resize', scheduleDropdownReposition, { passive: true });
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', scheduleDropdownReposition, { passive: true });
            window.visualViewport.addEventListener('scroll', scheduleDropdownReposition, { passive: true });
        }

        document.addEventListener('shown.bs.modal', function (e) {
            const modal = e.target;
            if (!modal) return;
            initAll(modal);
            modal.querySelectorAll('input').forEach((el) => {
                if (instances.has(el)) {
                    if (el.value) {
                        const norm = preNormalizeForInit(el.value);
                        if (norm) {
                            try { instances.get(el).setNumber(norm); } catch (_) {}
                            syncHiddenMetadata(el, instances.get(el));
                        }
                    }
                    syncInputDialPadding(el);
                }
            });
        });

        document.addEventListener('hide.bs.modal', function () {
            if (activeOpenInput) {
                const iti = instances.get(activeOpenInput);
                if (iti && typeof iti.closeCountrySelector === 'function') {
                    try { iti.closeCountrySelector(); } catch (_) {}
                }
                activeOpenInput = null;
            }
        });

        const observer = new MutationObserver(function (mutations) {
            for (const m of mutations) {
                for (const node of m.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    if (node.matches && node.matches(PHONE_INPUT_SELECTOR)) {
                        initInput(node);
                    } else if (node.querySelectorAll) {
                        initAll(node);
                    }
                }
            }
        });
        if (document.body) {
            observer.observe(document.body, { childList: true, subtree: true });
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
