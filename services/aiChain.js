/**
 * Rantai failover AI: Claude, Gemini, dan OpenAI (atau API yang kompatibel). Bila satu model gagal
 * (kunci salah, kuota habis, timeout, model dicabut), otomatis lanjut ke model berikutnya.
 * Kunci API hanya dibaca dari pengaturan/.env dan tidak pernah dicatat ke log.
 */
const http = require('http');
const https = require('https');
const axios = require('axios');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { getSetting } = require('../config/settingsManager');
const logger = require('../config/logger');

const DEFAULT_MODELS = {
    claude: ['claude-sonnet-5-5', 'claude-haiku-5-5'],
    gemini: ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-2.0-flash'],
    openai: ['gpt-4o-mini']
};
const ORDER = ['claude', 'gemini', 'openai'];
const TIMEOUT_MS = 18000;
const BREAKER = { failures: 2, pauseMs: 60 * 1000 };
const TRANSIENT_RETRY_DELAY_MS = 1000;

function isNetworkTransportError(error) {
    const code = String(error?.code || '').toUpperCase();
    if (['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN'].includes(code)) return true;
    const msg = String(error?.message || '').toLowerCase();
    return msg === 'timeout' || msg.includes('timeout') || msg.includes('socket hang up') || msg.includes('network error') || msg.includes('fetch failed');
}

function flushExternalIdleSockets() {
    for (const agent of [http.globalAgent, https.globalAgent]) {
        const free = agent && agent.freeSockets;
        if (!free || typeof free !== 'object') continue;
        for (const [key, list] of Object.entries(free)) {
            const host = String(key || '').split(':')[0].toLowerCase();
            if (host === 'localhost' || host === '127.0.0.1' || host.startsWith('192.168.') || host.startsWith('10.')) continue;
            if (Array.isArray(list)) {
                for (const s of list.slice()) {
                    try { s.destroy(); } catch (_) {}
                }
            }
        }
    }
}

function isTransientAiError(error) {
    const status = Number(error?.response?.status || error?.status || 0);
    if (status === 429 || status === 503) return true;
    if (isNetworkTransportError(error)) return true;
    const msg = String(error?.message || '').toLowerCase();
    return msg.includes('429') || msg.includes('resource_exhausted') || msg.includes('503');
}

const keyOf = {
    claude: () => getSetting('bot_ai.claude_key') || process.env.ANTHROPIC_API_KEY || '',
    gemini: () => getSetting('bot_ai.gemini_key') || process.env.GEMINI_API_KEY || '',
    openai: () => getSetting('bot_ai.openai_key') || process.env.OPENAI_API_KEY || ''
};

const modelsOf = (provider) => {
    const custom = String(getSetting(`bot_ai.${provider}_model`, '') || '').trim();
    return [...new Set([custom, ...DEFAULT_MODELS[provider]].filter(Boolean))];
};

/** Urutan percobaan: provider pilihan admin dulu, lalu sisanya yang punya kunci. */
function plan() {
    const first = getSetting('bot_ai.provider', 'gemini');
    const providers = [first, ...ORDER.filter((p) => p !== first)].filter((p) => ORDER.includes(p) && keyOf[p]());
    return providers.flatMap((provider) => modelsOf(provider).map((model) => ({ provider, model })));
}

const state = new Map(); // "provider:model" -> { fails, until }
const isPaused = (id) => (state.get(id)?.until || 0) > Date.now();
function record(id, ok) {
    if (ok) return state.delete(id);
    const entry = state.get(id) || { fails: 0, until: 0 };
    entry.fails += 1;
    if (entry.fails >= BREAKER.failures) { entry.until = Date.now() + BREAKER.pauseMs; entry.fails = 0; }
    state.set(id, entry);
}

const brief = (error) => {
    const status = error?.response?.status;
    return status ? `HTTP ${status}` : String(error?.message || error).slice(0, 120);
};

const withTimeout = (promise, ms) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

