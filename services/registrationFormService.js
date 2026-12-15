/**
 * Registration Form PDF Service — MediaTech Digital
 *
 * Menghasilkan "FORMULIR PENDAFTARAN PELANGGAN" (A4, siap cetak) memakai PDFKit
 * (vektor/teks asli, BUKAN screenshot HTML).
 *
 * Prinsip:
 *  - Registrasi = baris di tabel `customers` (status pending_verification /
 *    pending_approval / active / ...). PDF dapat dibuat untuk status APA PUN.
 *  - Data registrasi TIDAK pernah diubah oleh service ini (read-only terhadap customers).
 *  - Arsip berversi: setiap PDF yang dihasilkan disimpan di
 *    private_uploads/registration-forms/<customerId>/ dan dicatat di tabel
 *    `registration_form_archive`. Versi lama TIDAK pernah ditimpa; data yang berubah
 *    menghasilkan versi baru (otomatis lewat forceNew / regenerate).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PDFDocument = require('pdfkit');
const { signPdfBufferAsync } = require('./pdfSignService');
const QRCode = require('qrcode');
const billingManager = require('../config/billing');
const { parsePhone } = require('../utils/phone');

const ARCHIVE_ROOT = path.join(__dirname, '..', 'private_uploads', 'registration-forms');
const LOGO_PATH = path.join(__dirname, '..', 'public', 'img', 'logo.png');

const COLORS = {
    primary: '#0B5ED7',
    primarySoft: '#EAF2FF',
    primaryBorder: '#BFD7FA',
    navy: '#0B1220',
    ink: '#0B1220',
    body: '#334155',
    muted: '#64748b',
    line: '#cbd5e1',
    lineSoft: '#e2e8f0'
};

/* ------------------------------------------------------------------ */
/* DB helpers                                                          */
/* ------------------------------------------------------------------ */
const db = () => billingManager.db;
const dbGet = (sql, params = []) => new Promise((resolve, reject) =>
    db().get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null))));
const dbAll = (sql, params = []) => new Promise((resolve, reject) =>
    db().all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
const dbRun = (sql, params = []) => new Promise((resolve, reject) =>
    db().run(sql, params, function (err) { return err ? reject(err) : resolve(this); }));

// Naikkan angka ini setiap kali tata letak PDF berubah: dokumen arsip berlayout lama otomatis
// digantikan versi baru (arsip lama tetap tersimpan, tidak dihapus/ditimpa).
const LAYOUT_VERSION = 8; // v8: PDF 1.7 + ESIC extension + complete /DSS (Signer & TSA chain + OCSP/CRL + exact /VRI SHA-1)

let tableReady = null;
function ensureArchiveTable() {
    if (!tableReady) {
        tableReady = dbRun(`
            CREATE TABLE IF NOT EXISTS registration_form_archive (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                customer_id INTEGER NOT NULL,
                reg_number TEXT NOT NULL,
                version INTEGER NOT NULL,
                file_path TEXT NOT NULL,
                data_hash TEXT NOT NULL,
                generated_by TEXT,
                generated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (customer_id, version)
            )
        `).then(() => dbRun('ALTER TABLE registration_form_archive ADD COLUMN layout_version INTEGER DEFAULT 1').catch(() => {}))
          .then(() => dbRun('ALTER TABLE registration_form_archive ADD COLUMN signature_code TEXT').catch(() => {}))
          .then(() => dbRun(`
            CREATE TABLE IF NOT EXISTS registration_signatures (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                customer_id INTEGER NOT NULL,
                reg_number TEXT NOT NULL,
                admin_id INTEGER NOT NULL,
                admin_name TEXT NOT NULL,
                admin_role TEXT,
                signed_at TEXT NOT NULL,
                verify_code TEXT NOT NULL UNIQUE,
                revoked INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (customer_id, admin_id, signed_at)
            )
          `))
          .then(() => dbRun('CREATE INDEX IF NOT EXISTS idx_reg_signature_customer ON registration_signatures(customer_id)'))
          .then(() => dbRun('CREATE INDEX IF NOT EXISTS idx_reg_form_archive_customer ON registration_form_archive(customer_id)'))
          .catch((err) => { tableReady = null; throw err; });
    }
    return tableReady;
}

/* ------------------------------------------------------------------ */
/* Formatting helpers                                                  */
/* ------------------------------------------------------------------ */
// Helvetica (WinAnsi) hanya mendukung Latin-1 + tanda baca umum. Karakter lain diganti agar tidak rusak.
function safeText(value, fallback = '-') {
    if (value === null || value === undefined) return fallback;
    const str = String(value)
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/[\u2013\u2014]/g, '-')
        .replace(/\u2026/g, '...')
        .replace(/[\r\t]+/g, ' ')
        .replace(/[^\n\x20-\x7E\u00A0-\u00FF]/g, '?')
        .replace(/[ ]{2,}/g, ' ')
        .trim();
    return str || fallback;
}

function formatRupiah(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return '-';
    return 'Rp ' + Math.round(num).toLocaleString('id-ID');
}

const MONTHS_ID = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

