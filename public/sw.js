const CACHE_NAME = 'mediatech-pwa-v2';
const urlsToCache = [
    '/css/style.css',
    '/css/pwa.css',
    '/css/customer-responsive.css',
    '/manifest.json',
    '/logo-192.png',
    '/logo-512.png'
];

self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => cache.addAll(urlsToCache))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys().then(names => Promise.all(
            names.map(name => (name !== CACHE_NAME ? caches.delete(name) : Promise.resolve()))
        )).then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', event => {
    if (event.request.method !== 'GET') return;
    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin) return;

    // Never intercept dynamic Admin, NOC, API, or JSON configuration requests
    const accept = event.request.headers.get('accept') || '';
    if (
        url.pathname.startsWith('/admin') ||
        url.pathname.startsWith('/noc') ||
        url.pathname.startsWith('/api') ||
        accept.includes('application/json')
    ) {
        return;
    }

    const isHtmlRequest = event.request.mode === 'navigate' || accept.includes('text/html');
    if (isHtmlRequest) {
        event.respondWith(
            fetch(event.request).catch(() => caches.match(event.request))
        );
    } else if (urlsToCache.includes(url.pathname)) {
        event.respondWith(
            caches.match(event.request).then(response => response || fetch(event.request))
        );
    }
});

self.addEventListener('push', function(event) {
    let data = { title: 'Sibango Net', body: 'Anda memiliki notifikasi baru.' };
    
    if (event.data) {
        try {
            data = event.data.json();
        } catch (e) {
            data = { title: 'Sibango Net', body: event.data.text() };
        }
    }

    const options = {
        body: data.body,
        icon: data.icon || '/logo-192.png',
        badge: data.badge || '/logo-192.png',
        vibrate: [200, 100, 200],
        data: {
            url: data.data?.url || '/customer/dashboard',
            dateOfArrival: Date.now()
        },
        actions: [
            {
                action: 'open',
                title: 'Buka',
                icon: '/logo-192.png'
            },
            {
                action: 'close',
                title: 'Tutup'
            },
        ]
    };

    event.waitUntil(
        self.registration.showNotification(data.title, options)
    );
});

self.addEventListener('notificationclick', function(event) {
    event.notification.close();
    
    if (event.action === 'close') return;

    const urlToOpen = event.notification.data.url;

    event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(clientList) {
            for (let i = 0; i < clientList.length; i++) {
                let client = clientList[i];
                if (client.url === urlToOpen && 'focus' in client) {
                    return client.focus();
                }
            }
            if (clients.openWindow) {
                return clients.openWindow(urlToOpen);
            }
        })
    );
});

