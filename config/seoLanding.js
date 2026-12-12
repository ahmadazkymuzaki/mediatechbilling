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
        slug: 'purwokerto',
        type: 'kota',
        name: 'Purwokerto',
        place: 'Purwokerto dan sekitarnya, Kabupaten Banyumas',
        intro: 'MediaTech Digital melayani pemasangan WiFi fiber optik untuk rumah dan usaha di Purwokerto dan sekitarnya. Kirim lokasi Anda lewat WhatsApp dan tim kami akan memeriksa ketersediaan jaringan terdekat sebelum pemasangan dijadwalkan.',
        nearby: ['Banyumas', 'Kebasen']
    },
    {
        slug: 'kalisalak',
        type: 'desa',
        name: 'Kalisalak',
        place: 'Desa Kalisalak, Kecamatan Kebasen, Kabupaten Banyumas',
        intro: 'Kalisalak adalah desa tempat kantor MediaTech Digital berada. Pelanggan di Kalisalak dan sekitarnya dapat dilayani dengan cepat karena jalur fiber optik kami dekat, dan teknisi bisa datang langsung untuk pemasangan maupun penanganan gangguan.',
        nearby: ['Kebasen']
    },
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


// Area utama untuk halaman layanan (layanan x area). Tambah/ubah area di sini saja.
const KEY_AREAS = [
    { slug: 'purwokerto', name: 'Purwokerto', place: 'Purwokerto dan sekitarnya, Kabupaten Banyumas' },
    { slug: 'banyumas', name: 'Banyumas', place: 'Kabupaten Banyumas, Jawa Tengah' },
    { slug: 'kebasen', name: 'Kebasen', place: 'Kecamatan Kebasen, Kabupaten Banyumas' },
    { slug: 'kalisalak', name: 'Kalisalak', place: 'Desa Kalisalak, Kecamatan Kebasen, Kabupaten Banyumas' }
];

const STEPS_ISP = [
    ['Cek ketersediaan', 'Kirim lokasi rumah atau usaha Anda lewat WhatsApp atau isi formulir pendaftaran.'],
    ['Survei & persetujuan', 'Tim kami memeriksa jalur fiber terdekat dan menjelaskan paket serta biayanya.'],
    ['Pemasangan oleh teknisi', 'Kabel dan modem/ONT dipasang lalu diuji sampai sinyal stabil.'],
    ['Langsung online', 'Tagihan bulanan dan laporan gangguan bisa diurus lewat WhatsApp dan portal pelanggan.']
];
const STEPS_PROJECT = [
    ['Konsultasi kebutuhan', 'Ceritakan kebutuhan dan lokasi proyek lewat WhatsApp.'],
    ['Survei & rencana', 'Kami survei lapangan lalu menyusun lingkup pekerjaan dan estimasi biaya.'],
    ['Pengerjaan terukur', 'Pekerjaan dilakukan bertahap dengan pengujian di setiap tahap.'],
    ['Serah terima & dukungan', 'Hasil diserahkan dengan dokumentasi, dan kami tetap tersedia untuk tindak lanjut.']
];