function formatDateId(value) {
    if (!value) return '-';
    const m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${parseInt(m[3], 10)} ${MONTHS_ID[parseInt(m[2], 10) - 1]} ${m[1]}`;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '-';
    return `${d.getDate()} ${MONTHS_ID[d.getMonth()]} ${d.getFullYear()}`;
}

function formatDateTimeJakarta(date = new Date()) {
    const parts = new Intl.DateTimeFormat('id-ID', {
        timeZone: 'Asia/Jakarta', day: 'numeric', month: 'long', year: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: false
    }).formatToParts(date).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
    return `${parts.day} ${parts.month} ${parts.year} ${parts.hour}.${parts.minute} WIB`;
}

function buildRegNumber(customer) {
    const m = String(customer.join_date || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    const ymd = m ? `${m[1]}${m[2]}${m[3]}` : '00000000';
    return `REG-${ymd}-${String(customer.id).padStart(5, '0')}`;
}

const STATUS_LABELS = {
    pending_verification: 'Menunggu Verifikasi OTP',
    pending_approval: 'Menunggu Persetujuan Admin',
    active: 'Aktif',
    inactive: 'Tidak Aktif',
    suspended: 'Ditangguhkan (Suspend)'
};

const SOURCE_LABELS = {
    self: 'Pendaftaran Mandiri (Online)',
    technician: 'Didaftarkan Teknisi',
    whatsapp: 'WhatsApp',
    telegram: 'Telegram',
    admin: 'Didaftarkan Admin',
    agent: 'Agen / Mitra'
};

function slugify(str) {
    return safeText(str, 'pelanggan')
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
        .slice(0, 40) || 'pelanggan';
}

function getCompanyProfile() {
    let s = {};
    try { s = require('../config/settingsManager').getSettingsWithCache() || {}; } catch (_) { /* default */ }
    return {
        name: safeText(s.company_header || 'MEDIATECH DIGITAL'),
        slogan: safeText(s.company_slogan || 'Solusi Internet Terdepan'),
        address: safeText(s.contact_address || s.payment_cash_address || '', ''),
        phone: safeText(s.contact_whatsapp || s.contact_phone || '', ''),
        email: safeText(s.contact_email || '', ''),
        website: safeText(s.company_website || '', '')
    };
}

/* ------------------------------------------------------------------ */
/* Data gathering (read-only)                                          */
/* ------------------------------------------------------------------ */
async function resolveCustomerId(identifier) {
    if (identifier === null || identifier === undefined) return null;
    const raw = String(identifier).trim();
    if (/^\d+$/.test(raw)) {
        const row = await dbGet('SELECT id FROM customers WHERE id = ?', [raw]);
        if (row) return row.id;
    }
    const row = await dbGet('SELECT id FROM customers WHERE username = ? OR phone = ? OR pppoe_username = ? LIMIT 1', [raw, raw, raw]);
    return row ? row.id : null;
}

async function loadFormData(customerId) {
    const c = await dbGet(`
        SELECT c.*, p.name AS pkg_name, p.speed AS pkg_speed, p.price AS pkg_price,
               p.tax_rate AS pkg_tax_rate, p.description AS pkg_description
        FROM customers c
        LEFT JOIN packages p ON p.id = c.package_id
        WHERE c.id = ?
    `, [customerId]);
    if (!c) return null;

    let areaName = null;
    if (c.coverage_area_id) {
        try { areaName = (await dbGet('SELECT name FROM coverage_areas WHERE id = ?', [c.coverage_area_id]) || {}).name || null; } catch (_) { /* optional */ }
    }
    // Admin penyetuju (acc) -> dasar tanda tangan digital pada formulir
    const approver = await resolveApproverForCustomer(c);
    let registrar = null;
    if (c.created_by_technician_id) {
        try { registrar = (await dbGet('SELECT name FROM technicians WHERE id = ?', [c.created_by_technician_id]) || {}).name || null; } catch (_) { /* optional */ }
    }

    const phoneInfo = parsePhone(c.phone, c.phone_country_code || 'ID');
    let countryName = '';
    if (phoneInfo.country) {
        try { countryName = new Intl.DisplayNames(['id'], { type: 'region' }).of(phoneInfo.country) || phoneInfo.country; } catch (_) { countryName = phoneInfo.country; }
    }

    const price = Number(c.pkg_price);
    const taxRate = c.pkg_tax_rate === null || c.pkg_tax_rate === undefined ? 0 : Number(c.pkg_tax_rate);
    const hasPrice = Number.isFinite(price);
    const tax = hasPrice ? Math.round(price * taxRate / 100) : null;

    return {
        id: c.id,
        regNumber: buildRegNumber(c),
        joinDate: c.join_date,
        status: c.status,
        statusLabel: STATUS_LABELS[c.status] || safeText(c.status),
        name: safeText(c.name),
        nik: c.nik ? safeText(c.nik) : '',
        email: c.email ? safeText(c.email) : '',
        username: safeText(c.username),
        phoneDisplay: phoneInfo.e164
            ? `${phoneInfo.formatInternational || phoneInfo.e164}`
            : safeText(c.phone),
        phoneE164: phoneInfo.e164 || '',
        callingCode: phoneInfo.callingCode ? `+${String(phoneInfo.callingCode).replace(/^\+/, '')}` : '',
        countryName,
        address: safeText(c.address),
        coords: (c.latitude && c.longitude) ? `${Number(c.latitude).toFixed(6)}, ${Number(c.longitude).toFixed(6)}` : '',
        areaName: areaName ? safeText(areaName) : '',
        packageName: c.pkg_name ? safeText(c.pkg_name) : '',
        packageSpeed: c.pkg_speed ? safeText(c.pkg_speed) : '',
        price: hasPrice ? price : null,
        taxRate,
        tax,
        total: hasPrice ? price + tax : null,
        billingDay: c.billing_day || null,
        source: SOURCE_LABELS[c.registration_source] || (c.registration_source ? safeText(c.registration_source) : 'Admin'),
        registrar: registrar ? safeText(registrar) : '',
        isVerified: !!c.is_verified,
        approver
    };
}

const ADMIN_ROLE_LABELS = { super_admin: 'Super Admin', superadmin: 'Super Admin', owner: 'Owner', admin: 'Admin' };

function formatAdminDisplayName(a) {
    if (!a) return 'Admin';
    const raw = String(a.name && String(a.name).trim() ? a.name : (a.username || 'Admin')).trim();
    if (!raw) return 'Admin';
    if (/\s/.test(raw) || /[A-Z]/.test(raw.slice(1))) return safeText(raw, 'Admin');
    return safeText(raw.charAt(0).toUpperCase() + raw.slice(1), 'Admin');
}

async function resolveApproverForCustomer(c) {
    if (!c) return null;
    const statusLower = String(c.status || '').toLowerCase();
    const isPending = statusLower === 'pending_verification' || statusLower === 'pending_approval';
    const fallbackSignedAt = c.approval_date
        || (c.join_date ? (String(c.join_date).length > 10 ? String(c.join_date) : `${String(c.join_date).slice(0, 10)} 00:00:00`) : null);

    // 1. Jika approved_by_admin_id tercatat eksplisit di baris pelanggan
    if (c.approved_by_admin_id) {
        try {
            const a = await dbGet('SELECT id, name, username, role FROM admins WHERE id = ?', [c.approved_by_admin_id]);
            if (a) {
                return {
                    adminId: a.id,
                    name: formatAdminDisplayName(a),
                    role: ADMIN_ROLE_LABELS[String(a.role || '').toLowerCase()] || 'Admin',
                    signedAt: fallbackSignedAt
                };
            }
        } catch (_) { /* optional */ }
    }

    // Pelanggan yang masih menunggu verifikasi/persetujuan tidak boleh ditandatangani sebelum di-acc
    if (isPending) return null;

    // 2. Untuk pelanggan yang sudah aktif/disetujui tetapi data lama belum mengisi approved_by_admin_id:
    //    Cek jejak audit_logs terlebih dahulu, lalu fallback ke Super Admin utama yang aktif.
    if ((statusLower === 'active' || statusLower === 'suspended') && fallbackSignedAt) {
        try {
            const logRow = await dbGet(
                `SELECT admin_id, created_at FROM audit_logs WHERE module = 'CUSTOMER' AND target_id = ? ORDER BY id ASC LIMIT 1`,
                [String(c.id)]
            ).catch(() => null);
            if (logRow && logRow.admin_id) {
                const a = await dbGet(
                    'SELECT id, name, username, role FROM admins WHERE CAST(id AS TEXT) = ? OR LOWER(username) = LOWER(?) LIMIT 1',
                    [String(logRow.admin_id), String(logRow.admin_id)]
                );
                if (a) {
                    return {
                        adminId: a.id,
                        name: formatAdminDisplayName(a),
                        role: ADMIN_ROLE_LABELS[String(a.role || '').toLowerCase()] || 'Admin',
                        signedAt: c.approval_date || logRow.created_at || fallbackSignedAt
                    };
                }
            }
        } catch (_) { /* optional */ }

        try {
            const primaryAdmin = await dbGet(
                `SELECT id, name, username, role FROM admins
                 WHERE COALESCE(is_active, 1) = 1
                 ORDER BY CASE WHEN LOWER(role) IN ('super_admin', 'superadmin', 'owner') THEN 0 ELSE 1 END, id ASC
                 LIMIT 1`
            );
            if (primaryAdmin) {
                return {
                    adminId: primaryAdmin.id,
                    name: formatAdminDisplayName(primaryAdmin),
                    role: ADMIN_ROLE_LABELS[String(primaryAdmin.role || '').toLowerCase()] || 'Admin',
                    signedAt: fallbackSignedAt
                };
            }
        } catch (_) { /* optional */ }
    }

    return null;
}

function formatApprovalLabel(value) {
    const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
    if (!m) return '-';
    const date = `${parseInt(m[3], 10)} ${MONTHS_ID[parseInt(m[2], 10) - 1]} ${m[1]}`;
    return m[4] ? `${date} ${m[4]}.${m[5]} WIB` : date;
}

function getCompanySignLabel() {
    const raw = getCompanyProfile().name || 'MediaTech Digital';
    if (raw === raw.toUpperCase()) {
        return raw.split(/\s+/).map((w) => {
            if (w === 'MEDIATECH') return 'MediaTech';
            if (w === 'PT' || w === 'CV' || w === 'ISP') return w;
            return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
        }).join(' ');
    }
    return raw;
}

function getVerifyBaseUrl() {
    let s = {};
    try { s = require('../config/settingsManager').getSettingsWithCache() || {}; } catch (_) { /* default */ }
    return String(s.app_base_url || s.app_url || s.company_website || '').trim().replace(/\/$/, '');
}

function generateVerifyCode() {
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // tanpa karakter membingungkan (I, L, O, 0, 1)
    const bytes = crypto.randomBytes(16);
    let out = '';
    for (let i = 0; i < 16; i++) out += alphabet[bytes[i] % alphabet.length];
    return out;
}

function formatVerifyCode(code) {
    return String(code || '').replace(/(.{4})(?=.)/g, '$1-');
}

/**
 * Pastikan tanda tangan digital admin penyetuju tercatat (idempoten) lalu siapkan QR verifikasi.
 * Tanpa admin penyetuju -> formulir tetap memakai kolom tanda tangan manual (tidak ada tanda tangan palsu).
 */
async function attachSignature(data, baseUrlOverride = '') {
    if (!data || !data.approver || !data.approver.signedAt) { data.signature = null; return data; }
    await ensureArchiveTable();
    const a = data.approver;
    let row = await dbGet('SELECT * FROM registration_signatures WHERE customer_id = ? AND admin_id = ? AND signed_at = ?',
        [data.id, a.adminId, a.signedAt]);
    if (!row) {
        await dbRun(`INSERT OR IGNORE INTO registration_signatures (customer_id, reg_number, admin_id, admin_name, admin_role, signed_at, verify_code)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [data.id, data.regNumber, a.adminId, a.name, a.role, a.signedAt, generateVerifyCode()]);
        row = await dbGet('SELECT * FROM registration_signatures WHERE customer_id = ? AND admin_id = ? AND signed_at = ?',
            [data.id, a.adminId, a.signedAt]);
    } else if (row.admin_name !== a.name) {
        await dbRun('UPDATE registration_signatures SET admin_name = ?, admin_role = ? WHERE id = ?', [a.name, a.role, row.id]).catch(() => {});
        row.admin_name = a.name;
        row.admin_role = a.role;
    }
    if (!row || row.revoked) { data.signature = null; return data; }

    const base = String(baseUrlOverride || getVerifyBaseUrl() || '').trim().replace(/\/$/, '');
    const url = `${base}/verify/registrasi/${row.verify_code}`;
    let qrPng = null;
    try {
        qrPng = await QRCode.toBuffer(url, {
            margin: 1,
            width: 320,
            errorCorrectionLevel: 'M',
            color: { dark: '#0B1220', light: '#FFFFFF' }
        });
    } catch (_) { qrPng = null; }
    data.signature = {
        code: row.verify_code,
        codeLabel: formatVerifyCode(row.verify_code),
        url,
        qrPng,
        signerLabel: getCompanySignLabel(),
        adminName: row.admin_name,
        signedAtLabel: formatApprovalLabel(row.signed_at)
    };
    return data;
}

