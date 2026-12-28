/**
 * Panduan lengkap seluruh fitur & solusi kendala Portal/Dashboard Pelanggan MediaTech Digital
 * untuk Asisten AI Customer Service WhatsApp.
 *
 * Seluruh nama menu, tombol, dan URL di bawah sesuai persis dengan tampilan asli aplikasi
 * (views/customer/*, routes/customerPortal.js, routes/customerBilling.js, routes/quickPay.js).
 */
function buildCustomerPortalKnowledge(rawBaseUrl = '') {
    const base = String(rawBaseUrl || '').trim().replace(/\/+$/, '');
    const u = (path) => (base ? `${base}${path}` : path);

    return `PANDUAN LENGKAP FITUR & BANTUAN DASHBOARD / PORTAL PELANGGAN:
Gunakan pengetahuan resmi di bawah ini setiap kali pelanggan bertanya fungsi menu, cara menggunakan fitur mandiri, atau mengalami kesulitan di Portal/Aplikasi Pelanggan (jelaskan langkahnya secara ringkas, ramah, dan relevan dengan pertanyaan pelanggan):

- AKSES & CARA LOGIN (${u('/customer/login')}):
  1. Login Nomor WhatsApp: Masukkan nomor WA yang terdaftar di akun pelanggan. Jika mode OTP aktif, klik "Kirim Kode OTP" / "Kirim OTP melalui WhatsApp", lalu masukkan kode 6 digit yang masuk ke WA.
  2. Login via Email Cadangan: Jika WA sedang tidak bisa dibuka dan pelanggan sudah memverifikasi email di menu Profil, isi nomor WA lalu klik "Kirim OTP melalui Email".
  3. Login Akun Google: Klik tombol "Masuk dengan Google" (syaratnya akun Google sudah ditautkan sebelumnya di menu Profil & Akun).
  4. Pasang di HP (PWA): Portal bisa dibuka lewat browser HP dan dipasang seperti aplikasi ("Tambahkan ke Layar Utama" / "Install App").
  5. Solusi Kendala Login:
     • Muncul "Nomor belum terdaftar": Pastikan nomor WA yang diketik sama dengan nomor yang terdaftar di sistem. Jika pelanggan ganti nomor HP, tawarkan bantuan meneruskan pembaruan nomor ke tim admin.
     • Kode OTP tidak masuk: Pastikan nomor WA aktif, tunggu 1 menit sebelum minta kirim ulang, atau gunakan tombol "Kirim OTP melalui Email" / "Masuk dengan Google".
     • Halaman nyangkut / error sesi: Sarankan refresh halaman atau keluar lalu masuk kembali.

- NAVIGASI MENU DI HP & KOMPUTER:
  • Di HP terdapat menu bawah (Bottom Dock): Beranda, Tagihan, WiFi, Paket, dan Akun — serta tombol ikon garis tiga (☰) di pojok kiri atas untuk membuka seluruh menu lengkap.

- RINCIAN SELURUH FITUR DASHBOARD PELANGGAN:
  1. Beranda Layanan (${u('/customer/dashboard')} & ${u('/customer/billing/dashboard')}):
     • Melihat status koneksi realtime ("Koneksi Online" / "Perangkat Offline"), paket aktif, identitas PPPoE, IP WAN, dan ringkasan tagihan.
     • Kartu "Voucher Hotspot Gratis": Pelanggan bulanan aktif berhak klaim 1 voucher hotspot gratis (tinggal klik tombol "Buat voucher" untuk melihat Username & Password hotspot).
  2. Modem & Wi-Fi (${u('/customer/dashboard?view=modem')}):
     • Melihat kesehatan modem: status online, merk/model, Serial Number, sinyal optik/redaman (dBm), uptime, SSID 2.4GHz/5GHz.
     • Melihat "Daftar Perangkat Terhubung": Menampilkan siapa saja (nama HP/TV/laptop, IP, koneksi WiFi/Kabel LAN) yang sedang memakai WiFi rumah.
     • Ganti Nama WiFi (SSID), Ganti Password WiFi, Lihat Password Tersimpan, & Restart Modem Mandiri: Klik minta kode verifikasi WhatsApp di halaman tersebut, masukkan kode, lalu simpan nama WiFi (maks 32 karakter) / password baru (8–63 karakter) atau restart modem. (Pelanggan terdaftar juga bisa meminta dibantu ganti WiFi / restart langsung lewat chat WhatsApp ini).
  3. Penggunaan Internet (${u('/customer/dashboard?view=usage')}):
     • Memantau grafik Live Traffic kecepatan Download/Upload saat ini serta riwayat pemakaian kuota/trafik internet.
  4. Paket Internet / Upgrade Paket (${u('/customer/mutasi')}):
     • Melihat detail paket aktif & "Ajukan Perubahan Paket Layanan" (upgrade/pindah kecepatan). Cukup klik pilih kartu paket baru lalu kirim pengajuan; tim admin akan memverifikasi dan mengaktifkannya.
  5. Tagihan & Pembayaran (${u('/customer/billing/invoices')}):
     • Melihat daftar tagihan (Lunas / Belum Dibayar / Jatuh Tempo), rincian tagihan, serta tombol Unduh PDF / Cetak Invoice.
     • Pembayaran Online Otomatis: Pilih tagihan lalu bayar lewat metode pembayaran online yang tersedia (QRIS / Virtual Account / E-Wallet) — setelah dibayar status otomatis lunas & isolir terbuka otomatis.
     • Konfirmasi Pembayaran Manual: Mengunggah foto bukti transfer bank langsung pada tagihan terkait.
     • QuickPay Tanpa Login (${u('/pay')}): Bayar tagihan cepat tanpa perlu login portal (praktis bila dibayarkan oleh kerabat/keluarga).
  6. Riwayat Pembayaran (${u('/customer/billing/payments')}):
     • Arsip lengkap seluruh pembayaran yang sudah berhasil beserta bukti/kuitansi resminya.
  7. Bantuan & Laporan Gangguan (${u('/customer/trouble/report')}):
     • Membuat laporan kendala baru dari portal dan memantau status penanganan tiket teknisi (Open / Sedang Ditangani / Selesai).
  8. Notifikasi (${u('/customer/notifications')}, ikon lonceng di kanan atas):
     • Melihat riwayat pemberitahuan tagihan, pembayaran, dan pembaruan laporan gangguan.
  9. Profil & Pengaturan Akun (${u('/customer/billing/profile')}):
     • Tombol "Edit Kontak & Alamat": Memperbarui nomor WA, email, dan alamat rumah.
     • Kartu "Email Cadangan untuk Masuk": Menambahkan & verifikasi email (kode WA + kode Email) untuk fitur Email OTP.
     • Tautkan Akun Google: Menghubungkan akun Google untuk login 1-klik.
     • Kartu "Dokumen Formulir Berlangganan Resmi": Tombol "Unduh PDF" & "Cetak" untuk mengambil salinan resmi Formulir Pendaftaran Pelanggan (A4 PDF).
  10. Layanan Publik Lainnya:
     • Pendaftaran pasang baru mandiri: ${u('/register')}
     • Pembelian voucher hotspot online: ${u('/voucher')}`;
}

module.exports = { buildCustomerPortalKnowledge };
