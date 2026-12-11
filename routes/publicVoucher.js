const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { getHotspotProfiles } = require('../config/mikrotik');
const { getSettingsWithCache } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const billingManager = require('../config/billing');
const voucherSales = require('../services/voucherSalesService');
const logger = require('../config/logger');
const { getJwtSecret, timingSafeEqualStr } = require('../utils/securityConfig');
const { publicApiRateLimit } = require('../middleware/security');
const {
    limitHours, downloadSpeed, packageBadges, parsePaymentData,
    transactionState, plainInstructions, whatsappLink
} = require('../utils/voucherPresentation');
const { buildCorporateSiteContext } = require('../config/corporateWebsite');

function signVoucherReceiptToken(purchaseId) {
    return crypto
        .createHmac('sha256', getJwtSecret())
        .update(`voucher_receipt:${String(purchaseId)}`)
        .digest('hex')
        .slice(0, 32);
}

function verifyVoucherReceiptToken(purchaseId, token) {
    if (!token) return false;
    return timingSafeEqualStr(String(token), signVoucherReceiptToken(purchaseId));
}

// Helper function to get color based on price
function getPriceColor(price) {
    if (price <= 5000) return 'primary';
    if (price <= 10000) return 'success';
    if (price <= 20000) return 'info';
    if (price <= 30000) return 'warning';
    return 'danger';
}

// Helper function untuk mengambil setting voucher online
async function getVoucherOnlineSettings() {
    return new Promise((resolve, reject) => {
        // Coba ambil dari tabel voucher_online_settings jika ada
        billingManager.db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='voucher_online_settings'", (err, row) => {
            if (err) {
                console.error('Error checking voucher_online_settings table:', err);
                resolve({}); // Return empty object jika error
                return;
            }

            if (row) {
                // Tabel ada, ambil data
                billingManager.db.all('SELECT * FROM voucher_online_settings', (err, rows) => {
                    if (err) {
                        console.error('Error getting voucher online settings:', err);
                        resolve({});
                        return;
                    }

                    const settings = {};
                    rows.forEach(row => {
                        settings[row.package_id] = {
                            name: row.name || `${row.package_id} - Paket`,
                            profile: row.profile,
                            digits: row.digits || 5,
                            price: row.price || 0,
                            duration: row.duration || 24,
                            duration_type: row.duration_type || 'hours',
                            enabled: row.enabled === 1
                        };
                    });

                    resolve(settings);
                });
            } else {
                // Tabel belum ada, buat default settings
                console.log('voucher_online_settings table not found, using default settings');
                resolve({
                    '3k': { profile: '3k', enabled: true, price: 3000, duration: 24, duration_type: 'hours' },
                    '5k': { profile: '5k', enabled: true, price: 5000, duration: 48, duration_type: 'hours' },
                    '10k': { profile: '10k', enabled: true, price: 10000, duration: 120, duration_type: 'hours' },
                    '15k': { profile: '15k', enabled: true, price: 15000, duration: 192, duration_type: 'hours' },
                    '25k': { profile: '25k', enabled: true, price: 25000, duration: 360, duration_type: 'hours' },
                    '50k': { profile: '50k', enabled: true, price: 50000, duration: 720, duration_type: 'hours' }
                });
            }
        });
    });
}

// Test route
router.get('/test', (req, res) => {
    res.json({ success: true, message: 'Voucher router works!' });
});

// GET: API untuk payment methods (sama dengan invoice)
router.get('/api/payment-methods', async (req, res) => {
    try {
        const PaymentGatewayManager = require('../config/paymentGateway');
        const paymentGateway = new PaymentGatewayManager();

        const methods = await paymentGateway.getAvailablePaymentMethods();

        res.json({
            success: true,
            methods: methods
        });
    } catch (error) {
        console.error('Error getting payment methods:', error);
        res.status(500).json({
            success: false,
            message: 'Error getting payment methods',
            error: error.message
        });
    }
});

// GET: Halaman voucher publik
// Header & footer halaman voucher memakai identitas yang sama dengan landing page
router.get(['/', '/success/:purchaseId', '/finish'], async (req, res, next) => {
    const settings = getSettingsWithCache();
    let webSettings = {};
    try {
        webSettings = await billingManager.getWebSettings();
    } catch (error) {
        console.warn('Gagal memuat web settings untuk halaman voucher:', error.message);
    }
    res.locals.site = buildCorporateSiteContext({ webSettings, settings });
    res.locals.activeTheme = String(webSettings.active_theme || '').trim();
    next();
});