/** Verifikasi publik: dipakai halaman /verify/registrasi/:code */
async function verifySignature(rawCode) {
    const code = String(rawCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 16) return { valid: false, reason: 'format' };
    await ensureArchiveTable();
    const sig = await dbGet(`SELECT s.*, c.name AS customer_name, c.status AS customer_status
                            FROM registration_signatures s LEFT JOIN customers c ON c.id = s.customer_id
                            WHERE s.verify_code = ?`, [code]);
    if (!sig) return { valid: false, reason: 'not_found' };
    if (sig.revoked) return { valid: false, reason: 'revoked', regNumber: sig.reg_number };
    if (!sig.customer_name) return { valid: false, reason: 'customer_missing', regNumber: sig.reg_number };
    return {
        valid: true,
        code,
        codeLabel: formatVerifyCode(code),
        regNumber: sig.reg_number,
        customerNameMasked: maskName(sig.customer_name),
        customerStatusLabel: STATUS_LABELS[sig.customer_status] || safeText(sig.customer_status),
        signerLabel: getCompanySignLabel(),
        signedAtLabel: formatApprovalLabel(sig.signed_at)
    };
}

function maskName(name) {
    return String(name || '').trim().split(/\s+/).map((w) => {
        if (w.length <= 2) return `${w[0] || ''}*`;
        return `${w[0]}${'*'.repeat(Math.min(w.length - 2, 6))}${w[w.length - 1]}`;
    }).join(' ');
}

