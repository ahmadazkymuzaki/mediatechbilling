const AgentWhatsAppCommands = require('./agentWhatsAppCommands');
const billingManager = require('./billing');
const geminiAi = require('../services/geminiAi');
const troubleReport = require('./troubleReport');
const aiDiagnosis = require('../services/aiDiagnosis');
const aiDeviceActions = require('../services/aiDeviceActions');
const { getSetting } = require('./settingsManager');
const { getAiChatSignature, appendAiChatSignature } = require('../utils/aiChatSignature');

const GUEST_FORWARD_COOLDOWN_MS = 30 * 60 * 1000;
const guestForwardCooldown = new Map(); // senderKey -> timestamp
const ADMIN_HANDOFF_MARKER = /\s*\[\[\s*TERUSKAN-ADMIN\s*\]\]\s*/gi;

function extractGuestHandoff(reply) {
    const raw = String(reply || '');
    const wantsHandoff = /\[\[\s*TERUSKAN-ADMIN\s*\]\]/i.test(raw);
    const cleanText = raw.replace(ADMIN_HANDOFF_MARKER, '\n').trim();
    return { text: cleanText, wantsHandoff };
}

class AgentWhatsAppIntegration {
    constructor(whatsappGateway) {
        this.commands = new AgentWhatsAppCommands();
        this.whatsappGateway = whatsappGateway;
        this.aiLimiter = aiDiagnosis.createLimiter();
    }

    // Initialize WhatsApp integration
    initialize() {
        console.log('🤖 Initializing Agent WhatsApp Commands...');
        
        try {
            // Check if whatsappGateway has the required methods
            if (!this.whatsappGateway || typeof this.whatsappGateway.connectToWhatsApp !== 'function') {
                console.log('⚠️ WhatsApp gateway not properly initialized, using mock mode');
                return;
            }
            
            // Get the socket instance from whatsapp gateway
            const sock = this.whatsappGateway.getSock ? this.whatsappGateway.getSock() : null;
            
            if (!sock || !sock.ev) {
                console.log('⚠️ WhatsApp socket not available, using mock mode');
                return;
            }
            
            // Don't register our own event listener - let main handler call us
            console.log('🤖 Agent WhatsApp Integration ready (no direct event listener)');

            console.log('✅ Agent WhatsApp Commands initialized successfully');
        } catch (error) {
            console.error('❌ Error initializing Agent WhatsApp Commands:', error);
        }
    }

