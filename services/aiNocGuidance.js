/**
 * Menerjemahkan vonis korelasi NOC menjadi `kesimpulan` dan `langkah` untuk AI CS (sumber kebenaran yang
 * diikuti LLM). Teks di sini sudah aman: tanpa IP, tanpa nama OLT/ODP, tanpa pelanggan lain, dan tanpa
 * klaim pasti "kabel putus". Vonis gangguan massal menggantikan seluruh langkah troubleshooting dasar
 * (restart modem tidak berguna saat jaringan yang bermasalah).
 */
const NO_NAMES = 'Jangan menyebut nama perangkat, lokasi, atau pelanggan lain, dan jangan menjanjikan waktu pasti perbaikan.';

function massSteps(v, recovery, reason) {
    let lead = 'Sampaikan dengan sopan bahwa sistem mendeteksi gangguan jaringan di area pelanggan dan tim sedang menangani; ini bukan masalah di modem atau pengaturan pelanggan.';
    if (v.code === 'METRO_DOWN') {
        lead = 'Sampaikan dengan sopan bahwa saat ini sedang ada gangguan dari pusat (jalur utama Metro dan jalur cadangan sedang down) sehingga internet belum dapat digunakan dan tim sedang menangani.';
    } else if (v.code === 'METRO_BACKUP_MODE') {
        lead = 'Sampaikan dengan sopan dan jelas bahwa saat ini sedang ada gangguan dari pusat pada jalur utama Metro, sehingga layanan otomatis dialihkan ke jalur cadangan (backup) yang kapasitasnya terbatas dan membuat koneksi melambat atau kurang stabil; ini BUKAN masalah pada modem pelanggan.';
    } else if (v.code === 'METRO_INTERMITTENT') {
        lead = 'Sampaikan dengan sopan bahwa sistem baru saja mendeteksi gangguan putus-nyambung sesaat (intermittent) dari jalur pusat Metro yang sempat dialihkan ke jalur backup dan saat ini sedang dalam proses stabilisasi serta pemantauan tim; ini BUKAN masalah pada modem pelanggan.';
    } else if (v.code === 'PON_AREA_POWER_OUTAGE') {
        lead = 'Sampaikan dengan sopan bahwa sistem mendeteksi banyak perangkat di area pelanggan mati bersamaan, kemungkinan karena pemadaman listrik di area tersebut; layanan akan normal setelah listrik menyala.';
    }
    const steps = [
        lead,
        `JANGAN menyuruh cabut-colok adaptor, Tidak perlu restart modem, dan jangan menjanjikan teknisi datang ke rumah. ${NO_NAMES}`
    ];
    if (reason) steps.push(`Tim kami menginformasikan penyebabnya: "${reason}". Sampaikan penyebab ini apa adanya, jangan menambah detail baru dan jangan menjanjikan waktu selesai.`);
    if (recovery) steps.push('Sampaikan bahwa begitu koneksi pulih dan stabil kembali, kami kabari otomatis di chat ini.');
    return steps;
}

const INDIVIDUAL = {
    INDIVIDUAL_POWER_DOWN: { mode: 'replace', steps: (v) => [
        'Sampaikan bahwa modem pelanggan terpantau mati daya. Minta periksa adaptor modem, kabel listrik, stopkontak, dan MCB/token listrik rumah.',
        'Bila setelah dicek modem tetap tidak menyala, baru teruskan ke tim teknis (penanda tiket).'] },
    INDIVIDUAL_DROPCORE_LOS: { mode: 'replace', steps: (v) => [
        'Sampaikan bahwa sistem mendeteksi modem kehilangan sinyal optik pada sambungan ke rumah pelanggan, sedangkan jaringan di sekitar normal.',
        'Minta pelanggan memeriksa kabel fiber ke modem (tidak tertekuk/terjepit/terlepas) dan menyebut warna lampu LOS pada modem.',
        ...(v.ticket_hint === 'instant' ? ['Karena kehilangan sinyal optik sudah terkonfirmasi sistem, pada balasan ini akhiri dengan penanda tiket agar teknisi dijadwalkan.'] : ['Bila setelah dicek belum pulih, teruskan ke tim teknis (penanda tiket).'])] },
    ONU_UP_PPPOE_DOWN: { mode: 'replace', steps: () => [
        'Tegaskan bahwa jalur fiber ke rumah pelanggan dalam kondisi baik (sinyal optik normal); jadi bukan masalah kabel fiber.',
        'Fokus ke modem/router: minta restart modem (cabut adaptor 10 detik), cek kabel LAN antara modem dan router tambahan jika ada, dan menyebut lampu Internet/WAN pada modem.',
        'Bila setelah itu tetap belum tersambung, teruskan ke tim teknis (penanda tiket).'] },
    OPTICAL_SIGNAL_DEGRADED: { mode: 'prepend', steps: () => [
        'Sampaikan bahwa sinyal optik ke rumah pelanggan terpantau kurang baik atau sering terputus sesaat, sehingga perlu pengecekan teknisi pada konektor dan kabel.',
        'Pandu langkah dasar (cek kabel fiber tidak tertekuk, restart modem) dan, bila keluhan berlanjut, teruskan ke tim teknis (penanda tiket).'] },
    ONU_OFFLINE_UNKNOWN_CAUSE: { mode: 'prepend', steps: () => [] },
    BANDWIDTH_SATURATED: { mode: 'prepend', steps: () => [] },
    WIFI_CROWDED: { mode: 'prepend', steps: () => ['Sarankan memutus perangkat yang tidak dipakai dan mendekatkan perangkat utama ke modem.'] },
    MODEM_OVERHEAT: { mode: 'prepend', steps: () => ['Sarankan memindahkan modem ke tempat berventilasi, jauh dari panas, lalu restart modem.'] }
};

// Janji "kami kabari otomatis saat pulih" hanya boleh diucapkan bila pekerja pemulihan benar-benar ada.
const deps = { workerReady: () => { try { require.resolve('./aiOutageWatcherService'); return true; } catch (_) { return false; } } };

/**
 * @param {{kesimpulan:string[], langkah:string[]}} base  hasil conclude()
 * @param {object} v        verdict korelasi
 * @param {{actions:{auto_recovery_notify:boolean}}} cfg
 */
function apply(base, v, cfg, reason) {
    const kesimpulan = [`${v.mass ? 'GANGGUAN TERDETEKSI SISTEM' : 'HASIL PEMERIKSAAN SISTEM'}: ${v.ringkasan}`];
    if (v.mass) return { kesimpulan, langkah: massSteps(v, !!(cfg && cfg.actions && cfg.actions.auto_recovery_notify) && deps.workerReady(), reason) };
    const rule = INDIVIDUAL[v.code];
    const steps = rule ? rule.steps(v) : [];
    const baseK = (base && base.kesimpulan) || [], baseL = (base && base.langkah) || [];
    return { kesimpulan: [...kesimpulan, ...baseK], langkah: rule && rule.mode === 'replace' ? steps : [...steps, ...baseL] };
}

module.exports = { deps, apply, massSteps };