function computeDataHash(data) {
    const { id, regNumber, joinDate, status, name, nik, email, username, phoneDisplay, address, coords, areaName,
        packageName, packageSpeed, price, taxRate, billingDay, source, registrar, approver } = data;
    return crypto.createHash('sha256').update(JSON.stringify({
        id, regNumber, joinDate, status, name, nik, email, username, phoneDisplay, address, coords, areaName,
        packageName, packageSpeed, price, taxRate, billingDay, source, registrar,
        approver: approver ? { a: approver.adminId, t: approver.signedAt } : null
    })).digest('hex');
}

/* ------------------------------------------------------------------ */
/* PDF rendering (A4, PDFKit)                                          */
/* ------------------------------------------------------------------ */
const PAGE = { w: 595.28, h: 841.89, margin: 36, footerH: 28 };
const CONTENT_W = PAGE.w - PAGE.margin * 2;

function renderPdfBuffer(data, meta) {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({
            size: 'A4',
            margins: { top: PAGE.margin, bottom: PAGE.margin + PAGE.footerH, left: PAGE.margin, right: PAGE.margin },
            bufferPages: true,
            info: {
                Title: `Formulir Pendaftaran Pelanggan - ${data.regNumber}`,
                Author: meta.company.name,
                Subject: 'Formulir Pendaftaran Pelanggan',
                Keywords: data.regNumber
            }
        });
        const chunks = [];
        doc.on('data', (c) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        try {
            drawDocument(doc, data, meta);
            drawFooters(doc, data, meta);
            doc.end();
        } catch (err) {
            reject(err);
        }
    });
}

const bottomLimit = () => PAGE.h - PAGE.margin - PAGE.footerH;

function ensureSpace(doc, needed) {
    if (doc.y + needed > bottomLimit()) {
        doc.addPage();
        doc.y = PAGE.margin;
    }
}

function drawHeader(doc, meta) {
    const top = PAGE.margin - 6;
    let logoW = 0;
    try {
        if (fs.existsSync(LOGO_PATH)) {
            doc.image(LOGO_PATH, PAGE.margin, top, { height: 40 });
            logoW = 40 * (167 / 50) + 12; // rasio logo 167x50
        }
    } catch (_) { /* tanpa logo */ }

    const textX = PAGE.margin + logoW;
    doc.font('Helvetica-Bold').fontSize(15).fillColor(COLORS.primary)
        .text(meta.company.name, textX, top + 1, { width: 250, lineBreak: false });
    doc.font('Helvetica').fontSize(8.5).fillColor(COLORS.muted)
        .text(meta.company.slogan, textX, top + 20, { width: 250, lineBreak: false });

    const rightW = 215;
    const rightX = PAGE.w - PAGE.margin - rightW;
    const lines = [meta.company.address, [meta.company.phone && `WA: ${meta.company.phone}`, meta.company.email].filter(Boolean).join('  |  '), meta.company.website].filter(Boolean);
    doc.font('Helvetica').fontSize(7.8).fillColor(COLORS.muted)
        .text(lines.join('\n'), rightX, top, { width: rightW, align: 'right', lineGap: 1.5 });

    const lineY = top + 50;
    doc.moveTo(PAGE.margin, lineY).lineTo(PAGE.w - PAGE.margin, lineY).lineWidth(2).strokeColor(COLORS.primary).stroke();
    doc.moveTo(PAGE.margin, lineY + 3).lineTo(PAGE.w - PAGE.margin, lineY + 3).lineWidth(0.5).strokeColor(COLORS.primary).stroke();
    doc.y = lineY + 14;
}

