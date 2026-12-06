const { dbGet } = require('./dbService');
const { validatePhone, generatePhoneVariants } = require('../utils/phone');

const IPV4_REGEX = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const USERNAME_REGEX = /^[a-zA-Z0-9_-]+$/;
const NIK_REGEX = /^\d{16}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PON_PORT_REGEX = /^\d+\/\d+\/\d+(\/\d+)?$/;

function isTruthyFlag(val) {
    return val === true || val === 'true' || val === 'on' || val === '1' || val === 1;
}

/**
 * Validate Step 1: Biodata Pelanggan
 */
async function validateStep1(data, { pendingId = null } = {}) {
    const errors = [];
    const name = String(data.name || '').trim();
    const nik = String(data.nik || '').trim();
    const phoneRaw = String(data.phone || '').trim();
    const username = String(data.username || '').trim();
    const email = String(data.email || '').trim();

    if (!name) {
        errors.push({ step: 1, field: 'name', message: 'Nama lengkap wajib diisi.' });
    }

    if (!nik) {
        errors.push({ step: 1, field: 'nik', message: 'NIK (KTP) wajib diisi (16 digit angka).' });
    } else if (!NIK_REGEX.test(nik)) {
        errors.push({ step: 1, field: 'nik', message: `NIK harus terdiri dari tepat 16 digit angka (saat ini ${nik.length} karakter).` });
    } else {
        const existingNik = await dbGet(
            'SELECT id, name FROM customers WHERE nik = ?' + (pendingId ? ' AND id != ?' : ''),
            pendingId ? [nik, pendingId] : [nik]
        );
        if (existingNik) {
            errors.push({
                step: 1,
                field: 'nik',
                message: `NIK "${nik}" sudah terdaftar atas nama "${existingNik.name}".`
            });
        }
    }

    if (!phoneRaw) {
        errors.push({ step: 1, field: 'phone', message: 'Nomor WhatsApp / No. HP wajib diisi.' });
    } else {
        const countryHint = String(data.phone_country_code || 'ID').trim() || 'ID';
        const phoneCheck = validatePhone(phoneRaw, countryHint);
        if (!phoneCheck.valid) {
            errors.push({ step: 1, field: 'phone', message: phoneCheck.message });
        } else {
            const variants = generatePhoneVariants(phoneCheck.e164, phoneCheck.country);
            const placeholders = variants.map(() => '?').join(', ');
            const params = pendingId ? [...variants, pendingId] : variants;
            const existingPhone = await dbGet(
                `SELECT id, name, username FROM customers WHERE phone IN (${placeholders})` + (pendingId ? ' AND id != ?' : ''),
                params
            );
            if (existingPhone) {
                errors.push({
                    step: 1,
                    field: 'phone',
                    message: `Nomor WA/HP ${phoneCheck.e164} sudah terdaftar atas nama "${existingPhone.name}" (${existingPhone.username}).`
                });
            }
        }
    }

    if (!username) {
        errors.push({ step: 1, field: 'username', message: 'Username login wajib diisi.' });
    } else if (!USERNAME_REGEX.test(username)) {
        errors.push({
            step: 1,
            field: 'username',
            message: 'Username hanya boleh berisi huruf, angka, underscore (_), dan hyphen (-).'
        });
    } else {
        const existingUser = await dbGet(
            'SELECT id, name FROM customers WHERE username = ?' + (pendingId ? ' AND id != ?' : ''),
            pendingId ? [username, pendingId] : [username]
        );
        if (existingUser) {
            errors.push({
                step: 1,
                field: 'username',
                message: `Username "${username}" sudah digunakan oleh pelanggan "${existingUser.name}".`
            });
        }
    }

    if (email && !EMAIL_REGEX.test(email)) {
        errors.push({ step: 1, field: 'email', message: 'Format alamat email tidak valid.' });
    }

    return errors;
}

/**
 * Validate Step 2: Alamat & Lokasi
 */
async function validateStep2(data) {
    const errors = [];
    const latStr = String(data.latitude ?? '').trim();
    const lngStr = String(data.longitude ?? '').trim();
    const coverageAreaId = String(data.coverage_area_id ?? '').trim();

    if (latStr !== '') {
        const lat = Number(latStr);
        if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
            errors.push({ step: 2, field: 'latitude', message: 'Koordinat Latitude tidak valid (harus antara -90 dan 90).' });
        }
    }

    if (lngStr !== '') {
        const lng = Number(lngStr);
        if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
            errors.push({ step: 2, field: 'longitude', message: 'Koordinat Longitude tidak valid (harus antara -180 dan 180).' });
        }
    }

    if ((latStr !== '' && lngStr === '') || (latStr === '' && lngStr !== '')) {
        const missingField = latStr === '' ? 'latitude' : 'longitude';
        errors.push({ step: 2, field: missingField, message: 'Lengkapi kedua koordinat Latitude dan Longitude.' });
    }

    if (coverageAreaId !== '') {
        const area = await dbGet('SELECT id FROM coverage_areas WHERE id = ?', [parseInt(coverageAreaId, 10)]);
        if (!area) {
            errors.push({ step: 2, field: 'coverage_area_id', message: 'Wilayah (Coverage Area) yang dipilih tidak ditemukan.' });
        }
    }

    return errors;
}

