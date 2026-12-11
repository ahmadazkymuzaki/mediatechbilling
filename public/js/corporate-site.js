/**
 * MediaTech Digital — Official Corporate Website Client Interactions
 * - Sticky header elevation & active section scrollspy
 * - Accessible mobile navigation drawer (Escape, backdrop click, scroll lock)
 * - Subtle IntersectionObserver section reveal (respects prefers-reduced-motion)
 * - Live coverage area directory filtering + real backend GPS check (/api/check-coverage)
 * - Structured consultation & availability inquiry routing (WhatsApp / Email)
 */
(function () {
    'use strict';

    document.documentElement.classList.add('js-enabled');

    const header = document.getElementById('mtHeader');
    const burgerBtn = document.getElementById('mtBurgerBtn');
    const mobileDrawer = document.getElementById('mtMobileDrawer');
    const navLinks = Array.from(document.querySelectorAll('[data-nav-section]'));
    const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // 1. Sticky Header State
    function syncHeaderScroll() {
        if (!header) return;
        if (window.scrollY > 12) {
            header.classList.add('is-scrolled');
        } else {
            header.classList.remove('is-scrolled');
        }
    }
    window.addEventListener('scroll', syncHeaderScroll, { passive: true });
    syncHeaderScroll();

    // 2. Mobile Navigation Drawer
    function setMobileMenuOpen(open) {
        if (!burgerBtn || !mobileDrawer) return;
        mobileDrawer.classList.toggle('is-open', open);
        burgerBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        mobileDrawer.setAttribute('aria-hidden', open ? 'false' : 'true');
        document.body.classList.toggle('mt-nav-open', open);
    }

    if (burgerBtn && mobileDrawer) {
        burgerBtn.addEventListener('click', function () {
            const isOpen = mobileDrawer.classList.contains('is-open');
            setMobileMenuOpen(!isOpen);
        });

        mobileDrawer.addEventListener('click', function (e) {
            if (e.target === mobileDrawer) {
                setMobileMenuOpen(false);
            }
        });

        mobileDrawer.querySelectorAll('a').forEach(function (link) {
            link.addEventListener('click', function () {
                setMobileMenuOpen(false);
            });
        });

        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && mobileDrawer.classList.contains('is-open')) {
                setMobileMenuOpen(false);
                burgerBtn.focus();
            }
        });
    }

    // 3. Active Section ScrollSpy
    const trackedSectionIds = ['home', 'about', 'services', 'voucher', 'infrastructure', 'coverage', 'contact'];
    const sectionElements = trackedSectionIds
        .map(function (id) { return document.getElementById(id); })
        .filter(Boolean);

    function setActiveNav(sectionId) {
        navLinks.forEach(function (link) {
            const target = link.getAttribute('data-nav-section');
            link.classList.toggle('is-active', target === sectionId);
        });
    }

    if (sectionElements.length > 0) {
        const updateActiveOnScroll = function () {
            // Anchor berhenti sekitar 160px dari atas (scroll-padding + scroll-margin)
            const offset = window.scrollY + 180;
            let currentId = sectionElements[0].id;
            for (let i = 0; i < sectionElements.length; i++) {
                if (sectionElements[i].offsetTop <= offset) {
                    currentId = sectionElements[i].id;
                }
            }
            setActiveNav(currentId);
        };
        window.addEventListener('scroll', updateActiveOnScroll, { passive: true });
        updateActiveOnScroll();
    }

    // 4. Subtle Viewport Reveal
    const revealItems = Array.from(document.querySelectorAll('[data-reveal]'));
    if (prefersReducedMotion || !('IntersectionObserver' in window)) {
        revealItems.forEach(function (el) { el.classList.add('is-visible'); });
    } else {
        const revealObserver = new IntersectionObserver(function (entries, observer) {
            entries.forEach(function (entry) {
                if (entry.isIntersecting) {
                    entry.target.classList.add('is-visible');
                    observer.unobserve(entry.target);
                }
            });
        }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });

        revealItems.forEach(function (el) { revealObserver.observe(el); });
    }

    // 5. Coverage Area Directory Search & Selection
    const areaSearchInput = document.getElementById('mtAreaSearch');
    const areaItems = Array.from(document.querySelectorAll('[data-area-name]'));
    const areaEmptyNotice = document.getElementById('mtAreaFilterEmpty');
    const coverageLocationInput = document.getElementById('mtCoverageLocation');

    if (areaSearchInput && areaItems.length > 0) {
        areaSearchInput.addEventListener('input', function () {
            const q = String(areaSearchInput.value || '').toLowerCase().trim();
            let visibleCount = 0;
            areaItems.forEach(function (item) {
                const name = String(item.getAttribute('data-area-name') || '').toLowerCase();
                const match = !q || name.indexOf(q) !== -1;
                item.style.display = match ? '' : 'none';
                if (match) visibleCount++;
            });
            if (areaEmptyNotice) {
                areaEmptyNotice.style.display = visibleCount === 0 ? 'block' : 'none';
            }
        });
    }

    areaItems.forEach(function (btn) {
        btn.addEventListener('click', function () {
            const selectedName = btn.getAttribute('data-area-label') || '';
            if (coverageLocationInput && selectedName) {
                coverageLocationInput.value = selectedName;
                coverageLocationInput.focus();
            }
        });
    });

    // 6. Real Backend GPS Coverage Check (POST /api/check-coverage)
    const gpsCheckBtn = document.getElementById('mtGpsCheckBtn');
    const coverageStatusBox = document.getElementById('mtCoverageResult');

    function showCoverageResult(type, htmlMessage) {
        if (!coverageStatusBox) return;
        coverageStatusBox.className = 'mt-coverage-status is-visible ' + (type === 'covered' ? 'is-covered' : 'is-uncovered');
        coverageStatusBox.innerHTML = htmlMessage;
    }

    if (gpsCheckBtn) {
        gpsCheckBtn.addEventListener('click', function () {
            if (!navigator.geolocation) {
                showCoverageResult('uncovered', 'Browser Anda tidak mendukung fitur lokasi GPS. Silakan ketik alamat atau desa Anda pada kolom di atas lalu klik <strong>Cek Ketersediaan Layanan</strong>.');
                return;
            }

            const originalLabel = gpsCheckBtn.innerHTML;
            gpsCheckBtn.disabled = true;
            gpsCheckBtn.textContent = 'Memeriksa titik koordinat...';

            navigator.geolocation.getCurrentPosition(
                async function (position) {
                    try {
                        const res = await fetch('/api/check-coverage', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                user_lat: position.coords.latitude,
                                user_lng: position.coords.longitude
                            })
                        });
                        const data = await res.json();
                        if (data && data.status === 'covered') {
                            showCoverageResult(
                                'covered',
                                '<strong>Terjangkau Jaringan:</strong> ' +
                                (data.message || 'Lokasi Anda berada dalam cakupan distribusi kami.') +
                                ' <a href="/register" style="text-decoration:underline;font-weight:700;margin-left:4px;">Lanjutkan Pendaftaran &rarr;</a>'
                            );
                        } else {
                            showCoverageResult(
                                'uncovered',
                                '<strong>Perlu Verifikasi Jalur:</strong> Titik koordinat Anda belum tercatat otomatis dalam radius ODP terdekat. Silakan kirim detail lokasi melalui tombol <strong>Cek Ketersediaan Layanan</strong> untuk pengecekan jalur oleh tim teknis.'
                            );
                        }
                    } catch (_err) {
                        showCoverageResult('uncovered', 'Tidak dapat menghubungi layanan pengecekan otomatis saat ini. Silakan gunakan tombol konsultasi ketersediaan layanan.');
                    } finally {
                        gpsCheckBtn.disabled = false;
                        gpsCheckBtn.innerHTML = originalLabel;
                    }
                },
                function () {
                    gpsCheckBtn.disabled = false;
                    gpsCheckBtn.innerHTML = originalLabel;
                    showCoverageResult('uncovered', 'Izin lokasi tidak diaktifkan pada perangkat Anda. Silakan masukkan nama desa/alamat secara manual lalu klik <strong>Cek Ketersediaan Layanan</strong>.');
                },
                { enableHighAccuracy: true, timeout: 10000 }
            );
        });
    }

    // 7. Coverage Availability Form Submission -> Official WhatsApp / Email
    const coverageForm = document.getElementById('mtCoverageForm');
    if (coverageForm) {
        coverageForm.addEventListener('submit', function (e) {
            e.preventDefault();
            const waNumber = coverageForm.getAttribute('data-wa') || '';
            const emailAddr = coverageForm.getAttribute('data-email') || '';
            const loc = (document.getElementById('mtCoverageLocation')?.value || '').trim();
            const serviceNeed = (document.getElementById('mtCoverageNeed')?.value || 'Internet Rumah (FTTH)').trim();

            const msg = 'Halo MediaTech Digital, saya ingin mengecek ketersediaan layanan.\n\n' +
                'Kebutuhan: ' + serviceNeed + '\n' +
                'Lokasi / Wilayah: ' + (loc || '(Mohon dibantu pengecekan titik lokasi)');

            if (waNumber) {
                window.open('https://wa.me/' + encodeURIComponent(waNumber) + '?text=' + encodeURIComponent(msg), '_blank', 'noopener');
            } else if (emailAddr) {
                window.location.href = 'mailto:' + emailAddr + '?subject=' + encodeURIComponent('Cek Ketersediaan Layanan — MediaTech Digital') + '&body=' + encodeURIComponent(msg);
            } else {
                const contactSection = document.getElementById('contact');
                if (contactSection) contactSection.scrollIntoView({ behavior: prefersReducedMotion ? 'auto' : 'smooth' });
            }
        });
    }

    // 8. Topic Pre-fill Links (Services -> Consultation Form)
    const inquiryTopicSelect = document.getElementById('mtInquiryTopic');
    const inquiryNameInput = document.getElementById('mtInquiryName');
    document.querySelectorAll('[data-consult-topic]').forEach(function (trigger) {
        trigger.addEventListener('click', function (e) {
            const topic = trigger.getAttribute('data-consult-topic');
            const contactSection = document.getElementById('contact');
            if (topic && inquiryTopicSelect && contactSection) {
                e.preventDefault();
                Array.from(inquiryTopicSelect.options).forEach(function (opt) {
                    if (opt.value === topic) inquiryTopicSelect.value = topic;
                });
                contactSection.scrollIntoView({ behavior: prefersReducedMotion ? 'auto' : 'smooth' });
                setTimeout(function () {
                    if (inquiryNameInput) inquiryNameInput.focus({ preventScroll: true });
                }, 350);
            }
        });
    });

    // 9. Official Consultation Desk Form -> WhatsApp / Email
    const inquiryForm = document.getElementById('mtInquiryForm');
    if (inquiryForm) {
        inquiryForm.addEventListener('submit', function (e) {
            e.preventDefault();
            const waNumber = inquiryForm.getAttribute('data-wa') || '';
            const emailAddr = inquiryForm.getAttribute('data-email') || '';
            const name = (document.getElementById('mtInquiryName')?.value || '').trim();
            const org = (document.getElementById('mtInquiryOrg')?.value || '').trim();
            const topic = (document.getElementById('mtInquiryTopic')?.value || 'Konsultasi Layanan').trim();
            const message = (document.getElementById('mtInquiryMessage')?.value || '').trim();

            const lines = [
                'Halo MediaTech Digital,',
                '',
                'Nama: ' + (name || '-'),
                org ? ('Instansi / Usaha: ' + org) : null,
                'Topik Layanan: ' + topic,
                'Rincian Kebutuhan: ' + (message || '-')
            ].filter(Boolean).join('\n');

            if (waNumber) {
                window.open('https://wa.me/' + encodeURIComponent(waNumber) + '?text=' + encodeURIComponent(lines), '_blank', 'noopener');
            } else if (emailAddr) {
                window.location.href = 'mailto:' + emailAddr + '?subject=' + encodeURIComponent(topic + ' — ' + (name || 'Konsultasi MediaTech Digital')) + '&body=' + encodeURIComponent(lines);
            }
        });
    }
})();
