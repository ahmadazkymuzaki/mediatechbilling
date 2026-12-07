const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const { findDeviceByTag } = require('../config/addWAN');
const { findDeviceByPPPoE, genieacsApi } = require('../config/genieacs');
const { sendMessage } = require('../config/sendMessage');
const { getSettingsWithCache, getSetting, getBooleanSetting } = require('../config/settingsManager');
const billingManager = require('../config/billing');
const authHistoryService = require('../services/authHistoryService');
const userNotificationService = require('../services/userNotificationService');
const { normalizePhone, generatePhoneVariants, toWhatsAppJid } = require('../utils/phone');
const { signPortalJwt, verifyPortalJwt, revokeJwt, timingSafeEqualStr } = require('../utils/securityConfig');
const { regenerateSession } = require('../middleware/security');
const { authGate, actionLimiter, loginFailed, loginSucceeded, captchaInfo } = require('../middleware/authGuard');
const { resolveTrustedClientIp } = require('../utils/ipSecurityUtils');
const {
    maskIdentifier,
    logCustomerAuthEvent,
    findCustomerForAuth,
    saveSession,
    customerLoginRateLimit: _legacyCustomerLoginRateLimit,
    customerTokenVerifyRateLimit,
    BoundedTtlCache
} = require('../services/customerAuthService');
const auditService = require('../services/auditService');
const router = express.Router();

const wantsJson = (req) => Boolean(req.xhr || (req.headers.accept && req.headers.accept.includes('json')));

// Web Push Configuration
const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;

// Bounded Memory Cache untuk menyimpan pemetaan Phone -> DeviceID GenieACS
// Mencegah kebocoran memori saat aplikasi berjalan lama
const DISCOVERY_CACHE_TTL = 30 * 60 * 1000; // 30 menit
const deviceDiscoveryCache = new BoundedTtlCache({ maxEntries: 2000, defaultTtlMs: DISCOVERY_CACHE_TTL });

// Batasi waktu tunggu integrasi eksternal (GenieACS/MikroTik/notifikasi) agar dashboard tidak pernah menggantung
function withTimeoutSafe(promise, ms, fallback = null) {
    let id;
    const timeout = new Promise((resolve) => { id = setTimeout(() => resolve(fallback), ms); });
    return Promise.race([Promise.resolve(promise).catch(() => fallback), timeout]).finally(() => clearTimeout(id));
}

// Helper to parse cookies safely from header
const getCookie = (req, name) => {
    try {
        if (!req || !req.headers || typeof req.headers.cookie !== 'string') return null;
        const cookies = req.headers.cookie.split(';');
        for (const raw of cookies) {
            const trimmed = raw.trim();
            if (trimmed.startsWith(name + '=')) {
                return decodeURIComponent(trimmed.slice(name.length + 1));
            }
        }
        return null;
    } catch (_) {
        return null;
    }
};

// Middleware untuk mengecek session pelanggan (Support Persistent Cookie)
const customerAuth = async (req, res, next) => {
    const startTime = Date.now();
    const requestId = req.requestId || crypto.randomUUID();
    const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown').replace('::ffff:', '');

    try {
        // 1. Check session first
        let phone = req.session && req.session.phone;

        // 2. Fallback to persistent cookie
        if (!phone) {
            const token = getCookie(req, 'customer_token');
            if (token) {
                const verifyStart = Date.now();
                try {
                    const decoded = verifyPortalJwt(token, 'customer');
                    const verifyDurationMs = Date.now() - verifyStart;
                    phone = decoded.phone;

                    if (req.session) {
                        req.session.phone = phone;
                        let dbDurationMs = null;
                        try {
                            const lookup = await findCustomerForAuth(phone);
                            dbDurationMs = lookup.durationMs;
                            if (lookup.customer) {
                                req.session.customer_username = lookup.customer.username;
                                req.session.customer_phone = phone;
                            } else {
                                req.session.customer_username = `temp_${phone}`;
                                req.session.customer_phone = phone;
                            }
                        } catch (dbErr) {
                            req.session.customer_username = `temp_${phone}`;
                            req.session.customer_phone = phone;
                            logCustomerAuthEvent({
                                requestId,
                                endpoint: req.originalUrl,
                                stage: 'customer_auth_restore_db',
                                httpStatus: 200,
                                dbDurationMs: dbErr.dbDurationMs || null,
                                verifyDurationMs,
                                sessionStatus: 'restored_fallback',
                                tokenStatus: 'valid',
                                errorCategory: dbErr.errorCategory || 'DB_ERROR',
                                errorMessage: dbErr.message,
                                maskedUser: maskIdentifier(phone),
                                clientIp
                            });
                        }
                        await saveSession(req);
                    }
                    logCustomerAuthEvent({
                        requestId,
                        endpoint: req.originalUrl,
                        stage: 'customer_auth_cookie_restore',
                        httpStatus: 200,
                        verifyDurationMs,
                        totalDurationMs: Date.now() - startTime,
                        sessionStatus: 'restored',
                        tokenStatus: 'valid',
                        maskedUser: maskIdentifier(phone),
                        clientIp
                    });
                } catch (error) {
                    res.clearCookie('customer_token', { path: '/' });
                    logCustomerAuthEvent({
                        requestId,
                        endpoint: req.originalUrl,
                        stage: 'customer_auth_cookie_verify',
                        httpStatus: 401,
                        verifyDurationMs: Date.now() - verifyStart,
                        totalDurationMs: Date.now() - startTime,
                        sessionStatus: 'none',
                        tokenStatus: 'invalid_or_expired',
                        errorCategory: 'TOKEN_INVALID',
                        errorMessage: error.message,
                        clientIp
                    });
                }
            }
        }

        if (!phone) {
            if (wantsJson(req)) {
                return res.status(401).json({ success: false, message: 'Sesi berakhir. Silakan login kembali.' });
            }
            return res.redirect('/customer/login');
        }

        next();
    } catch (err) {
        logCustomerAuthEvent({
            requestId,
            endpoint: req.originalUrl,
            stage: 'customer_auth_middleware',
            httpStatus: 500,
            totalDurationMs: Date.now() - startTime,
            errorCategory: 'SESSION_ERROR',
            errorMessage: err.message,
            clientIp
        });
        if (wantsJson(req)) {
            return res.status(500).json({ success: false, message: 'Gagal memverifikasi sesi. Silakan muat ulang halaman.' });
        }
        return res.redirect('/customer/login');
    }
};

// Phone helpers: normalize and variants (imported from utils/phone)

// Validasi nomor pelanggan - PRIORITAS KE BILLING SYSTEM
async function isValidCustomer(phone) {
  try {
    // 1. Cek di database billing terlebih dahulu (coba semua varian)
    const variants = generatePhoneVariants(phone);
    console.log(`🔍 [VALIDATION] Checking customer with phone variants:`, variants);
    
    for (const v of variants) {
      try {
        const customer = await billingManager.getCustomerByPhone(v);
        if (customer) {
          console.log(`✅ [VALIDATION] Customer found in billing database: ${v} (input: ${phone})`);
          return true; // Pelanggan valid jika ada di billing
        }
      } catch (error) {
        console.log(`⚠️ [VALIDATION] Error checking variant ${v}:`, error.message);
      }
    }
    
    // 2. Jika tidak ada di billing, cek di GenieACS sebagai fallback (Optimized Multi-Tag Query)
    let device = null;
    try {
        const { findDeviceByTagsMulti } = require('../config/addWAN');
        const { findDeviceByPPPoE } = require('../config/genieacs');
        
        const withTimeout = (promise, ms) => {
            let id;
            const timeout = new Promise((_, rej) => id = setTimeout(() => rej(new Error('timeout')), ms));
            return Promise.race([promise, timeout]).finally(() => clearTimeout(id));
        };

        console.log(`🔍 [VALIDATION] Searching GenieACS with multi-tag query`);
        device = await withTimeout(findDeviceByTagsMulti(variants), 5000);
        
        // Final fallback: PPPoE
        if (!device) {
            let variantWithPPPoE = null;
            for (const v of variants) {
                try {
                    const cust = await billingManager.getCustomerByPhone(v);
                    if (cust && cust.pppoe_username) {
                        variantWithPPPoE = v;
                        break;
                    }
                } catch (e) {}
            }
            
            if (variantWithPPPoE) {
                const customer = await billingManager.getCustomerByPhone(variantWithPPPoE);
                if (customer && customer.pppoe_username) {
                    device = await withTimeout(findDeviceByPPPoE(customer.pppoe_username), 4000);
                }
            }
        }
    } catch (error) {
        console.warn('⚠️ [VALIDATION] GenieACS validation fallback failed:', error.message);
    }
    
    if (device) {
      console.log(`✅ [VALIDATION] Customer found in GenieACS: ${phone}`);
      return true;
    }
    
    console.log(`❌ [VALIDATION] Customer not found in billing or GenieACS: ${phone}`);
    return false;
    
  } catch (error) {
    console.error('❌ [VALIDATION] Error in isValidCustomer:', error);
    return false;
  }
}

// Simpan OTP sementara di memory dengan batas kapasitas & TTL otomatis
const otpStore = new BoundedTtlCache({ maxEntries: 5000, defaultTtlMs: 5 * 60 * 1000 });

