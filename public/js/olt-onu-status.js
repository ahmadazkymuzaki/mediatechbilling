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
        unknown: { label: 'Tidak diketahui', cls: 'bg-secondary-subtle text-secondary border-secondary', icon: 'bi-question-circle', hint: 'Penyebab tidak dapat dipastikan dari data OLT' }
    };

    // Alasan putus yang dilaporkan OLT sendiri (mis. Hioso EPON lewat halaman web)
    const OLT_REASONS = {
        'Dying_gasp': 'Dying Gasp (listrik ONU mati)',
        'TIMEOUT': 'Timeout',
        'ONU-init': 'Diputus dari sisi ONU',
        'OLT-init': 'Diputus dari sisi OLT',
        'Other': 'Lainnya',
        'RejectByBlackList': 'Ditolak (blacklist)',
        'RejectByWhiteList': 'Ditolak (whitelist)'
    };
    function oltReasonLabel(v) { return OLT_REASONS[v] || v; }

    function reasonBadge(row) {
        const oltReason = row.olt_offline_reason;
        if (isOnline(row.status)) {
            if (!oltReason) return '<span class="text-muted">—</span>';
            return '<span class="text-muted small" title="Alasan putus terakhir menurut OLT: ' + esc(oltReason) + '">' + esc(oltReasonLabel(oltReason)) + '</span>';
        }
        if (oltReason && oltReason !== 'Dying_gasp' && (!row.down_reason || row.down_reason === 'unknown')) {
            return '<span class="badge border border-opacity-25 rounded-pill px-2 py-1 bg-secondary-subtle text-secondary border-secondary" title="Dilaporkan OLT: ' + esc(oltReason) + '">' +
                esc(oltReasonLabel(oltReason)) + '</span>';
        }
        if (oltReason === 'Dying_gasp') row = Object.assign({}, row, { down_reason: 'power_down' });
        const key = REASONS[row.down_reason] ? row.down_reason : 'unknown';
        const r = REASONS[key];
        let tip = r.hint;
        if (row.down_evidence) tip += ' • ' + row.down_evidence;
        if (row.rx_before_disconnect != null) tip += ' • RX sebelum putus: ' + row.rx_before_disconnect + ' dBm';
        return '<span class="badge border border-opacity-25 rounded-pill px-2 py-1 ' + r.cls + '" title="' + esc(tip) + '">' +
            '<i class="bi ' + r.icon + ' me-1"></i>' + r.label + '</span>';
    }

    function validOltTime(v) {
        if (!v) return null;
        const s = String(v).trim();
        if (!s || s === '--' || /^0{4}-0{2}-0{2}/.test(s) || /^1970-01-01/.test(s)) return null;
        return s;
    }

    function lastDisconnect(row) {
        const oltOff = validOltTime(row.olt_last_offline);
        if (oltOff) {
            return '<span class="small" title="Waktu putus terakhir menurut jam internal OLT' +
                (row.offline_count != null ? ' • total putus: ' + esc(row.offline_count) : '') + '">' +
                esc(oltOff) + ' <span class="text-muted">(jam OLT)</span></span>';
        }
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

    // Teks kecil di bawah SN: ONU EPON tidak punya SN terpisah, identitasnya MAC
    function identityNote(row) {
        if (!row.stale_since) return '';
        return '<span class="d-block text-warning-emphasis small" title="Tidak terbaca pada sync SNMP terakhir. Status dan nilai ONU ini bukan kondisi terkini.">' +
            '<i class="bi bi-clock-history me-1"></i>Data lama · ' + esc(fmtDateTime(row.stale_since)) + '</span>';
    }

    // Satu sel ringkas: penyebab, waktu putus, dan lama offline
    function disconnectSummary(row) {
        const offline = !isOnline(row.status);
        const oltOff = validOltTime(row.olt_last_offline);
        const when = oltOff || row.last_disconnect_at;
        const parts = [];
        if (offline || row.olt_offline_reason) parts.push('<div>' + reasonBadge(row) + '</div>');
        if (when) {
            const text = oltOff ? esc(when) + ' (jam OLT)' : esc(fmtDateTime(when));
            const title = row.offline_count != null ? 'Total putus: ' + esc(row.offline_count) : 'Waktu putus terakhir';
            parts.push('<div class="small text-muted text-nowrap" title="' + title + '">' + text + '</div>');
        }
        if (offline && row.state_since) {
            const since = parseDate(row.state_since);
            if (since) parts.push('<div class="small text-nowrap">Offline ' + (row.down_since_exact ? '' : '≥ ') + esc(fmtDuration((Date.now() - since.getTime()) / 1000)) + '</div>');
        }
        return parts.length ? parts.join('') : '<span class="text-muted">—</span>';
    }

    function distance(row) {
        if (row.distance_m == null) return '<span class="text-muted" title="OLT tidak melaporkan jarak ONU ini">—</span>';
        return '<span class="small text-nowrap" title="Perkiraan dari RTT (rumus halaman web OLT); untuk ONU offline = nilai terakhir">± ' + esc(row.distance_m) + ' m</span>';
    }

    // Tx power & suhu modul optik ONU, bila dilaporkan OLT
    function opticsNote(row) {
        const parts = [];
        if (row.mac && row.tx_power && !isNaN(parseFloat(row.tx_power))) parts.push('Tx ' + esc(row.tx_power));
        if (row.temperature) parts.push(esc(row.temperature) + ' °C');
        return parts.length ? '<span class="d-block text-muted small text-nowrap mt-1">' + parts.join(' · ') + '</span>' : '';
    }

    global.OltOnuStatus = { disconnectSummary: disconnectSummary, identityNote: identityNote, distance: distance, opticsNote: opticsNote, isOnline: isOnline, esc: esc, fmtDateTime: fmtDateTime, fmtDuration: fmtDuration, reasonBadge: reasonBadge, lastDisconnect: lastDisconnect, offlineDuration: offlineDuration, REASONS: REASONS };
})(window);
