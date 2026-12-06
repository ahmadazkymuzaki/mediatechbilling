# 🤖 AI Features Documentation (v2.1)

Sistem ini kini dilengkapi dengan kecerdasan buatan (**Google Gemini AI**) untuk membantu operasional bisnis dan layanan pelanggan.

## 1. CEO Business Insights
Fitur ini dirancang untuk memberikan analisis cepat kepada pemilik bisnis (CEO) mengenai performa keuangan dan jaringan.

### Cara Menggunakan:
1. Buka **Admin Dashboard**.
2. Cari panel **"Izza Business Insights"**.
3. Klik tombol **"Generate Report"**.
4. AI akan menganalisis data (Total Pelanggan, Pendapatan, Tunggakan, Tren MRR) dan memberikan narasi strategi bisnis.

### Data yang Dianalisis:
- Real-time Revenue & Arrears.
- Customer growth trend (6 bulan terakhir).
- Invoice payment ratio.
- Network health status.

---

## 2. Mita - WhatsApp AI Assistant
"Mita" adalah asisten virtual yang terintegrasi dengan WhatsApp Gateway untuk menangani pertanyaan pelanggan secara otomatis.

### Kemampuan Mita:
- **Indentifikasi Pelanggan**: Secara otomatis mengenali pelanggan berdasarkan nomor WhatsApp.
- **Cek Tagihan**: Memberikan informasi invoice yang belum dibayar beserta totalnya.
- **Trouble Report**: Memahami komplain gangguan dan memberikan instruksi awal (SOP).
- **Natural Conversation**: Menjawab dengan gaya bahasa yang sopan dan manusiawi.

### Alur Kerja:
Ketika ada pesan masuk yang tidak cocok dengan perintah teks (command) standar, sistem akan mengirimkan konteks pelanggan ke Gemini AI untuk menghasilkan jawaban yang relevan.

---

## ⚙️ Konfigurasi AI

Untuk mengaktifkan fitur AI, Anda memerlukan **Gemini API Key**.

### Langkah Pengaturan:
1. Dapatkan API Key dari [Google AI Studio](https://aistudio.google.com/).
2. Tambahkan ke file `.env`:
   ```env
   GEMINI_API_KEY=your_api_key_here
   ```
3. Pengaturan Persona (SOP):
   Dapat diatur melalui tabel `web_settings` (field `ai_sop_prompt`). Secara default:
   > "Kamu adalah 'Mita', Asisten AI Customer Service MediaTech Digital. Jawablah komplain dengan sopan dan ringkas. Dilarang memberikan harga di luar sistem."

### Toggle On/Off:
Gunakan field `is_bot_active` di `web_settings` untuk mengaktifkan atau mematikan fitur asisten AI pada WhatsApp.

---

## 🛠️ Tech Stack
- **Engine**: Google Gemini Pro (via `@google/generative-ai`)
- **Integration**: `services/geminiAi.js`
- **WhatsApp Hook**: `config/agentWhatsAppIntegration.js`
