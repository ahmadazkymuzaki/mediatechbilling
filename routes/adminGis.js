/** Halaman dashboard GIS Integration (Infra & Mapping). Data & aksi lewat /api/gis/* (izin ditegakkan di API). */
const express = require('express');
const router = express.Router();
const { adminAuth } = require('./adminAuth');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');

router.get('/gis', adminAuth, (req, res) => {
    res.render('admin/network/gis-integration', {
        title: 'GIS Integration',
        page: 'gis',
        appSettings: req.appSettings,
        versionInfo: getVersionInfo(),
        versionBadge: getVersionBadge()
    });
});

module.exports = router;
