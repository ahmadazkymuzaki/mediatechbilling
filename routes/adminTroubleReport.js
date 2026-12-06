const express = require('express');
const router = express.Router();
const { adminAuth } = require('./adminAuth');
const { 
  getAllTroubleReports, 
  getTroubleReportById, 
  updateTroubleReportStatus,
  deleteTroubleReport,
  bulkDeleteTroubleReports,
  deleteAllTroubleReports,
  assignTechnician,
  updatePriority
} = require('../config/troubleReport');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const billingManager = require('../config/billing');
const pppoeNotifications = require('../config/pppoe-notifications');
const db = require('../services/database');
const { getSetting, getBooleanSetting, parseStrictBoolean, updateSetting, clearSettingsCache } = require('../config/settingsManager');

// Middleware admin auth untuk semua route
router.use(adminAuth);

// GET: Halaman daftar semua laporan gangguan
router.get('/', (req, res) => {
  // Baca laporan HANYA untuk stats dan list kategori — JANGAN kirim seluruh data ke view
  const reports = getAllTroubleReports();
  
  // Hitung stats
  const stats = {
    total: reports.length,
    open: reports.filter(r => r.status === 'open').length,
    inProgress: reports.filter(r => r.status === 'in_progress').length,
    resolved: reports.filter(r => r.status === 'resolved').length,
    closed: reports.filter(r => r.status === 'closed').length
  };

  // Ambil unique categories untuk dropdown filter
  const categories = [...new Set(reports.map(r => r.category).filter(Boolean))].sort();
  
  const pppoeSettings = pppoeNotifications.getPPPoENotificationSettings();
  
  const settings = {
    technician_group_id: getSetting('technician_group_id', ''),
    notify_tech_individual: getBooleanSetting('trouble_report.notify_tech_individual', true),
    auto_resolve_pppoe: getBooleanSetting('trouble_report.auto_resolve_pppoe', false),
    auto_resolve_notify_customer: getBooleanSetting('trouble_report.auto_resolve_notify_customer', false),
    sla_warning_hours: getSetting('trouble_report.sla_warning_hours', '4'),
    massive_outage_threshold: getSetting('trouble_report.massive_outage_threshold', '3'),
    auto_ticket_pppoe: getBooleanSetting('trouble_report.auto_ticket_pppoe', false),
    auto_ticket_threshold: getSetting('trouble_report.auto_ticket_threshold', '5')
  };

  billingManager.getTechnicians().then(technicians => {
    res.render('admin/customers/trouble-reports', {
      // TIDAK passing 'reports' — data tabel diambil via AJAX DataTables
      stats,
      categories,
      technicians,
      settings,
      monitoringEnabled: pppoeSettings.enabled,
      title: 'Manajemen Laporan Gangguan',
      versionInfo: getVersionInfo(),
      versionBadge: getVersionBadge()
    });
  }).catch(err => {
    console.error('Error fetching technicians:', err);
    res.render('admin/customers/trouble-reports', {
      stats,
      categories,
      technicians: [],
      settings,
      monitoringEnabled: false,
      title: 'Manajemen Laporan Gangguan',
      versionInfo: getVersionInfo(),
      versionBadge: getVersionBadge()
    });
  });
});