    // Method to be called from main handler
    async handleIncomingMessage(message, from, text, resolvedPhoneNumber = null) {
        try {
            const settings = await billingManager.getWebSettings();
            console.log(`📱 [AGENT] Received message from ${from}: ${text}`);
            
            // Check if this is an admin command first (gunakan resolvedPhoneNumber bila @lid sudah terpetakan)
            const { getSetting } = require('./settingsManager');
            const normPhone = (val) => {
                const digits = String(val || '').split('@')[0].split(':')[0].replace(/\D/g, '');
                if (!digits) return '';
                if (digits.startsWith('0')) return '62' + digits.slice(1);
                if (digits.startsWith('8')) return '62' + digits;
                return digits;
            };
            const adminNumbers = [];
            const adminsArr = getSetting('admins', []);
            if (Array.isArray(adminsArr)) {
                adminsArr.forEach((a) => {
                    const n = normPhone(a);
                    if (n) adminNumbers.push(n);
                });
            }
            let i = 0;
            while (true) {
                const adminNum = getSetting(`admins.${i}`);
                if (!adminNum) break;
                const n = normPhone(adminNum);
                if (n && !adminNumbers.includes(n)) adminNumbers.push(n);
                i++;
            }

            const senderNumber = normPhone(resolvedPhoneNumber || from);
            const isAdmin = Boolean(senderNumber && adminNumbers.includes(senderNumber));
            
            console.log(`📱 [AGENT] DEBUG: senderNumber=${senderNumber}, isAdmin=${isAdmin}, adminNumbers=${JSON.stringify(adminNumbers)}, text=${text}`);
            
            // If admin, skip agent handler completely
            if (isAdmin) {
                console.log(`📱 [AGENT] Admin detected, skipping agent handler for ALL commands: ${text}`);
                return false; // Let main handler process it
            }
            
            // Handle agent commands
            // Extract phone number from WhatsApp JID
            let phoneNumber = resolvedPhoneNumber;
            
            if (!phoneNumber) {
                phoneNumber = from.split('@')[0];
                
                // Normalisasi nomor HP
                if (phoneNumber.startsWith('0')) {
                    phoneNumber = '62' + phoneNumber.slice(1);
                } else if (!phoneNumber.startsWith('62')) {
                    phoneNumber = '62' + phoneNumber;
                }
            } else {
                // Ensure resolvedPhoneNumber is normalized (removed non-digits, etc)
                phoneNumber = phoneNumber.replace(/\D/g, '');
                if (phoneNumber.startsWith('0')) {
                    phoneNumber = '62' + phoneNumber.slice(1);
                } else if (!phoneNumber.startsWith('62')) {
                    phoneNumber = '62' + phoneNumber;
                }
            }
            
            const response = await this.commands.handleMessage(phoneNumber, text);
            
            // Only mark as processed if a response was actually sent
            if (response !== null) {
                // Mark message as processed to prevent main handler from processing it
                message._agentProcessed = true;
                console.log(`📤 [AGENT] DEBUG: Response from commands: ${response}, type: ${typeof response}`);
                return true; // Message processed by agent handler
            } 

            // --- Gemini AI Integration ---
            console.log(`🤖 [GEMINI] No command matched, using Gemini AI for ${phoneNumber}`);
            
            // 1. Get customer data
            let customer = await billingManager.getCustomerByPhone(phoneNumber);
            if (!customer && phoneNumber.startsWith('62')) {
                customer = await billingManager.getCustomerByPhone('0' + phoneNumber.slice(2));
            }

            // 2. Fallback check by LID if number lookup fails
            if (!customer && message.key && message.key.remoteJid) {
                const jid = message.key.remoteJid;
                // Some gateway use LID if phone is hidden
                if (jid.includes('@lid')) {
                    customer = await billingManager.getCustomerByWhatsAppLid(jid.split('@')[0]);
                }
            }

            // Security: Do NOT look up customers or auto-bind whatsapp_lid based on unauthenticated message text
            // Unknown/unlinked senders must contact admin to verify and bind their phone/LID manually.

            // 3. Log user message to chatbot_logs (sensor password WiFi bila pelanggan mengetik sandi baru)
            const logPhoneKey = senderNumber || phoneNumber || (customer ? customer.phone : null) || from;
            if (customer || logPhoneKey) {
                await billingManager.logChatbotMessage(
                    customer ? customer.id : null,
                    logPhoneKey,
                    'user',
                    aiDeviceActions.redactWifiPasswordInLog(text)
                ).catch(err => console.error(`❌ [LOG] Failed to log user chat: ${err.message}`));
            }

            // 4. Gatekeeper: Check for Human Takeover (bot_status)
            if (customer && customer.bot_status === 0) {
                console.log(`👤 [TAKEOVER] Bot is disabled for ${customer.name}. Skipping AI response.`);
                message._agentProcessed = true; // Mark as handled so bot doesn't reply
                return true; 
            }

            // Pembatas: satu pengirim paling banyak 8 balasan AI per 10 menit; selebihnya tidak dibalas
            if (!this.aiLimiter(senderNumber || phoneNumber).allowed) {
                console.log(`🤖 [AI] Batas balasan tercapai untuk ${senderNumber || phoneNumber}, pesan tidak dibalas`);
                message._agentProcessed = true;
                return true;
            }

            // 4b. Cek apakah pelanggan sedang membalas konfirmasi ("YA" / "BATAL") untuk Ganti WiFi atau Reboot Non-Urgent
            if (customer) {
                const pendingRes = await aiDeviceActions.handlePendingConfirmation({ customer, text });
                if (pendingRes && pendingRes.handled && pendingRes.reply) {
                    await billingManager.logChatbotMessage(
                        customer.id,
                        logPhoneKey,
                        'bot',
                        pendingRes.reply
                    ).catch(err => console.error(`❌ [LOG] Failed to log bot confirmation response: ${err.message}`));

                    await this.sendMessage(from, appendAiChatSignature(pendingRes.reply), {
                        includeHeader: false,
                        includeFooter: false,
                        kind: 'ai_cs_reply'
                    });
                    message._agentProcessed = true;
                    return true;
                }
            }

            // If customer found, enrich with additional data for AI context
            if (customer) {
                // Fetch recent invoices
                try {
                    const invoices = await billingManager.getInvoicesByCustomer(customer.id);
                    const { getQuickPayDirectLink } = require('./message-templates');
                    customer.recent_invoices = invoices ? invoices.slice(0, 5).map(inv => ({
                        number: inv.invoice_number,
                        amount: inv.amount,
                        status: inv.status,
                        due_date: inv.due_date,
                        type: inv.invoice_type,
                        // tagihan belum lunas bisa dibayar online lewat QuickPay (tanpa login)
                        payment_link: ['paid', 'cancelled'].includes(String(inv.status).toLowerCase()) ? undefined : getQuickPayDirectLink(inv.invoice_number)
                    })) : [];
                } catch (invErr) {
                    console.error(`❌ [GEMINI] Failed to fetch invoices: ${invErr.message}`);
                    customer.recent_invoices = [];
                }

                // Fetch trouble reports
                try {
                    // Use getTroubleReportsByPhone as it exists in troubleReport.js
                    const reports = troubleReport.getTroubleReportsByPhone(customer.phone);
                    customer.active_trouble_reports = reports ? reports.slice(0, 3).map(rep => ({
                        id: rep.id,
                        status: rep.status,
                        category: rep.category,
                        description: rep.description,
                        created_at: rep.createdAt
                    })) : [];
                } catch (repErr) {
                    console.error(`❌ [GEMINI] Failed to fetch trouble reports: ${repErr.message}`);
                    customer.active_trouble_reports = [];
                }

                // Fetch payment settings
                customer.payment_info = {
                    bank_name: getSetting('payment_bank_name', 'N/A'),
                    account_number: getSetting('payment_account_number', 'N/A'),
                    account_holder: getSetting('payment_account_holder', 'N/A'),
                    cash_address: getSetting('payment_cash_address', 'N/A'),
                    invoice_notes: getSetting('invoice_notes', '')
                };
            }

            // Info portal untuk ganti WiFi (aman: hanya alamat dan status fitur)
            let portalWifi = false;
            try {
                const acs = require('../services/acslite/config').getConfig();
                portalWifi = !!(acs.enabled && !acs.problem && acs.customerControl);
                const nocCfg = require('../services/nocAiConfig').get();
                if (nocCfg.enabled && !nocCfg.actions.wifi_portal_guide) portalWifi = false; // admin mematikan panduan portal
            } catch (_) { /* tanpa ACSLite: fitur dianggap tidak aktif */ }
            const baseUrl = String(getSetting('app_base_url', '') || '').replace(/\/$/, '');
            const portalUrl = baseUrl ? `${baseUrl}/customer/login` : '/customer/login';
            const registerUrl = baseUrl ? `${baseUrl}/register` : '';

            // Diagnosis (tagihan, status PPPoE di MikroTik, redaman ACS, gangguan jaringan) dan riwayat chat (termasuk konteks pesan Admin dari WA HP/Web)
            let diagnosis = null;
            let history = [];
            let adminContext = null;
            try {
                if (customer) {
                    const rawLogs = await billingManager.getChatbotLogs(customer.id, 16);
                    const conv = typeof aiDiagnosis.buildConversationContext === 'function'
                        ? aiDiagnosis.buildConversationContext(rawLogs, text)
                        : { messages: aiDiagnosis.buildHistory(rawLogs, text), lastAdminMessage: null };
                    history = conv.messages;
                    adminContext = conv.lastAdminMessage;
                    diagnosis = await aiDiagnosis.diagnose(customer, text, history);
                    // pengawas pemulihan + log keputusan NOC; tidak pernah menghambat balasan
                    require('../services/aiNocActions').record({ customer, diagnosis, text }).catch((e) => console.error(`❌ [AI-NOC] ${e.message}`));
                } else {
                    if (typeof billingManager.getChatbotLogsByPhone === 'function') {
                        const rawGuestLogs = await billingManager.getChatbotLogsByPhone(logPhoneKey, 16).catch(() => []);
                        const conv = typeof aiDiagnosis.buildConversationContext === 'function'
                            ? aiDiagnosis.buildConversationContext(rawGuestLogs, text)
                            : { messages: aiDiagnosis.buildHistory(rawGuestLogs, text), lastAdminMessage: null };
                        history = conv.messages;
                        adminContext = conv.lastAdminMessage;
                    }
                    const notice = aiDiagnosis.fastUpstreamNotice ? aiDiagnosis.fastUpstreamNotice() : aiDiagnosis.upstreamNotice();
                    if (notice.aktif) diagnosis = { gangguan_jaringan: notice, ...aiDiagnosis.conclude({ customer: { status: 'active' }, upstream: notice }) };
                }
            } catch (diagErr) {
                console.error(`❌ [AI-DIAG] ${diagErr.message}`);
            }

            // 3. Prepare data for Gemini (RAG) — termasuk konteks publik & status percakapan untuk nomor belum terdaftar
            let customerContext = null;
            if (customer) {
                customerContext = {
                    terdaftar: true,
                    id: customer.id,
                    name: customer.name,
                    username: customer.username,
                    package: customer.package_name,
                    status: customer.status,
                    payment_status: ({ overdue: 'Belum dibayar dan lewat jatuh tempo', unpaid: 'Belum dibayar', paid: 'Lunas', no_invoice: 'Belum ada tagihan' })[customer.payment_status] || 'Tidak diketahui',
                    is_online: customer.is_online ? "Online" : "Offline",
                    last_seen: customer.last_seen,
                    address: customer.address,
                    portal_pelanggan: portalUrl,
                    ganti_wifi_via_portal: portalWifi,
                    recent_invoices: customer.recent_invoices || [],
                    active_trouble_reports: customer.active_trouble_reports || [],
                    payment_info: customer.payment_info || {}
                };
            } else {
                let publicPackages = [];
                try {
                    if (typeof billingManager.getPublicPackages === 'function') {
                        const pkgs = await billingManager.getPublicPackages();
                        publicPackages = (Array.isArray(pkgs) ? pkgs : []).slice(0, 10).map((p) => ({
                            nama: p.name,
                            kecepatan: p.speed || '',
                            harga_bulanan: `Rp ${Math.round(Number(p.price) || 0).toLocaleString('id-ID')}`,
                            keterangan: p.description || undefined
                        }));
                    }
                } catch (_) {}

                const askedIdentityBefore = history.some(
                    (h) => h.role === 'assistant' && /(id\s*pelanggan|nama\s*(akun|lengkap|pemilik|terdaftar)|atas\s*nama\s*siapa|belum\s*terdaftar|belum\s*tercatat)/i.test(String(h.content || ''))
                );

                customerContext = {
                    terdaftar: false,
                    status_pengirim: 'Nomor WhatsApp ini belum terdaftar di database pelanggan (bisa calon pelanggan baru atau pelanggan lama yang chat memakai nomor HP lain).',
                    sudah_tanya_identitas_di_chat_sebelumnya: askedIdentityBefore,
                    link_pendaftaran_baru: registerUrl || undefined,
                    daftar_paket_publik: publicPackages.length ? publicPackages : undefined
                };
            }

            // 5. Generate response (dengan fallback deterministik NOC bila seluruh API LLM timeout saat Metro failover/down)
            let aiResponse = await geminiAi.generateCsResponse(customerContext, text, settings.ai_sop_prompt, { diagnosis, history, adminContext });
            if (!aiResponse && diagnosis && typeof aiDiagnosis.buildDeterministicFallbackReply === 'function') {
                aiResponse = aiDiagnosis.buildDeterministicFallbackReply(customer || null, diagnosis);
                if (aiResponse) {
                    console.warn(`🛟 [AI-FALLBACK] Semua model LLM tidak merespons, mengirim balasan deterministik NOC untuk ${senderNumber}`);
                }
            }

            // 6. Log bot response and send
            let finalReply = aiResponse;
            let wantsGuestHandoff = false;
            if (aiResponse) {
                const handoff = extractGuestHandoff(aiResponse);
                wantsGuestHandoff = handoff.wantsHandoff;
                // Eksekusi/konfirmasi aksi perangkat ([[WIFI-SET:...]] via ACS Lite & [[REBOOT-ONU]]/[[REBOOT-URGENT]] via OLT)
                const devOut = await aiDeviceActions.processAiReply({
                    reply: handoff.text,
                    customer,
                    diagnosis,
                    lastMessage: text
                });
                if (devOut.actionExecuted) {
                    finalReply = extractGuestHandoff(devOut.text).text;
                    console.log(`⚙️ [AI-DEVICE] Aksi perangkat '${devOut.actionExecuted}' diproses untuk pelanggan #${customer ? customer.id : '-'}`);
                } else {
                    // penanda [[TIKET]] dari AI: tiket dibuat hanya bila syarat pasti terpenuhi; penanda tidak pernah sampai ke pelanggan
                    const out = require('../services/aiEscalation').finalize({ reply: devOut.text, customer, diagnosis, history, lastMessage: text, portalWifi });
                    finalReply = extractGuestHandoff(out.text || devOut.text).text;
                    if (out.ticket) console.log(`🎫 [AI-TIKET] Tiket ${out.ticket.id} dibuat untuk ${customer.name}`);
                }
            }
            if (finalReply) {
                await billingManager.logChatbotMessage(
                    customer ? customer.id : null,
                    logPhoneKey,
                    'bot',
                    finalReply
                ).catch(err => console.error(`❌ [LOG] Failed to log bot response: ${err.message}`));

                const outboundReply = appendAiChatSignature(finalReply);
                await this.sendMessage(from, outboundReply, {
                    includeHeader: false,
                    includeFooter: false,
                    kind: 'ai_cs_reply'
                });

                if (wantsGuestHandoff) {
                    this.forwardGuestToAdmins({
                        customer,
                        adminContext,
                        senderKey: logPhoneKey,
                        senderNumber: senderNumber || phoneNumber,
                        text,
                        history,
                        adminNumbers
                    }).catch((e) => {
                        console.warn(`⚠️ [AI-HANDOFF] Gagal meneruskan ke admin: ${e.message}`);
                    });
                }

                message._agentProcessed = true;
                return true;
            }

            // Semua model AI gagal: pelanggan tidak dibalas (bukan pesan error), dan handler utama tidak ikut membalas
            console.warn(`🤖 [AI] Tidak ada balasan untuk ${senderNumber}: semua model AI gagal`);
            message._agentProcessed = true;
            return true;
        } catch (error) {
            console.error('Error processing agent WhatsApp message:', error);
            return false;
        }
    }

