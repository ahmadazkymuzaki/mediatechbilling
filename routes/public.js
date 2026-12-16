const { localDate } = require('../utils/billingPeriod');
const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const billingManager = require('../config/billing');
const { getSettingsWithCache } = require('../config/settingsManager');
const { buildCorporateSiteContext } = require('../config/corporateWebsite');
const apkBuilderService = require('../services/apkBuilderService');
const logger = require('../config/logger');
const { router: publicVoucherRouter } = require('./publicVoucher');

const THEMES_DIR = path.resolve(__dirname, '../views/public/themes');
const seoLanding = require('../config/seoLanding');

function resolveRequestBaseUrl(req, settings) {
    // Domain publik selalu https (proxy sering meneruskan http ke aplikasi); localhost/IP tetap apa adanya.
    if (settings && settings.app_url && String(settings.app_url).trim()) {
        return seoLanding.forceHttpsForPublicHost(String(settings.app_url).trim());
    }
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const host = req.get('host');
    return host ? seoLanding.forceHttpsForPublicHost(`${proto}://${host}`) : '';
}

async function fetchCoverageAreasSafe() {
    return new Promise((resolve) => {
        if (!billingManager || !billingManager.db) return resolve([]);
        billingManager.db.all(
            'SELECT id, name, code, description, latitude, longitude, radius_meters FROM coverage_areas ORDER BY name ASC',
            [],
            (err, rows) => {
                if (err || !Array.isArray(rows)) return resolve([]);
                resolve(rows);
            }
        );
    });
}

async function loadPublicPageBundle(req) {
    const settings = getSettingsWithCache();
    const [webSettings, packages, products, coverageAreas, customerApk] = await Promise.all([
        billingManager.getWebSettings(),
        billingManager.getPublicPackages(),
        billingManager.getAllProducts(true),
        fetchCoverageAreasSafe(),
        apkBuilderService.getPublicCustomerApkInfo()
    ]);

    const baseUrl = resolveRequestBaseUrl(req, settings);
    const corporateSite = buildCorporateSiteContext({
        webSettings,
        settings,
        packages,
        coverageAreas,
        baseUrl
    });

    return {
        settings,
        webSettings,
        packages,
        products,
        coverageAreas,
        corporateSite,
        customerApk,
        baseUrl
    };
}

function resolveSafeThemeName(rawTheme) {
    const candidate = String(rawTheme || '').trim();
    if (!/^[a-z0-9-]+$/i.test(candidate)) return null;
    const themePath = path.join(THEMES_DIR, `${candidate}.ejs`);
    return fs.existsSync(themePath) ? candidate : null;
}

// Route: Official Corporate Website & Dynamic Landing Page
router.get('/', async (req, res) => {
    try {
        const bundle = await loadPublicPageBundle(req);
        const { webSettings, packages, products, corporateSite, customerApk } = bundle;

        // Gunakan website resmi MediaTech Digital (corporate-official) sebagai tampilan utama korporat.
        // Tetap mendukung override eksplisit apabila admin memilih tema khusus yang bukan nilai bawaan lama ('modern-dark').
        const configuredTheme = String(webSettings.active_theme || '').trim();
        let theme = 'corporate-official';
        if (
            configuredTheme &&
            configuredTheme !== 'modern-dark' &&
            configuredTheme !== 'corporate-official' &&
            resolveSafeThemeName(configuredTheme)
        ) {
            theme = configuredTheme;
        }

        const pageTitle = theme === 'corporate-official'
            ? corporateSite.meta.title
            : (webSettings.hero_title || corporateSite.brand.name);

        // Section #voucher di tema resmi; kegagalan di sini tidak boleh menjatuhkan landing page
        let voucherCatalog = null;
        if (theme === 'corporate-official') {
            voucherCatalog = await publicVoucherRouter.loadVoucherCatalog(1500).catch((error) => {
                logger.error('Gagal memuat paket voucher untuk landing page:', error);
                return null;
            });
        }

        const homeJsonLd = theme === 'corporate-official'
            ? seoLanding.buildHomeJsonLd({
                site: corporateSite,
                baseUrl: String(bundle.baseUrl || '').replace(/\/$/, ''),
                regions: seoLanding.listRegions((corporateSite.coverageAreas || []).map((a) => ({ name: a.name })))
            })
            : null;

        if (theme !== 'corporate-official' && typeof res.useCompatCsp === 'function') {
            res.useCompatCsp();
        }

        res.render(`public/themes/${theme}`, {
            homeJsonLd,
            voucherCatalog,
            title: pageTitle,
            webSettings,
            packages,
            products,
            corporateSite,
            customerApk,
            coverageAreas: corporateSite.coverageAreas,
            layout: false
        });
    } catch (error) {
        logger.error('Error loading landing page:', error);
        res.status(500).send('Sedang terjadi pemeliharaan sistem. Silakan coba lagi nanti.');
    }
});