/**
 * Validate Step 3: Paket & Jaringan
 */
async function validateStep3(data, { pendingId = null } = {}) {
    const errors = [];
    const packageId = String(data.package_id ?? '').trim();
    const routerId = String(data.router_id ?? '').trim();
    const username = String(data.username ?? '').trim();
    const pppoeUsername = String(data.pppoe_username ?? '').trim();
    const staticIp = String(data.static_ip ?? '').trim();
    const odpId = String(data.odp_id ?? '').trim();
    const portNumber = String(data.port_number ?? '').trim();
    const cableLength = String(data.cable_length ?? '').trim();
    const enableProvisioning = isTruthyFlag(data.enable_provisioning);

    if (!packageId) {
        errors.push({ step: 3, field: 'package_id', message: 'Paket internet wajib dipilih.' });
    } else {
        const pkg = await dbGet('SELECT id FROM packages WHERE id = ?', [parseInt(packageId, 10)]);
        if (!pkg) {
            errors.push({ step: 3, field: 'package_id', message: 'Paket internet yang dipilih tidak ditemukan di database.' });
        }
    }

    if (!routerId) {
        errors.push({ step: 3, field: 'router_id', message: 'Router MikroTik wajib dipilih.' });
    } else {
        const router = await dbGet('SELECT id FROM routers WHERE id = ? AND is_active = 1', [parseInt(routerId, 10)]);
        if (!router) {
            errors.push({ step: 3, field: 'router_id', message: 'Router MikroTik yang dipilih tidak ditemukan atau tidak aktif.' });
        }
    }

    const finalPppoe = pppoeUsername || username;
    if (finalPppoe) {
        const existingPppoe = await dbGet(
            'SELECT id, name FROM customers WHERE pppoe_username = ?' + (pendingId ? ' AND id != ?' : ''),
            pendingId ? [finalPppoe, pendingId] : [finalPppoe]
        );
        if (existingPppoe) {
            errors.push({
                step: 3,
                field: 'pppoe_username',
                message: `PPPoE Username "${finalPppoe}" sudah terdaftar atas nama "${existingPppoe.name}".`
            });
        }
    }

    if (staticIp !== '') {
        if (!IPV4_REGEX.test(staticIp)) {
            errors.push({ step: 3, field: 'static_ip', message: 'Format Static IP tidak valid (contoh: 10.10.20.50).' });
        } else {
            const existingIp = await dbGet(
                'SELECT id, name, username FROM customers WHERE static_ip = ?' + (pendingId ? ' AND id != ?' : ''),
                pendingId ? [staticIp, pendingId] : [staticIp]
            );
            if (existingIp) {
                errors.push({
                    step: 3,
                    field: 'static_ip',
                    message: `Static IP ${staticIp} sudah digunakan oleh pelanggan "${existingIp.name}" (${existingIp.username}).`
                });
            }
        }
    }

    if (cableLength !== '') {
        const len = Number(cableLength);
        if (!Number.isFinite(len) || len < 0) {
            errors.push({ step: 3, field: 'cable_length', message: 'Panjang kabel harus berupa angka 0 atau lebih.' });
        }
    }

    if (portNumber !== '') {
        const port = parseInt(portNumber, 10);
        if (isNaN(port) || port < 1) {
            errors.push({ step: 3, field: 'port_number', message: 'Nomor port ODP harus berupa angka minimal 1.' });
        } else if (odpId) {
            const odp = await dbGet('SELECT id, name, capacity FROM odps WHERE id = ?', [parseInt(odpId, 10)]);
            if (!odp) {
                errors.push({ step: 3, field: 'odp_id', message: 'Box ODP yang dipilih tidak ditemukan.' });
            } else {
                if (odp.capacity && port > odp.capacity) {
                    errors.push({
                        step: 3,
                        field: 'port_number',
                        message: `Nomor port ${port} melebihi kapasitas ODP "${odp.name}" (${odp.capacity} port).`
                    });
                }
                const portUsed = await dbGet(
                    "SELECT id, name FROM customers WHERE odp_id = ? AND port_number = ? AND status != 'inactive'" + (pendingId ? ' AND id != ?' : ''),
                    pendingId ? [parseInt(odpId, 10), port, pendingId] : [parseInt(odpId, 10), port]
                );
                if (portUsed) {
                    errors.push({
                        step: 3,
                        field: 'port_number',
                        message: `Port #${port} pada ODP "${odp.name}" sudah digunakan oleh "${portUsed.name}".`
                    });
                }
            }
        }
    }

    if (enableProvisioning) {
        const oltId = String(data.olt_id ?? '').trim();
        const onuSn = String(data.onu_sn ?? '').trim();
        const ponPort = String(data.pon_port ?? '').trim();

        if (!oltId) {
            errors.push({ step: 3, field: 'olt_id', message: 'Pilih OLT Target saat provisioning ZTE diaktifkan.' });
        }
        if (!onuSn) {
            errors.push({ step: 3, field: 'onu_sn', message: 'Serial Number (SN) ONU wajib diisi saat provisioning ZTE diaktifkan.' });
        }
        if (!ponPort || !PON_PORT_REGEX.test(ponPort)) {
            errors.push({ step: 3, field: 'pon_port', message: 'Format PON Port tidak valid (contoh: 1/1/1/1 atau 1/1/1).' });
        }
    }

    return errors;
}

