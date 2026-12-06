const { GoogleGenerativeAI } = require("@google/generative-ai");
const dotenv = require("dotenv");
const axios = require("axios");
const { getSetting } = require("../config/settingsManager");

dotenv.config();

/**
 * AI Service for MediaTech Digital WhatsApp Bot & Admin Dashboard
 * Supports Gemini AI and Anthropic Claude Sonnet with automatic fallback.
 */
class AiService {
    constructor() {
        this.modelName = "gemini-flash-latest";
    }

    /**
     * Helper to get GoogleGenerativeAI instance dynamically using updated settings key
     * @returns {GoogleGenerativeAI}
     */
    getGeminiClient() {
        const apiKey = getSetting('bot_ai.gemini_key') || process.env.GEMINI_API_KEY;
        if (!apiKey) {
            console.warn("⚠️ GEMINI_API_KEY is not defined in settings or .env file");
        }
        return new GoogleGenerativeAI(apiKey || "");
    }

    /**
     * Generate a Customer Service response based on customer data and user message
     * @param {Object} customerData - JSON data of the customer from database
     * @param {string} userMessage - The incoming WhatsApp message text
     * @param {string} [sopPrompt] - Custom legacy SOP instruction
     * @returns {Promise<string>} - The generated AI response
     */
    async generateCsResponse(customerData, userMessage, sopPrompt) {
        const provider = getSetting('bot_ai.provider', 'gemini');
        const anthropicKey = getSetting('bot_ai.claude_key') || process.env.ANTHROPIC_API_KEY;
        
        const defaultCsPersona = `Kamu adalah AI Customer Service yang sangat cerdas, ramah, dan profesional untuk ISP MediaTech Digital.
Tugas utama kamu adalah membantu pelanggan dengan empati tinggi dan memberikan informasi yang AKURAT berdasarkan data yang disediakan.`;
        
        const finalSop = sopPrompt || getSetting('bot_ai.persona_cs', defaultCsPersona);

        const systemInstruction = `${finalSop}

DATA KONTEKS PELANGGAN:
${JSON.stringify(customerData, null, 2)}

ATURAN KOMUNIKASI SISTEM:
1. INFORMASI TAGIHAN: Manfaatkan field 'recent_invoices'. Jika pelanggan bertanya tentang pembayaran, informasikan status tagihan terbaru (paid/unpaid/overdue), jumlahnya, dan tanggal jatuh temponya.
2. GANGGUAN LAYANAN: Manfaatkan field 'trouble_reports'. Jika ada laporan gangguan yang statusnya masih 'open' atau 'in_progress', beritahu pelanggan bahwa laporan mereka sedang ditangani dengan mencantumkan ID Tiket-nya.
4. PEMBAYARAN: Manfaatkan field 'payment_info'. Jika pelanggan bertanya cara bayar/transfer, berikan detail Bank (${customerData?.payment_info?.bank_name || 'N/A'}), No. Rekening (${customerData?.payment_info?.account_number || 'N/A'}), dan Nama Pemilik (${customerData?.payment_info?.account_holder || 'N/A'}).
5. TROUBLESHOOTING: Jika router 'offline' namun tidak ada gangguan massal or masalah tagihan, sarankan langkah awal: cabut adaptor power modem selama 10 detik lalu pasang kembali.
6. IDENTITAS: Jika data pelanggan (customerData) kosong, tetaplah ramah dan minta mereka menginfokan Nama akun atau ID pelanggan agar Anda bisa membantu mencarikan datanya di sistem.
7. BAHASA: Gunakan bahasa Indonesia yang sopan, solutif, dan tidak kaku (ramah seperti CS manusia). Jangan mengarang data yang tidak ada di JSON.`;

        const prompt = `Pelanggan mengirim pesan: "${userMessage}"\n\nBerikan balasan asisten CS yang sesuai:`;

        // 1. Try Claude if configured and selected
        if (provider === 'claude' && anthropicKey) {
            try {
                console.log("🤖 [AI-SERVICE] Calling Claude Sonnet for CS Response...");
                const response = await axios.post(
                    'https://api.anthropic.com/v1/messages',
                    {
                        model: 'claude-3-5-sonnet-20241022',
                        max_tokens: 1536,
                        system: systemInstruction,
                        messages: [
                            { role: 'user', content: prompt }
                        ]
                    },
                    {
                        headers: {
                            'x-api-key': anthropicKey,
                            'anthropic-version': '2023-06-01',
                            'content-type': 'application/json'
                        },
                        timeout: 10000 // 10s timeout
                    }
                );
                if (response.data && response.data.content && response.data.content[0]) {
                    return response.data.content[0].text;
                }
                throw new Error("Invalid response format from Anthropic API");
            } catch (claudeError) {
                console.error("❌ [AI-SERVICE] Claude API CS Response Error, falling back to Gemini...", claudeError.message);
                if (claudeError.response) {
                    console.error("❌ [AI-SERVICE] Claude Response Data:", JSON.stringify(claudeError.response.data));
                }
            }
        }

        // 2. Fallback to Gemini AI
        try {
            console.log("🤖 [AI-SERVICE] Calling Gemini AI for CS Response...");
            const genAI = this.getGeminiClient();
            const model = genAI.getGenerativeModel({
                model: this.modelName,
                systemInstruction: systemInstruction
            });
            const result = await model.generateContent(prompt);
            const response = await result.response;
            return response.text();
        } catch (geminiError) {
            console.error("❌ [AI-SERVICE] Gemini AI CS Response Error Detail:", geminiError);
            return "Maaf, saat ini sistem asisten AI kami sedang mengalami gangguan teknis. Mohon tunggu sebentar atau hubungi admin kami di nomor utama. Terima kasih atas kesabarannya.";
        }
    }