// Route: Preview Theme
router.get('/preview-theme/:theme', async (req, res) => {
    try {
        const safeTheme = resolveSafeThemeName(req.params.theme);
        if (!safeTheme) {
            return res.status(404).send('Tema tidak ditemukan.');
        }

        const bundle = await loadPublicPageBundle(req);
        const { webSettings, packages, products, corporateSite, customerApk } = bundle;

        res.render(`public/themes/${safeTheme}`, {
            title: safeTheme === 'corporate-official'
                ? corporateSite.meta.title
                : `Preview: ${safeTheme} — ${corporateSite.brand.name}`,
            webSettings,
            packages,
            products,
            corporateSite,
            customerApk,
            coverageAreas: corporateSite.coverageAreas,
            layout: false
        });
    } catch (error) {
        logger.error('Error previewing theme:', error);
        res.status(404).send('Tema tidak ditemukan.');
    }
});

// Daftar wilayah publik (tanpa area yang dikecualikan) untuk halaman SEO & sitemap
async function fetchPublicCoverageAreas() {
    const { buildCorporateSiteContext } = require('../config/corporateWebsite');
    const areas = await fetchCoverageAreasSafe();
    return buildCorporateSiteContext({ coverageAreas: areas }).coverageAreas.map((a) => ({ name: a.name }));
}

async function loadSeoBundle(req) {
    const settings = getSettingsWithCache();
    const [webSettings, packages, coverageAreas] = await Promise.all([
        billingManager.getWebSettings(),
        billingManager.getPublicPackages(),
        fetchCoverageAreasSafe()
    ]);
    const baseUrl = resolveRequestBaseUrl(req, settings) || 'https://mediatechdigital.net';
    // Hanya paket aktif DAN publik yang boleh tampil di halaman SEO (paket privat tetap privat)
    const publicOnly = (packages || []).filter((p) => Number(p.is_active) === 1 && Number(p.is_public) === 1);
    const corporateSite = buildCorporateSiteContext({ webSettings, settings, packages: publicOnly, coverageAreas, baseUrl });
    const regions = seoLanding.listRegions(corporateSite.coverageAreas.map((a) => ({ name: a.name })));
    return { corporateSite, regions, baseUrl };
}