function drawTitle(doc) {
    doc.font('Helvetica-Bold').fontSize(15).fillColor(COLORS.ink)
        .text('FORMULIR PENDAFTARAN PELANGGAN', PAGE.margin, doc.y, { width: CONTENT_W, align: 'center', characterSpacing: 0.6 });
    doc.font('Helvetica').fontSize(9).fillColor(COLORS.muted)
        .text('Layanan Internet Berlangganan', PAGE.margin, doc.y + 2, { width: CONTENT_W, align: 'center' });
    doc.y += 10;
}

function drawMetaBox(doc, data, meta) {
    const y = doc.y;
    const h = 42;
    doc.roundedRect(PAGE.margin, y, CONTENT_W, h, 4).fillAndStroke(COLORS.primarySoft, COLORS.primaryBorder);
    const colW = CONTENT_W / 3;
    const items = [
        ['NOMOR REGISTRASI', data.regNumber],
        ['TANGGAL PENDAFTARAN', formatDateId(data.joinDate)],
        ['STATUS REGISTRASI', data.statusLabel]
    ];
    items.forEach(([label, value], i) => {
        const x = PAGE.margin + colW * i + 12;
        doc.font('Helvetica-Bold').fontSize(7).fillColor(COLORS.muted).text(label, x, y + 9, { width: colW - 16, lineBreak: false });
        doc.font('Helvetica-Bold').fontSize(10.5).fillColor(COLORS.ink).text(value, x, y + 22, { width: colW - 16, ellipsis: true, lineBreak: false });
    });
    doc.y = y + h + 9;
}

function drawSectionTitle(doc, letter, title) {
    ensureSpace(doc, 60);
    const y = doc.y;
    doc.rect(PAGE.margin, y, CONTENT_W, 19).fill(COLORS.primary);
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#ffffff')
        .text(`${letter}.  ${title}`, PAGE.margin + 10, y + 5.5, { width: CONTENT_W - 20, lineBreak: false });
    doc.y = y + 19;
}

/**
 * Tabel label : nilai dengan tinggi baris dinamis (teks panjang tidak terpotong).
 */
function drawRows(doc, rows) {
    const labelW = 150;
    const padX = 10;
    const padY = 3.5;
    const valueW = CONTENT_W - labelW - padX * 2;

    rows.forEach(([label, value, opts = {}]) => {
        const text = value === null || value === undefined || value === '' ? '-' : String(value);
        doc.font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(opts.size || 9.3);
        const valueH = doc.heightOfString(text, { width: valueW, lineGap: 1.4 });
        const rowH = Math.max(valueH, 11.5) + padY * 2;
        ensureSpace(doc, rowH);
        const y = doc.y;

        doc.rect(PAGE.margin, y, labelW, rowH).fillAndStroke('#f8fafc', COLORS.line);
        doc.rect(PAGE.margin + labelW, y, CONTENT_W - labelW, rowH).stroke(COLORS.line);

        doc.font('Helvetica-Bold').fontSize(8.6).fillColor(COLORS.body)
            .text(label, PAGE.margin + padX, y + padY + 0.5, { width: labelW - padX * 2 });
        doc.font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(opts.size || 9.3).fillColor(COLORS.ink)
            .text(text, PAGE.margin + labelW + padX, y + padY, { width: valueW, lineGap: 1.4 });
        doc.y = y + rowH;
    });
    doc.y += 5;
}

const TERMS = [
    'Pelanggan menyatakan bahwa seluruh data yang tercantum pada formulir ini adalah benar dan dapat dipertanggungjawabkan.',
    'Pelanggan menyetujui untuk berlangganan layanan internet sesuai paket dan biaya yang tercantum pada formulir ini, serta bersedia membayar tagihan secara tepat waktu setiap bulan.',
    'Pendaftaran ini baru berlaku setelah diverifikasi dan disetujui oleh pihak penyedia layanan; pemasangan dilakukan sesuai jadwal dan ketersediaan jaringan di lokasi pelanggan.',
    'Keterlambatan pembayaran dapat mengakibatkan penangguhan (isolir) layanan sementara hingga tagihan diselesaikan; perangkat milik penyedia layanan wajib dijaga dan dikembalikan apabila berhenti berlangganan.',
    'Pelanggan menyetujui data pribadinya digunakan untuk keperluan administrasi layanan, penagihan, dan komunikasi resmi, serta tidak akan dibagikan kepada pihak ketiga tanpa persetujuan, kecuali diwajibkan oleh hukum.'
];

const SIG_BOX_H = 122;

function drawContinuationHeader(doc, data) {
    doc.font('Helvetica-Bold').fontSize(9).fillColor(COLORS.primary)
        .text('FORMULIR PENDAFTARAN PELANGGAN (lanjutan)', PAGE.margin, PAGE.margin, { width: CONTENT_W * 0.6, lineBreak: false });
    doc.font('Helvetica').fontSize(8.5).fillColor(COLORS.muted)
        .text(`${data.regNumber}  |  ${data.name}`, PAGE.margin + CONTENT_W * 0.45, PAGE.margin, { width: CONTENT_W * 0.55, align: 'right', lineBreak: false, ellipsis: true });
    const ly = PAGE.margin + 16;
    doc.moveTo(PAGE.margin, ly).lineTo(PAGE.w - PAGE.margin, ly).lineWidth(1).strokeColor(COLORS.primary).stroke();
    doc.y = ly + 14;
}

