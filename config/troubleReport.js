const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const { getSetting } = require('./settingsManager');
const { sendMessage, setSock } = require('./sendMessage');
const { toWhatsAppJid } = require('../utils/phone');

// Helper function untuk format tanggal Indonesia yang benar
function formatIndonesianDateTime(date = new Date()) {
  try {
    // Handle potential system time issues
    let targetDate = new Date(date);

    // If system time is way off (like 2025), try to fix it
    const currentYear = targetDate.getFullYear();
    if (currentYear > 2024) {
      // Assume it should be 2024 and adjust
      const yearDiff = currentYear - 2024;
      targetDate = new Date(targetDate.getTime() - (yearDiff * 365 * 24 * 60 * 60 * 1000));
    }

    // Convert to Indonesian timezone (UTC+7)
    const options = {
      timeZone: 'Asia/Jakarta',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    };

    const formatter = new Intl.DateTimeFormat('id-ID', options);
    const parts = formatter.formatToParts(targetDate);

    const day = parts.find(part => part.type === 'day').value;
    const month = parts.find(part => part.type === 'month').value;
    const year = parts.find(part => part.type === 'year').value;
    const hour = parts.find(part => part.type === 'hour').value;
    const minute = parts.find(part => part.type === 'minute').value;
    const second = parts.find(part => part.type === 'second').value;

    return `${day}/${month}/${year} ${hour}:${minute}:${second}`;
  } catch (error) {
    // Fallback to simple format if anything fails
    const d = new Date(date);
    const day = d.getDate().toString().padStart(2, '0');
    const month = (d.getMonth() + 1).toString().padStart(2, '0');
    const year = 2024; // Force 2024 as fallback
    const hour = d.getHours().toString().padStart(2, '0');
    const minute = d.getMinutes().toString().padStart(2, '0');
    const second = d.getSeconds().toString().padStart(2, '0');

    return `${day}/${month}/${year} ${hour}:${minute}:${second}`;
  }
}

// Path untuk menyimpan data laporan gangguan
const troubleReportPath = path.join(__dirname, '../logs/trouble_reports.json');

// Memastikan file laporan gangguan ada
function ensureTroubleReportFile() {
  try {
    if (!fs.existsSync(path.dirname(troubleReportPath))) {
      fs.mkdirSync(path.dirname(troubleReportPath), { recursive: true });
    }

    if (!fs.existsSync(troubleReportPath)) {
      fs.writeFileSync(troubleReportPath, JSON.stringify([], null, 2), 'utf8');
      logger.info(`File laporan gangguan dibuat: ${troubleReportPath}`);
    }
  } catch (error) {
    logger.error(`Gagal membuat file laporan gangguan: ${error.message}`);
  }
}

// Mendapatkan semua laporan gangguan
function getAllTroubleReports() {
  ensureTroubleReportFile();
  try {
    const data = fs.readFileSync(troubleReportPath, 'utf8');
    return JSON.parse(data);
  } catch (error) {
    logger.error(`Gagal membaca laporan gangguan: ${error.message}`);
    return [];
  }
}

// Mendapatkan laporan gangguan berdasarkan ID
function getTroubleReportById(id) {
  const reports = getAllTroubleReports();
  return reports.find(report => report.id === id);
}

// Mendapatkan laporan gangguan berdasarkan nomor pelanggan
function getTroubleReportsByPhone(phone) {
  const reports = getAllTroubleReports();
  return reports.filter(report => report.phone === phone);
}

// Membuat laporan gangguan baru
function createTroubleReport(reportData) {
  try {
    const reports = getAllTroubleReports();

    // Generate ID unik berdasarkan timestamp dan random string
    const id = `TR${Date.now().toString().slice(-6)}${Math.random().toString(36).substring(2, 5).toUpperCase()}`;

    const newReport = {
      id,
      status: 'open', // Status awal: open, in_progress, resolved, closed
      priority: reportData.priority || 'medium', // Default priority
      technician_id: null,
      technician_name: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...reportData
    };

    reports.push(newReport);
    fs.writeFileSync(troubleReportPath, JSON.stringify(reports, null, 2), 'utf8');

    // Kirim notifikasi ke grup teknisi jika auto_ticket diaktifkan atau ini adalah auto ticket dari PPPoE
    try {
      const isAutoTicketEnabled = getSetting('trouble_report.auto_ticket', 'true') === 'true';
      const isPppoeAutoTicketEnabled = getSetting('trouble_report.auto_ticket_pppoe', 'false') === 'true';

      if (isAutoTicketEnabled || isPppoeAutoTicketEnabled) {
        sendNotificationToTechnicians(newReport);
      }
    } catch (notificationError) {
      logger.warn('Failed to send technician notification:', notificationError.message);
    }

    return newReport;
  } catch (error) {
    logger.error(`Gagal membuat laporan gangguan: ${error.message}`);
    return null;
  }
}

