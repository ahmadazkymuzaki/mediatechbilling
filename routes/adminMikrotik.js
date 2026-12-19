const express = require('express');
const router = express.Router();
const { adminAuth } = require('./adminAuth');
const { 
    getPPPoEUsers, 
    addPPPoEUser, 
    editPPPoEUser, 
    deletePPPoEUser, 
    getPPPoEProfiles, 
    addPPPoEProfile, 
    editPPPoEProfile, 
    deletePPPoEProfile, 
    getPPPoEProfileDetail,
    getHotspotProfiles,
    addHotspotProfile,
    editHotspotProfile,
    deleteHotspotProfile,
    getHotspotProfileDetail,
    kickPPPoEUser,
    getMikrotikPPPoEStats,
    restartRouter,
    testRadiusConnection,
    resetRadiusPool
} = require('../config/mikrotik');
const { getRouters } = require('../config/billing');
const { dbGet, dbAll } = require('../services/dbService');
const fs = require('fs');
const path = require('path');
const { getSettingsWithCache } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');

const mikrotikMirrorService = require('../services/mikrotikMirrorService');

// GET: List User PPPoE
router.get('/mikrotik', adminAuth, async (req, res) => {
  try {
    const routers = await getRouters();
    const router_id = req.query.router_id || (routers.length > 0 ? routers[0].id : null);
    
    // Find selected router config
    const selectedRouter = routers.find(r => r.id == router_id);
    
    const settings = getSettingsWithCache();
    res.render('admin/network/adminMikrotik', {
      users: [], 
      routers,
      selectedRouterId: router_id,
      settings,
      page: 'mikrotik',
      versionInfo: getVersionInfo(),
      versionBadge: getVersionBadge()
    });
  } catch (err) {
    console.error('Error loading Mikrotik page:', err);
    const settings = getSettingsWithCache();
    res.render('admin/network/adminMikrotik', {
      users: [],
      routers: [],
      selectedRouterId: null,
      error: 'Gagal memuat halaman MikroTik: ' + err.message,
      settings,
      page: 'mikrotik',
      versionInfo: getVersionInfo(),
      versionBadge: getVersionBadge()
    });
  }
});

