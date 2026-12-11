'use strict';

// Logika tampilan halaman voucher publik (fungsi murni, tanpa akses database)

/**
 * Limit Uptime (total waktu online) sebuah paket, dalam jam, sesuai isian admin.
 * null bila kosong, atau bila masih bawaan 24 jam padahal nama paket menjanjikan
 * beberapa hari (belum diisi admin).
 */
function limitHours(name, duration, durationType) {
    const value = Number(duration);
    if (!Number.isInteger(value) || value <= 0) return null;

    const hours = durationType === 'days' ? value * 24 : value;
    const promisedDays = /(\d+)\s*hari/i.exec(name || '');
    return hours === 24 && promisedDays && Number(promisedDays[1]) > 1 ? null : hours;
}

/**
 * Kecepatan unduh dari rate-limit profil hotspot MikroTik ("rx/tx ..." dari
 * sisi router, jadi angka kedua adalah unduh pelanggan).
 */
function downloadSpeed(rateLimit) {
    const first = String(rateLimit || '').trim().split(/\s+/)[0];
    const match = /\/(\d+(?:\.\d+)?)([kKmMgG])/.exec(first);
    if (!match) return '';
    const units = { k: 'Kbps', m: 'Mbps', g: 'Gbps' };
    return `${match[1]} ${units[match[2].toLowerCase()]}`;
}

/**
 * Badge berdasarkan data: "Terlaris" dari penjualan nyata, "Paling Hemat" dari
 * harga per jam bila durasi semua paket masuk akal dan pemenangnya tunggal.
 */
function packageBadges(packages, soldByPackage, minSold = 5) {
    const badges = {};
    const keyOf = (pkg) => String(pkg.id).replace(/^pkg-/, '');

    const sold = packages
        .map((pkg) => ({ id: pkg.id, n: Number(soldByPackage[keyOf(pkg)] || 0) }))
        .sort((a, b) => b.n - a.n);
    if (sold.length && sold[0].n >= minSold && (!sold[1] || sold[0].n > sold[1].n)) {
        badges[sold[0].id] = 'Terlaris';
    }

    const rated = packages.map((pkg) => ({
        id: pkg.id,
        perHour: pkg.price / limitHours(pkg.name, pkg.duration_value, pkg.duration_type)
    }));
    if (rated.length > 1 && rated.every((r) => Number.isFinite(r.perHour) && r.perHour > 0)) {
        rated.sort((a, b) => a.perHour - b.perHour);
        if (rated[0].perHour < rated[1].perHour && !badges[rated[0].id]) {
            badges[rated[0].id] = 'Paling Hemat';
        }
    }

    return badges;
}

function parsePaymentData(raw) {
    try {
        return JSON.parse(raw || '{}') || {};
    } catch (error) {
        return {};
    }
}

/**
 * Status yang ditampilkan ke pembeli. Hanya membaca database (hasil callback
 * yang sudah diverifikasi), tidak pernah dari parameter URL.
 * issued | processing | waiting | expired | failed | cancelled
 */
function transactionState({ purchase, invoiceStatus, expiredTime, now = Date.now() }) {
    const expired = Number(expiredTime) > 0 && Number(expiredTime) * 1000 < now;

    if (purchase.status === 'completed') return 'issued';
    if (invoiceStatus === 'paid') return 'processing';
    if (purchase.status === 'cancelled') return 'cancelled';
    if (purchase.status === 'failed') return expired ? 'expired' : 'failed';
    return expired ? 'expired' : 'waiting';
}

/** Instruksi gateway berisi HTML; tampilkan sebagai teks biasa. */
function plainInstructions(instructions) {
    if (!Array.isArray(instructions)) return [];
    const text = (value) => String(value || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();
    return instructions
        .map((item) => ({ title: text(item && item.title), steps: ((item && item.steps) || []).map(text).filter(Boolean) }))
        .filter((item) => item.steps.length);
}

/** Tautan wa.me untuk nomor bantuan dari pengaturan, '' bila tidak ada. */
function whatsappLink(number, message = '') {
    let digits = String(number || '').replace(/\D/g, '');
    if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
    if (digits.length < 9) return '';
    return `https://wa.me/${digits}${message ? `?text=${encodeURIComponent(message)}` : ''}`;
}

module.exports = {
    limitHours,
    downloadSpeed,
    packageBadges,
    parsePaymentData,
    transactionState,
    plainInstructions,
    whatsappLink
};
