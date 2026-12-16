/**
 * MediaTechBilling — Persistent Sidebar & Partial Page Navigation Engine
 *
 * Keeps the Admin Sidebar DOM node, scroll position, and submenu collapse states
 * 100% persistent across all internal /admin/* navigations using Fetch + History API.
 * Only `.main-content` (and page-scoped styles/modals/scripts) are swapped.
 *
 * Safeguards:
 * - Zero full-page reload on internal sidebar & admin link clicks
 * - Browser Back / Forward (`popstate`), Direct URL, Refresh, Bookmark support
 * - Automatic cleanup of Chart.js instances, Bootstrap modals/backdrops, page intervals,
 *   and page-scoped DOM nodes to prevent memory leaks & duplicate handlers
 * - Global library deduplication (never reloads jQuery, Bootstrap, SweetAlert2, etc.)
 * - Unsaved form change guard
 * - Graceful automatic fallback to full page navigation on auth redirect (login),
 *   non-HTML response, missing `.main-content`, or unrecoverable script collision
 */
(function () {
    'use strict';

    if (window.__MTB_PERSISTENT_NAV_LOADED__) return;
    window.__MTB_PERSISTENT_NAV_LOADED__ = true;

    const GLOBAL_SCRIPT_PATTERNS = [
        /jquery/i,
        /bootstrap(\.bundle)?(\.min)?\.js/i,
        /sweetalert2/i,
        /admin-main\.js/i,
        /persistent-nav\.js/i,
        /chart(\.umd)?(\.min)?\.js/i,
        /datatables/i,
        /leaflet(\.min)?\.js/i,
        /qrcode(\.min)?\.js/i,
        /tesseract(\.min)?\.js/i,
        /select2/i,
        /apexcharts/i,
        /marked(\.min)?\.js/i,
        /xlsx(\.full)?(\.min)?\.js/i,
        /jspdf/i,
        /codemirror/i,
        /intlTelInput/i,
        /intl-phone-init\.js/i
    ];

    const SKIP_PATH_PATTERNS = [
        /^\/admin\/logout/i,
        /^\/admin\/login/i,
        /\/backup(\?|$)/i,
        /\/export/i,
        /\/download/i,
        /\/print/i,
        /\/pdf/i,
        /\/excel/i,
        /\/csv/i
    ];

    const SIDEBAR_SCROLL_KEY = 'mtb_sidebar_scroll_top';
    let activeAbortController = null;
    let isNavigating = false;
    let isExecutingPageScripts = false;

    // Track page-scoped timers & delegated document listeners created during partial page execution
    const pageIntervals = new Set();
    const pageTimeouts = new Set();
    const pageCleanupHooks = [];

    const origSetInterval = window.setInterval.bind(window);
    const origClearInterval = window.clearInterval.bind(window);
    const origSetTimeout = window.setTimeout.bind(window);
    const origClearTimeout = window.clearTimeout.bind(window);
    const origDocAddEventListener = document.addEventListener.bind(document);

    window.setInterval = function (fn, delay, ...args) {
        const id = origSetInterval(fn, delay, ...args);
        if (isExecutingPageScripts) pageIntervals.add(id);
        return id;
    };
    window.clearInterval = function (id) {
        pageIntervals.delete(id);
        return origClearInterval(id);
    };
    window.setTimeout = function (fn, delay, ...args) {
        const id = origSetTimeout(fn, delay, ...args);
        if (isExecutingPageScripts && delay > 5000) pageTimeouts.add(id);
        return id;
    };
    window.clearTimeout = function (id) {
        pageTimeouts.delete(id);
        return origClearTimeout(id);
    };

    // Intercept DOMContentLoaded registrations while executing dynamically loaded page scripts
    document.addEventListener = function (type, listener, options) {
        if (isExecutingPageScripts && type === 'DOMContentLoaded' && typeof listener === 'function') {
            origSetTimeout(() => {
                try { listener.call(document, new Event('DOMContentLoaded')); } catch (err) { console.error('[PJAX] DOMContentLoaded hook error:', err); }
            }, 0);
            return;
        }
        return origDocAddEventListener(type, listener, options);
    };

    // Expose cleanup hook registration API for pages
    window.mtbRegisterPageCleanup = function (fn) {
        if (typeof fn === 'function') pageCleanupHooks.push(fn);
    };

    // -------------------------------------------------------------------------
    // Top Progress Bar & Loading State (Main Content Area ONLY)
    // -------------------------------------------------------------------------
    function ensureProgressBar() {
        let bar = document.getElementById('mtbNavProgress');
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'mtbNavProgress';
            bar.style.cssText = [
                'position:fixed',
                'top:0',
                'left:var(--sidebar-w, 280px)',
                'right:0',
                'height:3px',
                'background:linear-gradient(90deg, #6366f1, #8b5cf6, #06b6d4)',
                'z-index:2000',
                'transform-origin:left center',
                'transform:scaleX(0)',
                'opacity:0',
                'transition:transform 0.25s ease, opacity 0.2s ease',
                'pointer-events:none'
            ].join(';');
            document.body.appendChild(bar);
        }
        return bar;
    }

    function startLoadingUI() {
        const bar = ensureProgressBar();
        bar.style.left = window.innerWidth < 768 ? '0' : 'var(--sidebar-w, 280px)';
        bar.style.opacity = '1';
        bar.style.transform = 'scaleX(0.35)';
        const main = document.querySelector('.main-content');
        if (main) {
            main.style.transition = 'opacity 0.15s ease';
            main.style.opacity = '0.6';
        }
    }

    function finishLoadingUI() {
        const bar = document.getElementById('mtbNavProgress');
        if (bar) {
            bar.style.transform = 'scaleX(1)';
            origSetTimeout(() => {
                bar.style.opacity = '0';
                origSetTimeout(() => { bar.style.transform = 'scaleX(0)'; }, 200);
            }, 120);
        }
        const main = document.querySelector('.main-content');
        if (main) {
            main.style.opacity = '1';
        }
    }

    // -------------------------------------------------------------------------
    // Sidebar State: Scroll Position & Active Highlight (NEVER reloads sidebar)
    // -------------------------------------------------------------------------
    function saveSidebarScroll() {
        const scroller = document.querySelector('.sidebar .sidebar-scroller');
        if (scroller) {
            try { sessionStorage.setItem(SIDEBAR_SCROLL_KEY, String(scroller.scrollTop)); } catch (_) {}
        }
    }

    function restoreSidebarScroll() {
        const scroller = document.querySelector('.sidebar .sidebar-scroller');
        if (!scroller) return;
        try {
            const saved = parseInt(sessionStorage.getItem(SIDEBAR_SCROLL_KEY) || '0', 10);
            if (!isNaN(saved) && saved > 0) scroller.scrollTop = saved;
        } catch (_) {}
    }

    // Satu sumber kebenaran untuk accordion: buka `keep`, tutup semua .collapse lain.
    function setCollapseState(col, open, root) {
        col.classList.toggle('show', open);
        const trig = root.querySelector(`[data-bs-toggle="collapse"][href="#${col.id}"]`);
        if (trig) {
            trig.setAttribute('aria-expanded', open ? 'true' : 'false');
            trig.classList.toggle('collapsed', !open);
        }
    }
    function syncSidebarAccordion(root, keep) {
        root.querySelectorAll('.collapse').forEach((col) => {
            const shouldOpen = !!keep && col === keep;
            if (col.classList.contains('show') !== shouldOpen) setCollapseState(col, shouldOpen, root);
        });
    }
    window.mtbSyncSidebarAccordion = function () {
        // Dipakai saat pencarian menu dibersihkan: kembalikan ke parent halaman aktif.
        document.querySelectorAll('.sidebar, .offcanvas-sidebar').forEach((root) => {
            const act = root.querySelector('a.submenu-link.active');
            syncSidebarAccordion(root, act ? act.closest('.collapse') : null);
        });
    };
    function keepActiveVisible(root, link) {
        const scroller = root.querySelector('.sidebar-scroller');
        if (!scroller || !link.offsetParent) return;
        const sr = scroller.getBoundingClientRect(), lr = link.getBoundingClientRect();
        if (lr.top < sr.top || lr.bottom > sr.bottom) link.scrollIntoView({ block: 'nearest' });
    }

    function updateSidebarActiveState(targetUrl) {
        const urlObj = new URL(targetUrl, window.location.origin);
        const targetPath = urlObj.pathname.replace(/\/$/, '');
        const targetFull = targetPath + urlObj.search;

        const roots = document.querySelectorAll('.sidebar, .offcanvas-sidebar');
        roots.forEach((root) => {
            const links = root.querySelectorAll('a.nav-link-premium[href^="/"], a.submenu-link[href^="/"]');
            let bestLink = null;
            let bestScore = -1;

            links.forEach((link) => {
                const href = link.getAttribute('href') || '';
                if (!href.startsWith('/')) return;
                const linkUrl = new URL(href, window.location.origin);
                const linkPath = linkUrl.pathname.replace(/\/$/, '');
                const linkFull = linkPath + linkUrl.search;

                let score = -1;
                if (linkFull === targetFull) score = 10000 + linkFull.length;
                else if (linkPath === targetPath && !linkUrl.search) score = 5000 + linkPath.length;
                else if (targetPath.startsWith(linkPath + '/')) score = linkPath.length;

                if (score > bestScore) {
                    bestScore = score;
                    bestLink = link;
                }
            });

            // Clear old active classes only (do NOT collapse already-open groups unless switching)
            root.querySelectorAll('a.nav-link-premium.active, a.submenu-link.active').forEach((el) => {
                el.classList.remove('active');
            });

            if (bestLink) {
                bestLink.classList.add('active');
                const parentCollapse = bestLink.closest('.collapse');
                // Accordion tunggal: hanya parent dari halaman aktif yang terbuka.
                // Halaman tanpa parent (link langsung) menutup semua parent.
                syncSidebarAccordion(root, parentCollapse);
                if (parentCollapse) {
                    const trigger = root.querySelector(`[data-bs-toggle="collapse"][href="#${parentCollapse.id}"]`);
                    if (trigger) trigger.classList.add('active');
                }
                keepActiveVisible(root, bestLink);
            }
        });

        updateTopbarBreadcrumb();
    }

    function updateTopbarBreadcrumb() {
        const groupEl = document.getElementById('saasCrumbGroup');
        const pageEl = document.getElementById('saasCrumbPage');
        const sep2El = document.getElementById('saasCrumbSep2');
        if (!groupEl || !pageEl) return;

        const activeSub = document.querySelector('.sidebar a.submenu-link.active');
        const activeMain = document.querySelector('.sidebar a.nav-link-premium.active');

        if (activeSub) {
            const grp = activeSub.getAttribute('data-group') || 'Modul';
            const lbl = (activeSub.querySelector('span') ? activeSub.querySelector('span').textContent : activeSub.textContent).trim();
            groupEl.textContent = grp;
            groupEl.style.display = '';
            if (sep2El) sep2El.style.display = '';
            pageEl.textContent = lbl;
        } else if (activeMain) {
            const grp = activeMain.getAttribute('data-group') || '';
            const lbl = (activeMain.querySelector('span') ? activeMain.querySelector('span').textContent : activeMain.textContent).trim();
            if (grp && grp !== lbl) {
                groupEl.textContent = grp;
                groupEl.style.display = '';
                if (sep2El) sep2El.style.display = '';
            } else {
                groupEl.style.display = 'none';
                if (sep2El) sep2El.style.display = 'none';
            }
            pageEl.textContent = lbl;
        } else {
            const rawTitle = (document.title || 'Halaman').split(' - ')[0].split(' | ')[0].trim();
            groupEl.textContent = 'Workspace';
            groupEl.style.display = '';
            if (sep2El) sep2El.style.display = '';
            pageEl.textContent = rawTitle;
        }
    }

    // -------------------------------------------------------------------------
    // Pre-Swap Resource Cleanup
    // -------------------------------------------------------------------------
    function cleanupPreviousPage() {
        // 1. Run custom page cleanup hooks
        while (pageCleanupHooks.length > 0) {
            const fn = pageCleanupHooks.pop();
            try { fn(); } catch (_) {}
        }

        // 2. Clear page-scoped intervals & long timeouts
        pageIntervals.forEach((id) => origClearInterval(id));
        pageIntervals.clear();
        pageTimeouts.forEach((id) => origClearTimeout(id));
        pageTimeouts.clear();

        // 3. Destroy active Chart.js instances
        if (window.Chart && window.Chart.instances) {
            Object.values(window.Chart.instances).forEach((chart) => {
                try { if (chart && typeof chart.destroy === 'function') chart.destroy(); } catch (_) {}
            });
        }

        // 4. Hide/dispose open Bootstrap modals & remove stuck backdrops
        if (window.bootstrap && window.bootstrap.Modal) {
            document.querySelectorAll('.modal.show').forEach((m) => {
                try {
                    const inst = window.bootstrap.Modal.getInstance(m);
                    if (inst) inst.hide();
                } catch (_) {}
            });
        }
        document.querySelectorAll('.modal-backdrop').forEach((el) => el.remove());
        document.body.classList.remove('modal-open');
        document.body.style.removeProperty('overflow');
        document.body.style.removeProperty('padding-right');

        // 5. Close mobile offcanvas if open
        const offcanvasEl = document.getElementById('sidebarOffcanvas');
        if (offcanvasEl && offcanvasEl.classList.contains('show') && window.bootstrap?.Offcanvas) {
            try {
                const oc = window.bootstrap.Offcanvas.getInstance(offcanvasEl);
                if (oc) oc.hide();
            } catch (_) {}
        }

        // 6. Remove page-scoped nodes & styles appended outside .main-content by previous partial nav
        document.querySelectorAll('[data-pjax-node="1"], [data-pjax-style="1"]').forEach((el) => el.remove());
    }

    // -------------------------------------------------------------------------
    // Unsaved Changes Guard
    // -------------------------------------------------------------------------
    async function confirmIfUnsavedChanges() {
        const hasSettingsDirty = Boolean(
            document.getElementById('saveStateBadge') &&
            document.getElementById('saveStateBadge').textContent.includes('Unsaved Changes')
        );
        const hasExplicitDirty = Boolean(window.__MTB_HAS_UNSAVED_CHANGES__) ||
            Boolean(document.querySelector('form[data-dirty="true"]'));

        if (!hasSettingsDirty && !hasExplicitDirty) return true;

        if (window.Swal && typeof window.Swal.fire === 'function') {
            const res = await window.Swal.fire({
                icon: 'warning',
                title: 'Perubahan Belum Disimpan',
                text: 'Anda memiliki perubahan yang belum disimpan. Yakin ingin meninggalkan halaman ini?',
                showCancelButton: true,
                confirmButtonText: 'Ya, Tinggalkan',
                cancelButtonText: 'Tetap di Halaman',
                confirmButtonColor: '#6366f1'
            });
            return Boolean(res.isConfirmed);
        }
        return window.confirm('Anda memiliki perubahan yang belum disimpan. Yakin ingin meninggalkan halaman ini?');
    }

    // -------------------------------------------------------------------------
    // Head CSS & Script Sync
    // -------------------------------------------------------------------------
    function normalizeAssetUrl(raw) {
        try {
            const u = new URL(raw, window.location.origin);
            return u.origin + u.pathname;
        } catch (_) {
            return String(raw || '');
        }
    }

    async function syncHeadStyles(doc) {
        const existingHrefs = new Set(
            Array.from(document.querySelectorAll('link[rel="stylesheet"]')).map((l) => normalizeAssetUrl(l.getAttribute('href')))
        );

        const loadPromises = [];
        doc.querySelectorAll('head link[rel="stylesheet"]').forEach((link) => {
            const href = link.getAttribute('href');
            if (!href) return;
            const norm = normalizeAssetUrl(href);
            if (existingHrefs.has(norm)) return;

            const newLink = document.createElement('link');
            newLink.rel = 'stylesheet';
            newLink.href = href;
            loadPromises.push(new Promise((resolve) => {
                newLink.onload = resolve;
                newLink.onerror = resolve;
                origSetTimeout(resolve, 2500);
            }));
            document.head.appendChild(newLink);
            existingHrefs.add(norm);
        });

        // Replace page-specific inline <style> blocks from <head> (never touch sidebar's inline <style>)
        doc.querySelectorAll('head style').forEach((st) => {
            const clone = document.createElement('style');
            clone.setAttribute('data-pjax-style', '1');
            clone.textContent = st.textContent;
            document.head.appendChild(clone);
        });

        if (loadPromises.length > 0) {
            await Promise.all(loadPromises);
        }
    }

    function isGlobalScript(src) {
        if (!src) return false;
        return GLOBAL_SCRIPT_PATTERNS.some((re) => re.test(src));
    }

    function loadExternalScript(src) {
        return new Promise((resolve) => {
            const s = document.createElement('script');
            s.src = src;
            s.async = false;
            s.setAttribute('data-pjax-node', '1');
            s.onload = () => resolve(true);
            s.onerror = () => resolve(false);
            document.body.appendChild(s);
        });
    }

    async function executePageScripts(doc) {
        // Exclude inert <script src="..."> tags injected via currentMain.innerHTML, which have NOT executed yet!
        const loadedSrcs = new Set(
            Array.from(document.querySelectorAll('script[src]'))
                .filter((s) => !s.closest('.main-content'))
                .map((s) => normalizeAssetUrl(s.getAttribute('src')))
        );

        // Collect external scripts in <head> AND all scripts in <body> (excluding sidebar scripts)
        const headScripts = Array.from(doc.querySelectorAll('head script[src]'));
        const bodyScripts = Array.from(doc.querySelectorAll('body script')).filter((s) => !s.closest('.sidebar, .offcanvas-sidebar, #saasTopbar'));
        const allScripts = [...headScripts, ...bodyScripts];
        isExecutingPageScripts = true;
        try {
            for (const scriptEl of allScripts) {
                const src = scriptEl.getAttribute('src');
                if (src) {
                    const norm = normalizeAssetUrl(src);
                    if (isGlobalScript(src) && loadedSrcs.has(norm)) {
                        continue; // Never reload global libraries
                    }
                    // For page-specific scripts (e.g. /js/admin-settings-saas.js), always re-execute cleanly
                    await loadExternalScript(src);
                    loadedSrcs.add(norm);
                } else {
                    const typeAttr = String(scriptEl.getAttribute('type') || '').trim().toLowerCase();
                    if (typeAttr && typeAttr !== 'text/javascript' && typeAttr !== 'application/javascript' && typeAttr !== 'module') {
                        continue; // Skip JSON/LD+JSON/template script tags
                    }
                    const code = (scriptEl.textContent || '').trim();
                    if (!code) continue;
                    // Execute inline script via DOM <script> injection (no eval() / 'unsafe-eval' needed under CSP).
                    // Convert top-level const/let to var so revisiting a page via PJAX never throws redeclaration SyntaxError.
                    try {
                        const safeCode = code.replace(/^([ \t]*)(const|let)(\s+[A-Za-z_$][\w$]*)/gm, '$1var$3');
                        const el = document.createElement('script');
                        if (typeAttr === 'module') el.type = 'module';
                        el.setAttribute('data-pjax-inline', '1');
                        el.textContent = safeCode;
                        document.head.appendChild(el);
                        el.remove();
                    } catch (err) {
                        console.warn('[PJAX] Inline script execution warning:', err.message);
                    }
                }
            }
        } finally {
            origSetTimeout(() => { isExecutingPageScripts = false; }, 50);
        }
    }

    // -------------------------------------------------------------------------
    // Core Partial Navigation Function
    // -------------------------------------------------------------------------
    async function navigateTo(url, { pushState = true } = {}) {
        const targetUrl = new URL(url, window.location.origin).href;
        if (isNavigating && activeAbortController) {
            try { activeAbortController.abort(); } catch (_) {}
        }

        const okToLeave = await confirmIfUnsavedChanges();
        if (!okToLeave) return;

        isNavigating = true;
        activeAbortController = new AbortController();
        startLoadingUI();
        saveSidebarScroll();

        try {
            const resp = await fetch(targetUrl, {
                method: 'GET',
                credentials: 'same-origin',
                signal: activeAbortController.signal,
                headers: {
                    'X-Partial-Nav': '1',
                    'Accept': 'text/html'
                }
            });

            // Handle session expiration / 401 / redirect to login -> full page navigation
            if (resp.status === 401 || (resp.redirected && /\/admin\/login/i.test(resp.url))) {
                window.location.href = (resp.redirected && resp.url) ? resp.url : '/admin/login';
                return;
            }
            if (resp.status === 403) {
                window.location.href = targetUrl;
                return;
            }

            const contentType = resp.headers.get('content-type') || '';
            if (!contentType.includes('text/html')) {
                window.location.href = targetUrl;
                return;
            }

            const html = await resp.text();
            const parser = new DOMParser();
            const doc = parser.parseFromString(html, 'text/html');

            const newMain = doc.querySelector('.main-content');
            const currentMain = document.querySelector('.main-content');

            // Safety fallback: if target page doesn't have .main-content (e.g. login/error/standalone), do full reload
            if (!newMain || !currentMain) {
                window.location.href = resp.url || targetUrl;
                return;
            }

            // Cleanup previous page resources
            cleanupPreviousPage();

            // Sync stylesheets & page styles
            await syncHeadStyles(doc);

            // Swap ONLY main content & sync all attributes (id, class, data-*)
            Array.from(currentMain.attributes).forEach((attr) => {
                if (!newMain.hasAttribute(attr.name)) currentMain.removeAttribute(attr.name);
            });
            Array.from(newMain.attributes).forEach((attr) => {
                currentMain.setAttribute(attr.name, attr.value);
            });
            currentMain.innerHTML = newMain.innerHTML;

            // Move any page-level modals / toast containers sitting outside .main-content in target body
            Array.from(doc.body.children).forEach((child) => {
                if (
                    child.classList.contains('modal') ||
                    child.id === 'toastContainer' ||
                    child.classList.contains('toast-container')
                ) {
                    if (child.id && document.getElementById(child.id)) return;
                    const imported = document.importNode(child, true);
                    imported.setAttribute('data-pjax-node', '1');
                    document.body.appendChild(imported);
                }
            });

            // Update document title & browser URL
            if (doc.title) document.title = doc.title;
            const finalUrl = resp.url || targetUrl;
            if (pushState && finalUrl !== window.location.href) {
                history.pushState({ pjax: true, url: finalUrl }, doc.title || '', finalUrl);
            }

            // Update sidebar active highlight without touching scroll position
            updateSidebarActiveState(finalUrl);

            // Execute target page scripts
            await executePageScripts(doc);

            // Re-initialize international phone inputs inside swapped content
            if (window.MTBPhone && typeof window.MTBPhone.initAll === 'function') {
                window.MTBPhone.initAll(currentMain);
            }

            // Scroll main viewport to top (sidebar scroll remains untouched!)
            window.scrollTo({ top: 0, behavior: 'instant' });
        } catch (err) {
            if (err && err.name === 'AbortError') return;
            console.warn('[PJAX] Partial navigation failed, falling back to full navigation:', err.message);
            window.location.href = targetUrl;
        } finally {
            isNavigating = false;
            activeAbortController = null;
            finishLoadingUI();
        }
    }

    // -------------------------------------------------------------------------
    // Link Click Interception & History `popstate`
    // -------------------------------------------------------------------------
    function shouldInterceptLink(link, event) {
        if (!link) return false;
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
        if (link.hasAttribute('download') || link.getAttribute('target') === '_blank' || link.hasAttribute('data-no-pjax')) return false;
        if (link.hasAttribute('data-bs-toggle')) return false;

        const rawHref = link.getAttribute('href');
        if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:') || rawHref.startsWith('mailto:') || rawHref.startsWith('tel:')) return false;

        let parsed;
        try {
            parsed = new URL(rawHref, window.location.origin);
        } catch (_) {
            return false;
        }

        if (parsed.origin !== window.location.origin) return false;
        if (!parsed.pathname.startsWith('/admin/')) return false;
        if (parsed.searchParams.has('lang')) return false;
        if (SKIP_PATH_PATTERNS.some((re) => re.test(parsed.pathname + parsed.search))) return false;

        return true;
    }

    origDocAddEventListener('click', function (event) {
        const link = event.target.closest('a[href]');
        if (!shouldInterceptLink(link, event)) return;
        event.preventDefault();
        navigateTo(link.href, { pushState: true });
    });

    window.addEventListener('popstate', function (event) {
        const url = (event.state && event.state.url) ? event.state.url : window.location.href;
        if (new URL(url, window.location.origin).pathname.startsWith('/admin/')) {
            navigateTo(url, { pushState: false });
        }
    });

    // -------------------------------------------------------------------------
    // Enterprise SaaS Shell Utilities: Sidebar Filter, Command Palette & Toasts
    // -------------------------------------------------------------------------
    function enforceSavedTheme() {
        try {
            const saved = localStorage.getItem('admin-theme') || 'light';
            document.documentElement.setAttribute('data-theme', saved === 'dark' ? 'dark' : 'light');
        } catch (_) {
            document.documentElement.setAttribute('data-theme', 'light');
        }
    }

    function initSidebarQuickFilter() {
        const input = document.getElementById('sidebarQuickFilter');
        const sidebar = document.getElementById('mtbDesktopSidebar');
        if (!input || !sidebar) return;

        input.addEventListener('input', function () {
            const q = input.value.trim().toLowerCase();
            const topItems = sidebar.querySelectorAll('.sidebar-scroller > ul.nav-list > li');
            const headings = sidebar.querySelectorAll('.sidebar-scroller > .nav-heading');

            if (!q) {
                if (window.mtbSyncSidebarAccordion) window.mtbSyncSidebarAccordion();
                topItems.forEach((li) => { li.style.display = ''; });
                headings.forEach((h) => { h.style.display = ''; });
                sidebar.querySelectorAll('.submenu-premium > li').forEach((subLi) => { subLi.style.display = ''; });
                return;
            }

            headings.forEach((h) => { h.style.display = 'none'; });
            topItems.forEach((li) => {
                const subLinks = li.querySelectorAll('.submenu-premium > li');
                if (subLinks.length > 0) {
                    let anyMatch = false;
                    subLinks.forEach((subLi) => {
                        const txt = subLi.textContent.toLowerCase();
                        const match = txt.includes(q);
                        subLi.style.display = match ? '' : 'none';
                        if (match) anyMatch = true;
                    });
                    const parentTxt = (li.querySelector('.nav-link-premium')?.textContent || '').toLowerCase();
                    if (parentTxt.includes(q)) {
                        anyMatch = true;
                        subLinks.forEach((subLi) => { subLi.style.display = ''; });
                    }
                    li.style.display = anyMatch ? '' : 'none';
                    const col = li.querySelector('.collapse');
                    if (col && anyMatch) col.classList.add('show');
                } else {
                    const txt = li.textContent.toLowerCase();
                    li.style.display = txt.includes(q) ? '' : 'none';
                }
            });
        });
    }

    function collectCommandItems() {
        const items = [];
        const seen = new Set();
        document.querySelectorAll('#mtbDesktopSidebar a[href^="/admin"]').forEach((a) => {
            const href = a.getAttribute('href');
            if (!href || href === '/admin/logout' || seen.has(href)) return;
            seen.add(href);
            const label = (a.querySelector('span') ? a.querySelector('span').textContent : a.textContent).trim();
            const group = a.getAttribute('data-group') || 'Navigasi';
            items.push({ label, group, href, icon: 'bi bi-arrow-right-short' });
        });
        if (!seen.has('/admin/notifications')) {
            items.push({ label: 'Pusat Notifikasi Admin', group: 'Sistem', href: '/admin/notifications', icon: 'bi bi-bell' });
        }
        return items;
    }

    function initCommandPalette() {
        const modalEl = document.getElementById('saasCommandModal');
        const inputEl = document.getElementById('saasCmdInput');
        const listEl = document.getElementById('saasCmdResults');
        if (!modalEl || !inputEl || !listEl) return;

        let activeIdx = 0;
        let currentMatches = [];

        function renderMatches(query) {
            const base = collectCommandItems();
            const q = (query || '').trim().toLowerCase();
            currentMatches = q
                ? base.filter((it) => it.label.toLowerCase().includes(q) || it.group.toLowerCase().includes(q) || it.href.toLowerCase().includes(q))
                : base.slice(0, 14);

            if (q.length >= 2) {
                currentMatches.push({
                    label: `Cari Pelanggan: "${query.trim()}"`,
                    group: 'Database Customer',
                    href: `/admin/billing/customers?search=${encodeURIComponent(query.trim())}`,
                    icon: 'bi bi-people'
                });
                currentMatches.push({
                    label: `Cari Invoice: "${query.trim()}"`,
                    group: 'Invoice Center',
                    href: `/admin/billing/invoices?search=${encodeURIComponent(query.trim())}`,
                    icon: 'bi bi-receipt'
                });
            }

            activeIdx = 0;
            if (currentMatches.length === 0) {
                listEl.innerHTML = '<li class="px-3 py-4 text-center text-muted small">Tidak ada menu yang cocok.</li>';
                return;
            }

            listEl.innerHTML = currentMatches.slice(0, 18).map((item, idx) => `
                <li>
                    <a href="${item.href}" class="saas-cmd-item ${idx === 0 ? 'active' : ''}" data-cmd-idx="${idx}">
                        <span><i class="${item.icon} me-2"></i>${item.label}</span>
                        <span class="badge bg-light text-secondary border" style="font-size:0.68rem;">${item.group}</span>
                    </a>
                </li>
            `).join('');
        }

        window.mtbOpenCommandPalette = function () {
            if (!window.bootstrap || !window.bootstrap.Modal) return;
            const modal = window.bootstrap.Modal.getOrCreateInstance(modalEl);
            inputEl.value = '';
            renderMatches('');
            modal.show();
            origSetTimeout(() => inputEl.focus(), 180);
        };

        inputEl.addEventListener('input', function () {
            renderMatches(inputEl.value);
        });

        inputEl.addEventListener('keydown', function (e) {
            const links = listEl.querySelectorAll('.saas-cmd-item');
            if (!links.length) return;
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                activeIdx = (activeIdx + 1) % links.length;
                links.forEach((l, i) => l.classList.toggle('active', i === activeIdx));
                links[activeIdx].scrollIntoView({ block: 'nearest' });
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                activeIdx = (activeIdx - 1 + links.length) % links.length;
                links.forEach((l, i) => l.classList.toggle('active', i === activeIdx));
                links[activeIdx].scrollIntoView({ block: 'nearest' });
            } else if (e.key === 'Enter') {
                e.preventDefault();
                const target = links[activeIdx];
                if (target) {
                    const href = target.getAttribute('href');
                    const inst = window.bootstrap?.Modal?.getInstance(modalEl);
                    if (inst) inst.hide();
                    navigateTo(href, { pushState: true });
                }
            }
        });

        origDocAddEventListener('keydown', function (e) {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                window.mtbOpenCommandPalette();
            }
        });
    }

    window.mtbToast = function (message, type = 'info') {
        const stack = document.getElementById('saasToastStack');
        if (!stack) return;
        const el = document.createElement('div');
        const tone = type === 'success' ? 'toast-success' : type === 'warning' ? 'toast-warning' : type === 'error' || type === 'danger' ? 'toast-danger' : '';
        const icon = type === 'success' ? 'bi-check-circle-fill text-success'
            : type === 'warning' ? 'bi-exclamation-triangle-fill text-warning'
            : (type === 'error' || type === 'danger') ? 'bi-x-circle-fill text-danger'
            : 'bi-info-circle-fill text-primary';
        el.className = `saas-toast ${tone}`;
        el.innerHTML = `<i class="bi ${icon} mt-1"></i><div class="flex-grow-1">${message}</div>`;
        stack.appendChild(el);
        origSetTimeout(() => {
            el.style.opacity = '0';
            el.style.transition = 'opacity 0.25s ease';
            origSetTimeout(() => el.remove(), 260);
        }, 3800);
    };

    // Persist sidebar scroll position on scroll & restore on initial load
    enforceSavedTheme();
    origDocAddEventListener('DOMContentLoaded', function () {
        enforceSavedTheme();
        restoreSidebarScroll();
        updateSidebarActiveState(window.location.href);
        initSidebarQuickFilter();
        initCommandPalette();
        const scroller = document.querySelector('.sidebar .sidebar-scroller');
        if (scroller) {
            scroller.addEventListener('scroll', saveSidebarScroll, { passive: true });
        }
        // Seed initial history state so Back to the very first page works cleanly
        if (!history.state || !history.state.pjax) {
            history.replaceState({ pjax: true, url: window.location.href }, document.title, window.location.href);
        }
    });

    // Expose programmatic API
    window.mtbNavigate = navigateTo;
})();