/**
 * Bagian D (pernyataan) + tanda tangan adalah SATU BLOK: tidak boleh terpisah.
 * Jika tidak muat di sisa halaman, seluruh blok dipindah utuh ke halaman berikutnya
 * (dengan header lanjutan) sehingga tanda tangan selalu berada tepat di bawah pernyataan.
 */
function drawClosingBlock(doc, data) {
    const numW = 22;
    const padX = 10;
    const textW = CONTENT_W - padX * 2 - numW;
    doc.font('Helvetica').fontSize(8.2);
    const heights = TERMS.map((t) => doc.heightOfString(t, { width: textW, lineGap: 1.5 }) + 4);
    const blockH = 19 + 7 + heights.reduce((a, b) => a + b, 0) + 8 + 6 + SIG_BOX_H + 6;
    if (doc.y + blockH > bottomLimit()) {
        doc.addPage();
        drawContinuationHeader(doc, data);
    }
    drawTerms(doc);
    drawSignatures(doc, data);
}

function drawTerms(doc) {
    const numW = 22;
    const padX = 10;
    const textW = CONTENT_W - padX * 2 - numW;
    doc.font('Helvetica').fontSize(8.2);
    const heights = TERMS.map((t) => doc.heightOfString(t, { width: textW, lineGap: 1.5 }) + 4);
    drawSectionTitle(doc, 'D', 'PERNYATAAN & PERSETUJUAN BERLANGGANAN');

    let y = doc.y + 7;
    TERMS.forEach((t, i) => {
        doc.font('Helvetica-Bold').fontSize(8.2).fillColor(COLORS.primary).text(`${i + 1}.`, PAGE.margin + padX, y, { width: numW, lineBreak: false });
        doc.font('Helvetica').fontSize(8.2).fillColor(COLORS.body).text(t, PAGE.margin + padX + numW, y, { width: textW, lineGap: 1.5, align: 'justify' });
        y += heights[i];
    });
    doc.y = y + 8;
}

function drawSignatures(doc, data) {
    const boxH = SIG_BOX_H;
    const y = doc.y + 5;
    const gap = 22;
    const w = (CONTENT_W - gap) / 2;

    const drawManualBox = (x, title, nameLine, captionLine) => {
        doc.roundedRect(x, y, w, boxH, 4).lineWidth(0.8).stroke(COLORS.line);
        doc.font('Helvetica-Bold').fontSize(9).fillColor(COLORS.ink)
            .text(title, x + 10, y + 8, { width: w - 20, align: 'center', lineBreak: false });
        doc.font('Helvetica').fontSize(7.8).fillColor(COLORS.muted)
            .text(captionLine, x + 10, y + 20, { width: w - 20, align: 'center', lineBreak: false });
        const lineY = y + boxH - 30;
        doc.moveTo(x + 24, lineY).lineTo(x + w - 24, lineY).lineWidth(0.7).strokeColor(COLORS.body).stroke();
        doc.font('Helvetica-Bold').fontSize(8.6).fillColor(COLORS.ink)
            .text(nameLine, x + 12, lineY + 5, { width: w - 24, align: 'center', ellipsis: true, lineBreak: false });
        doc.font('Helvetica').fontSize(7.4).fillColor(COLORS.muted)
            .text('Tanggal: ____ / ____ / ________', x + 12, lineY + 17.5, { width: w - 24, align: 'center', lineBreak: false });
    };

    drawManualBox(PAGE.margin, 'PELANGGAN', `( ${data.name} )`, 'Tanda tangan / cap jempol');

    const sig = data.signature;
    const adminX = PAGE.margin + w + gap;
    if (sig) {
        doc.roundedRect(adminX, y, w, boxH, 4).lineWidth(0.8).stroke(COLORS.line);
        doc.font('Helvetica-Bold').fontSize(9).fillColor(COLORS.ink)
            .text('PETUGAS / ADMIN', adminX + 10, y + 8, { width: w - 20, align: 'center', lineBreak: false });
        doc.font('Helvetica-Bold').fontSize(7.2).fillColor('#059669')
            .text('Ditandatangani Elektronik (Pindai QR Verifikasi)', adminX + 10, y + 19.5, { width: w - 20, align: 'center', lineBreak: false });

        const qrSize = 52;
        const qrX = adminX + (w - qrSize) / 2;
        const qrY = y + 31;
        doc.roundedRect(qrX - 2.5, qrY - 2.5, qrSize + 5, qrSize + 5, 3).fillAndStroke('#ffffff', COLORS.primaryBorder);
        if (sig.qrPng) {
            doc.image(sig.qrPng, qrX, qrY, { width: qrSize, height: qrSize });
        }
        if (sig.url) {
            doc.link(qrX - 2.5, qrY - 2.5, qrSize + 5, qrSize + 5, sig.url);
        }

        doc.font('Helvetica').fontSize(6.5).fillColor(COLORS.muted)
            .text(`Kode Verifikasi: ${sig.codeLabel}`, adminX + 10, qrY + qrSize + 4.5, { width: w - 20, align: 'center', lineBreak: false });
        doc.font('Helvetica-Bold').fontSize(8.6).fillColor(COLORS.ink)
            .text(`( ${sig.signerLabel} )`, adminX + 12, y + boxH - 25, { width: w - 24, align: 'center', ellipsis: true, lineBreak: false });
        doc.font('Helvetica').fontSize(7.4).fillColor(COLORS.muted)
            .text(`Disetujui: ${sig.signedAtLabel}`, adminX + 12, y + boxH - 12.5, { width: w - 24, align: 'center', lineBreak: false });
    } else {
        drawManualBox(adminX, 'PETUGAS / ADMIN', '( ........................................ )', 'Nama jelas & tanda tangan');
    }
    doc.y = y + boxH + 4;
}

