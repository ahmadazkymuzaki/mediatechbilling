const AgentWhatsAppCommands = require('./agentWhatsAppCommands');
const billingManager = require('./billing');
const geminiAi = require('../services/geminiAi');
const troubleReport = require('./troubleReport');
const aiDiagnosis = require('../services/aiDiagnosis');
const { getSetting } = require('./settingsManager');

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

            // 3. Log user message to chatbot_logs
            if (customer || senderNumber) {
                await billingManager.logChatbotMessage(
                    customer ? customer.id : null,
                    senderNumber || (customer ? customer.phone : null),
                    'user',
                    text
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
            const portalUrl = `${String(getSetting('app_base_url', '') || '').replace(/\/$/, '')}/customer/login`;

            // 3. Prepare data for Gemini (RAG)
            const customerContext = customer ? {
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
            } : null;

            // Diagnosis (tagihan, status PPPoE di MikroTik, redaman ACS, gangguan jaringan) dan riwayat chat
            let diagnosis = null;
            let history = [];
            try {
                if (customer) {
                    history = aiDiagnosis.buildHistory(await billingManager.getChatbotLogs(customer.id, 12), text);
                    diagnosis = await aiDiagnosis.diagnose(customer, text, history);
                    // pengawas pemulihan + log keputusan NOC; tidak pernah menghambat balasan
                    require('../services/aiNocActions').record({ customer, diagnosis, text }).catch((e) => console.error(`❌ [AI-NOC] ${e.message}`));
                } else {
                    const notice = aiDiagnosis.fastUpstreamNotice ? aiDiagnosis.fastUpstreamNotice() : aiDiagnosis.upstreamNotice();
                    if (notice.aktif) diagnosis = { gangguan_jaringan: notice, ...aiDiagnosis.conclude({ customer: { status: 'active' }, upstream: notice }) };
                }
            } catch (diagErr) {
                console.error(`❌ [AI-DIAG] ${diagErr.message}`);
            }

            // 5. Generate response (dengan fallback deterministik NOC bila seluruh API LLM timeout saat Metro failover/down)
            let aiResponse = await geminiAi.generateCsResponse(customerContext, text, settings.ai_sop_prompt, { diagnosis, history });
            if (!aiResponse && diagnosis && typeof aiDiagnosis.buildDeterministicFallbackReply === 'function') {
                aiResponse = aiDiagnosis.buildDeterministicFallbackReply(customerContext || customer, diagnosis);
                if (aiResponse) {
                    console.warn(`🛟 [AI-FALLBACK] Semua model LLM tidak merespons, mengirim balasan deterministik NOC untuk ${senderNumber}`);
                }
            }

            // 6. Log bot response and send
            let finalReply = aiResponse;
            if (aiResponse) {
                // penanda [[TIKET]] dari AI: tiket dibuat hanya bila syarat pasti terpenuhi; penanda tidak pernah sampai ke pelanggan
                const out = require('../services/aiEscalation').finalize({ reply: aiResponse, customer, diagnosis, history, lastMessage: text, portalWifi });
                finalReply = out.text || aiResponse;
                if (out.ticket) console.log(`🎫 [AI-TIKET] Tiket ${out.ticket.id} dibuat untuk ${customer.name}`);
            }
            if (finalReply) {
                await billingManager.logChatbotMessage(
                    customer ? customer.id : null,
                    senderNumber || (customer ? customer.phone : null),
                    'bot',
                    finalReply
                ).catch(err => console.error(`❌ [LOG] Failed to log bot response: ${err.message}`));

                await this.sendMessage(from, finalReply);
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

    // Send message via WhatsApp gateway (prioritaskan persistent outbound queue agar tidak hilang saat failover WAN)
    async sendMessage(to, message) {
        try {
            const messageText = typeof message === 'string' ? message : String(message);

            let sock = null;
            if (this.whatsappGateway && this.whatsappGateway.getSock) {
                sock = this.whatsappGateway.getSock();
            }

            // Gunakan persistent outbound queue bila menggunakan gateway utama produksi
            try {
                const outbound = require('./sendMessage');
                const globalSock = typeof global.getWhatsAppSocket === 'function' ? global.getWhatsAppSocket() : null;
                if (sock && globalSock && sock === globalSock && typeof outbound.sendMessage === 'function') {
                    const queuedOk = await outbound.sendMessage(to, messageText, { priority: 1 });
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

module.exports = AgentWhatsAppIntegration;
