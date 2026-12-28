const settingsManager = require('../config/settingsManager');

function getAiChatSignature() {
    const customSig = settingsManager.getSetting('bot_ai.signature');
    if (customSig !== undefined && customSig !== null) {
        return String(customSig).trim();
    }
    const botName = String(settingsManager.getSetting('bot_ai.name', 'Izza') || 'Izza').trim() || 'Izza';
    return `_- ${botName}_`;
}

function appendAiChatSignature(reply) {
    const base = String(reply || '').trim();
    if (!base) return '';
    const sig = getAiChatSignature();
    if (!sig) return base;

    const escapedSig = sig.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const trailingRe = new RegExp(`(?:\\r?\\n)+${escapedSig}\\s*$`, 'i');
    if (trailingRe.test(base) || base.toLowerCase().endsWith(sig.toLowerCase())) {
        return base;
    }
    return `${base}\n\n${sig}`;
}

module.exports = {
    getAiChatSignature,
    appendAiChatSignature
};
