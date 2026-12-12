/**
 * SEO lokal: halaman area layanan ("Pasang WiFi <wilayah>") dan data terstruktur.
 * Murni fungsi tanpa akses database/jaringan supaya mudah diuji.
 * Data wilayah desa diambil dari tabel coverage_areas (lewat buildCorporateSiteContext).
 */

const PAGE_PREFIX = '/pasang-wifi-';
const HUB_PATH = '/area-layanan';

// Wilayah tetap (kabupaten & kecamatan basis operasional). Desa ditambah dari coverage_areas.
const FIXED_REGIONS = [
    {
        slug: 'banyumas',
        type: 'kabupaten',
        name: 'Banyumas',
        place: 'Kabupaten Banyumas, Jawa Tengah',
        intro: 'MediaTech Digital adalah penyedia internet fiber optik berbasis di Kebasen, Kabupaten Banyumas. Kami melayani pemasangan WiFi rumah, warung, dan kantor kecil dengan jaringan fiber sendiri, perangkat modem/ONT terpasang oleh teknisi, dan dukungan pelanggan lewat WhatsApp.',
        nearby: ['Kebasen', 'Purwokerto', 'Banyumas']
    },
    {
        slug: 'kebasen',
        type: 'kecamatan',
        name: 'Kebasen',
        place: 'Kecamatan Kebasen, Kabupaten Banyumas',
        intro: 'Kebasen adalah basis operasional MediaTech Digital. Jaringan fiber optik kami sudah menjangkau banyak dusun dan desa di Kecamatan Kebasen sehingga pemasangan WiFi baru bisa dilakukan lebih cepat dan dengan sinyal yang stabil.',
        nearby: ['Banyumas']
    }
];

function slugify(text) {
    return String(text || '')
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/&/g, ' dan ')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
}

function formatRupiah(n) {
    return 'Rp' + Number(n || 0).toLocaleString('id-ID');
}

// Paket publik tanpa duplikat (nama+harga+kecepatan yang sama).
function uniquePackages(list) {
    const seen = new Set();
    const out = [];
    (Array.isArray(list) ? list : []).forEach((p) => {
        const key = `${String(p.name || '').toLowerCase()}|${p.price}|${p.speedLabel}`;
        if (!p.name || seen.has(key)) return;
        seen.add(key);
        out.push(p);
    });
    return out;
}

function listRegions(coverageAreas) {
    const regions = FIXED_REGIONS.map((r) => ({ ...r }));
    const taken = new Set(regions.map((r) => r.slug));
    (Array.isArray(coverageAreas) ? coverageAreas : []).forEach((area) => {
        const name = String(area.name || '').trim();
        const slug = slugify(name);
        if (!name || !slug || taken.has(slug)) return;
        taken.add(slug);
        regions.push({
            slug,
            type: 'desa',
            name,
            place: `${name} dan sekitarnya`,
            intro: `MediaTech Digital melayani pemasangan internet fiber optik untuk rumah dan usaha di ${name} dan sekitarnya. Pemasangan dilakukan oleh teknisi kami, lengkap dengan modem/ONT, dan Anda bisa cek ketersediaan jaringan di lokasi Anda terlebih dulu lewat WhatsApp tanpa biaya.`,
            nearby: []
        });
    });
    return regions;
}

function findRegion(coverageAreas, slug) {
    const key = String(slug || '').toLowerCase();
    return listRegions(coverageAreas).find((r) => r.slug === key) || null;
}

function pageUrl(baseUrl, slug) {
    return `${baseUrl}${PAGE_PREFIX}${slug}`;
}