// Route: Hub area layanan
router.get('/area-layanan', async (req, res) => {
    try {
        const { corporateSite, regions, baseUrl } = await loadSeoBundle(req);
        const brand = corporateSite.brand.name;
        const names = regions.filter((r) => r.type === 'desa').slice(0, 6).map((r) => r.name).join(', ');
        res.set('Cache-Control', 'public, max-age=600').render('public/seo-area', {
            corporateSite,
            hub: {
                title: `Area Layanan Internet WiFi Banyumas & Kebasen | ${brand}`,
                description: `Daftar wilayah layanan internet fiber optik ${brand}: Banyumas, Kebasen${names ? ', ' + names : ''}, dan sekitarnya. Cek ketersediaan pasang WiFi di lokasi Anda.`,
                keywords: 'area layanan internet banyumas, pasang wifi banyumas, pasang wifi kebasen, internet desa',
                canonicalUrl: `${baseUrl}${seoLanding.HUB_PATH}`,
                ogImageUrl: corporateSite.meta.ogImageUrl,
                h1: 'Area Layanan Internet & Pasang WiFi',
                lead: `${brand} melayani pemasangan internet fiber optik di wilayah Banyumas, Kebasen, dan desa-desa sekitarnya. Pilih wilayah Anda untuk melihat paket dan cara pemasangan.`,
                regions,
                prefix: seoLanding.PAGE_PREFIX,
                serviceGroups: seoLanding.SERVICES.map((sv) => ({
                    title: sv.name,
                    links: seoLanding.KEY_AREAS.map((a) => ({
                        label: `${sv.name} ${a.name}`,
                        url: seoLanding.servicePageUrl('', sv.prefix, a.slug)
                    }))
                })),
                waUrl: corporateSite.contact.hasWhatsapp ? corporateSite.contact.coverageInquiryUrl : '#contact',
                breadcrumbs: [
                    { name: 'Beranda', url: `${baseUrl}/` },
                    { name: 'Area Layanan', url: `${baseUrl}${seoLanding.HUB_PATH}` }
                ],
                jsonLd: seoLanding.buildHomeJsonLd({ site: corporateSite, baseUrl, regions })
            },
            layout: false
        });
    } catch (error) {
        logger.error('Error loading area hub:', error);
        res.status(500).send('Sedang terjadi pemeliharaan sistem.');
    }
});

// Route: Halaman SEO layanan x area utama (mis. /jasa-fiber-optik-purwokerto)
seoLanding.SERVICES.forEach((service) => {
    router.get(`/${service.prefix}-:area`, async (req, res, next) => {
        try {
            const area = seoLanding.findKeyArea(req.params.area);
            if (!area) return next();
            const { corporateSite, baseUrl } = await loadSeoBundle(req);
            const page = seoLanding.buildServicePage({ service, area, site: corporateSite, baseUrl });
            res.set('Cache-Control', 'public, max-age=600').render('public/seo-area', {
                corporateSite,
                page,
                prefix: seoLanding.PAGE_PREFIX,
                hubPath: seoLanding.HUB_PATH,
                layout: false
            });
        } catch (error) {
            logger.error('Error loading SEO service page:', error);
            res.status(500).send('Sedang terjadi pemeliharaan sistem.');
        }
    });
});

// Route: Halaman SEO lokal "Pasang WiFi <wilayah>"
router.get('/pasang-wifi-:slug', async (req, res, next) => {
    try {
        const { corporateSite, regions, baseUrl } = await loadSeoBundle(req);
        const region = regions.find((r) => r.slug === String(req.params.slug || '').toLowerCase());
        if (!region) return next();
        const page = seoLanding.buildAreaPage({ region, site: corporateSite, regions, baseUrl });
        res.set('Cache-Control', 'public, max-age=600').render('public/seo-area', {
            corporateSite,
            page,
            prefix: seoLanding.PAGE_PREFIX,
            hubPath: seoLanding.HUB_PATH,
            layout: false
        });
    } catch (error) {
        logger.error('Error loading SEO area page:', error);
        res.status(500).send('Sedang terjadi pemeliharaan sistem.');
    }
});

// Route: Privacy Policy
router.get('/privacy', async (req, res) => {
    try {
        const bundle = await loadPublicPageBundle(req);
        const { webSettings, corporateSite } = bundle;
        res.render('public/legal/privacy', {
            title: `Kebijakan Privasi — ${corporateSite.brand.name}`,
            webSettings,
            corporateSite,
            layout: false
        });
    } catch (error) {
        logger.error('Error loading privacy page:', error);
        res.status(500).send('Sedang terjadi pemeliharaan sistem.');
    }
});

// Route: Terms & Conditions
router.get('/terms', async (req, res) => {
    try {
        const bundle = await loadPublicPageBundle(req);
        const { webSettings, corporateSite } = bundle;
        res.render('public/legal/terms', {
            title: `Syarat & Ketentuan — ${corporateSite.brand.name}`,
            webSettings,
            corporateSite,
            layout: false
        });
    } catch (error) {
        logger.error('Error loading terms page:', error);
        res.status(500).send('Sedang terjadi pemeliharaan sistem.');
    }
});