// GET: Paginated User Data for DataTables (High Performance)
router.get('/mikrotik/api/users', adminAuth, async (req, res) => {
  try {
    const { start, length, search, draw, order, router_id } = req.query;
    
    if (!router_id) {
        return res.json({ draw: draw || 0, recordsTotal: 0, recordsFiltered: 0, data: [] });
    }

    // Get router config from DB
    const routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);

    if (!routerConfig) {
        return res.json({ draw: draw || 0, recordsTotal: 0, recordsFiltered: 0, data: [], error: 'Router tidak ditemukan' });
    }

    const allUsers = await getPPPoEUsers(routerConfig);
    
    if (!allUsers.success) {
        return res.json({ draw: draw || 0, recordsTotal: 0, recordsFiltered: 0, data: [], error: allUsers.message });
    }

    let filtered = allUsers.data;
    // Tambahkan virtual_address otomatis jika router cabang memakai Netmap 1:1 WireGuard
    try {
        const wgHub = require('../services/wireguardHubService');
        const netmapPairs = await wgHub.getNetmapPairsForRouter(routerConfig.id);
        if (netmapPairs.length > 0) {
            filtered = filtered.map((u) => ({
                ...u,
                virtual_address: u.address ? wgHub.translateToVirtualIp(u.address, netmapPairs) : null
            }));
        }
    } catch (_) {}

    let searchVal = '';
    if (typeof search === 'string') {
        searchVal = search.trim().toLowerCase();
    } else if (search && typeof search.value === 'string') {
        searchVal = search.value.trim().toLowerCase();
    } else if (req.query['search[value]']) {
        searchVal = req.query['search[value]'].trim().toLowerCase();
    }

    if (searchVal) {
        filtered = filtered.filter(u => 
            (u.name && u.name.toLowerCase().includes(searchVal)) || 
            (u.service && u.service.toLowerCase().includes(searchVal)) ||
            (u.profile && u.profile.toLowerCase().includes(searchVal)) ||
            (u.comment && u.comment.toLowerCase().includes(searchVal)) ||
            (u.address && String(u.address).toLowerCase().includes(searchVal))
        );
    }

    // Robust sorting extraction
    let orderColumnIdx = null;
    let orderDir = 'asc';
    
    if (order && order.length > 0 && order[0]) {
        orderColumnIdx = parseInt(order[0].column);
        orderDir = order[0].dir || 'asc';
    } else if (req.query['order[0][column]'] !== undefined) {
        orderColumnIdx = parseInt(req.query['order[0][column]']);
        orderDir = req.query['order[0][dir]'] || 'asc';
    }

    if (orderColumnIdx !== null && !isNaN(orderColumnIdx)) {
        const sortColumns = [null, 'name', 'address', 'password', 'profile', 'comment', 'active'];
        const colName = sortColumns[orderColumnIdx];
        if (colName) {
            filtered.sort((a, b) => {
                let valA = a[colName];
                let valB = b[colName];
                
                if (valA === undefined || valA === null) valA = '';
                if (valB === undefined || valB === null) valB = '';
                
                if (typeof valA === 'string') valA = valA.toLowerCase();
                if (typeof valB === 'string') valB = valB.toLowerCase();
                
                if (valA < valB) return orderDir === 'asc' ? -1 : 1;
                if (valA > valB) return orderDir === 'asc' ? 1 : -1;
                return 0;
            });
        }
    }

    const total = allUsers.data.length;
    const filteredTotal = filtered.length;
    const data = filtered.slice(parseInt(start) || 0, (parseInt(start) || 0) + (parseInt(length) || 10));

    res.json({
      draw: parseInt(draw) || 0,
      recordsTotal: total,
      recordsFiltered: filteredTotal,
      data: data
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST: Tambah User PPPoE
router.post('/mikrotik/add-user', adminAuth, async (req, res) => {
  try {
    const { username, password, profile, router_id } = req.body;
    const routerConfig = await getRouterConfig(router_id);
    await addPPPoEUser({ username, password, profile }, routerConfig);
    res.json({ success: true });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// Helper for router config
async function getRouterConfig(id) {
    if (!id) throw new Error('router_id is required');
    const row = await dbGet('SELECT * FROM routers WHERE id = ?', [id]);
    if (!row) throw new Error('Router not found');
    return row;
}

// POST: Edit User PPPoE
router.post('/mikrotik/edit-user', adminAuth, async (req, res) => {
  try {
    const { id, username, password, profile, router_id } = req.body;
    const routerConfig = await getRouterConfig(router_id);
    await editPPPoEUser({ id, username, password, profile }, routerConfig);
    res.json({ success: true });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// POST: Hapus User PPPoE
router.post('/mikrotik/delete-user', adminAuth, async (req, res) => {
  try {
    const { id, router_id } = req.body;
    const routerConfig = await getRouterConfig(router_id);
    await deletePPPoEUser(id, routerConfig);
    res.json({ success: true });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// GET: List Profile PPPoE
router.get('/mikrotik/profiles', adminAuth, async (req, res) => {
  try {
    const routers = await getRouters();
    const router_id = req.query.router_id || (routers.length > 0 ? routers[0].id : null);
    const routerConfig = routers.find(r => r.id == router_id);
    
    let profiles = [];
    let error = null;
    
    if (routerConfig) {
        const result = await getPPPoEProfiles(routerConfig);
        if (result.success) {
            profiles = result.data;
        } else {
            error = result.message;
        }
    }

    const settings = getSettingsWithCache();
    res.render('admin/network/adminMikrotikProfiles', {
        profiles,
        routers,
        selectedRouterId: router_id,
        error,
        settings,
        page: 'mikrotik-profiles',
        versionInfo: getVersionInfo(),
        versionBadge: getVersionBadge()
    });
  } catch (err) {
    console.error('Error loading PPPoE profiles:', err);
    const settings = getSettingsWithCache();
    res.render('admin/network/adminMikrotikProfiles', {
      profiles: [],
      routers: [],
      selectedRouterId: null,
      error: 'Gagal mengambil data profile PPPoE: ' + err.message,
      settings,
      page: 'mikrotik-profiles',
      versionInfo: getVersionInfo(),
      versionBadge: getVersionBadge()
    });
  }
});

// GET: API Daftar Profile PPPoE (untuk dropdown)
router.get('/mikrotik/profiles/api', adminAuth, async (req, res) => {
  try {
    const { router_id } = req.query;
    const routerConfig = await getRouterConfig(router_id);
    const result = await getPPPoEProfiles(routerConfig);
    if (result.success) {
      res.json({ success: true, profiles: result.data });
    } else {
      res.json({ success: false, profiles: [], message: result.message });
    }
  } catch (err) {
    res.json({ success: false, profiles: [], message: err.message });
  }
});

// GET: API Detail Profile PPPoE
router.get('/mikrotik/profile/:id', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { router_id } = req.query;
    const routerConfig = await getRouterConfig(router_id);
    const result = await getPPPoEProfileDetail(id, routerConfig);
    if (result.success) {
      res.json({ success: true, profile: result.data });
    } else {
      res.json({ success: false, profile: null, message: result.message });
    }
  } catch (err) {
    res.json({ success: false, profile: null, message: err.message });
  }
});

// POST: Tambah Profile PPPoE
router.post('/mikrotik/add-profile', adminAuth, async (req, res) => {
  try {
    const { router_id } = req.body;
    const routerConfig = await getRouterConfig(router_id);
    const result = await addPPPoEProfile(req.body, routerConfig);
    if (result.success) {
      res.json({ success: true });
    } else {
      res.json({ success: false, message: result.message });
    }
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// POST: Edit Profile PPPoE
router.post('/mikrotik/edit-profile', adminAuth, async (req, res) => {
  try {
    const { router_id } = req.body;
    const routerConfig = await getRouterConfig(router_id);
    const result = await editPPPoEProfile(req.body, routerConfig);
    if (result.success) {
      res.json({ success: true });
    } else {
      res.json({ success: false, message: result.message });
    }
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// POST: Hapus Profile PPPoE
router.post('/mikrotik/delete-profile', adminAuth, async (req, res) => {
  try {
    const { id, router_id } = req.body;
    const routerConfig = await getRouterConfig(router_id);
    const result = await deletePPPoEProfile(id, routerConfig);
    if (result.success) {
      res.json({ success: true });
    } else {
      res.json({ success: false, message: result.message });
    }
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// GET: List Profile Hotspot
router.get('/mikrotik/hotspot-profiles', adminAuth, async (req, res) => {
  try {
    const routers = await getRouters();
    const router_id = req.query.router_id || (routers.length > 0 ? routers[0].id : null);
    const routerConfig = routers.find(r => r.id == router_id);

    let profiles = [];
    let error = null;

    if (routerConfig) {
        const result = await getHotspotProfiles(routerConfig);
        if (result.success) {
            profiles = result.data;
        } else {
            error = result.message;
        }
    }

    const settings = getSettingsWithCache();
    res.render('admin/network/adminMikrotikHotspotProfiles', {
        profiles,
        routers,
        selectedRouterId: router_id,
        error,
        settings,
        page: 'hotspot-profiles',
        versionInfo: getVersionInfo(),
        versionBadge: getVersionBadge()
    });
  } catch (err) {
    console.error('Error loading Hotspot profiles:', err);
    const settings = getSettingsWithCache();
    res.render('admin/network/adminMikrotikHotspotProfiles', {
      profiles: [],
      routers: [],
      selectedRouterId: null,
      error: 'Gagal mengambil data profile Hotspot: ' + err.message,
      settings,
      page: 'hotspot-profiles',
      versionInfo: getVersionInfo(),
      versionBadge: getVersionBadge()
    });
  }
});

// GET: API Daftar Profile Hotspot
router.get('/mikrotik/hotspot-profiles/api', adminAuth, async (req, res) => {
  try {
    const { router_id } = req.query;
    const routerConfig = await getRouterConfig(router_id);
    const result = await getHotspotProfiles(routerConfig);
    if (result.success) {
      res.json({ success: true, profiles: result.data });
    } else {
      res.json({ success: false, profiles: [], message: result.message });
    }
  } catch (err) {
    res.json({ success: false, profiles: [], message: err.message });
  }
});

// GET: API Detail Profile Hotspot
router.get('/mikrotik/hotspot-profiles/detail/:id', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { router_id } = req.query;
    const routerConfig = await getRouterConfig(router_id);
    const result = await getHotspotProfileDetail(id, routerConfig);
    if (result.success) {
      res.json({ success: true, profile: result.data });
    } else {
      res.json({ success: false, profile: null, message: result.message });
    }
  } catch (err) {
    res.json({ success: false, profile: null, message: err.message });
  }
});

// POST: Tambah Profile Hotspot
router.post('/mikrotik/hotspot-profiles/add', adminAuth, async (req, res) => {
  try {
    const { router_id } = req.body;
    const routerConfig = await getRouterConfig(router_id);
    const result = await addHotspotProfile(req.body, routerConfig);
    if (result.success) {
      res.json({ success: true });
    } else {
      res.json({ success: false, message: result.message });
    }
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// POST: Edit Profile Hotspot
router.post('/mikrotik/hotspot-profiles/edit', adminAuth, async (req, res) => {
  try {
    const { router_id } = req.body;
    const routerConfig = await getRouterConfig(router_id);
    const result = await editHotspotProfile(req.body, routerConfig);
    if (result.success) {
      res.json({ success: true });
    } else {
      res.json({ success: false, message: result.message });
    }
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// POST: Hapus Profile Hotspot
router.post('/mikrotik/hotspot-profiles/delete', adminAuth, async (req, res) => {
  try {
    const { id, router_id } = req.body;
    const routerConfig = await getRouterConfig(router_id);
    const result = await deleteHotspotProfile(id, routerConfig);
    if (result.success) {
      res.json({ success: true });
    } else {
      res.json({ success: false, message: result.message });
    }
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// POST: Putuskan sesi PPPoE user
router.post('/mikrotik/disconnect-session', adminAuth, async (req, res) => {
  try {
    const { username, router_id } = req.body;
    if (!username) return res.json({ success: false, message: 'Username tidak boleh kosong' });
    const routerConfig = await getRouterConfig(router_id);
    const result = await kickPPPoEUser(username, routerConfig);
    res.json(result);
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// GET: Get PPPoE user statistics
router.get('/mikrotik/user-stats', adminAuth, async (req, res) => {
  try {
    let rawId = String(req.query.router_id || '').trim();
    const routers = await getRouters();

    if (!routers || routers.length === 0) {
        return res.json({
            success: true,
            totalUsers: 0,
            activeUsers: 0,
            offlineUsers: 0,
            message: 'Belum ada router terdaftar'
        });
    }

    // Aggregate across all routers when router_id=all
    if (rawId.toLowerCase() === 'all') {
        const results = await Promise.all(
            routers.map((r) => getMikrotikPPPoEStats(r).catch(() => ({ success: false, total: 0, active: 0, offline: 0 })))
        );
        const totalUsers = results.reduce((s, x) => s + Number(x?.total || 0), 0);
        const activeUsers = results.reduce((s, x) => s + Number(x?.active || 0), 0);
        const offlineUsers = results.reduce((s, x) => s + Number(x?.offline || 0), 0);
        return res.json({ success: true, totalUsers, activeUsers, offlineUsers });
    }

    // Resolve requested router, or fall back cleanly to first active router if missing/stale/invalid
    const parsedId = /^\d+$/.test(rawId) ? parseInt(rawId, 10) : null;
    let routerConfig = parsedId ? routers.find((r) => Number(r.id) === parsedId) : null;
    if (!routerConfig && parsedId) {
        routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [parsedId]);
    }
    if (!routerConfig) {
        routerConfig = routers[0];
    }

    const stats = await getMikrotikPPPoEStats(routerConfig);
    if (stats.success) {
      res.json({ 
        success: true, 
        totalUsers: stats.total, 
        activeUsers: stats.active, 
        offlineUsers: stats.offline 
      });
    } else {
      throw new Error('Gagal mengambil data dari Mikrotik: ' + stats.message);
    }
  } catch (err) {
    console.error('Error getting PPPoE user stats:', err);
    res.status(500).json({ 
      success: false, 
      message: err.message,
      totalUsers: 0,
      activeUsers: 0,
      offlineUsers: 0
    });
  }
});

// POST: Restart Mikrotik
router.post('/mikrotik/restart', adminAuth, async (req, res) => {
  try {
    const { router_id } = req.body;
    const routerConfig = await getRouterConfig(router_id);
    const result = await restartRouter(routerConfig);
    if (result.success) {
      res.json({ success: true, message: result.message });
    } else {
      res.json({ success: false, message: result.message });
    }
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// POST: Test Koneksi RADIUS
router.post('/mikrotik/test-radius', adminAuth, async (req, res) => {
  try {
    const result = await testRadiusConnection();
    res.json(result);
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// ============================================================================
// DASHBOARD SERVER MIKROTIK (SNMP v2c Live Traffic: Metro, Backup, Ethernet)
// ============================================================================
const mikrotikSnmpMonitor = require('../services/mikrotikSnmpMonitorService');

// GET: Halaman Dashboard Server MikroTik
router.get('/mikrotik/dashboard', adminAuth, async (req, res) => {
  try {
    const routers = await mikrotikSnmpMonitor.getActiveRouters();
    const settings = getSettingsWithCache();
    res.render('admin/network/server-dashboard', {
      title: 'Dashboard Server MikroTik',
      routers,
      settings,
      appSettings: req.appSettings || settings,
      page: 'mikrotik-dashboard',
      versionInfo: getVersionInfo(),
      versionBadge: getVersionBadge()
    });
  } catch (err) {
    console.error('Error loading Dashboard Server MikroTik:', err);
    res.status(500).render('error', {
      message: 'Gagal memuat Dashboard Server MikroTik: ' + err.message,
      error: err.message,
      appSettings: req.appSettings || getSettingsWithCache()
    });
  }
});

// GET: Live SNMP snapshot semua router (Metro, Backup, Ethernet + CPU/RAM + Max Peak)
router.get('/mikrotik/api/server-dashboard/live', adminAuth, async (req, res) => {
  try {
    const data = await mikrotikSnmpMonitor.getDashboardLiveSnapshot();
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET: Histori traffic tersimpan di SQLite (1H, 6H, 12H, 24H, 7D, 30D)
router.get('/mikrotik/api/server-dashboard/history', adminAuth, async (req, res) => {
  try {
    const { router_id, interface_name, category, hours } = req.query;
    const data = await mikrotikSnmpMonitor.getTrafficHistory({
      routerId: router_id || null,
      interfaceName: interface_name || null,
      category: category || 'metro',
      hours: Number(hours) || 24
    });
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST: Ubah kategori interface per-router (metro / backup / ethernet)
router.post('/mikrotik/api/server-dashboard/interface-role', adminAuth, async (req, res) => {
  try {
    const { router_id, interface_name, category } = req.body || {};
    const data = await mikrotikSnmpMonitor.setInterfaceRole(router_id, interface_name, category);
    res.json({ success: true, message: `Kategori ${interface_name} diubah ke ${String(category).toUpperCase()}`, data });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// POST: Reset rekor puncak (Max RX/TX) per router atau semua router
router.post('/mikrotik/api/server-dashboard/reset-peaks', adminAuth, async (req, res) => {
  try {
    const routerId = req.body && req.body.router_id !== undefined ? req.body.router_id : null;
    await mikrotikSnmpMonitor.resetPeaks(routerId);
    res.json({ success: true, message: 'Rekor puncak traffic berhasil direset' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