// GET: API endpoint server-side pagination untuk DataTables
router.get('/api/data', (req, res) => {
  try {
    const { draw, search, status, category, priority, start, length, order } = req.query;
    const searchValue = (search && typeof search === 'object') ? search.value : (req.query['search[value]'] || search || '');
    const limit = parseInt(length) || 25;
    const offset = parseInt(start) || 0;

    // Baca semua data satu kali
    let reports = getAllTroubleReports();
    const totalRecords = reports.length;

    // Filter status
    if (status && status !== 'all') {
      reports = reports.filter(r => r.status === status);
    }
    // Filter category
    if (category && category !== 'all') {
      reports = reports.filter(r => r.category === category);
    }
    // Filter priority
    if (priority && priority !== 'all') {
      reports = reports.filter(r => (r.priority || 'medium') === priority);
    }
    // Search (by id, name, phone, description, category)
    if (searchValue) {
      const q = searchValue.toLowerCase();
      reports = reports.filter(r =>
        (r.id || '').toLowerCase().includes(q) ||
        (r.name || '').toLowerCase().includes(q) ||
        (r.phone || '').toLowerCase().includes(q) ||
        (r.description || '').toLowerCase().includes(q) ||
        (r.category || '').toLowerCase().includes(q)
      );
    }

    const filteredCount = reports.length;

    // Sort: default terbaru dulu
    const orderDir = (req.query['order[0][dir]'] || 'desc') === 'asc' ? 1 : -1;
    const orderCol = req.query['order[0][column]'] || '0';
    const colMap = ['updatedAt', 'id', 'name', 'status', 'priority', 'technician_name', 'updatedAt'];
    const sortField = colMap[parseInt(orderCol)] || 'updatedAt';
    reports.sort((a, b) => {
      const va = a[sortField] || '';
      const vb = b[sortField] || '';
      return va < vb ? -orderDir : va > vb ? orderDir : 0;
    });

    // Paginate
    const pageData = reports.slice(offset, offset + limit);

    res.json({
      draw: parseInt(draw) || 1,
      recordsTotal: totalRecords,
      recordsFiltered: filteredCount,
      data: pageData.map(r => ({
        id: r.id,
        name: r.name || '-',
        phone: r.phone || '-',
        status: r.status,
        priority: r.priority || 'medium',
        category: r.category || '-',
        technician_name: r.technician_name || null,
        updatedAt: r.updatedAt,
        createdAt: r.createdAt
      }))
    });
  } catch (error) {
    console.error('Error fetching trouble report data:', error);
    res.status(500).json({ error: error.message });
  }
});


// GET: Halaman detail laporan gangguan
router.get('/detail/:id', (req, res) => {
  const reportId = req.params.id;
  
  // Dapatkan detail laporan
  const report = getTroubleReportById(reportId);
  
  // Validasi laporan ditemukan
  if (!report) {
    req.flash('error', 'Laporan gangguan tidak ditemukan');
    return res.redirect('/admin/trouble');
  }
  
  // Dapatkan semua teknisi aktif
  billingManager.getTechnicians().then(technicians => {
    // Render halaman detail laporan
    res.render('admin/customers/trouble-report-detail', {
      report,
      technicians,
      title: `Detail Laporan #${reportId}`,
      versionInfo: getVersionInfo(),
      versionBadge: getVersionBadge()
    });
  }).catch(err => {
    console.error('Error fetching technicians:', err);
    res.render('admin/customers/trouble-report-detail', {
      report,
      technicians: [],
      title: `Detail Laporan #${reportId}`,
      versionInfo: getVersionInfo(),
      versionBadge: getVersionBadge()
    });
  });
});

// POST: Update status laporan gangguan
router.post('/update-status/:id', (req, res) => {
  const reportId = req.params.id;
  const { status, notes, sendNotification } = req.body;
  
  // Validasi status
  const validStatuses = ['open', 'in_progress', 'resolved', 'closed'];
  if (!validStatuses.includes(status)) {
    return res.status(400).json({
      success: false,
      message: 'Status tidak valid'
    });
  }
  
  // Update status laporan dengan parameter sendNotification
  const updatedReport = updateTroubleReportStatus(reportId, status, notes, sendNotification);
  
  if (!updatedReport) {
    return res.status(500).json({
      success: false,
      message: 'Gagal mengupdate status laporan'
    });
  }
  
  res.json({
    success: true,
    message: 'Status laporan berhasil diupdate',
    report: updatedReport
  });
});

// POST: Tambah catatan pada laporan tanpa mengubah status
router.post('/add-note/:id', (req, res) => {
  const reportId = req.params.id;
  const { notes } = req.body;
  
  // Dapatkan detail laporan untuk mendapatkan status saat ini
  const report = getTroubleReportById(reportId);
  
  if (!report) {
    return res.status(404).json({
      success: false,
      message: 'Laporan tidak ditemukan'
    });
  }
  
  // Update laporan dengan catatan baru tanpa mengubah status
  const updatedReport = updateTroubleReportStatus(reportId, report.status, notes);
  
  if (!updatedReport) {
    return res.status(500).json({
      success: false,
      message: 'Gagal menambahkan catatan'
    });
  }
  
  res.json({
    success: true,
    message: 'Catatan berhasil ditambahkan',
    report: updatedReport
  });
});