// Katalog layanan. Setiap layanan punya isi sendiri (bukan sekadar mengganti nama wilayah).
const SERVICES = [
    {
        id: 'isp', prefix: 'internet-fiber-optik', name: 'Internet Fiber Optik', showPackages: true,
        eyebrow: 'Internet Service Provider', steps: STEPS_ISP, stepsTitle: (a) => `Cara berlangganan internet di ${a}`,
        title: (a, b) => `Internet Fiber Optik ${a} — Provider ISP Rumah & Usaha | ${b}`,
        h1: (a) => `Internet Fiber Optik ${a}`,
        desc: (a, b, price) => `Provider internet fiber optik ${a}: ${b} melayani rumah, UMKM, dan kantor${price ? ', paket mulai ' + price + '/bulan' : ''}. Dipasang teknisi, cek ketersediaan gratis lewat WhatsApp.`,
        lead: (a, b) => `${b} adalah penyedia layanan internet (ISP) berbasis jaringan fiber optik untuk rumah tangga, UMKM, sekolah, dan kantor di ${a}. Koneksi FTTH memberi kecepatan yang stabil untuk belajar daring, bekerja dari rumah, hingga streaming keluarga.`,
        featuresTitle: 'Yang Anda dapatkan',
        features: ['Koneksi FTTH dengan pilihan kapasitas sesuai kebutuhan harian', 'Modem/ONT dan pemasangan oleh teknisi kami', 'Portal pelanggan untuk tagihan, registrasi, dan laporan kendala', 'Layanan pelanggan lewat WhatsApp'],
        faq: (a) => [
            ['Apa bedanya internet fiber optik dengan layanan lain?', 'Fiber optik mengirim data lewat serat kaca sehingga lebih stabil dan tidak mudah terpengaruh cuaca atau gangguan listrik di jalur kabel dibanding jaringan berbasis tembaga.'],
            [`Apakah ${a} sudah terjangkau jaringan?`, 'Kirim lokasi Anda lewat WhatsApp. Kami cek jalur fiber terdekat dan menginformasikan ketersediaannya tanpa biaya.']
        ]
    },
    {
        id: 'desa', prefix: 'internet-desa', name: 'Internet Desa', showPackages: true,
        eyebrow: 'Konektivitas Wilayah', steps: STEPS_ISP, stepsTitle: (a) => `Cara pasang internet di ${a}`,
        title: (a, b) => `Internet Desa ${a} — Konektivitas Wilayah & Rumah | ${b}`,
        h1: (a) => `Internet Desa ${a}`,
        desc: (a, b) => `Internet desa ${a} dari ${b}: akses fiber optik untuk rumah, warung, sekolah, dan fasilitas masyarakat. Cek ketersediaan jaringan gratis lewat WhatsApp.`,
        lead: (a, b) => `${b} mengembangkan akses internet untuk desa dan wilayah, termasuk ${a}. Kami membangun jalur fiber optik sampai ke permukiman agar warga, UMKM, sekolah, dan fasilitas masyarakat bisa terhubung dengan stabil.`,
        featuresTitle: 'Untuk siapa layanan ini',
        features: ['Rumah tangga di desa dan permukiman', 'Warung, UMKM, dan usaha kecil', 'Sekolah, balai desa, dan fasilitas masyarakat', 'Kelompok warga yang ingin menyambung jaringan bersama'],
        faq: (a) => [
            [`Apakah desa saya di ${a} bisa dipasang internet?`, 'Tergantung jarak ke jalur fiber terdekat. Kirim lokasi lewat WhatsApp, kami survei dan sampaikan kemungkinannya.'],
            ['Bagaimana jika banyak warga ingin berlangganan bersamaan?', 'Itu justru mempercepat perluasan jaringan. Hubungi kami untuk mendiskusikan pemasangan kolektif di lingkungan Anda.']
        ]
    },
    {
        id: 'fiber', prefix: 'jasa-fiber-optik', name: 'Jasa Instalasi Fiber Optik', showPackages: false,
        eyebrow: 'Infrastruktur Jaringan', steps: STEPS_PROJECT, stepsTitle: (a) => `Alur pengerjaan proyek di ${a}`,
        title: (a, b) => `Jasa Instalasi Fiber Optik ${a} — Survei, Penarikan & Splicing | ${b}`,
        h1: (a) => `Jasa Instalasi Fiber Optik ${a}`,
        desc: (a, b) => `Jasa instalasi jaringan fiber optik di ${a}: survei rute, penarikan kabel, ODC/ODP, splicing, dan pengukuran redaman oleh tim ${b}.`,
        lead: (a, b) => `${b} mengerjakan pembangunan dan penataan infrastruktur jaringan fiber optik di ${a}: perencanaan rute kabel, instalasi titik distribusi (ODC/ODP), penyambungan inti optik (fusion splicing), sampai pengujian redaman jalur.`,
        featuresTitle: 'Lingkup pekerjaan',
        features: ['Perencanaan dan survei jalur optik', 'Instalasi distribusi FTTH dan antar-gedung', 'Terminasi, splicing, dan pengukuran redaman', 'Pemeliharaan dan perbaikan jalur'],
        faq: (a) => [
            [`Apakah menerima proyek fiber optik di ${a}?`, 'Ya, untuk perumahan, kawasan usaha, kantor, dan jaringan desa. Ceritakan lokasi dan kebutuhan Anda lewat WhatsApp.'],
            ['Bagaimana biaya proyek dihitung?', 'Biaya bergantung pada panjang rute, jumlah titik, dan kondisi lapangan. Kami memberi estimasi setelah survei.']
        ]
    },
    {
        id: 'it', prefix: 'konsultan-it-jaringan', name: 'Konsultan IT & Jaringan', showPackages: false,
        eyebrow: 'IT Consulting & Network', steps: STEPS_PROJECT, stepsTitle: (a) => `Alur konsultasi untuk ${a}`,
        title: (a, b) => `Konsultan IT & Jaringan ${a} — LAN, WAN, WiFi Kantor | ${b}`,
        h1: (a) => `Konsultan IT & Jaringan ${a}`,
        desc: (a, b) => `Konsultan IT dan jaringan di ${a}: audit, desain LAN/WAN/WLAN, konfigurasi router dan switch, serta pendampingan implementasi dari ${b}.`,
        lead: (a, b) => `Kantor, sekolah, dan usaha di ${a} membutuhkan jaringan yang tertata. ${b} membantu merancang jaringan internal (LAN/WAN/WLAN), mengatur pembagian bandwidth, dan menyiapkan perangkat routing dan switching agar operasional TI berjalan lancar.`,
        featuresTitle: 'Yang kami kerjakan',
        features: ['Audit dan perencanaan topologi jaringan', 'Konfigurasi routing, switching, dan manajemen akses', 'Penataan WiFi untuk kantor, sekolah, dan usaha', 'Pendampingan implementasi infrastruktur TI'],
        faq: (a) => [
            [`Apakah melayani kunjungan ke lokasi di ${a}?`, 'Ya. Kami survei langsung ke lokasi untuk memahami kondisi jaringan sebelum memberi rekomendasi.'],
            ['Apakah bisa untuk jaringan yang sudah berjalan?', 'Bisa. Kami dapat mengaudit, merapikan, dan meningkatkan jaringan yang sudah ada tanpa harus membangun ulang.']
        ]
    },
    {
        id: 'web', prefix: 'jasa-pembuatan-website', name: 'Jasa Pembuatan Website', showPackages: false,
        eyebrow: 'Web Development', steps: STEPS_PROJECT, stepsTitle: (a) => `Alur pembuatan website untuk ${a}`,
        title: (a, b) => `Jasa Pembuatan Website ${a} — Website Bisnis & Sistem Web | ${b}`,
        h1: (a) => `Jasa Pembuatan Website ${a}`,
        desc: (a, b) => `Jasa pembuatan website di ${a}: website perusahaan, portal institusi, dan aplikasi berbasis web yang responsif, dikerjakan oleh ${b}.`,
        lead: (a, b) => `${b} membuat website dan sistem berbasis web yang mengikuti proses bisnis dan identitas brand Anda di ${a}: dari website profil usaha, portal informasi institusi, sampai aplikasi operasional.`,
        featuresTitle: 'Yang bisa kami buat',
        features: ['Website perusahaan dan institusi resmi', 'Aplikasi operasional dan sistem informasi berbasis web', 'Tampilan responsif di HP dan komputer', 'Optimasi performa dan dasar SEO'],
        faq: (a) => [
            [`Apakah bisa dibuatkan website untuk usaha di ${a}?`, 'Bisa. Kami mengerjakan website profil usaha, katalog, sampai sistem berbasis web sesuai kebutuhan.'],
            ['Apakah website dibuat agar mudah ditemukan di Google?', 'Kami menyiapkan dasar SEO: struktur halaman, judul, deskripsi, kecepatan, dan data terstruktur.']
        ]
    },
    {
        id: 'media', prefix: 'jasa-media-digital', name: 'Jasa Media Digital', showPackages: false,
        eyebrow: 'Digital Media', steps: STEPS_PROJECT, stepsTitle: (a) => `Alur kerja media digital untuk ${a}`,
        title: (a, b) => `Jasa Media Digital ${a} — Konten & Identitas Visual | ${b}`,
        h1: (a) => `Jasa Media Digital ${a}`,
        desc: (a, b) => `Jasa media digital di ${a}: produksi materi visual, pengelolaan aset publikasi, dan penyelarasan identitas brand bersama ${b}.`,
        lead: (a, b) => `${b} membantu organisasi dan pelaku usaha di ${a} tampil lebih jelas di ranah digital lewat produksi materi visual, pengelolaan aset kreatif, dan publikasi yang terarah.`,
        featuresTitle: 'Layanan yang tersedia',
        features: ['Produksi materi visual dan komunikasi digital', 'Pengelolaan aset publikasi kanal digital', 'Penyelarasan identitas visual brand', 'Konten informasi untuk publik dan pelanggan'],
        faq: (a) => [
            [`Apakah melayani usaha dan instansi di ${a}?`, 'Ya. Ceritakan kebutuhan dan kanal yang Anda gunakan, kami sarankan lingkup yang sesuai.'],
            ['Apakah bisa digabung dengan pembuatan website?', 'Bisa. Aset visual dan website dibuat selaras supaya identitas brand konsisten.']
        ]
    },
    {
        id: 'voucher', prefix: 'voucher-wifi-hotspot', name: 'Voucher WiFi Hotspot', showPackages: false,
        eyebrow: 'Hotspot Voucher', steps: [
            ['Pilih paket voucher', 'Buka halaman voucher dan pilih durasi atau kuota yang sesuai.'],
            ['Bayar online', 'Selesaikan pembayaran lewat metode yang tersedia.'],
            ['Terima kode voucher', 'Kode voucher dikirim setelah pembayaran terkonfirmasi.'],
            ['Login ke hotspot', 'Masukkan kode di halaman login WiFi hotspot dan mulai berselancar.']
        ], stepsTitle: (a) => `Cara beli voucher WiFi di ${a}`,
        title: (a, b) => `Voucher WiFi Hotspot ${a} — Beli Online | ${b}`,
        h1: (a) => `Voucher WiFi Hotspot ${a}`,
        desc: (a, b) => `Beli voucher WiFi hotspot ${a} secara online dari ${b}. Pilih paket, bayar, dan terima kode voucher tanpa perlu datang ke lokasi.`,
        lead: (a, b) => `Tidak berlangganan bulanan? ${b} menyediakan voucher WiFi hotspot yang bisa dibeli online untuk pengguna di ${a}. Pilih paket, bayar, lalu gunakan kode voucher di jaringan hotspot kami.`,
        featuresTitle: 'Kenapa pakai voucher',
        features: ['Tanpa langganan bulanan', 'Beli online kapan saja', 'Pilihan paket sesuai kebutuhan', 'Kode dikirim setelah pembayaran terkonfirmasi'],
        ctaHref: '/voucher', ctaLabel: 'Beli Voucher Sekarang',
        faq: (a) => [
            [`Apakah voucher bisa dipakai di ${a}?`, 'Voucher berlaku di titik jaringan hotspot MediaTech Digital. Tanyakan lokasi hotspot terdekat lewat WhatsApp.'],
            ['Apa yang terjadi jika voucher tidak diterima?', 'Hubungi kami lewat WhatsApp dengan bukti pembayaran, tim kami akan membantu memeriksanya.']
        ]
    }
];

