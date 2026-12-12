const express = require('express');
const router = express.Router();

/**
 * Pemantauan downtime PPPoE kini memakai polling (services/pppoeDowntime.js), bukan webhook.
 * Dua alamat ini dipertahankan HANYA sebagai penerima kosong: script on-up/on-down lama di profil PPPoE
 * yang masih memanggil /tool fetch ke sini tidak boleh gagal (kegagalan fetch menghentikan sisa script,
 * termasuk notifikasi Telegram). Tidak ada autentikasi, query, atau penulisan database di sini.
 * Hapus file ini setelah semua pemanggilan /api/webhook/pppoe-* dibuang dari profil PPPoE di MikroTik.
 */
router.get(['/pppoe-down', '/pppoe-up'], (req, res) => res.status(200).send('OK'));

module.exports = router;