// parameterPaths dan getParameterWithPaths dari WhatsApp bot
const parameterPaths = {
  rxPower: [
    'VirtualParameters.RXPower',
    'VirtualParameters.redaman',
    'InternetGatewayDevice.WANDevice.1.WANPONInterfaceConfig.RXPower'
  ],
  pppoeIP: [
    'VirtualParameters.pppoeIP',
    'VirtualParameters.pppIP',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress'
  ],
  pppUsername: [
    'VirtualParameters.pppoeUsername',
    'VirtualParameters.pppUsername',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username'
  ],
  uptime: [
    'VirtualParameters.getdeviceuptime',
    'InternetGatewayDevice.DeviceInfo.UpTime'
  ],
  userConnected: [
    'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.TotalAssociations'
  ]
};
function getParameterWithPaths(device, paths) {
  for (const path of paths) {
    const parts = path.split('.');
    let value = device;
    for (const part of parts) {
      if (value && typeof value === 'object' && part in value) {
        value = value[part];
        if (value && value._value !== undefined) value = value._value;
      } else {
        value = undefined;
        break;
      }
    }
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return 'N/A';
}

// Helper: Ambil info perangkat dan user terhubung - PRIORITAS KE BILLING SYSTEM
async function getCustomerDeviceData(phone) {
  try {
    // --- OPTIMIZATION: Check Discovery Cache First ---
    const cachedDiscovery = deviceDiscoveryCache.get(phone);
    let device = null;
    let billingData = null;
    let pppoeActive = null;
    const { getDeviceInfoCached, findDeviceByPPPoE } = require('../config/genieacs');

    if (cachedDiscovery && (Date.now() - cachedDiscovery.timestamp < DISCOVERY_CACHE_TTL)) {
        try {
            console.log(`⚡ [CACHE] Using cached deviceId for ${phone}: ${cachedDiscovery.id}`);
            device = await withTimeoutSafe(getDeviceInfoCached(cachedDiscovery.id), 5000, null);
            if (!device) deviceDiscoveryCache.delete(phone);
        } catch (e) {
            console.warn(`⚠️ [CACHE] Failed to get cached device info, falling back to discovery`);
            deviceDiscoveryCache.delete(phone);
        }
    }

    // 1. Ambil data customer dari billing
    let customer = null;
    const phoneVariants = generatePhoneVariants(phone);
    
    for (const variant of phoneVariants) {
      try {
        customer = await billingManager.getCustomerByPhone(variant);
        if (customer) break;
      } catch (e) {}
    }

    if (!device) {
      if (customer) {
        console.log(`✅ Customer found in billing: ${customer.name} (${customer.phone})`);
        
        // --- GENIEACS DEVICE SEARCH ---
        if (customer.pppoe_username || customer.username || phone) {
          try {
            const { findDeviceByTagsMulti } = require('../config/addWAN');
            const pppoeToSearch = customer.pppoe_username || customer.username;
            
            const withTimeout = (promise, ms) => {
              let timeoutId;
              const timeoutPromise = new Promise((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error('timeout')), ms);
              });
              return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timeoutId));
            };

            console.log(`🔍 [DISCOVERY] Searching GenieACS for ${phone}...`);
            const tagVariants = phone ? generatePhoneVariants(phone) : [];
            
            const pppPromise = pppoeToSearch ? findDeviceByPPPoE(pppoeToSearch) : Promise.resolve(null);
            const tagPromise = tagVariants.length > 0 ? findDeviceByTagsMulti(tagVariants) : Promise.resolve(null);
            
            const [pppoeDevice, tagDevice] = await withTimeout(Promise.all([pppPromise, tagPromise]), 5000);
            device = pppoeDevice || tagDevice;
            
            if (device) {
                console.log(`✅ [DISCOVERY] Device found, saving to cache`);
                deviceDiscoveryCache.set(phone, { id: device._id, timestamp: Date.now() });
            }
          } catch (error) {
            console.error('❌ [DISCOVERY] Failed:', error.message);
          }
        }
      } else {
        // NON-BILLING discovery
        const tagVariants = generatePhoneVariants(phone);
        try {
          const { findDeviceByTagsMulti } = require('../config/addWAN');
          device = await findDeviceByTagsMulti(tagVariants);
          if (device) deviceDiscoveryCache.set(phone, { id: device._id, timestamp: Date.now() });
        } catch (e) {}
      }
    }

    // MikroTik Status Fallback (Only if device still not found or for additional status)
    if (!device && customer) {
        const pppUsername = customer.pppoe_username || customer.username;
        try {
            const mikrotik = require('../config/mikrotik');
            const conn = await withTimeoutSafe(mikrotik.getMikrotikConnection(), 4000, null);
            if (conn) {
                const active = await withTimeoutSafe(conn.write('/ppp/active/print', [`?name=${pppUsername}`]), 4000, null);
                if (active && active.length > 0) pppoeActive = active[0];
            }
        } catch (e) {}
    }
    
    // Siapkan data billing (Invoices)
    if (customer) {
        try {
            const invoices = await billingManager.getInvoicesByCustomer(customer.id);
            billingData = { customer, invoices: invoices || [] };
        } catch (e) {
            billingData = { customer, invoices: [] };
        }
    }
  
  // 6. Jika tidak ada device di GenieACS, buat data default yang informatif
  if (!device) {
      console.log(`⚠️ No device found in GenieACS for: ${phone}`);
      
      const defaultData = {
        phone: phone,
        ssid: customer ? `WiFi-${customer.username}` : 'WiFi-Default',
        status: pppoeActive ? 'Online' : 'Unknown', // MikroTik fallback
        lastInform: '-',
        softwareVersion: '-',
        rxPower: '-',
        pppoeIP: pppoeActive ? pppoeActive.address : '-', // MikroTik fallback
        pppoeUsername: customer ? (customer.pppoe_username || customer.username) : '-',
        totalAssociations: '0',
        connectedUsers: [],
        billingData: billingData,
        deviceFound: false,
        searchMethod: customer ? 'pppoe_mikrotik_fallback' : 'tag_only',
        message: pppoeActive ? 'Device terdeteksi Online di MikroTik.' : 
                (customer ? 'Device ONU tidak ditemukan di GenieACS. Silakan hubungi teknisi untuk setup device.' :
                'Customer tidak terdaftar di sistem billing. Silakan hubungi admin.')
      };
      
      return defaultData;
    }
    
    // 7. Jika ada device di GenieACS, ambil data lengkap
    console.log(`✅ Processing device data for: ${device._id}`);
    
    const ssid = device?.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.SSID?._value || 
                 device?.VirtualParameters?.SSID || 
                 (customer ? `WiFi-${customer.username}` : 'WiFi-Default');
    
    const lastInform = device?._lastInform
      ? new Date(device._lastInform).toLocaleString('id-ID')
      : device?.Events?.Inform
        ? new Date(device.Events.Inform).toLocaleString('id-ID')
        : device?.InternetGatewayDevice?.DeviceInfo?.['1']?.LastInform?._value
          ? new Date(device.InternetGatewayDevice.DeviceInfo['1'].LastInform._value).toLocaleString('id-ID')
          : '-';
    
    const status = lastInform !== '-' ? 'Online' : 'Unknown';
    
    // User terhubung (WiFi)
    let connectedUsers = [];
    try {
      const totalAssociations = getParameterWithPaths(device, parameterPaths.userConnected);
      if (totalAssociations && totalAssociations !== 'N/A' && totalAssociations > 0) {
        connectedUsers = Array.from({ length: parseInt(totalAssociations) }, (_, i) => ({
          id: i + 1,
          name: `User ${i + 1}`,
          ip: `192.168.1.${100 + i}`,
          mac: `00:00:00:00:00:${(i + 1).toString().padStart(2, '0')}`,
          connectedTime: 'Unknown'
        }));
      }
    } catch (error) {
      console.error('Error getting connected users:', error);
    }
    
    // Ambil data lengkap device
    const deviceData = {
      phone: phone,
      ssid: ssid,
      status: status,
      lastInform: lastInform,
      softwareVersion: device?.InternetGatewayDevice?.DeviceInfo?.SoftwareVersion?._value || 
                     device?.VirtualParameters?.softwareVersion || '-',
      rxPower: getParameterWithPaths(device, parameterPaths.rxPower),
      pppoeIP: device?.InternetGatewayDevice?.WANDevice?.['1']?.WANConnectionDevice?.['1']?.WANPPPConnection?.['1']?.ExternalIPAddress?._value || 
               device?.VirtualParameters?.pppoeIP || '-',
      pppoeUsername: customer ? (customer.pppoe_username || customer.username) : 
                     getParameterWithPaths(device, parameterPaths.pppUsername),
      totalAssociations: getParameterWithPaths(device, parameterPaths.userConnected) || '0',
      connectedUsers: connectedUsers,
      billingData: billingData,
      deviceFound: true,
      deviceId: device._id,
      serialNumber: device.DeviceID?.SerialNumber || device._id,
      model: device.DeviceID?.ProductClass || 
             device.InternetGatewayDevice?.DeviceInfo?.ModelName?._value || '-',
      uptime: device?.InternetGatewayDevice?.DeviceInfo?.UpTime?._value || '-',
      searchMethod: customer ? 'pppoe_username' : 'tag',
      message: 'Device ONU ditemukan dan berfungsi normal'
    };
    
    return deviceData;
    
  } catch (error) {
    console.error('Error in getCustomerDeviceData:', error);
    
    // Return error data yang informatif
    return {
      phone: phone,
      ssid: 'Error',
      status: 'Error',
      lastInform: '-',
      softwareVersion: '-',
      rxPower: '-',
      pppoeIP: '-',
      pppoeUsername: '-',
      totalAssociations: '0',
      connectedUsers: [],
      billingData: null,
      deviceFound: false,
      error: error.message,
      message: 'Terjadi kesalahan saat mengambil data device. Silakan coba lagi atau hubungi teknisi.'
    };
  }
}

// Helper: Update SSID (real ke GenieACS) - Legacy
async function updateSSID(phone, newSSID) {
  try {
    // Cari device berdasarkan nomor telepon (tag)
    let device = await findDeviceByTag(phone);
    
    // Jika tidak ditemukan, coba cari berdasarkan PPPoE username dari billing
    if (!device) {
      try {
        const customer = await billingManager.getCustomerByPhone(phone);
        if (customer && customer.pppoe_username) {
          const { findDeviceByPPPoE } = require('../config/genieacs');
          device = await findDeviceByPPPoE(customer.pppoe_username);
        }
      } catch (error) {
        console.error('Error finding device by PPPoE username:', error);
      }
    }
    
    if (!device) return false;
    const deviceId = device._id;
    const encodedDeviceId = encodeURIComponent(deviceId);
    const settings = getSettingsWithCache();
    const genieacsUrl = settings.genieacs_url || 'http://localhost:7557';
    const username = settings.genieacs_username || '';
    const password = settings.genieacs_password || '';
    // Update SSID 2.4GHz
    await axios.post(
      `${genieacsUrl}/devices/${encodedDeviceId}/tasks?connection_request`,
      {
        name: "setParameterValues",
        parameterValues: [
          ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID", newSSID, "xsd:string"]
        ]
      },
      { auth: { username, password } }
    );
    // Update SSID 5GHz (index 5-8, ambil yang berhasil saja)
    const newSSID5G = `${newSSID}-5G`;
    const ssid5gIndexes = [5, 6, 7, 8];
    for (const idx of ssid5gIndexes) {
      try {
        await axios.post(
          `${genieacsUrl}/devices/${encodedDeviceId}/tasks?connection_request`,
          {
            name: "setParameterValues",
            parameterValues: [
              [`InternetGatewayDevice.LANDevice.1.WLANConfiguration.${idx}.SSID`, newSSID5G, "xsd:string"]
            ]
          },
          { auth: { username, password } }
        );
        break;
      } catch (e) {}
    }
    // Hanya refresh, tidak perlu reboot
    await axios.post(
      `${genieacsUrl}/devices/${encodedDeviceId}/tasks?connection_request`,
      { name: "refreshObject", objectName: "InternetGatewayDevice.LANDevice.1.WLANConfiguration" },
      { auth: { username, password } }
    );
    return true;
  } catch (e) {
    return false;
  }
}