function findService(prefix) {
    return SERVICES.find((x) => x.prefix === prefix) || null;
}
function findKeyArea(slug) {
    const k = String(slug || '').toLowerCase();
    return KEY_AREAS.find((a) => a.slug === k) || null;
}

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
        kind: 'wifi',
        waLabel: 'Cek Ketersediaan via WhatsApp',
        eyebrow: 'Internet Fiber Optik',
        packagesTitle: `Paket internet untuk ${where}`,
        stepsTitle: `Cara pasang WiFi di ${where}`,
        steps: STEPS_ISP.map(([t, d]) => ({ t, d })),
        features: [],
        brandTitle: `Tentang ${brand}`,
        brandText: `${brand} adalah perusahaan teknologi berbasis di Kebasen, Banyumas, yang menyediakan internet fiber optik, pembangunan infrastruktur jaringan, konsultasi TI, pengembangan web, dan media digital. Setiap pekerjaan dimulai dari survei kebutuhan nyata dan disampaikan dengan lingkup yang jelas.`,
        ctaHref: '',
        ctaLabel: '',
        related: (findKeyArea(region.slug) ? buildRelated({ service: null, area: findKeyArea(region.slug), baseUrl }) : []),
        coverageCount: regions.filter((r) => r.type === 'desa').length,
        breadcrumbs: [
            { name: 'Beranda', url: `${baseUrl}/` },
            { name: 'Area Layanan', url: `${baseUrl}${HUB_PATH}` },
            { name: `Pasang WiFi ${where}`, url }
        ],
        jsonLd: buildAreaJsonLd({ region, site, packages, faq, baseUrl, url, description, title })
    };
}