// DELETE: Hapus satu laporan gangguan
router.delete('/delete/:id', (req, res) => {
  const success = deleteTroubleReport(req.params.id);
  if (success) {
    res.json({ success: true, message: 'Laporan berhasil dihapus' });
  } else {
    res.status(500).json({ success: false, message: 'Gagal update prioritas.' });
  }
});

// GET: Claim tiket (Penugasan cepat)
router.get('/claim/:id', async (req, res) => {
  const { id } = req.params;
  const report = getTroubleReportById(id);
  
  if (!report) {
    return res.status(404).send('Laporan tidak ditemukan');
  }

  // Ambil semua teknisi aktif
  try {
    const technicians = await billingManager.getTechnicians();
    res.render('admin/customers/trouble-claim', {
      report,
      technicians,
      title: 'Claim Tiket Gangguan'
    });
  } catch (err) {
    res.status(500).send('Error loading technicians');
  }
});

// POST: Proses claim tiket
router.post('/claim/:id', async (req, res) => {
  const { id } = req.params;
  const { technician_id } = req.body;
  
  try {
    const technicians = await billingManager.getTechnicians();
    const tech = technicians.find(t => t.id == technician_id);
    
    if (!tech) {
      return res.status(400).json({ success: false, message: 'Teknisi tidak valid' });
    }
    
    const result = await assignTechnician(id, tech.id, tech.name);
    
    if (result) {
      res.json({ success: true, message: `Tiket berhasil diklaim oleh ${tech.name}` });
    } else {
      res.status(500).json({ success: false, message: 'Gagal klaim tiket' });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem' });
  }
});

// POST: Hapus massal laporan gangguan
router.post('/delete-bulk', (req, res) => {
  const { ids } = req.body;
  
  if (!ids || !Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ success: false, message: 'ID tidak valid' });
  }
  
  const success = bulkDeleteTroubleReports(ids);
  if (success) {
    res.json({ success: true, message: `${ids.length} laporan berhasil dihapus` });
  } else {
    res.status(500).json({ success: false, message: 'Gagal menghapus laporan secara massal' });
  }
});

// DELETE: Hapus SEMUA laporan gangguan
router.delete('/delete-all', (req, res) => {
  const result = deleteAllTroubleReports();
  if (result.success) {
    res.json({ success: true, message: `Semua ${result.count} laporan berhasil dihapus`, count: result.count });
  } else {
    res.status(500).json({ success: false, message: result.error || 'Gagal menghapus semua laporan' });
  }
});

// POST: Tugaskan teknisi ke laporan
router.post('/assign-technician/:id', async (req, res) => {
  const { technicianId, technicianName } = req.body;
  const reportId = req.params.id;
  
  if (!technicianId || !technicianName) {
    return res.status(400).json({ success: false, message: 'Data teknisi tidak lengkap' });
  }
  
  const updatedReport = await assignTechnician(reportId, technicianId, technicianName);
  
  if (updatedReport) {
    res.json({ success: true, message: `Berhasil ditugaskan ke ${technicianName}`, report: updatedReport });
  } else {
    res.status(500).json({ success: false, message: 'Gagal menugaskan teknisi' });
  }
});

// POST: Update prioritas laporan
router.post('/update-priority/:id', (req, res) => {
  const { priority } = req.body;
  const reportId = req.params.id;
  
  const validPriorities = ['low', 'medium', 'high', 'critical'];
  if (!validPriorities.includes(priority)) {
    return res.status(400).json({ success: false, message: 'Prioritas tidak valid' });
  }
  
  const updatedReport = updatePriority(reportId, priority);
  
  if (updatedReport) {
    res.json({ success: true, message: `Prioritas diubah ke ${priority}`, report: updatedReport });
  } else {
    res.status(500).json({ success: false, message: 'Gagal mengubah prioritas' });
  }
});