function drawDocument(doc, data, meta) {
    drawHeader(doc, meta);
    drawTitle(doc);
    drawMetaBox(doc, data, meta);

    drawSectionTitle(doc, 'A', 'DATA PELANGGAN');
    const phoneLine = data.callingCode
        ? `${data.phoneDisplay}${data.countryName ? `   (${data.countryName}, kode negara ${data.callingCode})` : `   (kode negara ${data.callingCode})`}`
        : data.phoneDisplay;
    drawRows(doc, [
        ['Nama Lengkap', data.name, { bold: true, size: 10.5 }],
        ['NIK / No. KTP', data.nik || 'Belum diisi'],
        ['Alamat Email', data.email || 'Belum diisi'],
        ['Nomor WhatsApp', phoneLine],
        ['ID / Username Pelanggan', data.username]
    ]);

    drawSectionTitle(doc, 'B', 'ALAMAT PEMASANGAN');
    const addrRows = [['Alamat Lengkap', data.address]];
    const areaCoords = [data.areaName, data.coords && ('GPS: ' + data.coords)].filter(Boolean).join('   |   ');
    if (areaCoords) addrRows.push(['Area Layanan / Koordinat', areaCoords]);
    drawRows(doc, addrRows);

    drawSectionTitle(doc, 'C', 'PAKET LAYANAN & BIAYA BERLANGGANAN');
    const pkgRows = [
        ['Paket Internet Dipilih', data.packageName || 'Belum dipilih', { bold: true }],
    ];
    if (data.packageSpeed && !String(data.packageName).toLowerCase().includes(String(data.packageSpeed).toLowerCase())) {
        pkgRows.push(['Kecepatan', data.packageSpeed]);
    }
    if (data.price !== null) {
        pkgRows.push(['Biaya Berlangganan / Bulan', formatRupiah(data.price)]);
        if (data.taxRate > 0) pkgRows.push([`PPN ${data.taxRate}%`, formatRupiah(data.tax)]);
        pkgRows.push(['Total Tagihan / Bulan', formatRupiah(data.total), { bold: true, size: 10.5 }]);
    } else {
        pkgRows.push(['Biaya Berlangganan / Bulan', 'Menyesuaikan paket yang dipilih']);
    }
    if (data.billingDay) pkgRows.push(['Tanggal Jatuh Tempo', `Setiap tanggal ${data.billingDay}`]);
    pkgRows.push(['Sumber Pendaftaran', data.source]);
    if (data.registrar) pkgRows.push(['Didaftarkan Oleh', data.registrar]);
    drawRows(doc, pkgRows);

    drawClosingBlock(doc, data);
}

function drawFooters(doc, data, meta) {
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        // Tulis di area margin bawah tanpa memicu halaman baru
        const savedBottom = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        const y = PAGE.h - PAGE.margin - 16;
        doc.moveTo(PAGE.margin, y - 5).lineTo(PAGE.w - PAGE.margin, y - 5).lineWidth(0.5).strokeColor(COLORS.line).stroke();
        doc.font('Helvetica').fontSize(7.2).fillColor(COLORS.muted)
            .text(`${data.regNumber}  |  Dokumen versi ${meta.version}  |  Dicetak: ${meta.generatedAtLabel}`, PAGE.margin, y, { width: CONTENT_W - 70, lineBreak: false });
        doc.text(`Halaman ${i - range.start + 1} / ${range.count}`, PAGE.w - PAGE.margin - 70, y, { width: 70, align: 'right', lineBreak: false });
        doc.text('Formulir ini dihasilkan otomatis oleh sistem Billing dan sah tanpa cap basah apabila ditandatangani kedua pihak.', PAGE.margin, y + 10, { width: CONTENT_W, lineBreak: false });
        doc.page.margins.bottom = savedBottom;
    }
}

/* ------------------------------------------------------------------ */
/* Archive (versioned, non-destructive)                                */
/* ------------------------------------------------------------------ */
function buildFilename(data, version) {
    return `Formulir_Pendaftaran_${data.regNumber}_${slugify(data.name)}_v${version}.pdf`;
}

async function listVersions(customerId) {
    await ensureArchiveTable();
    return dbAll(`SELECT id, customer_id, reg_number, version, data_hash, layout_version, signature_code, generated_by, generated_at
                  FROM registration_form_archive WHERE customer_id = ? ORDER BY version DESC`, [customerId]);
}

