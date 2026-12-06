require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const net = require('net');
const sqlite3 = require('sqlite3').verbose();
const TelegramBot = require('node-telegram-bot-api');
const path = require('path');
const fs = require('fs');
const startTelegramBot = require('./telegramBot');
const snmp = require('net-snmp');

const app = express();
const PORT = process.env.PORT || 3003;

app.use(cors());
app.use(bodyParser.json({limit: '50mb'})); 

// Buat folder uploads jika belum ada untuk simpan foto dari Telegram
if (!fs.existsSync(path.join(__dirname, 'uploads'))) {
    fs.mkdirSync(path.join(__dirname, 'uploads'));
}
// Serve folder uploads agar bisa diakses public via URL
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

app.use((req, res, next) => {
    const time = new Date().toLocaleTimeString('id-ID');
    console.log(`\n[${time}] 🌐 [API] ${req.method} ${req.url}`);
    next();
});

console.log('[DB] Memulai koneksi ke SQLite...');
const db = new sqlite3.Database(path.join(__dirname, 'olt_manager.db'), (err) => {
  if (err) console.error('[DB] ❌ Error koneksi DB:', err.message);
  else console.log('[DB] ✅ Database connected.');
});

db.serialize(() => {
  console.log('[DB] Menyiapkan tabel-tabel database...');
  db.run(`CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT, sn TEXT, name TEXT, interface TEXT, status TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS onus (uniqueId TEXT PRIMARY KEY, rack TEXT, shelf TEXT, slot TEXT, port TEXT, onuIndex TEXT, sn TEXT, adminState TEXT, phaseState TEXT, rxPower TEXT, wanInfo TEXT, vlan TEXT, last_updated TEXT, name TEXT, raw_config TEXT)`);
  
  // TAMBAHAN KOLOM BARU UNTUK WA DAN PPPOE
  db.run(`ALTER TABLE onus ADD COLUMN name TEXT`, (err) => {});
  db.run(`ALTER TABLE onus ADD COLUMN wa_number TEXT`, (err) => {});
  db.run(`ALTER TABLE onus ADD COLUMN pppoe_user TEXT`, (err) => {});
  
  // TAMBAHAN KOLOM BARU UNTUK FOTO DARI TELEGRAM (ADA 4 FOTO)
  db.run(`ALTER TABLE onus ADD COLUMN photo_ktp TEXT`, (err) => {});
  db.run(`ALTER TABLE onus ADD COLUMN photo_front TEXT`, (err) => {});
  db.run(`ALTER TABLE onus ADD COLUMN photo_back TEXT`, (err) => {});
  db.run(`ALTER TABLE onus ADD COLUMN photo_house TEXT`, (err) => {});
  db.run(`ALTER TABLE onus ADD COLUMN photo_house TEXT`, (err) => {});
  db.run(`ALTER TABLE onus ADD COLUMN raw_config TEXT`, (err) => {});
  db.run(`ALTER TABLE onus ADD COLUMN wifi_ssid TEXT`, (err) => {});
  db.run(`ALTER TABLE onus ADD COLUMN wifi_password TEXT`, (err) => {});

  db.run(`CREATE TABLE IF NOT EXISTS profiles (type TEXT, name TEXT, UNIQUE(type, name))`);
  db.run(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS map_nodes (id TEXT PRIMARY KEY, type TEXT, name TEXT, lat REAL, lng REAL, parent_id TEXT, detail TEXT, wa_number TEXT, pppoe_id TEXT, sn_modem TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS backups (id INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT, content TEXT, size INTEGER, created_at TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS telegram_users (chat_id TEXT PRIMARY KEY, name TEXT, role TEXT, created_at TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE, password TEXT, role TEXT, last_login TEXT)`);

  const defaultUsers = [
      ['superadmin', 'superadmin123', 'Superadmin'],
      ['admin', 'admin123', 'Admin'],
      ['teknisi', 'teknisi123', 'Teknisi']
  ];
  const userStmt = db.prepare("INSERT OR IGNORE INTO users (username, password, role) VALUES (?, ?, ?)");
  defaultUsers.forEach(u => userStmt.run(u[0], u[1], u[2]));
  userStmt.finalize();
  
  const defaults = { 
      'olt_ip': process.env.OLT_IP, 'olt_port': process.env.OLT_PORT, 'olt_user': process.env.OLT_USER, 'olt_pass': process.env.OLT_PASS,
      'tg_token': process.env.TG_TOKEN, 'tg_admin_id': process.env.TG_ADMIN_ID,
      'tg_group_id': '', 'tg_teknisi_ids': '',
      'tg_notify_offline': 'true', 'tg_notify_interval': '30',
      'last_service_port': '1000',
      'mt_ip': '', 'mt_port': '80', 'mt_user': '', 'mt_pass': '',
      'billing_api_url': '', 'billing_api_token': '', 'billing_olt_id': '',
      'provisioning_api_key': process.env.PROVISIONING_API_KEY || 'mediatech_secret_key'
  };
  const stmt = db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)");
  Object.keys(defaults).forEach(key => stmt.run(key, defaults[key] || ''));
  stmt.finalize();
  console.log('[DB] ✅ Tabel siap.');
});

const getSettings = (key) => new Promise(r => db.get("SELECT value FROM settings WHERE key = ?", [key], (e,row)=>r(row?row.value:null)));
const getAllSettings = () => new Promise((resolve, reject) => {
    db.all("SELECT * FROM settings", (err, rows) => {
        if (err) return reject(err);
        const settings = rows.reduce((acc, c) => { acc[c.key] = c.value; return acc }, {});
        
        // Prioritaskan dari .env (Process.env) agar sinkron
        const envMapping = {
            'olt_ip': process.env.OLT_IP,
            'olt_port': process.env.OLT_PORT,
            'olt_user': process.env.OLT_USER,
            'olt_pass': process.env.OLT_PASS,
            'tg_token': process.env.TG_TOKEN,
            'tg_admin_id': process.env.TG_ADMIN_ID,
            'tg_group_id': process.env.TG_GROUP_ID,
            'tg_teknisi_ids': process.env.TG_TEKNISI_IDS,
            'mt_ip': process.env.MT_IP,
            'mt_port': process.env.MT_PORT,
            'mt_user': process.env.MT_USER,
            'mt_pass': process.env.MT_PASS,
            'billing_api_url': process.env.BILLING_API_URL,
            'billing_api_token': process.env.BILLING_API_TOKEN,
            'billing_olt_id': process.env.BILLING_OLT_ID
        };

        for (const [key, value] of Object.entries(envMapping)) {
            if (value !== undefined && value !== null && value !== '') {
                settings[key] = value;
            }
        }
        
        resolve(settings);
    });
});
const updateSetting = (key, value) => new Promise((r) => db.run("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", [key, value], (err) => r(!err)));

const callMikrotikApi = async (method, apiPath, body = null) => {
    console.log(`[MIKROTIK] Memulai request API ke path: ${apiPath} (Method: ${method})`);
    const s = await getAllSettings();
    if (!s.mt_ip || !s.mt_user) {
        console.error("[MIKROTIK] ❌ Pengaturan Mikrotik belum lengkap!");
        throw new Error("Mikrotik belum disetting");
    }
    
    const mtPort = s.mt_port || '80';
    const baseUrl = mtPort === '443' ? `https://${s.mt_ip}:${mtPort}` : `http://${s.mt_ip}:${mtPort}`;
    const url = `${baseUrl}/rest${apiPath}`;
    
    const headers = {
        'Authorization': 'Basic ' + Buffer.from(s.mt_user + ':' + s.mt_pass).toString('base64'),
        'Content-Type': 'application/json'
    };
    const options = { method, headers };
    if (body) {
        options.body = JSON.stringify(body);
        console.log(`[MIKROTIK] Payload:`, body);
    }
    
    if (baseUrl.startsWith('https')) {
        const https = require('https');
        options.agent = new https.Agent({ rejectUnauthorized: false });
    }

    try {
        console.log(`[MIKROTIK] Menghubungi URL: ${url}`);
        const res = await fetch(url, options);
        if (!res.ok) {
            const errText = await res.text();
            console.error(`[MIKROTIK] ❌ Gagal HTTP ${res.status}: ${errText}`);
            throw new Error(`API Error ${res.status}: ${errText}`);
        }
        const jsonRes = await res.json();
        console.log(`[MIKROTIK] ✅ Request Berhasil.`);
        return jsonRes;
    } catch (err) {
        console.error(`[MIKROTIK] ❌ Network Error:`, err.message);
        throw err;
    }
};

const callBillingApi = async (method, apiPath, body = null) => {
    const s = await getAllSettings();
    if (!s.billing_api_url) {
        console.warn("[BILLING] ⚠️ Billing API URL belum dikonfigurasi.");
        throw new Error("Billing API URL belum diatur");
    }

    const baseUrl = s.billing_api_url.replace(/\/$/, "");
    const url = `${baseUrl}${apiPath}`;
    
    const headers = {
        'Authorization': `Bearer ${s.billing_api_token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
    };

    const options = { method, headers };
    if (body) options.body = JSON.stringify(body);

    try {
        console.log(`[BILLING] Request ${method} ${url}`);
        const res = await fetch(url, options);
        if (!res.ok) {
            const errText = await res.text();
            throw new Error(`Billing API Error ${res.status}: ${errText}`);
        }
        return await res.json();
    } catch (err) {
        console.error(`[BILLING] ❌ Error:`, err.message);
        throw err;
    }
};

const botHelpers = { getSettings, getAllSettings, updateSetting, callMikrotikApi, callBillingApi };

const executeTelnet = async (ip, port, username, password, commands) => {
  return new Promise((resolve, reject) => {
    console.log(`[TELNET] 🔄 Membuka koneksi socket ke ${ip}:${port || 23}...`);
    const socket = new net.Socket();
    let outputData = '';
    let fullLog = '';
    let stage = 'CONNECT';
    let commandIndex = 0;
    
    const globalTimeout = setTimeout(() => { 
        console.error(`[TELNET] ❌ Timeout (90s) tercapai untuk IP ${ip}. Mematikan socket.`);
        socket.destroy(); 
        reject(new Error("Timeout (90s)")); 
    }, 90000);
    
    socket.connect(parseInt(port) || 23, ip, () => { 
        console.log(`[TELNET] ✅ Terhubung ke ${ip}. Menunggu prompt login...`);
        setTimeout(() => { if(stage === 'CONNECT') socket.write('\r\n'); }, 1000); 
    });
    
    socket.on('data', (data) => {
      const chunk = data.toString(); 
      outputData += chunk;
      fullLog += chunk;
      
      // Log chunk untuk debugging (hanya tampil di console ZTE Manager)
      // console.log(`[DEBUG-RAW] ${JSON.stringify(chunk)}`);

      if (stage === 'CONNECT' && (chunk.match(/Username:|Login:/i) || outputData.match(/Username:|Login:/i))) { 
          console.log(`[TELNET] 🔑 Prompt Username ditemukan, mengirim username...`);
          socket.write(username + '\r\n'); 
          stage = 'USER'; 
          outputData = ''; 
      }
      else if ((stage === 'USER' || stage === 'SHELL' || stage === 'PASS') && (chunk.match(/Password:/i) || outputData.match(/Password:/i))) { 
          console.log(`[TELNET] 🔑 Prompt Password ditemukan (Stage: ${stage}), mengirim password...`);
          socket.write(password + '\r\n'); 
          if (stage === 'USER') stage = 'PASS'; 
          outputData = ''; 
      }
      else if ((stage === 'PASS' || stage === 'SHELL') && (chunk.match(/[>#]/) || outputData.match(/[>#]/))) { 
          const currentOutput = (outputData + chunk).trim();
          if (stage === 'PASS') { 
              if (currentOutput.endsWith('>')) {
                  console.log(`[TELNET] 🔓 Login berhasil (User Mode), mengirim 'enable'...`);
                  socket.write('enable\r\n');
                  // Tetap di stage PASS agar nanti menangkap prompt password enable atau prompt #
                  outputData = ''; 
                  return;
              } else if (currentOutput.endsWith('#')) {
                  console.log(`[TELNET] 🔓 Login berhasil (Privileged Mode)!`);
                  stage = 'SHELL'; 
                  outputData = ''; 
                  setTimeout(() => sendNextCommand(), 500); 
                  return; 
              }
          } 
      }
    });
    
    const sendNextCommand = () => {
        if (commandIndex < commands.length) {
            const cmd = commands[commandIndex];
            if (cmd.startsWith('!DELAY')) { 
                const ms = parseInt(cmd.split(' ')[1]) || 1000; 
                console.log(`[TELNET] ⏳ Delay ${ms}ms...`);
                commandIndex++; 
                setTimeout(sendNextCommand, ms); 
                return; 
            }
            if (cmd.trim() !== '' && !cmd.trim().startsWith('!')) { 
                console.log(`[TELNET] ➡️ Eksekusi Cmd [${commandIndex+1}/${commands.length}]: ${cmd}`);
                
                // Clear output buffer to capture only this command's response
                outputData = ''; 
                socket.write(cmd + '\r\n'); 
                commandIndex++; 
                
                // Wait for response before next command
                setTimeout(() => {
                    const response = outputData.trim().split('\n').slice(1).join(' ').trim();
                    if (response) {
                        console.log(`[TELNET] 📩 Respon: ${response.substring(0, 100)}${response.length > 100 ? '...' : ''}`);
                    }
                    sendNextCommand();
                }, 800); 
            } else { 
                commandIndex++; 
                sendNextCommand(); 
            }
        } else { 
            console.log(`[TELNET] 🏁 Semua perintah dieksekusi. Menunggu output akhir...`);
            setTimeout(() => socket.end(), 3000); 
        }
    };
    
    socket.on('close', () => { 
        console.log(`[TELNET] 🔌 Socket ditutup. Total output: ${fullLog.length} bytes.`);
        clearTimeout(globalTimeout); 
        resolve({ success: true, raw: fullLog || "Success" }); 
    });
    
    socket.on('error', (err) => { 
        console.error(`[TELNET] ❌ Socket Error: ${err.message}`);
        clearTimeout(globalTimeout); 
        resolve({ success: false, raw: `Error: ${err.message}` }); 
    });
  });
};

const runTelnetTask = async (req, res, taskFunction) => { 
    try { 
        const s = await getAllSettings(); 
        if (!s.olt_ip) {
            console.warn("[TASK] Ditolak: OLT IP belum dikonfigurasi.");
            return res.status(400).json({ success: false, error: "Settings belum dikonfigurasi." }); 
        }
        await taskFunction(s.olt_ip, s.olt_port, s.olt_user, s.olt_pass); 
    } catch (e) { 
        console.error("[TASK] ❌ Terjadi Kesalahan Internal:", e);
        res.status(500).json({ success: false, error: e.message }); 
    } 
};

setTimeout(() => { startTelegramBot(db, botHelpers, executeTelnet); }, 2000);

app.get('/mikrotik/profiles', async (req, res) => {
    try {
        const data = await callMikrotikApi('GET', '/ppp/profile');
        const profiles = Array.isArray(data) ? data.map(p => p.name) : [];
        console.log(`[API] Berhasil menarik ${profiles.length} Profil PPPoE dari Mikrotik.`);
        res.json({ success: true, profiles });
    } catch (e) {
        res.json({ success: false, error: e.message });
    }
});

// --- BILLING SYNC ROUTES ---
app.get('/billing/customers/search', async (req, res) => {
    try {
        const query = req.query.q || '';
        // Endpoint di Billing system: /admin/network/olt/api/customers/search
        const data = await callBillingApi('GET', `/admin/network/olt/api/customers/search?q=${encodeURIComponent(query)}`);
        res.json(data);
    } catch (e) {
        res.json({ success: false, error: e.message });
    }
});

app.get('/billing/olts', async (req, res) => {
    try {
        const data = await callBillingApi('GET', '/admin/network/olt/api');
        res.json(data);
    } catch (e) {
        res.json({ success: false, error: e.message });
    }
});

app.get('/onu/next-index', (req, res) => {
    const { rack, shelf, slot, port } = req.query;
    if (!rack || !shelf || !slot || !port) {
        return res.json({ success: false, error: "Data lokasi (Rack/Shelf/Slot/Port) tidak lengkap." });
    }
    db.all("SELECT onuIndex FROM onus WHERE rack = ? AND shelf = ? AND slot = ? AND port = ?", [rack, shelf, slot, port], (err, rows) => {
        if (err) return res.json({ success: false, error: err.message });
        const usedIndexes = rows.map(r => parseInt(r.onuIndex)).filter(n => !isNaN(n));
        let next = 1;
        while (usedIndexes.includes(next) && next <= 128) {
            next++;
        }
        res.json({ success: true, nextIndex: next });
    });
});

app.get('/service-port/next', async (req, res) => {
    try {
        const val = await getSettings('last_service_port');
        const nextId = (parseInt(val) || 1000) + 1;
        res.json({ success: true, nextId: nextId });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/test-connection', (req, res) => {
    const apiKey = req.headers['x-api-key'];
    const validKey = process.env.PROVISIONING_API_KEY || 'mediatech_secret_key';

    if (apiKey !== validKey) {
        return res.status(401).json({ success: false, error: 'API Key tidak cocok' });
    }
    res.json({ success: true, message: 'Koneksi Berhasil! ZTE Manager siap menerima perintah.' });
});

app.post('/provision', (req, res) => { 
    const apiKey = req.headers['x-api-key'];
    const validKey = process.env.PROVISIONING_API_KEY || 'mediatech_secret_key';

    if (apiKey !== validKey) {
        console.warn(`[API] ⚠️ Request Provisioning DITOLAK: API Key tidak valid.`);
        return res.status(401).json({ success: false, error: 'Unauthorized: Invalid API Key' });
    }

    console.log(`[API] Menerima request Provisioning Baru.`);
    runTelnetTask(req, res, async (ip, port, user, pass) => { 
        const { script, meta } = req.body; 
        const commands = script.split('\n'); 
        if (!script.includes('write')) commands.push('write'); 
        
        console.log(`[PROVISION] Mengeksekusi script dengan ${commands.length} baris...`);
        const result = await executeTelnet(ip, port, user, pass, commands); 
        
        let mtStatus = "";
        
        if (result.success && meta && meta.pppoeUser && meta.pppoePass) {
            console.log(`[PROVISION] OLT Sukses. Melanjutkan pembuatan Secret di Mikrotik...`);
            try {
                await callMikrotikApi('PUT', '/ppp/secret', {
                    name: meta.pppoeUser,
                    password: meta.pppoePass,
                    profile: meta.pppoeProfile || 'default',
                    service: 'pppoe',
                    comment: `Auto-Provisioning: ${meta.name} (${meta.sn})`
                });
                mtStatus = " [MT: Created]";
            } catch (err) {
                console.error(`[PROVISION] Pembuatan Secret Mikrotik GAGAL:`, err.message);
                mtStatus = ` [MT Failed: ${err.message}]`;
            }
        }

        if (meta) { 
            console.log(`[PROVISION] Menyimpan log History...`);
            const stmt = db.prepare("INSERT INTO history (timestamp, sn, name, interface, status) VALUES (?, ?, ?, ?, ?)"); 
            stmt.run(new Date().toLocaleString('id-ID'), meta.sn, meta.name, meta.interface, (result.success ? 'Success' : 'Failed') + mtStatus); 
            stmt.finalize(); 

            if (result.success && meta.lat && meta.lng) {
                console.log(`[PROVISION] Menyimpan data Koordinat Peta...`);
                const stmtMap = db.prepare("INSERT OR REPLACE INTO map_nodes (id, type, name, lat, lng, parent_id, detail, wa_number, pppoe_id, sn_modem) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
                stmtMap.run(`ONT-${Date.now()}`, 'ont', meta.name, parseFloat(meta.lat), parseFloat(meta.lng), null, 'Auto-Provisioning Web', meta.wa || '', meta.pppoeUser || '', meta.sn);
                stmtMap.finalize();
            }
            
            if (result.success && meta.rack && meta.shelf && meta.slot && meta.onuIndex) {
                console.log(`[PROVISION] Memasukkan ONU ke tabel Onus (Tampil Instan di Web UI)...`);
                const uniqueId = `${meta.rack}-${meta.shelf}-${meta.slot}-${meta.onuIndex}`;
                const stmtOnu = db.prepare(`INSERT OR REPLACE INTO onus (uniqueId, rack, shelf, slot, port, onuIndex, sn, adminState, phaseState, rxPower, wanInfo, vlan, last_updated, name, wa_number, pppoe_user, photo_front, photo_back, photo_house, photo_ktp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
                stmtOnu.run(uniqueId, meta.rack, meta.shelf, meta.slot, meta.port || meta.slot, meta.onuIndex, meta.sn, 'working', 'working', 'N/A', 'N/A', meta.vlan || '', new Date().toLocaleString('id-ID'), meta.name, meta.wa || '', meta.pppoeUser || '', '', '', '', '');
                stmtOnu.finalize();
            }

            if (result.success && meta.servicePort) {
                const current = parseInt(await getSettings('last_service_port') || 1000);
                const used = parseInt(meta.servicePort);
                if (used > current) {
                    console.log(`[PROVISION] Update counter last_service_port menjadi: ${used}`);
                    await updateSetting('last_service_port', used.toString());
                }
            }

            // --- SYNC KE BILLING SYSTEM ---
            if (result.success) {
                const s = await getAllSettings();
                if (s.billing_api_url && s.billing_olt_id) {
                    console.log(`[PROVISION] Melaporkan registrasi ONU ke Billing System...`);
                    try {
                        await callBillingApi('POST', '/admin/network/olt/api/external/register-onu', {
                            oltId: s.billing_olt_id,
                            sn: meta.sn,
                            onu_index: meta.onuIndex,
                            name: meta.name,
                            status: 'online',
                            customer_id: meta.customer_id || null, // Nanti di UI bisa pilih customer
                            tx_power: 'N/A', // Update manual di logic lain jika perlu
                            rx_power: 'N/A'
                        });
                        console.log(`[PROVISION] ✅ Berhasil lapor ke Billing.`);
                    } catch (err) {
                        console.error(`[PROVISION] ❌ Gagal lapor ke Billing:`, err.message);
                    }
                }
            }
        }
        
        const outputLogs = result.raw.split('\n');
        if (mtStatus) outputLogs.push(`>> Mikrotik API: ${mtStatus}`);
        
        console.log(`[PROVISION] Operasi selesai. Mengirimkan balasan ke UI.`);
        res.json({ success: true, logs: outputLogs }); 
    }); 
});

app.post('/query', (req, res) => { 
    console.log(`[API] Custom Query diterima: ${req.body.command}`);
    runTelnetTask(req, res, async (ip, port, user, pass) => { 
        const result = await executeTelnet(ip, port, user, pass, [req.body.command]); 
        res.json({ success: true, output: result.raw }); 
    }); 
});

app.post('/olt/vlan/list', (req, res) => {
    console.log(`[API] Mengambil daftar VLAN dari OLT...`);
    runTelnetTask(req, res, async (ip, port, user, pass) => {
        const result = await executeTelnet(ip, port, user, pass, ['show vlan summary']);
        if (!result.success) return res.json({ success: false, error: result.raw });

        // Parsing sederhana untuk ZTE VLAN Summary
        // Output biasanya: "Total VLANs: 5\n1, 100, 200, 300, 400"
        const raw = result.raw;
        const vlans = [];
        const lines = raw.split('\n');
        lines.forEach(line => {
            if (line.includes(',') || /^\d+(,\d+)*$/.test(line.trim())) {
                const parts = line.split(',');
                parts.forEach(p => {
                    const v = p.trim();
                    if (v && !isNaN(v)) vlans.push({ id: v, name: 'VLAN-' + v });
                });
            }
        });

        res.json({ success: true, vlans, raw: result.raw });
    });
});

app.post('/olt/vlan/create', (req, res) => {
    const { vlanId } = req.body;
    console.log(`[API] Membuat VLAN baru: ${vlanId}`);
    runTelnetTask(req, res, async (ip, port, user, pass) => {
        const commands = [
            'configure terminal',
            `vlan ${vlanId}`,
            'exit',
            'write'
        ];
        const result = await executeTelnet(ip, port, user, pass, commands);
        res.json({ success: result.success, output: result.raw });
    });
});

app.post('/olt/vlan/delete', (req, res) => {
    const { vlanId } = req.body;
    console.log(`[API] Menghapus VLAN: ${vlanId}`);
    runTelnetTask(req, res, async (ip, port, user, pass) => {
        const commands = [
            'configure terminal',
            `no vlan ${vlanId}`,
            'exit',
            'write'
        ];
        const result = await executeTelnet(ip, port, user, pass, commands);
        res.json({ success: result.success, output: result.raw });
    });
});

app.post('/olt/onu-type/list', (req, res) => {
    console.log(`[API] Mengambil daftar ONU Type dari OLT...`);
    runTelnetTask(req, res, async (ip, port, user, pass) => {
        const result = await executeTelnet(ip, port, user, pass, ['show onu-type gpon']);
        if (!result.success) return res.json({ success: false, error: result.raw });

        // Parsing sederhana untuk ZTE ONU Type
        const lines = result.raw.split('\n');
        const types = [];
        lines.forEach(line => {
            const tr = line.trim();
            // Biasanya formatnya: "ONU type name : F609"
            if (tr.toLowerCase().includes('onu type name')) {
                const parts = tr.split(':');
                if (parts[1]) types.push(parts[1].trim());
            }
        });

        res.json({ success: true, types, raw: result.raw });
    });
});

app.post('/olt/onu-type/create', (req, res) => {
    const { typeName } = req.body;
    console.log(`[API] Membuat ONU Type baru: ${typeName}`);
    runTelnetTask(req, res, async (ip, port, user, pass) => {
        const commands = [
            'configure terminal',
            'pon',
            `onu-type ${typeName} gpon max-tcont 8 max-gemport 32 max-iphost 1`,
            'exit',
            'write'
        ];
        const result = await executeTelnet(ip, port, user, pass, commands);
        res.json({ success: result.success, output: result.raw });
    });
});

app.post('/olt/onu-type/delete', (req, res) => {
    const { typeName } = req.body;
    console.log(`[API] Menghapus ONU Type: ${typeName}`);
    runTelnetTask(req, res, async (ip, port, user, pass) => {
        const commands = [
            'configure terminal',
            'pon',
            `no onu-type ${typeName} gpon`,
            'exit',
            'write'
        ];
        const result = await executeTelnet(ip, port, user, pass, commands);
        res.json({ success: result.success, output: result.raw });
    });
});

app.post('/olt/onu-type/detail', (req, res) => {
    const { typeName } = req.body;
    console.log(`[API] Mengambil detail ONU Type: ${typeName}`);
    runTelnetTask(req, res, async (ip, port, user, pass) => {
        const result = await executeTelnet(ip, port, user, pass, [`show onu-type gpon ${typeName}`]);
        res.json({ success: result.success, output: result.raw });
    });
});

app.get('/olt/onu/unconfigured', async (req, res) => {
    const apiKey = req.headers['x-api-key'];
    const validKey = process.env.PROVISIONING_API_KEY || 'mediatech_secret_key';

    if (apiKey !== validKey) {
        return res.status(401).json({ success: false, error: 'Unauthorized: Invalid API Key' });
    }

    const { host, port, user, pass } = req.query;
    let targetIp = host, targetPort = port || 23, targetUser = user, targetPass = pass;
    
    if (!host || !user || !pass) {
        const s = await getAllSettings();
        targetIp = host || s.olt_ip;
        targetPort = port || s.olt_port || 23;
        targetUser = user || s.olt_user;
        targetPass = pass || s.olt_pass;
    }

    if (!targetIp) return res.status(400).json({ success: false, error: "Target OLT tidak ditentukan (IP kosong)." });

    console.log(`[API] Mencari ONU Unconfigured di ${targetIp}...`);
    try {
        // Kita tidak mengirim list tetap, tapi biarkan executeTelnet menangani login.
        // Kita hanya kirim perintah inti saja. 
        // Jika prompt sudah #, executeTelnet akan langsung eksekusi ini.
        const commands = [
            'terminal length 0',
            'show gpon onu uncfg'
        ];
        
        const result = await executeTelnet(targetIp, targetPort, targetUser, targetPass, commands);
        
        if (!result.success) {
            console.error(`[API] ❌ Gagal scan OLT (${targetIp}):`, result.raw);
            return res.json({ success: false, error: `Telnet Error: ${result.raw}` });
        }

        const lines = result.raw.split('\n');
        const unconfiguredOnus = [];
        
        console.log(`[API] --- RAW OUTPUT START ---`);
        console.log(result.raw);
        console.log(`[API] --- RAW OUTPUT END ---`);
        
        // Parsing output ZTE yang lebih fleksibel
        lines.forEach(line => {
            const cleanLine = line.trim();
            if (!cleanLine || cleanLine.toLowerCase().includes('onuindex') || cleanLine.toLowerCase().includes('----')) return;

            // Mencari pola interface: 1/2/3:4 atau gpon-onu_1/2/3:4
            // Dan mencari SN: Biasanya 12-16 karakter alfanumerik (ZTEG..., FHTT..., dll)
            const match = cleanLine.match(/(?:gpon-onu_)?((\d+)\/(\d+)\/(\d+):(\d+))\s+([A-Z0-9]{8,16})/i);
            
            if (match) {
                unconfiguredOnus.push({
                    interface: `gpon-onu_${match[1]}`,
                    rack: null, 
                    shelf: match[2],
                    slot: match[3],
                    port: match[4],
                    index: match[5],
                    sn: match[6].toUpperCase()
                });
                console.log(`[API] Match found: ${match[1]} -> ${match[6]}`);
            }
        });

        console.log(`[API] Selesai scan. Ditemukan: ${unconfiguredOnus.length} ONU.`);
        res.json({ success: true, onus: unconfiguredOnus, count: unconfiguredOnus.length });
    } catch (err) {
        console.error(`[API] ❌ Error internal:`, err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/onu/details', (req, res) => { 
    console.log(`[API] Mengecek manual details ONU: ${req.body.interfaceName}`);
    runTelnetTask(req, res, async (ip, port, user, pass) => { 
        const { interfaceName, rack, shelf, slot, port: reqPort, onuIndex } = req.body; 
        const commands = [ 
            `show gpon onu detail-info ${interfaceName}`, 
            `show pon power attenuation ${interfaceName}`, 
            `show gpon remote-onu wan-ip ${interfaceName}`, 
            `show run interface ${interfaceName}`,
            `show service-port port ${rack}/${shelf}/${slot}/${reqPort} onu ${onuIndex}` 
        ]; 
        const result = await executeTelnet(ip, port, user, pass, commands); 
        res.json({ success: result.success, raw: result.raw }); 
    }); 
});

app.post('/onu/delete', (req, res) => { 
    console.log(`[API] Perintah HAPUS ONU ID: ${req.body.uniqueId}`);
    runTelnetTask(req, res, async (ip, port, user, pass) => { 
        const { rack, shelf, slot, onuIndex, uniqueId } = req.body; 
        const commands = ['configure terminal', `interface gpon-olt_${rack}/${shelf}/${slot}`, `no onu ${onuIndex}`, 'exit', 'write']; 
        const result = await executeTelnet(ip, port, user, pass, commands); 
        db.run("DELETE FROM onus WHERE uniqueId = ?", [uniqueId]); 
        console.log(`[API] ONU ${uniqueId} berhasil dihapus dari database.`);
        res.json({ success: true, logs: result.raw.split('\n') }); 
    }); 
});

app.post('/onu/edit-wifi', (req, res) => { 
    console.log(`[API] Perintah EDIT WIFI diterima untuk ID: ${req.body.uniqueId}`);
    runTelnetTask(req, res, async (ip, port, user, pass) => { 
        const { rack, shelf, slot, onuIndex, uniqueId, wifi_ssid, wifi_password } = req.body; 
        
        if (!rack || !shelf || !slot || !onuIndex || (!wifi_ssid && !wifi_password)) {
            console.error("[API] ❌ Edit WiFi Gagal: Data tidak lengkap.");
            return res.json({ success: false, error: "Harap isi minimal salah satu (SSID atau Password)." });
        }

        const onuInterfaceID = `gpon-onu_${rack}/${shelf}/${slot}:${onuIndex}`;
        
        const commands = [
            'configure terminal', 
            `pon-onu-mng ${onuInterfaceID}`
        ];

        if (wifi_ssid) {
            commands.push(`ssid 1 name ${wifi_ssid}`);
            commands.push(`wifi 1 name ${wifi_ssid}`);
            commands.push(`wifi 5 name ${wifi_ssid}_5G`);
        }

        if (wifi_password) {
            commands.push(`ssid 1 wpa-psk-key ${wifi_password}`);
            commands.push(`wifi 1 password ${wifi_password}`);
            commands.push(`wifi 5 password ${wifi_password}`);
        }

        commands.push('exit', 'write');
        
        const result = await executeTelnet(ip, port, user, pass, commands); 
        console.log(`[API] WiFi ONU ${uniqueId} berhasil diperbarui. Mengupdate DB...`);

        // Update DB agar nilai tersebut 'diingat'
        if (wifi_ssid) db.run("UPDATE onus SET wifi_ssid = ? WHERE uniqueId = ?", [wifi_ssid, uniqueId]);
        if (wifi_password) db.run("UPDATE onus SET wifi_password = ? WHERE uniqueId = ?", [wifi_password, uniqueId]);

        res.json({ success: true, logs: result.raw.split('\n') }); 
    }); 
});

app.post('/onu/edit-wan', (req, res) => { 
    console.log(`[API] Perintah EDIT INFO (WAN & Nama) diterima untuk ID: ${req.body.uniqueId}`);
    runTelnetTask(req, res, async (ip, port, user, pass) => { 
        const { rack, shelf, slot, onuIndex, uniqueId, pppoe_user, pppoe_pass, vlan, name } = req.body; 
        
        // Cek apakah ada data yang undefined atau string kosong (kecuali rack/shelf/slot/index yang bisa '0')
        const isInvalid = (val) => val === undefined || val === null || val === '';
        
        if (isInvalid(rack) || isInvalid(shelf) || isInvalid(slot) || isInvalid(onuIndex) || isInvalid(pppoe_user) || isInvalid(pppoe_pass) || isInvalid(vlan) || isInvalid(name)) {
            console.error("[API] ❌ Edit Info Gagal: Data tidak lengkap.", { rack, shelf, slot, onuIndex, pppoe_user, vlan, name });
            return res.json({ success: false, error: "Data tidak lengkap. Harap isi Nama, PPP, dan VLAN." });
        }

        const onuInterfaceID = `gpon-onu_${rack}/${shelf}/${slot}:${onuIndex}`;
        const formattedName = name.replace(/\s+/g, '_'); // Ganti spasi dengan underscore agar aman di OLT
        
        const commands = [
            'configure terminal', 
            `interface ${onuInterfaceID}`,
            `name ${formattedName}`,
            `description ${formattedName}`,
            'exit',
            `pon-onu-mng ${onuInterfaceID}`,
            `wan-ip 1 mode pppoe username ${pppoe_user} password ${pppoe_pass} vlan-profile ${vlan} host 1`,
            'exit',
            'write'
        ];
        
        const result = await executeTelnet(ip, port, user, pass, commands); 
        
        if (result.success) {
            db.run(
                "UPDATE onus SET pppoe_user = ?, vlan = ?, name = ?, last_updated = ? WHERE uniqueId = ?", 
                [pppoe_user, vlan, name, new Date().toLocaleString('id-ID'), uniqueId]
            );
            console.log(`[API] Data ONU ${uniqueId} (${name}) berhasil diperbarui di database.`);
        }
        
        res.json({ success: result.success, logs: result.raw.split('\n') }); 
    }); 
});

app.post('/onus/sync', (req, res) => { 
    const onus = req.body.onus; 
    console.log(`[API] Sinkronisasi ${onus.length} data ONU ke Database...`);
    const now = new Date().toLocaleString('id-ID'); 
    
    // Ambil semua foto lama agar tidak tertimpa saat sync
    db.all("SELECT uniqueId, photo_front, photo_back, photo_house, photo_ktp FROM onus", (err, rows) => {
        const existingPhotos = {};
        if (rows) rows.forEach(r => existingPhotos[r.uniqueId] = r);
        
        const stmt = db.prepare(`INSERT OR REPLACE INTO onus (uniqueId, rack, shelf, slot, port, onuIndex, sn, adminState, phaseState, rxPower, wanInfo, vlan, last_updated, name, wa_number, pppoe_user, photo_front, photo_back, photo_house, photo_ktp, raw_config) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`); 
        
        db.serialize(() => { 
            db.run("BEGIN TRANSACTION"); 
            onus.forEach(o => {
                const pf = existingPhotos[o.uniqueId]?.photo_front || '';
                const pb = existingPhotos[o.uniqueId]?.photo_back || '';
                const ph = existingPhotos[o.uniqueId]?.photo_house || '';
                const pk = existingPhotos[o.uniqueId]?.photo_ktp || '';
                const rc = o.rawDetail || existingPhotos[o.uniqueId]?.raw_config || '';
                
                // Perbaikan Backend: Bersihkan nama jika mengandung 'Password' atau 'omci_'
                let cleanName = o.name || '';
                const lowerName = cleanName.toLowerCase();
                if (lowerName.includes('password') || lowerName.startsWith('omci_')) {
                    cleanName = existingPhotos[o.uniqueId]?.name || '-';
                    // Jika data lama pun tidak valid, paksa jadi '-'
                    const oldLower = cleanName.toLowerCase();
                    if (oldLower.includes('password') || oldLower.startsWith('omci_')) cleanName = '-';
                }

                stmt.run(o.uniqueId, o.rack, o.shelf, o.slot, o.port, o.index, o.sn||'', o.adminState, o.phaseState, o.rxPower||'', o.wanInfo||'', o.vlan||'', now, cleanName, o.wa_number||'', o.pppoe_user||'', pf, pb, ph, pk, rc); 
            });
            db.run("COMMIT"); 
            stmt.finalize(); 
        }); 
        console.log(`[API] Sinkronisasi Selesai.`);
        res.json({ success: true }); 
    });
});

app.get('/onus', (req, res) => { db.all("SELECT * FROM onus ORDER BY CAST(rack AS INTEGER), CAST(shelf AS INTEGER), CAST(slot AS INTEGER), CAST(port AS INTEGER), CAST(onuIndex AS INTEGER)", (err, rows) => { if(err) res.status(500).json({error: err.message}); else { console.log(`[DB] Mengirimkan ${rows.length} data ONU.`); res.json(rows); } }); });
app.get('/history', (req, res) => { db.all("SELECT * FROM history ORDER BY id DESC LIMIT 50", (err, rows) => { if (err) res.status(500).json({ error: err.message }); else res.json(rows); }); });
app.get('/profiles', (req, res) => { db.all("SELECT * FROM profiles", (err, rows) => { if (err) return res.status(500).json({ error: err.message }); const result = { tcont: rows.filter(r => r.type === 'tcont').map(r => r.name), traffic: rows.filter(r => r.type === 'traffic').map(r => r.name), modem: rows.filter(r => r.type === 'modem').map(r => r.name) }; res.json(result); }); });
app.post('/profiles/sync', (req, res) => { const { tcont, traffic, modem } = req.body; console.log(`[API] Sinkronisasi Profil OLT...`); db.serialize(() => { db.run("BEGIN TRANSACTION"); if(tcont) db.run("DELETE FROM profiles WHERE type='tcont'"); if(traffic) db.run("DELETE FROM profiles WHERE type='traffic'"); if(modem) db.run("DELETE FROM profiles WHERE type='modem'"); const stmt = db.prepare("INSERT OR IGNORE INTO profiles (type, name) VALUES (?, ?)"); if(tcont) tcont.forEach(p=>stmt.run('tcont',p)); if(traffic) traffic.forEach(p=>stmt.run('traffic',p)); if(modem) modem.forEach(p=>stmt.run('modem',p)); stmt.finalize(); db.run("COMMIT"); res.json({success:true}); }); });
app.get('/settings', (req, res) => { getAllSettings().then(s => res.json(s)).catch(e => res.status(500).json({error: e.message})); });

app.post('/settings', (req, res) => { 
    console.log(`[API] Menerima update Pengaturan Aplikasi.`);
    const { 
        ip, port, username, password, 
        tg_token, tg_admin_id, tg_group_id, tg_teknisi_ids, tg_notify_offline, tg_notify_interval, 
        mt_ip, mt_port, mt_user, mt_pass, 
        billing_api_url, billing_api_token, billing_olt_id,
        provisioning_api_key,
        auto_sync_enabled, auto_sync_interval 
    } = req.body; 
    
    try {
        const envPath = path.join(__dirname, '.env');
        let envContent = '';
        if (fs.existsSync(envPath)) {
            envContent = fs.readFileSync(envPath, 'utf8');
        }

        const updates = {
            OLT_IP: ip, OLT_PORT: port, OLT_USER: username, OLT_PASS: password,
            TG_TOKEN: tg_token, TG_ADMIN_ID: tg_admin_id, 
            TG_GROUP_ID: tg_group_id || '', TG_TEKNISI_IDS: tg_teknisi_ids || '',
            MT_IP: mt_ip || '', MT_PORT: mt_port || '80', MT_USER: mt_user || '', MT_PASS: mt_pass || '',
            BILLING_API_URL: billing_api_url || '', BILLING_API_TOKEN: billing_api_token || '', BILLING_OLT_ID: billing_olt_id || '',
            PROVISIONING_API_KEY: provisioning_api_key || ''
        };

        for (const [key, value] of Object.entries(updates)) {
            if (value !== undefined && value !== null) {
                const regex = new RegExp(`^${key}=.*`, 'm');
                if (envContent.match(regex)) {
                    envContent = envContent.replace(regex, `${key}="${value}"`);
                } else {
                    envContent += `\n${key}="${value}"`;
                }
                process.env[key] = value; 
            }
        }
        
        envContent = envContent.replace(/^\s*[\r\n]/gm, '');
        fs.writeFileSync(envPath, envContent + '\n');
        console.log(`[API] ✅ Pengaturan berhasil di-sync ke file .env`);
    } catch (err) {
        console.error(`[API] ❌ Gagal menulis ke .env:`, err.message);
    }

    db.serialize(() => { 
        const stmt = db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)"); 
        stmt.run('olt_ip', ip); stmt.run('olt_port', port); stmt.run('olt_user', username); stmt.run('olt_pass', password); 
        stmt.run('tg_token', tg_token); stmt.run('tg_admin_id', tg_admin_id); stmt.run('tg_group_id', tg_group_id || ''); stmt.run('tg_teknisi_ids', tg_teknisi_ids || ''); 
        stmt.run('tg_notify_offline', tg_notify_offline !== false ? 'true' : 'false'); 
        stmt.run('tg_notify_interval', tg_notify_interval || '30'); 
        stmt.run('mt_ip', mt_ip || ''); stmt.run('mt_port', mt_port || '80'); stmt.run('mt_user', mt_user || ''); stmt.run('mt_pass', mt_pass || ''); 
        stmt.run('billing_api_url', billing_api_url || ''); stmt.run('billing_api_token', billing_api_token || ''); stmt.run('billing_olt_id', billing_olt_id || '');
        stmt.run('provisioning_api_key', provisioning_api_key || '');
        stmt.run('auto_sync_enabled', auto_sync_enabled ? 'true' : 'false');
        stmt.run('auto_sync_interval', auto_sync_interval || '360');
        stmt.finalize(); 
        console.log(`[API] Pengaturan berhasil disimpan ke Database. Me-restart servis Telegram Bot...`);
        startTelegramBot(db, botHelpers, executeTelnet); 
        res.json({ success: true }); 
    }); 
});

app.post('/settings/test-bot', async (req, res) => { 
    console.log(`[API] Menguji koneksi Telegram Bot...`);
    try { 
        const settings = await getAllSettings(); 
        if (!settings.tg_token || !settings.tg_admin_id) return res.status(400).json({ success: false, error: "Token/ID kosong." }); 
        const tempBot = new TelegramBot(settings.tg_token, { polling: false }); 
        await tempBot.sendMessage(settings.tg_admin_id, "🔔 **Tes Koneksi:** Halo! Bot berhasil terhubung ke server Node.js."); 
        if (settings.tg_group_id) { try { await tempBot.sendMessage(settings.tg_group_id, "🔔 **Tes Koneksi:** Bot sudah aktif di grup ini."); } catch(err) {} } 
        res.json({ success: true, message: "Pesan terkirim." }); 
    } catch (e) { 
        console.error(`[API] ❌ Gagal tes bot:`, e.message);
        res.status(500).json({ success: false, error: e.message }); 
    } 
});

// MAPS ROUTES
app.get('/maps/nodes', (req, res) => { db.all("SELECT * FROM map_nodes", (err, rows) => { if (err) res.status(500).json({ error: err.message }); else { res.json(rows); } }); });

// --- SNMP ROUTES ---
app.post('/snmp/interfaces', async (req, res) => {
    const { ip, community } = req.body;
    if (!ip) return res.json({ success: false, error: "IP OLT Kosong." });

    console.log(`[SNMP] Attempting Walk for interfaces on ${ip} (Community: ${community || 'public'})`);
    const session = snmp.createSession(ip, community || "public", { timeout: 10000 });
    const oid = "1.3.6.1.2.1.31.1.1.1.1"; // ifName
    const interfaces = [];

    session.walk(oid, 100, (varbinds) => {
        for (const vb of varbinds) {
            const index = vb.oid.split('.').pop();
            const name = vb.value.toString();
            const lowerName = name.toLowerCase();
            
            // Filter hanya interface fisik/virtual yang penting (case-insensitive)
            if (lowerName.includes('gei') || lowerName.includes('xgei') || lowerName.includes('gpon') || lowerName.includes('olt') || lowerName.includes('smartgroup')) {
                // Hindari duplikat dan kartu (hanya ambil port dengan index spesifik)
                if (!interfaces.find(i => i.index === index)) {
                    interfaces.push({ index, name });
                }
            }
        }
        // Limit total interfaces to avoid giant responses
        if (interfaces.length > 500) return false; 
    }, (err) => {
        session.close();
        if (err) {
            console.error(`[SNMP ERR] Walk Error on ${ip}:`, err.message);
            return res.json({ success: false, error: "SNMP Timeout/Error: " + err.message });
        }
        console.log(`[SNMP] Found ${interfaces.length} valid interfaces on ${ip}`);
        res.json({ success: true, data: interfaces });
    });
});

app.post('/snmp/traffic', async (req, res) => {
    const { ip, community, index } = req.body;
    if (!ip || !index) return res.status(400).json({ success: false, error: "Data tidak lengkap." });

    const session = snmp.createSession(ip, community || "public");
    
    // Gunakan 64-bit HC counters jika tersedia (1.3.6.1.2.1.31.1.1.1.6/10)
    // Fallback ke 32-bit normal counters (1.3.6.1.2.1.2.2.1.10/16)
    const oids = [
        `1.3.6.1.2.1.31.1.1.1.6.${index}`,  // HC In
        `1.3.6.1.2.1.31.1.1.1.10.${index}`, // HC Out
        `1.3.6.1.2.1.2.2.1.10.${index}`,    // Regular In
        `1.3.6.1.2.1.2.2.1.16.${index}`     // Regular Out
    ];

    session.get(oids, (err, varbinds) => {
        session.close();
        if (err) {
            console.error(`[SNMP ERR] Traffic Error on ${ip} Index ${index}:`, err.message);
            return res.json({ success: false, error: err.message });
        }

        // Prefer HC (index 0,1), fallback to Regular (index 2,3)
        let octetsIn = "0", octetsOut = "0";
        
        try {
            if (!snmp.isVarbindError(varbinds[0])) octetsIn = varbinds[0].value.toString();
            else if (!snmp.isVarbindError(varbinds[2])) octetsIn = varbinds[2].value.toString();

            if (!snmp.isVarbindError(varbinds[1])) octetsOut = varbinds[1].value.toString();
            else if (!snmp.isVarbindError(varbinds[3])) octetsOut = varbinds[3].value.toString();
        } catch (e) {
            console.error("[SNMP ERR] Parse Error:", e.message);
        }

        res.json({ success: true, in: octetsIn, out: octetsOut });
    });
});

// --- USER & AUTH ENDPOINTS ---

app.post('/login', (req, res) => {
    const { username, password } = req.body;
    db.get("SELECT * FROM users WHERE username = ? AND password = ?", [username, password], (err, user) => {
        if (err) return res.status(500).json({ success: false, error: err.message });
        if (!user) return res.status(401).json({ success: false, error: "Username atau Password salah!" });
        
        // Update last login
        db.run("UPDATE users SET last_login = ? WHERE id = ?", [new Date().toISOString(), user.id]);
        
        res.json({ 
            success: true, 
            user: { 
                id: user.id, 
                username: user.username, 
                role: user.role 
            } 
        });
    });
});

app.get('/users', (req, res) => {
    db.all("SELECT id, username, role, last_login FROM users", (err, rows) => {
        if (err) return res.status(500).json({ success: false, error: err.message });
        res.json(rows);
    });
});

app.post('/users', (req, res) => {
    const { username, password, role } = req.body;
    if (!username || !password || !role) return res.status(400).json({ success: false, error: "Data tidak lengkap" });
    db.run("INSERT INTO users (username, password, role) VALUES (?, ?, ?)", [username, password, role], function(err) {
        if (err) return res.status(500).json({ success: false, error: err.message });
        res.json({ success: true, id: this.lastID });
    });
});

app.delete('/users/:id', (req, res) => {
    db.run("DELETE FROM users WHERE id = ?", [req.params.id], (err) => {
        if (err) return res.status(500).json({ success: false, error: err.message });
        res.json({ success: true });
    });
});

app.put('/users/:id', (req, res) => {
    const { username, password, role } = req.body;
    const { id } = req.params;

    if (password && password.trim() !== "") {
        db.run("UPDATE users SET username = ?, password = ?, role = ? WHERE id = ?", [username, password, role, id], (err) => {
            if (err) return res.status(500).json({ success: false, error: err.message });
            res.json({ success: true });
        });
    } else {
        db.run("UPDATE users SET username = ?, role = ? WHERE id = ?", [username, role, id], (err) => {
            if (err) return res.status(500).json({ success: false, error: err.message });
            res.json({ success: true });
        });
    }
});

app.post('/maps/save', (req, res) => { 
    console.log(`[API] Menyimpan Node Peta Baru: ${req.body.name} (${req.body.type})`);
    const { id, type, name, lat, lng, parent_id, detail, wa_number, pppoe_id, sn_modem } = req.body; 
    const stmt = db.prepare("INSERT OR REPLACE INTO map_nodes (id, type, name, lat, lng, parent_id, detail, wa_number, pppoe_id, sn_modem) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"); 
    stmt.run(id, type, name, lat, lng, parent_id, detail, wa_number, pppoe_id, sn_modem, (err) => { if (err) res.status(500).json({ success: false, error: err.message }); else res.json({ success: true }); }); 
    stmt.finalize(); 
});

app.post('/maps/delete', (req, res) => { 
    console.log(`[API] Menghapus Node Peta ID: ${req.body.id}`);
    const { id } = req.body; 
    db.run("DELETE FROM map_nodes WHERE id = ?", [id], (err) => { if (err) res.status(500).json({ success: false, error: err.message }); else res.json({ success: true }); }); 
});

app.use(express.static(path.join(__dirname, 'dist')));
app.get('*', (req, res) => { res.sendFile(path.join(__dirname, 'dist', 'index.html')); });

process.on('uncaughtException', (err) => { console.error('\n🔥 [CRITICAL] UNCAUGHT EXCEPTION:', err); });
process.on('unhandledRejection', (reason, promise) => { console.error('\n🔥 [CRITICAL] UNHANDLED REJECTION:', reason, promise); });

let isSyncRunning = false;
const startAutoSyncWorker = async () => {
    setInterval(async () => {
        const s = await getAllSettings();
        if (s.auto_sync_enabled !== 'true') return;

        const now = Date.now();
        const lastSyncTime = parseInt(s.last_background_sync || '0');
        const intervalMs = (parseInt(s.auto_sync_interval || '360')) * 60 * 1000;

        if (now - lastSyncTime < intervalMs) return;
        if (isSyncRunning) return;

        isSyncRunning = true;
        console.log(`[WORKER] 🔄 Memulai Background Auto-Sync ONU...`);

        db.all("SELECT * FROM onus", async (err, rows) => {
            if (err || !rows) { isSyncRunning = false; return; }

            for (const onu of rows) {
                try {
                    console.log(`[WORKER] Mengupdate detail ONU: ${onu.sn} (${onu.rack}/${onu.shelf}/${onu.slot}:${onu.onuIndex})`);
                    const interfaceName = `gpon-onu_${onu.rack}/${onu.shelf}/${onu.slot}:${onu.onuIndex}`;
                    const commands = [
                        `show gpon onu detail-info ${interfaceName}`,
                        `show pon power attenuation ${interfaceName}`,
                        `show run interface ${interfaceName}`
                    ];
                    
                    const result = await executeTelnet(s.olt_ip, s.olt_port, s.olt_user, s.olt_pass, commands);
                    if (result.success && result.raw.length > 50) {
                        const raw = result.raw;
                        let rxPower = "N/A", vlan = "N/A", name = onu.name;
                        
                        const rxMatch = raw.match(/down.*?Rx:\s*(-?[\d.]+)/i) || raw.match(/Rx optical power.*?:\s*(-?[\d.]+)/i);
                        if (rxMatch) rxPower = rxMatch[1] + " dBm";
                        
                        const vlanMatch = raw.match(/vlan\s+(\d+)/i) || 
                                          raw.match(/user-vlan\s+(\d+)/i) || 
                                          raw.match(/CVLAN\s+Priority[\s\S]+?(\d+)/i) ||
                                          raw.match(/UserVlan\s+Vlan[\s\S]+?(\d+)\s+(\d+)/i);
                        
                        if (vlanMatch) vlan = vlanMatch[1] !== '0' ? vlanMatch[1] : (vlanMatch[2] || 'N/A');

                        db.run(
                            "UPDATE onus SET rxPower = ?, vlan = ?, raw_config = ?, last_updated = ? WHERE uniqueId = ?",
                            [rxPower, vlan, raw, new Date().toLocaleString('id-ID'), onu.uniqueId]
                        );
                    }
                } catch (e) { console.error(`[WORKER] ❌ Gagal update ONU ${onu.sn}:`, e.message); }
                
                // Delay 5 detik antar ONU agar tidak membebani OLT
                await new Promise(r => setTimeout(r, 5000));
            }
            
            db.run("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", ['last_background_sync', Date.now().toString()]);
            console.log(`[WORKER] ✅ Background Auto-Sync Selesai.`);
            isSyncRunning = false;
        });
    }, 60000); // Cek setiap menit
};

startAutoSyncWorker();

app.listen(PORT, () => {    
  console.log(`\n======================================================`);
  console.log(`🚀 Server V30.0 (4 Photos + Folder Ready) running on PORT ${PORT}`);
  console.log(`======================================================\n`);
});