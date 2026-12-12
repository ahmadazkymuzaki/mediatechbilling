/**
 * Saklar utama bot WhatsApp (web_settings.is_bot_active).
 * Nilai 0/'0'/false/'false'/'off'/'no' dianggap MATI; selain itu (termasuk kosong) dianggap hidup.
 */
const OFF = new Set(['0', 'false', 'off', 'no']);

const isBotOff = (settings) => !!settings && OFF.has(String(settings.is_bot_active).trim().toLowerCase());

/** Bot mati: hanya admin dan teknisi yang masih dilayani; pelanggan tidak dibalas sama sekali. */
const shouldStaySilent = ({ settings, isAdmin, isTechnician }) => isBotOff(settings) && !isAdmin && !isTechnician;

module.exports = { isBotOff, shouldStaySilent };
