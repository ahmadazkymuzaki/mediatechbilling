/** Teks, warna badge, dan format untuk halaman penjualan voucher. */
const badge = (map) => (value) => map[value] || { text: 'Belum disinkronkan', tone: 'secondary' };

module.exports = {
    payment: badge({
        pending: { text: 'Menunggu pembayaran', tone: 'warning' },
        paid: { text: 'Berhasil', tone: 'success' },
        failed: { text: 'Gagal', tone: 'danger' },
        cancelled: { text: 'Dibatalkan', tone: 'secondary' },
        expired: { text: 'Kedaluwarsa', tone: 'secondary' }
    }),
    issue: badge({
        waiting: { text: 'Belum diterbitkan', tone: 'secondary' },
        issued: { text: 'Berhasil diterbitkan', tone: 'success' },
        partial: { text: 'Sebagian gagal', tone: 'danger' },
        failed: { text: 'Gagal diterbitkan', tone: 'danger' }
    }),
    usage: badge({
        unused: { text: 'Belum digunakan', tone: 'info' },
        active: { text: 'Aktif / Digunakan', tone: 'success' },
        expired: { text: 'Kedaluwarsa', tone: 'secondary' },
        cancelled: { text: 'Dibatalkan', tone: 'danger' }
    }),
    buyer: badge({
        aktif: { text: 'Voucher berjalan', tone: 'success' },
        pernah: { text: 'Pernah membeli', tone: 'primary' },
        belum: { text: 'Belum membayar', tone: 'secondary' }
    }),
    rupiah: (value) => (value === null || value === undefined ? '-' : `Rp ${Number(value).toLocaleString('id-ID')}`),
    date: (value) => (value ? String(value).slice(0, 16) : '-'),
    /** Voucher yang username = password adalah kredensial: samarkan untuk peran selain admin. */
    maskUsername: (username, password) => {
        const text = String(username || '');
        if (password && password !== text) return text;
        return text.length > 3 ? `${text.slice(0, 2)}${'•'.repeat(text.length - 3)}${text.slice(-1)}` : '•••';
    }
};
