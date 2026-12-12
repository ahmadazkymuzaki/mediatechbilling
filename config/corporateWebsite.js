/**
 * Centralized Corporate Website Configuration — MediaTech Digital
 *
 * Seluruh konten statis, identitas brand, struktur layanan, dan fallback placeholder
 * dikelola di satu tempat ini dan digabungkan secara dinamis dengan data terverifikasi
 * dari database (`web_settings`, `packages`, `coverage_areas`) serta `settings.json`.
 *
 * Prinsip ketat:
 * - Tidak mengarang klaim statistik, tahun berdiri, jumlah pelanggan, SLA/uptime, atau testimoni.
 * - Jika data kontak/sosial media belum tersedia, gunakan placeholder eksplisit atau sembunyikan elemen opsional.
 */

function normalizeWhatsappNumber(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.startsWith('0')) return '62' + digits.slice(1);
    if (digits.startsWith('62')) return digits;
    if (digits.startsWith('8')) return '62' + digits;
    return digits;
}

function formatPhoneHuman(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.startsWith('62')) {
        const local = digits.slice(2);
        return '+62 ' + local.replace(/^(\d{3})(\d{4})(\d+)$/, '$1-$2-$3');
    }
    if (digits.startsWith('0')) {
        return digits.replace(/^(\d{4})(\d{4})(\d+)$/, '$1-$2-$3');
    }
    return String(raw).trim();
}

function formatAreaDisplayName(rawName) {
    const clean = String(rawName || '').trim();
    if (!clean) return '';
    // Rapikan penulisan CamelCase seperti CurugBunglon -> Curug Bunglon tanpa mengubah data asli DB
    return clean
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/^Curuglebak$/i, 'Curug Lebak')
        .replace(/\s+/g, ' ')
        .trim();
}

function formatSpeedLabel(rawSpeed) {
    const s = String(rawSpeed || '').trim();
    if (!s) return '';
    if (/mbps|gbps|kbps/i.test(s)) {
        return s.replace(/(\d+)\s*(mbps)/i, '$1 Mbps').replace(/(\d+)\s*(gbps)/i, '$1 Gbps');
    }
    if (/^\d+$/.test(s)) return `${s} Mbps`;
    return s;
}

