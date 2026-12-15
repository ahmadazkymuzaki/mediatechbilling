/**
 * MediaTech Billing — Adaptive Cloudflare Turnstile Client Controller
 *
 * Security Principle:
 * - Backend (`services/authSecurityService.js`) is the sole authority for rate limiting & Turnstile token verification.
 * - This controller only renders the Turnstile challenge widget when the backend signals `captchaRequired: true`
 *   with a valid `turnstileSiteKey`, and attaches `cf-turnstile-response` to both form POSTs and AJAX/fetch logins.
 * - If Turnstile credentials are not configured on the server, nothing is rendered and existing login flows are untouched.
 */
(function () {
    'use strict';

    const AUTH_URL_PATTERN = /\/(admin\/login|customer\/login(\/email)?|customer\/otp(\/email)?|collector\/login|cashier\/login|agent\/login|technician\/(request-otp|verify-otp|login-password)|teknisi\/(request-otp|verify-otp|login-password)|api\/register\/request-otp)(\?|$)/i;

    let turnstileScriptPromise = null;
    let activeSiteKey = '';
    let activeWidgetId = null;
    let latestToken = '';

    function detectPortalFromLocation() {
        const p = (window.location.pathname || '').toLowerCase();
        if (p.startsWith('/admin')) return 'admin';
        if (p.startsWith('/collector')) return 'collector';
        if (p.startsWith('/cashier')) return 'cashier';
        if (p.startsWith('/agent')) return 'agent';
        if (p.startsWith('/technician') || p.startsWith('/teknisi')) return 'technician';
        return 'customer';
    }

    function loadTurnstileApi() {
        if (window.turnstile && typeof window.turnstile.render === 'function') {
            return Promise.resolve(window.turnstile);
        }
        if (turnstileScriptPromise) return turnstileScriptPromise;

        turnstileScriptPromise = new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
            script.async = true;
            script.defer = true;
            script.onload = () => {
                if (window.turnstile) resolve(window.turnstile);
                else reject(new Error('Turnstile API unavailable'));
            };
            script.onerror = () => reject(new Error('Failed loading Cloudflare Turnstile script'));
            document.head.appendChild(script);
        });

        return turnstileScriptPromise;
    }

    function findPrimaryLoginForm() {
        const candidates = [
            document.getElementById('loginForm'),
            document.getElementById('passwordForm'),
            document.getElementById('otpForm'),
            document.getElementById('phoneForm'),
            document.querySelector('form[action*="/login"]'),
            document.querySelector('form[action*="/otp"]'),
            document.querySelector('form[action*="/request-otp"]'),
            document.querySelector('form')
        ].filter(Boolean);
        return candidates.find((f) => f.style.display !== 'none') || candidates[0] || null;
    }

    function ensureHiddenTokenInput(form, token) {
        if (!form) return;
        let input = form.querySelector('input[name="cf-turnstile-response"]');
        if (!input) {
            input = document.createElement('input');
            input.type = 'hidden';
            input.name = 'cf-turnstile-response';
            form.appendChild(input);
        }
        input.value = token || '';
    }

    function ensureWidgetContainer(form) {
        let wrap = document.getElementById('mtbTurnstileWrap');
        if (wrap) return wrap;

        wrap = document.createElement('div');
        wrap.id = 'mtbTurnstileWrap';
        wrap.style.cssText = 'margin: 14px 0 16px; padding: 12px; border-radius: 12px; background: #f8fafc; border: 1px solid #e2e8f0; text-align: center;';

        const caption = document.createElement('div');
        caption.style.cssText = 'font-size: 12px; font-weight: 600; color: #475569; margin-bottom: 8px;';
        caption.textContent = 'Verifikasi keamanan diperlukan sebelum melanjutkan login:';
        wrap.appendChild(caption);

        const slot = document.createElement('div');
        slot.id = 'mtbTurnstileSlot';
        slot.style.cssText = 'display: inline-block; min-height: 65px;';
        wrap.appendChild(slot);

        const submitBtn = form ? form.querySelector('button[type="submit"], input[type="submit"]') : null;
        if (submitBtn && submitBtn.parentNode) {
            submitBtn.parentNode.insertBefore(wrap, submitBtn);
        } else if (form) {
            form.appendChild(wrap);
        }
        return wrap;
    }

    async function activateTurnstile(siteKey) {
        if (!siteKey) return;
        activeSiteKey = siteKey;
        const form = findPrimaryLoginForm();
        if (!form) return;

        ensureWidgetContainer(form);
        try {
            const ts = await loadTurnstileApi();
            const slot = document.getElementById('mtbTurnstileSlot');
            if (!slot) return;

            if (activeWidgetId !== null) {
                latestToken = '';
                ensureHiddenTokenInput(form, '');
                ts.reset(activeWidgetId);
                return;
            }

            activeWidgetId = ts.render(slot, {
                sitekey: activeSiteKey,
                theme: 'light',
                callback: function (token) {
                    latestToken = token || '';
                    ensureHiddenTokenInput(form, latestToken);
                },
                'expired-callback': function () {
                    latestToken = '';
                    ensureHiddenTokenInput(form, '');
                },
                'error-callback': function () {
                    latestToken = '';
                    ensureHiddenTokenInput(form, '');
                }
            });
        } catch (err) {
            console.warn('[SECURITY-TURNSTILE]', err.message);
        }
    }

    function resetWidgetAfterAttempt() {
        if (activeWidgetId !== null && window.turnstile) {
            latestToken = '';
            const form = findPrimaryLoginForm();
            ensureHiddenTokenInput(form, '');
            try { window.turnstile.reset(activeWidgetId); } catch (_) {}
        }
    }

    // 1. Intercept window.fetch for collector / cashier / register login forms
    if (typeof window.fetch === 'function') {
        const origFetch = window.fetch.bind(window);
        window.fetch = async function (input, init) {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            if (AUTH_URL_PATTERN.test(url) && init && String(init.method || 'GET').toUpperCase() === 'POST' && latestToken) {
                try {
                    const headers = init.headers || {};
                    const ct = headers['Content-Type'] || headers['content-type'] || '';
                    if (typeof init.body === 'string' && ct.includes('application/json')) {
                        const parsed = JSON.parse(init.body);
                        if (!parsed['cf-turnstile-response']) {
                            parsed['cf-turnstile-response'] = latestToken;
                            init = { ...init, body: JSON.stringify(parsed) };
                        }
                    } else if (init.body instanceof FormData && !init.body.has('cf-turnstile-response')) {
                        init.body.append('cf-turnstile-response', latestToken);
                    }
                } catch (_) {}
            }

            const resp = await origFetch(input, init);
            if (AUTH_URL_PATTERN.test(url)) {
                try {
                    const clone = resp.clone();
                    const json = await clone.json();
                    if (json && json.captchaRequired && json.turnstileSiteKey) {
                        activateTurnstile(json.turnstileSiteKey);
                    } else if (!resp.ok) {
                        resetWidgetAfterAttempt();
                    }
                } catch (_) {}
            }
            return resp;
        };
    }

    // 2. Intercept jQuery $.ajax for admin & customer login forms
    function hookJQuery() {
        const $ = window.jQuery;
        if (!$ || $._mtbTurnstileHooked) return;
        $._mtbTurnstileHooked = true;

        $.ajaxPrefilter(function (options, originalOptions) {
            if (!options || !AUTH_URL_PATTERN.test(options.url || '')) return;
            if (String(options.type || options.method || 'GET').toUpperCase() !== 'POST') return;
            if (!latestToken) return;

            if (typeof options.data === 'string' && !options.data.includes('cf-turnstile-response=')) {
                options.data += (options.data ? '&' : '') + 'cf-turnstile-response=' + encodeURIComponent(latestToken);
            } else if (originalOptions && originalOptions.data && typeof originalOptions.data === 'object' && !(originalOptions.data instanceof FormData)) {
                originalOptions.data['cf-turnstile-response'] = latestToken;
                options.data = $.param(originalOptions.data);
            }
        });

        $(document).ajaxComplete(function (_event, xhr, settings) {
            if (!settings || !AUTH_URL_PATTERN.test(settings.url || '')) return;
            const json = xhr && xhr.responseJSON;
            if (json && json.captchaRequired && json.turnstileSiteKey) {
                activateTurnstile(json.turnstileSiteKey);
            } else if (xhr && xhr.status >= 400) {
                resetWidgetAfterAttempt();
            }
        });
    }

    // 3. Initial page-load check (covers traditional form-POST pages like /agent/login, /technician/login, /customer/otp)
    async function checkInitialRequirement() {
        hookJQuery();
        const form = findPrimaryLoginForm();
        const serverSiteKey = form && form.dataset ? (form.dataset.turnstileSitekey || '').trim() : '';
        if (serverSiteKey) {
            activateTurnstile(serverSiteKey);
            return;
        }
        try {
            const portal = detectPortalFromLocation();
            const res = await fetch('/api/security/captcha-status?portal=' + encodeURIComponent(portal), {
                credentials: 'same-origin',
                headers: { 'Accept': 'application/json' }
            });
            if (!res.ok) return;
            const data = await res.json();
            if (data && data.active && data.required && data.siteKey) {
                activateTurnstile(data.siteKey);
            }
        } catch (_) {}
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', checkInitialRequirement);
    } else {
        checkInitialRequirement();
    }
})();