    async forwardGuestToAdmins({ customer = null, adminContext = null, senderKey, senderNumber, text, history = [], adminNumbers = [] }) {
        const key = String((customer && `cust:${customer.id}`) || senderKey || senderNumber || '').trim();
        if (!key) return false;
        const now = Date.now();
        const lastAt = guestForwardCooldown.get(key) || 0;
        if (now - lastAt < GUEST_FORWARD_COOLDOWN_MS) return false;

        const targets = Array.from(new Set((adminNumbers || []).map((n) => String(n || '').replace(/\D/g, '')).filter((d) => d.length >= 8)));
        if (!targets.length) return false;

        guestForwardCooldown.set(key, now);
        if (guestForwardCooldown.size > 1000) {
            for (const [k, ts] of guestForwardCooldown) {
                if (now - ts > GUEST_FORWARD_COOLDOWN_MS) guestForwardCooldown.delete(k);
            }
        }

        const cleanDigits = String(senderNumber || (customer && customer.phone) || '').replace(/\D/g, '');
        const waLink = cleanDigits.length >= 8 ? ` (wa.me/${cleanDigits})` : '';
        const prevUsers = (history || [])
            .filter((h) => h.role === 'user' && h.content && !String(h.content).startsWith('[Konteks Sistem:'))
            .slice(-2)
            .map((h) => String(h.content).replace(/\s+/g, ' ').slice(0, 160));
        const headerTitle = customer
            ? `📩 *TINDAK LANJUT CS — ${customer.name}*`
            : '🆕 *TINDAK LANJUT CS (NOMOR BELUM TERDAFTAR)*';
        const lines = [
            headerTitle,
            '',
            customer ? `• *Pelanggan:* ${customer.name} (${customer.username || `#${customer.id}`})` : null,
            `• *Nomor WA:* ${cleanDigits ? `+${cleanDigits}` : key}${waLink}`,
            adminContext && adminContext.text ? `• *Konteks Chat Admin (${adminContext.agoLabel}):* "${String(adminContext.text).replace(/\s+/g, ' ').slice(0, 180)}"` : null,
            prevUsers.length ? `• *Chat Sebelumnya:* "${prevUsers.join(' | ')}"` : null,
            `• *Balasan Pelanggan:* "${String(text || '').replace(/\s+/g, ' ').slice(0, 300)}"`,
            '',
            '_Asisten AI CS telah merespons pelanggan dan meneruskan poin ini agar dapat ditindaklanjuti oleh Admin._'
        ].filter(Boolean);
        const summary = lines.join('\n');

        let sent = 0;
        for (const adminPhone of targets) {
            const ok = await this.sendMessage(`${adminPhone}@s.whatsapp.net`, summary, {
                includeHeader: false,
                includeFooter: false,
                kind: 'ai_guest_handoff'
            });
            if (ok) sent += 1;
        }
        return sent > 0;
    }