function buildFaq(region, minPrice) {
    const where = region.name;
    return [
        {
            q: `Berapa biaya pasang WiFi di ${where}?`,
            a: minPrice
                ? `Paket internet rumahan MediaTech Digital mulai dari ${formatRupiah(minPrice)} per bulan. Rincian biaya pemasangan dan paket terbaru bisa ditanyakan langsung lewat WhatsApp sesuai lokasi Anda.`
                : `Biaya mengikuti paket yang dipilih. Hubungi kami lewat WhatsApp untuk rincian paket dan biaya pemasangan terbaru sesuai lokasi Anda.`
        },
        {
            q: `Apakah jaringan MediaTech Digital sudah sampai ke lokasi saya di ${where}?`,
            a: 'Cara paling cepat adalah mengirim lokasi rumah Anda lewat WhatsApp. Tim kami akan memeriksa jangkauan jaringan fiber optik terdekat dan menginformasikan ketersediaannya.'
        },
        {
            q: 'Berapa lama proses pemasangan?',
            a: 'Setelah pendaftaran dan survei lokasi disetujui, pemasangan umumnya dijadwalkan oleh teknisi kami. Lama pengerjaan bergantung pada jarak ke jaringan terdekat dan kondisi lapangan.'
        },
        {
            q: 'Bagaimana cara membayar tagihan bulanan?',
            a: 'Tagihan dapat dibayar lewat metode pembayaran digital yang tersedia di portal pelanggan serta notifikasi WhatsApp, sehingga tidak perlu datang ke kantor.'
        },
        {
            q: 'Bagaimana jika ada gangguan?',
            a: 'Laporkan gangguan lewat WhatsApp. Teknisi kami memantau jaringan dan akan menindaklanjuti laporan Anda.'
        }
    ];
}

/**
 * Data lengkap satu halaman area.
 * site = hasil buildCorporateSiteContext; baseUrl harus https untuk domain publik.
 */
function buildAreaPage({ region, site, regions, baseUrl }) {
    const packages = uniquePackages(site.ispPackages);
    const prices = packages.map((p) => p.price).filter((n) => n > 0);
    const minPrice = prices.length ? Math.min(...prices) : 0;
    const brand = site.brand.name;
    const url = pageUrl(baseUrl, region.slug);

    const where = region.type === 'desa' ? region.name : region.name;
    const title = `Pasang WiFi ${where} — Internet Fiber Optik Cepat | ${brand}`;
    const description = minPrice
        ? `Pasang WiFi di ${where} dengan internet fiber optik ${brand}. Paket mulai ${formatRupiah(minPrice)}/bulan, dipasang teknisi, cek ketersediaan gratis lewat WhatsApp.`
        : `Pasang WiFi di ${where} dengan internet fiber optik ${brand}. Dipasang teknisi, cek ketersediaan jaringan gratis lewat WhatsApp.`;

    const otherAreas = regions.filter((r) => r.slug !== region.slug && r.type === 'desa').slice(0, 12);
    const faq = buildFaq(region, minPrice);

    const waText = `Halo ${brand}, saya ingin pasang WiFi di ${region.name}. Mohon info ketersediaan jaringan dan paketnya.`;
    const waUrl = site.contact.hasWhatsapp ? site.buildWaLink(waText) : '#contact';

    return {
        region,
        title,
        description,
        canonicalUrl: url,
        ogImageUrl: site.meta.ogImageUrl,
        keywords: [
            `pasang wifi ${where}`, `internet fiber ${where}`, `wifi rumah ${where}`,
            `langganan internet ${where}`, `provider internet ${where}`, 'pasang wifi banyumas'
        ].join(', '),
        h1: `Pasang WiFi ${where}`,
        lead: region.intro,
        minPriceLabel: minPrice ? formatRupiah(minPrice) : '',
        packages,
        faq,
        waUrl,
        otherAreas,
        coverageCount: regions.filter((r) => r.type === 'desa').length,
        breadcrumbs: [
            { name: 'Beranda', url: `${baseUrl}/` },
            { name: 'Area Layanan', url: `${baseUrl}${HUB_PATH}` },
            { name: `Pasang WiFi ${where}`, url }
        ],
        jsonLd: buildAreaJsonLd({ region, site, packages, faq, baseUrl, url, description, title })
    };
}