// Update status laporan gangguan
function updateTroubleReportStatus(id, status, notes, sendNotification = true) {
  try {
    const reports = getAllTroubleReports();
    const reportIndex = reports.findIndex(report => report.id === id);

    if (reportIndex === -1) {
      return null;
    }

    if (status) reports[reportIndex].status = status;
    reports[reportIndex].updatedAt = new Date().toISOString();

    if (notes) {
      if (!reports[reportIndex].notes) {
        reports[reportIndex].notes = [];
      }

      const noteEntry = {
        timestamp: new Date().toISOString(),
        content: notes,
        status
      };

      // Tambahkan flag notifikasi terkirim jika notifikasi akan dikirim
      if (sendNotification) {
        noteEntry.notificationSent = true;
      }

      reports[reportIndex].notes.push(noteEntry);
    }

    fs.writeFileSync(troubleReportPath, JSON.stringify(reports, null, 2), 'utf8');

    // Kirim notifikasi ke pelanggan tentang update status jika sendNotification true
    if (sendNotification) {
      sendStatusUpdateToCustomer(reports[reportIndex]);
      logger.info(`Notifikasi status laporan ${id} terkirim ke pelanggan`);
    } else {
      logger.info(`Update status laporan ${id} tanpa notifikasi ke pelanggan`);
    }

    return reports[reportIndex];
  } catch (error) {
    logger.error(`Gagal mengupdate status laporan gangguan: ${error.message}`);
    return null;
  }
}

// Menugaskan teknisi ke laporan gangguan
async function assignTechnician(id, technicianId, technicianName) {
  try {
    const reports = getAllTroubleReports();
    const reportIndex = reports.findIndex(report => report.id === id);

    if (reportIndex === -1) return null;

    reports[reportIndex].technician_id = technicianId;
    reports[reportIndex].technician_name = technicianName;
    reports[reportIndex].status = 'in_progress'; // Otomatis ubah ke in_progress saat ditugaskan
    reports[reportIndex].updatedAt = new Date().toISOString();

    if (!reports[reportIndex].notes) reports[reportIndex].notes = [];
    reports[reportIndex].notes.push({
      timestamp: new Date().toISOString(),
      content: `Ditugaskan ke teknisi: ${technicianName}`,
      status: 'in_progress',
      systemAction: true
    });

    fs.writeFileSync(troubleReportPath, JSON.stringify(reports, null, 2), 'utf8');

    // Kirim notifikasi khusus ke teknisi yang ditugaskan (Private Message)
    try {
      const userNotificationService = require('../services/userNotificationService');
      userNotificationService.sendSystemNotification(
        technicianId,
        'Teknisi',
        'system_technician_assigned',
        {
          technician: technicianName,
          location: reports[reportIndex].location || 'Lokasi Pelanggan'
        }
      );
    } catch (notifErr) {
      logger.error(`[TROUBLE] Gagal kirim push ke teknisi: ${notifErr.message}`);
    }

    return reports[reportIndex];
  } catch (error) {
    logger.error(`Gagal menugaskan teknisi: ${error.message}`);
    return null;
  }
}

// Update prioritas laporan gangguan
function updatePriority(id, priority) {
  try {
    const reports = getAllTroubleReports();
    const reportIndex = reports.findIndex(report => report.id === id);

    if (reportIndex === -1) return null;

    const oldPriority = reports[reportIndex].priority || 'medium';
    reports[reportIndex].priority = priority;
    reports[reportIndex].updatedAt = new Date().toISOString();

    if (!reports[reportIndex].notes) reports[reportIndex].notes = [];
    reports[reportIndex].notes.push({
      timestamp: new Date().toISOString(),
      content: `Prioritas diubah dari ${oldPriority} ke ${priority}`,
      status: reports[reportIndex].status,
      systemAction: true
    });

    fs.writeFileSync(troubleReportPath, JSON.stringify(reports, null, 2), 'utf8');
    return reports[reportIndex];
  } catch (error) {
    logger.error(`Gagal mengupdate prioritas: ${error.message}`);
    return null;
  }
}

