const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const ejs = require('ejs');
const seo = require('../../config/seoLanding');
const { buildCorporateSiteContext } = require('../../config/corporateWebsite');

const areas = [
    { name: 'Kalisalak' }, { name: 'Kaliwedi Legok' }, { name: 'CurugBunglon' }, { name: 'Kalisalak' }, { name: '' }
];
const packages = [
    { id: 1, name: 'Paket A', price: 100000, speed: '10 Mbps' },
    { id: 2, name: 'Paket A', price: 100000, speed: '10 Mbps' },
    { id: 3, name: 'Paket B', price: 150000, speed: '20 Mbps' }
];
const site = buildCorporateSiteContext({
    webSettings: { contact_wa: '085161110211', contact_address: 'Kalisalak, Kebasen, Banyumas' },
    packages, coverageAreas: [], baseUrl: 'https://example.net'
});

test('slugify menormalkan nama wilayah', () => {
    assert.strictEqual(seo.slugify('Kaliwedi Legok'), 'kaliwedi-legok');
    assert.strictEqual(seo.slugify('Curug & Lor'), 'curug-dan-lor');
});

test('listRegions: wilayah tetap + desa tanpa duplikat/kosong', () => {
    const r = seo.listRegions(areas);
    const slugs = r.map((x) => x.slug);
    ['purwokerto', 'kalisalak', 'banyumas', 'kebasen'].forEach((k) => assert.ok(slugs.includes(k), 'hilang: ' + k));
    assert.strictEqual(slugs.filter((s) => s === 'kalisalak').length, 1);
    assert.ok(slugs.includes('kaliwedi-legok'));
    assert.strictEqual(slugs.length, new Set(slugs).size);
});

test('findRegion tidak menemukan slug asing', () => {
    assert.strictEqual(seo.findRegion(areas, 'tidak-ada'), null);
    assert.ok(seo.findRegion(areas, 'KEBASEN'));
});

test('forceHttpsForPublicHost', () => {
    assert.strictEqual(seo.forceHttpsForPublicHost('http://mediatechdigital.net/'), 'https://mediatechdigital.net');
    assert.strictEqual(seo.forceHttpsForPublicHost('http://localhost:8855'), 'http://localhost:8855');
    assert.strictEqual(seo.forceHttpsForPublicHost('http://192.168.1.5:8855'), 'http://192.168.1.5:8855');
});

test('buildAreaPage: judul, harga minimum, paket unik, JSON-LD valid', () => {
    const regions = seo.listRegions(areas);
    const region = seo.findRegion(areas, 'kebasen');
    const page = seo.buildAreaPage({ region, site, regions, baseUrl: 'https://example.net' });
    assert.match(page.title, /Pasang WiFi Kebasen/);
    assert.match(page.description, /Rp100\.000/);
    assert.strictEqual(page.packages.length, 2);
    assert.strictEqual(page.canonicalUrl, 'https://example.net/pasang-wifi-kebasen');
    const json = JSON.stringify(page.jsonLd);
    assert.doesNotThrow(() => JSON.parse(json));
    const types = page.jsonLd['@graph'].map((n) => n['@type']);
    assert.deepStrictEqual(types, ['LocalBusiness', 'Service', 'WebPage', 'FAQPage', 'BreadcrumbList']);
});

test('sitemapPaths memuat hub dan semua wilayah', () => {
    const paths = seo.sitemapPaths(seo.listRegions(areas)).map((p) => p.path);
    assert.ok(paths.includes('/area-layanan'));
    assert.ok(paths.includes('/pasang-wifi-banyumas'));
    assert.ok(paths.includes('/pasang-wifi-kaliwedi-legok'));
});

test('template halaman area ter-render dengan konten SEO & XSS aman', async () => {
    const evil = [{ name: '<script>alert(1)</script>' }];
    const regions = seo.listRegions(evil);
    const region = regions[regions.length - 1];
    const page = seo.buildAreaPage({ region, site, regions, baseUrl: 'https://example.net' });
    const html = await ejs.renderFile(path.join(__dirname, '../../views/public/seo-area.ejs'), {
        corporateSite: site, page, prefix: seo.PAGE_PREFIX, hubPath: seo.HUB_PATH
    });
    assert.match(html, /<link rel="canonical" href="https:\/\/example\.net\/pasang-wifi-/);
    assert.match(html, /<h1 class="mt-h1">Pasang WiFi /);
    assert.ok(!html.includes('<script>alert(1)</script>'));
    const ld = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1];
    assert.doesNotThrow(() => JSON.parse(ld));
});

