// Foto absensi disimpan di luar folder public; hanya dibuka lewat rute yang memeriksa login.
const fs = require('fs');
const path = require('path');

const PRIVATE_DIR = () => process.env.ATTENDANCE_PHOTO_DIR || path.join(__dirname, '..', 'data', 'attendance_photos');
const LEGACY_DIR = path.join(__dirname, '..', 'public', 'uploads', 'attendances'); // foto sebelum perubahan ini
const NAME = /^clock_in_(\d+)_\d+\.jpg$/;

async function save(technicianId, buffer) {
    await fs.promises.mkdir(PRIVATE_DIR(), { recursive: true });
    const name = `clock_in_${Number(technicianId)}_${Date.now()}.jpg`;
    await fs.promises.writeFile(path.join(PRIVATE_DIR(), name), buffer);
    return name;
}

/** Kirim foto bila ada; ownerId membatasi ke foto milik teknisi tersebut. */
function send(res, name, ownerId = null) {
    const match = NAME.exec(String(name || ''));
    const file = match && (ownerId === null || Number(match[1]) === Number(ownerId))
        ? [PRIVATE_DIR(), LEGACY_DIR].map((dir) => path.join(dir, name)).find((candidate) => fs.existsSync(candidate))
        : null;
    if (!file) return res.status(404).send('Foto tidak ditemukan');
    res.set('Cache-Control', 'private, no-store');
    return res.sendFile(file);
}

module.exports = { save, send };