const CORPORATE_BASE_CONFIG = {
    brand: {
        name: 'MediaTech Digital',
        shortName: 'MediaTech',
        sectorTag: 'Internet Service Provider · Fiber Optic Infrastructure · Digital Solutions',
        logoMark: '/public/logo-512.png',
        logoWordmark: '/public/img/logo.png',
        ogImage: '/public/img/corporate/og-cover.jpg'
    },

    seo: {
        title: 'Pasang WiFi Banyumas & Kebasen — Internet Fiber Optik | MediaTech Digital',
        description: 'Pasang WiFi di Banyumas dan Kebasen dengan internet fiber optik MediaTech Digital: cepat, stabil, dipasang teknisi, cek ketersediaan gratis lewat WhatsApp. Juga infrastruktur jaringan, konsultasi TI, dan solusi digital.',
        keywords: 'pasang wifi banyumas, pasang wifi kebasen, internet fiber optik banyumas, provider internet kebasen, langganan wifi rumah, MediaTech Digital, ISP, FTTH, internet desa'
    },

    navigation: [
        { id: 'home', label: 'Home', href: '#home' },
        { id: 'about', label: 'Tentang Kami', href: '#about' },
        { id: 'services', label: 'Layanan', href: '#services' },
        { id: 'voucher', label: 'Voucher', href: '#voucher' },
        { id: 'infrastructure', label: 'Infrastruktur', href: '#infrastructure' },
        { id: 'coverage', label: 'Coverage Area', href: '#coverage' },
        { id: 'contact', label: 'Kontak', href: '#contact' }
    ],

    hero: {
        eyebrow: 'Infrastructure & Digital Technology Partner',
        headline: 'Pasang WiFi Fiber Optik di Banyumas & Kebasen.',
        subheadline: 'MediaTech Digital menghadirkan solusi konektivitas internet, infrastruktur jaringan, dan teknologi digital untuk mendukung masyarakat serta bisnis di era digital.',
        primaryCta: {
            label: 'Jelajahi Layanan',
            href: '#services'
        },
        secondaryCta: {
            label: 'Hubungi Kami',
            href: '#contact'
        },
        primaryVisual: {
            src: '/public/img/corporate/hero-core-router.webp',
            alt: 'Perangkat core router dan kabel patch fiber optik single-mode pada rak distribusi jaringan',
            captionTitle: 'Core Routing & Optical Distribution',
            captionDetail: 'Arsitektur distribusi optik dan manajemen trafik jaringan terstruktur.'
        },
        secondaryVisual: {
            src: '/public/img/corporate/hero-field-fiber.webp',
            alt: 'Teknisi jaringan melakukan pengukuran redaman optik pada kabinet distribusi fiber lapangan',
            captionTitle: 'Pengelolaan & Pengukuran Lapangan',
            captionDetail: 'Verifikasi parameter redaman dan terminasi jalur distribusi optik.'
        },
        pillars: [
            { code: '01', title: 'Konektivitas Internet & Wilayah', detail: 'Akses internet rumah, bisnis, institusi, dan internet desa.' },
            { code: '02', title: 'Infrastruktur Fiber Optik', detail: 'Perencanaan, penarikan jalur distribusi, dan manajemen ODP/FTTH.' },
            { code: '03', title: 'Solusi TI, Web & Media Digital', detail: 'Konsultasi jaringan, pengembangan aplikasi web, dan media digital.' }
        ]
    },

    about: {
        eyebrow: 'Tentang MediaTech Digital',
        title: 'Building Reliable Digital Connections.',
        lead: 'MediaTech Digital adalah perusahaan teknologi yang berfokus pada penyediaan akses internet, pembangunan infrastruktur jaringan fiber optik, serta pengembangan solusi teknologi informasi dan digital yang relevan bagi masyarakat maupun pelaku usaha.',
        paragraphs: [
            'Kami memandang konektivitas bukan sekadar sambungan kabel, melainkan fondasi penting bagi aktivitas pendidikan, operasional bisnis, pelayanan publik, hingga pertumbuhan ekonomi di tingkat wilayah dan desa.',
            'Melalui integrasi antara rekayasa jaringan fisik di lapangan, pengelolaan sistem operasional terpusat, serta kapabilitas pengembangan perangkat lunak dan media digital, MediaTech Digital menghadirkan layanan teknologi yang terarah dan mudah diandalkan.'
        ],
        cta: {
            label: 'Kenali Kami Lebih Dekat',
            href: '#why-mediatech'
        },
        visual: {
            src: '/public/img/corporate/about-field-engineers.webp',
            alt: 'Tim engineer lapangan menginspeksi jalur distribusi jaringan utilitas telekomunikasi',
            caption: 'Perencanaan jalur distribusi dan koordinasi teknis lapangan secara terukur.'
        },
        values: [
            {
                title: 'Rekayasa yang Terukur',
                description: 'Setiap implementasi jaringan dan sistem dirancang berdasarkan survei kebutuhan aktual, topologi ruang, serta kesiapan perangkat.'
            },
            {
                title: 'Kejelasan Layanan',
                description: 'Informasi paket, cakupan jaringan, dan ruang lingkup pekerjaan disampaikan secara transparan sejak tahap konsultasi awal.'
            },
            {
                title: 'Orientasi Jangka Panjang',
                description: 'Solusi dibangun agar mudah dipelihara, dikembangkan seiring pertumbuhan kebutuhan pengguna, dan didukung kanal layanan yang jelas.'
            }
        ]
    },

    services: {
        eyebrow: 'Bidang Layanan',
        title: 'Integrated Connectivity & Digital Capabilities.',
        subtitle: 'Lima pilar layanan utama MediaTech Digital yang dirancang saling melengkapi—mulai dari infrastruktur fisik jaringan hingga sistem digital bisnis.',
        isp: {
            number: '01',
            category: 'Connectivity & Regional Access',
            title: 'Internet Service Provider',
            summary: 'Layanan konektivitas internet berbasis jaringan fiber optik untuk kebutuhan hunian rumah tangga, operasional bisnis, institusi, serta program internet desa dan konektivitas wilayah.',
            highlights: [
                'Koneksi internet rumah tangga (FTTH) dengan pilihan kapasitas sesuai kebutuhan aktivitas harian',
                'Konektivitas untuk kantor, UMKM, sekolah, dan fasilitas layanan masyarakat',
                'Pengembangan akses internet desa dan pemerataan konektivitas wilayah',
                'Portal mandiri pelanggan untuk informasi tagihan, registrasi layanan, dan pelaporan kendala'
            ],
            ctaPrimary: { label: 'Daftar Layanan Internet', href: '/register' },
            ctaSecondary: { label: 'Cek Ketersediaan Area', href: '#coverage' }
        },
        items: [
            {
                number: '02',
                id: 'service-fiber',
                category: 'Network Engineering',
                title: 'Fiber Optic Infrastructure',
                description: 'Pembangunan, penataan, dan pengelolaan infrastruktur jaringan fiber optik—mencakup perencanaan rute kabel, instalasi titik distribusi (ODC/ODP), penyambungan inti optik (fusion splicing), hingga pengujian kelayakan redaman jalur.',
                deliverables: ['Perencanaan & survei jalur optik', 'Instalasi distribusi FTTH & antar-gedung', 'Terminasi, splicing & pengukuran redaman'],
                image: '/public/img/corporate/service-fiber-cables.webp',
                imageAlt: 'Jalur distribusi kabel fiber optik terstruktur pada tray infrastruktur jaringan',
                ctaLabel: 'Diskusikan Proyek Jaringan',
                inquiryTopic: 'Infrastruktur Jaringan Fiber Optik'
            },
            {
                number: '03',
                id: 'service-it-consulting',
                category: 'Enterprise & Institutional IT',
                title: 'IT Consulting & Network Solutions',
                description: 'Konsultasi arsitektur teknologi informasi serta perancangan manajemen jaringan internal (LAN/WAN/WLAN). Membantu organisasi menata distribusi bandwidth, segmentasi jaringan, perangkat routing/switching, dan kesiapan operasional TI.',
                deliverables: ['Audit & perencanaan topologi jaringan', 'Konfigurasi routing, switching & manajemen akses', 'Pendampingan implementasi infrastruktur TI'],
                image: '/public/img/corporate/service-network-rack.webp',
                imageAlt: 'Perangkat server dan network switch terpasang rapi pada rak infrastruktur TI',
                ctaLabel: 'Konsultasi Solusi TI',
                inquiryTopic: 'Konsultasi TI & Solusi Jaringan'
            },
            {
                number: '04',
                id: 'service-web-dev',
                category: 'Software & Digital Systems',
                title: 'Web Development',
                description: 'Pengembangan website korporat, portal informasi institusi, serta aplikasi sistem berbasis web yang dirancang khusus mengikuti proses bisnis, identitas brand, dan kebutuhan transformasi digital organisasi Anda.',
                deliverables: ['Website perusahaan & institusi resmi', 'Aplikasi operasional & sistem informasi berbasis web', 'Optimasi performa, responsivitas & antarmuka pengguna'],
                image: '/public/img/corporate/service-web-dev.webp',
                imageAlt: 'Pengembangan kode aplikasi berbasis web pada layar workstation modern',
                ctaLabel: 'Konsultasi Pengembangan Web',
                inquiryTopic: 'Web Development & Sistem Berbasis Web'
            },
            {
                number: '05',
                id: 'service-digital-media',
                category: 'Visual & Digital Presence',
                title: 'Digital Media',
                description: 'Layanan dan solusi media digital untuk memperkuat komunikasi publik serta representasi visual organisasi melalui pengelolaan aset kreatif, produksi konten informasi digital, dan publikasi terarah.',
                deliverables: ['Produksi materi visual & komunikasi digital', 'Pengelolaan aset publikasi kanal digital', 'Penyelarasan identitas visual brand di ranah digital'],
                image: '/public/img/corporate/service-digital-media.webp',
                imageAlt: 'Perangkat kamera produksi sinema digital profesional untuk kebutuhan media digital',
                ctaLabel: 'Diskusikan Kebutuhan Media',
                inquiryTopic: 'Layanan & Solusi Digital Media'
            }
        ]
    },

    whyChoose: {
        eyebrow: 'Mengapa MediaTech Digital',
        title: 'Technology Built Around Your Needs.',
        subtitle: 'Pendekatan kerja kami berangkat dari kebutuhan nyata pengguna di lapangan—memastikan teknologi yang diterapkan tepat guna, terkelola rapi, dan mudah diakses.',
        points: [
            {
                code: '01',
                title: 'Fokus pada Solusi Konektivitas Nyata',
                description: 'Berpengalaman menangani konektivitas akses pelanggan, distribusi jaringan lingkungan/desa, hingga kebutuhan jaringan internal organisasi.'
            },
            {
                code: '02',
                title: 'Infrastruktur Jaringan yang Terencana',
                description: 'Jalur distribusi optik, perangkat akses, dan manajemen alamat jaringan ditata secara sistematis untuk memudahkan pemeliharaan jangka panjang.'
            },
            {
                code: '03',
                title: 'Dukungan Teknologi Terintegrasi',
                description: 'Didukung ekosistem sistem informasi pelanggan, pemantauan perangkat jaringan (OLT/ONU/Router), serta alur penanganan laporan gangguan yang jelas.'
            },
            {
                code: '04',
                title: 'Solusi yang Dapat Disesuaikan',
                description: 'Baik untuk pemasangan internet rumah, pembangunan jaringan kantor, maupun pembuatan sistem web, spesifikasi disusun proporsional sesuai kebutuhan.'
            },
            {
                code: '05',
                title: 'Pendekatan Berorientasi Pelanggan',
                description: 'Komunikasi yang lugas dan akses mudah ke kanal layanan resmi untuk konsultasi teknis, administrasi berlangganan, maupun tindak lanjut kendala.'
            }
        ]
    },

    infrastructure: {
        eyebrow: 'Arsitektur & Infrastruktur',
        title: 'Building the Infrastructure Behind Connectivity.',
        description: 'Konektivitas yang andal dimulai dari infrastruktur yang direncanakan dan dikelola dengan baik.',
        gallery: [
            {
                src: '/public/img/corporate/infra-cabinet-aisle.webp',
                alt: 'Deretan kabinet rak server dan distribusi jaringan dengan manajemen pengkabelan terstruktur',
                tag: 'Core & Distribution Rack',
                title: 'Manajemen Rak & Distribusi Sentral',
                caption: 'Penataan perangkat inti, manajemen sirkulasi ruang perangkat, dan jalur pengkabelan terstruktur.'
            },
            {
                src: '/public/img/corporate/infra-high-density.webp',
                alt: 'Kabel jaringan berkapasitas tinggi yang terhubung rapi pada port distribusi rak perangkat',
                tag: 'Structured Cabling',
                title: 'Terminasi & Manajemen Port Presisi',
                caption: 'Identifikasi jalur dan penataan patch cord untuk menjaga integritas sinyal serta kemudahan audit teknis.'
            },
            {
                src: '/public/img/corporate/infra-access-switches.webp',
                alt: 'Perangkat switch distribusi jaringan aktif dengan indikator status koneksi pada rak telekomunikasi',
                tag: 'Active Switching Layer',
                title: 'Perangkat Distribusi & Pemantauan Aktif',
                caption: 'Pengelolaan lapisan distribusi dan akses pelanggan yang terhubung ke sistem pemantauan jaringan.'
            },
            {
                src: '/public/img/corporate/hero-field-fiber.webp',
                alt: 'Teknisi lapangan menguji redaman kabel fiber optik pada titik distribusi luar ruang',
                tag: 'Field Optical Access',
                title: 'Instalasi & Pengujian Titik Distribusi',
                caption: 'Pemeriksaan kualitas optik pada titik distribusi hingga perangkat akhir di lokasi pengguna.'
            }
        ],
        utilityLinks: [
            { label: 'Status Layanan Jaringan', href: '/status', desc: 'Informasi operasional sistem layanan' },
            { label: 'Uji Kecepatan Koneksi', href: '/speedtest', desc: 'Pengujian performa jaringan secara langsung' }
        ]
    },

    coverage: {
        eyebrow: 'Jangkauan Jaringan',
        title: 'Coverage Area & Network Availability.',
        description: 'Periksa daftar wilayah layanan yang telah terdaftar pada jaringan distribusi kami atau verifikasi ketersediaan jalur untuk lokasi Anda.',
        ctaLabel: 'Cek Ketersediaan Layanan',
        emptyStateMessage: 'Informasi daftar wilayah cakupan sedang diperbarui. Silakan hubungi tim MediaTech Digital untuk menanyakan ketersediaan jalur jaringan di lokasi Anda.',
        excludedCoverageNames: ['Area Faiq']
    },

    ctaBanner: {
        eyebrow: 'Mulai Diskusi Bersama Kami',
        headline: "Let's Build a Better Connected Future.",
        description: 'Diskusikan kebutuhan konektivitas, infrastruktur jaringan, maupun solusi digital bersama MediaTech Digital.',
        primaryButton: 'Hubungi Kami',
        secondaryButton: 'Konsultasi Sekarang'
    },

    // Placeholder eksplisit jika field resmi di database/settings dikosongkan
    placeholders: {
        address: '[Alamat kantor resmi belum dikonfigurasi — perbarui melalui Pengaturan Website / CMS]',
        phone: '[Nomor telepon resmi belum dikonfigurasi]',
        whatsapp: '[Nomor WhatsApp resmi belum dikonfigurasi]',
        email: '[Alamat email resmi belum dikonfigurasi]'
    },

    // Tambahkan akun sosial media resmi di sini apabila sudah diverifikasi (kosongkan jika belum ada agar tidak menampilkan tautan fiktif)
    socialLinks: [],

    // Batas minimum harga paket publik untuk menyaring item pengujian internal (mis. Rp 1.000)
    minPublicPackagePrice: 10000
};

