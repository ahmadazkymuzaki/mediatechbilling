const express = require('express');
const router = express.Router();
const { 
  getAllTroubleReports, 
  getTroubleReportById, 
  assignTechnician,
  updateTroubleReportStatus
} = require('../config/troubleReport');
const { technicianAuth } = require('./technicianAuth');
const billingManager = require('../config/billing');
const { getSetting } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const logger = require('../config/logger');

// GET: Halaman daftar tiket gangguan untuk teknisi
router.get('/list', technicianAuth, async (req, res) => {
  try {
    const reports = getAllTroubleReports();
    // Filter tiket yang relevan dengan area teknisi jika perlu
    // Namun untuk saat ini kita tampilkan semua atau yang di-assign ke dia
    
    res.render('technician/tickets/trouble-list', {
      title: 'Tiket Gangguan',
      reports,
      technician: req.technician,
      settings: {
        company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
      },
      versionInfo: getVersionInfo(),
      versionBadge: getVersionBadge()
    });
  } catch (error) {
    logger.error('Error loading technician trouble list:', error);
    res.status(500).send('Internal Server Error');
  }
});

// GET: Claim tiket (Penugasan cepat dari WhatsApp)
router.get('/claim/:id', technicianAuth, async (req, res) => {
  const { id } = req.params;
  const report = getTroubleReportById(id);
  
  if (!report) {
    return res.status(404).send('Laporan tidak ditemukan');
  }

  // Jika sudah login sebagai teknisi, kita bisa langsung arahkan ke halaman konfirmasi
  // atau otomatis claim jika dia yang klik.
  // Tapi untuk keamanan, biarkan dia konfirmasi di halaman.
  
  res.render('technician/tickets/trouble-claim', {
    report,
    technician: req.technician,
    title: 'Claim Tiket Gangguan'
  });
});

// POST: Proses claim tiket
router.post('/claim/:id', technicianAuth, async (req, res) => {
  const { id } = req.params;
  const technicianId = req.technician.id;
  const technicianName = req.technician.name;
  
  try {
    const result = await assignTechnician(id, technicianId, technicianName);
    
    if (result) {
      res.json({ success: true, message: `Tiket berhasil diklaim oleh Anda (${technicianName})` });
    } else {
      res.status(500).json({ success: false, message: 'Gagal klaim tiket' });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem' });
  }
});

// GET: Detail laporan gangguan untuk teknisi
router.get('/detail/:id', technicianAuth, (req, res) => {
  const { id } = req.params;
  const report = getTroubleReportById(id);
  
  if (!report) {
    return res.status(404).send('Laporan tidak ditemukan');
  }
  
  res.render('technician/tickets/trouble-detail', {
    title: 'Detail Tiket Gangguan',
    report,
    technician: req.technician,
    settings: {
      company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
    },
    versionInfo: getVersionInfo(),
    versionBadge: getVersionBadge()
  });
});

module.exports = router;