    // Send message via WhatsApp gateway (prioritaskan persistent outbound queue agar tidak hilang saat failover WAN)
    async sendMessage(to, message, options = {}) {
        try {
            const messageText = typeof message === 'string' ? message : String(message);
            const includeHeader = options.includeHeader !== undefined ? Boolean(options.includeHeader) : false;
            const includeFooter = options.includeFooter !== undefined ? Boolean(options.includeFooter) : false;

            let sock = null;
            if (this.whatsappGateway && this.whatsappGateway.getSock) {
                sock = this.whatsappGateway.getSock();
            }

            // Gunakan persistent outbound queue bila menggunakan gateway utama produksi
            try {
                const outbound = require('./sendMessage');
                const globalSock = typeof global.getWhatsAppSocket === 'function' ? global.getWhatsAppSocket() : null;
                if (sock && globalSock && sock === globalSock && typeof outbound.sendMessage === 'function') {
                    const queuedOk = await outbound.sendMessage(to, messageText, {
                        priority: 1,
                        kind: options.kind || 'ai_cs_reply',
                        includeHeader,
                        includeFooter
                    });
                    if (queuedOk) {
                        console.log(`📤 [AGENT] Queued/sent reply via outbound queue to ${to}`);
                        return true;
                    }
                }
            } catch (_) {}

            if (sock && sock.sendMessage) {
                await sock.sendMessage(to, { text: messageText });
                console.log(`📤 [AGENT] Sent message to ${to}: ${messageText}`);
                return true;
            } else {
                console.log(`📤 [AGENT] [MOCK] Would send to ${to}: ${messageText}`);
                return true;
            }
        } catch (error) {
            console.error('Error sending WhatsApp message:', error);
            return false;
        }
    }