function absoluteUrl(baseUrl, maybePath) {
    const v = String(maybePath || '');
    if (!v) return '';
    if (/^https?:\/\//i.test(v)) return v;
    return `${baseUrl}${v.startsWith('/') ? '' : '/'}${v}`;
}

// Bisnis lokal (dipakai juga di beranda). areaServed berisi wilayah yang benar-benar dilayani.
function buildLocalBusinessJsonLd({ site, baseUrl, regions }) {
    const areaServed = [
        { '@type': 'AdministrativeArea', name: 'Kabupaten Banyumas' },
        { '@type': 'AdministrativeArea', name: 'Kecamatan Kebasen' },
        ...(Array.isArray(regions) ? regions.filter((r) => r.type === 'desa').map((r) => ({ '@type': 'Place', name: r.name })) : [])
    ];
    return {
        '@type': 'LocalBusiness',
        '@id': `${baseUrl}/#business`,
        name: site.brand.name,
        description: site.meta.description,
        url: `${baseUrl}/`,
        logo: absoluteUrl(baseUrl, site.brand.logoMark),
        image: site.meta.ogImageUrl,
        ...(site.contact.hasEmail ? { email: site.contact.email } : {}),
        ...(site.contact.hasPhone ? { telephone: site.contact.phoneDisplay } : {}),
        ...(site.contact.hasAddress ? {
            address: {
                '@type': 'PostalAddress',
                streetAddress: site.contact.address,
                addressRegion: 'Jawa Tengah',
                addressCountry: 'ID'
            }
        } : {}),
        areaServed,
        knowsAbout: ['Internet fiber optik', 'Pemasangan WiFi', 'Jaringan FTTH']
    };
}

function buildAreaJsonLd({ region, site, packages, faq, baseUrl, url, description, title }) {
    const graph = [
        buildLocalBusinessJsonLd({ site, baseUrl, regions: [] }),
        {
            '@type': 'Service',
            '@id': `${url}#service`,
            name: `Pasang WiFi ${region.name}`,
            serviceType: 'Layanan internet fiber optik',
            description,
            provider: { '@id': `${baseUrl}/#business` },
            areaServed: { '@type': region.type === 'desa' ? 'Place' : 'AdministrativeArea', name: region.place },
            ...(packages.length ? {
                hasOfferCatalog: {
                    '@type': 'OfferCatalog',
                    name: 'Paket internet bulanan',
                    itemListElement: packages.map((p) => ({
                        '@type': 'Offer',
                        name: `${p.name} (${p.speedLabel})`,
                        price: String(p.price),
                        priceCurrency: 'IDR'
                    }))
                }
            } : {})
        },
        {
            '@type': 'WebPage',
            '@id': url,
            url,
            name: title,
            inLanguage: 'id-ID',
            about: { '@id': `${url}#service` }
        },
        {
            '@type': 'FAQPage',
            mainEntity: faq.map((f) => ({
                '@type': 'Question',
                name: f.q,
                acceptedAnswer: { '@type': 'Answer', text: f.a }
            }))
        },
        {
            '@type': 'BreadcrumbList',
            itemListElement: [
                { '@type': 'ListItem', position: 1, name: 'Beranda', item: `${baseUrl}/` },
                { '@type': 'ListItem', position: 2, name: 'Area Layanan', item: `${baseUrl}${HUB_PATH}` },
                { '@type': 'ListItem', position: 3, name: `Pasang WiFi ${region.name}`, item: url }
            ]
        }
    ];
    return { '@context': 'https://schema.org', '@graph': graph };
}

function buildHomeJsonLd({ site, baseUrl, regions }) {
    return {
        '@context': 'https://schema.org',
        '@graph': [
            buildLocalBusinessJsonLd({ site, baseUrl, regions }),
            {
                '@type': 'WebSite',
                '@id': `${baseUrl}/#website`,
                url: `${baseUrl}/`,
                name: site.brand.name,
                inLanguage: 'id-ID',
                publisher: { '@id': `${baseUrl}/#business` }
            }
        ]
    };
}

function sitemapPaths(regions) {
    return [
        { path: HUB_PATH, priority: '0.8', changefreq: 'weekly' },
        ...regions.map((r) => ({
            path: `${PAGE_PREFIX}${r.slug}`,
            priority: r.type === 'desa' ? '0.7' : '0.9',
            changefreq: 'weekly'
        }))
    ];
}

// Pastikan domain publik memakai https (proxy sering meneruskan http ke aplikasi).
function forceHttpsForPublicHost(url) {
    const raw = String(url || '').trim().replace(/\/$/, '');
    if (!/^http:\/\//i.test(raw)) return raw;
    const host = raw.replace(/^http:\/\//i, '').split('/')[0].split(':')[0];
    const isLocal = host === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.endsWith('.local') || host.endsWith('.localhost');
    return isLocal ? raw : raw.replace(/^http:/i, 'https:');
}

module.exports = {
    PAGE_PREFIX,
    HUB_PATH,
    slugify,
    uniquePackages,
    listRegions,
    findRegion,
    pageUrl,
    buildAreaPage,
    buildHomeJsonLd,
    sitemapPaths,
    forceHttpsForPublicHost
};