// Helper: Temukan device terbaik (Prioritas: PPPoE > Tag > Last Inform)
async function findBestDevice(phone) {
  try {
    // 1. Ambil data customer dari billing
    let customer = null;
    const variants = generatePhoneVariants(phone);
    for (const v of variants) {
      customer = await billingManager.getCustomerByPhone(v);
      if (customer) break;
    }

    let devices = [];
    const { findDeviceByPPPoE, getDevices } = require('../config/genieacs');
    const { findDeviceByTagsMulti } = require('../config/addWAN');

    // 2. Cari berdasarkan PPPoE jika ada
    if (customer && (customer.pppoe_username || customer.username)) {
      try {
        const pppDevice = await findDeviceByPPPoE(customer.pppoe_username || customer.username);
        if (pppDevice) devices.push(pppDevice);
      } catch (e) {}
    }

    // 3. Cari berdasarkan Tags
    try {
      const tagDevices = await findDeviceByTagsMulti(variants);
      if (tagDevices) {
        if (Array.isArray(tagDevices)) devices.push(...tagDevices);
        else devices.push(tagDevices);
      }
    } catch (e) {}

    if (devices.length === 0) return null;

    // 4. Pilih device yang paling baru "Inform" (paling aktif)
    devices.sort((a, b) => (b._lastInform || 0) - (a._lastInform || 0));
    
    // Hilangkan duplikat ID
    const uniqueDevices = [];
    const seenIds = new Set();
    for (const d of uniqueDevices) {
      if (!seenIds.has(d._id)) {
        uniqueDevices.push(d);
        seenIds.add(d._id);
      }
    }

    const bestDevice = uniqueDevices[0] || devices[0];
    if (bestDevice) {
        deviceDiscoveryCache.set(phone, {
            id: bestDevice._id,
            timestamp: Date.now()
        });
    }

    return bestDevice;
  } catch (error) {
    console.error('Error in findBestDevice:', error);
    return null;
  }
}

// Helper: Update SSID Optimized (seperti WhatsApp command) - Fast Response
async function updateSSIDOptimized(phone, newSSID) {
  try {
    console.log(`🔄 Optimized SSID update for phone: ${phone} to: ${newSSID}`);
    
    // Cari device dengan logika terpadu (PPPoE > Tag)
    const device = await findBestDevice(phone);
    
    if (!device) {
      console.log(`❌ SSID update failed for ${phone}: Device tidak ditemukan`);
      return { success: false, message: 'Device tidak ditemukan' };
    }
    
    console.log(`✅ [FOUND] Updating SSID for device: ${device._id} (Last Inform: ${new Date(device._lastInform).toLocaleString()})`);
    
    const deviceId = device._id;
    const encodedDeviceId = encodeURIComponent(deviceId);
    const settings = getSettingsWithCache();
    const genieacsUrl = settings.genieacs_url || 'http://localhost:7557';
    const username = settings.genieacs_username || '';
    const password = settings.genieacs_password || '';
    
    // Buat nama SSID 5G berdasarkan SSID 2.4G (seperti di WhatsApp)
    const newSSID5G = `${newSSID}-5G`;
    
    // Concurrent API calls untuk speed up
    const axiosConfig = {
      auth: { username, password },
      timeout: 30000 // Tingkatkan ke 30 detik untuk TR-069 session
    };
    
    // Update SSID 2.4GHz dan 5GHz secara concurrent
    const tasks = [];
    
    // Task 1: Update SSID 2.4GHz (Mandatory + Connection Request)
    // Ditambahkan Enable: true untuk "mentrigger" beberapa model ONU (ZTE/F663) agar commit
    tasks.push(
      axios.post(
        `${genieacsUrl}/devices/${encodedDeviceId}/tasks?connection_request`,
        {
          name: "setParameterValues",
          parameterValues: [
            ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID", newSSID, "xsd:string"],
            ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Enable", "true", "xsd:boolean"]
          ]
        },
        axiosConfig
      )
    );
    
    // Task 2: Update SSID 5GHz (Optional - Hanya jika terdeteksi/dual band)
    // Cek apakah index 5 ada di data device
    const wlanConfig = device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration || 
                       device.Device?.LANDevice?.['1']?.WLANConfiguration;
    
    if (wlanConfig && wlanConfig['5']) {
      tasks.push(
        axios.post(
          `${genieacsUrl}/devices/${encodedDeviceId}/tasks`, // Tidak perlu connection_request lagi
          {
            name: "setParameterValues",
            parameterValues: [
              ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.SSID", newSSID5G, "xsd:string"],
              ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.Enable", "true", "xsd:boolean"]
            ]
          },
          axiosConfig
        ).catch(() => null)
      );
    }
    
    // Task 3: Refresh object (Selalu tambahkan agar data di Portal terupdate nantinya)
    tasks.push(
      axios.post(
        `${genieacsUrl}/devices/${encodedDeviceId}/tasks`,
        {
          name: "refreshObject",
          objectName: "InternetGatewayDevice.LANDevice.1.WLANConfiguration"
        },
        axiosConfig
      ).catch(() => null)
    );
    
    // Jalankan semua tasks secara concurrent
    const results = await Promise.allSettled(tasks);
    
    // Check results
    const mainTaskSuccess = results[0].status === 'fulfilled';
    const wifi5GFound = results[1].status === 'fulfilled';
    
    if (mainTaskSuccess) {
      console.log(`✅ SSID update completed for ${phone}: ${newSSID}`);
      const taskId = results[0].value?.data?._id || results[0].value?.headers?.['location']?.split('/').pop();
      
      // Invalidate GenieACS cache after successful update
      try {
        const cacheManager = require('../config/cacheManager');
        cacheManager.invalidatePattern('genieacs:*');
        console.log('🔄 GenieACS cache invalidated after SSID update');
      } catch (cacheError) {
        console.warn('⚠️ Failed to invalidate cache:', cacheError.message);
      }
      
      // Invalidate local discovery cache agar dashboard refresh data terbaru
      deviceDiscoveryCache.delete(phone);
      
      return { success: true, wifi5GFound, taskId, deviceId };
    } else {
      console.error(`❌ SSID update failed for ${phone}: ${results[0].reason?.message || 'Unknown error'}`);
      return { success: false, message: 'Gagal update SSID' };
    }
    
  } catch (error) {
    console.error('Error in updateSSIDOptimized:', error);
    return { success: false, message: error.message };
  }
}
// Helper: Add admin number and company info to customer data
function addAdminNumber(customerData) {
  const adminNumber = getSetting('admins.0', '6281947215703');
  const companyHeader = getSetting('company_header', 'MediaTech Digital');
  
  // Convert to display format (remove country code if present)
  const displayNumber = adminNumber.startsWith('62') ? '0' + adminNumber.slice(2) : adminNumber;
  
  if (customerData && typeof customerData === 'object') {
    customerData.adminNumber = displayNumber;
    customerData.adminNumberWA = adminNumber;
    customerData.companyHeader = companyHeader;
  }
  return customerData;
}

// Helper: Update Password (real ke GenieACS) - Legacy
async function updatePassword(phone, newPassword) {
  try {
    if (newPassword.length < 8) return false;
    
    // Cari device berdasarkan nomor telepon (tag)
    let device = await findDeviceByTag(phone);
    
    // Jika tidak ditemukan, coba cari berdasarkan PPPoE username dari billing
    if (!device) {
      try {
        const customer = await billingManager.getCustomerByPhone(phone);
        if (customer && customer.pppoe_username) {
          const { findDeviceByPPPoE } = require('../config/genieacs');
          device = await findDeviceByPPPoE(customer.pppoe_username);
        }
      } catch (error) {
        console.error('Error finding device by PPPoE username:', error);
      }
    }
    
    if (!device) return false;
    const deviceId = device._id;
    const encodedDeviceId = encodeURIComponent(deviceId);
    const settings = getSettingsWithCache();
    const genieacsUrl = settings.genieacs_url || 'http://localhost:7557';
    const username = settings.genieacs_username || '';
    const password = settings.genieacs_password || '';
    const tasksUrl = `${genieacsUrl}/devices/${encodedDeviceId}/tasks`;
    // Update password 2.4GHz
    await axios.post(`${tasksUrl}?connection_request`, {
      name: "setParameterValues",
      parameterValues: [
        ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase", newPassword, "xsd:string"],
        ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase", newPassword, "xsd:string"]
      ]
    }, { auth: { username, password } });
    // Update password 5GHz
    await axios.post(`${tasksUrl}?connection_request`, {
      name: "setParameterValues",
      parameterValues: [
        ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.KeyPassphrase", newPassword, "xsd:string"],
        ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.PreSharedKey.1.KeyPassphrase", newPassword, "xsd:string"]
      ]
    }, { auth: { username, password } });
    // Refresh
    await axios.post(`${tasksUrl}?connection_request`, {
      name: "refreshObject",
      objectName: "InternetGatewayDevice.LANDevice.1.WLANConfiguration"
    }, { auth: { username, password } });
    return true;
  } catch (e) {
    return false;
  }
}

// Helper: Update Password Optimized (seperti WhatsApp command) - Fast Response
async function updatePasswordOptimized(phone, newPassword) {
  try {
    console.log(`🔄 Optimized password update for phone: ${phone}`);
    
    // Cari device dengan logika terpadu (PPPoE > Tag)
    const device = await findBestDevice(phone);
    
    if (!device) {
      console.log(`❌ Password update failed for ${phone}: Device tidak ditemukan`);
      return { success: false, message: 'Device tidak ditemukan' };
    }
    
    const deviceId = device._id;
    const encodedDeviceId = encodeURIComponent(deviceId);
    const settings = getSettingsWithCache();
    const genieacsUrl = settings.genieacs_url || 'http://localhost:7557';
    const username = settings.genieacs_username || '';
    const password = settings.genieacs_password || '';
    
    // Concurrent API calls untuk speed up
    const axiosConfig = {
      auth: { username, password },
      timeout: 30000 // 30 second timeout
    };
    
    // Update password 2.4GHz dan 5GHz secara concurrent
    const tasks = [];
    
    // Task 1: Update password 2.4GHz (Mandatory + Connection Request)
    tasks.push(
      axios.post(
        `${genieacsUrl}/devices/${encodedDeviceId}/tasks?connection_request`,
        {
          name: "setParameterValues",
          parameterValues: [
            ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase", newPassword, "xsd:string"],
            ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Enable", "true", "xsd:boolean"]
          ]
        },
        axiosConfig
      )
    );
    
    // Task 2: Update password 5GHz (coba index 5 dulu)
    const wlanConfig = device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration || 
                       device.Device?.LANDevice?.['1']?.WLANConfiguration;
    
    if (wlanConfig && wlanConfig['5']) {
      tasks.push(
        axios.post(
          `${genieacsUrl}/devices/${encodedDeviceId}/tasks`,
          {
            name: "setParameterValues",
            parameterValues: [
              ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.KeyPassphrase", newPassword, "xsd:string"],
              ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.Enable", "true", "xsd:boolean"]
            ]
          },
          axiosConfig
        ).catch(() => null) // Ignore error jika index 5 tidak ada
      );
    }
    
    // Task 3: Refresh object
    tasks.push(
      axios.post(
        `${genieacsUrl}/devices/${encodedDeviceId}/tasks`,
        {
          name: "refreshObject",
          objectName: "InternetGatewayDevice.LANDevice.1.WLANConfiguration"
        },
        axiosConfig
      ).catch(() => null) // Ignore error jika refresh gagal
    );
    
    // Jalankan semua tasks secara concurrent
    const results = await Promise.allSettled(tasks);
    
    // Check results
    const mainTaskSuccess = results[0].status === 'fulfilled';
    
    if (mainTaskSuccess) {
      console.log(`✅ Password update completed for ${phone}`);
      const taskId = results[0].value?.data?._id || results[0].value?.headers?.['location']?.split('/').pop();
      // Invalidate local discovery cache
      deviceDiscoveryCache.delete(phone);
      
      return { success: true, taskId, deviceId };
    } else {
      console.error(`❌ Password update failed for ${phone}: ${results[0].reason?.message || 'Unknown error'}`);
      return { success: false, message: 'Gagal update password' };
    }
    
  } catch (error) {
    console.error('Error in updatePasswordOptimized:', error);
    return { success: false, message: error.message };
  }
}