function servicePageUrl(baseUrl, prefix, slug) {
    return `${baseUrl}/${prefix}-${slug}`;
}

// Tautan silang: layanan lain di area yang sama, dan layanan ini di area lain.
function buildRelated({ service, area, baseUrl }) {
    const sameArea = [
        { label: `Pasang WiFi ${area.name}`, url: `${baseUrl}${PAGE_PREFIX}${area.slug}` },
        ...SERVICES.filter((x) => !service || x.id !== service.id).map((x) => ({ label: `${x.name} ${area.name}`, url: servicePageUrl(baseUrl, x.prefix, area.slug) }))
    ];
    const sameService = service
        ? KEY_AREAS.filter((a) => a.slug !== area.slug).map((a) => ({ label: `${service.name} ${a.name}`, url: servicePageUrl(baseUrl, service.prefix, a.slug) }))
        : KEY_AREAS.filter((a) => a.slug !== area.slug).map((a) => ({ label: `Pasang WiFi ${a.name}`, url: `${baseUrl}${PAGE_PREFIX}${a.slug}` }));
    return [
        { title: `Layanan lain di ${area.name}`, links: sameArea },
        { title: service ? `${service.name} di area lain` : 'Pasang WiFi di area lain', links: sameService }
    ];
}

function buildServicePage({ service, area, site, baseUrl }) {
    const brand = site.brand.name;
    const packages = service.showPackages ? uniquePackages(site.ispPackages) : [];
    const prices = packages.map((p) => p.price).filter((n) => n > 0);
    const minPrice = prices.length ? Math.min(...prices) : 0;
    const url = servicePageUrl(baseUrl, service.prefix, area.slug);
    const title = service.title(area.name, brand);
    const description = service.desc(area.name, brand, minPrice ? formatRupiah(minPrice) : '');
    const faq = [
        ...service.faq(area.name).map(([q, a]) => ({ q, a })),
        {
            q: `Bagaimana menghubungi ${brand} untuk ${service.name.toLowerCase()} di ${area.name}?`,
            a: `Hubungi kami lewat WhatsApp. Tim ${brand} akan menanggapi kebutuhan Anda di ${area.place}.`
        }
    ];
    const waText = `Halo ${brand}, saya ingin bertanya tentang ${service.name} di ${area.name}.`;
    const waUrl = site.contact.hasWhatsapp ? site.buildWaLink(waText) : '#contact';
    const region = { name: area.name, type: 'area', place: area.place };

    return {
        region,
        kind: 'service',
        eyebrow: service.eyebrow,
        title,
        description,
        canonicalUrl: url,
        ogImageUrl: site.meta.ogImageUrl,
        keywords: [
            `${service.name.toLowerCase()} ${area.name.toLowerCase()}`,
            `${service.prefix.replace(/-/g, ' ')} ${area.name.toLowerCase()}`,
            `${brand.toLowerCase()} ${area.name.toLowerCase()}`,
            `${service.prefix.replace(/-/g, ' ')} banyumas`
        ].join(', '),
        h1: service.h1(area.name),
        lead: service.lead(area.name, brand),
        minPriceLabel: minPrice ? formatRupiah(minPrice) : '',
        packages,
        packagesTitle: `Paket internet untuk ${area.name}`,
        featuresTitle: service.featuresTitle,
        features: service.features,
        stepsTitle: service.stepsTitle(area.name),
        steps: service.steps.map(([t, d]) => ({ t, d })),
        brandTitle: `Tentang ${brand}`,
        brandText: `${brand} adalah perusahaan teknologi berbasis di Kebasen, Banyumas, yang menyediakan internet fiber optik, pembangunan infrastruktur jaringan, konsultasi TI, pengembangan web, dan media digital. Setiap pekerjaan dimulai dari survei kebutuhan nyata dan disampaikan dengan lingkup yang jelas.`,
        faq,
        waUrl,
        waLabel: service.showPackages ? 'Cek Ketersediaan via WhatsApp' : 'Konsultasi via WhatsApp',
        ctaHref: service.ctaHref || (service.showPackages ? '' : HUB_PATH),
        ctaLabel: service.ctaLabel || (service.showPackages ? '' : 'Lihat Semua Layanan'),
        otherAreas: [],
        related: buildRelated({ service, area, baseUrl }),
        breadcrumbs: [
            { name: 'Beranda', url: `${baseUrl}/` },
            { name: 'Area Layanan', url: `${baseUrl}${HUB_PATH}` },
            { name: `${service.name} ${area.name}`, url }
        ],
        jsonLd: buildAreaJsonLd({
            region, site, packages, faq, baseUrl, url, description, title,
            serviceName: `${service.name} ${area.name}`, serviceType: service.name
        })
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
        { '@type': 'City', name: 'Purwokerto' },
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

function buildAreaJsonLd({ region, site, packages, faq, baseUrl, url, description, title, serviceName, serviceType }) {
    const graph = [
        buildLocalBusinessJsonLd({ site, baseUrl, regions: [] }),
        {
            '@type': 'Service',
            '@id': `${url}#service`,
            name: serviceName || `Pasang WiFi ${region.name}`,
            serviceType: serviceType || 'Layanan internet fiber optik',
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
                { '@type': 'ListItem', position: 3, name: serviceName || `Pasang WiFi ${region.name}`, item: url }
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
    const servicePaths = [];
    SERVICES.forEach((sv) => KEY_AREAS.forEach((a) => {
        servicePaths.push({ path: `/${sv.prefix}-${a.slug}`, priority: '0.8', changefreq: 'weekly' });
    }));
    return [
        { path: HUB_PATH, priority: '0.8', changefreq: 'weekly' },
        ...servicePaths,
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
    buildServicePage,
    SERVICES,
    KEY_AREAS,
    findService,
    findKeyArea,
    servicePageUrl,
    buildHomeJsonLd,
    sitemapPaths,
    forceHttpsForPublicHost
};