// Route: SEO robots.txt
router.get('/robots.txt', (req, res) => {
    const settings = getSettingsWithCache();
    const baseUrl = resolveRequestBaseUrl(req, settings);
    const lines = [
        'User-agent: *',
        'Allow: /',
        'Allow: /privacy',
        'Allow: /terms',
        'Allow: /register',
        'Allow: /status',
        'Allow: /speedtest',
        'Disallow: /admin/',
        'Disallow: /noc/',
        'Disallow: /customer/',
        'Disallow: /agent/',
        'Disallow: /cashier/',
        'Disallow: /collector/',
        'Disallow: /technician/',
        'Disallow: /teknisi/',
        'Disallow: /employee/',
        'Disallow: /api/',
        'Disallow: /isolir',
        'Disallow: /qr-portal'
    ];
    if (baseUrl) {
        lines.push(`Sitemap: ${baseUrl}/sitemap.xml`);
    }
    res.type('text/plain; charset=utf-8').send(lines.join('\n') + '\n');
});

// Route: SEO sitemap.xml
router.get('/sitemap.xml', async (req, res) => {
    const settings = getSettingsWithCache();
    const baseUrl = resolveRequestBaseUrl(req, settings) || 'https://mediatechdigital.net';
    const today = localDate(new Date());
    const areaPaths = seoLanding.sitemapPaths(
        seoLanding.listRegions(await fetchPublicCoverageAreas())
    );

    const publicPages = [
        { path: '/', priority: '1.0', changefreq: 'weekly' },
        { path: '/register', priority: '0.8', changefreq: 'monthly' },
        { path: '/status', priority: '0.6', changefreq: 'daily' },
        { path: '/speedtest', priority: '0.6', changefreq: 'monthly' },
        { path: '/privacy', priority: '0.4', changefreq: 'yearly' },
        { path: '/terms', priority: '0.4', changefreq: 'yearly' },
        ...areaPaths
    ];

    const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        ...publicPages.map((p) => [
            '  <url>',
            `    <loc>${baseUrl}${p.path}</loc>`,
            `    <lastmod>${today}</lastmod>`,
            `    <changefreq>${p.changefreq}</changefreq>`,
            `    <priority>${p.priority}</priority>`,
            '  </url>'
        ].join('\n')),
        '</urlset>'
    ].join('\n');

    res.set('Content-Type', 'application/xml; charset=utf-8').send(xml);
});

// Verifikasi publik tanda tangan digital pada Formulir Pendaftaran (tujuan QR di PDF & input kode manual).
// Hanya menampilkan data minimal (nama pelanggan disamarkan); tidak ada data kontak/alamat.
const { publicApiRateLimit } = require('../middleware/security');

router.get('/verify/registrasi', publicApiRateLimit, async (req, res) => {
    const qCode = String(req.query.code || '').trim();
    if (qCode) {
        const cleaned = qCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (cleaned) return res.redirect(`/verify/registrasi/${encodeURIComponent(cleaned)}`);
    }
    const settings = getSettingsWithCache();
    res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex, nofollow');
    return res.status(200).render('public/verify-registration', {
        result: null,
        company: settings.company_header || 'MediaTech Digital'
    });
});

router.get('/verify/invoice/:code', publicApiRateLimit, async (req, res) => {
    let result;
    try {
        result = await require('../services/invoicePdfService').verify(req.params.code);
    } catch (err) {
        logger.error(`[VERIFY_INVOICE] ${err.message}`);
        result = { valid: false, reason: 'error' };
    }
    const settings = getSettingsWithCache();
    res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex, nofollow');
    return res.status(result.valid ? 200 : 404).render('public/verify-invoice', {
        result,
        company: settings.company_header || 'MediaTech Digital'
    });
});

router.get('/verify/registrasi/:code', publicApiRateLimit, async (req, res) => {
    let result;
    try {
        result = await require('../services/registrationFormService').verifySignature(req.params.code);
    } catch (err) {
        logger.error(`[VERIFY_REG] ${err.message}`);
        result = { valid: false, reason: 'error' };
    }
    const settings = getSettingsWithCache();
    res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex, nofollow');
    return res.status(result.valid ? 200 : 404).render('public/verify-registration', {
        result,
        company: settings.company_header || 'MediaTech Digital'
    });
});