// GET: Login page
router.get('/login', (req, res) => {
  const settings = getSettingsWithCache();
  res.render('customer/auth/login', { settings, error: null });
});

// GET: Base customer portal - redirect appropriately
router.get('/', (req, res) => {
  const phone = req.session && req.session.phone;
  if (phone) return res.redirect('/customer/dashboard');
  return res.redirect('/customer/login');
});

// POST: Proses login - Dedicated Customer Auth with CGNAT-safe rate limit, fast DB lookup & diagnostic logging
router.post('/login', (req, res, next) => {
  if (!getBooleanSetting('customerPortalOtp', false)) return next();
  return actionLimiter({ actionType: 'OTP_SEND', portal: 'customer', targetField: 'phone', policyKeys: { target: 'otpSendMaxPerTarget' }, maxPerIp: 40 })(req, res, next);
}, authGate('customer', { usernameField: 'phone' }), async (req, res) => {
  const reqStart = Date.now();
  const requestId = req.requestId || crypto.randomUUID();
  const ip_address = resolveTrustedClientIp(req);
  const user_agent = req.headers['user-agent'];
  let dbDurationMs = null;
  let stage = 'validate_input';
  let maskedUser = null;

  try {
    const { phone } = req.body || {};
    const settings = getSettingsWithCache();

    // Fast validation: support all countries
    const valid = !!phone && /^\+?[0-9]{8,15}$/.test(String(phone).replace(/[\s\-]/g, ''));
    if (!valid) {
        maskedUser = maskIdentifier(phone);
        logCustomerAuthEvent({
            requestId,
            endpoint: 'POST /customer/login',
            stage,
            httpStatus: 400,
            totalDurationMs: Date.now() - reqStart,
            errorCategory: 'VALIDATION',
            errorMessage: 'Format nomor HP tidak valid',
            maskedUser,
            clientIp: ip_address
        });
        authHistoryService.logLogin({
            user_type: 'customer',
            username: maskedUser,
            ip_address,
            user_agent,
            status: 'failed',
            message: 'Format nomor HP tidak valid'
        }).catch(() => {});

        if (wantsJson(req)) {
            return res.status(400).json({ success: false, code: 'INVALID_PHONE', message: 'Nomor HP harus valid (minimal 8-15 digit)' });
        }
        return res.render('customer/auth/login', { settings, error: 'Nomor HP tidak valid.' });
    }

    const normalizedPhone = normalizePhone(phone);
    maskedUser = maskIdentifier(normalizedPhone);

    // 1. Fast, single-query DB lookup (avoids 4x heavy JOIN/subquery loop)
    stage = 'db_lookup';
    let customer = null;
    try {
        const lookup = await findCustomerForAuth(normalizedPhone);
        customer = lookup.customer;
        dbDurationMs = lookup.durationMs;
    } catch (dbErr) {
        dbDurationMs = dbErr.dbDurationMs || (Date.now() - reqStart);
        logCustomerAuthEvent({
            requestId,
            endpoint: 'POST /customer/login',
            stage,
            httpStatus: 503,
            dbDurationMs,
            totalDurationMs: Date.now() - reqStart,
            errorCategory: dbErr.errorCategory || 'DB_ERROR',
            errorCode: dbErr.code || null,
            errorMessage: dbErr.message,
            maskedUser,
            clientIp: ip_address
        });
        if (wantsJson(req)) {
            return res.status(503).json({
                success: false,
                code: dbErr.errorCategory || 'DB_BUSY',
                message: 'Server database sedang sibuk. Silakan coba login kembali beberapa detik lagi.'
            });
        }
        return res.status(503).render('customer/auth/login', { settings, error: 'Server sedang sibuk. Silakan coba kembali beberapa detik lagi.' });
    }

    // 2. Only fall back to GenieACS if customer not found in billing DB
    let isValid = Boolean(customer);
    if (!isValid) {
        stage = 'genieacs_fallback';
        try {
            const { findDeviceByTagsMulti } = require('../config/addWAN');
            const variants = generatePhoneVariants(normalizedPhone);
            const device = await Promise.race([
                findDeviceByTagsMulti(variants),
                new Promise((_, rej) => setTimeout(() => rej(new Error('genieacs_timeout')), 4000))
            ]);
            if (device) isValid = true;
        } catch (_) {
            // GenieACS offline/timeout must not throw 500; treat as not found
        }
    }

    if (!isValid) {
        logCustomerAuthEvent({
            requestId,
            endpoint: 'POST /customer/login',
            stage: 'account_check',
            httpStatus: 401,
            dbDurationMs,
            totalDurationMs: Date.now() - reqStart,
            errorCategory: 'NOT_FOUND',
            errorMessage: 'Nomor HP tidak terdaftar',
            maskedUser,
            clientIp: ip_address
        });
        authHistoryService.logLogin({
            user_id: normalizedPhone,
            user_type: 'customer',
            username: normalizedPhone,
            ip_address,
            user_agent,
            status: 'failed',
            message: 'Nomor HP tidak terdaftar'
        }).catch(() => {});

        const failNf = await loginFailed(req, { portal: 'customer', rawUsername: normalizedPhone, reason: 'Nomor HP tidak terdaftar' });

        // Anti-enumeration: when OTP login is on, behave exactly like a real OTP dispatch
        if (getBooleanSetting('customerPortalOtp', false)) {
            if (wantsJson(req)) {
                return res.json({ success: true, message: 'OTP berhasil dikirim', redirect: `/customer/otp?phone=${normalizedPhone}` });
            }
            return res.render('customer/auth/otp', { phone: normalizedPhone, error: null, otp_length: parseInt(settings.otp_length || '6', 10), settings });
        }

        if (wantsJson(req)) {
            return res.status(401).json({ success: false, code: 'LOGIN_FAILED', message: 'Nomor HP tidak dapat diverifikasi. Periksa kembali nomor Anda.', ...captchaInfo(failNf) });
        }
        return res.render('customer/auth/login', { settings, error: 'Nomor HP tidak dapat diverifikasi.' });
    }

    // Aktifkan OTP hanya jika setting boolean kanonik bernilai true
    if (getBooleanSetting('customerPortalOtp', false)) {
      stage = 'otp_send';
      const otpLength = parseInt(settings.otp_length || '6', 10);
      const min = Math.pow(10, otpLength - 1);
      const max = Math.pow(10, otpLength) - 1;
      const otp = crypto.randomInt(min, max + 1).toString();
      const expiryMin = parseInt(settings.otp_expiry_minutes || '5', 10);
      const ttlMs = (isNaN(expiryMin) ? 5 : expiryMin) * 60 * 1000;
      otpStore.set(normalizedPhone, { otp, expires: Date.now() + ttlMs, attempts: 0 }, ttlMs);

      let otpSent = false;
      try {
        const waJid = normalizedPhone + '@s.whatsapp.net';
        const msg = `🔐 *KODE OTP PORTAL PELANGGAN*\n\n` +
          `Kode OTP Anda adalah: *${otp}*\n\n` +
          `⏰ Kode ini berlaku selama ${(isNaN(expiryMin) ? 5 : expiryMin)} menit\n` +
          `🔒 Jangan bagikan kode ini kepada siapapun`;

        const sendRes = await sendMessage(waJid, msg, { kind: 'otp', priority: 0 });
        otpSent = sendRes !== false;
      } catch (waErr) {
        logCustomerAuthEvent({
            requestId,
            endpoint: 'POST /customer/login',
            stage,
            httpStatus: 503,
            dbDurationMs,
            totalDurationMs: Date.now() - reqStart,
            errorCategory: 'OTP_SEND_FAILED',
            errorMessage: waErr.message,
            maskedUser,
            clientIp: ip_address
        });
      }

      if (!otpSent) {
        otpStore.delete(normalizedPhone);
        if (wantsJson(req)) {
          return res.status(503).json({ success: false, code: 'OTP_GATEWAY_UNAVAILABLE', message: 'Gagal mengirim OTP ke WhatsApp. Silakan coba beberapa saat lagi.' });
        }
        return res.render('customer/auth/login', { settings, error: 'Gagal mengirim OTP ke WhatsApp. Pastikan WhatsApp Gateway aktif.' });
      }

      logCustomerAuthEvent({
          requestId,
          endpoint: 'POST /customer/login',
          stage,
          httpStatus: 200,
          dbDurationMs,
          totalDurationMs: Date.now() - reqStart,
          sessionStatus: 'otp_pending',
          maskedUser,
          clientIp: ip_address
      });

      if (wantsJson(req)) {
        return res.json({ success: true, message: 'OTP berhasil dikirim', redirect: `/customer/otp?phone=${normalizedPhone}` });
      }
      return res.render('customer/auth/otp', { phone: normalizedPhone, error: null, otp_length: otpLength, settings });
    } else {
      stage = 'session_create';
      await regenerateSession(req);
      req.session.phone = normalizedPhone;
      req.session.customer_phone = normalizedPhone;
      req.session.customer_username = customer ? customer.username : `temp_${normalizedPhone}`;

      const customerName = customer ? (customer.name || customer.username) : normalizedPhone;
      const customerId = customer ? customer.id : normalizedPhone;

      // Set persistent cookie
      const token = signPortalJwt({ phone: normalizedPhone }, 'customer', { expiresIn: '14d' });
      res.cookie('customer_token', token, {
          maxAge: 14 * 24 * 60 * 60 * 1000,
          httpOnly: true,
          secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
          sameSite: 'lax',
          path: '/'
      });

      const saveRes = await saveSession(req);

      // Non-blocking login history so audit DB writes never stall or break customer login
      loginSucceeded(req, { portal: 'customer', rawUsername: normalizedPhone, method: 'phone_no_otp' }).catch(() => {});
      authHistoryService.logLogin({
          user_id: customerId,
          user_type: 'customer',
          username: customerName,
          ip_address,
          user_agent,
          status: 'success',
          message: 'Login tanpa OTP (OTP disabled)'
      }).catch(() => {});

      logCustomerAuthEvent({
          requestId,
          endpoint: 'POST /customer/login',
          stage: 'complete',
          httpStatus: 200,
          dbDurationMs,
          totalDurationMs: Date.now() - reqStart,
          sessionStatus: saveRes.saved ? 'saved' : `save_warn:${saveRes.reason}`,
          tokenStatus: 'issued',
          maskedUser,
          clientIp: ip_address
      });

      if (wantsJson(req)) {
        return res.json({ success: true, message: 'Login berhasil', redirect: '/customer/dashboard', token: token });
      }
      return res.redirect('/customer/dashboard');
    }
  } catch (error) {
    logCustomerAuthEvent({
        requestId,
        endpoint: 'POST /customer/login',
        stage,
        httpStatus: 500,
        dbDurationMs,
        totalDurationMs: Date.now() - reqStart,
        errorCategory: 'INTERNAL_ERROR',
        errorCode: error.code || null,
        errorMessage: error.message,
        maskedUser,
        clientIp: ip_address
    });

    if (wantsJson(req)) {
      return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Terjadi kesalahan saat memproses login. Silakan coba lagi.' });
    }
    return res.render('customer/auth/login', { settings: getSettingsWithCache(), error: 'Terjadi kesalahan saat login.' });
  }
});

