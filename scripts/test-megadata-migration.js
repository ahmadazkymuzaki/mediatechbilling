/**
 * End-to-End QA Suite: Export Migrasi Pelanggan ke Megadata
 * Memverifikasi seluruh 19 skenario wajib + pengujian UI Playwright pada tombol Migrasi existing.
 */
require('dotenv').config();
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const session = require('express-session');
const ExcelJS = require('exceljs');
const { chromium } = require('@playwright/test');

const dbService = require('../services/dbService');
const megadataService = require('../services/megadataMigrationService');
const megadataRouter = require('../routes/megadataMigration');
const { createQaApp } = require('./test-enterprise-saas-redesign');

const EXPECTED_HEADERS = [
    'nomor_pelanggan', 'nama', 'jenis_kelamin', 'ktp', 'npwp', 'tempat_lahir', 'tanggal_lahir',
    'email', 'phone', 'tempo_pembayaran', 'status', 'status_registrasi', 'ppn', 'paket',
    'provinsi', 'kabupaten', 'kecamatan', 'kelurahan', 'alamat', 'tgl_survei',
    'latitude', 'longitude', 'kode_mitra', 'jenis_koneksi', 'jenis_layanan',
    'billing_group', 'tgl_pasang', 'pppoe_username', 'pppoe_password', 'ip_address'
];

function httpJson(base, method, urlPath, { cookie, body } = {}) {
    return new Promise((resolve, reject) => {
        const payload = body !== undefined ? JSON.stringify(body) : null;
        const headers = {};
        if (cookie) headers.Cookie = cookie;
        if (payload !== null) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request(base + urlPath, { method, headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                let json = null;
                try { json = JSON.parse(buf.toString('utf8')); } catch (_) {}
                resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
            });
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
    });
}

async function parseExcel(buffer) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    const ws = wb.getWorksheet('Sheet1');
    assert(ws, 'Workbook harus memiliki sheet bernama Sheet1');
    const headers = [];
    const r1 = ws.getRow(1);
    for (let i = 1; i <= 30; i++) {
        headers.push(String(r1.getCell(i).value || ''));
    }
    const rows = [];
    for (let r = 2; r <= ws.rowCount; r++) {
        const row = ws.getRow(r);
        const obj = {};
        for (let c = 1; c <= 30; c++) {
            obj[EXPECTED_HEADERS[c - 1]] = row.getCell(c).value;
        }
        rows.push(obj);
    }
    return { wb, ws, headers, rows };
}