/**
 * Membangun objek data korporat lengkap dari sumber database aktual + konfigurasi terpusat.
 */
function buildCorporateSiteContext({ webSettings = {}, settings = {}, packages = [], coverageAreas = [], baseUrl = '' }) {
    const rawWa = webSettings.contact_wa || settings.contact_whatsapp || '';
    const waNormalized = normalizeWhatsappNumber(rawWa);
    const rawPhone = webSettings.contact_phone || settings.company_phone || rawWa || '';
    const rawEmail = webSettings.contact_email || settings.company_email || '';
    const rawAddress = webSettings.contact_address || settings.company_address || '';

    const hasWhatsapp = Boolean(waNormalized);
    const hasPhone = Boolean(String(rawPhone || '').trim());
    const hasEmail = Boolean(String(rawEmail || '').trim());
    const hasAddress = Boolean(String(rawAddress || '').trim());

    const buildWaLink = (text) => {
        if (!hasWhatsapp) return '#contact';
        const encoded = encodeURIComponent(text || 'Halo MediaTech Digital, saya ingin berkonsultasi mengenai layanan.');
        return `https://wa.me/${waNormalized}?text=${encoded}`;
    };

    // Filter paket internet publik yang valid dari database
    const activePublicPackages = Array.isArray(packages) ? packages : [];
    const productionPackages = activePublicPackages.filter(
        (pkg) => Number(pkg.price || 0) >= CORPORATE_BASE_CONFIG.minPublicPackagePrice
    );
    const selectedPackages = (productionPackages.length > 0 ? productionPackages : activePublicPackages).map((pkg) => ({
        id: pkg.id,
        name: String(pkg.name || '').trim(),
        speedLabel: formatSpeedLabel(pkg.speed),
        price: Number(pkg.price || 0),
        priceFormatted: 'Rp ' + Number(pkg.price || 0).toLocaleString('id-ID'),
        taxRate: Number(pkg.tax_rate || 0),
        description: String(pkg.description || '').trim(),
        registerUrl: `/register?package_id=${encodeURIComponent(pkg.id)}`,
        consultUrl: buildWaLink(`Halo MediaTech Digital, saya ingin menanyakan ketersediaan paket internet "${pkg.name}" (${formatSpeedLabel(pkg.speed)}).`)
    }));

    // Filter & format daftar area cakupan asli dari tabel coverage_areas
    const excludedSet = new Set(
        (CORPORATE_BASE_CONFIG.coverage.excludedCoverageNames || []).map((n) => String(n).toLowerCase().trim())
    );
    const verifiedAreas = (Array.isArray(coverageAreas) ? coverageAreas : [])
        .filter((area) => {
            const name = String(area?.name || '').trim();
            return name.length > 0 && !excludedSet.has(name.toLowerCase());
        })
        .map((area) => {
            const displayName = formatAreaDisplayName(area.name);
            return {
                id: area.id,
                rawName: area.name,
                name: displayName,
                description: String(area.description || '').trim(),
                hasCoordinates: area.latitude !== null && area.latitude !== undefined && area.longitude !== null && area.longitude !== undefined
            };
        })
        .sort((a, b) => a.name.localeCompare(b.name, 'id'));

    const logoWordmark = (webSettings.logo_url && String(webSettings.logo_url).trim())
        ? String(webSettings.logo_url).trim()
        : (settings.logo_filename ? `/public/img/${settings.logo_filename}` : CORPORATE_BASE_CONFIG.brand.logoWordmark);

    const cleanBaseUrl = String(baseUrl || settings.app_url || '').replace(/\/$/, '');

    return {
        ...CORPORATE_BASE_CONFIG,
        brand: {
            ...CORPORATE_BASE_CONFIG.brand,
            logoWordmark
        },
        meta: {
            ...CORPORATE_BASE_CONFIG.seo,
            canonicalUrl: cleanBaseUrl ? `${cleanBaseUrl}/` : '/',
            ogImageUrl: cleanBaseUrl
                ? `${cleanBaseUrl}${CORPORATE_BASE_CONFIG.brand.ogImage}`
                : CORPORATE_BASE_CONFIG.brand.ogImage
        },
        contact: {
            hasWhatsapp,
            whatsappNormalized: waNormalized,
            whatsappDisplay: hasWhatsapp ? formatPhoneHuman(waNormalized) : CORPORATE_BASE_CONFIG.placeholders.whatsapp,
            whatsappUrl: buildWaLink('Halo MediaTech Digital, saya ingin menghubungi tim terkait informasi layanan.'),
            consultationUrl: buildWaLink('Halo MediaTech Digital, saya ingin menjadwalkan konsultasi kebutuhan konektivitas / solusi digital.'),
            coverageInquiryUrl: buildWaLink('Halo MediaTech Digital, mohon informasi ketersediaan jaringan internet di lokasi saya.'),
            hasPhone,
            phoneRaw: String(rawPhone || '').trim(),
            phoneDisplay: hasPhone ? formatPhoneHuman(rawPhone) : CORPORATE_BASE_CONFIG.placeholders.phone,
            phoneHref: hasPhone ? `tel:${String(rawPhone).replace(/[^\d+]/g, '')}` : '#contact',
            hasEmail,
            email: hasEmail ? String(rawEmail).trim() : CORPORATE_BASE_CONFIG.placeholders.email,
            emailHref: hasEmail ? `mailto:${String(rawEmail).trim()}` : '#contact',
            hasAddress,
            address: hasAddress ? String(rawAddress).trim() : CORPORATE_BASE_CONFIG.placeholders.address
        },
        ispPackages: selectedPackages,
        coverageAreas: verifiedAreas,
        buildWaLink
    };
}

module.exports = {
    CORPORATE_BASE_CONFIG,
    buildCorporateSiteContext,
    normalizeWhatsappNumber,
    formatPhoneHuman,
    formatAreaDisplayName
};