// GET: Halaman OTP
router.get('/otp', (req, res) => {
  const { phone } = req.query;
  const settings = getSettingsWithCache();
  res.render('customer/auth/otp', { phone: normalizePhone(phone), error: null, otp_length: settings.otp_length || 6, settings });
});

// POST: Verifikasi OTP
router.post('/otp',
  (req, res, next) => { req.body = req.body || {}; req.body.phone = normalizePhone(req.body.phone || ''); next(); },
  actionLimiter({ actionType: 'OTP_VERIFY', portal: 'customer', targetField: 'phone', maxPerTarget: 12, maxPerIp: 60 }),
  authGate('customer', { usernameField: 'phone' }),
  async (req, res) => {
  const reqStart = Date.now();
  const requestId = req.requestId || crypto.randomUUID();
  const { phone, otp } = req.body || {};
  const normalizedPhone = normalizePhone(phone);
  const maskedUser = maskIdentifier(normalizedPhone);
  const data = otpStore.get(normalizedPhone);
  const settings = getSettingsWithCache();
  const ip_address = resolveTrustedClientIp(req);
  const user_agent = req.headers['user-agent'];
  const cleanOtp = String(otp || '').trim();

  try {
    if (!data || Date.now() > data.expires) {
      if (data) otpStore.delete(normalizedPhone);
      await loginFailed(req, { portal: 'customer', rawUsername: normalizedPhone, reason: 'OTP kadaluarsa/tidak ada' });
      logCustomerAuthEvent({
          requestId, endpoint: 'POST /customer/otp', stage: 'otp_verify', httpStatus: 400,
          totalDurationMs: Date.now() - reqStart, errorCategory: 'OTP_EXPIRED', maskedUser, clientIp: ip_address
      });
      authHistoryService.logLogin({
        user_id: normalizedPhone, user_type: 'customer', username: normalizedPhone,
        ip_address, user_agent, status: 'failed', message: 'OTP tidak valid atau kadaluarsa'
      }).catch(() => {});
      return res.render('customer/auth/otp', { phone: normalizedPhone, error: 'OTP salah atau sudah kadaluarsa.', otp_length: settings.otp_length || 6, settings });
    }

    data.attempts = (data.attempts || 0) + 1;
    if (data.attempts > 5) {
      otpStore.delete(normalizedPhone);
      logCustomerAuthEvent({
          requestId, endpoint: 'POST /customer/otp', stage: 'otp_verify', httpStatus: 429,
          totalDurationMs: Date.now() - reqStart, errorCategory: 'OTP_MAX_ATTEMPTS', maskedUser, clientIp: ip_address
      });
      authHistoryService.logLogin({
        user_id: normalizedPhone, user_type: 'customer', username: normalizedPhone,
        ip_address, user_agent, status: 'failed', message: 'Terlalu banyak percobaan OTP gagal'
      }).catch(() => {});
      return res.status(429).render('customer/auth/login', { settings, error: 'Terlalu banyak percobaan OTP gagal. Silakan minta OTP baru.' });
    }

    const verifyStart = Date.now();
    const otpValid = Boolean(cleanOtp && timingSafeEqualStr(String(data.otp), cleanOtp));
    const verifyDurationMs = Date.now() - verifyStart;

    if (!otpValid) {
      const failOtp = await loginFailed(req, { portal: 'customer', rawUsername: normalizedPhone, reason: 'OTP salah' });
      logCustomerAuthEvent({
          requestId, endpoint: 'POST /customer/otp', stage: 'otp_verify', httpStatus: 401,
          verifyDurationMs, totalDurationMs: Date.now() - reqStart, errorCategory: 'OTP_MISMATCH', maskedUser, clientIp: ip_address
      });
      authHistoryService.logLogin({
        user_id: normalizedPhone, user_type: 'customer', username: normalizedPhone,
        ip_address, user_agent, status: 'failed', message: 'OTP salah'
      }).catch(() => {});
      return res.render('customer/auth/otp', { phone: normalizedPhone, error: 'OTP salah atau sudah kadaluarsa.', otp_length: settings.otp_length || 6, settings });
    }

    // Sukses login: hapus OTP & regenerate session ID
    otpStore.delete(normalizedPhone);
    await loginSucceeded(req, { portal: 'customer', rawUsername: normalizedPhone, method: 'whatsapp_otp' });
    await regenerateSession(req);
    req.session.phone = normalizedPhone;
    req.session.customer_phone = normalizedPhone;

    const token = signPortalJwt({ phone: normalizedPhone }, 'customer', { expiresIn: '14d' });
    res.cookie('customer_token', token, {
        maxAge: 14 * 24 * 60 * 60 * 1000,
        httpOnly: true,
        secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
        sameSite: 'lax',
        path: '/'
    });

    let customerName = normalizedPhone;
    let customerId = normalizedPhone;
    let dbDurationMs = null;
    try {
      const lookup = await findCustomerForAuth(normalizedPhone);
      dbDurationMs = lookup.durationMs;
      if (lookup.customer) {
        req.session.customer_username = lookup.customer.username;
        customerName = lookup.customer.name || lookup.customer.username;
        customerId = lookup.customer.id;
      } else {
        req.session.customer_username = `temp_${normalizedPhone}`;
      }
    } catch (_) {
      req.session.customer_username = `temp_${normalizedPhone}`;
    }

    const saveRes = await saveSession(req);

    authHistoryService.logLogin({
        user_id: customerId, user_type: 'customer', username: customerName,
        ip_address, user_agent, status: 'success'
    }).catch(() => {});

    logCustomerAuthEvent({
        requestId, endpoint: 'POST /customer/otp', stage: 'complete', httpStatus: 200,
        dbDurationMs, verifyDurationMs, totalDurationMs: Date.now() - reqStart,
        sessionStatus: saveRes.saved ? 'saved' : `save_warn:${saveRes.reason}`,
        tokenStatus: 'issued', maskedUser, clientIp: ip_address
    });

    if (wantsJson(req)) {
      return res.json({ success: true, message: 'OTP Berhasil', redirect: '/customer/dashboard', token: token });
    }
    return res.redirect('/customer/dashboard');
  } catch (err) {
    logCustomerAuthEvent({
        requestId, endpoint: 'POST /customer/otp', stage: 'otp_exception', httpStatus: 500,
        totalDurationMs: Date.now() - reqStart, errorCategory: 'INTERNAL_ERROR', errorMessage: err.message,
        maskedUser, clientIp: ip_address
    });
    return res.status(500).render('customer/auth/otp', { phone: normalizedPhone, error: 'Terjadi kesalahan saat verifikasi OTP.', otp_length: settings.otp_length || 6, settings });
  }
});

// Auto-login from token (localStorage fallback) — separate rate limiter so it never starves POST /login
router.post('/verify-token', customerTokenVerifyRateLimit, async (req, res) => {
    const reqStart = Date.now();
    const requestId = req.requestId || crypto.randomUUID();
    const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown').replace('::ffff:', '');
    try {
        const { token } = req.body || {};
        if (!token) return res.json({ success: false, message: 'Token kosong' });

        const verifyStart = Date.now();
        const decoded = verifyPortalJwt(token, 'customer');
        const verifyDurationMs = Date.now() - verifyStart;
        const phone = decoded.phone;

        await regenerateSession(req);
        req.session.phone = phone;
        req.session.customer_phone = phone;

        let dbDurationMs = null;
        try {
            const lookup = await findCustomerForAuth(phone);
            dbDurationMs = lookup.durationMs;
            req.session.customer_username = lookup.customer ? lookup.customer.username : `temp_${phone}`;
        } catch (_) {
            req.session.customer_username = `temp_${phone}`;
        }

        res.cookie('customer_token', token, {
            maxAge: 14 * 24 * 60 * 60 * 1000,
            httpOnly: true,
            secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
            sameSite: 'lax',
            path: '/'
        });

        const saveRes = await saveSession(req);
        logCustomerAuthEvent({
            requestId, endpoint: 'POST /customer/verify-token', stage: 'complete', httpStatus: 200,
            dbDurationMs, verifyDurationMs, totalDurationMs: Date.now() - reqStart,
            sessionStatus: saveRes.saved ? 'saved' : `save_warn:${saveRes.reason}`,
            tokenStatus: 'valid', maskedUser: maskIdentifier(phone), clientIp
        });

        res.json({ success: true, phone: phone });
    } catch (error) {
        logCustomerAuthEvent({
            requestId, endpoint: 'POST /customer/verify-token', stage: 'token_verify', httpStatus: 200,
            totalDurationMs: Date.now() - reqStart, tokenStatus: 'invalid_or_expired',
            errorCategory: 'TOKEN_INVALID', errorMessage: error.message, clientIp
        });
        res.json({ success: false, message: 'Token expired or invalid' });
    }
});


// --- Protected Routes (Require Auth) ---
router.use(customerAuth);