router.get('/verify/document/:code', publicApiRateLimit, async (req, res) => {
    try {
        const clean = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9-]/g, '');
        const detail = await require('../services/digitalSignature/digitalSignatureService').getDocumentDetail(clean);
        res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex, nofollow');
        if (!detail || !detail.document) {
            return res.status(404).json({ valid: false, message: 'Kode verifikasi dokumen tidak ditemukan.' });
        }
        const doc = detail.document;
        const latestRec = detail.records[detail.records.length - 1] || {};
        return res.json({
            valid: doc.validation_status === 'Valid',
            verifyCode: doc.verify_code,
            documentTitle: doc.doc_title,
            documentNumber: doc.doc_number,
            documentType: doc.doc_type,
            sha256: doc.signed_sha256,
            padesLevel: doc.actual_pades_level,
            timestampStatus: doc.timestamp_status,
            ltvSupported: Boolean(doc.ltv_supported),
            identityStatus: doc.identity_status,
            signerName: latestRec.signer_name || '-',
            signerOrg: latestRec.signer_org || '-',
            signedAt: latestRec.trusted_signing_time || latestRec.claimed_signing_time || doc.created_at
        });
    } catch (err) {
        logger.error(`[VERIFY_DOC] ${err.message}`);
        return res.status(500).json({ valid: false, message: 'Terjadi kesalahan saat memeriksa dokumen.' });
    }
});

// Public Download Endpoint: Customer Android APK ONLY (never exposes Admin/Collector APKs)
router.get(['/download/apk/customer', '/customer/apk'], publicApiRateLimit, async (req, res) => {
    try {
        const artifact = await apkBuilderService.getPublicCustomerApkArtifact();
        if (artifact && artifact.file_path && fs.existsSync(artifact.file_path)) {
            res.setHeader('Content-Type', 'application/vnd.android.package-archive');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Cache-Control', 'public, max-age=300');
            if (artifact.checksum) {
                res.setHeader('X-APK-Checksum-SHA256', artifact.checksum);
            }
            return res.download(artifact.file_path, artifact.file_name || 'MediaTech-Customer.apk');
        }

        const settings = getSettingsWithCache();
        const brandName = settings.company_header || 'MediaTech Digital';
        return res.status(200).send(`<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Aplikasi Android Pelanggan — ${brandName}</title>
  <style>
    body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:#0b1220; color:#f8fafc; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:24px; }
    .card { max-width:460px; width:100%; background:#111b2e; border:1px solid #1e293b; border-radius:18px; padding:32px 28px; text-align:center; box-shadow:0 20px 50px rgba(0,0,0,0.35); }
    h1 { font-size:1.3rem; margin:0 0 10px; }
    p { font-size:0.92rem; color:#94a3b8; line-height:1.6; margin:0 0 24px; }
    .btns { display:grid; gap:10px; }
    a.btn-primary { display:inline-block; padding:12px 20px; border-radius:10px; background:#2563eb; color:#fff; font-weight:700; text-decoration:none; font-size:0.92rem; }
    a.btn-secondary { display:inline-block; padding:11px 20px; border-radius:10px; border:1px solid #334155; color:#cbd5e1; font-weight:600; text-decoration:none; font-size:0.88rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Aplikasi Android Sedang Disiapkan</h1>
    <p>File installer APK Pelanggan terbaru sedang dalam proses pembaruan oleh Administrator. Anda tetap dapat langsung mengakses seluruh fitur tagihan, Wi-Fi modem, dan layanan melalui Portal Web Pelanggan.</p>
    <div class="btns">
      <a href="/customer/login" class="btn-primary">Buka Portal Pelanggan Sekarang</a>
      <a href="/" class="btn-secondary">&larr; Kembali ke Halaman Utama</a>
    </div>
  </div>
</body>
</html>`);
    } catch (err) {
        logger.error(`[PUBLIC-APK] Error serving customer APK: ${err.message}`);
        return res.redirect('/customer/login');
    }
});

module.exports = router;
