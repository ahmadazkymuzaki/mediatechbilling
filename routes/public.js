const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const billingManager = require('../config/billing');
const { getSettingsWithCache } = require('../config/settingsManager');
const { buildCorporateSiteContext } = require('../config/corporateWebsite');
const logger = require('../config/logger');

const THEMES_DIR = path.resolve(__dirname, '../views/public/themes');

function resolveRequestBaseUrl(req, settings) {
    if (settings && settings.app_url && String(settings.app_url).trim()) {
        return String(settings.app_url).trim().replace(/\/$/, '');
    }
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const host = req.get('host');
    return host ? `${proto}://${host}` : '';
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
    const [webSettings, packages, products, coverageAreas] = await Promise.all([
        billingManager.getWebSettings(),
        billingManager.getPublicPackages(),
        billingManager.getAllProducts(true),
        fetchCoverageAreasSafe()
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
        const { webSettings, packages, products, corporateSite } = bundle;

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

        res.render(`public/themes/${theme}`, {
            title: pageTitle,
            webSettings,
            packages,
            products,
            corporateSite,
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
        const { webSettings, packages, products, corporateSite } = bundle;

        res.render(`public/themes/${safeTheme}`, {
            title: safeTheme === 'corporate-official'
                ? corporateSite.meta.title
                : `Preview: ${safeTheme} — ${corporateSite.brand.name}`,
            webSettings,
            packages,
            products,
            corporateSite,
            coverageAreas: corporateSite.coverageAreas,
            layout: false
        });
    } catch (error) {
        logger.error('Error previewing theme:', error);
        res.status(404).send('Tema tidak ditemukan.');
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
router.get('/sitemap.xml', (req, res) => {
    const settings = getSettingsWithCache();
    const baseUrl = resolveRequestBaseUrl(req, settings) || 'https://mediatechdigital.net';
    const today = new Date().toISOString().split('T')[0];

    const publicPages = [
        { path: '/', priority: '1.0', changefreq: 'weekly' },
        { path: '/register', priority: '0.8', changefreq: 'monthly' },
        { path: '/status', priority: '0.6', changefreq: 'daily' },
        { path: '/speedtest', priority: '0.6', changefreq: 'monthly' },
        { path: '/privacy', priority: '0.4', changefreq: 'yearly' },
        { path: '/terms', priority: '0.4', changefreq: 'yearly' }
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

module.exports = router;