// GET: Halaman billing pelanggan
router.get('/billing', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.redirect('/customer/login');
  const settings = getSettingsWithCache();
  
  try {
    const customer = await billingManager.getCustomerByPhone(phone);
    
    if (!customer) {
      // Pelanggan belum ada di sistem billing, tapi tetap bisa akses halaman billing
      console.log(`⚠️ [BILLING_REDIRECT] Customer not found in billing system for phone: ${phone}, but allowing access`);
      
      // Buat session customer_username sementara berdasarkan phone
      req.session.customer_username = `temp_${phone}`;
      req.session.customer_phone = phone; // Backup phone untuk referensi
      
      // Redirect ke billing dashboard yang akan menangani customer tanpa data billing
      return res.redirect('/customer/billing/dashboard');
    }
    
    const invoices = await billingManager.getInvoicesByCustomer(customer.id);
    
    // Set customer_username session for customer billing compatibility
    req.session.customer_username = customer.username;
    req.session.customer_phone = phone; // Backup phone untuk referensi
    console.log(`✅ [BILLING_REDIRECT] Set session customer_username: ${customer.username} for phone: ${phone}`);
    
    // Redirect to new customer billing dashboard with payment method selection
    res.redirect('/customer/billing/dashboard');
  } catch (error) {
    console.error('Error loading billing page:', error);
    res.render('error', { 
      message: 'Terjadi kesalahan saat memuat data tagihan',
      settings 
    });
  }
});

// POST: Restart device
router.post('/restart-device', async (req, res) => {
  // Prioritas: customer_username dari billing, fallback ke phone
  const customerUsername = req.session && req.session.customer_username;
  const phone = req.session && req.session.phone;
  
  if (!customerUsername && !phone) {
    return res.status(401).json({ success: false, message: 'Session tidak valid' });
  }
  
  try {
    console.log(`🔄 Restart device request from customer: ${customerUsername || phone}`);
    console.log(`🔄 Session data - customer_username: ${customerUsername}, phone: ${phone}`);
    
    // Ambil data customer dari billing
    let customer = null;
    if (phone) {
      try {
        const billingManager = require('../config/billing');
        customer = await billingManager.getCustomerByPhone(phone);
        console.log(`📋 [RESTART] Customer from billing:`, customer ? {
          id: customer.id, 
          username: customer.username, 
          pppoe_username: customer.pppoe_username,
          phone: customer.phone
        } : 'Not found');
      } catch (error) {
        console.error(`❌ [RESTART] Error getting customer from billing:`, error);
      }
    }
    
    let device = null;
    
    // Prioritas 1: Cari berdasarkan PPPoE Username dari billing
    if (customer && customer.pppoe_username) {
      console.log(`🔍 [RESTART] Searching by PPPoE username: ${customer.pppoe_username}`);
      try {
        device = await findDeviceByPPPoE(customer.pppoe_username);
        if (device) {
          console.log(`✅ [RESTART] Device found by PPPoE username: ${customer.pppoe_username}`);
        }
      } catch (error) {
        console.error(`❌ [RESTART] Error finding device by PPPoE:`, error);
      }
    }
    
    // Prioritas 2: Fallback ke pencarian berdasarkan tag (berbagai format)
    if (!device) {
      const searchVariants = [];
      
      if (customer) {
        // Gunakan data customer dari billing
        searchVariants.push(
          customer.username,           // Username billing
          customer.phone,             // Phone dari billing 
          customer.pppoe_username     // PPPoE username
        );
        
        // Extract nomor dari customer username jika format cust_xxxx_xxxxxx
        if (customer.username && customer.username.startsWith('cust_')) {
          const extracted = customer.username.replace(/^cust_/, '').replace(/_/g, '');
          searchVariants.push(extracted);
          searchVariants.push('0' + extracted);
        }
      }
      
      // Selalu coba dengan phone variants, bahkan tanpa billing data
      if (phone) {
        searchVariants.push(...generatePhoneVariants(phone));
      }
      
      // Jika tidak ada billing data, coba dengan customerUsername dari session
      if (!customer && customerUsername) {
        console.log(`📱 [RESTART] No billing data, trying session customerUsername: ${customerUsername}`);
        searchVariants.push(customerUsername);
        
        // Extract dari customer username jika format cust_xxxx_xxxxxx
        if (customerUsername.startsWith('cust_')) {
          const extracted = customerUsername.replace(/^cust_/, '').replace(/_/g, '');
          searchVariants.push(extracted);
          searchVariants.push('0' + extracted);
        }
      }
      
      // Remove duplicates dan filter empty values
      const uniqueVariants = [...new Set(searchVariants.filter(v => v && v.trim()))];
      console.log(`📱 [RESTART] Searching device by tag with variants:`, uniqueVariants);
      
      // Cari device berdasarkan tag variants
      for (const variant of uniqueVariants) {
        console.log(`🔍 [RESTART] Trying tag variant: ${variant}`);
        device = await findDeviceByTag(variant);
        if (device) {
          console.log(`✅ [RESTART] Device found by tag variant: ${variant}`);
          break;
        }
      }
    }
    
    if (!device) {
      console.log(`❌ Device not found for customer: ${customerUsername || phone}`);
      console.log(`❌ Customer data:`, customer ? {
        username: customer.username,
        pppoe_username: customer.pppoe_username,
        phone: customer.phone
      } : 'No billing data');
      return res.status(404).json({ 
        success: false, 
        message: `Perangkat tidak ditemukan untuk customer: ${customerUsername || phone}` 
      });
    }
    
    console.log(`✅ Device found: ${device._id}`);
    
    // Cek status device
    const lastInform = device._lastInform ? new Date(device._lastInform) : null;
    const minutesAgo = lastInform ? Math.floor((Date.now() - lastInform.getTime()) / (1000 * 60)) : 999;
    
    if (minutesAgo > 5) {
      console.log(`⚠️ Device is offline. Last inform: ${lastInform ? lastInform.toLocaleString() : 'Never'}`);
      console.log(`⏰ Time since last inform: ${minutesAgo} minutes`);
      return res.status(400).json({ 
        success: false, 
        message: 'Perangkat offline. Restart hanya tersedia untuk perangkat yang online.' 
      });
    }
    
    console.log(`✅ Device is online. Last inform: ${lastInform.toLocaleString()}`);
    
    // Ambil konfigurasi GenieACS
    const settings = getSettingsWithCache();
    const genieacsUrl = settings.genieacs_url || 'http://localhost:7557';
    const username = settings.genieacs_username || 'admin';
    const password = settings.genieacs_password || 'admin';
    
    console.log(`🔗 GenieACS URL: ${genieacsUrl}`);
    
    // Encode device ID
    const deviceId = device._id;
    let encodedDeviceId = deviceId;
    
    try {
      // Coba encode device ID
      encodedDeviceId = encodeURIComponent(deviceId);
      console.log(`🔧 Using encoded device ID: ${encodedDeviceId}`);
    } catch (error) {
      console.log(`🔧 Using original device ID: ${deviceId}`);
    }
    
    // Kirim task restart ke GenieACS menggunakan helper yang sudah dioptimalkan
    try {
      console.log(`📤 Sending restart task to GenieACS for device: ${deviceId}`);
      
      await genieacsApi.reboot(deviceId);
      
      console.log(`🔄 Restart command sent successfully via helper.`);
      
      // Kirim notifikasi WhatsApp ke pelanggan
      try {
        const waJid = toWhatsAppJid(phone);
        const msg = `🔄 *RESTART PERANGKAT*\n\nPerintah restart telah dikirim ke perangkat Anda.\n\n⏰ Perangkat akan restart dalam beberapa detik dan koneksi internet akan terputus sementara (1-2 menit).\n\n📱 Silakan tunggu hingga perangkat selesai restart.`;
        if (waJid) await sendMessage(waJid, msg);
        console.log(`✅ WhatsApp notification sent to ${phone}`);
      } catch (e) {
        console.error('❌ Gagal mengirim notifikasi restart:', e);
      }
      
      res.json({ 
        success: true, 
        message: 'Perintah restart berhasil dikirim. Perangkat akan restart dalam beberapa detik.' 
      });
      
    } catch (taskError) {
      console.error(`❌ Error sending restart task:`, taskError.message);
      res.status(500).json({ 
        success: false, 
        message: 'Gagal mengirim perintah restart. Silakan coba lagi atau hubungi admin.' 
      });
    }
    
  } catch (error) {
    console.error('❌ Error restart device:', error.message);
    console.error('❌ Error details:', error.response?.data || error);
    res.status(500).json({ 
      success: false, 
      message: 'Terjadi kesalahan saat restart perangkat. Silakan coba lagi.' 
    });
  }
});

// GET: Dashboard pelanggan
router.get('/dashboard', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.redirect('/customer/login');
  const settings = getSettingsWithCache();
  
  try {
    const data = await withTimeoutSafe(getCustomerDeviceData(phone), 15000, null) || addAdminNumber({
      phone, ssid: '-', status: 'Unknown', lastInform: '-', softwareVersion: '-', rxPower: '-',
      pppoeIP: '-', pppoeUsername: '-', totalAssociations: '0', connectedUsers: [], billingData: null,
      deviceFound: false, message: 'Server perangkat sedang lambat merespons. Muat ulang beberapa saat lagi.'
    });
    
    // Pastikan data tidak null
    if (!data) {
      console.log(`❌ No data returned for phone: ${phone}`);
      return res.render('customer/dashboard/dashboard', { 
        customer: { phone, ssid: '-', status: 'Tidak ditemukan', lastInform: '-' }, 
        connectedUsers: [], 
        notif: 'Data perangkat tidak ditemukan.',
        settings,
        billingData: null
      });
    }
    
    const customerWithAdmin = addAdminNumber(data);
    
    // Get unread notification count
    const unreadNotifCount = await withTimeoutSafe(userNotificationService.countUnread(data.billingData?.customer?.id || phone, 'Customer'), 3000, 0);
    const recentNotifications = await withTimeoutSafe(userNotificationService.getNotifications(data.billingData?.customer?.id || phone, 'Customer', 5), 3000, []);

    res.render('customer/dashboard/dashboard', { 
      customer: customerWithAdmin, 
      connectedUsers: data.connectedUsers || [],
      settings,
      billingData: data.billingData || null,
      notif: null,
      unreadNotifCount,
      recentNotifications,
      vapidPublicKey: vapidPublicKey || null
    });
  } catch (error) {
    console.error('Error loading dashboard:', error);
    // Fallback jika ada error, tetap tampilkan data minimal
    const fallbackCustomer = addAdminNumber({ 
      phone, 
      ssid: '-', 
      status: 'Error', 
      lastInform: '-',
      softwareVersion: '-',
      rxPower: '-',
      pppoeIP: '-',
      pppoeUsername: '-',
      totalAssociations: '0'
    });
    res.render('customer/dashboard/dashboard', { 
      customer: fallbackCustomer, 
      connectedUsers: [], 
      notif: 'Terjadi kesalahan saat memuat data.',
      settings,
      billingData: null,
      vapidPublicKey: vapidPublicKey || null
    });
  }
});

