/**
 * MediaTech Billing — Universal Multi-Device FCM WebView & Portal Bridge
 *
 * Automatically synchronizes Firebase Cloud Messaging (FCM) device tokens across:
 *   - Customer Portal (/customer/*)
 *   - Admin Portal (/admin/*)
 *   - Collector Portal (/collector/*)
 *   - Technician Portal (/technician/*)
 *   - Agent & NOC Portals (/agent/*, /noc/*)
 *
 * Works seamlessly with BOTH:
 *   1. Upgraded Android APK (WebAppInterface.getDeviceInfoJson() + onNewToken broadcast)
 *   2. Already-installed legacy Android APK (WebAppInterface.getFCMToken() -> window.onTokenReceived(token))
 */
(function () {
    if (window.__mediatechFcmSyncInitialized) return;
    window.__mediatechFcmSyncInitialized = true;

    const INSTALL_ID_KEY = 'mt_fcm_installation_id';
    const LAST_SYNC_KEY = 'mt_fcm_last_sync_meta';
    const RESYNC_INTERVAL_MS = 5 * 60 * 1000; // Re-verify every 5 minutes on foreground resume

    function detectPortalScope() {
        const p = String(window.location.pathname || '').toLowerCase();
        if (p.startsWith('/admin')) return 'admin';
        if (p.startsWith('/collector')) return 'collector';
        if (p.startsWith('/customer')) return 'customer';
        if (p.startsWith('/technician')) return 'technician';
        if (p.startsWith('/agent')) return 'agent';
        if (p.startsWith('/noc')) return 'noc';
        return '';
    }

    function isLoginPage() {
        const p = String(window.location.pathname || '').toLowerCase();
        return /\/(login|otp|2fa|register)(\/|$)/.test(p);
    }

    function generateUuidV4() {
        if (window.crypto && typeof window.crypto.randomUUID === 'function') {
            return window.crypto.randomUUID();
        }
        const bytes = new Uint8Array(16);
        if (window.crypto && window.crypto.getRandomValues) {
            window.crypto.getRandomValues(bytes);
        } else {
            for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
        }
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }

    function getOrCreateInstallationId(nativeMeta) {
        if (nativeMeta && nativeMeta.installation_id && String(nativeMeta.installation_id).length >= 8) {
            try { localStorage.setItem(INSTALL_ID_KEY, String(nativeMeta.installation_id)); } catch (_) {}
            return String(nativeMeta.installation_id);
        }
        try {
            if (window.Android && typeof window.Android.getInstallationId === 'function') {
                const nativeId = window.Android.getInstallationId();
                if (nativeId && String(nativeId).length >= 8) {
                    localStorage.setItem(INSTALL_ID_KEY, String(nativeId));
                    return String(nativeId);
                }
            }
        } catch (_) {}

        try {
            let stored = localStorage.getItem(INSTALL_ID_KEY);
            if (!stored || stored.length < 8) {
                stored = 'webv-' + generateUuidV4();
                localStorage.setItem(INSTALL_ID_KEY, stored);
            }
            return stored;
        } catch (_) {
            if (!window.__mtSessionInstallId) {
                window.__mtSessionInstallId = 'mem-' + generateUuidV4();
            }
            return window.__mtSessionInstallId;
        }
    }

    function getNativeDeviceMetadata() {
        try {
            if (window.Android && typeof window.Android.getDeviceInfoJson === 'function') {
                const raw = window.Android.getDeviceInfoJson();
                if (raw) return JSON.parse(raw);
            }
        } catch (_) {}
        return null;
    }

    function getBrowserPermissionState(nativeMeta) {
        if (nativeMeta && nativeMeta.notification_permission) {
            return String(nativeMeta.notification_permission);
        }
        if ('Notification' in window && Notification.permission) {
            return Notification.permission;
        }
        return window.Android ? 'granted' : 'unknown';
    }

    let syncInProgress = false;

    async function postRegisterWithRetry(payload) {
        const scope = detectPortalScope();
        const delays = [0, 1500, 4000, 10000];
        let lastErr = null;

        for (let attempt = 0; attempt < delays.length; attempt++) {
            if (delays[attempt] > 0) {
                await new Promise(r => setTimeout(r, delays[attempt]));
            }
            try {
                const resp = await fetch('/api/fcm/register', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Accept': 'application/json',
                        'X-Requested-With': 'XMLHttpRequest',
                        ...(scope ? { 'X-Portal-Scope': scope } : {})
                    },
                    credentials: 'same-origin',
                    body: JSON.stringify(payload)
                });

                if (resp.status === 401 || resp.status === 403) {
                    return null; // Not logged in yet; do not retry aggressively
                }
                const json = await resp.json();
                if (resp.ok && json && json.success) {
                    try {
                        localStorage.setItem(LAST_SYNC_KEY, JSON.stringify({
                            tokenSlice: String(payload.token).slice(-12),
                            scope,
                            perm: payload.notification_permission,
                            ts: Date.now()
                        }));
                    } catch (_) {}
                    return json;
                }
                lastErr = new Error(json?.message || `HTTP ${resp.status}`);
            } catch (err) {
                lastErr = err;
            }
        }
        if (lastErr) {
            console.warn('[FCM-SYNC] Registration retry exhausted:', lastErr.message);
        }
        return null;
    }

    async function handleIncomingToken(token, optionalMetaInput) {
        if (!token || typeof token !== 'string' || token.trim().length < 20) return;
        if (isLoginPage()) return;
        if (syncInProgress) return;

        let parsedMeta = null;
        if (optionalMetaInput) {
            if (typeof optionalMetaInput === 'string') {
                try { parsedMeta = JSON.parse(optionalMetaInput); } catch (_) {}
            } else if (typeof optionalMetaInput === 'object') {
                parsedMeta = optionalMetaInput;
            }
        }
        if (!parsedMeta) {
            parsedMeta = getNativeDeviceMetadata();
        }

        const installationId = getOrCreateInstallationId(parsedMeta);
        const permission = getBrowserPermissionState(parsedMeta);

        const payload = {
            token: token.trim(),
            installation_id: installationId,
            device_name: parsedMeta?.device_name || null,
            device_model: parsedMeta?.device_model || null,
            manufacturer: parsedMeta?.manufacturer || null,
            platform: parsedMeta?.platform || (window.Android ? 'android' : 'web'),
            app_name: parsedMeta?.app_name || null,
            package_name: parsedMeta?.package_name || null,
            app_version: parsedMeta?.app_version || null,
            notification_permission: permission,
            firebase_project_id: parsedMeta?.firebase_project_id || null
        };

        syncInProgress = true;
        try {
            await postRegisterWithRetry(payload);
        } finally {
            syncInProgress = false;
        }
    }

    // Expose standard global callbacks invoked by WebAppInterface.kt & WebViewFragment.kt
    window.onTokenReceived = function (token, nativeMetaJson) {
        handleIncomingToken(token, nativeMetaJson);
    };
    window.updateTokenOnServer = window.onTokenReceived;

    window.reportFcmNotificationOpened = function (notificationId) {
        if (!notificationId) return;
        fetch('/api/fcm/telemetry', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Requested-With': 'XMLHttpRequest'
            },
            credentials: 'same-origin',
            body: JSON.stringify({
                notification_id: String(notificationId),
                event: 'opened',
                installation_id: getOrCreateInstallationId(null)
            })
        }).catch(() => {});
    };

    function requestAndroidTokenSync(force = false) {
        if (isLoginPage()) return;
        if (!window.Android || typeof window.Android.getFCMToken !== 'function') return;

        if (!force) {
            try {
                const prev = JSON.parse(localStorage.getItem(LAST_SYNC_KEY) || 'null');
                const scope = detectPortalScope();
                if (prev && prev.scope === scope && (Date.now() - (prev.ts || 0)) < 15000) {
                    return; //Synced within last 15s on this portal
                }
            } catch (_) {}
        }

        try {
            window.Android.getFCMToken();
        } catch (err) {
            console.warn('[FCM-SYNC] Android.getFCMToken() error:', err.message);
        }
    }

    // Check URL query if opened from notification deep-link with ?fcm_nid=...
    try {
        const params = new URLSearchParams(window.location.search);
        const nid = params.get('fcm_nid');
        if (nid) {
            window.reportFcmNotificationOpened(nid);
        }
    } catch (_) {}

    // Initial sync on page load
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => requestAndroidTokenSync(false));
    } else {
        requestAndroidTokenSync(false);
    }

    // Re-sync when app returns to foreground after >= 5 minutes
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            try {
                const prev = JSON.parse(localStorage.getItem(LAST_SYNC_KEY) || 'null');
                if (!prev || (Date.now() - (prev.ts || 0)) >= RESYNC_INTERVAL_MS) {
                    requestAndroidTokenSync(true);
                }
            } catch (_) {
                requestAndroidTokenSync(true);
            }
        }
    });
})();