/**
 * Validate Step 4: Keuangan & Instalasi
 */
async function validateStep4(data) {
    const errors = [];
    const billingDayStr = String(data.billing_day ?? '').trim();
    const createInvoice = isTruthyFlag(data.create_invoice);
    const invoiceAmountStr = String(data.invoice_amount ?? '').trim();
    const technicianId = String(data.technician_id ?? '').trim();
    const technicianFeeStr = String(data.technician_fee ?? '').trim();

    if (billingDayStr !== '') {
        const bDay = parseInt(billingDayStr, 10);
        if (isNaN(bDay) || bDay < 1 || bDay > 28) {
            errors.push({ step: 4, field: 'billing_day', message: 'Tanggal penagihan (Billing Day) harus antara 1 sampai 28.' });
        }
    }

    if (createInvoice) {
        if (invoiceAmountStr === '') {
            errors.push({ step: 4, field: 'invoice_amount', message: 'Nominal Invoice Pertama wajib diisi jika tagihan awal diaktifkan.' });
        } else {
            const amount = Number(invoiceAmountStr);
            if (!Number.isFinite(amount) || amount <= 0) {
                errors.push({ step: 4, field: 'invoice_amount', message: 'Nominal Invoice Pertama harus lebih besar dari Rp 0.' });
            }
        }
    } else if (invoiceAmountStr !== '') {
        const amount = Number(invoiceAmountStr);
        if (!Number.isFinite(amount) || amount < 0) {
            errors.push({ step: 4, field: 'invoice_amount', message: 'Nominal Invoice Pertama tidak boleh negatif.' });
        }
    }

    if (technicianId !== '') {
        const tech = await dbGet('SELECT id FROM technicians WHERE id = ? AND is_active = 1', [parseInt(technicianId, 10)]);
        if (!tech) {
            errors.push({ step: 4, field: 'technician_id', message: 'Personil teknisi yang dipilih tidak ditemukan atau tidak aktif.' });
        }
    }

    if (technicianFeeStr !== '') {
        const fee = Number(technicianFeeStr);
        if (!Number.isFinite(fee) || fee < 0) {
            errors.push({ step: 4, field: 'technician_fee', message: 'Upah / Jasa Teknisi tidak boleh negatif.' });
        }
    }

    return errors;
}

/**
 * Validate a single step (1..4) or all steps (step === 'all' || step === 5).
 */
async function validateRegistrationStep(step, data, options = {}) {
    const opts = { pendingId: options.pendingId ? parseInt(options.pendingId, 10) : null };
    if (step === 1) return validateStep1(data, opts);
    if (step === 2) return validateStep2(data, opts);
    if (step === 3) return validateStep3(data, opts);
    if (step === 4) return validateStep4(data, opts);

    // Full validation across all 4 steps
    const [e1, e2, e3, e4] = await Promise.all([
        validateStep1(data, opts),
        validateStep2(data, opts),
        validateStep3(data, opts),
        validateStep4(data, opts)
    ]);
    return [...e1, ...e2, ...e3, ...e4];
}

module.exports = {
    isTruthyFlag,
    validateStep1,
    validateStep2,
    validateStep3,
    validateStep4,
    validateRegistrationStep
};