// Kirim notifikasi ke teknisi dan admin
async function sendNotificationToTechnicians(report) {
  try {
    logger.info(`🔔 Mencoba mengirim notifikasi laporan gangguan ${report.id} ke teknisi dan admin`);

    const technicianGroupId = getSetting('technician_group_id', '');
    const companyHeader = getSetting('company_header', 'ALIJAYA DIGITAL NETWORK');

    const appBaseUrl = getSetting('app_base_url', 'https://mediatechdigital.net');

    // Format pesan untuk teknisi dan admin
    const message = `🚨 *LAPORAN GANGGUAN BARU*

*${companyHeader}*

📝 *ID Tiket*: ${report.id}
👤 *Pelanggan*: ${report.name || 'N/A'}
📱 *No. HP*: ${report.phone || 'N/A'}
📍 *Lokasi*: ${report.location || 'N/A'}
🔧 *Kategori*: ${report.category || 'N/A'}
🕒 *Waktu Laporan*: ${formatIndonesianDateTime(new Date(report.createdAt))}

💬 *Deskripsi Masalah*:
${report.description || 'Tidak ada deskripsi'}

📌 *Status*: ${report.status.toUpperCase()}

⚠️ *PRIORITAS TINGGI* - Silakan segera ditindaklanjuti!

🔗 *Link Penanganan*:
${appBaseUrl}/technician/troubletickets/detail/${report.id}

✅ *Claim Tiket*:
${appBaseUrl}/technician/troubletickets/claim/${report.id}`;

    logger.info(`📝 Pesan yang akan dikirim: ${message.substring(0, 100)}...`);

    let sentSuccessfully = false;

    // Kirim ke grup teknisi jika ada
    if (technicianGroupId && technicianGroupId !== '') {
      try {
        const result = await sendMessage(technicianGroupId, message);
        if (result) {
          logger.info(`✅ Notifikasi laporan gangguan ${report.id} berhasil terkirim ke grup teknisi`);
          sentSuccessfully = true;
        } else {
          logger.error(`❌ Gagal mengirim notifikasi laporan gangguan ${report.id} ke grup teknisi`);
        }
      } catch (error) {
        logger.error(`❌ Error mengirim ke grup teknisi: ${error.message}`);
      }
    } else {
      logger.warn(`⚠️ Technician group ID kosong, skip pengiriman ke grup`);
    }

    // Kirim ke nomor teknisi individual sebagai backup (hanya jika diaktifkan)
    const { sendTechnicianMessage } = require('./sendMessage');
    try {
      if (getSetting('trouble_report.notify_tech_individual', 'true') === 'true') {
        logger.info(`📤 Mencoba mengirim ke nomor teknisi individual sebagai backup`);
        const techResult = await sendTechnicianMessage(message, 'high');
        if (techResult) {
          logger.info(`✅ Notifikasi laporan gangguan ${report.id} berhasil terkirim ke nomor teknisi`);
          sentSuccessfully = true;
        } else {
          logger.error(`❌ Gagal mengirim notifikasi laporan gangguan ${report.id} ke nomor teknisi`);
        }
      } else {
        logger.info(`ℹ️ Notifikasi ke nomor teknisi individual dinonaktifkan di pengaturan`);
      }
    } catch (error) {
      logger.error(`❌ Error mengirim ke nomor teknisi: ${error.message}`);
    }

    // Fallback ke admin jika kedua metode diatas gagal
    if (!sentSuccessfully) {
      try {
        logger.info(`📤 Fallback: Mencoba mengirim ke admin`);
        const adminNumber = getSetting('admins.0', '');
        if (adminNumber && adminNumber !== '') {
          const adminMessage = `🚨 *FALLBACK NOTIFICATION*\n\n⚠️ Notifikasi teknisi gagal!\n\n${message}`;
          const adminResult = await sendMessage(adminNumber, adminMessage);
          if (adminResult) {
            logger.info(`✅ Notifikasi laporan gangguan ${report.id} berhasil terkirim ke admin sebagai fallback`);
            sentSuccessfully = true;
          }
        } else {
          logger.warn(`⚠️ Admin number tidak tersedia untuk fallback`);
        }
      } catch (adminError) {
        logger.error(`❌ Error mengirim ke admin fallback: ${adminError.message}`);
      }
    }

    // Emergency fallback ke semua admin jika masih gagal
    if (!sentSuccessfully) {
      try {
        logger.info(`📤 Emergency fallback: Mencoba mengirim ke semua admin`);
        let i = 0;
        while (i < 5) { // Max 5 admin numbers
          const adminNumber = getSetting(`admins.${i}`, '');
          if (!adminNumber) break;

          try {
            const emergencyMessage = `🆘 *EMERGENCY NOTIFICATION*\n\n❌ Semua teknisi gagal menerima notifikasi!\n\n${message}`;
            const result = await sendMessage(adminNumber, emergencyMessage);
            if (result) {
              logger.info(`✅ Emergency notification berhasil dikirim ke admin ${i}`);
              sentSuccessfully = true;
              break; // Hanya perlu 1 admin yang berhasil
            }
          } catch (e) {
            logger.error(`❌ Gagal mengirim emergency ke admin ${i}: ${e.message}`);
          }
          i++;
        }
      } catch (emergencyError) {
        logger.error(`❌ Error emergency fallback: ${emergencyError.message}`);
      }
    }

    // ALWAYS send to admin (parallel notification, tidak tergantung teknisi)
    try {
      logger.info(`📤 Mengirim notifikasi trouble report ke admin (parallel)`);

      // Get admin numbers
      let i = 0;
      let adminNotified = false;

      while (i < 3) { // Try max 3 admin numbers
        const adminNumber = getSetting(`admins.${i}`, '');
        if (!adminNumber) break;

        try {
          const adminMessage = `📋 *LAPORAN GANGGUAN - ADMIN NOTIFICATION*\n\n${message}\n\n💼 *Info Admin*:\nNotifikasi ini dikirim ke admin untuk monitoring dan koordinasi dengan teknisi.`;
          const adminResult = await sendMessage(adminNumber, adminMessage);

          if (adminResult) {
            logger.info(`✅ Notifikasi trouble report berhasil dikirim ke admin ${i}`);
            adminNotified = true;
            sentSuccessfully = true;
            break; // Cukup 1 admin yang berhasil
          } else {
            logger.warn(`⚠️ Gagal mengirim ke admin ${i}, coba admin berikutnya`);
          }
        } catch (adminError) {
          logger.error(`❌ Error mengirim ke admin ${i}: ${adminError.message}`);
        }
        i++;
      }

      if (!adminNotified) {
        logger.warn(`⚠️ Tidak ada admin yang berhasil menerima notifikasi trouble report`);
      }

    } catch (adminError) {
      logger.error(`❌ Error pada admin notification: ${adminError.message}`);
    }

    // Log hasil akhir
    if (sentSuccessfully) {
      logger.info(`✅ Notifikasi laporan gangguan ${report.id} berhasil dikirim ke teknisi dan/atau admin`);
    } else {
      logger.error(`❌ CRITICAL: Gagal mengirim notifikasi laporan gangguan ${report.id} ke SEMUA target!`);
    }

    return sentSuccessfully;
  } catch (error) {
    logger.error(`❌ Error mengirim notifikasi ke teknisi: ${error.message}`);
    logger.error(`Stack trace: ${error.stack}`);
    return false;
  }
}

