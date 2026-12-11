// Aturan absensi dan HRIS yang tidak bergantung database.
const SHIFT_START = { Pagi: '08:00', Siang: '14:00', Malam: '22:00' };
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const wibMinutes = (date) => (date.getUTCHours() * 60 + date.getUTCMinutes() + 7 * 60) % 1440;

/**
 * Menit keterlambatan di luar toleransi (0 = tepat waktu).
 * Penilaian aktif hanya bila jam masuk kantor diisi; jadwal shift hari itu mengalahkan jam kantor.
 */
function lateMinutes(clockIn, { workStart, tolerance, shift }) {
    if (!TIME.test(workStart || '')) return 0;
    const [hour, minute] = (SHIFT_START[shift] || workStart).split(':').map(Number);
    let diff = wibMinutes(clockIn) - (hour * 60 + minute);
    if (diff < -720) diff += 1440;
    const allowed = Number(tolerance) || 0;
    return diff > allowed ? diff : 0;
}

/** Clock in sore/malam (>= 18.00 WIB) yang masih terbuka boleh ditutup keesokan paginya. */
function isOvernight(attendance, now) {
    const start = new Date(attendance?.clock_in || NaN);
    return !!attendance && !attendance.clock_out && wibMinutes(start) >= 18 * 60 && now - start < 16 * 3600 * 1000;
}

const inRange = (min, max) => (v) => v !== '' && Number.isFinite(Number(v)) && Number(v) >= min && Number(v) <= max;
const SETTING_RULES = {
    office_latitude: inRange(-90, 90),
    office_longitude: inRange(-180, 180),
    max_attendance_radius: inRange(10, 100000),
    late_penalty: inRange(0, 100000000),
    base_allowance: inRange(0, 1000000000),
    late_tolerance_minutes: inRange(0, 240),
    work_start_time: (v) => v === '' || TIME.test(v)
};

/** Nama kunci pertama yang nilainya tidak sah, atau null. */
const invalidSetting = (settings) => Object.keys(settings).find((key) => SETTING_RULES[key] && !SETTING_RULES[key](String(settings[key]).trim())) || null;

module.exports = { lateMinutes, isOvernight, invalidSetting, SHIFT_START };
