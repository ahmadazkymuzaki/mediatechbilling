// Limit Uptime ditulis seperti di MikroTik ("7d 00:00:00"), disimpan sebagai jumlah jam.
(function (api) {
    /** Jumlah jam, atau null bila tidak terbaca, nol, atau berisi menit/detik. */
    api.parse = function (text) {
        const s = String(text || '').trim().toLowerCase();
        if (/^\d+$/.test(s)) return Number(s) || null;
        const m = /^(?:(\d+)w)?\s*(?:(\d+)d)?\s*(?:(\d{1,2}):00:00|(\d+)h)?$/.exec(s);
        if (!m) return null;
        return Number(m[1] || 0) * 168 + Number(m[2] || 0) * 24 + Number(m[3] || m[4] || 0) || null;
    };
    api.format = function (hours) {
        const h = Number(hours);
        if (!Number.isInteger(h) || h <= 0) return '';
        const days = Math.floor(h / 24);
        return `${days ? days + 'd ' : ''}${String(h % 24).padStart(2, '0')}:00:00`;
    };
})(typeof module === 'object' ? module.exports : (window.LimitUptime = {}));

if (typeof document === 'object') {
    document.querySelectorAll('input[data-uptime]').forEach((input) => {
        input.value = window.LimitUptime.format(input.value) || input.value;
    });
}