// Kirim notifikasi update status ke pelanggan
async function sendStatusUpdateToCustomer(report) {
  try {
    logger.info(`Mencoba mengirim update status laporan ${report.id} ke pelanggan`);

    if (!report.phone) {
      logger.warn(`Tidak dapat mengirim update status: nomor pelanggan tidak ada`);
      return false;
    }

    const waJid = toWhatsAppJid(report.phone);
    if (!waJid) {
      logger.warn(`Tidak dapat mengirim update status: format nomor tidak valid (${report.phone})`);
      return false;
    }
    logger.info(`WhatsApp JID pelanggan: ${waJid}`);

    const companyHeader = getSetting('company_header', 'ISP Monitor');

    // Status dalam bahasa Indonesia
    const statusMap = {
      'open': 'Dibuka',
      'in_progress': 'Sedang Ditangani',
      'resolved': 'Terselesaikan',
      'closed': 'Ditutup'
    };

    // Ambil catatan terbaru jika ada
    const latestNote = report.notes && report.notes.length > 0
      ? report.notes[report.notes.length - 1].content
      : '';

    // Format pesan untuk pelanggan
    let message = `📣 *UPDATE LAPORAN GANGGUAN*
    
*${companyHeader}*

📝 *ID Tiket*: ${report.id}
🕒 *Update Pada*: ${formatIndonesianDateTime(new Date(report.updatedAt))}
📌 *Status Baru*: ${statusMap[report.status] || report.status.toUpperCase()}

${latestNote ? `💬 *Catatan Teknisi*:
${latestNote}

` : ''}`;

    // Tambahkan instruksi berdasarkan status
    if (report.status === 'open') {
      message += `Laporan Anda telah diterima dan akan segera ditindaklanjuti oleh tim teknisi kami.`;
    } else if (report.status === 'in_progress') {
      message += `Tim teknisi kami sedang menangani laporan Anda. Mohon kesabarannya.`;
    } else if (report.status === 'resolved') {
      message += `✅ Laporan Anda telah diselesaikan. Jika masalah sudah benar-benar teratasi, silakan tutup laporan ini melalui portal pelanggan.

Jika masalah masih berlanjut, silakan tambahkan komentar pada laporan ini.`;
    } else if (report.status === 'closed') {
      message += `🙏 Terima kasih telah menggunakan layanan kami. Laporan ini telah ditutup.`;
    }

    message += `

Jika ada pertanyaan, silakan hubungi kami.`;

    logger.info(`Pesan update status yang akan dikirim: ${message.substring(0, 100)}...`);

    // Kirim ke pelanggan
    const result = await sendMessage(waJid, message);

    if (result) {
      logger.info(`✅ Update status laporan ${report.id} berhasil terkirim ke pelanggan ${report.phone}`);
      
      // --- TAMBAHKAN PUSH NOTIFICATION KE PELANGGAN ---
      try {
        const db = require('../services/database');
        const userNotificationService = require('../services/userNotificationService');
        
        db.get("SELECT id FROM customers WHERE phone = ?", [report.phone], (err, row) => {
          if (!err && row) {
            userNotificationService.addNotification(
              row.id,
              'Customer',
              'Update Laporan Gangguan 🛠️',
              `Status laporan #${report.id} Anda kini: ${statusMap[report.status] || report.status}`
            );
          }
        });
      } catch (pushErr) {
        logger.error(`[TROUBLE] Gagal kirim push ke pelanggan: ${pushErr.message}`);
      }

      return true;
    } else {
      logger.error(`❌ Gagal mengirim update status laporan ${report.id} ke pelanggan ${report.phone}`);
      return false;
    }
  } catch (error) {
    logger.error(`❌ Error mengirim update status ke pelanggan: ${error.message}`);
    logger.error(`Stack trace: ${error.stack}`);
    return false;
  }
}