    // Test agent commands
    async testCommands() {
        console.log('🧪 Testing Agent WhatsApp Commands...');
        
        const testPhone = '081234567890@s.whatsapp.net';
        
        // Test help command
        console.log('Testing HELP command...');
        await this.commands.handleMessage(testPhone, 'HELP');
        
        // Test saldo command
        console.log('Testing SALDO command...');
        await this.commands.handleMessage(testPhone, 'SALDO');
        
        // Test jual command
        console.log('Testing JUAL command...');
        await this.commands.handleMessage(testPhone, 'JUAL 10K John 081234567890 YA');
        
        // Test bayar command
        console.log('Testing BAYAR command...');
        await this.commands.handleMessage(testPhone, 'BAYAR Jane 081234567891 50000 YA');
        
        // Test request command
        console.log('Testing REQUEST command...');
        await this.commands.handleMessage(testPhone, 'REQUEST 100000 Top up saldo');
        
        // Test riwayat command
        console.log('Testing RIWAYAT command...');
        await this.commands.handleMessage(testPhone, 'RIWAYAT');
        
        console.log('✅ Agent WhatsApp Commands test completed');
    }
}

AgentWhatsAppIntegration.extractGuestHandoff = extractGuestHandoff;
AgentWhatsAppIntegration.getAiChatSignature = getAiChatSignature;
AgentWhatsAppIntegration.appendAiChatSignature = appendAiChatSignature;
AgentWhatsAppIntegration.resetGuestForwardCooldown = () => guestForwardCooldown.clear();

module.exports = AgentWhatsAppIntegration;