    /**
     * Generate CEO Insights for the Admin Dashboard
     * @param {Object} businessData - Aggregated business metrics
     * @returns {Promise<string>} - The generated AI report in Markdown
     */
    async generateCeoInsights(businessData) {
        const provider = getSetting('bot_ai.provider', 'gemini');
        const anthropicKey = getSetting('bot_ai.claude_key') || process.env.ANTHROPIC_API_KEY;
        const botName = getSetting('bot_ai.name', 'Mita');
        const ceoName = getSetting('company_ceo_name', 'Bos Ahmad');
        
        const defaultCeoPersona = `Kamu adalah "${botName}", seorang Senior Business Analyst dan Konsultan Strategis khusus untuk ISP (Internet Service Provider) MediaTech Digital.
Tugas utama kamu adalah menganalisis data bisnis terbaru yang disediakan dan memberikan laporan ringkas, tajam, dan edukatif kepada CEO (${ceoName}).

STRUKTUR LAPORAN (Gunakan Markdown):
1. RINGKASAN EKSEKUTIF (Executive Summary): Berikan gambaran umum kondisi bisnis saat ini dalam 1-2 kalimat.
2. ANALISIS METRIK: Bedah angka pelanggan, pendapatan, dan tunggakan. Berikan perbandingan logis (misalnya rasio penagihan).
3. MASALAH OPERASIONAL: Analisis jumlah komplain dan router offline. Berikan penilaian tingkat kepuasan pelanggan saat ini.
4. REKOMENDASI STRATEGIS: Berikan 3 poin tindakan nyata untuk meningkatkan profit atau efisiensi bulan depan.

Gaya Bahasa: Profesional, optimis, namun jujur jika ada metrik yang buruk. Gunakan sapaan "${ceoName}".`;

        const systemPrompt = getSetting('bot_ai.persona_ceo', defaultCeoPersona);
        const prompt = `Berikut adalah Data Bisnis Agregat Bulan Ini:
${JSON.stringify(businessData, null, 2)}

Buatkan laporan analisis strategis CEO Insights berdasarkan data di atas.`;

        // 1. Try Claude if configured and selected
        if (provider === 'claude' && anthropicKey) {
            try {
                console.log("🤖 [AI-SERVICE] Calling Claude Sonnet for CEO Insights...");
                const response = await axios.post(
                    'https://api.anthropic.com/v1/messages',
                    {
                        model: 'claude-3-5-sonnet-20241022',
                        max_tokens: 2048,
                        system: systemPrompt,
                        messages: [
                            { role: 'user', content: prompt }
                        ]
                    },
                    {
                        headers: {
                            'x-api-key': anthropicKey,
                            'anthropic-version': '2023-06-01',
                            'content-type': 'application/json'
                        },
                        timeout: 15000 // 15s timeout
                    }
                );
                if (response.data && response.data.content && response.data.content[0]) {
                    return response.data.content[0].text;
                }
                throw new Error("Invalid response format from Anthropic API");
            } catch (claudeError) {
                console.error("❌ [AI-SERVICE] Claude CEO Insights Error, falling back to Gemini...", claudeError.message);
                if (claudeError.response) {
                    console.error("❌ [AI-SERVICE] Claude Response Data:", JSON.stringify(claudeError.response.data));
                }
            }
        }

        // 2. Fallback to Gemini AI
        try {
            console.log("🤖 [AI-SERVICE] Calling Gemini AI for CEO Insights...");
            const genAI = this.getGeminiClient();
            const model = genAI.getGenerativeModel({
                model: this.modelName,
                systemInstruction: systemPrompt
            });
            const result = await model.generateContent(prompt);
            const response = await result.response;
            return response.text();
        } catch (error) {
            console.error("❌ [AI-SERVICE] Gemini CEO Insights Error:", error);
            return "Maaf, sistem AI tidak dapat menghasilkan laporan saat ini. Silakan coba beberapa saat lagi.";
        }
    }
}

module.exports = new AiService();