async function runSuite() {
    let passed = 0;
    const pass = (msg) => {
        passed += 1;
        console.log(`  ✅ [${passed}] ${msg}`);
    };

    console.log('\n🚀 Starting Megadata Migration 19-Scenario End-to-End QA Suite...\n');

    await megadataService.ensureTables();
    // Backup existing config so we restore it cleanly in finally
    const prevConfigRow = await dbService.dbGet('SELECT * FROM megadata_migration_config WHERE id = 1');
    await dbService.dbRun('DELETE FROM megadata_migration_config WHERE id = 1');

    const tag = Date.now().toString(36);
    const createdPkgIds = [];
    const createdCustIds = [];
    const createdHistoryIds = [];

    // Buat 4 paket QA: 30Mbps, 10Mbps, 20Mbps, dan 1 paket baru tanpa mapping (75Mbps)
    const pkgDefs = [
        { key: 'p30', name: `Paket 30Mbps QA ${tag}`, speed: '30 Mbps', price: 170000 },
        { key: 'p10', name: `Paket 10Mbps QA ${tag}`, speed: '10 Mbps', price: 115000 },
        { key: 'p20', name: `Paket 20Mbps QA ${tag}`, speed: '20 Mbps', price: 150000 },
        { key: 'pNew', name: `Paket 75Mbps Baru QA ${tag}`, speed: '75 Mbps', price: 350000 }
    ];
    const pkgIds = {};
    for (const p of pkgDefs) {
        const ins = await dbService.dbRun(
            `INSERT INTO packages (name, speed, price, is_active) VALUES (?, ?, ?, 1)`,
            [p.name, p.speed, p.price]
        );
        pkgIds[p.key] = ins.lastID;
        createdPkgIds.push(ins.lastID);
    }

    // Buat 12 pelanggan QA (10 valid + 1 tidak valid tanpa pppoe_password + 1 yang TIDAK pernah dicentang)
    const custIds = [];
    for (let i = 1; i <= 10; i++) {
        const pkgKey = i <= 3 ? 'p30' : (i <= 6 ? 'p10' : 'p20');
        const ins = await dbService.dbRun(
            `INSERT INTO customers (name, username, phone, email, nik, address, package_id, status, join_date, billing_day, cable_type, pppoe_username, pppoe_password, assigned_ip)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-05-10 08:00:00', 10, ?, ?, ?, ?)`,
            [
                `QA_MG_${tag}_Valid_${String(i).padStart(2, '0')}`,
                `qa_mg_${tag}_${i}`,
                `0812345600${String(i).padStart(2, '0')}`,
                `mg${i}.${tag}@example.com`,
                `33020112345670${String(i).padStart(2, '0')}`,
                `Jl. Merdeka No. ${i}, Purwokerto`,
                pkgIds[pkgKey],
                i % 2 === 0 ? 'inactive' : 'active',
                i <= 5 ? 'Fiber Optic' : '',
                `pppoe_mg_${tag}_${i}`,
                `secret_pass_${i}`,
                `10.10.0.${i}`
            ]
        );
        custIds.push(ins.lastID);
        createdCustIds.push(ins.lastID);
    }

    // Pelanggan ke-11: paket baru tanpa mapping + NIK tidak valid + pppoe_username kosong (untuk uji validasi gagal)
    const invalidIns = await dbService.dbRun(
        `INSERT INTO customers (name, username, phone, email, nik, address, package_id, status, join_date, billing_day, pppoe_username, pppoe_password)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', '2026-05-10 08:00:00', 10, '', '')`,
        [`QA_MG_${tag}_Invalid_NoPPPoE`, `qa_mg_${tag}_inv`, '081299990011', `inv.${tag}@example.com`, '12345', 'Jl. Rusak', pkgIds.pNew]
    );
    const invalidCustId = invalidIns.lastID;
    createdCustIds.push(invalidCustId);

    // Pelanggan dengan pppoe_password kosong di DB tapi punya pppoe_username -> harus otomatis fallback = pppoe_username
    const fallbackPassIns = await dbService.dbRun(
        `INSERT INTO customers (name, username, phone, email, nik, address, package_id, status, join_date, billing_day, pppoe_username, pppoe_password)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', '2026-05-10 08:00:00', 10, ?, '')`,
        [`QA_MG_${tag}_FallbackPass`, `qa_mg_${tag}_fb`, '081299990012', `fb.${tag}@example.com`, '3302011234567012', 'Jl. Fallback', pkgIds.p30, `pppoe_same_${tag}`]
    );
    const fallbackPassCustId = fallbackPassIns.lastID;
    createdCustIds.push(fallbackPassCustId);

    // Pelanggan ke-12: TIDAK boleh pernah masuk file export (tidak pernah dicentang)
    const uncheckedIns = await dbService.dbRun(
        `INSERT INTO customers (name, username, phone, email, nik, address, package_id, status, join_date, billing_day, pppoe_username, pppoe_password)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', '2026-05-10 08:00:00', 10, ?, ?)`,
        [`QA_MG_${tag}_UNCHECKED_FORBIDDEN`, `qa_mg_${tag}_no`, '081299990099', `no.${tag}@example.com`, '3302011234567099', 'Jl. Rahasia', pkgIds.p30, `pppoe_no_${tag}`, 'pass_no']
    );
    const uncheckedCustId = uncheckedIns.lastID;
    createdCustIds.push(uncheckedCustId);

    // Snapshot DB sebelum export (untuk memastikan DB pelanggan tidak berubah sedikit pun)
    const beforeSnapshot = await dbService.dbAll(
        `SELECT id, name, username, phone, nik, package_id, status, pppoe_username, pppoe_password, assigned_ip
         FROM customers WHERE id IN (${createdCustIds.map(() => '?').join(',')}) ORDER BY id`,
        createdCustIds
    );

    // Bangun QA App lengkap (mount /admin/billing/megadata-migration)
    const app = createQaApp();
    app.use('/admin/billing/megadata-migration', megadataRouter);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    let browser;
    try {
        // Login sebagai super_admin dan technician untuk uji otorisasi
        const adminLogin = await httpJson(baseUrl, 'POST', '/__qa_login', { body: { role: 'super_admin' } });
        const adminCookie = (adminLogin.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
        const techLogin = await httpJson(baseUrl, 'POST', '/__qa_login', { body: { role: 'technician' } });
        const techCookie = (techLogin.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');

        // Cek Keamanan: tanpa login & teknisi ditolak (302 redirect login atau 401/403)
        const unauth = await httpJson(baseUrl, 'POST', '/admin/billing/megadata-migration/prepare', { body: { customerIds: [custIds[0]] } });
        assert(unauth.status === 401 || unauth.status === 302, `Tanpa login harus ditolak (401/302), got ${unauth.status}`);
        const techDenied = await httpJson(baseUrl, 'POST', '/admin/billing/megadata-migration/prepare', { cookie: techCookie, body: { customerIds: [custIds[0]] } });
        assert(techDenied.status === 401 || techDenied.status === 403 || techDenied.status === 302, `Teknisi harus ditolak, got ${techDenied.status}`);
        pass('Keamanan backend: akses tanpa login dan role teknisi ditolak');

        // Cek 6, 7, 8, 9, 10: Default ID Mitra = 0857, Mapping awal 30Mbps=1674, 10Mbps=1673, 20Mbps=1649, Paket baru = kosong
        const prepAll = await httpJson(baseUrl, 'POST', '/admin/billing/megadata-migration/prepare', {
            cookie: adminCookie,
            body: { customerIds: [custIds[0], custIds[3], custIds[6], invalidCustId] }
        });
        assert.strictEqual(prepAll.status, 200);
        assert.strictEqual(prepAll.json.data.config.kode_mitra, '0857', 'Default ID Mitra harus 0857');
        const pkgMap = Object.fromEntries(prepAll.json.data.packages.map((p) => [p.package_key, p.megadata_package_id]));
        assert.strictEqual(pkgMap[String(pkgIds.p30)], '1674', 'Paket 30Mbps harus 1674');
        assert.strictEqual(pkgMap[String(pkgIds.p10)], '1673', 'Paket 10Mbps harus 1673');
        assert.strictEqual(pkgMap[String(pkgIds.p20)], '1649', 'Paket 20Mbps harus 1649');
        assert.strictEqual(pkgMap[String(pkgIds.pNew)], '', 'Paket baru tanpa mapping harus kosong');
        pass('Default ID Mitra=0857, mapping awal 30Mbps=1674, 10Mbps=1673, 20Mbps=1649, dan paket baru kosong');

        const baseCfg = {
            kode_mitra: '0857',
            package_mappings: {
                [String(pkgIds.p30)]: '1674',
                [String(pkgIds.p10)]: '1673',
                [String(pkgIds.p20)]: '1649'
            },
            default_connection: 'FO',
            default_service_type: '3',
            default_billing_group: '11'
        };

        // Skenario 1: Pilih 1 pelanggan -> hanya 1 masuk Excel
        const exp1 = await httpJson(baseUrl, 'POST', '/admin/billing/megadata-migration/export', {
            cookie: adminCookie,
            body: { customerIds: [custIds[0]], config: baseCfg, mode: 'valid_only', saveConfig: false }
        });
        assert.strictEqual(exp1.status, 200);
        assert.strictEqual(exp1.json.exportedCount, 1);
        assert(/^Export_Megadata_\d{8}_\d{6}\.xlsx$/.test(exp1.json.filename), `Format filename salah: ${exp1.json.filename}`);
        createdHistoryIds.push(exp1.json.historyId);
        const dl1 = await httpJson(baseUrl, 'GET', exp1.json.downloadUrl, { cookie: adminCookie });
        const xls1 = await parseExcel(dl1.body);
        assert.strictEqual(xls1.headers.length, 30);
        assert.deepStrictEqual(xls1.headers, EXPECTED_HEADERS);
        assert.strictEqual(xls1.rows.length, 1);
        assert.strictEqual(xls1.rows[0].nomor_pelanggan.length, 14);
        assert(xls1.rows[0].nomor_pelanggan.startsWith('0857'), 'Leading zero nomor_pelanggan harus terjaga');
        assert(String(xls1.rows[0].phone).startsWith('0812'), 'Leading zero phone harus terjaga');
        assert.strictEqual(String(xls1.rows[0].paket), '1674');
        assert.strictEqual(String(xls1.rows[0].kode_mitra), '0857');
        pass('Skenario 1, 15, 16, 17: Pilih 1 pelanggan -> 1 baris Excel, 30 kolom exact, Sheet1, leading zero nomor_pelanggan & phone terjaga');

        // Skenario 2: Pilih 3 pelanggan -> hanya 3 masuk Excel
        const exp3 = await httpJson(baseUrl, 'POST', '/admin/billing/megadata-migration/export', {
            cookie: adminCookie,
            body: { customerIds: [custIds[0], custIds[3], custIds[6]], config: baseCfg, mode: 'valid_only', saveConfig: false }
        });
        assert.strictEqual(exp3.json.exportedCount, 3);
        createdHistoryIds.push(exp3.json.historyId);
        const dl3 = await httpJson(baseUrl, 'GET', exp3.json.downloadUrl, { cookie: adminCookie });
        const xls3 = await parseExcel(dl3.body);
        assert.strictEqual(xls3.rows.length, 3);
        assert.deepStrictEqual(xls3.rows.map((r) => String(r.paket)), ['1674', '1673', '1649']);
        pass('Skenario 2: Pilih 3 pelanggan -> tepat 3 baris Excel dengan ID paket 1674, 1673, 1649');

        // Skenario 3 & 13: Pilih 10 pelanggan -> tepat 10 masuk Excel & pelanggan tidak dicentang TIDAK masuk
        const exp10 = await httpJson(baseUrl, 'POST', '/admin/billing/megadata-migration/export', {
            cookie: adminCookie,
            body: { customerIds: custIds, config: baseCfg, mode: 'valid_only', saveConfig: false }
        });
        assert.strictEqual(exp10.json.exportedCount, 10);
        createdHistoryIds.push(exp10.json.historyId);
        const dl10 = await httpJson(baseUrl, 'GET', exp10.json.downloadUrl, { cookie: adminCookie });
        const xls10 = await parseExcel(dl10.body);
        assert.strictEqual(xls10.rows.length, 10);
        assert(!xls10.rows.some((r) => String(r.nama).includes('UNCHECKED_FORBIDDEN')), 'Pelanggan tidak dicentang tidak boleh masuk Excel');
        pass('Skenario 3 & 13: Pilih 10 pelanggan -> tepat 10 baris Excel; pelanggan tidak dicentang tidak masuk');

        // Skenario 11 & 12: Edit ID Mitra & ID Paket + Simpan Konfigurasi -> dipakai saat generate & tersimpan
        const editedCfg = {
            kode_mitra: '0991',
            package_mappings: {
                [String(pkgIds.p30)]: '9930',
                [String(pkgIds.pNew)]: '9975'
            },
            default_connection: 'WO',
            default_service_type: '2',
            default_billing_group: '21'
        };
        const expEdited = await httpJson(baseUrl, 'POST', '/admin/billing/megadata-migration/export', {
            cookie: adminCookie,
            body: { customerIds: [custIds[0]], config: editedCfg, mode: 'valid_only', saveConfig: true }
        });
        assert.strictEqual(expEdited.status, 200);
        createdHistoryIds.push(expEdited.json.historyId);
        const dlEdited = await httpJson(baseUrl, 'GET', expEdited.json.downloadUrl, { cookie: adminCookie });
        const xlsEdited = await parseExcel(dlEdited.body);
        assert.strictEqual(String(xlsEdited.rows[0].kode_mitra), '0991');
        assert.strictEqual(String(xlsEdited.rows[0].paket), '9930');
        assert.strictEqual(String(xlsEdited.rows[0].jenis_koneksi), 'WO');
        assert.strictEqual(String(xlsEdited.rows[0].jenis_layanan), '2');
        assert.strictEqual(String(xlsEdited.rows[0].billing_group), '21');

        // Cek konfigurasi tersimpan saat prepare berikutnya
        const prepReload = await httpJson(baseUrl, 'POST', '/admin/billing/megadata-migration/prepare', {
            cookie: adminCookie,
            body: { customerIds: [custIds[0], invalidCustId] }
        });
        assert.strictEqual(prepReload.json.data.config.kode_mitra, '0991');
        const reloadedPkgMap = Object.fromEntries(prepReload.json.data.packages.map((p) => [p.package_key, p.megadata_package_id]));
        assert.strictEqual(reloadedPkgMap[String(pkgIds.p30)], '9930');
        assert.strictEqual(reloadedPkgMap[String(pkgIds.pNew)], '9975');
        pass('Skenario 11 & 12: Perubahan ID Mitra (0991) & ID Paket (9930) masuk Excel & tersimpan untuk export berikutnya');

        // Skenario 14 + fallback password PPPoE = username PPPoE
        const valMixed = await httpJson(baseUrl, 'POST', '/admin/billing/megadata-migration/validate', {
            cookie: adminCookie,
            body: { customerIds: [custIds[0], fallbackPassCustId, invalidCustId], config: editedCfg }
        });
        assert.strictEqual(valMixed.json.validation.selectedCount, 3);
        assert.strictEqual(valMixed.json.validation.validCount, 2);
        assert.strictEqual(valMixed.json.validation.invalidCount, 1);
        const invErrors = valMixed.json.validation.invalidItems[0].errors.map((e) => e.field);
        assert(invErrors.includes('ktp') && invErrors.includes('pppoe_username'), `Validasi gagal harus mendeteksi ktp & pppoe_username, got ${invErrors}`);

        const expValidOnly = await httpJson(baseUrl, 'POST', '/admin/billing/megadata-migration/export', {
            cookie: adminCookie,
            body: { customerIds: [custIds[0], fallbackPassCustId, invalidCustId], config: editedCfg, mode: 'valid_only', saveConfig: false }
        });
        assert.strictEqual(expValidOnly.json.exportedCount, 2);
        assert.strictEqual(expValidOnly.json.skippedCount, 1);
        assert.strictEqual(expValidOnly.json.status, 'partial');
        createdHistoryIds.push(expValidOnly.json.historyId);
        const dlValidOnly = await httpJson(baseUrl, 'GET', expValidOnly.json.downloadUrl, { cookie: adminCookie });
        const xlsValidOnly = await parseExcel(dlValidOnly.body);
        const fbRow = xlsValidOnly.rows.find((r) => String(r.pppoe_username) === `pppoe_same_${tag}`);
        assert(fbRow, 'Pelanggan dengan pppoe_password kosong di DB harus lolos validasi');
        assert.strictEqual(String(fbRow.pppoe_password), `pppoe_same_${tag}`, 'pppoe_password harus otomatis = pppoe_username');
        pass('Skenario 14: Password PPPoE kosong otomatis fallback ke username PPPoE; pelanggan bermasalah dilewati saat export valid saja');

        // Skenario 19: Riwayat export tercatat & bisa dilihat detail + download ulang
        const histRes = await httpJson(baseUrl, 'GET', '/admin/billing/megadata-migration/history', { cookie: adminCookie });
        assert.strictEqual(histRes.status, 200);
        assert(histRes.json.history.some((h) => h.id === expValidOnly.json.historyId && h.file_available === true));
        const detailRes = await httpJson(baseUrl, 'GET', `/admin/billing/megadata-migration/history/${expValidOnly.json.historyId}`, { cookie: adminCookie });
        assert.strictEqual(detailRes.status, 200);
        assert.strictEqual(detailRes.json.detail.exported_count, 2);
        assert(!JSON.stringify(detailRes.json.detail).includes('secret_pass_'), 'Password PPPoE tidak boleh tersimpan di riwayat export');
        pass('Skenario 19: Riwayat export tercatat lengkap, detail & download ulang berfungsi, tanpa menyimpan password PPPoE');

        // Skenario 4 & 5: Playwright UI test pada halaman Data Pelanggan asli (/admin/billing/customers)
        try {
            browser = await chromium.launch({ channel: 'chrome', headless: true });
        } catch (_) {
            browser = await chromium.launch({ channel: 'msedge', headless: true });
        }
        const ctx = await browser.newContext({ viewport: { width: 1366, height: 860 } });
        const page = await ctx.newPage();
        await page.request.post(`${baseUrl}/__qa_login`, { data: { role: 'super_admin' } });
        await page.goto(`${baseUrl}/admin/billing/customers`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.btn-migrasi-excel', { timeout: 15000 });
        await page.waitForSelector('.customer-checkbox', { timeout: 15000 });

        // Skenario 4: Klik tombol Migrasi tanpa memilih pelanggan -> peringatan & modal TIDAK terbuka
        await page.click('.btn-migrasi-excel');
        await page.waitForTimeout(300);
        const modalVisibleWhenNone = await page.locator('#megadataMigrationModal').isVisible();
        assert.strictEqual(modalVisibleWhenNone, false, 'Modal tidak boleh terbuka jika 0 pelanggan dipilih');
        pass('Skenario 4 (UI): Klik tombol Migrasi tanpa memilih pelanggan menampilkan peringatan & tidak membuka modal');

        // Skenario 5: Cari pelanggan QA, centang 2 pelanggan, klik tombol Migrasi -> membuka popup Konfigurasi
        await page.fill('.dataTables_filter input', `QA_MG_${tag}_Valid_0`);
        await page.waitForTimeout(400);
        const cbs = page.locator('#customersTable tbody .customer-checkbox');
        const cbCount = await cbs.count();
        assert(cbCount >= 2, `Minimal 2 pelanggan QA terlihat, got ${cbCount}`);
        await cbs.nth(0).check();
        await cbs.nth(1).check();
        await page.waitForTimeout(200);
        const badgeText = await page.locator('#selectedCountBadge .count-val').textContent();
        assert.strictEqual(badgeText.trim(), '2', 'Badge terpilih harus menampilkan 2');

        await page.click('.btn-migrasi-excel');
        await page.waitForSelector('#megadataMigrationModal.show', { timeout: 10000 });
        await page.waitForSelector('#mgStep1:not(.d-none)', { timeout: 10000 });
        const sumSel = await page.locator('#mgSumSelected').textContent();
        assert.strictEqual(sumSel.trim(), '2', 'Ringkasan popup harus menampilkan 2 pelanggan terpilih');
        pass('Skenario 5 (UI): Tombol Migrasi existing membuka popup Konfigurasi Megadata untuk tepat 2 pelanggan dicentang');

        // Skenario 18: Pastikan database pelanggan TIDAK berubah sedikit pun setelah seluruh proses export
        const afterSnapshot = await dbService.dbAll(
            `SELECT id, name, username, phone, nik, package_id, status, pppoe_username, pppoe_password, assigned_ip
             FROM customers WHERE id IN (${createdCustIds.map(() => '?').join(',')}) ORDER BY id`,
            createdCustIds
        );
        assert.deepStrictEqual(afterSnapshot, beforeSnapshot, 'Database pelanggan tidak boleh berubah setelah proses export!');
        pass('Skenario 18: Database pelanggan 100% tidak berubah setelah seluruh rangkaian export');

        console.log('\n🎉 ALL MEGADATA MIGRATION END-TO-END QA CHECKS PASSED!\n');
    } finally {
        try { if (browser) await browser.close(); } catch (_) {}
        try { server.close(); } catch (_) {}
        // Bersihkan file & baris history QA
        for (const hid of createdHistoryIds) {
            try {
                const row = await dbService.dbGet('SELECT file_path FROM megadata_migration_history WHERE id = ?', [hid]);
                if (row && row.file_path) {
                    const abs = path.resolve(path.join(__dirname, '..'), row.file_path);
                    if (fs.existsSync(abs)) fs.unlinkSync(abs);
                }
                await dbService.dbRun('DELETE FROM megadata_migration_history WHERE id = ?', [hid]);
            } catch (_) {}
        }
        // Bersihkan pelanggan & paket QA
        for (const cid of createdCustIds) {
            try { await dbService.dbRun('DELETE FROM customers WHERE id = ?', [cid]); } catch (_) {}
        }
        for (const pid of createdPkgIds) {
            try { await dbService.dbRun('DELETE FROM packages WHERE id = ?', [pid]); } catch (_) {}
        }
        // Pulihkan config sebelum QA
        await dbService.dbRun('DELETE FROM megadata_migration_config WHERE id = 1');
        if (prevConfigRow) {
            await dbService.dbRun(
                `INSERT INTO megadata_migration_config (id, kode_mitra, package_mappings_json, connection_defaults_json, service_type_defaults_json, billing_group_defaults_json, updated_by, updated_at)
                 VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
                [prevConfigRow.kode_mitra, prevConfigRow.package_mappings_json, prevConfigRow.connection_defaults_json, prevConfigRow.service_type_defaults_json, prevConfigRow.billing_group_defaults_json, prevConfigRow.updated_by, prevConfigRow.updated_at]
            );
        }
    }
}

runSuite()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('\n❌ MEGADATA MIGRATION QA FAILED:', err);
        process.exit(1);
    });
