/**
 * MediaTech Billing — Reusable "Connected Accounts → Google Account" Widget & OAuth Alert Handler
 *
 * Mounts automatically into any container matching `[data-google-connect-widget]`:
 *   <div data-google-connect-widget data-portal="customer" data-return-to="/customer/billing/profile"></div>
 * Also translates `?oauth_error=...` and `?oauth_linked=1` query params into clear Indonesian alerts on Login & Profile pages.
 */
(function () {
    'use strict';

    const OAUTH_MESSAGES = {
        google_not_configured: {
            type: 'warning',
            text: 'Fitur masuk dengan Google belum diaktifkan pada server. Silakan masuk menggunakan metode standar.'
        },
        oauth_cancelled: {
            type: 'info',
            text: 'Proses otorisasi Google dibatalkan.'
        },
        account_not_linked: {
            type: 'warning',
            text: 'Akun Google ini belum terhubung dengan akun MediaTech Billing Anda. Silakan masuk menggunakan akun existing terlebih dahulu, lalu pilih "Connect Google" pada menu Profil / Keamanan Akun.'
        },
        email_already_registered: {
            type: 'warning',
            text: 'Email Google ini sudah terdaftar pada akun pelanggan. Silakan masuk menggunakan Nomor WhatsApp Anda terlebih dahulu, lalu hubungkan Google melalui menu Profil.'
        },
        account_inactive: {
            type: 'danger',
            text: 'Akun Anda sedang dinonaktifkan atau ditangguhkan. Hubungi administrator layanan.'
        },
        google_already_linked: {
            type: 'danger',
            text: 'Konflik Akun: Akun Google tersebut sudah terhubung ke akun MediaTech Billing lain. Gunakan akun Google milik Anda sendiri atau lepaskan tautan pada akun sebelumnya.'
        },
        role_login_disabled: {
            type: 'warning',
            text: 'Login Google untuk role ini sedang dinonaktifkan oleh kebijakan sistem. Gunakan login standar.'
        },
        invalid_state: {
            type: 'danger',
            text: 'Sesi otorisasi Google telah kadaluarsa atau tidak valid. Silakan ulangi kembali.'
        },
        token_validation_failed: {
            type: 'danger',
            text: 'Validasi token keamanan Google gagal. Pastikan email Google Anda terverifikasi lalu coba kembali.'
        },
        session_mismatch: {
            type: 'warning',
            text: 'Sesi login berubah saat proses penautan berlangsung. Silakan coba kembali.'
        },
        auth_required: {
            type: 'warning',
            text: 'Silakan masuk terlebih dahulu ke akun MediaTech Billing Anda sebelum menghubungkan Google Account.'
        }
    };

    function esc(v) {
        return String(v ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function renderOAuthQueryBanner() {
        const params = new URLSearchParams(window.location.search);
        const errCode = params.get('oauth_error') || params.get('error');
        const linkedOk = params.get('oauth_linked') === '1';

        let bannerInfo = null;
        if (linkedOk) {
            bannerInfo = {
                type: 'success',
                text: 'Akun Google berhasil dihubungkan! Sekarang Anda dapat masuk menggunakan tombol Continue with Google.'
            };
        } else if (errCode && OAUTH_MESSAGES[errCode]) {
            bannerInfo = OAUTH_MESSAGES[errCode];
        }
        if (!bannerInfo) return;

        const targetAnchor =
            document.querySelector('[data-oauth-banner-slot]') ||
            document.querySelector('[data-google-connect-widget]') ||
            document.querySelector('form');

        if (!targetAnchor || !targetAnchor.parentNode) return;

        const bgMap = {
            success: { bg: '#ecfdf5', border: '#a7f3d0', color: '#065f46' },
            warning: { bg: '#fffbeb', border: '#fde68a', color: '#92400e' },
            danger: { bg: '#fef2f2', border: '#fecaca', color: '#991b1b' },
            info: { bg: '#eff6ff', border: '#bfdbfe', color: '#1e40af' }
        };
        const st = bgMap[bannerInfo.type] || bgMap.info;

        const div = document.createElement('div');
        div.setAttribute('role', 'alert');
        div.style.cssText = `background:${st.bg};border:1px solid ${st.border};color:${st.color};padding:10px 14px;border-radius:10px;font-size:13px;font-weight:600;margin-bottom:14px;line-height:1.45;`;
        div.textContent = bannerInfo.text;
        targetAnchor.parentNode.insertBefore(div, targetAnchor);

        // Clean URL query parameters cleanly without reload
        try {
            params.delete('oauth_error');
            params.delete('oauth_linked');
            if (OAUTH_MESSAGES[params.get('error')]) params.delete('error');
            const nextQs = params.toString();
            const cleanUrl = window.location.pathname + (nextQs ? `?${nextQs}` : '') + window.location.hash;
            window.history.replaceState({}, '', cleanUrl);
        } catch (_) {}
    }

    async function mountConnectedAccountWidget(el) {
        const portal = el.getAttribute('data-portal') || '';
        const returnTo = el.getAttribute('data-return-to') || window.location.pathname;

        try {
            const res = await fetch(`/auth/google/status?portal=${encodeURIComponent(portal)}`, {
                headers: { Accept: 'application/json' },
                credentials: 'same-origin'
            });
            const json = await res.json();
            if (!res.ok || !json.success) return;

            const conn = json.connectedAccount;
            const linkHref = `/auth/google/link?portal=${encodeURIComponent(portal)}&returnTo=${encodeURIComponent(returnTo)}`;

            el.innerHTML = `
                <div style="background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:16px 18px;">
                    <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;">
                        <div style="display:flex;align-items:center;gap:12px;">
                            <div style="width:40px;height:40px;border-radius:10px;border:1px solid #e2e8f0;background:#f8fafc;display:flex;align-items:center;justify-content:center;flex-shrink:0;">
                                <svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">
                                    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
                                    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
                                    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
                                    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
                                </svg>
                            </div>
                            <div>
                                <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#64748b;">Connected Accounts</div>
                                <div style="font-size:15px;font-weight:700;color:#0f172a;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                                    <span>Google Account</span>
                                    ${conn
                                        ? '<span style="background:#ecfdf5;color:#047857;border:1px solid #a7f3d0;font-size:11px;padding:2px 8px;border-radius:999px;font-weight:600;">Terhubung</span>'
                                        : '<span style="background:#f1f5f9;color:#475569;border:1px solid #e2e8f0;font-size:11px;padding:2px 8px;border-radius:999px;font-weight:600;">Belum Terhubung</span>'}
                                </div>
                                ${conn
                                    ? `<div style="font-size:12.5px;color:#475569;margin-top:2px;">
                                           <strong>${esc(conn.email)}</strong> • Dihubungkan: ${esc(conn.linkedAt || '—')}
                                       </div>`
                                    : `<div style="font-size:12.5px;color:#64748b;margin-top:2px;">
                                           Hubungkan akun Google Anda untuk masuk dengan satu klik secara aman.
                                       </div>`}
                            </div>
                        </div>
                        <div>
                            ${conn
                                ? `<button type="button" data-btn-unlink-google style="background:#ffffff;color:#dc2626;border:1px solid #fecaca;border-radius:8px;padding:7px 14px;font-size:13px;font-weight:600;cursor:pointer;">
                                       Disconnect Google
                                   </button>`
                                : (json.oauthConfigured
                                    ? `<a href="${esc(linkHref)}" style="display:inline-flex;align-items:center;gap:8px;background:#0b5ed7;color:#ffffff;text-decoration:none;border-radius:8px;padding:8px 15px;font-size:13px;font-weight:600;">
                                           Connect Google
                                       </a>`
                                    : `<span style="font-size:12px;color:#94a3b8;">OAuth belum dikonfigurasi</span>`)}
                        </div>
                    </div>
                </div>
            `;

            const unlinkBtn = el.querySelector('[data-btn-unlink-google]');
            if (unlinkBtn) {
                unlinkBtn.addEventListener('click', async () => {
                    if (!confirm('Putuskan koneksi Google Account dari profil Anda? Anda tetap dapat login menggunakan metode standar.')) return;
                    unlinkBtn.disabled = true;
                    try {
                        const uRes = await fetch('/auth/google/unlink', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                            credentials: 'same-origin',
                            body: JSON.stringify({ portal })
                        });
                        const uJson = await uRes.json();
                        if (!uRes.ok || !uJson.success) {
                            alert(uJson.message || 'Gagal memutuskan akun Google.');
                            unlinkBtn.disabled = false;
                            return;
                        }
                        await mountConnectedAccountWidget(el);
                    } catch (_) {
                        alert('Terjadi gangguan jaringan.');
                        unlinkBtn.disabled = false;
                    }
                });
            }
        } catch (_) {}
    }

    function init() {
        renderOAuthQueryBanner();
        document.querySelectorAll('[data-google-connect-widget]').forEach((el) => {
            mountConnectedAccountWidget(el);
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