// Daftar paket untuk halaman /voucher dan section #voucher di landing page
async function loadVoucherCatalog(profileTimeoutMs = 3000) {
    // Ambil profile hotspot
    // Profil hanya untuk label kecepatan; router yang lambat tidak boleh menahan halaman
    let timer;
    const profilesResult = await Promise.race([
        getHotspotProfiles().catch(() => ({ success: false })),
        new Promise(resolve => { timer = setTimeout(resolve, profileTimeoutMs, { success: false }); })
    ]);
    clearTimeout(timer);
    let profiles = [];
    if (profilesResult.success && Array.isArray(profilesResult.data)) {
        profiles = profilesResult.data;
    }

    // Ambil settings
    const settings = getSettingsWithCache();

    // Ambil settings voucher online dari database
    const voucherSettings = await getVoucherOnlineSettings();

    // Ambil paket voucher dari database voucher_pricing
    const voucherPackagesFromDB = await new Promise((resolve, reject) => {
        const sql = 'SELECT * FROM voucher_pricing WHERE is_active = 1 ORDER BY customer_price ASC';
        billingManager.db.all(sql, [], (err, rows) => {
            if (err) {
                reject(err);
            } else {
                resolve(rows || []);
            }
        });
    });


    // Format paket dari database atau gunakan data dari voucher_online_settings jika tidak ada
    let allPackages;
    if (Object.keys(voucherSettings).length > 0) {
        // Gunakan data dari voucher_online_settings (prioritas utama)
        allPackages = Object.keys(voucherSettings).map(packageId => {
            const setting = voucherSettings[packageId];
            // Format nama paket berdasarkan nama yang disimpan di database
            const packageName = setting.name || `${packageId} - Paket`;
            // Format durasi menggunakan data dari database
            const durationText = getDurationText(packageId, setting.duration, setting.duration_type);

            return {
                id: packageId,
                name: packageName,
                duration: durationText,
                duration_value: setting.duration || 24,
                duration_type: setting.duration_type || 'hours',
                price: setting.price || 0,
                profile: setting.profile || 'default',
                description: packageName,
                color: getPriceColor(setting.price || 0),
                enabled: setting.enabled !== false
            };
        });
    } else if (voucherPackagesFromDB.length > 0) {
        // Fallback ke data dari voucher_pricing jika voucher_online_settings kosong
        allPackages = voucherPackagesFromDB.map(pkg => {
            // Format durasi menggunakan data dari database
            const durationText = getDurationText(pkg.package_id || `pkg-${pkg.id}`, pkg.duration, pkg.duration_type);

            // Format harga
            const price = pkg.customer_price;

            // Format nama paket
            const packageName = pkg.package_name;

            return {
                id: `pkg-${pkg.id}`,
                name: packageName,
                duration: durationText,
                duration_value: pkg.duration || 24,
                duration_type: pkg.duration_type || 'hours',
                price: price,
                profile: pkg.hotspot_profile || 'default',
                description: pkg.description || `Voucher ${packageName}`,
                color: getPriceColor(price),
                enabled: true
            };
        });
    } else {
        // Fallback ke data hardcoded jika kedua tabel kosong
        allPackages = [
            {
                id: '3k',
                name: '3rb - 1 Hari',
                duration: getDurationText('3k'),
                duration_value: 24,
                duration_type: 'hours',
                price: 3000,
                profile: voucherSettings['3k']?.profile || '3k',
                description: 'Akses WiFi 1 hari penuh',
                color: 'primary',
                enabled: voucherSettings['3k']?.enabled !== false
            },
            {
                id: '5k',
                name: '5rb - 2 Hari',
                duration: getDurationText('5k'),
                duration_value: 48,
                duration_type: 'hours',
                price: 5000,
                profile: voucherSettings['5k']?.profile || '5k',
                description: 'Akses WiFi 2 hari penuh',
                color: 'success',
                enabled: voucherSettings['5k']?.enabled !== false
            },
            {
                id: '10k',
                name: '10rb - 5 Hari',
                duration: getDurationText('10k'),
                duration_value: 120,
                duration_type: 'hours',
                price: 10000,
                profile: voucherSettings['10k']?.profile || '10k',
                description: 'Akses WiFi 5 hari penuh',
                color: 'info',
                enabled: voucherSettings['10k']?.enabled !== false
            },
            {
                id: '15k',
                name: '15rb - 8 Hari',
                duration: getDurationText('15k'),
                duration_value: 192,
                duration_type: 'hours',
                price: 15000,
                profile: voucherSettings['15k']?.profile || '15k',
                description: 'Akses WiFi 8 hari penuh',
                color: 'warning',
                enabled: voucherSettings['15k']?.enabled !== false
            },
            {
                id: '25k',
                name: '25rb - 15 Hari',
                duration: getDurationText('25k'),
                duration_value: 360,
                duration_type: 'hours',
                price: 25000,
                profile: voucherSettings['25k']?.profile || '25k',
                description: 'Akses WiFi 15 hari penuh',
                color: 'danger',
                enabled: voucherSettings['25k']?.enabled !== false
            },
            {
                id: '50k',
                name: '50rb - 30 Hari',
                duration: getDurationText('50k'),
                duration_value: 720,
                duration_type: 'hours',
                price: 50000,
                profile: voucherSettings['50k']?.profile || '50k',
                description: 'Akses WiFi 30 hari penuh',
                color: 'secondary',
                enabled: voucherSettings['50k']?.enabled !== false
            }
        ];
    }

    // Urutkan paket berdasarkan harga dari yang terkecil ke yang terbesar
    allPackages.sort((a, b) => a.price - b.price);

    // Filter hanya paket yang enabled
    const voucherPackages = allPackages.filter(pkg => pkg.enabled);

    // Informasi tambahan kartu: kecepatan dari profil MikroTik, batas online, badge
    const soldRows = await dbQuery('all',
        "SELECT voucher_package, SUM(voucher_quantity) AS total FROM voucher_purchases WHERE status = 'completed' GROUP BY voucher_package");
    const badges = packageBadges(voucherPackages,
        Object.fromEntries(soldRows.map(row => [row.voucher_package, row.total])));
    voucherPackages.forEach(pkg => {
        const profile = profiles.find(item => item.name === pkg.profile);
        pkg.speed = downloadSpeed(profile && profile['rate-limit']);
        pkg.limit = limitHours(pkg.name, pkg.duration_value, pkg.duration_type);
        pkg.badge = badges[pkg.id] || '';
    });

    return { voucherPackages, profiles, settings };
}
router.loadVoucherCatalog = loadVoucherCatalog;