// Menghapus laporan gangguan berdasarkan ID
function deleteTroubleReport(id) {
  try {
    const reports = getAllTroubleReports();
    const filteredReports = reports.filter(report => report.id !== id);

    if (reports.length === filteredReports.length) {
      return false; // Tidak ada yang dihapus
    }

    fs.writeFileSync(troubleReportPath, JSON.stringify(filteredReports, null, 2), 'utf8');
    logger.info(`Laporan gangguan ${id} berhasil dihapus`);
    return true;
  } catch (error) {
    logger.error(`Gagal menghapus laporan gangguan ${id}: ${error.message}`);
    return false;
  }
}

// Menghapus banyak laporan gangguan sekaligus
function bulkDeleteTroubleReports(ids) {
  try {
    if (!Array.isArray(ids) || ids.length === 0) return false;

    const reports = getAllTroubleReports();
    const filteredReports = reports.filter(report => !ids.includes(report.id));

    if (reports.length === filteredReports.length) {
      return false;
    }

    fs.writeFileSync(troubleReportPath, JSON.stringify(filteredReports, null, 2), 'utf8');
    logger.info(`${reports.length - filteredReports.length} laporan gangguan berhasil dihapus secara massal`);
    return true;
  } catch (error) {
    logger.error(`Gagal menghapus laporan gangguan secara massal: ${error.message}`);
    return false;
  }
}

// Menghapus SEMUA laporan gangguan
function deleteAllTroubleReports() {
  try {
    const reports = getAllTroubleReports();
    const count = reports.length;
    if (count === 0) return { success: true, count: 0 };
    fs.writeFileSync(troubleReportPath, JSON.stringify([], null, 2), 'utf8');
    logger.info(`Semua ${count} laporan gangguan berhasil dihapus`);
    return { success: true, count };
  } catch (error) {
    logger.error(`Gagal menghapus semua laporan gangguan: ${error.message}`);
    return { success: false, error: error.message };
  }
}

// Inisialisasi saat modul dimuat
ensureTroubleReportFile();

// Fungsi untuk set sock instance
function setSockInstance(sockInstance) {
  setSock(sockInstance);
}