// POST: Ganti SSID (Legacy - redirect to homepage with notification)
router.post('/change-ssid', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.redirect('/customer/login');
  const { ssid } = req.body;
  const ok = await updateSSIDOptimized(phone, ssid);
  if (ok) {
    // Kirim notifikasi WhatsApp ke pelanggan
    const waJid = toWhatsAppJid(phone);
    const msg = `✅ *PERUBAHAN NAMA WIFI*\n\nNama WiFi Anda telah diubah menjadi:\n• WiFi 2.4GHz: ${ssid}\n• WiFi 5GHz: ${ssid}-5G\n\nSilakan hubungkan ulang perangkat Anda ke WiFi baru.`;
    try { if (waJid) await sendMessage(waJid, msg); } catch (e) {}
  }
  const data = await getCustomerDeviceData(phone);
  const customerWithAdmin = addAdminNumber(data || { phone, ssid: '-', status: '-', lastChange: '-' });
  res.render('customer/dashboard/dashboard', { 
    customer: customerWithAdmin, 
    connectedUsers: data ? data.connectedUsers : [], 
    notif: ok ? 'Nama WiFi (SSID) berhasil diubah.' : 'Gagal mengubah SSID.',
    settings: getSettingsWithCache()
  });
});

// API: Ganti SSID (Ajax endpoint - optimized like WhatsApp)
router.post('/api/change-ssid', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.status(401).json({ success: false, message: 'Session tidak valid' });
  
  const { ssid } = req.body;
  
  if (!ssid || ssid.length < 3 || ssid.length > 32) {
    return res.status(400).json({ success: false, message: 'SSID harus berisi 3-32 karakter!' });
  }
  
  try {
    // Kirim perintah ganti SSID secara sinkron agar mendapatkan taskId
    const result = await updateSSIDOptimized(phone, ssid);
    
    if (result.success) {
        res.json({ 
          success: true, 
          message: 'Nama WiFi sedang diperbarui...',
          taskId: result.taskId,
          deviceId: result.deviceId,
          processing: true
        });

        // Kirim notifikasi WhatsApp di background
        const waJid = toWhatsAppJid(phone);
        const msg = `✅ *PERUBAHAN NAMA WIFI*\n\nNama WiFi Anda telah diubah menjadi:\n• WiFi 2.4GHz: ${ssid}\n• WiFi 5GHz: ${ssid}-5G\n\nSilakan hubungkan ulang perangkat Anda ke WiFi baru.`;
        if (waJid) {
          sendMessage(waJid, msg).catch(e => {
            console.error('Error sending WhatsApp notification:', e);
          });
        }
    } else {
        res.status(400).json({ success: false, message: result.message });
    }
    
  } catch (error) {
    console.error('Error in change SSID API:', error);
    res.status(500).json({ success: false, message: 'Terjadi kesalahan server' });
  }
});

// POST: Ganti Password (Legacy - untuk backward compatibility)
const wifiPassChangeLimiter = actionLimiter({ actionType: 'PASSWORD_RESET', portal: 'customer', targetField: 'none', maxPerTarget: 0, policyKeys: { ip: 'passwordResetMaxPerIp' }, windowMinutes: 15 });
router.post('/change-password', wifiPassChangeLimiter, async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.redirect('/customer/login');
  const { password } = req.body;
  const ok = await updatePassword(phone, password);
  if (ok) {
    // Kirim notifikasi WhatsApp ke pelanggan
    const waJid = toWhatsAppJid(phone);
    const msg = `✅ *PERUBAHAN PASSWORD WIFI*\n\nPassword WiFi Anda telah diubah menjadi:\n• Password Baru: ${password}\n\nSilakan hubungkan ulang perangkat Anda dengan password baru.`;
    try { if (waJid) await sendMessage(waJid, msg); } catch (e) {}
  }
  const data = await getCustomerDeviceData(phone);
  const customerWithAdmin = addAdminNumber(data || { phone, ssid: '-', status: '-', lastChange: '-' });
  res.render('customer/dashboard/dashboard', { 
    customer: customerWithAdmin, 
    connectedUsers: data ? data.connectedUsers : [], 
    notif: ok ? 'Password WiFi berhasil diubah.' : 'Gagal mengubah password.',
    settings: getSettingsWithCache()
  });
});

// API: Ganti Password (Ajax endpoint - optimized like WhatsApp)
router.post('/api/change-password', wifiPassChangeLimiter, async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.status(401).json({ success: false, message: 'Session tidak valid' });
  
  const { password } = req.body;
  
  if (!password || password.length < 8 || password.length > 63) {
    return res.status(400).json({ success: false, message: 'Password harus berisi 8-63 karakter!' });
  }
  
  try {
    // Kirim response cepat tapi sertakan taskId
    const result = await updatePasswordOptimized(phone, password);
    
    if (result.success) {
        res.json({ 
          success: true, 
          message: 'Password sedang diproses...',
          taskId: result.taskId,
          deviceId: result.deviceId,
          processing: true
        });

        // Kirim notifikasi WhatsApp di background
        const waJid = toWhatsAppJid(phone);
        const msg = `✅ *PERUBAHAN PASSWORD WIFI*\n\nPassword WiFi Anda telah diubah menjadi:\n• Password Baru: ${password}\n\nSilakan hubungkan ulang perangkat Anda dengan password baru.`;
        if (waJid) {
          sendMessage(waJid, msg).catch(e => {
            console.error('Error sending WhatsApp notification:', e);
          });
        }
    } else {
        res.status(400).json({ success: false, message: result.message });
    }
  } catch (error) {
    console.error('Error in change password API:', error);
    res.status(500).json({ success: false, message: 'Terjadi kesalahan server' });
  }
});

// API: Check WiFi Task Status
router.get('/api/wifi-task-status/:taskId', async (req, res) => {
    const phone = req.session && req.session.phone;
    if (!phone) return res.status(401).json({ success: false, message: 'Session expired' });
    
    const { taskId } = req.params;
    const { getTaskStatus } = require('../config/genieacs');
    
    try {
        // Cari data device untuk mendapatkan deviceId
        const data = await getCustomerDeviceData(phone);
        if (!data || !data.deviceId) {
            return res.status(404).json({ success: false, message: 'Perangkat tidak ditemukan' });
        }
        
        const status = await getTaskStatus(data.deviceId, taskId);
        res.json({ success: true, ...status });
    } catch (error) {
        console.error('Error checking task status:', error);
        res.status(500).json({ success: false, message: 'Gagal mengecek status tugas' });
    }
});

// API: Live Traffic Data - Optimized for Dashboard
router.get('/api/live-traffic', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.status(401).json({ success: false, message: 'Session tidak valid' });

  try {
    const mikrotik = require('../config/mikrotik');
    const billingManager = require('../config/billing');
    const usageService = require('../services/usageService');
    
    // 1. Ambil data customer
    const customer = await billingManager.getCustomerByPhone(phone);
    if (!customer || !customer.pppoe_username) {
      return res.status(404).json({ success: false, message: 'Data PPPoE tidak ditemukan' });
    }

    // 2. Get router config
    let routerConfig = null;
    if (customer.router_id) {
        const { dbGet } = require('../services/dbService');
        routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [customer.router_id]);
    }

    // 3. Get Real-time Traffic and Monthly Usage concurrently
    console.log(`📊 [TRAFFIC] Fetching traffic for ${customer.pppoe_username} on router: ${routerConfig ? routerConfig.name : 'Default'}`);
    
    const [traffic, monthlyUsage] = await Promise.all([
        mikrotik.getPPPoETraffic(customer.pppoe_username, routerConfig).catch(err => {
            console.error(`❌ [TRAFFIC] MikroTik Error: ${err.message}`);
            return { rx: 0, tx: 0 };
        }),
        usageService.getMonthlyUsage(customer.id).catch(err => {
            console.error(`❌ [USAGE] Service Error: ${err.message}`);
            return null;
        })
    ]);

    console.log(`📊 [TRAFFIC] Raw results: RX=${traffic.rx}, TX=${traffic.tx}`);

    // Format response sesuai kebutuhan dashboard.ejs
    res.json({
      success: true,
      downMbps: (parseFloat(traffic.tx) / 1000000) || 0, // TX = Download (Mbps)
      upMbps: (parseFloat(traffic.rx) / 1000000) || 0,   // RX = Upload (Mbps)
      monthlyDownGB: monthlyUsage ? (monthlyUsage.download_mb / 1024) : 0,
      monthlyUpGB: monthlyUsage ? (monthlyUsage.upload_mb / 1024) : 0,
      timestamp: Date.now()
    });

  } catch (error) {
    console.error('Error fetching live traffic:', error);
    res.status(500).json({ 
        success: false, 
        message: 'Gagal mengambil data trafik',
        downMbps: 0,
        upMbps: 0,
        monthlyDownGB: 0,
        monthlyUpGB: 0
    });
  }
});

// Get persistent monthly usage data
router.get('/api/usage', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.status(401).json({ success: false, message: 'Session tidak valid' });

  try {
    const billingManager = require('../config/billing');
    const usageService = require('../services/usageService');
    
    // Ambil data customer untuk mendapatkan ID
    const customer = await billingManager.getCustomerByPhone(phone);
    if (!customer) {
      return res.status(404).json({ success: false, message: 'Data Customer tidak ditemukan' });
    }

    const usage = await usageService.getMonthlyUsage(customer.id);
    
    res.json({
      success: true,
      data: {
        download_mb: usage ? usage.download_mb : 0,
        upload_mb: usage ? usage.upload_mb : 0,
        total_mb: usage ? (usage.download_mb + usage.upload_mb) : 0,
        month: new Date().getMonth() + 1,
        year: new Date().getFullYear()
      }
    });
  } catch (error) {
    console.error('Error fetching usage data:', error);
    res.status(500).json({ success: false, message: 'Gagal mengambil data penggunaan' });
  }
});

// POST: Logout pelanggan
// Logout route - support both GET and POST methods
router.get('/logout', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  if (req.session && (req.session.phone || req.session.customer_username)) {
    auditService.logActivity({
      req,
      actor: { actorType: 'human', actorRole: 'Customer', actorId: String(req.session.phone || req.session.customer_username), actorName: String(req.session.customer_username || req.session.phone) },
      action: 'LOGOUT',
      module: 'AUTH',
      resourceType: 'SESSION',
      description: `Pelanggan logout dari portal`
    }).catch(() => {});
  }
  const token = (req.cookies && req.cookies.customer_token) || getCookie(req, 'customer_token');
  const fcmInstallGet = (req.cookies && req.cookies.fcm_install_id) || getCookie(req, 'fcm_install_id') || req.query?.installation_id;
  if (fcmInstallGet && req.session?.customer?.id) {
    require('../services/fcmDeviceService').unlinkDeviceOnLogout({
      userId: req.session.customer.id,
      role: 'customer',
      installationId: fcmInstallGet,
      ipAddress: req.ip
    }).catch(() => {});
  }
  if (token) revokeJwt(token);
  res.clearCookie('customer_token', { path: '/' });
  req.session.destroy(() => {
    res.redirect('/customer/login?logout=success');
  });
});

