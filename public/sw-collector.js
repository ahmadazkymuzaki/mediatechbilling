const CACHE_NAME = 'mediatech-collector-v4';
const urlsToCache = [
  '/collector/dashboard',
  '/collector/payment',
  '/collector/customers',
  '/collector/payments',
  '/collector/profile',
  '/css/collector-pwa.css',
  '/js/collector-pwa.js',
  'https://cdn.jsdelivr.net/npm/bootstrap@5.3.2/dist/css/bootstrap.min.css',
  'https://cdn.jsdelivr.net/npm/bootstrap-icons@1.11.3/font/bootstrap-icons.css',
  'https://cdn.jsdelivr.net/npm/bootstrap@5.3.2/dist/js/bootstrap.bundle.min.js'
];

// Install event
self.addEventListener('install', function(event) {
  console.log('Service Worker: Install');
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(function(cache) {
        console.log('Service Worker: Caching initial files');
        return cache.addAll(urlsToCache);
      })
      .then(() => self.skipWaiting()) // Force activation
      .catch(function(error) {
        console.log('Service Worker: Cache failed', error);
      }).then(() => self.clients.claim())
  );
});

// Fetch event (Network-First Strategy)
self.addEventListener('fetch', function(event) {
  // Skip non-GET requests
  if (event.request.method !== 'GET') {
    return;
  }
  
  // Skip external requests except for CDNs we use
  const url = new URL(event.request.url);
  const isInternal = url.origin === self.location.origin;
  const isCDN = url.hostname.includes('cdn.jsdelivr.net') || url.hostname.includes('unpkg.com') || url.hostname.includes('fonts.googleapis.com');
  
  const isStaticAsset = /^\/(css|js|img|vendor|fonts|icons)\//i.test(url.pathname) ||
    /\.(css|js|png|jpg|jpeg|webp|svg|ico|woff2?|ttf)$/i.test(url.pathname);

  // NEVER intercept or cache non-collector dynamic portals/APIs (/admin, /noc, /customer, /agent, etc.)
  if (isInternal && !url.pathname.startsWith('/collector/') && !isStaticAsset) {
    return;
  }

  // Skip dynamic routes that need fresh data
  const isDynamic = url.pathname.includes('/payment') || url.pathname.includes('/customers') || url.pathname.includes('/api/') || url.pathname.includes('/settings');
  
  if (!isInternal && !isCDN) {
    return;
  }
  
  if (isDynamic) {
    event.respondWith(fetch(event.request));
    return;
  }
  
  event.respondWith(
    fetch(event.request)
      .then(function(response) {
        // Successful network response
        if (!response || response.status !== 200 || response.type !== 'basic') {
          return response;
        }
        
        // Clone and update cache
        const responseToCache = response.clone();
        caches.open(CACHE_NAME).then(function(cache) {
          cache.put(event.request, responseToCache);
        });
        
        return response;
      })
      .catch(function() {
        // Network failed (offline), try cache
        return caches.match(event.request).then(function(response) {
          if (response) {
            console.log('Service Worker: Network failed, serving from cache', event.request.url);
            return response;
          }
          
          // If both fail and it's a navigation request, could return a generic offline page
          if (event.request.mode === 'navigate') {
            return caches.match('/collector/dashboard');
          }
        });
      })
  );
});

// Activate event
self.addEventListener('activate', function(event) {
  console.log('Service Worker: Activate');
  event.waitUntil(
    caches.keys().then(function(cacheNames) {
      return Promise.all(
        cacheNames.map(function(cacheName) {
          if (cacheName !== CACHE_NAME) {
            console.log('Service Worker: Deleting old cache', cacheName);
            return caches.delete(cacheName);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

// Background sync for offline payments
self.addEventListener('sync', function(event) {
  console.log('Service Worker: Background sync', event.tag);
  
  if (event.tag === 'background-payment-sync') {
    event.waitUntil(syncOfflinePayments());
  }
});

// Sync offline payments when back online
function syncOfflinePayments() {
  return new Promise(function(resolve, reject) {
    // Get offline payments from IndexedDB
    const request = indexedDB.open('CollectorOfflineDB', 1);
    
    request.onsuccess = function(event) {
      const db = event.target.result;
      const transaction = db.transaction(['payments'], 'readonly');
      const store = transaction.objectStore('payments');
      const getAllRequest = store.getAll();
      
      getAllRequest.onsuccess = function() {
        const offlinePayments = getAllRequest.result;
        
        if (offlinePayments.length > 0) {
          console.log('Service Worker: Syncing', offlinePayments.length, 'offline payments');
          
          // Sync each payment
          offlinePayments.forEach(function(payment) {
            fetch('/collector/api/payment', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(payment)
            })
            .then(function(response) {
              if (response.ok) {
                // Remove from offline storage
                const deleteTransaction = db.transaction(['payments'], 'readwrite');
                const deleteStore = deleteTransaction.objectStore('payments');
                deleteStore.delete(payment.id);
                console.log('Service Worker: Payment synced successfully');
              }
            })
            .catch(function(error) {
              console.log('Service Worker: Payment sync failed', error);
            });
          });
        }
        
        resolve();
      };
      
      getAllRequest.onerror = function() {
        reject(getAllRequest.error);
      };
    };
    
    request.onerror = function() {
      reject(request.error);
    };
  });
}

// Push notification handling
self.addEventListener('push', function(event) {
  console.log('Service Worker: Push received');
  
  const options = {
    body: event.data ? event.data.text() : 'Pembayaran baru diterima',
    icon: '/icons/icon-192x192.png',
    badge: '/icons/icon-72x72.png',
    vibrate: [100, 50, 100],
    data: {
      dateOfArrival: Date.now(),
      primaryKey: 1
    },
    actions: [
      {
        action: 'explore',
        title: 'Lihat Detail',
        icon: '/icons/icon-72x72.png'
      },
      {
        action: 'close',
        title: 'Tutup',
        icon: '/icons/icon-72x72.png'
      }
    ]
  };
  
  event.waitUntil(
    self.registration.showNotification('MEDIATECH DIGITAL Collector', options)
  );
});

// Notification click handling
self.addEventListener('notificationclick', function(event) {
  console.log('Service Worker: Notification click received');
  
  event.notification.close();
  
  if (event.action === 'explore') {
    event.waitUntil(
      clients.openWindow('/collector/payments')
    );
  } else if (event.action === 'close') {
    // Just close the notification
  } else {
    // Default action - open dashboard
    event.waitUntil(
      clients.openWindow('/collector/dashboard')
    );
  }
});