// Fungsi untuk membuat laporan ringkasan berkala (per jam)
async function generateHourlyTroubleReport() {
  try {
    const reports = getAllTroubleReports();
    const openReports = reports.filter(r => r.status === 'open');
    const inProgressReports = reports.filter(r => r.status === 'in_progress');
    const resolvedToday = reports.filter(r => r.status === 'resolved' && new Date(r.updatedAt).toDateString() === new Date().toDateString());

    if (openReports.length === 0 && inProgressReports.length === 0) {
      logger.info('Tidak ada laporan gangguan aktif, skip laporan per jam');
      return false;
    }

    const companyHeader = getSetting('company_header', 'ALIJAYA DIGITAL NETWORK');

    let message = `📊 *RINGKASAN LAPORAN GANGGUAN*
    
*${companyHeader}*
⏰ *Waktu*: ${formatIndonesianDateTime(new Date())}

📈 *Statistik Aktif*:
🔴 *Open*: ${openReports.length} tiket
🔵 *Proses*: ${inProgressReports.length} tiket
🟢 *Selesai Hari Ini*: ${resolvedToday.length} tiket

📋 *Daftar Tiket Open*:
`;

    if (openReports.length > 0) {
      openReports.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)).forEach((r, index) => {
        message += `${index + 1}. [#${r.id}] ${r.name || 'N/A'} - ${r.category || 'N/A'}\n`;
      });
    } else {
      message += `_Tidak ada tiket baru_\n`;
    }

    message += `\n💡 _Silakan segera ditindaklanjuti untuk menjaga kepuasan pelanggan._`;

    const appBaseUrl = getSetting('app_base_url', 'https://mediatechdigital.net');
    message += `\n\n🔗 *Lihat Semua Tiket*:\n${appBaseUrl}/technician/troubletickets`;

    const technicianGroupId = getSetting('technician_group_id', '');
    let sent = false;

    if (technicianGroupId) {
      const result = await sendMessage(technicianGroupId, message);
      if (result) sent = true;
    }

    // Selalu kirim ke admin juga sebagai laporan berkala
    const adminNumber = getSetting('admins.0', '');
    if (adminNumber) {
      await sendMessage(adminNumber, message);
      sent = true;
    }

    return sent;
  } catch (error) {
    logger.error(`Gagal membuat laporan gangguan per jam: ${error.message}`);
    return false;
  }
}

// Fungsi untuk mengecek peringatan SLA (Colekan Tiket)
async function checkSlaWarnings() {
  try {
    const slaHours = parseInt(getSetting('trouble_report.sla_warning_hours', '4'));
    const reports = getAllTroubleReports();
    const now = new Date();

    // Tiket yang masih OPEN dan sudah lebih dari X jam
    const overdueReports = reports.filter(r => {
      if (r.status !== 'open') return false;
      const created = new Date(r.createdAt);
      const diffMs = now - created;
      const diffHours = diffMs / (1000 * 60 * 60);
      return diffHours >= slaHours;
    });

    if (overdueReports.length === 0) return;

    const companyHeader = getSetting('company_header', 'ALIJAYA DIGITAL NETWORK');
    const technicianGroupId = getSetting('technician_group_id', '');

    let message = `⏰ *COLEKAN SLA (TICKET OVERDUE)*
    
*${companyHeader}*
⚠️ Terdapat ${overdueReports.length} tiket yang belum direspon selama > ${slaHours} jam:

`;

    overdueReports.forEach((r, index) => {
      message += `${index + 1}. [#${r.id}] ${r.name} (${r.category})\n   Terbuka sejak: ${formatIndonesianDateTime(new Date(r.createdAt))}\n`;
    });

    message += `\n👉 Mohon teknisi segera merespon tiket di atas agar SLA tetap terjaga.`;

    if (technicianGroupId) {
      await sendMessage(technicianGroupId, message);
    }

    return true;
  } catch (error) {
    logger.error(`Gagal cek SLA warnings: ${error.message}`);
  }
}

module.exports = {
  getAllTroubleReports,
  getTroubleReportById,
  getTroubleReportsByPhone,
  createTroubleReport,
  updateTroubleReportStatus,
  deleteTroubleReport,
  bulkDeleteTroubleReports,
  deleteAllTroubleReports,
  sendNotificationToTechnicians,
  sendStatusUpdateToCustomer,
  assignTechnician,
  updatePriority,
  setSockInstance,
  generateHourlyTroubleReport,
  checkSlaWarnings
};
