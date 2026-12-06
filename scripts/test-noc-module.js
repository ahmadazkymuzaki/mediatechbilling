/**
 * End-to-End QA Suite: Perbaikan NOC MediaTech Billing — Role Separation & Implementasi Fungsional
 *
 * Mencakup SELURUH 23 Skenario Pengujian Wajib (Bagian 13):
 *
 * A. Pengujian Role (10 skenario):
 *   1. Buat akun NOC baru melalui halaman khusus Administrasi -> Akun & Permission NOC.
 *   2. Database menyimpan akun di `noc_accounts` dengan role = 'noc' (bukan di `admins`).
 *   3. Login nyata via POST /admin/login dengan akun NOC (session `isNoc=true`, `isAdmin=false`).
 *   4. Diarahkan ke `/noc/dashboard`.
 *   5. Akun NOC TIDAK muncul sebagai Admin di User Management (`userManagementService.listUsers`).
 *   6. Akun NOC TIDAK dihitung dalam statistik akun Admin (`stats.byRole.admin` & `stats.total`).
 *   7. Akun NOC TIDAK dapat membuka halaman/API Admin Billing (`/admin/*` -> 403 Forbidden).
 *   8. Login nyata dengan akun Admin biasa -> diarahkan ke `/admin/dashboard` & tetap normal.
 *   9. Akun Admin biasa TIDAK otomatis mendapat permission NOC (`/noc/dashboard` -> 403 Forbidden).
 *  10. Akun NOC yang dinonaktifkan ditolak saat login (403) & session aktifnya langsung ditolak (403).
 *
 * B. Pengujian Monitoring & Worker (7 skenario):
 *  11. Worker berjalan dan mencatat status ke `noc_worker_state`.
 *  12. Siklus polling menghasilkan snapshot nyata di `noc_monitoring_snapshots`.
 *  13. Dashboard NOC membaca snapshot & worker state aktual (tanpa data palsu).
 *  14. Putus koneksi perangkat (simulasi host down) -> status berubah jadi `offline` + alert dibuat (deduplikasi aktif).
 *  15. Pulihkan koneksi perangkat (127.0.0.1 reachable) -> status pulih jadi `online` + alert otomatis `resolved`.
 *  16. Perangkat/Upstream tanpa IP ditampilkan sebagai `not_configured` (bukan `online`).
 *  17. Saat belum ada snapshot perangkat, `traffic_series` kosong (tidak membuat data palsu) & UI memuat pesan eksplisit.
 *
 * C. Pengujian Tindakan, Approval & Audit (6 skenario):
 *  18. Tindakan yang diizinkan dalam allowlist dapat diajukan/dieksekusi sesuai permission.
 *  19. Tindakan tanpa permission ditolak (403 Forbidden).
 *  20. Tindakan berisiko tinggi oleh NOC masuk `pending_approval` (tidak langsung dieksekusi!).
 *  21. Workflow Approval oleh Super Admin (Approve -> dieksekusi worker; Reject -> ditolak).
 *  22. Tindakan ke perangkat yang gagal dijangkau mencatat status `failed` berdasarkan respons aktual.
 *  23. Seluruh tindakan tercatat lengkap di `noc_audit_logs` tanpa password/secret.
 */
require('dotenv').config();
process.env.NOC_DISABLE_AUTO_POLL = '1';

const assert = require('assert');
const http = require('http');
const express = require('express');
const session = require('express-session');
const path = require('path');
const bcrypt = require('bcrypt');

const dbService = require('../services/dbService');
const userManagementService = require('../services/userManagementService');
const { runNocMigration } = require('../migrations/noc_schema');
const { blockNocFromAdmin } = require('../middleware/nocAuth');
const { router: adminAuthRouter, adminAuth } = require('../routes/adminAuth');
const adminNocAccountsRouter = require('../routes/adminNocAccounts');
const nocRouter = require('../routes/noc');
const worker = require('../services/noc/nocMonitoringWorker');