// history: [{ role: 'user' | 'assistant', content, image?: { mime, data(base64) } }] dan diakhiri pesan user terbaru
const claudeMessages = (messages) => messages.map((m) => (m.image
    ? { role: m.role, content: [{ type: 'image', source: { type: 'base64', media_type: m.image.mime, data: m.image.data } }, { type: 'text', text: m.content }] }
    : { role: m.role, content: m.content }));
const openaiMessages = (messages) => messages.map((m) => (m.image
    ? { role: m.role, content: [{ type: 'text', text: m.content }, { type: 'image_url', image_url: { url: `data:${m.image.mime};base64,${m.image.data}` } }] }
    : { role: m.role, content: m.content }));

const callers = {
    async claude({ model, system, messages, maxTokens }) {
        const res = await axios.post('https://api.anthropic.com/v1/messages',
            { model, max_tokens: maxTokens, system, messages: claudeMessages(messages) },
            { headers: { 'x-api-key': keyOf.claude(), 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, timeout: TIMEOUT_MS });
        const text = res.data?.content?.map((c) => c.text).filter(Boolean).join('\n');
        if (!text) throw new Error('respons kosong');
        return text;
    },
    async gemini({ model, system, messages }) {
        const client = new GoogleGenerativeAI(keyOf.gemini());
        const generative = client.getGenerativeModel({ model, systemInstruction: system });
        const contents = messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: m.image ? [{ text: m.content }, { inlineData: { mimeType: m.image.mime, data: m.image.data } }] : [{ text: m.content }] }));
        const result = await withTimeout(generative.generateContent({ contents }), TIMEOUT_MS);
        const text = (await result.response).text();
        if (!text) throw new Error('respons kosong');
        return text;
    },
    async openai({ model, system, messages, maxTokens }) {
        const base = String(getSetting('bot_ai.openai_base_url', '') || 'https://api.openai.com/v1').replace(/\/+$/, '');
        if (!/^https:\/\//i.test(base)) throw new Error('openai_base_url harus https');
        const res = await axios.post(`${base}/chat/completions`,
            { model, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, ...openaiMessages(messages)] },
            { headers: { Authorization: `Bearer ${keyOf.openai()}`, 'content-type': 'application/json' }, timeout: TIMEOUT_MS });
        const text = res.data?.choices?.[0]?.message?.content;
        if (!text) throw new Error('respons kosong');
        return text;
    }
};

/**
 * @returns {Promise<{text: string, provider: string, model: string}>} melempar error bila semua model gagal
 */
async function complete({ system, messages, maxTokens = 1024 }) {
    const attempts = plan();
    if (!attempts.length) throw new Error('Belum ada API key AI yang diisi.');
    // model yang sedang "istirahat" dilewati, kecuali semuanya istirahat
    const ready = attempts.filter((a) => !isPaused(`${a.provider}:${a.model}`));
    const queue = ready.length ? ready : attempts;
    const errors = [];
    for (const { provider, model } of queue) {
        const id = `${provider}:${model}`;
        let lastErr = null;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const text = await callers[provider]({ model, system, messages, maxTokens });
                record(id, true);
                if (errors.length) logger.warn(`[AI] ${id} dipakai setelah gagal: ${errors.join('; ')}`);
                return { text, provider, model };
            } catch (error) {
                lastErr = error;
                if (isNetworkTransportError(error)) {
                    flushExternalIdleSockets();
                }
                if (attempt === 0 && isTransientAiError(error)) {
                    logger.warn(`[AI] ${id} transient error (${brief(error)}), retry 1x dalam ${TRANSIENT_RETRY_DELAY_MS}ms...`);
                    await new Promise((r) => setTimeout(r, TRANSIENT_RETRY_DELAY_MS));
                    continue;
                }
                break;
            }
        }
        record(id, false);
        errors.push(`${id} (${brief(lastErr)})`);
    }
    logger.error(`[AI] semua model gagal: ${errors.join('; ')}`);
    throw new Error('Semua model AI gagal dihubungi.');
}

module.exports = { complete, plan, callers, state, DEFAULT_MODELS };