test('beranda corporate-official ter-render penuh (tanpa require di template)', async () => {
    const regions = seo.listRegions(areas);
    const homeJsonLd = seo.buildHomeJsonLd({ site, baseUrl: 'https://example.net', regions });
    const data = {
        voucherCatalog: null, title: site.meta.title, webSettings: {}, packages, products: [],
        corporateSite: site, customerApk: { available: false }, coverageAreas: site.coverageAreas
    };
    for (const d of [{ ...data, homeJsonLd }, data]) {
        const html = await ejs.renderFile(path.join(__dirname, '../../views/public/themes/corporate-official.ejs'), d);
        const ld = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1];
        assert.doesNotThrow(() => JSON.parse(ld));
    }
});

test('semua kombinasi layanan x area utama ter-render, unik, dan JSON-LD valid', async () => {
    const seen = new Set();
    for (const service of seo.SERVICES) {
        for (const area of seo.KEY_AREAS) {
            const page = seo.buildServicePage({ service, area, site, baseUrl: 'https://example.net' });
            assert.ok(!seen.has(page.canonicalUrl), 'URL duplikat ' + page.canonicalUrl);
            seen.add(page.canonicalUrl);
            assert.ok(page.title.includes(area.name));
            assert.ok(page.title.length <= 110, 'judul terlalu panjang: ' + page.title);
            assert.ok(page.description.length <= 200, 'deskripsi terlalu panjang');
            const html = await ejs.renderFile(path.join(__dirname, '../../views/public/seo-area.ejs'), {
                corporateSite: site, page, prefix: seo.PAGE_PREFIX, hubPath: seo.HUB_PATH
            });
            const ld = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1];
            assert.doesNotThrow(() => JSON.parse(ld));
            assert.match(html, /<h1 class="mt-h1">/);
        }
    }
    assert.strictEqual(seen.size, seo.SERVICES.length * seo.KEY_AREAS.length);
});

test('halaman layanan hanya menampilkan paket untuk layanan internet', () => {
    const isp = seo.buildServicePage({ service: seo.findService('internet-fiber-optik'), area: seo.findKeyArea('purwokerto'), site, baseUrl: 'https://example.net' });
    const web = seo.buildServicePage({ service: seo.findService('jasa-pembuatan-website'), area: seo.findKeyArea('purwokerto'), site, baseUrl: 'https://example.net' });
    assert.ok(isp.packages.length > 0);
    assert.strictEqual(web.packages.length, 0);
});

test('wilayah pasang-wifi mencakup semua area utama (tautan silang tidak 404)', () => {
    const slugs = seo.listRegions([]).map((r) => r.slug);
    seo.KEY_AREAS.forEach((a) => assert.ok(slugs.includes(a.slug), 'hilang: ' + a.slug));
});

test('sitemap memuat halaman layanan x area', () => {
    const paths = seo.sitemapPaths(seo.listRegions([])).map((p) => p.path);
    assert.ok(paths.includes('/jasa-fiber-optik-purwokerto'));
    assert.ok(paths.includes('/voucher-wifi-hotspot-kalisalak'));
});

test('pola route Express untuk prefix-:area cocok', async () => {
    const http = require('http');
    const express = require('express');
    const app = express();
    seo.SERVICES.forEach((sv) => app.get(`/${sv.prefix}-:area`, (req, res) => res.send(req.params.area)));
    app.get('/pasang-wifi-:slug', (req, res) => res.send(req.params.slug));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const get = (u) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path: u, agent: false }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve(body));
        }).on('error', reject);
    });
    try {
        assert.strictEqual(await get('/jasa-fiber-optik-purwokerto'), 'purwokerto');
        assert.strictEqual(await get('/internet-desa-kaliwedi-legok'), 'kaliwedi-legok');
        assert.strictEqual(await get('/pasang-wifi-kebasen'), 'kebasen');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});