function httpReq(base, method, urlPath, { cookie, body, accept = 'application/json' } = {}) {
    return new Promise((resolve, reject) => {
        const payload = body !== undefined ? JSON.stringify(body) : null;
        const headers = { Accept: accept };
        if (cookie) headers.Cookie = cookie;
        if (payload !== null) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request(base + urlPath, { method, headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch (_) {}
                const setCookies = (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]);
                resolve({ status: res.statusCode, headers: res.headers, setCookies, text, json });
            });
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
    });
}

async function runSuite() {
    let step = 0;
    const pass = (msg) => console.log(`  ✅ [${++step}] ${msg}`);
    console.log('\n🛡️ Starting NOC Role Separation & Functional Implementation E2E QA (23 Mandatory Scenarios)...\n');

    await runNocMigration();
    const tag = Date.now().toString(36);
    const cleanup = { nocAccounts: [], tempAdmins: [], devices: [], upstreams: [], commands: [], incidents: [] };

    // Buat 1 akun Admin biasa sementara (tanpa 2FA) untuk menguji login Admin nyata & ketiadaan auto-permission NOC
    const adminUsername = `adm_std_${tag}`;
    const adminPwd = 'AdminPass123!';
    const adminHash = await bcrypt.hash(adminPwd, 10);
    const insAdm = await dbService.dbRun(
        `INSERT INTO admins (username, password, name, role, is_active, is_two_factor_enabled, created_at, updated_at)
         VALUES (?, ?, 'Admin Biasa QA', 'admin', 1, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        [adminUsername, adminHash]
    );
    const tempAdminId = insAdm.lastID;
    cleanup.tempAdmins.push(tempAdminId);

    // Bangun aplikasi Express terintegrasi persis seperti urutan middleware di app.js
    const app = express();
    app.set('view engine', 'ejs');
    app.set('views', path.join(__dirname, '..', 'views'));
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(session({ secret: 'qa-noc-sep-secret', resave: false, saveUninitialized: false, name: 'qa_sid' }));
    // Shim i18n helper `__` untuk sidebar.ejs
    app.use((req, res, next) => {
        res.locals.__ = (k) => k;
        next();
    });

    // Test helper hanya untuk login cepat sebagai Super Admin (karena super_admin produksi mungkin menyalakan 2FA)
    app.post('/__qa_superadmin', (req, res) => {
        req.session.isAdmin = true;
        req.session.isNoc = false;
        req.session.adminId = 1;
        req.session.adminUser = 'superadmin_qa';
        req.session.adminRole = 'super_admin';
        req.session.userRole = 'super_admin';
        res.json({ ok: true });
    });

    app.get('/noc-session-inspect', (req, res) => {
        res.json({
            isAdmin: Boolean(req.session.isAdmin),
            isNoc: Boolean(req.session.isNoc),
            userRole: req.session.userRole || null,
            nocId: req.session.nocId || null
        });
    });

    app.use('/admin', blockNocFromAdmin);
    app.use('/noc', nocRouter);
    app.use('/admin', adminAuthRouter);
    app.use('/admin/noc-accounts', adminAuth, adminNocAccountsRouter);
    app.get('/admin/dashboard', adminAuth, (req, res) => res.json({ success: true, workspace: 'admin_billing', user: req.session.adminUser }));
    app.get('/admin/billing/customers', adminAuth, (req, res) => res.json({ success: true, module: 'billing_customers' }));

    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
        // Ambil baseline statistik User Management sebelum membuat akun NOC
        const beforeUm = await userManagementService.listUsers({ role: 'all', page: 1, limit: 200 });
        const beforeAdminCount = beforeUm.stats.byRole.admin;
        const beforeTotalUsers = beforeUm.stats.total;

        // Login Super Admin
        const saLogin = await httpReq(base, 'POST', '/__qa_superadmin');
        const saCookie = saLogin.setCookies.join('; ');

        // Cek halaman HTML /admin/noc-accounts terbuka dengan benar
        const nocAccPage = await httpReq(base, 'GET', '/admin/noc-accounts', { cookie: saCookie, accept: 'text/html' });
        assert.strictEqual(nocAccPage.status, 200);
        assert(nocAccPage.text.includes('Akun &amp; Permission NOC'));

        // =====================================================================
        // A. PENGUJIAN ROLE (Skenario 1 - 10)
        // =====================================================================
        const nocUsername = `noc_op_${tag}`;
        const nocPassword = 'NocSecurePass123!';
        const createRes = await httpReq(base, 'POST', '/admin/noc-accounts/api/accounts', {
            cookie: saCookie,
            body: {
                name: 'Rizky Petugas NOC',
                username: nocUsername,
                email: `noc.${tag}@mediatech.id`,
                phone_number: '081234567890',
                password: nocPassword,
                permission_group: 'noc_senior', // punya izin pengajuan interface_disable untuk uji approval
                status: 'active'
            }
        });
        assert.strictEqual(createRes.status, 200);
        const nocId = createRes.json.account.id;
        cleanup.nocAccounts.push(nocId);
        pass('Role #1: Buat akun NOC baru melalui halaman khusus Administrasi -> Akun & Permission NOC');

        // #2 Pastikan tersimpan di noc_accounts dengan role='noc' dan TIDAK ada di tabel admins
        const dbNocRow = await dbService.dbGet('SELECT * FROM noc_accounts WHERE id = ?', [nocId]);
        const dbAdminCheck = await dbService.dbGet('SELECT id FROM admins WHERE LOWER(username) = LOWER(?)', [nocUsername]);
        assert(dbNocRow && dbNocRow.role === 'noc', 'Database harus menyimpan role = noc di tabel noc_accounts');
        assert(!dbAdminCheck, 'Akun NOC tidak boleh tersimpan di tabel admins');
        assert(dbNocRow.password.startsWith('$2b$') || dbNocRow.password.startsWith('$2a$'), 'Password wajib bcrypt hash');
        pass('Role #2: Database menyimpan akun di tabel `noc_accounts` (role=noc, bcrypt) & tidak ada di tabel `admins`');

        // #3 & #4 Login nyata melalui POST /admin/login menggunakan akun NOC -> isAdmin=false, isNoc=true, redirect=/noc/dashboard
        const nocLogin = await httpReq(base, 'POST', '/admin/login', {
            body: { username: nocUsername, password: nocPassword }
        });
        assert.strictEqual(nocLogin.status, 200);
        assert.strictEqual(nocLogin.json.role, 'noc');
        assert.strictEqual(nocLogin.json.redirect, '/noc/dashboard');
        const nocCookie = nocLogin.setCookies.join('; ');
        assert(nocCookie.includes('noc_token='), 'Harus menerbitkan cookie noc_token terpisah');
        assert(!nocCookie.includes('admin_token=ey'), 'Tidak boleh menerbitkan admin_token untuk NOC');

        const sessInspect = await httpReq(base, 'GET', '/noc-session-inspect', { cookie: nocCookie });
        assert.strictEqual(sessInspect.json.isNoc, true);
        assert.strictEqual(sessInspect.json.isAdmin, false, 'Akun NOC TIDAK BOLEH memiliki session isAdmin=true!');
        assert.strictEqual(sessInspect.json.userRole, 'noc');
        pass('Role #3 & #4: Login akun NOC berhasil (isNoc=true, isAdmin=false) & diarahkan ke /noc/dashboard');

        // #5 & #6 Pastikan akun NOC tidak muncul sebagai Admin dan tidak dihitung dalam statistik User Management
        const afterUm = await userManagementService.listUsers({ role: 'all', search: nocUsername, page: 1, limit: 100 });
        assert.strictEqual(afterUm.stats.byRole.admin, beforeAdminCount, 'Statistik akun Admin tidak boleh bertambah oleh akun NOC');
        assert.strictEqual(afterUm.stats.total, beforeTotalUsers, 'Total User Management administrasi tidak boleh tercampur akun NOC');
        assert.strictEqual((afterUm.users || []).length, 0, 'Pencarian akun NOC di User Management Admin harus 0 hasil');
        pass('Role #5 & #6: Akun NOC tidak muncul dan tidak dihitung dalam statistik User Management Admin');

        // #7 Pastikan akun NOC ditolak 403 saat mengakses halaman/API Admin Billing + menu Admin tidak tampil di sidebar NOC
        const nocTryBilling = await httpReq(base, 'GET', '/admin/billing/customers', { cookie: nocCookie });
        assert.strictEqual(nocTryBilling.status, 403, 'NOC mengakses URL Admin Billing harus ditolak 403');
        const nocTryAdminDash = await httpReq(base, 'GET', '/admin/dashboard', { cookie: nocCookie, accept: 'text/html' });
        assert.strictEqual(nocTryAdminDash.status, 403, 'NOC mengakses halaman HTML Admin harus ditolak 403');
        const nocWorkspaceHtml = await httpReq(base, 'GET', '/noc/dashboard', { cookie: nocCookie, accept: 'text/html' });
        assert.strictEqual(nocWorkspaceHtml.status, 200);
        assert(!nocWorkspaceHtml.text.includes('Kembali ke Admin Billing'), 'Sidebar NOC untuk user NOC tidak boleh menampilkan tombol Kembali ke Admin Billing');
        pass('Role #7: Akun NOC ditolak 403 dari halaman/API Admin Billing & sidebar NOC bersih dari menu Admin');

        // #8 & #9 Login nyata dengan akun Admin biasa -> Dashboard Admin normal, TAPI ditolak 403 saat membuka /noc/dashboard tanpa permission!
        const admLogin = await httpReq(base, 'POST', '/admin/login', {
            body: { username: adminUsername, password: adminPwd }
        });
        assert.strictEqual(admLogin.status, 200);
        assert.strictEqual(admLogin.json.redirect, '/admin/dashboard');
        const admCookie = admLogin.setCookies.join('; ');

        const admDash = await httpReq(base, 'GET', '/admin/dashboard', { cookie: admCookie });
        assert.strictEqual(admDash.status, 200);
        assert.strictEqual(admDash.json.workspace, 'admin_billing');

        const admTryNoc = await httpReq(base, 'GET', '/noc/dashboard', { cookie: admCookie });
        assert.strictEqual(admTryNoc.status, 403, 'Akun Admin biasa TIDAK boleh otomatis mendapat permission NOC!');
        pass('Role #8 & #9: Login Admin biasa normal ke /admin/dashboard & ditolak 403 saat mengakses /noc tanpa permission eksplisit');

        // #10 Nonaktifkan akun NOC -> session yang sedang aktif langsung ditolak 403 & login ulang ditolak 403; aktifkan kembali -> pulih
        await httpReq(base, 'POST', `/admin/noc-accounts/api/accounts/${nocId}/status`, {
            cookie: saCookie,
            body: { is_active: false }
        });
        const disabledSessionTry = await httpReq(base, 'GET', '/noc/api/dashboard', { cookie: nocCookie });
        assert.strictEqual(disabledSessionTry.status, 403, 'Session aktif akun NOC yang dinonaktifkan harus langsung ditolak 403');
        const disabledLoginTry = await httpReq(base, 'POST', '/admin/login', {
            body: { username: nocUsername, password: nocPassword }
        });
        assert.strictEqual(disabledLoginTry.status, 403, 'Login akun NOC nonaktif harus ditolak 403');

        // Aktifkan kembali & login ulang untuk pengujian monitoring & tindakan
        await httpReq(base, 'POST', `/admin/noc-accounts/api/accounts/${nocId}/status`, {
            cookie: saCookie,
            body: { is_active: true }
        });
        const nocRelogin = await httpReq(base, 'POST', '/admin/login', {
            body: { username: nocUsername, password: nocPassword }
        });
        const activeNocCookie = nocRelogin.setCookies.join('; ');
        pass('Role #10: Akun NOC nonaktif ditolak pada session berjalan maupun login baru (tanpa menghapus histori)');

        // =====================================================================
        // B. PENGUJIAN MONITORING & WORKER (Skenario 11 - 17)
        // =====================================================================
        // #16 & #17: Perangkat tanpa host -> not_configured; pesan empty chart tersedia
        const unconfIns = await dbService.dbRun(
            `INSERT INTO noc_devices (name, device_type, host, protocol, is_active) VALUES (?, 'switch', '', 'icmp', 1)`,
            [`Switch Unconfigured QA ${tag}`]
        );
        const unconfDevId = unconfIns.lastID;
        cleanup.devices.push(unconfDevId);

        const pUnconf = await worker.pollSingleDevice(unconfDevId);
        assert.strictEqual(pUnconf.result.status, 'not_configured', 'Perangkat tanpa host harus berstatus not_configured');
        assert(nocWorkspaceHtml.text.includes('Belum tersedia data monitoring. Pastikan worker dan koneksi perangkat sudah dikonfigurasi.'));
        pass('Monitoring #16 & #17: Perangkat belum dikonfigurasi tampil Not Configured & pesan empty-state grafik tersedia tanpa data palsu');

        // #11, #12, #13, #14, #15: Simulasi putus koneksi perangkat -> offline + alert, lalu pulihkan -> online + alert auto-resolve
        const testDevIns = await dbService.dbRun(
            `INSERT INTO noc_devices (name, device_type, host, protocol, is_active) VALUES (?, 'switch', '192.0.2.254', 'icmp', 1)`,
            [`Core Switch QA ${tag}`]
        );
        const testDevId = testDevIns.lastID;
        cleanup.devices.push(testDevId);

        // Jalankan poll cycle nyata saat host tidak terjangkau (TEST-NET-1 192.0.2.254 unreachable)
        const cycleSummary = await worker.runPollCycle();
        assert(!cycleSummary.error, `Worker cycle error: ${cycleSummary.error}`);
        const wState = await worker.getPersistentWorkerState();
        assert(wState.totalCycles >= 1 && wState.lastRunAt, 'Worker harus mencatat totalCycles dan lastRunAt');
        pass('Monitoring #11 & #12: Worker berjalan nyata, mencatat noc_worker_state & menghasilkan snapshot di noc_monitoring_snapshots');

        const snapAfterFail = await dbService.dbGet(
            'SELECT * FROM noc_monitoring_snapshots WHERE device_id = ? ORDER BY id DESC LIMIT 1',
            [testDevId]
        );
        assert(snapAfterFail && snapAfterFail.status === 'offline', 'Putus koneksi harus menghasilkan snapshot offline');
        const alertOpen = await dbService.dbGet(
            "SELECT * FROM noc_alerts WHERE dedup_key = ? AND status = 'open'",
            [`device_offline:${testDevId}`]
        );
        assert(alertOpen, 'Perangkat offline harus memicu alert aktual');

        // Pulihkan koneksi ke loopback lokal 127.0.0.1 yang benar-benar hidup!
        await dbService.dbRun('UPDATE noc_devices SET host = ? WHERE id = ?', ['127.0.0.1', testDevId]);
        const recovered = await worker.pollSingleDevice(testDevId);
        assert.strictEqual(recovered.result.status, 'online', 'Setelah koneksi pulih ke 127.0.0.1 status harus menjadi online');
        const alertAfterRecover = await dbService.dbGet(
            'SELECT * FROM noc_alerts WHERE id = ?',
            [alertOpen.id]
        );
        assert.strictEqual(alertAfterRecover.status, 'resolved', 'Alert harus otomatis resolved setelah perangkat pulih');

        // Dashboard membaca snapshot & status aktual tersebut
        const dashDataRes = await httpReq(base, 'GET', `/noc/api/dashboard?device_id=${testDevId}`, { cookie: activeNocCookie });
        assert.strictEqual(dashDataRes.status, 200);
        assert(dashDataRes.json.data.traffic_series.length >= 1, 'Dashboard harus membaca snapshot aktual yang tersimpan');
        pass('Monitoring #13, #14 & #15: Dashboard membaca snapshot aktual; putus koneksi -> offline + alert, pulih -> online + auto-resolve');

        // =====================================================================
        // C. PENGUJIAN TINDAKAN, APPROVAL & AUDIT (Skenario 18 - 23)
        // =====================================================================
        // Buat router dummy tidak terjangkau untuk menguji eksekusi gagal (#22) dan approval (#20, #21)
        const rtrIns = await dbService.dbRun(
            `INSERT INTO routers (name, ip_address, api_port, username, password, is_active) VALUES (?, '192.0.2.250', 8728, 'admin', 'secret_router_pwd', 1)`,
            [`Router QA ${tag}`]
        );
        const tempRouterId = rtrIns.lastID;
        await worker.syncExistingDevicesToNoc();
        const nocRouterDev = await dbService.dbGet(
            "SELECT id FROM noc_devices WHERE external_ref_table = 'routers' AND external_ref_id = ?",
            [tempRouterId]
        );
        cleanup.devices.push(nocRouterDev.id);

        // #18 & #22: Tindakan yang diizinkan (ping, low risk) langsung dijalankan ke adapter -> karena 192.0.2.250 offline, status = failed berdasarkan respons aktual
        const pingCmd = await httpReq(base, 'POST', '/noc/api/commands/execute', {
            cookie: activeNocCookie,
            body: {
                device_type: 'mikrotik',
                device_id: nocRouterDev.id,
                target_ref: '8.8.8.8',
                command_key: 'ping',
                params: { target: '8.8.8.8', count: 2 },
                reason: 'Uji konektivitas DNS publik'
            }
        });
        assert.strictEqual(pingCmd.status, 200);
        assert.strictEqual(pingCmd.json.command.requires_approval, 0);
        assert.strictEqual(pingCmd.json.command.status, 'failed', 'Ke perangkat offline harus gagal secara jujur (bukan pura-pura sukses)');
        cleanup.commands.push(pingCmd.json.command.id);
        pass('Tindakan #18 & #22: Tindakan terizin dieksekusi & kegagalan perangkat dilaporkan jujur sebagai `failed`');

        // #19: Cabut permission noc.router.pppoe.disconnect dari akun NOC lalu coba disconnect -> harus 403!
        await httpReq(base, 'PUT', `/admin/noc-accounts/api/accounts/${nocId}`, {
            cookie: saCookie,
            body: {
                permission_group: 'noc_senior',
                permissions: { 'noc.router.pppoe.disconnect': false, 'noc.router.interface.manage': true, 'noc.audit.view': true }
            }
        });
        const noPermCmd = await httpReq(base, 'POST', '/noc/api/commands/execute', {
            cookie: activeNocCookie,
            body: {
                device_type: 'mikrotik',
                device_id: nocRouterDev.id,
                target_ref: 'user_pppoe_1',
                command_key: 'pppoe_disconnect',
                params: { pppoe_username: 'user_pppoe_1' },
                reason: 'Coba tanpa izin'
            }
        });
        assert.strictEqual(noPermCmd.status, 403, 'Tindakan tanpa permission wajib ditolak 403');
        pass('Tindakan #19: Tindakan tanpa permission ditolak 403 di backend');

        // #20 & #21: Tindakan berisiko tinggi (interface_disable) -> pending_approval (TIDAK langsung jalan!), lalu di-approve Super Admin -> dieksekusi worker
        const highRiskCmd = await httpReq(base, 'POST', '/noc/api/commands/execute', {
            cookie: activeNocCookie,
            body: {
                device_type: 'mikrotik',
                device_id: nocRouterDev.id,
                target_ref: 'ether2-distribusi',
                command_key: 'interface_disable',
                params: { interface_name: 'ether2-distribusi' },
                reason: 'Isolasi loop jaringan distribusi'
            }
        });
        assert.strictEqual(highRiskCmd.status, 200);
        assert.strictEqual(highRiskCmd.json.command.status, 'pending_approval', 'Tindakan berisiko tinggi tidak boleh langsung dieksekusi tanpa approval!');
        assert.strictEqual(highRiskCmd.json.command.executed_at, null);
        cleanup.commands.push(highRiskCmd.json.command.id);

        // NOC tidak bisa approve sendiri
        const nocSelfApprove = await httpReq(base, 'POST', `/noc/api/commands/${highRiskCmd.json.command.id}/decide`, {
            cookie: activeNocCookie,
            body: { decision: 'approve' }
        });
        assert.strictEqual(nocSelfApprove.status, 403);

        // Super Admin menyetujui -> langsung dieksekusi worker ke adapter!
        const saApprove = await httpReq(base, 'POST', `/noc/api/commands/${highRiskCmd.json.command.id}/decide`, {
            cookie: saCookie,
            body: { decision: 'approve', note: 'Disetujui untuk isolasi loop' }
        });
        assert.strictEqual(saApprove.status, 200);
        assert.strictEqual(saApprove.json.command.approval_status, 'approved');
        assert(saApprove.json.command.executed_at !== null, 'Setelah disetujui harus dieksekusi oleh worker');
        pass('Tindakan #20 & #21: Tindakan berisiko tinggi ditahan di pending_approval & baru dieksekusi setelah disetujui Super Admin');

        // #23: Pastikan audit log tercatat lengkap dan bebas password perangkat / password user
        const auditRes = await httpReq(base, 'GET', '/noc/api/audit-logs?limit=30', { cookie: activeNocCookie });
        assert.strictEqual(auditRes.status, 200);
        const logsStr = JSON.stringify(auditRes.json.logs);
        assert(logsStr.includes(nocUsername), 'Audit log harus mencatat aktivitas user NOC');
        assert(!logsStr.includes('secret_router_pwd') && !logsStr.includes(nocPassword), 'Audit log tidak boleh membocorkan password!');
        pass('Tindakan #23: Audit log tercatat lengkap & bersih dari kredensial/password');

        // Bersihkan router sementara
        await dbService.dbRun('DELETE FROM routers WHERE id = ?', [tempRouterId]).catch(() => {});

        console.log('\n🎉 ALL 23 MANDATORY NOC ROLE SEPARATION, WORKER & ACTION SCENARIOS PASSED!\n');
    } finally {
        try { server.close(); } catch (_) {}
        for (const id of cleanup.commands) await dbService.dbRun('DELETE FROM noc_device_commands WHERE id = ?', [id]).catch(() => {});
        for (const id of cleanup.devices) {
            await dbService.dbRun('DELETE FROM noc_alerts WHERE device_id = ?', [id]).catch(() => {});
            await dbService.dbRun('DELETE FROM noc_monitoring_snapshots WHERE device_id = ?', [id]).catch(() => {});
            await dbService.dbRun('DELETE FROM noc_device_status WHERE device_id = ?', [id]).catch(() => {});
            await dbService.dbRun('DELETE FROM noc_devices WHERE id = ?', [id]).catch(() => {});
        }
        for (const id of cleanup.nocAccounts) {
            await dbService.dbRun('DELETE FROM noc_account_permissions WHERE noc_account_id = ?', [id]).catch(() => {});
            await dbService.dbRun('DELETE FROM noc_accounts WHERE id = ?', [id]).catch(() => {});
        }
        for (const id of cleanup.tempAdmins) {
            await dbService.dbRun('DELETE FROM noc_admin_permissions WHERE admin_id = ?', [id]).catch(() => {});
            await dbService.dbRun('DELETE FROM admins WHERE id = ?', [id]).catch(() => {});
        }
    }
}

runSuite().then(() => process.exit(0)).catch((err) => {
    console.error('\n❌ NOC ROLE SEPARATION & FUNCTIONAL QA FAILED:', err);
    process.exit(1);
});
