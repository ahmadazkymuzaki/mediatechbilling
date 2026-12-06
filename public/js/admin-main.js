// public/js/admin-main.js

/**
 * Admin Portal Main Scripts
 * Handles Theme Toggling (Dark/Light) and common UI interactions.
 */

function toggleTheme() {
    const htmlEl = document.documentElement;
    const currentTheme = htmlEl.getAttribute('data-theme') || 'light';
    const newTheme = currentTheme === 'light' ? 'dark' : 'light';
    
    htmlEl.setAttribute('data-theme', newTheme);
    localStorage.setItem('admin-theme', newTheme);
    localStorage.setItem('dashboard-theme', newTheme);
    updateThemeIcons(newTheme);
    
    // If charts exist (e.g. Dashboard), update their tooltips
    if(typeof updateChartColorsForTheme === 'function') {
        try {
            updateChartColorsForTheme(newTheme);
        } catch (e) {
            console.error(e);
        }
    }
}

function updateThemeIcons(theme) {
    const icons = document.querySelectorAll('.theme-icon');
    icons.forEach(icon => {
        if (theme === 'light') {
            icon.classList.remove('bi-moon-stars-fill');
            icon.classList.add('bi-sun-fill');
            icon.style.color = '#f59e0b';
        } else {
            icon.classList.remove('bi-sun-fill');
            icon.classList.add('bi-moon-stars-fill');
            icon.style.color = ''; // revert to CSS default primary
        }
    });
}

// Apply saved theme on load (Execute immediately — Light Theme is the default standard)
(function() {
    const savedTheme = localStorage.getItem('admin-theme') || localStorage.getItem('dashboard-theme') || 'light';
    if (savedTheme === 'dark') {
        document.documentElement.setAttribute('data-theme', 'dark');
    } else {
        document.documentElement.setAttribute('data-theme', 'light');
    }
})();

// Wait for DOM to update icons initially
document.addEventListener('DOMContentLoaded', () => {
    const savedTheme = localStorage.getItem('admin-theme') || localStorage.getItem('dashboard-theme') || 'light';
    updateThemeIcons(savedTheme);

    // Sidebar Active State Auto-Selection & Auto-Expand
    initSidebarState();

    // Evict any legacy Service Worker CacheStorage entries that previously cached /admin/* GET endpoints
    if (window.location.pathname.startsWith('/admin') || window.location.pathname.startsWith('/noc')) {
        try {
            if ('serviceWorker' in navigator && typeof navigator.serviceWorker.getRegistrations === 'function') {
                navigator.serviceWorker.getRegistrations().then((regs) => {
                    regs.forEach((reg) => {
                        const scriptUrl = (reg.active && reg.active.scriptURL) || (reg.waiting && reg.waiting.scriptURL) || '';
                        if ((scriptUrl.includes('/sw-agent.js') || scriptUrl.includes('/sw-collector.js')) && reg.scope === window.location.origin + '/') {
                            reg.unregister().catch(() => {});
                        } else {
                            reg.update().catch(() => {});
                        }
                    });
                }).catch(() => {});
            }
            if ('caches' in window && typeof window.caches.keys === 'function') {
                window.caches.keys().then((cacheNames) => {
                    cacheNames.forEach((cacheName) => {
                        if (cacheName === 'mediatech-agent-v1' || cacheName === 'mediatech-collector-v3' || cacheName === 'mediatech-pwa-v1') {
                            window.caches.delete(cacheName).catch(() => {});
                            return;
                        }
                        window.caches.open(cacheName).then((cache) => {
                            cache.keys().then((requests) => {
                                requests.forEach((req) => {
                                    if (req.url && (req.url.includes('/admin/') || req.url.includes('/noc/'))) {
                                        cache.delete(req).catch(() => {});
                                    }
                                });
                            });
                        }).catch(() => {});
                    });
                }).catch(() => {});
            }
        } catch (_) {}
    }
});

/**
 * Identify the current URL and highlight the corresponding sidebar menu and expand its dropdown
 */
function initSidebarState() {
    const currentPath = window.location.pathname;
    
    const sidebarLinks = document.querySelectorAll('.sidebar .nav-link, .offcanvas-sidebar .nav-link');
    let bestMatch = null;
    let longestLength = 0;

    sidebarLinks.forEach(link => {
        const href = link.getAttribute('href');
        if (!href || href === '#' || href.startsWith('#')) return;

        const cleanHref = href.replace(/\/$/, '');
        const cleanPath = currentPath.replace(/\/$/, '');

        if (cleanPath === cleanHref || cleanPath.startsWith(cleanHref + '/')) {
            if (cleanHref.length > longestLength) {
                bestMatch = link;
                longestLength = cleanHref.length;
            }
        }
    });

    if (bestMatch) {
        const bestHref = bestMatch.getAttribute('href');
        const activeLinks = document.querySelectorAll(`.sidebar a[href="${bestHref}"], .offcanvas-sidebar a[href="${bestHref}"]`);
        
        activeLinks.forEach(activeLink => {
            document.querySelectorAll('.sidebar .nav-link.active, .offcanvas-sidebar .nav-link.active').forEach(el => {
                el.classList.remove('active');
            });
            
            activeLink.classList.add('active');

            let parentCollapse = activeLink.closest('.collapse');
            while (parentCollapse) {
                parentCollapse.classList.add('show');
                
                const collapseId = parentCollapse.getAttribute('id');
                if (collapseId) {
                    const toggles = document.querySelectorAll(`[data-bs-toggle="collapse"][href="#${collapseId}"], [data-bs-toggle="collapse"][data-bs-target="#${collapseId}"]`);
                    toggles.forEach(toggle => {
                        toggle.classList.remove('collapsed');
                        toggle.setAttribute('aria-expanded', 'true');
                    });
                }
                
                parentCollapse = parentCollapse.parentElement ? parentCollapse.parentElement.closest('.collapse') : null;
            }
        });
    }
}


