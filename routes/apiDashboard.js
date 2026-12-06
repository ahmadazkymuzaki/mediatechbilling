const express = require('express');
const router = express.Router();
const logger = require('../config/logger');
const { getInterfaceTraffic, getInterfaces } = require('../config/mikrotik');
const { adminAuth } = require('./adminAuth');

// Require authenticated admin session strictly on dashboard API routes (avoid intercepting sibling /api/* routers)
router.use('/dashboard', adminAuth);

// API: GET /api/dashboard/traffic?interface=ether1&router_id=1
const { getSetting } = require('../config/settingsManager');
const { dbGet, dbAll } = require('../services/dbService');

router.get('/dashboard/traffic', async (req, res) => {
  let iface = req.query.interface;
  const routerId = req.query.router_id;
  
  if (!iface) {
    iface = getSetting('main_interface', 'ether1');
  }

  try {
    logger.info(`📈 [TRAFFIC-API] Fetching traffic for ${iface} on router ${routerId || 'default'}...`);
    let routerConfig = null;
    if (routerId) {
      routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [routerId]);
    }

    const traffic = await getInterfaceTraffic(iface, routerConfig);
    logger.info(`📈 [TRAFFIC-API] Results: rx=${traffic.rx}, tx=${traffic.tx}`);
    res.json({ success: true, rx: traffic.rx, tx: traffic.tx, interface: iface });
  } catch (e) {
    logger.error('📈 [TRAFFIC-API] Error:', e);
    res.json({ success: false, rx: 0, tx: 0, message: e.message });
  }
});

// API: GET /api/dashboard/interfaces?router_id=1
router.get('/dashboard/interfaces', async (req, res) => {
  const routerId = req.query.router_id;
  
  try {
    let routerConfig = null;
    if (routerId) {
      routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [routerId]);
    }

    const interfaces = await getInterfaces(routerConfig);
    if (interfaces.success) {
      const commonInterfaces = interfaces.data.filter(iface => {
        const name = iface.name.toLowerCase();
        return name.startsWith('ether') || 
               name.startsWith('wlan') || 
               name.startsWith('sfp') || 
               name.startsWith('vlan') || 
               name.startsWith('bridge') || 
               name.startsWith('bond') ||
               name.startsWith('pppoe') ||
               name.startsWith('lte');
      });
      
      res.json({ 
        success: true, 
        interfaces: commonInterfaces.map(iface => ({
          name: iface.name,
          type: iface.type,
          disabled: iface.disabled === 'true',
          running: iface.running === 'true'
        }))
      });
    } else {
      res.json({ success: false, interfaces: [], message: interfaces.message });
    }
  } catch (e) {
    res.json({ success: false, interfaces: [], message: e.message });
  }
});

// API: GET /api/dashboard/routers - Mendapatkan daftar router yang aktif
router.get('/dashboard/routers', async (req, res) => {
  try {
    logger.info('🏢 [ROUTERS-API] Fetching active routers...');
    const routers = await dbAll('SELECT id, name FROM routers WHERE is_active = 1');
    logger.info(`🏢 [ROUTERS-API] Found ${routers.length} routers`);
    res.json({ success: true, data: routers });
  } catch (e) {
    logger.error('🏢 [ROUTERS-API] Error:', e);
    res.json({ success: false, data: [] });
  }
});

const adminNotificationService = require('../services/adminNotificationService');

// API: GET /api/dashboard/notifications/unread - Get unread admin notifications
router.get('/dashboard/notifications/unread', async (req, res) => {
  try {
    const notifications = await adminNotificationService.getUnreadNotifications(10);
    res.json({ success: true, data: notifications });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// API: POST /api/dashboard/notifications/mark-read - Mark notification as read
router.post('/dashboard/notifications/mark-read', async (req, res) => {
  const { id } = req.body;
  try {
    if (id === 'all') {
      await adminNotificationService.markAllAsRead();
    } else {
      await adminNotificationService.markAsRead(id);
    }
    res.json({ success: true });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

module.exports = router;
