const TelegramBot = require('node-telegram-bot-api');
const fs = require('fs');
const path = require('path');

let botInstance = null;
const userStates = {}; 

const startTelegramBot = async (db, helpers, executeTelnet) => {
    const { getSettings, getAllSettings, updateSetting, callMikrotikApi } = helpers;

    console.log("[BOT] Memulai inisialisasi Telegram Bot...");

    if (!TelegramBot) return;

    if (botInstance) { 
        try { 
            await botInstance.stopPolling(); 
        } catch (e) {} 
        botInstance = null; 
    }
    
    const settings = await getAllSettings();
    if (!settings.tg_token) { 
        console.log("[BOT] ⚠️ Token bot belum diisi di pengaturan!");
        return; 
    }

    try {
        botInstance = new TelegramBot(settings.tg_token, { polling: true });
        console.log(`[BOT] ✅ Bot Berhasil Terhubung! Super Admin ID: ${settings.tg_admin_id}`);

        botInstance.on('polling_error', (error) => console.error(`[BOT ERR] Polling Error: ${error.code} - ${error.message}`));

        botInstance.on('message', (msg) => {
            if (msg.text) {
                console.log(`\n[MSG IN] Dari: ${msg.from.first_name} | Chat ID: ${msg.chat.id} | Teks: "${msg.text}"`);
            }
        });

        const checkAuth = async (userId) => {
            const idStr = userId.toString();
            if (idStr === settings.tg_admin_id) return { allowed: true, role: 'Super Admin', name: 'Boss' };
            if (settings.tg_teknisi_ids) {
                const teknisiArray = settings.tg_teknisi_ids.split(',').map(id => id.trim());
                if (teknisiArray.includes(idStr)) return { allowed: true, role: 'Teknisi', name: 'Teknisi Web' };
            }
            return new Promise(resolve => {
                db.get("SELECT * FROM telegram_users WHERE chat_id = ?", [idStr], (err, row) => {
                    if (row) resolve({ allowed: true, role: 'Teknisi', name: row.name });
                    else resolve({ allowed: false });
                });
            });
        };

        // ==========================================
        // FUNGSI INTI (DIEKSTRAK AGAR RESPONSIF)
        // ==========================================

        const handleUncfg = async (chatId, userId) => {
            const auth = await checkAuth(userId);
            if(!auth.allowed) return;
            botInstance.sendMessage(chatId, "🔍 **Scanning ONU Baru (uncfg)**\nMohon tunggu sebentar...", {parse_mode: 'Markdown'});
            try {
                const s = await getAllSettings();
                const res = await executeTelnet(s.olt_ip, s.olt_port, s.olt_user, s.olt_pass, ['show gpon onu uncfg']);
                if (res.success) {
                    const regex = /(?:gpon-onu_)?(\d+)\/(\d+)\/(\d+):(\d+)\s+([a-zA-Z0-9]+)/ig;
                    let match; let found = [];
                    while ((match = regex.exec(res.raw)) !== null) found.push(`📍 Port ${match[1]}/${match[2]}/${match[3]}:${match[4]} - \`${match[5]}\``);
                    if (found.length > 0) botInstance.sendMessage(chatId, `📦 **ONU Baru Ditemukan:**\n\n${found.join('\n')}\n\nGunakan /menu untuk mendaftar.`, {parse_mode: 'Markdown'});
                    else botInstance.sendMessage(chatId, "✅ Tidak ada ONU uncfg.");
                } else botInstance.sendMessage(chatId, "❌ Gagal Scan OLT.");
            } catch(e) { botInstance.sendMessage(chatId, "Error: " + e.message); }
        };

        const handleLaporanMenu = async (chatId, userId) => {
            const auth = await checkAuth(userId);
            if(!auth.allowed) return;
            db.all("SELECT DISTINCT rack, shelf FROM onus ORDER BY CAST(rack AS INTEGER), CAST(shelf AS INTEGER)", (err, rows) => {
                if (err || !rows || rows.length === 0) return botInstance.sendMessage(chatId, "📭 Database Kosong. Scan OLT via Web dulu.");
                let inlineKeyboard = [];
                let currentRow = [];
                rows.forEach((r) => {
                    for(let i = 1; i <= 16; i++) {
                        const ponStr = `${r.rack}/${r.shelf}/${i}`;
                        currentRow.push({ text: `Port ${ponStr}`, callback_data: `LAP_PON|${ponStr}` });
                        if (currentRow.length === 2) { 
                            inlineKeyboard.push(currentRow);
                            currentRow = [];
                        }
                    }
                });
                if (currentRow.length > 0) inlineKeyboard.push(currentRow);
                inlineKeyboard.push([{ text: "📊 Cetak Semua PON (Total)", callback_data: `LAP_PON|ALL` }]);
                botInstance.sendMessage(chatId, "📊 **Pilih Port PON untuk Laporan:**", { parse_mode: 'Markdown', reply_markup: { inline_keyboard: inlineKeyboard } });
            });
        };

        const handleCek = async (chatId, userId) => {
            const auth = await checkAuth(userId);
            if(!auth.allowed) return;
            botInstance.sendMessage(chatId, "🔄 **Mengambil data dari OLT**\nMohon tunggu...", {parse_mode: 'Markdown'});
            try {
                const s = await getAllSettings();
                const res = await executeTelnet(s.olt_ip, s.olt_port, s.olt_user, s.olt_pass, ['show processor', 'show card']);
                if (res.success) {
                   const cpu = res.raw.match(/CPU usage.*?: ([\d.]+%)/i);
                   botInstance.sendMessage(chatId, `✅ **Status OLT**\nCPU: ${cpu ? cpu[1] : 'N/A'}\nKoneksi OK.`, {parse_mode: 'Markdown'});
                } else botInstance.sendMessage(chatId, "❌ Gagal konek OLT.");
            } catch(e) { botInstance.sendMessage(chatId, "Error: " + e.message); }
        };

        const handlePppoeOffline = async (chatId, userId) => {
            const s = await getAllSettings();
            const auth = await checkAuth(userId);
            const isGroup = s.tg_group_id && chatId.toString() === s.tg_group_id;

            if (!auth.allowed && !isGroup) {
                return botInstance.sendMessage(chatId, "⛔ Anda tidak memiliki izin untuk mengeksekusi perintah ini.");
            }
            
            botInstance.sendMessage(chatId, "🔄 **Menarik data dari Mikrotik API**\nMohon tunggu sebentar...", {parse_mode: 'Markdown'});
            
            try {
                const secrets = await callMikrotikApi('GET', '/ppp/secret');
                const actives = await callMikrotikApi('GET', '/ppp/active');

                if (!Array.isArray(secrets)) {
                    return botInstance.sendMessage(chatId, "❌ Gagal mengambil data Secret dari Mikrotik. Pastikan API aktif.");
                }

                const activeUsers = Array.isArray(actives) ? actives.map(a => a.name) : [];
                
                const offlineUsers = secrets.filter(s => 
                    !activeUsers.includes(s.name) && 
                    (s.service === 'pppoe' || s.service === 'any' || !s.service) &&
                    s.disabled !== 'true' && s.disabled !== true 
                );

                if (offlineUsers.length === 0) {
                    return botInstance.sendMessage(chatId, "✅ **Luar Biasa!**\nSemua pelanggan PPPoE saat ini sedang ONLINE.", {parse_mode: 'Markdown'});
                }

                let resultMsg = `🔴 **Daftar PPPoE Offline (${offlineUsers.length} User):**\n\n`;
                offlineUsers.forEach((u, idx) => {
                    const profileStr = u.profile ? ` *(Prof: ${u.profile})*` : '';
                    const commentStr = u.comment ? `\n   └ 📝 ${u.comment}` : '';
                    resultMsg += `${idx + 1}. \`${u.name}\`${profileStr}${commentStr}\n\n`;
                });

                const chunks = resultMsg.match(/[\s\S]{1,4000}/g) || [];
                chunks.forEach(c => botInstance.sendMessage(chatId, c, {parse_mode: 'Markdown'}));

            } catch(e) { 
                botInstance.sendMessage(chatId, "❌ **Error Mikrotik:**\n" + e.message, {parse_mode: 'Markdown'}); 
            }
        };

        const handleMyId = (chatId, userId) => {
            let info = `🆔 **ID Anda:** \`${userId}\`\n`;
            if (chatId !== userId) info += `🏢 **ID Grup ini:** \`${chatId}\`\n\n_(Daftarkan ID Anda di menu Settings Web)_`;
            botInstance.sendMessage(chatId, info, {parse_mode:'Markdown'});
        };

        const sendLaporan = (chatId, ponFilter) => {
            let query = "SELECT * FROM onus";
            let params = [];
            let title = `📊 **LAPORAN TOTAL ONU**`;

            if (ponFilter && ponFilter !== 'ALL') {
                const parts = ponFilter.split('/');
                if (parts.length === 3) {
                    query += " WHERE rack=? AND shelf=? AND slot=?";
                    params = parts;
                    title = `📊 **LAPORAN PON ${ponFilter}**`;
                }
            }
            query += " ORDER BY CAST(rack AS INTEGER), CAST(shelf AS INTEGER), CAST(slot AS INTEGER), CAST(port AS INTEGER), CAST(onuIndex AS INTEGER)";

            db.all(query, params, (err, rows) => {
                if (err || rows.length === 0) return botInstance.sendMessage(chatId, `📭 Tidak ada data ONU${ponFilter !== 'ALL' ? ` di PON ${ponFilter}` : ''}.`);
                let report = `${title} (Total: ${rows.length} Modem)\n\n`;
                let working = 0;
                rows.forEach(r => {
                    if(r.phaseState === 'working') working++;
                    report += `${r.phaseState === 'working' ? '🟢' : '🔴'} \`${r.rack}/${r.shelf}/${r.slot}:${r.onuIndex}\` ${r.name || r.sn} ${r.rxPower && r.rxPower !== 'N/A' ? `(${r.rxPower})` : ''}\n`;
                });
                report += `\n✅ Online: ${working} | ❌ Offline: ${rows.length - working}`;
                const chunks = report.match(/[\s\S]{1,4000}/g) || [];
                chunks.forEach(c => botInstance.sendMessage(chatId, c, {parse_mode: 'Markdown'}));
            });
        };

        botInstance.onText(/^\/cari(?:@\w+)?\s+(.+)/i, async (msg, match) => {
            const auth = await checkAuth(msg.from.id);
            if (!auth.allowed) return;
            const keyword = match[1].trim().toLowerCase();
            botInstance.sendMessage(msg.chat.id, `🔍 Mencari data pelanggan dengan keyword: *${keyword}*...`, {parse_mode: 'Markdown'});
            db.all("SELECT * FROM onus WHERE LOWER(name) LIKE ? OR LOWER(sn) LIKE ?", [`%${keyword}%`, `%${keyword}%`], (err, rows) => {
                if (err) return botInstance.sendMessage(msg.chat.id, "❌ Error database.");
                if (!rows || rows.length === 0) return botInstance.sendMessage(msg.chat.id, "⚠️ Tidak ditemukan pelanggan dengan nama/SN tersebut.");
                let resultMsg = `🔎 **Hasil Pencarian (${rows.length} Ditemukan):**\n\n`;
                rows.forEach((r, idx) => {
                    const statusIcon = r.phaseState === 'working' ? '🟢' : '🔴';
                    resultMsg += `${idx + 1}. **${r.name || 'Tanpa Nama'}**\n   ┣ 📍 Port: \`${r.rack}/${r.shelf}/${r.slot}:${r.onuIndex}\`\n   ┣ ⚙️ SN: \`${r.sn}\`\n   ┣ ⚡ Redaman: ${r.rxPower || '-'}\n   ┗ ${statusIcon} Status: *${r.phaseState}*\n\n`;
                });
                const chunks = resultMsg.match(/[\s\S]{1,4000}/g) || [];
                chunks.forEach(c => botInstance.sendMessage(msg.chat.id, c, {parse_mode: 'Markdown'}));
            });
        });

        botInstance.onText(/^\/ceklokasi(?:@\w+)?\s+(.+)/i, async (msg, match) => {
            const auth = await checkAuth(msg.from.id);
            if (!auth.allowed) return;
            const keyword = match[1].trim().toLowerCase();
            botInstance.sendMessage(msg.chat.id, `📍 Mencari lokasi untuk keyword: *${keyword}*...`, {parse_mode: 'Markdown'});
            db.all("SELECT * FROM map_nodes WHERE LOWER(name) LIKE ? OR LOWER(pppoe_id) LIKE ? OR LOWER(sn_modem) LIKE ?", [`%${keyword}%`, `%${keyword}%`, `%${keyword}%`], (err, rows) => {
                if (err) return botInstance.sendMessage(msg.chat.id, "❌ Error database.");
                if (!rows || rows.length === 0) return botInstance.sendMessage(msg.chat.id, "⚠️ Tidak ditemukan data lokasi dengan kata kunci tersebut di Peta.");
                let resultMsg = `🗺️ **Hasil Pencarian Lokasi (${rows.length} Ditemukan):**\n\n`;
                rows.forEach((r, idx) => {
                    const mapLink = `https://www.google.com/maps?q=${r.lat},${r.lng}`;
                    const typeLabel = r.type === 'odp' ? '🗄️ ODP' : '🏠 Pelanggan';
                    resultMsg += `${idx + 1}. **${r.name}** (${typeLabel})\n`;
                    if (r.pppoe_id) resultMsg += `   ┣ 👤 ID PPPoE: \`${r.pppoe_id}\`\n`;
                    if (r.sn_modem) resultMsg += `   ┣ ⚙️ SN Modem: \`${r.sn_modem}\`\n`;
                    resultMsg += `   ┗ 📍 [Buka di Google Maps](${mapLink})\n\n`;
                });
                const chunks = resultMsg.match(/[\s\S]{1,4000}/g) || [];
                chunks.forEach(c => botInstance.sendMessage(msg.chat.id, c, {parse_mode: 'Markdown', disable_web_page_preview: true}));
            });
        });

        const sendMainMenu = async (chatId, auth) => {
            const menuText = `🤖 **OLT MANAGEMENT BOT**\n\nSelamat datang, **${auth.name}** (${auth.role}).\nSilakan pilih menu di bawah ini:\n\n💡 *Gunakan \`/cari [nama]\` untuk cek status, atau \`/ceklokasi [nama]\` untuk cek Peta.*`;
            const menuOptions = { 
                parse_mode: 'Markdown', 
                reply_markup: { 
                    inline_keyboard: [ 
                        [ { text: "⚙️ Registrasi ONU Baru", callback_data: "MENU_REGISTER" } ], 
                        [ { text: "🔍 Scan ONU Uncfg", callback_data: "MENU_UNCFG" }, { text: "📊 Laporan Data", callback_data: "MENU_LAPORAN" } ], 
                        [ { text: "🔄 Cek CPU OLT", callback_data: "MENU_CEK" }, { text: "🔌 PPPoE Offline", callback_data: "MENU_PPPOE_OFFLINE" } ],
                        [ { text: "🆔 Cek ID Saya", callback_data: "MENU_MYID" } ]
                    ] 
                } 
            };
            botInstance.sendMessage(chatId, menuText, menuOptions);
        };

        botInstance.onText(/^\/(start|menu)(?:@\w+)?/i, async (msg) => {
            const auth = await checkAuth(msg.from.id);
            const s = await getAllSettings();
            const isGroup = s.tg_group_id && msg.chat.id.toString() === s.tg_group_id;

            if (!auth.allowed && !isGroup) {
                return botInstance.sendMessage(msg.chat.id, `⛔ ID Anda: \`${msg.from.id}\` belum terdaftar.`, {parse_mode:'Markdown'});
            }
            
            const displayAuth = auth.allowed ? auth : { role: 'Anggota Grup', name: msg.from.first_name };
            sendMainMenu(msg.chat.id, displayAuth);
        });

        botInstance.onText(/^\/uncfg(?:@\w+)?/i, (msg) => handleUncfg(msg.chat.id, msg.from.id));
        botInstance.onText(/^\/cek(?:@\w+)?/i, (msg) => handleCek(msg.chat.id, msg.from.id));
        botInstance.onText(/^\/myid(?:@\w+)?/i, (msg) => handleMyId(msg.chat.id, msg.from.id));
        botInstance.onText(/^\/pppoe_offline(?:@\w+)?/i, (msg) => handlePppoeOffline(msg.chat.id, msg.from.id));
        
        botInstance.onText(/^\/laporan(?:@\w+)?(?:\s+(.+))?/i, async (msg, match) => {
            const paramPon = match[1] ? match[1].trim() : null;
            if (paramPon) {
                const auth = await checkAuth(msg.from.id);
                if(!auth.allowed) return;
                sendLaporan(msg.chat.id, paramPon);
            } else {
                handleLaporanMenu(msg.chat.id, msg.from.id);
            }
        });

        // ==========================================
        // REGISTRASI INTERAKTIF
        // ==========================================
        const handleRegisterMenu = async (chatId, userId) => {
            botInstance.sendMessage(chatId, "🔍 **Memindai OLT untuk ONU Baru...**\n⏳ Mohon tunggu...", { parse_mode: 'Markdown' });
            try {
                const s = await getAllSettings();
                const res = await executeTelnet(s.olt_ip, s.olt_port, s.olt_user, s.olt_pass, ['show gpon onu uncfg']);
                if (!res.success) return botInstance.sendMessage(chatId, "❌ Gagal koneksi ke OLT.");

                const regex = /(?:gpon-onu_)?(\d+)\/(\d+)\/(\d+):(\d+)\s+([a-zA-Z0-9]+)/ig;
                let match; let uncfgList = [];
                while ((match = regex.exec(res.raw)) !== null) uncfgList.push({ rack: match[1], shelf: match[2], slot: match[3], index: match[4], sn: match[5] });

                if (uncfgList.length === 0) return botInstance.sendMessage(chatId, "✅ **Bersih!**\nTidak ada ONU baru (uncfg) yang terdeteksi.", { parse_mode: 'Markdown' });

                let inlineKeyboard = [];
                uncfgList.forEach(onu => {
                    const loc = `${onu.rack}/${onu.shelf}/${onu.slot}:${onu.index}`;
                    inlineKeyboard.push([{ text: `📍 Port ${loc}  ➔  SN: ${onu.sn}`, callback_data: `SEL_ONU|${onu.sn}|${loc}` }]);
                });
                inlineKeyboard.push([{ text: "❌ Batalkan", callback_data: "CONFIRM_NO" }]);

                userStates[userId] = { step: 'SELECTING_ONU', data: {} };
                botInstance.sendMessage(chatId, `📦 **Ditemukan ${uncfgList.length} ONU Belum Terdaftar!**\n👇 Klik pada ONU yang ingin Anda daftarkan:`, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: inlineKeyboard } });

            } catch (e) { botInstance.sendMessage(chatId, "Error: " + e.message); }
        };

        botInstance.onText(/^\/register(?:@\w+)?/i, async (msg) => {
            const auth = await checkAuth(msg.from.id);
            if (!auth.allowed) return;
            handleRegisterMenu(msg.chat.id, msg.from.id);
        });

        botInstance.onText(/^\/batal(?:@\w+)?/i, (msg) => {
            const userId = msg.from.id;
            if (userStates[userId]) {
                delete userStates[userId];
                botInstance.sendMessage(msg.chat.id, "❌ Proses registrasi dibatalkan.");
            }
        });

        // ==========================================
        // TANGKAP PESAN (TERMASUK LOKASI & FOTO)
        // ==========================================
        botInstance.on('message', async (msg) => {
            const chatId = msg.chat.id;
            const userId = msg.from.id;
            const text = msg.text;

            if (!userStates[userId]) return; 
            const state = userStates[userId];

            if (state.step === 'WAITING_LOCATION') {
                if (msg.location) {
                    state.data.lat = msg.location.latitude;
                    state.data.lng = msg.location.longitude;
                    botInstance.sendMessage(chatId, `✅ Lokasi berhasil disimpan: \`${state.data.lat}, ${state.data.lng}\``, {parse_mode: 'Markdown'});
                    askPhotoKTP(chatId, userId);
                    return;
                } else if (text && text.toLowerCase() === '/skip') {
                    botInstance.sendMessage(chatId, `⏭️ Menyimpan lokasi dilewati.`);
                    askPhotoKTP(chatId, userId);
                    return;
                } else {
                    botInstance.sendMessage(chatId, "⚠️ Tolong kirimkan **Lokasi (Attachment 📎 -> Location)** atau ketik `/skip`.", {parse_mode: 'Markdown'});
                    return;
                }
            }
            
            if (state.step.startsWith('WAITING_PHOTO_')) {
                if (msg.photo) {
                    const fileId = msg.photo[msg.photo.length - 1].file_id; 
                    botInstance.sendMessage(chatId, "⏳ Mengunduh & menyimpan foto...");
                    
                    try {
                        // Bikin nama folder aman berdasarkan nama pelanggan
                        const safeName = state.data.name.replace(/[^a-zA-Z0-9]/g, '_');
                        const targetDir = path.join(__dirname, 'uploads', safeName);
                        
                        // Buat folder khusus pelanggan ini jika belum ada
                        if (!fs.existsSync(targetDir)) {
                            fs.mkdirSync(targetDir, { recursive: true });
                        }

                        // Download file langsung ke dalam folder pelanggan tersebut
                        const filePath = await botInstance.downloadFile(fileId, targetDir);
                        const fileName = path.basename(filePath);
                        const relativePath = `uploads/${safeName}/${fileName}`; // Path untuk disimpan di DB

                        if (state.step === 'WAITING_PHOTO_KTP') {
                            state.data.photo_ktp = relativePath;
                            askPhotoFront(chatId, userId);
                        } else if (state.step === 'WAITING_PHOTO_FRONT') {
                            state.data.photo_front = relativePath;
                            askPhotoBack(chatId, userId);
                        } else if (state.step === 'WAITING_PHOTO_BACK') {
                            state.data.photo_back = relativePath;
                            askPhotoHouse(chatId, userId);
                        } else if (state.step === 'WAITING_PHOTO_HOUSE') {
                            state.data.photo_house = relativePath;
                            sendConfirmation(chatId, userId);
                        }
                    } catch (err) {
                        botInstance.sendMessage(chatId, "❌ Gagal menyimpan foto: " + err.message);
                    }
                    return;
                } else if (text && text.toLowerCase() === '/skip') {
                    if (state.step === 'WAITING_PHOTO_KTP') askPhotoFront(chatId, userId);
                    else if (state.step === 'WAITING_PHOTO_FRONT') askPhotoBack(chatId, userId);
                    else if (state.step === 'WAITING_PHOTO_BACK') askPhotoHouse(chatId, userId);
                    else if (state.step === 'WAITING_PHOTO_HOUSE') sendConfirmation(chatId, userId);
                    return;
                } else {
                    botInstance.sendMessage(chatId, "⚠️ Tolong kirimkan **Foto (Attachment 📎 -> Photo)** atau ketik `/skip`.", {parse_mode: 'Markdown'});
                    return;
                }
            }

            if (!text || text.startsWith('/')) return; 

            switch (state.step) {
                case 'WAITING_NAME':
                    state.data.name = text.trim();
                    state.step = 'WAITING_WA';
                    botInstance.sendMessage(chatId, `✅ Nama: *${state.data.name}*\n\n2️⃣ Masukkan **No WhatsApp** Pelanggan (Contoh: 628123...):\n*(Ketik /skip jika tidak ada)*`, { parse_mode: 'Markdown' });
                    break;
                    
                case 'WAITING_WA':
                    state.data.wa = text.toLowerCase() === '/skip' ? '' : text.trim();
                    state.data.spid = "1"; 
                    state.step = 'WAITING_VLAN';
                    botInstance.sendMessage(chatId, `✅ WA: *${state.data.wa || 'Dilewati'}*\n\n3️⃣ Masukkan angka **VLAN** (Contoh: 100):`, { parse_mode: 'Markdown' });
                    break;

                case 'WAITING_VLAN':
                    state.data.vlan = text.trim();
                    state.step = 'WAITING_TYPE';
                    const typeOptions = {
                        reply_markup: { inline_keyboard: [
                            [{ text: "ZTE-F609", callback_data: "TYPE_ZTE-F609" }, { text: "ZTE-F660", callback_data: "TYPE_ZTE-F660" }],
                            [{ text: "ZTE-F670L", callback_data: "TYPE_ZTE-F670L" }, { text: "Lainnya (Manual)", callback_data: "TYPE_MANUAL" }]
                        ]}
                    };
                    botInstance.sendMessage(chatId, `✅ VLAN: *${state.data.vlan}*\n\n4️⃣ Pilih **Tipe ONU/Modem**:`, typeOptions);
                    break;
                
                case 'WAITING_TYPE_MANUAL':
                    state.data.type = text.trim();
                    askMode(chatId, userId);
                    break;

                case 'WAITING_PPPOE_USER':
                    state.data.pppoeUser = text.trim();
                    state.step = 'WAITING_PPPOE_PASS';
                    botInstance.sendMessage(chatId, "🔐 Masukkan **Password PPPoE**:");
                    break;

                case 'WAITING_PPPOE_PASS':
                    state.data.pppoePass = text.trim();
                    botInstance.sendMessage(chatId, "⏳ Menarik data Profile dari Mikrotik...");
                    try {
                        const profilesData = await helpers.callMikrotikApi('GET', '/ppp/profile');
                        const profiles = Array.isArray(profilesData) ? profilesData.map(p => p.name) : [];
                        
                        if (profiles.length === 0) throw new Error("Kosong");

                        state.step = 'WAITING_PPPOE_PROFILE';
                        let inlineKeyboard = [];
                        let currentRow = [];
                        profiles.forEach((p) => {
                            currentRow.push({ text: p, callback_data: `MT_PROF|${p}` });
                            if (currentRow.length === 2) { 
                                inlineKeyboard.push(currentRow);
                                currentRow = [];
                            }
                        });
                        if (currentRow.length > 0) inlineKeyboard.push(currentRow);
                        inlineKeyboard.push([{ text: "✏️ Ketik Manual", callback_data: "MT_PROF_MANUAL" }]);

                        botInstance.sendMessage(chatId, "📋 Pilih **Profile PPPoE Mikrotik**:", { parse_mode: 'Markdown', reply_markup: { inline_keyboard: inlineKeyboard } });
                    } catch (err) {
                        botInstance.sendMessage(chatId, "⚠️ Mikrotik API error.\n\n✏️ Silakan **ketik manual** nama Profile PPPoE Mikrotik (contoh: `default`):", {parse_mode: 'Markdown'});
                        state.step = 'WAITING_PPPOE_PROFILE_MANUAL';
                    }
                    break;

                case 'WAITING_PPPOE_PROFILE_MANUAL':
                    state.data.pppoeProfile = text.trim();
                    askLocation(chatId, userId); 
                    break;
            }
        });

        // ==========================================
        // CALLBACK MENU DIRECT ROUTING
        // ==========================================
        botInstance.on('callback_query', async (query) => {
            const chatId = query.message.chat.id;
            const userId = query.from.id;
            const data = query.data;
            
            if (data === 'MENU_PPPOE_OFFLINE') { 
                handlePppoeOffline(chatId, userId);
                return botInstance.answerCallbackQuery(query.id); 
            }
            if (data === 'MENU_MYID') { 
                handleMyId(chatId, userId);
                return botInstance.answerCallbackQuery(query.id); 
            }

            const auth = await checkAuth(userId);
            if (!auth.allowed) {
                return botInstance.answerCallbackQuery(query.id, { text: "⛔ Akses Ditolak! Hanya teknisi terdaftar yang bisa menggunakan menu ini.", show_alert: true });
            }

            if (data === 'MENU_REGISTER') {
                handleRegisterMenu(chatId, userId);
                return botInstance.answerCallbackQuery(query.id);
            }
            if (data === 'MENU_UNCFG') { 
                handleUncfg(chatId, userId);
                return botInstance.answerCallbackQuery(query.id); 
            }
            if (data === 'MENU_LAPORAN') { 
                handleLaporanMenu(chatId, userId);
                return botInstance.answerCallbackQuery(query.id); 
            }
            if (data === 'MENU_CEK') { 
                handleCek(chatId, userId);
                return botInstance.answerCallbackQuery(query.id); 
            }
            
            if (data.startsWith('LAP_PON|')) {
                const pon = data.split('|')[1];
                sendLaporan(chatId, pon);
                return botInstance.answerCallbackQuery(query.id);
            }

            if (!userStates[userId] && (data.startsWith('SEL_ONU') || data.startsWith('TYPE_') || data.startsWith('MODE_') || data.startsWith('CONFIRM_') || data.startsWith('MT_PROF'))) {
                return botInstance.answerCallbackQuery(query.id, { text: "⚠️ Sesi sudah kadaluarsa.", show_alert: true });
            }

            const state = userStates[userId];

            if (data.startsWith('SEL_ONU|')) {
                const parts = data.split('|');
                state.data.sn = parts[1];
                state.data.loc = parts[2];
                state.step = 'WAITING_NAME';
                botInstance.editMessageText(`✅ Memilih ONU dengan SN: *${state.data.sn}* (Loc: ${state.data.loc})\n\n1️⃣ Silakan ketik **Nama Pelanggan**:`, { chat_id: chatId, message_id: query.message.message_id, parse_mode: 'Markdown' });
                return botInstance.answerCallbackQuery(query.id);
            }

            if (data.startsWith('TYPE_')) {
                const type = data.replace('TYPE_', '');
                if (type === 'MANUAL') {
                    state.step = 'WAITING_TYPE_MANUAL';
                    botInstance.editMessageText("Ketikkan Tipe Modem secara manual:", { chat_id: chatId, message_id: query.message.message_id });
                } else {
                    state.data.type = type;
                    botInstance.editMessageText(`✅ Tipe Modem dipilih: ${type}`, { chat_id: chatId, message_id: query.message.message_id });
                    askMode(chatId, userId);
                }
                return botInstance.answerCallbackQuery(query.id);
            }

            if (data.startsWith('MODE_')) {
                const mode = data.replace('MODE_', '');
                state.data.mode = mode;
                botInstance.editMessageText(`✅ Mode dipilih: ${mode}`, { chat_id: chatId, message_id: query.message.message_id });
                if (mode === 'PPPoE') {
                    state.step = 'WAITING_PPPOE_USER';
                    botInstance.sendMessage(chatId, "👤 Masukkan **Username PPPoE**:");
                } else {
                    askLocation(chatId, userId); 
                }
                return botInstance.answerCallbackQuery(query.id);
            }

            if (data.startsWith('MT_PROF|')) {
                const prof = data.split('|')[1];
                state.data.pppoeProfile = prof;
                botInstance.editMessageText(`✅ Profile PPPoE dipilih: ${prof}`, { chat_id: chatId, message_id: query.message.message_id });
                askLocation(chatId, userId); 
                return botInstance.answerCallbackQuery(query.id);
            }

            if (data === 'MT_PROF_MANUAL') {
                state.step = 'WAITING_PPPOE_PROFILE_MANUAL';
                botInstance.editMessageText("✏️ Silakan **ketik manual** nama Profile PPPoE Mikrotik (contoh: `default`):", { chat_id: chatId, message_id: query.message.message_id, parse_mode: 'Markdown' });
                return botInstance.answerCallbackQuery(query.id);
            }

            if (data === 'CONFIRM_YES') {
                botInstance.editMessageText("⏳ Mengirim konfigurasi ke OLT...", { chat_id: chatId, message_id: query.message.message_id });
                await executeInteractiveRegistration(chatId, userId, state.data);
                delete userStates[userId];
                return botInstance.answerCallbackQuery(query.id);
            } 
            
            if (data === 'CONFIRM_NO') {
                delete userStates[userId];
                botInstance.editMessageText("❌ Operasi dibatalkan.", { chat_id: chatId, message_id: query.message.message_id });
                return botInstance.answerCallbackQuery(query.id);
            }
        });

        // HELPER FLOW FOTO
        const askMode = (chatId, userId) => {
            userStates[userId].step = 'WAITING_MODE';
            const modeOptions = { reply_markup: { inline_keyboard: [ [{ text: "🌐 Mode PPPoE", callback_data: "MODE_PPPoE" }], [{ text: "🌉 Mode Bridge", callback_data: "MODE_Bridge" }] ] } };
            botInstance.sendMessage(chatId, "5️⃣ Pilih **Mode Layanan**:", modeOptions);
        };

        const askLocation = (chatId, userId) => {
            userStates[userId].step = 'WAITING_LOCATION';
            botInstance.sendMessage(chatId, "📍 **(Opsional) Tambahkan Titik Lokasi Peta**\n\nKirimkan *Location* (Gunakan tombol 📎 **Attachment -> Location**), atau ketik `/skip`.", {parse_mode: 'Markdown'});
        };

        // URUTAN 4 FOTO
        const askPhotoKTP = (chatId, userId) => {
            userStates[userId].step = 'WAITING_PHOTO_KTP';
            botInstance.sendMessage(chatId, "📸 **1/4: Kirimkan Foto KTP Pelanggan**\n(Atau ketik `/skip` jika tidak ada)", {parse_mode: 'Markdown'});
        };

        const askPhotoFront = (chatId, userId) => {
            userStates[userId].step = 'WAITING_PHOTO_FRONT';
            botInstance.sendMessage(chatId, "📸 **2/4: Kirimkan Foto Modem Tampak Depan**\n(Atau ketik `/skip` jika tidak ada)", {parse_mode: 'Markdown'});
        };

        const askPhotoBack = (chatId, userId) => {
            userStates[userId].step = 'WAITING_PHOTO_BACK';
            botInstance.sendMessage(chatId, "📸 **3/4: Kirimkan Foto Modem Tampak Belakang** (SN Terlihat jelas)\n(Atau ketik `/skip` jika tidak ada)", {parse_mode: 'Markdown'});
        };

        const askPhotoHouse = (chatId, userId) => {
            userStates[userId].step = 'WAITING_PHOTO_HOUSE';
            botInstance.sendMessage(chatId, "📸 **4/4: Kirimkan Foto Rumah Pelanggan**\n(Atau ketik `/skip` jika tidak ada)", {parse_mode: 'Markdown'});
        };

        const sendConfirmation = (chatId, userId) => {
            const data = userStates[userId].data;
            userStates[userId].step = 'WAITING_CONFIRM';
            let msg = `📄 **KONFIRMASI REGISTRASI OLT**\n\n• **SN Modem**: \`${data.sn}\`\n• **Nama Cust**: ${data.name}\n• **No WA**: ${data.wa || '-'}\n• **VLAN ID**: ${data.vlan}\n• **Tipe ONU**: ${data.type}\n• **Mode**: ${data.mode}\n`;
            
            if (data.mode === 'PPPoE') {
                msg += `• **User PPPoE**: ${data.pppoeUser}\n• **Pass PPPoE**: ${data.pppoePass}\n• **Mikrotik Prof**: ${data.pppoeProfile || 'default'}\n`;
            }
            if (data.lat && data.lng) {
                msg += `• **Koordinat GPS**: \`${data.lat}, ${data.lng}\`\n`;
            } else {
                msg += `• **Koordinat GPS**: (Dilewati)\n`;
            }
            
            let photoCount = 0;
            if (data.photo_ktp) photoCount++;
            if (data.photo_front) photoCount++;
            if (data.photo_back) photoCount++;
            if (data.photo_house) photoCount++;
            msg += `• **Dokumentasi Foto**: ${photoCount} Foto Tersimpan di Server\n`;

            const confirmOptions = { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [ [{ text: "✅ PROSES SEKARANG", callback_data: "CONFIRM_YES" }], [{ text: "❌ BATALKAN", callback_data: "CONFIRM_NO" }] ] } };
            botInstance.sendMessage(chatId, msg + `\n⚠️ *Periksa kembali data di atas. Sudah benar?*`, confirmOptions);
        };

        const executeInteractiveRegistration = async (chatId, userId, data) => {
            try {
                const s = await getAllSettings();
                const scanRes = await executeTelnet(s.olt_ip, s.olt_port, s.olt_user, s.olt_pass, ['show gpon onu uncfg']);
                const regex = new RegExp(`(?:gpon-onu_)?(\\d+)\\/(\\d+)\\/(\\d+):(\\d+)\\s+${data.sn}`, "i");
                const locMatch = scanRes.raw.match(regex);
                if (!locMatch) return botInstance.sendMessage(chatId, `❌ Gagal: SN ${data.sn} tidak ada di daftar uncfg.`);
                
                const [_, rack, shelf, slot, onuIndex] = locMatch;
                const interfaceID = `gpon-olt_${rack}/${shelf}/${slot}`;
                const onuID = `gpon-onu_${rack}/${shelf}/${slot}:${onuIndex}`;
                
                let g = `configure terminal\ninterface ${interfaceID}\nonu ${onuIndex} type ${data.type} sn ${data.sn}\nexit\n!DELAY 2000\ninterface ${onuID}\nname "${data.name}"\ndescription "${data.name}"\ntcont 1 name T1 profile default\ngemport 1 name G1 tcont 1\ngemport 1 traffic-limit upstream default downstream default\nservice-port 1 vport 1 user-vlan ${data.vlan} vlan ${data.vlan}\nexit\npon-onu-mng ${onuID}\nservice 1 gemport 1 vlan ${data.vlan}\nvlan port veip_1 mode trunk\n`;
                if (data.mode === 'PPPoE' && data.pppoeUser && data.pppoePass) g += `wan-ip 1 mode pppoe username ${data.pppoeUser} password ${data.pppoePass} vlan-profile ${data.vlan} host 1\n`;
                g += `exit\nwrite\n`;

                const provRes = await executeTelnet(s.olt_ip, s.olt_port, s.olt_user, s.olt_pass, g.split('\n'));
                if (provRes.success) {
                      let mtMsg = "";
                      
                      if (data.mode === 'PPPoE' && data.pppoeUser && data.pppoePass) {
                          try {
                              await helpers.callMikrotikApi('PUT', '/ppp/secret', {
                                  name: data.pppoeUser,
                                  password: data.pppoePass,
                                  profile: data.pppoeProfile || 'default',
                                  service: 'pppoe',
                                  comment: `Auto-Create Bot: ${data.name} (${data.sn})`
                              });
                              mtMsg = "\n✅ **Mikrotik:** Secret PPPoE berhasil dibuat!";
                          } catch (e) {
                              mtMsg = `\n⚠️ **Mikrotik Gagal:** ${e.message}`;
                          }
                      }

                      if (provRes.raw.includes('%Error') || provRes.raw.includes('Code:')) botInstance.sendMessage(chatId, "⚠️ **OLT Peringatan:**\n" + provRes.raw.split('\n').filter(l => l.includes('%') || l.includes('Code:')).join('\n'));
                      
                      const stmt = db.prepare("INSERT INTO history (timestamp, sn, name, interface, status) VALUES (?, ?, ?, ?, ?)");
                      stmt.run(new Date().toLocaleString('id-ID'), data.sn, data.name, `${rack}/${shelf}/${slot}:${onuIndex}`, 'Success' + (mtMsg.includes('✅') ? ' [MT: OK]' : ''));
                      stmt.finalize();

                      if (data.lat && data.lng) {
                          const stmtMap = db.prepare("INSERT OR REPLACE INTO map_nodes (id, type, name, lat, lng, parent_id, detail, wa_number, pppoe_id, sn_modem) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
                          stmtMap.run(`ONT-${Date.now()}`, 'ont', data.name, parseFloat(data.lat), parseFloat(data.lng), null, 'Auto-Provisioning Bot', data.wa || '', data.pppoeUser || '', data.sn);
                          stmtMap.finalize();
                          mtMsg += `\n📍 **Maps:** Titik pelanggan ditambahkan di Peta!`;
                      }

                      // PENAMBAHAN photo_ktp DI DATABASE INSERT
                      const stmtOnu = db.prepare(`INSERT OR REPLACE INTO onus (uniqueId, rack, shelf, slot, port, onuIndex, sn, adminState, phaseState, rxPower, wanInfo, vlan, last_updated, name, wa_number, pppoe_user, photo_front, photo_back, photo_house, photo_ktp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
                      stmtOnu.run(`${rack}-${shelf}-${slot}-${onuIndex}`, rack, shelf, slot, slot, onuIndex, data.sn, 'working', 'working', 'N/A', 'N/A', data.vlan || '', new Date().toLocaleString('id-ID'), data.name, data.wa || '', data.pppoeUser || '', data.photo_front || '', data.photo_back || '', data.photo_house || '', data.photo_ktp || '');
                      stmtOnu.finalize();
                      
                      botInstance.sendMessage(chatId, `🎉 **REGISTRASI BERHASIL!**\n\nPelanggan: **${data.name}**\nLokasi Port: \`${rack}/${shelf}/${slot}:${onuIndex}\`${mtMsg}`, {parse_mode: 'Markdown'});
                } else {
                      botInstance.sendMessage(chatId, "❌ Gagal Eksekusi perintah di OLT.");
                }
            } catch (e) { botInstance.sendMessage(chatId, "System Error: " + e.message); }
        };

    } catch (e) { console.error("[BOT ERR] Bot Start Error:", e.message); }
};

module.exports = startTelegramBot;