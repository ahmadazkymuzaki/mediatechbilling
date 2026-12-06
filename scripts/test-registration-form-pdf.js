/**
 * QA: Formulir Pendaftaran Pelanggan (PDF)
 *
 * Memverifikasi:
 *  1. PDF terbentuk untuk status pending_verification, pending_approval, active (tidak dibatasi status)
 *  2. Header PDF valid, A4, nama file memuat nomor registrasi & nama pelanggan
 *  3. Unduh ulang tidak membuat versi baru; data berubah -> X-Form-Stale=1 & versi lama TIDAK ditimpa
 *  4. ?new=1 membuat versi baru, ?version=1 masih mengembalikan arsip lama (byte identik)
 *  5. Customer Portal: hanya dokumen milik sendiri (session), tanpa session ditolak, parameter id diabaikan
 *  6. Pelanggan internasional (+60) & karakter non-Latin tidak merusak PDF
 *  7. Data registrasi/status asli tidak berubah
 *  8. Hook generateOnRegistration idempotent
 * Opsional: PDF contoh disimpan ke scratch untuk inspeksi visual.
 */
require('dotenv').config();
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const session = require('express-session');
const dbService = require('../services/dbService');
const registrationForm = require('../services/registrationFormService');
const { adminRouter, customerRouter } = require('../routes/registrationForm');
const publicRouter = require('../routes/public');

const OUT_DIR = process.env.REG_FORM_QA_OUT || '';