async function createVersion(customerId, data, actor) {
    await ensureArchiveTable();
    const last = await dbGet('SELECT MAX(version) AS v FROM registration_form_archive WHERE customer_id = ?', [customerId]);
    const version = ((last && last.v) || 0) + 1;
    const now = new Date();
    const company = getCompanyProfile();
    const rendered = await renderPdfBuffer(data, {
        company,
        version,
        generatedAtLabel: formatDateTimeJakarta(now)
    });
    // Tanda tangan digital PDF (self-signed) agar terdeteksi verifikator seperti tte.komdigi.go.id/verifyPDF.
    // Bila gagal, otomatis memakai PDF tanpa tanda tangan.
    const buffer = await signPdfBufferAsync(rendered, signOptions(company, { ...data, customerId }, actor));

    const dir = path.join(ARCHIVE_ROOT, String(customerId));
    fs.mkdirSync(dir, { recursive: true });
    const filename = buildFilename(data, version);
    const filePath = path.join(dir, filename);
    // flag 'wx': tidak pernah menimpa file arsip yang sudah ada
    fs.writeFileSync(filePath, buffer, { flag: 'wx' });

    await dbRun(`INSERT INTO registration_form_archive (customer_id, reg_number, version, file_path, data_hash, layout_version, generated_by, signature_code)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [customerId, data.regNumber, version, path.relative(path.join(__dirname, '..'), filePath).replace(/\\/g, '/'), computeDataHash(data), LAYOUT_VERSION, safeText(actor, 'system'), data.signature ? data.signature.code : null]);

    return { buffer, filename, version };
}

function signOptions(company, data, actor = 'system') {
    const regNum = data && data.regNumber ? data.regNumber : '';
    return {
        docType: 'registration',
        docNumber: regNum,
        docTitle: `Formulir Pendaftaran Pelanggan ${regNum}`.trim(),
        filename: `Formulir_Pendaftaran_${regNum || 'PSB'}.pdf`,
        customerId: data && data.customerId ? data.customerId : null,
        commonName: company.name,
        name: company.name,
        reason: ('Formulir Pendaftaran Pelanggan ' + regNum).trim(),
        location: 'Indonesia',
        contactInfo: company.email || company.phone || '-',
        actor: { username: String(actor || 'system') },
        persistFiles: false
    };
}

async function readArchived(row, data) {
    const abs = path.resolve(path.join(__dirname, '..'), row.file_path);
    if (!abs.startsWith(path.resolve(ARCHIVE_ROOT))) return null; // cegah path traversal
    if (!fs.existsSync(abs)) return null;
    // Arsip lama (belum bertanda tangan) ditandatangani saat diunduh; file arsip di disk tidak diubah.
    const raw = fs.readFileSync(abs);
    const buffer = await signPdfBufferAsync(raw, signOptions(getCompanyProfile(), data));
    return { buffer, filename: path.basename(abs), version: row.version };
}

/**
 * Ambil formulir PDF untuk pelanggan.
 * @param {number|string} identifier id/username/phone pelanggan
 * @param {object} opts
 *   - actor: label pembuat (admin username / 'customer:<username>' / 'system')
 *   - forceNew: true => buat versi baru dari data terkini (versi lama tetap utuh)
 *   - version: unduh versi arsip tertentu
 *   - autoRefresh: true => bila data berubah sejak versi terakhir, otomatis buat versi baru
 * @returns {Promise<null|{buffer, filename, version, stale, customerId, regNumber}>}
 */
async function getRegistrationForm(identifier, opts = {}) {
    const customerId = await resolveCustomerId(identifier);
    if (!customerId) return null;
    const data = await loadFormData(customerId);
    if (!data) return null;
    await ensureArchiveTable();
    await attachSignature(data, opts.baseUrl);

    const currentHash = computeDataHash(data);
    const versions = await listVersions(customerId);
    const latest = versions[0] || null;
    const base = { customerId, regNumber: data.regNumber, status: data.status };

    if (opts.version) {
        const row = versions.find((v) => v.version === Number(opts.version));
        if (!row) return { ...base, notFoundVersion: true };
        const full = await dbGet('SELECT * FROM registration_form_archive WHERE id = ?', [row.id]);
        const file = await readArchived(full, data);
        if (!file) return { ...base, notFoundVersion: true };
        return { ...base, ...file, stale: row.data_hash !== currentHash };
    }

    // Versi tata letak berubah (perbaikan desain) -> buat versi baru otomatis; arsip lama tetap utuh
    const layoutOutdated = latest && Number(latest.layout_version || 0) !== LAYOUT_VERSION;
    // Admin sudah acc tetapi arsip terakhir belum memuat tanda tangan digital -> buat versi baru
    const signatureOutdated = latest && data.signature && latest.signature_code !== data.signature.code;
    const needNew = opts.forceNew || !latest || layoutOutdated || signatureOutdated || (opts.autoRefresh && latest.data_hash !== currentHash);
    if (needNew) {
        const created = await createVersion(customerId, data, opts.actor);
        return { ...base, ...created, stale: false, created: true };
    }

    const full = await dbGet('SELECT * FROM registration_form_archive WHERE id = ?', [latest.id]);
    const file = await readArchived(full, data);
    if (!file) {
        // File arsip hilang dari disk: buat versi baru (catatan lama tidak dihapus)
        const created = await createVersion(customerId, data, opts.actor);
        return { ...base, ...created, stale: false, created: true };
    }
    return { ...base, ...file, stale: latest.data_hash !== currentHash };
}

/** Dipanggil setelah registrasi tersimpan; gagal di sini tidak boleh menggagalkan registrasi. */
async function generateOnRegistration(customerId, actor = 'system') {
    try {
        const data = await loadFormData(customerId);
        if (!data) return null;
        await ensureArchiveTable();
        await attachSignature(data);
        const versions = await listVersions(customerId);
        if (versions.length) return versions[0];
        return await createVersion(customerId, data, actor);
    } catch (err) {
        console.error('[REG_FORM] Gagal membuat formulir otomatis untuk customer', customerId, err.message);
        return null;
    }
}

module.exports = {
    getRegistrationForm,
    generateOnRegistration,
    listVersions,
    loadFormData,
    resolveCustomerId,
    buildRegNumber,
    computeDataHash,
    renderPdfBuffer,
    ensureArchiveTable,
    attachSignature,
    verifySignature,
    // dipakai juga oleh invoicePdfService
    generateVerifyCode,
    formatVerifyCode,
    maskName,
    getVerifyBaseUrl,
    getCompanyProfile
};