router.get('/', async (req, res) => {
    // Tema resmi sudah memuat voucher di landing page
    const theme = res.locals.activeTheme;
    if (['', 'modern-dark', 'corporate-official'].includes(theme) && !req.query.error && !req.query.success) {
        return res.redirect('/#voucher');
    }

    try {
        const { voucherPackages, profiles, settings } = await loadVoucherCatalog();

        res.render('customer/billing/publicVoucher', {
            title: 'Beli Voucher Hotspot',
            voucherPackages,
            profiles,
            settings,
            error: req.query.error,
            success: req.query.success,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });

    } catch (error) {
        console.error('Error rendering public voucher page:', error);
        res.render('customer/billing/publicVoucher', {
            title: 'Beli Voucher Hotspot',
            voucherPackages: [],
            profiles: [],
            settings: {},
            error: 'Gagal memuat halaman voucher: ' + error.message,
            success: null,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    }
});

// POST: Proses pembelian voucher
// Klik ganda tidak boleh membuat dua transaksi
const ordersInFlight = new Set();

router.post('/purchase', publicApiRateLimit, async (req, res) => {
    try {
        const { packageId, customerPhone, customerName, quantity = 1, gateway = 'tripay', method = 'BRIVA' } = req.body;

        if (!packageId || !customerPhone || !customerName) {
            return res.status(400).json({
                success: false,
                message: 'Data tidak lengkap'
            });
        }

        const phoneDigits = String(customerPhone).replace(/\D/g, '');
        if (String(customerName).trim().length > 100 || phoneDigits.length < 9 || phoneDigits.length > 16) {
            return res.status(400).json({
                success: false,
                message: 'Nama atau nomor WhatsApp tidak valid'
            });
        }

        const orderKey = [req.sessionID || req.ip, phoneDigits, packageId, quantity, method].join('|');
        if (ordersInFlight.has(orderKey)) {
            return res.status(429).json({ success: false, message: 'Pesanan yang sama sedang diproses. Mohon tunggu.' });
        }
        ordersInFlight.add(orderKey);
        res.locals.orderKey = orderKey;

        const parsedQty = Number(quantity);
        if (!Number.isInteger(parsedQty) || parsedQty < 1 || parsedQty > 100) {
            return res.status(400).json({
                success: false,
                message: 'Jumlah voucher harus bilangan bulat antara 1 dan 100'
            });
        }

        // Ambil settings voucher online dari database
        const voucherSettings = await getVoucherOnlineSettings();

        // Ambil paket voucher dari database voucher_pricing
        const voucherPackagesFromDB = await new Promise((resolve, reject) => {
            const sql = 'SELECT * FROM voucher_pricing WHERE is_active = 1 ORDER BY customer_price ASC';
            billingManager.db.all(sql, [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });

        // Format paket dari database atau gunakan data dari voucher_online_settings jika tidak ada
        let allPackages;
        if (Object.keys(voucherSettings).length > 0) {
            // Gunakan data dari voucher_online_settings (prioritas utama)
            allPackages = Object.keys(voucherSettings).map(packageId => {
                const setting = voucherSettings[packageId];
                // Format nama paket berdasarkan nama yang disimpan di database
                const packageName = setting.name || `${packageId} - Paket`;
                // Format durasi menggunakan data dari database
                const durationText = getDurationText(packageId, setting.duration, setting.duration_type);

                return {
                    id: packageId,
                    name: packageName,
                    duration: durationText,
                    price: setting.price || 0,
                    profile: setting.profile || 'default',
                    description: packageName,
                    color: getPriceColor(setting.price || 0),
                    enabled: setting.enabled !== false
                };
            });
        } else if (voucherPackagesFromDB.length > 0) {
            // Fallback ke data dari voucher_pricing jika voucher_online_settings kosong
            allPackages = voucherPackagesFromDB.map(pkg => {
                // Format durasi menggunakan data dari database
                const durationText = getDurationText(pkg.package_id || `pkg-${pkg.id}`, pkg.duration, pkg.duration_type);

                // Format harga
                const price = pkg.customer_price;

                // Format nama paket
                const packageName = pkg.package_name;

                return {
                    id: `pkg-${pkg.id}`,
                    name: packageName,
                    duration: durationText,
                    price: price,
                    profile: pkg.hotspot_profile || 'default',
                    description: pkg.description || `Voucher ${packageName}`,
                    color: getPriceColor(price),
                    enabled: true
                };
            });
        } else {
            // Fallback ke data hardcoded jika kedua tabel kosong
            allPackages = [
                {
                    id: '3k',
                    name: '3rb - 1 Hari',
                    duration: getDurationText('3k'),
                    price: 3000,
                    profile: voucherSettings['3k']?.profile || '3k',
                    description: 'Akses WiFi 1 hari penuh',
                    color: 'primary',
                    enabled: voucherSettings['3k']?.enabled !== false
                },
                {
                    id: '5k',
                    name: '5rb - 2 Hari',
                    duration: getDurationText('5k'),
                    price: 5000,
                    profile: voucherSettings['5k']?.profile || '5k',
                    description: 'Akses WiFi 2 hari penuh',
                    color: 'success',
                    enabled: voucherSettings['5k']?.enabled !== false
                },
                {
                    id: '10k',
                    name: '10rb - 5 Hari',
                    duration: getDurationText('10k'),
                    price: 10000,
                    profile: voucherSettings['10k']?.profile || '10k',
                    description: 'Akses WiFi 5 hari penuh',
                    color: 'info',
                    enabled: voucherSettings['10k']?.enabled !== false
                },
                {
                    id: '15k',
                    name: '15rb - 8 Hari',
                    duration: getDurationText('15k'),
                    price: 15000,
                    profile: voucherSettings['15k']?.profile || '15k',
                    description: 'Akses WiFi 8 hari penuh',
                    color: 'warning',
                    enabled: voucherSettings['15k']?.enabled !== false
                },
                {
                    id: '25k',
                    name: '25rb - 15 Hari',
                    duration: getDurationText('25k'),
                    price: 25000,
                    profile: voucherSettings['25k']?.profile || '25k',
                    description: 'Akses WiFi 15 hari penuh',
                    color: 'danger',
                    enabled: voucherSettings['25k']?.enabled !== false
                },
                {
                    id: '50k',
                    name: '50rb - 30 Hari',
                    duration: getDurationText('50k'),
                    price: 50000,
                    profile: voucherSettings['50k']?.profile || '50k',
                    description: 'Akses WiFi 30 hari penuh',
                    color: 'secondary',
                    enabled: voucherSettings['50k']?.enabled !== false
                }
            ];
        }

        // Urutkan paket berdasarkan harga dari yang terkecil ke yang terbesar
        allPackages.sort((a, b) => a.price - b.price);

        // Filter hanya paket yang enabled
        const voucherPackages = allPackages.filter(pkg => pkg.enabled);
        // Temukan paket berdasarkan ID (bisa berupa ID database atau ID hardcoded)
        let selectedPackage = voucherPackages.find(pkg => pkg.id === packageId);

        // Jika tidak ditemukan, coba cari dengan ID database (format: pkg-1, pkg-2, dll)
        if (!selectedPackage) {
            selectedPackage = voucherPackages.find(pkg => pkg.id === `pkg-${packageId}`);
        }

        // Jika masih tidak ditemukan, fallback ke pencarian berdasarkan nama paket
        if (!selectedPackage) {
            selectedPackage = voucherPackages.find(pkg =>
                pkg.name.toLowerCase().includes(packageId.toLowerCase()) ||
                pkg.name.toLowerCase().includes(packageId.replace('k', 'K').toLowerCase())
            );
        }

        if (!selectedPackage || !selectedPackage.price || Number(selectedPackage.price) <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Paket voucher tidak ditemukan atau harga tidak valid'
            });
        }

        // Untuk kompatibilitas backward, pastikan packageId dalam format yang benar
        const actualPackageId = selectedPackage.id.startsWith('pkg-')
            ? selectedPackage.id.replace('pkg-', '')
            : selectedPackage.id;

        const totalAmount = Number(selectedPackage.price) * parsedQty;

        // 1. Simpan data purchase tanpa generate voucher dulu
        // Voucher akan di-generate setelah payment success untuk menghindari voucher terbuang
        console.log('Saving voucher purchase for package:', packageId, 'quantity:', parsedQty);

        // 2. Simpan data voucher ke tabel voucher_purchases (tanpa voucher_data dulu)
        const voucherDataString = JSON.stringify([]); // Kosong dulu, akan diisi setelah payment success
        console.log('Voucher purchase data to save (vouchers will be generated after payment success)');

        const voucherPurchase = await saveVoucherPurchase({
            invoiceId: null, // akan diupdate setelah invoice dibuat
            customerName: customerName,
            customerPhone: customerPhone,
            amount: totalAmount,
            description: `Voucher Hotspot ${selectedPackage.name} x${parsedQty}`,
            packageId: actualPackageId,
            quantity: parsedQty,
            profile: selectedPackage.profile,
            voucherData: voucherDataString, // Simpan voucher yang sudah di-generate
            status: 'pending'
        });

        console.log('Saved voucher purchase with ID:', voucherPurchase.id);
        console.log('Voucher purchase saved, vouchers will be generated after payment success');

        try {
            // 3. Pembeli voucher bukan pelanggan bulanan: tanpa invoice dan tanpa baris di customers
            const invoiceNumber = `INV-VCR-${Date.now()}-${voucherPurchase.id}`;
            await dbQuery('run', 'UPDATE voucher_purchases SET invoice_id = ? WHERE id = ?', [invoiceNumber, voucherPurchase.id]);
            await voucherSales.safeSync(voucherPurchase.id, { packageName: selectedPackage.name });

            // 4. Buat transaksi di payment gateway
            const paymentResult = await billingManager.paymentGateway.createPaymentWithMethod({
                id: voucherPurchase.id,
                invoice_number: invoiceNumber,
                amount: totalAmount,
                customer_name: customerName,
                customer_phone: customerPhone,
                package_name: selectedPackage.name,
                package_id: actualPackageId,
                payment_method: method
            }, gateway, method, 'voucher');

            if (!paymentResult || !paymentResult.payment_url) {
                throw new Error('Gagal membuat payment URL');
            }

            await dbQuery('run', `UPDATE voucher_purchases SET payment_gateway = ?, payment_url = ?,
                    updated_at = datetime('now') WHERE id = ?`,
                [paymentResult.gateway, paymentResult.payment_url, voucherPurchase.id]);
            await voucherSales.safeSync(voucherPurchase.id, {
                payment: { gateway: paymentResult.gateway, method, url: paymentResult.payment_url, data: paymentResult.payment_data || {} }
            });

            if (req.session) {
                req.session.recentVoucherPurchases = req.session.recentVoucherPurchases || [];
                if (!req.session.recentVoucherPurchases.includes(Number(voucherPurchase.id))) {
                    req.session.recentVoucherPurchases.push(Number(voucherPurchase.id));
                }
            }

            res.json({
                success: true,
                message: 'Pembelian voucher berhasil dibuat',
                data: {
                    purchaseId: voucherPurchase.id,
                    receiptToken: signVoucherReceiptToken(voucherPurchase.id),
                    invoiceId: invoiceNumber,
                    paymentUrl: paymentResult.payment_url,
                    amount: totalAmount,
                    package: selectedPackage,
                    note: 'Voucher akan di-generate setelah pembayaran berhasil'
                }
            });
        } catch (paymentError) {
            console.error('Payment creation error:', paymentError);
            // Jika payment gagal, update status voucher menjadi failed
            try {
                await new Promise((resolve, reject) => {
                    billingManager.db.run('UPDATE voucher_purchases SET status = ? WHERE id = ?', ['failed', voucherPurchase.id], function (err) {
                        if (err) reject(err);
                        else resolve();
                    });
                });
            } catch (updateError) {
                console.error('Failed to update voucher status:', updateError);
            }

            await voucherSales.safeSync(voucherPurchase.id);
            throw paymentError;
        }

    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Gagal memproses pembelian voucher. Silakan coba lagi atau pilih metode pembayaran lain.'
        });
    } finally {
        if (res.locals.orderKey) ordersInFlight.delete(res.locals.orderKey);
    }
});