router.post('/logout', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  if (req.session && (req.session.phone || req.session.customer_username)) {
    auditService.logActivity({
      req,
      actor: { actorType: 'human', actorRole: 'Customer', actorId: String(req.session.phone || req.session.customer_username), actorName: String(req.session.customer_username || req.session.phone) },
      action: 'LOGOUT',
      module: 'AUTH',
      resourceType: 'SESSION',
      description: `Pelanggan logout dari portal (POST)`
    }).catch(() => {});
  }
  const token = (req.cookies && req.cookies.customer_token) || getCookie(req, 'customer_token');
  const fcmInstallPost = req.body?.installation_id || (req.cookies && req.cookies.fcm_install_id) || getCookie(req, 'fcm_install_id');
  if (fcmInstallPost && req.session?.customer?.id) {
    require('../services/fcmDeviceService').unlinkDeviceOnLogout({
      userId: req.session.customer.id,
      role: 'customer',
      installationId: fcmInstallPost,
      ipAddress: req.ip
    }).catch(() => {});
  }
  if (token) revokeJwt(token);
  res.clearCookie('customer_token', { path: '/' });
  req.session.destroy(() => {
    res.redirect('/customer/login?logout=success');
  });
});

// GET: All notifications for customer
router.get('/notifications', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.redirect('/customer/login');
  const settings = getSettingsWithCache();
  
  try {
    const customer = await billingManager.getCustomerByPhone(phone);
    const userId = customer ? customer.id : phone;
    
    const notifications = await userNotificationService.getNotifications(userId, 'Customer', 50);
    
    res.render('customer/dashboard/notifications', {
      title: 'Pusat Notifikasi',
      notifications,
      settings,
      customer: customer ? addAdminNumber(customer) : { phone, name: 'Pelanggan', status: 'Active' }
    });
  } catch (error) {
    console.error('Error loading notifications:', error);
    res.redirect('/customer/dashboard');
  }
});

// POST: Mark notification as read
router.post('/notifications/mark-read/:id', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.status(401).json({ success: false, message: 'Session tidak valid' });
  
  try {
    const customer = await billingManager.getCustomerByPhone(phone);
    const userId = customer ? customer.id : phone;
    
    await userNotificationService.markAsRead(req.params.id, userId);
    res.json({ success: true });
  } catch (error) {
    console.error('Error marking notification as read:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
});

// POST: Mark all notifications as read
router.post('/notifications/mark-all-read', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.status(401).json({ success: false, message: 'Session tidak valid' });
  
  try {
    const customer = await billingManager.getCustomerByPhone(phone);
    const userId = customer ? customer.id : phone;
    
    await userNotificationService.markAllAsRead(userId, 'Customer');
    res.json({ success: true });
  } catch (error) {
    console.error('Error marking all notifications as read:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
});

// API: Cek jumlah notifikasi belum dibaca untuk polling APK Android
router.get('/api/notifications/unread-count', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.status(401).json({ success: false, message: 'Session tidak valid' });
  
  try {
    const customer = await billingManager.getCustomerByPhone(phone);
    const userId = customer ? customer.id : phone;
    
    const count = await userNotificationService.countUnread(userId, 'Customer');
    
    // Jika ada pesan baru, ambil yang paling akhir untuk ditampilkan judul & isinya
    let latest = null;
    if (count > 0) {
        const notifs = await userNotificationService.getNotifications(userId, 'Customer', 1);
        if (notifs.length > 0) {
            latest = {
                title: notifs[0].title,
                message: notifs[0].message
            };
        }
    }
    
    res.json({ 
        success: true, 
        count: count,
        latest: latest
    });
  } catch (error) {
    console.error('Error in unread count API:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
});

// API: Simpan FCM Token dari APK Android / Portal Customer (Multi-Device Centralized FCM)
router.post('/api/fcm-token', async (req, res) => {
  try {
    const fcmDeviceService = require('../services/fcmDeviceService');
    const body = req.body || {};
    let customerId = req.session?.customer?.id || null;

    if (!customerId) {
      const custCookie = (req.cookies && req.cookies.customer_token) || getCookie(req, 'customer_token');
      if (custCookie) {
        try {
          const dec = verifyPortalJwt(custCookie, 'customer');
          if (dec?.id) customerId = Number(dec.id);
        } catch (_) {}
      }
    }

    const phone = req.session && req.session.phone;
    if (!customerId && phone) {
      const variants = generatePhoneVariants(phone);
      const placeholders = variants.map(() => '?').join(',');
      const row = await new Promise((resolve) => {
        billingManager.db.get(`SELECT id FROM customers WHERE phone IN (${placeholders}) ORDER BY id DESC LIMIT 1`, variants, (err, r) => resolve(!err && r ? r : null));
      });
      if (row) customerId = Number(row.id);
    }

    if (!customerId) {
      return res.status(401).json({ success: false, message: 'Session tidak valid. Pastikan sudah login.' });
    }

    const out = await fcmDeviceService.registerDeviceToken({
      userId: customerId,
      role: 'customer',
      token: body.token || body.fcm_token,
      installationId: body.installation_id || body.device_uuid || getCookie(req, 'fcm_install_id'),
      deviceName: body.device_name,
      deviceModel: body.device_model,
      manufacturer: body.manufacturer,
      platform: body.platform,
      appName: body.app_name || 'Portal Customer',
      packageName: body.package_name,
      appVersion: body.app_version,
      notificationPermission: body.notification_permission,
      firebaseProjectId: body.firebase_project_id,
      userAgent: req.headers['user-agent'] || '',
      ipAddress: req.ip
    });

    res.cookie('fcm_install_id', out.installationId, {
      maxAge: 365 * 24 * 60 * 60 * 1000,
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
      path: '/'
    });
    return res.json({ success: true, message: 'FCM Token berhasil diperbarui', ...out });
  } catch (error) {
    const code = error.statusCode || 500;
    console.error('Error in Customer FCM token API:', error.message);
    return res.status(code).json({ success: false, message: error.message || 'Internal Server Error' });
  }
});

// GET: Mutasi Layanan
router.get('/mutasi', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.redirect('/customer/login');
  const settings = getSettingsWithCache();
  
  try {
    const customer = await billingManager.getCustomerByPhone(phone);
    if (!customer) return res.redirect('/customer/dashboard');

    const packages = (await billingManager.getPackages()).filter(p => p.show_on_customer == 1);
    
    // Cek apakah ada request pending
    const pendingRequest = await new Promise((resolve, reject) => {
        billingManager.db.get("SELECT * FROM service_requests WHERE customer_id = ? AND status = 'pending'", [customer.id], (err, row) => {
            if (err) resolve(null); else resolve(row);
        });
    });

    res.render('customer/dashboard/mutasi', {
      customer: addAdminNumber(customer),
      packages,
      pendingRequest,
      settings
    });
  } catch (error) {
    console.error('Error loading mutasi page:', error);
    res.redirect('/customer/dashboard');
  }
});

// POST: Request Mutasi
router.post('/mutasi', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.status(401).json({ success: false, message: 'Session tidak valid' });
  
  const { package_id } = req.body;
  if (!package_id) return res.status(400).json({ success: false, message: 'Paket tidak valid' });

  try {
    const customer = await billingManager.getCustomerByPhone(phone);
    if (!customer) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });

    const packages = await billingManager.getPackages();
    const newPkg = packages.find(p => p.id == package_id);
    const oldPkg = packages.find(p => p.id == customer.package_id);

    if (!newPkg) return res.status(404).json({ success: false, message: 'Paket baru tidak ditemukan' });

    // Cek pending
    const pendingRequest = await new Promise((resolve, reject) => {
        billingManager.db.get("SELECT id FROM service_requests WHERE customer_id = ? AND status = 'pending'", [customer.id], (err, row) => {
            if (err) resolve(null); else resolve(row);
        });
    });
    if (pendingRequest) return res.status(400).json({ success: false, message: 'Anda sudah memiliki permintaan ganti paket yang sedang diproses' });

    // Simpan request
    await new Promise((resolve, reject) => {
        billingManager.db.run(
            "INSERT INTO service_requests (customer_id, old_package_id, new_package_id, status) VALUES (?, ?, ?, 'pending')",
            [customer.id, customer.package_id, package_id],
            function(err) { if (err) reject(err); else resolve(this.lastID); }
        );
    });

    // Notify Admin via Telegram
    try {
        const telegramBot = require('../config/telegramBot');
        const adminMsg = `🆕 *MUTASI LAYANAN (WEB DASHBOARD)*\n\n` +
                        `👤 Pelanggan: *${customer.name}*\n` +
                        `📱 No: ${customer.phone}\n` +
                        `📦 Dari: ${oldPkg ? oldPkg.name : 'Unknown'}\n` +
                        `🚀 Ke: *${newPkg.name}*\n\n` +
                        `_Mohon segera diproses di dashboard admin._`;
        await telegramBot.notifyAdmins(adminMsg);
    } catch (teleErr) {
        console.error('Failed to notify admins via Telegram:', teleErr);
    }

    res.json({ success: true, message: 'Permintaan ganti paket berhasil dikirim. Admin akan segera memprosesnya.' });
  } catch (error) {
    console.error('Error submitting mutation request:', error);
    res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem' });
  }
});

// Import dan gunakan route laporan gangguan
const troubleReportRouter = require('./troubleReport');
router.use('/trouble', troubleReportRouter);

module.exports = router; 
 
// GET: Dashboard pelanggan versi mobile (UI modern, card tappable)
// Catatan: Tidak mengubah route lama. Menggunakan data sama seperti dashboard biasa
router.get('/dashboard/mobile', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) return res.redirect('/customer/login');
  const settings = getSettingsWithCache();
  try {
    const data = await getCustomerDeviceData(phone);
    if (!data) {
      return res.render('customer/dashboard/dashboard-mobile', {
        customer: { phone, ssid: '-', status: 'Tidak ditemukan', lastInform: '-' },
        connectedUsers: [],
        notif: 'Data perangkat tidak ditemukan.',
        settings,
        billingData: null
      });
    }
    const customerWithAdmin = addAdminNumber(data);
    res.render('customer/dashboard/dashboard-mobile', {
      customer: customerWithAdmin,
      connectedUsers: data.connectedUsers || [],
      settings,
      billingData: data.billingData || null,
      notif: null
    });
  } catch (error) {
    console.error('Error loading mobile dashboard:', error);
    const fallbackCustomer = addAdminNumber({
      phone,
      ssid: '-',
      status: 'Error',
      lastInform: '-',
      softwareVersion: '-',
      rxPower: '-',
      pppoeIP: '-',
      pppoeUsername: '-',
      totalAssociations: '0'
    });
    res.render('customer/dashboard/dashboard-mobile', {
      customer: fallbackCustomer,
      connectedUsers: [],
      notif: 'Terjadi kesalahan saat memuat data.',
      settings,
      billingData: null
    });
  }
});