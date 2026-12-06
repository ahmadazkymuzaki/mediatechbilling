/**
 * Automated Verification Suite — Official MediaTech Digital Corporate Website
 * Verifies:
 * 1. Brand identity, mandatory headlines, zero fabricated claims, and live DB data integration
 * 2. Semantic HTML, single <h1>, alt attributes on all images, Open Graph, JSON-LD, robots.txt & sitemap.xml
 * 3. Zero dead buttons/links (no href="#")
 * 4. Multi-viewport Chromium rendering (375px, 768px, 1366px, 1920px):
 *    - 0 console errors
 *    - 0 failed asset loads / all local images naturalWidth > 0
 *    - 0 horizontal overflow across all viewports
 *    - Mobile drawer interaction & live coverage search filter
 */
require('dotenv').config();
process.env.NODE_ENV = 'test';

const assert = require('assert');
const http = require('http');
const path = require('path');
const cheerio = require('cheerio');
const request = require('supertest');
const { chromium } = require('@playwright/test');
const { createQaApp } = require('./test-enterprise-saas-redesign');

const ARTIFACT_DIR = 'C:/Users/ahmad/.gemini/antigravity/brain/0adc2198-459e-4895-bbf2-3a93e6240867';

async function run() {
    let checks = 0;
    const ok = (msg) => {
        checks++;
        console.log(`  ✅ [${checks}] ${msg}`);
    };

    console.log('\n🌐 Starting Official MediaTech Digital Corporate Website QA Suite...\n');

    const app = createQaApp();

    // 1. HTTP & Semantic / Content / SEO Audit
    const homeRes = await request(app).get('/').expect(200);
    const html = homeRes.text;
    const $ = cheerio.load(html);

    // Mandatory headlines & sections
    const h1s = $('h1');
    assert.strictEqual(h1s.length, 1, `Expected exactly 1 <h1>, found ${h1s.length}`);
    assert.strictEqual(h1s.text().trim(), 'Connecting People, Empowering Digital Future.');
    ok('Single semantic <h1> matches exact required Hero headline');

    const requiredTexts = [
        'MediaTech Digital menghadirkan solusi konektivitas internet, infrastruktur jaringan, dan teknologi digital untuk mendukung masyarakat serta bisnis di era digital.',
        'Jelajahi Layanan',
        'Hubungi Kami',
        'Building Reliable Digital Connections.',
        'Kenali Kami Lebih Dekat',
        'Internet Service Provider',
        'Fiber Optic Infrastructure',
        'IT Consulting & Network Solutions',
        'Web Development',
        'Digital Media',
        'Technology Built Around Your Needs.',
        'Building the Infrastructure Behind Connectivity.',
        'Konektivitas yang andal dimulai dari infrastruktur yang direncanakan dan dikelola dengan baik.',
        'Cek Ketersediaan Layanan',
        "Let's Build a Better Connected Future.",
        'Diskusikan kebutuhan konektivitas, infrastruktur jaringan, maupun solusi digital bersama MediaTech Digital.',
        'Konsultasi Sekarang'
    ];
    const bodyText = $('body').text();
    for (const txt of requiredTexts) {
        assert(bodyText.includes(txt), `Missing required corporate copy: "${txt}"`);
    }
    ok(`All ${requiredTexts.length} required brand headlines, service pillars, descriptions, and CTAs verified`);

    // Forbidden fabricated claims check
    const forbiddenClaims = ['99.9%', '99,9%', '24/7', 'Free Instalasi', 'Unlimited FUP'];
    for (const claim of forbiddenClaims) {
        assert(!html.includes(claim), `Found forbidden unverified claim: "${claim}"`);
    }
    assert(!html.includes('Area Faiq'), 'Internal test coverage row "Area Faiq" must be filtered');
    assert(!html.includes('Rp 1.000'), 'Internal Rp 1.000 test package must be filtered');
    assert(html.includes('Paket Up To 20 Mbps'), 'Live DB package "Paket Up To 20 Mbps" must be rendered');
    assert(html.includes('Kalisalak'), 'Live DB coverage area "Kalisalak" must be rendered');
    ok('Zero fabricated claims, test rows filtered cleanly, and live DB packages + coverage areas rendered');

    // Navigation & zero dead links
    const navItems = ['Home', 'Tentang Kami', 'Layanan', 'Infrastruktur', 'Coverage Area', 'Kontak'];
    const headerNavText = $('.mt-nav').text();
    for (const item of navItems) {
        assert(headerNavText.includes(item), `Missing nav item: ${item}`);
    }
    const deadAnchors = [];
    $('a').each((_, el) => {
        const href = $(el).attr('href');
        if (!href || href.trim() === '#') {
            deadAnchors.push($(el).text().trim());
        }
    });
    assert.strictEqual(deadAnchors.length, 0, `Found dead href="#" anchors: ${JSON.stringify(deadAnchors)}`);
    ok('All 6 header navigation links verified and zero dead href="#" anchors found');

    // Images alt & SEO metadata
    const imgs = $('img');
    assert(imgs.length >= 9, `Expected at least 9 images (logo + editorial photos), found ${imgs.length}`);
    imgs.each((idx, el) => {
        const alt = ($(el).attr('alt') || '').trim();
        assert(alt.length >= 5, `Image #${idx} missing descriptive alt attribute`);
    });
    assert($('meta[name="description"]').attr('content')?.length > 40, 'Missing meta description');
    assert($('meta[property="og:title"]').attr('content')?.includes('MediaTech Digital'), 'Missing og:title');
    assert($('meta[property="og:image"]').attr('content')?.includes('/public/img/corporate/og-cover.jpg'), 'Missing og:image');
    const ldJsonRaw = $('script[type="application/ld+json"]').html();
    const ldJson = JSON.parse(ldJsonRaw);
    assert.strictEqual(ldJson.name, 'MediaTech Digital');
    ok(`SEO metadata, Open Graph, JSON-LD, and descriptive alt text on all ${imgs.length} images verified`);

    // robots.txt, sitemap.xml, /privacy, /terms, /api/check-coverage
    const robotsRes = await request(app).get('/robots.txt').expect(200);
    assert(robotsRes.text.includes('Sitemap:') && robotsRes.text.includes('Disallow: /admin/'));
    const sitemapRes = await request(app).get('/sitemap.xml').expect(200);
    assert(sitemapRes.text.includes('<urlset') && sitemapRes.text.includes('/privacy'));
    await request(app).get('/privacy').expect(200);
    await request(app).get('/terms').expect(200);
    const covRes = await request(app)
        .post('/api/check-coverage')
        .send({ user_lat: -7.54613507, user_lng: 109.22892871 })
        .expect(200);
    assert.strictEqual(covRes.body.status, 'covered');
    ok('robots.txt, sitemap.xml, /privacy, /terms, and POST /api/check-coverage verified');

    // 2. Live Headless Chromium Multi-Viewport QA
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    let browser;
    for (const launchOpts of [
        { headless: true, channel: 'msedge' },
        { headless: true, channel: 'chrome' },
        { headless: true }
    ]) {
        try {
            browser = await chromium.launch(launchOpts);
            break;
        } catch (_e) {}
    }
    if (!browser) throw new Error('No Chromium/Edge/Chrome browser binary found for Playwright QA');
    try {
        const context = await browser.newContext();
        // Block external Google Fonts network delay only if unreachable? Actually let's allow or fast-route so fonts render if online!
        const page = await context.newPage();

        const consoleErrors = [];
        const failedLocalResponses = [];
        page.on('console', (msg) => {
            if (msg.type() === 'error') consoleErrors.push(msg.text());
        });
        page.on('response', (res) => {
            if (res.url().startsWith(baseUrl) && res.status() >= 400) {
                failedLocalResponses.push(`${res.status()} ${res.url()}`);
            }
        });

        const viewports = [
            { name: 'desktop-1920', width: 1920, height: 1080 },
            { name: 'laptop-1366', width: 1366, height: 820 },
            { name: 'tablet-768', width: 768, height: 1024 },
            { name: 'mobile-375', width: 375, height: 812 }
        ];

        for (const vp of viewports) {
            await page.setViewportSize({ width: vp.width, height: vp.height });
            await page.goto(baseUrl + '/', { waitUntil: 'networkidle' });

            // Force lazy-loaded images to load by instant-scrolling through page and awaiting decode
            await page.evaluate(async () => {
                for (let y = 0; y <= document.body.scrollHeight; y += 600) {
                    window.scrollTo({ top: y, behavior: 'instant' });
                    await new Promise((r) => setTimeout(r, 60));
                }
                await Promise.all(Array.from(document.querySelectorAll('img')).map((img) => {
                    if (img.complete) return Promise.resolve();
                    return new Promise((res) => {
                        img.addEventListener('load', res, { once: true });
                        img.addEventListener('error', res, { once: true });
                        setTimeout(res, 3000);
                    });
                }));
                window.scrollTo({ top: 0, behavior: 'instant' });
            });
            await page.waitForTimeout(200);

            const metrics = await page.evaluate(() => {
                const docWidth = document.documentElement.scrollWidth;
                const winWidth = window.innerWidth;
                const brokenImgs = Array.from(document.querySelectorAll('img'))
                    .filter((img) => !img.complete || img.naturalWidth === 0)
                    .map((img) => img.getAttribute('src'));
                return { docWidth, winWidth, brokenImgs };
            });

            assert(
                metrics.docWidth <= metrics.winWidth,
                `Horizontal overflow on ${vp.name}: scrollWidth=${metrics.docWidth} > innerWidth=${metrics.winWidth}`
            );
            assert.strictEqual(
                metrics.brokenImgs.length,
                0,
                `Broken images on ${vp.name}: ${JSON.stringify(metrics.brokenImgs)}`
            );
            ok(`Viewport ${vp.name} (${vp.width}x${vp.height}): 0 horizontal overflow, all images loaded cleanly`);

            if (vp.name === 'laptop-1366') {
                await page.screenshot({ path: path.join(ARTIFACT_DIR, 'corp_desktop_hero.png'), fullPage: false });
                await page.locator('#services').scrollIntoViewIfNeeded();
                await page.waitForTimeout(200);
                await page.screenshot({ path: path.join(ARTIFACT_DIR, 'corp_desktop_services.png'), fullPage: false });
                await page.locator('#infrastructure').scrollIntoViewIfNeeded();
                await page.waitForTimeout(200);
                await page.screenshot({ path: path.join(ARTIFACT_DIR, 'corp_desktop_infrastructure.png'), fullPage: false });
                await page.locator('#coverage').scrollIntoViewIfNeeded();
                await page.waitForTimeout(200);
                await page.screenshot({ path: path.join(ARTIFACT_DIR, 'corp_desktop_coverage.png'), fullPage: false });
                await page.locator('#contact').scrollIntoViewIfNeeded();
                await page.waitForTimeout(200);
                await page.screenshot({ path: path.join(ARTIFACT_DIR, 'corp_desktop_contact_footer.png'), fullPage: false });
            }

            if (vp.name === 'mobile-375') {
                await page.evaluate(() => window.scrollTo(0, 0));
                await page.waitForTimeout(150);
                await page.screenshot({ path: path.join(ARTIFACT_DIR, 'corp_mobile_hero.png'), fullPage: false });

                // Test mobile drawer open/close
                await page.click('#mtBurgerBtn');
                await page.waitForTimeout(200);
                const expanded = await page.getAttribute('#mtBurgerBtn', 'aria-expanded');
                assert.strictEqual(expanded, 'true', 'Mobile burger button must set aria-expanded="true"');
                await page.screenshot({ path: path.join(ARTIFACT_DIR, 'corp_mobile_menu.png'), fullPage: false });
                await page.keyboard.press('Escape');
                await page.waitForTimeout(150);
                const expandedAfterEsc = await page.getAttribute('#mtBurgerBtn', 'aria-expanded');
                assert.strictEqual(expandedAfterEsc, 'false', 'Escape key must close mobile drawer');
                ok('Mobile navigation drawer open, accessibility state, and Escape close verified');

                // Test live coverage search & click-to-populate
                await page.fill('#mtAreaSearch', 'Kalisalak');
                const visibleAreas = await page.evaluate(() => {
                    return Array.from(document.querySelectorAll('[data-area-name]'))
                        .filter((el) => el.style.display !== 'none').length;
                });
                assert(visibleAreas >= 1 && visibleAreas <= 3, `Expected filtered coverage results for Kalisalak, got ${visibleAreas}`);
                await page.click('[data-area-label="Kalisalak"]');
                const populatedLoc = await page.inputValue('#mtCoverageLocation');
                assert.strictEqual(populatedLoc, 'Kalisalak');
                ok('Interactive Coverage Area live search & click-to-populate verified');
            }
        }

        assert.strictEqual(consoleErrors.length, 0, `Console errors detected: ${JSON.stringify(consoleErrors)}`);
        assert.strictEqual(failedLocalResponses.length, 0, `Failed local HTTP responses: ${JSON.stringify(failedLocalResponses)}`);
        ok('Zero browser console errors and zero failed local asset responses across all viewports');
    } finally {
        await browser.close();
        await new Promise((resolve) => server.close(resolve));
    }

    console.log(`\n🎉 ALL ${checks} CORPORATE WEBSITE QUALITY, SEO, AND RESPONSIVE CHECKS PASSED!\n`);
}

run()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('\n❌ CORPORATE WEBSITE QA FAILED:', err);
        process.exit(1);
    });
