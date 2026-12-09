/**
 * Helper tampilan status offline ONU (dipakai halaman OLT detail & Indeks ONU Global).
 * Data berasal dari tabel olt_onu_state (lihat services/oltOnuStateService.js).
 * Tidak ada data yang dikarang: bila histori belum ada, ditampilkan "—" / "sejak dipantau".
 */
(function (global) {
    function isOnline(status) {
        const s = String(status || '').toLowerCase();
        return s === 'up' || s === 'online';
    }
    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function parseDate(v) {
        if (!v) return null;
        const d = new Date(v);
        return isNaN(d.getTime()) ? null : d;
    }
    function fmtDateTime(v) {
        const d = parseDate(v);
        if (!d) return '';
        return d.toLocaleString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Jakarta' }).replace(/\./g, ':') + ' WIB';
    }
    function fmtDuration(seconds) {
        let s = Math.max(0, Math.round(seconds || 0));
        if (s < 60) return s + ' dtk';
        const d = Math.floor(s / 86400); s -= d * 86400;
        const h = Math.floor(s / 3600); s -= h * 3600;
        const m = Math.floor(s / 60);
        const parts = [];
        if (d) parts.push(d + ' hr');
        if (h) parts.push(h + ' j');
        if (m && parts.length < 2) parts.push(m + ' m');
        return parts.join(' ');
    }

    const REASONS = {
        power_down: { label: 'Power Down', cls: 'bg-danger-subtle text-danger border-danger', icon: 'bi-lightning-charge-fill', hint: 'Terindikasi mati listrik (evidence dari OLT)' },
        los: { label: 'LOS', cls: 'bg-warning-subtle text-warning-emphasis border-warning', icon: 'bi-reception-0', hint: 'Loss of Signal (evidence dari OLT)' },
        fo_cut_indicated: { label: 'Indikasi FO Cut', cls: 'bg-warning-subtle text-warning-emphasis border-warning', icon: 'bi-scissors', hint: 'Berdasarkan pola beberapa ONU offline bersamaan, bukan bukti pasti' },
        unknown: { label: 'Unknown', cls: 'bg-secondary-subtle text-secondary border-secondary', icon: 'bi-question-circle', hint: 'Penyebab tidak dapat dipastikan dari data OLT' }
    };

    function reasonBadge(row) {
        if (isOnline(row.status)) return '<span class="text-muted">—</span>';
        const key = REASONS[row.down_reason] ? row.down_reason : 'unknown';
        const r = REASONS[key];
        let tip = r.hint;
        if (row.down_evidence) tip += ' • ' + row.down_evidence;
        if (row.rx_before_disconnect != null) tip += ' • RX sebelum putus: ' + row.rx_before_disconnect + ' dBm';
        return '<span class="badge border border-opacity-25 rounded-pill px-2 py-1 ' + r.cls + '" title="' + esc(tip) + '">' +
            '<i class="bi ' + r.icon + ' me-1"></i>' + r.label + '</span>';
    }

    function lastDisconnect(row) {
        if (row.last_disconnect_at) {
            return '<span class="small" title="Waktu transisi Online → Offline yang teramati polling">' + esc(fmtDateTime(row.last_disconnect_at)) + '</span>';
        }
        if (!isOnline(row.status) && row.state_since) {
            return '<span class="text-muted small" title="ONU sudah offline saat pertama kali dipantau; waktu putus sebenarnya tidak diketahui">— <em>(sejak dipantau ' + esc(fmtDateTime(row.state_since)) + ')</em></span>';
        }
        return '<span class="text-muted">—</span>';
    }

    function offlineDuration(row) {
        if (!isOnline(row.status)) {
            const since = parseDate(row.state_since);
            if (!since) return '<span class="text-muted">—</span>';
            const sec = (Date.now() - since.getTime()) / 1000;
            if (row.down_since_exact) return '<span class="fw-semibold">' + esc(fmtDuration(sec)) + '</span>';
            return '<span class="fw-semibold" title="Minimal; ONU sudah offline sebelum mulai dipantau">≥ ' + esc(fmtDuration(sec)) + '</span>';
        }
        if (row.last_downtime_seconds != null) {
            return '<span class="text-muted small" title="Durasi downtime terakhir">Downtime terakhir ' + esc(fmtDuration(row.last_downtime_seconds)) + '</span>';
        }
        return '<span class="text-muted">—</span>';
    }

    global.OltOnuStatus = { isOnline: isOnline, esc: esc, fmtDateTime: fmtDateTime, fmtDuration: fmtDuration, reasonBadge: reasonBadge, lastDisconnect: lastDisconnect, offlineDuration: offlineDuration, REASONS: REASONS };
})(window);