// POST: Toggle PPPoE Monitoring
router.post('/toggle-monitoring', (req, res) => {
  const nextEnabled = parseStrictBoolean(req.body?.enabled, false);
  
  try {
    const success = pppoeNotifications.setNotificationStatus(nextEnabled);
    if (success) {
      res.json({ success: true, enabled: nextEnabled, message: `Monitoring PPPoE ${nextEnabled ? 'diaktifkan' : 'dinonaktifkan'}` });
    } else {
      res.status(500).json({ success: false, message: 'Gagal mengubah status monitoring' });
    }
  } catch (error) {
    console.error('Error toggling monitoring:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST: Test Kirim Pesan ke Group ID
router.post('/test-group-message', async (req, res) => {
  const { groupId, message } = req.body;
  
  if (!groupId || !message) {
    return res.status(400).json({ success: false, message: 'Group ID dan pesan harus diisi' });
  }
  
  try {
    const whatsappNotifications = require('../config/whatsapp-notifications');
    // Jika whatsappNotifications belum memiliki instance sock, coba ambil dari global
    if (!whatsappNotifications.sock && global.whatsappSocket) {
        whatsappNotifications.setSock(global.whatsappSocket);
    }
    
    // Gunakan fungsi sendToConfiguredGroups tapi dengan override ID jika perlu
    // Karena sendToConfiguredGroups menggunakan ID dari settings, kita buat fungsi kirim langsung
    if (!whatsappNotifications.sock) {
        return res.status(500).json({ success: false, message: 'WhatsApp tidak terhubung' });
    }

    const companyHeader = getSetting('company_header', '📱 SISTEM BILLING 📱\n\n');
    const footerSeparator = '\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n';
    const footerInfo = footerSeparator + getSetting('footer_info', 'Powered by MediaTech Digital');
    const fullMessage = `${companyHeader}${message}${footerInfo}`;

    await whatsappNotifications.sock.sendMessage(groupId, { text: fullMessage });
    
    res.json({ success: true, message: 'Pesan berhasil dikirim ke grup' });
  } catch (error) {
    console.error('Error testing group message:', error);
    res.status(500).json({ success: false, message: 'Gagal mengirim pesan: ' + error.message });
  }
});

// POST: Simpan pengaturan laporan gangguan
router.post('/settings', async (req, res) => {
  try {
    const { 
      technician_group_id, 
      notify_tech_individual, 
      auto_resolve_pppoe,
      auto_resolve_notify_customer,
      sla_warning_hours,
      massive_outage_threshold,
      auto_ticket_pppoe, 
      auto_ticket_threshold 
    } = req.body;
    if (technician_group_id !== undefined) {
      updateSetting('technician_group_id', technician_group_id);
    }
    updateSetting('trouble_report.notify_tech_individual', parseStrictBoolean(notify_tech_individual, false));
    updateSetting('trouble_report.auto_resolve_pppoe', parseStrictBoolean(auto_resolve_pppoe, false));
    updateSetting('trouble_report.auto_resolve_notify_customer', parseStrictBoolean(auto_resolve_notify_customer, false));
    if (sla_warning_hours !== undefined) {
      updateSetting('trouble_report.sla_warning_hours', String(sla_warning_hours));
    }
    if (massive_outage_threshold !== undefined) {
      updateSetting('trouble_report.massive_outage_threshold', String(massive_outage_threshold));
    }
    updateSetting('trouble_report.auto_ticket_pppoe', parseStrictBoolean(auto_ticket_pppoe, false));
    if (auto_ticket_threshold !== undefined) {
      updateSetting('trouble_report.auto_ticket_threshold', String(auto_ticket_threshold));
    }
    clearSettingsCache();

    res.json({ success: true, message: 'Pengaturan berhasil disimpan' });
  } catch (error) {
    console.error('Error saving trouble settings:', error);
    res.status(500).json({ success: false, message: 'Gagal menyimpan pengaturan' });
  }
});

module.exports = router;