function request(base, urlPath, { cookie, headers } = {}) {
    return new Promise((resolve, reject) => {
        http.get(base + urlPath, { headers: { ...(headers || {}), ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        }).on('error', reject);
    });
}

async function runSuite() {
    let n = 0;
    const pass = (m) => console.log(`  ✅ [${++n}] ${m}`);
    console.log('\n📄 Starting Registration Form PDF QA Suite...\n');

    const pkg = await dbService.dbGet('SELECT id, name, price FROM packages WHERE is_active = 1 ORDER BY id ASC LIMIT 1')
        || await dbService.dbGet('SELECT id, name, price FROM packages ORDER BY id ASC LIMIT 1');
    assert(pkg, 'Harus ada minimal 1 paket');

    const tag = Date.now().toString(36);
    const longAddress = 'Jl. Panglima Sudirman No. 88 RT 04 RW 09, Perumahan Griya Asri Blok C-12, Desa Kalisalak, Kecamatan Kebasen, Kabupaten Banyumas, Provinsi Jawa Tengah 53172 (dekat masjid Al-Ikhlas, gang ketiga sebelah kanan, pagar hijau) ' + 'Patokan: warung Bu Tini. '.repeat(4);
    const rows = [
        { key: 'pv', name: 'Budi Santoso (Pending OTP)', phone: `+62812${tag.replace(/\D/g, '').padEnd(7, '1').slice(0, 7)}`, cc: 'ID', status: 'pending_verification', nik: '3302011234567890', address: 'Jl. Melati No. 1, Purwokerto' },
        { key: 'pa', name: 'Siti Aminah Rahmawati', phone: `+62813${tag.replace(/\D/g, '').padEnd(7, '2').slice(0, 7)}`, cc: 'ID', status: 'pending_approval', nik: '', address: longAddress },
        { key: 'ac', name: 'Ahmad Zaki \u0627\u062d\u0645\u062f \u6c49\u5b57 \u2013 Active', phone: '+60123456789', cc: 'MY', status: 'active', nik: '3302019999999999', address: 'Taman Tun Dr Ismail, Kuala Lumpur' }
    ];
    const ids = {};
    for (const r of rows) {
        const ins = await dbService.dbRun(
            `INSERT INTO customers (name, username, phone, phone_country_code, email, address, package_id, status, join_date, nik, is_verified, registration_source, billing_day)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-12-05 10:15:00', ?, 1, 'self', 10)`,
            [r.name, `regform_${r.key}_${tag}`, r.phone, r.cc, `${r.key}.${tag}@example.com`, r.address, pkg.id, r.status, r.nik || null]);
        ids[r.key] = ins.lastID;
    }

    const sessions = {};
    const app = express();
    app.use(session({ secret: 'qa-regform', resave: false, saveUninitialized: false, name: 'qa_rf' }));
    app.post('/__login/:who', (req, res) => {
        const row = rows.find((r) => r.key === req.params.who);
        req.session.phone = row.phone;
        req.session.customer_phone = row.phone;
        req.session.customer_username = `regform_${row.key}_${tag}`;
        res.json({ ok: true });
    });
    app.set('view engine', 'ejs');
    app.set('views', path.join(__dirname, '..', 'views'));
    app.use('/admin/billing', adminRouter);
    app.use('/customer', customerRouter);
    app.use('/', publicRouter);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    const loginCookie = (who) => new Promise((resolve, reject) => {
        const req = http.request(`${base}/__login/${who}`, { method: 'POST' }, (res) => {
            res.resume();
            resolve((res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; '));
        });
        req.on('error', reject);
        req.end();
    });

    const archiveDirs = Object.values(ids).map((id) => path.join(__dirname, '..', 'private_uploads', 'registration-forms', String(id)));

    try {
        // 1 & 2. Semua status bisa diunduh
        const pdfs = {};
        for (const r of rows) {
            const res = await request(base, `/admin/billing/customers/${ids[r.key]}/registration-form.pdf`);
            assert.strictEqual(res.status, 200, `${r.status} harus bisa diunduh (got ${res.status})`);
            assert.strictEqual(res.headers['content-type'], 'application/pdf');
            assert.strictEqual(res.body.slice(0, 5).toString(), '%PDF-');
            const cd = res.headers['content-disposition'];
            assert(/REG-20261205-\d{5}/.test(cd), `Nama file harus memuat no. registrasi: ${cd}`);
            assert(/attachment/.test(cd) && /\.pdf/.test(cd));
            assert(res.body.length > 3000, 'PDF tidak boleh kosong');
            pdfs[r.key] = res;
        }
        pass('PDF terbentuk untuk pending_verification, pending_approval & active (tanpa batas status) dengan nama file memuat no. registrasi');

        // Cek A4 + jumlah halaman via regex (/MediaBox)
        const mb = pdfs.pa.body.toString('latin1').match(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/);
        assert(mb && Math.abs(parseFloat(mb[1]) - 595.28) < 1 && Math.abs(parseFloat(mb[2]) - 841.89) < 1, 'Ukuran halaman harus A4');
        const pageCount = (pdfs.pa.body.toString('latin1').match(/\/Type \/Page\b/g) || []).length;
        assert(pageCount >= 1 && pageCount <= 3, `Halaman tidak wajar: ${pageCount}`);
        pass(`Ukuran A4 (595x842 pt), alamat sangat panjang menghasilkan ${pageCount} halaman rapi`);

        // 3. Unduh ulang -> tanpa versi baru
        const again = await request(base, `/admin/billing/customers/${ids.pv}/registration-form.pdf`);
        assert.strictEqual(again.headers['x-form-version'], '1');
        assert(again.body.equals(pdfs.pv.body), 'Unduh ulang harus byte-identik dengan arsip v1');
        let versions = await registrationForm.listVersions(ids.pv);
        assert.strictEqual(versions.length, 1);
        pass('Unduh ulang memakai arsip yang sama (tidak membuat registrasi/versi baru)');

        // 4. Data berubah -> stale, versi lama utuh
        await dbService.dbRun('UPDATE customers SET address = ? WHERE id = ?', ['Jl. Anggrek No. 77 (alamat baru)', ids.pv]);
        const stale = await request(base, `/admin/billing/customers/${ids.pv}/registration-form.pdf`);
        assert.strictEqual(stale.headers['x-form-stale'], '1', 'Harus ditandai stale setelah data berubah');
        assert(stale.body.equals(pdfs.pv.body), 'Tanpa ?new=1, dokumen lama TIDAK boleh ditimpa diam-diam');
        const v2 = await request(base, `/admin/billing/customers/${ids.pv}/registration-form.pdf?new=1`);
        assert.strictEqual(v2.headers['x-form-version'], '2');
        assert.strictEqual(v2.headers['x-form-stale'], '0');
        assert(!v2.body.equals(pdfs.pv.body));
        const v1again = await request(base, `/admin/billing/customers/${ids.pv}/registration-form.pdf?version=1`);
        assert.strictEqual(v1again.status, 200);
        assert(v1again.body.equals(pdfs.pv.body), 'Versi 1 harus tetap utuh setelah v2 dibuat');
        versions = await registrationForm.listVersions(ids.pv);
        assert.strictEqual(versions.length, 2);
        const ver = await request(base, `/admin/billing/customers/${ids.pv}/registration-form/versions`);
        assert.strictEqual(JSON.parse(ver.body).versions.length, 2);
        pass('Data berubah -> ditandai stale; ?new=1 membuat v2; v1 tetap tersimpan utuh & dapat diunduh via ?version=1');

        // 5. Customer portal
        const noSess = await request(base, '/customer/registration-form.pdf');
        assert.strictEqual(noSess.status, 401);
        const cookieA = await loginCookie('pa');
        const ownA = await request(base, `/customer/registration-form.pdf?id=${ids.pv}&customer_id=${ids.ac}`, { cookie: cookieA });
        assert.strictEqual(ownA.status, 200);
        assert(/REG-20261205-/.test(ownA.headers['content-disposition']));
        const regPa = registrationForm.buildRegNumber({ id: ids.pa, join_date: '2026-12-05 10:15:00' });
        assert(ownA.headers['content-disposition'].includes(regPa), 'Portal harus selalu mengembalikan dokumen milik session sendiri (id di URL diabaikan)');
        assert(ownA.body.equals(pdfs.pa.body), 'Dokumen portal = arsip milik pelanggan tersebut');
        const cookieC = await loginCookie('ac');
        const ownC = await request(base, `/customer/registration-form.pdf?id=${ids.pa}`, { cookie: cookieC });
        assert(ownC.headers['content-disposition'].includes(registrationForm.buildRegNumber({ id: ids.ac, join_date: '2026-12-05 10:15:00' })));
        assert(!ownC.body.equals(ownA.body));
        pass('Customer Portal: hanya dokumen milik sendiri; tanpa login = 401; parameter id/customer_id di URL diabaikan');

        // 6. Internasional & karakter non-Latin
        assert.strictEqual(pdfs.ac.status, 200);
        const data = await registrationForm.loadFormData(ids.ac);
        assert.strictEqual(data.callingCode, '+60');
        assert(/Malaysia/.test(data.countryName), `Nama negara: ${data.countryName}`);
        assert(!/[\u0600-\u06FF\u4e00-\u9fff]/.test(data.name), 'Karakter non-Latin harus disanitasi agar PDF tidak rusak');
        pass(`Nomor internasional +60 (${data.countryName}) & karakter non-Latin ditangani aman`);

        // 7. Data registrasi tidak berubah (status asli)
        for (const r of rows) {
            const row = await dbService.dbGet('SELECT status, name FROM customers WHERE id = ?', [ids[r.key]]);
            assert.strictEqual(row.status, r.status, 'Status registrasi tidak boleh berubah oleh fitur PDF');
            assert.strictEqual(row.name, r.name);
        }
        pass('Status & data registrasi existing tidak berubah (read-only)');

        // 8. Hook idempotent + 404
        const h1 = await registrationForm.generateOnRegistration(ids.pa, 'qa');
        const h2 = await registrationForm.generateOnRegistration(ids.pa, 'qa');
        assert.strictEqual((await registrationForm.listVersions(ids.pa)).length, 1);
        assert(h1 && h2);
        const nf = await request(base, '/admin/billing/customers/99999999/registration-form.pdf');
        assert.strictEqual(nf.status, 404);
        const badV = await request(base, `/admin/billing/customers/${ids.pa}/registration-form.pdf?version=99`);
        assert.strictEqual(badV.status, 404);
        pass('Hook generate-on-registration idempotent; id/versi tidak ada -> 404');

        // 9. Tanda tangan digital QR sesuai Admin yang ACC + Verifikasi publik /verify/registrasi/:code
        const paBefore = await registrationForm.loadFormData(ids.pa);
        assert.strictEqual(paBefore.approver, null, 'Pending approval belum boleh memiliki approver sebelum di-acc');

        const adminRow = await dbService.dbGet('SELECT id, name, username, role FROM admins ORDER BY id DESC LIMIT 1');
        assert(adminRow, 'Harus ada minimal 1 akun admin untuk uji tanda tangan digital');
        await dbService.dbRun(
            `UPDATE customers SET status = 'active', approved_by_admin_id = ?, approval_date = '2026-12-06 09:30:00' WHERE id = ?`,
            [adminRow.id, ids.pa]
        );
        const signedPdf = await request(base, `/admin/billing/customers/${ids.pa}/registration-form.pdf`);
        assert.strictEqual(signedPdf.status, 200);
        assert.strictEqual(signedPdf.headers['x-form-version'], '2', 'Setelah Admin ACC harus otomatis terbit versi bertanda tangan QR');

        const paVersions = await registrationForm.listVersions(ids.pa);
        assert(paVersions[0].signature_code && paVersions[0].signature_code.length === 16, 'signature_code 16 karakter wajib tercatat');

        const verifyOk = await request(base, `/verify/registrasi/${paVersions[0].signature_code}`);
        assert.strictEqual(verifyOk.status, 200, 'Halaman verifikasi QR harus mengembalikan 200 untuk kode valid');
        const verifyHtml = verifyOk.body.toString('utf8');
        assert(verifyHtml.includes('Dokumen Resmi Terverifikasi'), 'Judul verifikasi sah harus tampil');
        assert(verifyHtml.includes(regPa), 'Nomor registrasi harus tampil pada halaman verifikasi');
        assert(verifyHtml.includes('MediaTech Digital') || verifyHtml.includes('MEDIATECH'), 'Nama perusahaan dari Settings harus tampil pada halaman verifikasi');
        assert(!verifyHtml.includes('Super Admin') && !verifyHtml.includes('(Admin)'), 'Role admin tidak boleh ditampilkan');

        const verifyBad = await request(base, '/verify/registrasi/ZZZZ9999ZZZZ9999');
        assert.strictEqual(verifyBad.status, 404, 'Kode verifikasi palsu wajib ditolak dengan HTTP 404');
        pass('Tanda tangan digital QR otomatis menampilkan nama perusahaan dari Settings tanpa role & terverifikasi via /verify/registrasi/:code');

        if (OUT_DIR) {
            fs.mkdirSync(OUT_DIR, { recursive: true });
            fs.writeFileSync(path.join(OUT_DIR, 'form_pending_verification.pdf'), pdfs.pv.body);
            fs.writeFileSync(path.join(OUT_DIR, 'form_pending_approval_long_address.pdf'), pdfs.pa.body);
            fs.writeFileSync(path.join(OUT_DIR, 'form_active_my.pdf'), pdfs.ac.body);
            console.log(`  📁 Contoh PDF disimpan ke ${OUT_DIR}`);
        }
        console.log('\n🎉 ALL REGISTRATION FORM PDF QA CHECKS PASSED!\n');
    } finally {
        try { server.close(); } catch (_) {}
        for (const id of Object.values(ids)) {
            try { await dbService.dbRun('DELETE FROM registration_signatures WHERE customer_id = ?', [id]); } catch (_) {}
            try { await dbService.dbRun('DELETE FROM registration_form_archive WHERE customer_id = ?', [id]); } catch (_) {}
            try { await dbService.dbRun('DELETE FROM customers WHERE id = ?', [id]); } catch (_) {}
        }
        archiveDirs.forEach((d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} });
    }
}

runSuite().then(() => process.exit(0)).catch((err) => {
    console.error('\n❌ REGISTRATION FORM QA FAILED:', err);
    process.exit(1);
});