// GET: Halaman sukses pembelian voucher
router.get('/success/:purchaseId', async (req, res) => {
    try {
        const { purchaseId } = req.params;
        const { token } = req.query;

        const isAdmin = Boolean(req.session && req.session.isAdmin);
        const isSessionOwner = Boolean(
            req.session &&
            Array.isArray(req.session.recentVoucherPurchases) &&
            req.session.recentVoucherPurchases.includes(Number(purchaseId))
        );
        const hasValidToken = verifyVoucherReceiptToken(purchaseId, token);

        if (!isAdmin && !isSessionOwner && !hasValidToken) {
            const settings = getSettingsWithCache();
            return res.status(403).render('customer/billing/voucherError', {
                title: 'Akses Ditolak',
                error: 'Tautan voucher tidak valid atau akses ditolak',
                message: 'Gunakan tautan resmi yang dikirimkan setelah pembayaran.',
                company_header: settings.company_header || 'Voucher Hotspot',
                settings,
                versionInfo: getVersionInfo(),
                versionBadge: getVersionBadge()
            });
        }

        const purchase = await new Promise((resolve, reject) => {
            billingManager.db.get('SELECT * FROM voucher_purchases WHERE id = ?', [purchaseId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!purchase) {
            return res.render('customer/billing/voucherError', {
                title: 'Voucher Tidak Ditemukan',
                error: 'Voucher tidak ditemukan',
                message: 'Purchase ID tidak valid atau voucher sudah expired',
                versionInfo: getVersionInfo(),
                versionBadge: getVersionBadge()
            });
        }

        const settings = getSettingsWithCache();
        const status = await getTransactionStatus(purchase);

        // Kredensial hanya dikirim ke halaman bila voucher sudah resmi terbit
        let vouchers = [];
        if (status.state === 'issued') {
            try {
                vouchers = JSON.parse(purchase.voucher_data || '[]');
            } catch (e) {
                console.error('Error parsing voucher data:', e);
            }
        }

        const timing = await getPackageTiming(purchase.voucher_package);
        const delivery = await dbQuery('get',
            'SELECT status FROM voucher_delivery_logs WHERE purchase_id = ? ORDER BY id DESC LIMIT 1', [purchase.id]);

        res.set('Cache-Control', 'no-store');
        res.render('customer/billing/voucherSuccess', {
            title: 'Status Transaksi',
            settings,
            purchase,
            vouchers,
            status,
            duration: timing.text,
            limitHours: timing.limitUptime.replace('h', ''),
            deliveryStatus: delivery ? delivery.status : '',
            receiptUrl: `/voucher/success/${purchase.id}?token=${signVoucherReceiptToken(purchase.id)}`,
            helpUrl: whatsappLink(settings.contact_whatsapp || settings.contact_phone,
                `Halo admin, saya butuh bantuan untuk transaksi voucher ${purchase.invoice_id}`)
        });

    } catch (error) {
        console.error('Error rendering voucher success page:', error);

        // Ambil settings untuk error page juga
        const settings = getSettingsWithCache();
        const company_header = settings.company_header || 'Voucher Hotspot';

        res.render('customer/billing/voucherError', {
            title: 'Error',
            error: 'Gagal memuat halaman voucher',
            message: 'Silakan muat ulang halaman beberapa saat lagi.',
            company_header,
            settings,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    }
});

// GET: Halaman hasil pembayaran dari payment gateway
router.get('/finish', async (req, res) => {
    try {
        // PERBAIKAN 1: Tangkap parameter dari Tripay maupun Midtrans
        const order_id = req.query.order_id || req.query.tripay_merchant_ref || req.query.merchant_ref;

        if (!order_id) {
            const settings = getSettingsWithCache();
            const company_header = settings.company_header || 'Voucher Hotspot';

            return res.render('customer/billing/voucherError', {
                title: 'Error',
                error: 'Order ID tidak ditemukan',
                message: 'Parameter order_id atau merchant_ref tidak ditemukan dalam URL',
                company_header,
                settings,
                versionInfo: getVersionInfo(),
                versionBadge: getVersionBadge()
            });
        }

        let purchase = await new Promise((resolve, reject) => {
            billingManager.db.get('SELECT * FROM voucher_purchases WHERE invoice_id = ?', [order_id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        // PERBAIKAN 2: Fallback pencarian karena kasus double "INV-INV-" dari URL
        if (!purchase && order_id) {
            const invoiceIdFallback = order_id.replace('INV-', '');
            purchase = await new Promise((resolve, reject) => {
                billingManager.db.get('SELECT * FROM voucher_purchases WHERE invoice_id = ?', [invoiceIdFallback], (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });
        }

        // PERBAIKAN 3: Ekstra fallback khusus untuk "INV-INV-"
        if (!purchase && order_id && order_id.startsWith('INV-INV-')) {
            const invoiceIdFallback2 = order_id.replace('INV-INV-', 'INV-');
            purchase = await new Promise((resolve, reject) => {
                billingManager.db.get('SELECT * FROM voucher_purchases WHERE invoice_id = ?', [invoiceIdFallback2], (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });
        }

        if (!purchase) {
            const settings = getSettingsWithCache();
            const company_header = settings.company_header || 'Voucher Hotspot';

            return res.render('customer/billing/voucherError', {
                title: 'Voucher Tidak Ditemukan',
                error: 'Voucher tidak ditemukan',
                message: 'Purchase dengan order ID tersebut tidak ditemukan',
                company_header,
                settings,
                versionInfo: getVersionInfo(),
                versionBadge: getVersionBadge()
            });
        }

        // Pembeli yang sama langsung melihat halaman status lengkap
        const isSessionOwner = Boolean(
            req.session &&
            Array.isArray(req.session.recentVoucherPurchases) &&
            req.session.recentVoucherPurchases.includes(Number(purchase.id))
        );
        if (isSessionOwner) {
            return res.redirect(`/voucher/success/${Number(purchase.id)}`);
        }

        // Selain itu hanya status transaksi, tanpa data pribadi maupun kode voucher
        const settings = getSettingsWithCache();
        const status = await getTransactionStatus(purchase);

        res.set('Cache-Control', 'no-store');
        res.render('customer/billing/voucherFinish', {
            title: 'Hasil Pembayaran Voucher',
            settings,
            state: status.state,
            orderId: purchase.invoice_id,
            helpUrl: whatsappLink(settings.contact_whatsapp || settings.contact_phone,
                `Halo admin, saya butuh bantuan untuk transaksi voucher ${purchase.invoice_id}`)
        });

    } catch (error) {
        console.error('Error rendering voucher finish page:', error);

        // Ambil settings untuk error page juga
        const settings = getSettingsWithCache();
        const company_header = settings.company_header || 'Voucher Hotspot';

        res.render('customer/billing/voucherError', {
            title: 'Error',
            error: 'Gagal memuat halaman hasil pembayaran',
            message: 'Silakan muat ulang halaman beberapa saat lagi.',
            company_header,
            settings,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    }
});

// Masa aktif paket sesuai pengaturan admin. limitUptime hanya diisi bila durasi
// tidak bertentangan dengan "N Hari" pada nama paket, supaya pembeli tidak
// dipotong lebih pendek dari yang dijanjikan karena salah isi durasi.
async function getPackageTiming(packageId) {
    let pkg = (await getVoucherOnlineSettings())[packageId];

    if (!pkg && /^\d+$/.test(String(packageId))) {
        pkg = await new Promise((resolve, reject) => {
            billingManager.db.get(
                'SELECT package_name AS name, duration, duration_type FROM voucher_pricing WHERE id = ?',
                [packageId],
                (err, row) => (err ? reject(err) : resolve(row))
            );
        });
    }

    const duration = Number(pkg && pkg.duration);
    if (!Number.isInteger(duration) || duration <= 0) {
        return { text: 'Sesuai paket', limitUptime: '' };
    }

    const hours = limitHours(pkg.name, duration, pkg.duration_type);
    if (!hours) {
        logger.warn(`[VOUCHER] Durasi paket ${packageId} tidak sesuai nama "${pkg.name}"; limit-uptime tidak dipasang. Perbaiki di pengaturan voucher online.`);
    }

    return {
        text: getDurationText(packageId, duration, pkg.duration_type || 'hours'),
        limitUptime: hours ? `${hours}h` : ''
    };
}

// Memperbaiki fungsi getDurationText untuk menggunakan data yang lebih dinamis
function getDurationText(packageId, duration, durationType) {
    // Jika duration dan durationType tersedia, gunakan itu
    if (duration !== undefined && durationType !== undefined) {
        if (durationType === 'days') {
            return `${duration} Hari`;
        } else if (durationType === 'hours') {
            // Konversi jam ke hari jika memungkinkan
            if (duration === 24) return '1 Hari';
            if (duration === 48) return '2 Hari';
            if (duration === 72) return '3 Hari';
            if (duration === 96) return '4 Hari';
            if (duration === 120) return '5 Hari';
            if (duration === 144) return '6 Hari';
            if (duration === 168) return '7 Hari';
            if (duration === 192) return '8 Hari';
            if (duration === 240) return '10 Hari';
            if (duration === 360) return '15 Hari';
            if (duration === 720) return '30 Hari';
            return `${duration} Jam`;
        }
    }

    // Fallback ke mapping statis jika tidak ada data durasi
    const defaultDurations = {
        '3k': '1 Hari',
        '5k': '2 Hari',
        '10k': '5 Hari',
        '15k': '8 Hari',
        '25k': '15 Hari',
        '50k': '30 Hari'
    };
    return defaultDurations[packageId] || '1 Hari';
}

// Helper function untuk format pesan voucher WhatsApp
function formatVoucherMessage(vouchers, purchase, settings) {
    let message = `🛒 *${settings.company_header || 'VOUCHER HOTSPOT'} BERHASIL DIBELI*\n\n`;
    message += `👤 Nama: ${purchase.customer_name}\n`;
    message += `📱 No HP: ${purchase.customer_phone}\n`;
    message += `💰 Total: Rp ${purchase.amount.toLocaleString('id-ID')}\n\n`;

    message += `🎫 *DETAIL VOUCHER:*\n\n`;

    vouchers.forEach((voucher, index) => {
        message += `${index + 1}. *${voucher.username}*\n`;
        message += `   Password: ${voucher.password}\n`;
        message += `   Profile: ${voucher.profile}\n\n`;
    });

    message += `🌐 *CARA PENGGUNAAN:*\n`;
    message += `1. Hubungkan ke WiFi hotspot\n`;
    message += `2. Buka browser dan login ke hotspot\n`;
    message += `3. Masukkan Username & Password di atas\n`;
    message += `4. Klik Login\n\n`;

    message += `⏰ *MASA AKTIF:* Sesuai paket yang dipilih\n\n`;
    message += `📞 *BANTUAN:* Hubungi ${settings.contact_phone || settings['admins.0'] || 'admin'} jika ada kendala\n\n`;
    message += `Terima kasih telah menggunakan layanan ${settings.company_header || 'kami'}! 🚀`;

    return message;
}

// Helper function untuk format pesan voucher dengan link success page
function formatVoucherMessageWithSuccessPage(vouchers, purchase, successUrl, settings, durationText = 'Sesuai paket') {
    let message = `🛒 *${settings.company_header || 'VOUCHER HOTSPOT'} BERHASIL DIBELI*\n\n`;
    message += `👤 Nama: ${purchase.customer_name}\n`;
    message += `📱 No HP: ${purchase.customer_phone}\n`;
    message += `💰 Total: Rp ${purchase.amount.toLocaleString('id-ID')}\n\n`;

    message += `🎫 *DETAIL VOUCHER:*\n\n`;

    vouchers.forEach((voucher, index) => {
        message += `${index + 1}. *${voucher.username}*\n`;
        message += `   Password: ${voucher.password}\n`;
        message += `   Profile: ${voucher.profile}\n\n`;
    });

    message += `🌐 *LIHAT DETAIL LENGKAP:*\n`;
    message += `${successUrl}\n\n`;

    message += `🌐 *CARA PENGGUNAAN:*\n`;
    message += `1. Hubungkan ke WiFi hotspot\n`;
    message += `2. Buka browser dan login ke hotspot\n`;
    message += `3. Masukkan Username & Password di atas\n`;
    message += `4. Klik Login\n\n`;

    message += `⏰ *MASA AKTIF:* ${durationText}\n\n`;
    message += `📞 *BANTUAN:* Hubungi ${settings.contact_phone || settings['admins.0'] || 'admin'} jika ada kendala\n\n`;
    message += `Terima kasih telah menggunakan layanan ${settings.company_header || 'kami'}! 🚀`;

    return message;
}

// Function untuk handle voucher webhook (bisa dipanggil dari universal webhook)
async function handleVoucherWebhook(body, headers, rawBody = null) {
    try {
        console.log('Received voucher payment webhook');

        // Gunakan PaymentGatewayManager untuk konsistensi
        const PaymentGatewayManager = require('../config/paymentGateway');
        const paymentGateway = new PaymentGatewayManager();

        // Tentukan gateway berdasarkan payload
        let gateway = 'tripay'; // Default ke tripay
        if (headers && headers['x-callback-signature']) {
            gateway = 'tripay';
        } else if (headers && headers['x-callback-token']) {
            gateway = 'xendit';
        } else if (body.transaction_status) {
            gateway = 'midtrans';
        } else if (body.status === 'PAID' || body.status === 'EXPIRED' || body.status === 'FAILED') {
            gateway = 'tripay';
        } else if (body.status === 'settled' || body.status === 'expired' || body.status === 'failed') {
            gateway = 'xendit';
        }

        console.log(`Processing webhook with gateway: ${gateway}`);

        // Enforce strict cryptographic signature validation - fail closed on error
        const webhookResult = await paymentGateway.handleWebhook({ body, headers, rawBody }, gateway);
        console.log('Webhook result verified:', webhookResult);

        const { order_id, status, amount, payment_type } = webhookResult;

        if (!order_id) {
            console.log('No order_id found in webhook payload');
            return {
                success: false,
                message: 'Order ID tidak ditemukan dalam webhook payload'
            };
        }

        // Cari purchase berdasarkan order_id
        const db = billingManager.db;

        let purchase;
        try {
            // Coba cari berdasarkan order_id langsung Terlebih Dahulu (EXACT MATCH)
            // Ini karena kita menyimpan invoice_id sebagai full invoice number (e.g., INV-VCR-...)
            purchase = await new Promise((resolve, reject) => {
                db.get('SELECT * FROM voucher_purchases WHERE invoice_id = ?', [order_id], (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });

            // Jika tidak ketemu, coba cari dengan menghapus prefix INV- (Case legacy)
            if (!purchase) {
                const invoiceIdFallback = order_id.replace('INV-', '');
                purchase = await new Promise((resolve, reject) => {
                    db.get('SELECT * FROM voucher_purchases WHERE invoice_id = ?', [invoiceIdFallback], (err, row) => {
                        if (err) reject(err);
                        else resolve(row);
                    });
                });
            }
        } catch (error) {
            console.error('Error finding purchase:', error);
        }

        if (!purchase) {
            console.log(`Purchase dengan order_id ${order_id} tidak ditemukan di database`);
            return {
                success: false,
                message: 'Voucher tidak ditemukan',
                details: `Purchase dengan order_id ${order_id} tidak ditemukan. Kemungkinan sudah expired atau order_id tidak valid.`,
                suggestions: [
                    'Periksa kembali link pembayaran yang benar',
                    'Pastikan pembayaran dilakukan dalam batas waktu yang ditentukan',
                    'Hubungi admin jika mengalami kesulitan'
                ]
            };
        }

        // Cek status pembayaran menggunakan status yang sudah dinormalisasi
        if (status === 'success' || status === 'settlement' || status === 'capture') {
            if (purchase.status === 'completed') {
                console.log(`Voucher purchase ${purchase.id} already completed, skipping duplicate webhook.`);
                return {
                    success: true,
                    message: 'Voucher webhook already processed',
                    duplicate: true,
                    purchaseId: purchase.id
                };
            }

            const expectedAmount = Number(purchase.amount || 0);
            const paidAmount = Number(amount);
            if (amount !== undefined && amount !== null && (!isNaN(paidAmount)) && expectedAmount > 0 && paidAmount + 1 < expectedAmount) {
                throw new Error('Invalid payment amount in voucher webhook');
            }

            console.log('Payment successful for purchase ID:', purchase.id);

            // Kunci atomik agar webhook ganda tidak membuat voucher dobel. Memakai
            // completed_at karena CHECK pada kolom status tidak mengenal 'processing'.
            // Kunci yang tertinggal (proses mati) boleh diambil alih setelah 5 menit.
            const locked = await new Promise((resolve, reject) => {
                db.run(
                    `UPDATE voucher_purchases SET completed_at = datetime('now'), updated_at = datetime('now')
                     WHERE id = ? AND status != 'completed'
                       AND (completed_at IS NULL OR completed_at < datetime('now', '-5 minutes'))`,
                    [purchase.id],
                    function (err) {
                        if (err) reject(err);
                        else resolve(this.changes > 0);
                    }
                );
            });
            if (!locked) {
                return {
                    success: true,
                    message: 'Voucher webhook already in progress or completed',
                    duplicate: true,
                    purchaseId: purchase.id
                };
            }

            // Uang sudah diterima: tandai lunas lebih dulu, agar invoice tidak
            // ikut terhapus oleh pembersihan invoice voucher yang belum dibayar.
            await markVoucherInvoicePaid(purchase, order_id, gateway);
            await voucherSales.safeSync(purchase.id, { paymentStatus: 'paid' });

            // Voucher yang sudah jadi dari percobaan sebelumnya tidak dibuat ulang
            let generatedVouchers = [];
            try {
                generatedVouchers = JSON.parse(purchase.voucher_data || '[]');
            } catch (e) {
                console.error('Error parsing voucher data:', e);
            }

            const missing = Number(purchase.voucher_quantity) - generatedVouchers.length;
            let timing = { text: 'Sesuai paket', limitUptime: '' };
            try {
                timing = await getPackageTiming(purchase.voucher_package);
                if (missing > 0) {
                    generatedVouchers = generatedVouchers.concat(await generateHotspotVouchersWithRetry({
                        profile: purchase.voucher_profile,
                        count: missing,
                        packageId: purchase.voucher_package,
                        limitUptime: timing.limitUptime,
                        customerName: purchase.customer_name,
                        customerPhone: purchase.customer_phone
                    }));
                }
            } catch (voucherError) {
                console.error('Error generating vouchers:', voucherError);
            }

            const complete = generatedVouchers.length >= Number(purchase.voucher_quantity);

            // Belum lengkap: biarkan 'pending' dan lepas kunci supaya gateway mengirim ulang
            await new Promise((resolve, reject) => {
                const updateSql = `UPDATE voucher_purchases 
                                 SET status = ?, 
                                     voucher_data = ?, 
                                     completed_at = CASE WHEN ? THEN datetime('now') ELSE NULL END,
                                     updated_at = datetime('now')
                                 WHERE id = ?`;
                db.run(updateSql, [complete ? 'completed' : 'pending', JSON.stringify(generatedVouchers), complete ? 1 : 0, purchase.id], (err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });
            await voucherSales.safeSync(purchase.id, { paymentStatus: 'paid', validity: timing.text });

            if (!complete) {
                logger.error(`[VOUCHER] Purchase ${purchase.id} SUDAH DIBAYAR tetapi baru ${generatedVouchers.length}/${purchase.voucher_quantity} voucher dibuat.`);
                return {
                    success: false,
                    message: 'Voucher belum berhasil dibuat, menunggu pengiriman ulang webhook',
                    purchase_id: purchase.id
                };
            }

            // Kirim voucher via WhatsApp jika ada nomor HP
            if (purchase.customer_phone) {
                try {
                    const { sendMessage } = require('../config/sendMessage');
                    const { getSettingsWithCache, getSetting } = require('../config/settingsManager');
                    const settings = getSettingsWithCache();

                    // Build URL from configured APP_URL / portal_url, NEVER from untrusted Host/X-Forwarded-Host headers
                    let baseUrl = (process.env.APP_URL || getSetting('portal_url', '') || '').trim().replace(/\/+$/, '');
                    if (!baseUrl) {
                        const serverHost = getSetting('server_host', 'localhost');
                        const serverPort = getSetting('server_port', '3001');
                        baseUrl = `http://${serverHost}:${serverPort}`;
                    }
                    const token = signVoucherReceiptToken(purchase.id);
                    const successUrl = `${baseUrl}/voucher/success/${purchase.id}?token=${encodeURIComponent(token)}`;

                    const voucherText = formatVoucherMessageWithSuccessPage(generatedVouchers, purchase, successUrl, settings, timing.text);
                    const deliveryResult = await sendVoucherWithRetry(purchase.customer_phone, voucherText);


                    // Log delivery result
                    await logVoucherDelivery(purchase.id, purchase.customer_phone, deliveryResult.success, deliveryResult.message);

                    if (deliveryResult.success) {
                        console.log('Voucher sent successfully via WhatsApp');
                    } else {
                        console.log('Failed to send voucher via WhatsApp:', deliveryResult.message);
                    }
                } catch (whatsappError) {
                    console.error('Error sending voucher via WhatsApp:', whatsappError);
                    await logVoucherDelivery(purchase.id, purchase.customer_phone, false, whatsappError.message);
                }
            }

            // Don't close billingManager.db as it's a singleton
            return {
                success: true,
                message: 'Voucher berhasil dibuat dan dikirim',
                purchase_id: purchase.id,
                vouchers_generated: generatedVouchers.length,
                whatsapp_sent: purchase.customer_phone ? true : false
            };

        } else if (status === 'failed' || status === 'expired' || status === 'cancelled') {
            console.log('Payment failed/expired for purchase ID:', purchase.id);

            // Update status menjadi failed
            await new Promise((resolve, reject) => {
                db.run('UPDATE voucher_purchases SET status = ?, updated_at = datetime(\'now\') WHERE id = ? AND status != \'completed\'',
                    [status === 'cancelled' ? 'cancelled' : 'failed', purchase.id], (err) => {
                        if (err) reject(err);
                        else resolve();
                    });
            });
            if (purchase.status !== 'completed') {
                // Gateway menyamakan EXPIRED dengan FAILED; catatan penjualan membedakannya
                const raw = String((body && (body.status || body.transaction_status)) || '').toLowerCase();
                const expired = raw === 'expired' || raw === 'expire' || status === 'expired';
                await voucherSales.safeSync(purchase.id, {
                    paymentStatus: expired ? 'expired' : status === 'cancelled' ? 'cancelled' : 'failed'
                });
            }

            // Don't close billingManager.db as it's a singleton
            return {
                success: true,
                message: `Pembayaran ${status}`,
                purchase_id: purchase.id
            };

        } else {
            console.log('Payment status unknown:', status);
            // Don't close billingManager.db as it's a singleton
            return {
                success: false,
                message: 'Status pembayaran tidak dikenali',
                status: status,
                purchase_id: purchase.id
            };
        }

    } catch (error) {
        console.error('Voucher webhook error:', error.message);
        if (/signature|token|private key|amount/i.test(error.message)) {
            throw error;
        }
        return {
            success: false,
            message: 'Error processing voucher webhook'
        };
    }
}

// Webhook handler untuk voucher payment success
router.post('/payment-webhook', async (req, res) => {
    try {
        const result = await handleVoucherWebhook(req.body, req.headers, req.rawBody);
        res.status(result.success ? 200 : 400).json(result);
    } catch (error) {
        console.error('Voucher webhook route error:', error.message);
        const statusCode = /signature|token|private key|amount/i.test(error.message) ? 401 : 500;
        res.status(statusCode).json({
            success: false,
            message: statusCode === 401 ? 'Webhook authentication failed' : 'Internal server error'
        });
    }
});

// Helper functions yang diperlukan
function dbQuery(method, sql, params = []) {
    return new Promise((resolve, reject) => {
        billingManager.db[method](sql, params, (err, result) => (err ? reject(err) : resolve(result)));
    });
}

// Status dan rincian pembayaran untuk ditampilkan (hanya membaca)
async function getTransactionStatus(purchase) {
    const sale = await voucherSales.getByPurchase(purchase.id).catch(() => null);
    // Pesanan lama masih menyimpan data pembayarannya di invoices
    const invoice = await dbQuery('get', 'SELECT id, status FROM invoices WHERE invoice_number = ?', [purchase.invoice_id]);
    const transaction = sale && sale.payment_data ? sale : invoice && await dbQuery('get',
        'SELECT payment_url, payment_data FROM payment_gateway_transactions WHERE invoice_id = ? ORDER BY id DESC LIMIT 1', [invoice.id]);
    const data = parsePaymentData(transaction && transaction.payment_data);

    return {
        state: transactionState({ purchase, invoiceStatus: sale && sale.payment_status === 'paid' ? 'paid' : invoice && invoice.status, expiredTime: sale && sale.payment_status === 'expired' ? 1 : data.expired_time }),
        total: Number(data.amount) || Number(purchase.amount),
        fee: Number(data.fee_customer) || 0,
        method: data.payment_name || '',
        payCode: data.pay_code || '',
        qrUrl: data.qr_url || '',
        paymentUrl: (transaction && transaction.payment_url) || '',
        expiredTime: Number(data.expired_time) || 0,
        instructions: plainInstructions(data.instructions)
    };
}

async function markVoucherInvoicePaid(purchase, orderId, gateway) {
    try {
        const invoice = await new Promise((resolve, reject) => {
            billingManager.db.get('SELECT id, status FROM invoices WHERE invoice_number = ?',
                [purchase.invoice_id], (err, row) => (err ? reject(err) : resolve(row)));
        });
        // Pesanan baru tidak punya invoice; hanya pesanan lama yang perlu ditandai
        if (!invoice) return;
        if (invoice.status !== 'paid') {
            await billingManager.updateInvoiceStatus(invoice.id, 'paid', gateway);
        }
        await new Promise((resolve, reject) => {
            billingManager.db.run(
                "UPDATE payment_gateway_transactions SET status = 'success', updated_at = datetime('now', '+7 hours') WHERE order_id = ? AND gateway = ?",
                [orderId, gateway], (err) => (err ? reject(err) : resolve()));
        });
    } catch (error) {
        // Jangan gagalkan pembuatan voucher hanya karena pencatatan invoice
        logger.error(`[VOUCHER] Gagal menandai invoice lunas: ${error.message}`);
    }
}

async function generateHotspotVouchersWithRetry(purchaseData, maxRetries = 3) {
    const { generateHotspotVouchers } = require('../config/mikrotik');

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            console.log(`Attempt ${attempt} to generate vouchers for purchase:`, purchaseData);

            // Generate user-friendly voucher format
            const timestamp = Date.now().toString().slice(-6); // Ambil 6 digit terakhir timestamp
            const prefix = `V${timestamp}`; // Format: V123456

            const result = await generateHotspotVouchers(
                purchaseData.count || 1,
                prefix,
                purchaseData.profile || 'default',
                'all',
                '',
                '',
                'alphanumeric',
                null,
                purchaseData.limitUptime || ''
            );

            if (result.success && result.vouchers && result.vouchers.length > 0) {
                console.log(`Successfully generated ${result.vouchers.length} vouchers on attempt ${attempt}`);
                return result.vouchers;
            } else {
                console.log(`Attempt ${attempt} failed:`, result.message);
                if (attempt === maxRetries) {
                    throw new Error(`Failed to generate vouchers after ${maxRetries} attempts: ${result.message}`);
                }
            }
        } catch (error) {
            console.error(`Attempt ${attempt} error:`, error.message);
            if (attempt === maxRetries) {
                throw error;
            }
            // Wait before retry
            await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
        }
    }
}

async function generateHotspotVouchers(count, prefix, profile, comment, limitUptime, limitBytes, passwordType) {
    const { generateHotspotVouchers } = require('../config/mikrotik');
    return await generateHotspotVouchers(count, prefix, profile, comment, limitUptime, limitBytes, passwordType);
}

async function sendVoucherWithRetry(phone, message, maxRetries = 3) {
    const { sendMessage } = require('../config/sendMessage');

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            console.log(`Attempt ${attempt} to send voucher to ${phone}`);
            const result = await sendMessage(phone, message);

            // sendMessage mengembalikan true/false, bukan object
            if (result === true) {
                console.log(`Successfully sent voucher to ${phone} on attempt ${attempt}`);
                return { success: true, message: 'Voucher sent successfully' };
            } else {
                console.log(`Attempt ${attempt} failed: WhatsApp sendMessage returned false`);
                if (attempt === maxRetries) {
                    return { success: false, message: `Failed to send voucher after ${maxRetries} attempts: WhatsApp connection issue` };
                }
            }
        } catch (error) {
            console.error(`Attempt ${attempt} error:`, error.message);
            if (attempt === maxRetries) {
                return { success: false, message: `Failed to send voucher after ${maxRetries} attempts: ${error.message}` };
            }
            // Wait before retry
            await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
        }
    }
}

async function logVoucherDelivery(purchaseId, phone, success, message) {
    return new Promise((resolve, reject) => {
        // Tentukan status berdasarkan success flag
        const status = success ? 'sent' : 'failed';

        billingManager.db.run(`
            INSERT INTO voucher_delivery_logs (purchase_id, phone, status, error_message, created_at)
            VALUES (?, ?, ?, ?, datetime('now'))
        `, [purchaseId, phone, status, message], (err) => {
            if (err) {
                console.error('Error logging voucher delivery:', err);
                reject(err);
            } else {
                console.log(`Voucher delivery logged: ${phone} - ${status}`);
                resolve();
            }
        });
    });
}

async function saveVoucherPurchase(purchaseData) {
    return new Promise((resolve, reject) => {
        billingManager.db.run(`
            INSERT INTO voucher_purchases (invoice_id, customer_name, customer_phone, voucher_package, 
                                         voucher_profile, voucher_quantity, amount, description, 
                                         voucher_data, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        `, [
            purchaseData.invoiceId,
            purchaseData.customerName,
            purchaseData.customerPhone,
            purchaseData.packageId,
            purchaseData.profile,
            purchaseData.quantity,
            purchaseData.amount,
            purchaseData.description,
            purchaseData.voucherData,
            purchaseData.status || 'pending'
        ], function (err) {
            if (err) reject(err);
            else resolve({ id: this.lastID });
        });
    });
}

async function cleanupFailedVoucher(purchaseId) {
    return new Promise((resolve, reject) => {
        billingManager.db.run('DELETE FROM voucher_purchases WHERE id = ?', [purchaseId], (err) => {
            if (err) reject(err);
            else resolve();
        });
    });
}

// Export functions for testing
module.exports = {
    router,
    handleVoucherWebhook,
    generateHotspotVouchersWithRetry,
    generateHotspotVouchers,
    sendVoucherWithRetry,
    logVoucherDelivery,
    saveVoucherPurchase,
    cleanupFailedVoucher
};
