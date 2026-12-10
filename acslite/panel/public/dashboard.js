/* Dashboard: pusat monitoring jaringan. Semua angka berasal dari /api/overview (tidak ada data contoh). */
window.Dashboard = ui => {
    'use strict';
    const { h, icon, badge, emptyState, btn, card, kv, table, td, when, ago, goDevices, goIssues, openDevice } = ui;
    const NS = 'http://www.w3.org/2000/svg';
    // warna status (sudah diperiksa aman untuk buta warna; selalu disertai label)
    const COLOR = { online: '#059669', offline: '#DC2626', unknown: '#94A3B8' };
    const LABEL = { online: 'Online', offline: 'Offline', unknown: 'Unknown' };
    const num = n => n.toLocaleString('id-ID');
    const percent = (n, total) => total ? (n / total * 100).toLocaleString('id-ID', { maximumFractionDigits: 1 }) + '%' : '0%';
    const s = (tag, attrs = {}, ...kids) => {
        const el = document.createElementNS(NS, tag);
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
        el.append(...kids);
        return el;
    };
    const dot = key => { const i = h('i', { class: 'key' }); i.style.background = COLOR[key]; return i; };

    function stats(c) {
        const stat = (ic, kind, label, value, extra, onclick) => h('button', { type: 'button', class: 'stat ' + kind, onclick },
            h('span', { class: 'stat-ic' }, icon(ic, 20)), h('span', { class: 'stat-label' }, label), h('b', null, num(value)), h('small', null, extra));
        return h('div', { class: 'stats' },
            stat('router', 'blue', 'Total perangkat', c.total, c.unknown ? num(c.unknown) + ' belum pernah melapor' : 'Terdaftar di ACS', () => goDevices('')),
            stat('check', 'ok', 'Online', c.online, percent(c.online, c.total) + ' dari total', () => goDevices('online')),
            stat('offline', 'bad', 'Offline', c.offline, percent(c.offline, c.total) + ' dari total', () => goDevices('offline')),
            stat('alert', 'warn', 'Perlu perhatian', c.attention, percent(c.attention, c.total) + ' dari total', () => goDevices('attention')));
    }

    function donut(c) {
        const size = 160, r = 62, length = 2 * Math.PI * r;
        const parts = ['online', 'offline', 'unknown'].filter(k => c[k] > 0);
        const gap = parts.length > 1 ? 2 : 0;
        const svg = s('svg', { viewBox: `0 0 ${size} ${size}`, class: 'donut', role: 'img', 'aria-label': parts.map(k => `${LABEL[k]} ${c[k]}`).join(', ') || 'Belum ada perangkat' },
            s('circle', { cx: 80, cy: 80, r, fill: 'none', stroke: '#EEF2F7', 'stroke-width': 18 }));
        let offset = 0;
        for (const k of parts) {
            const part = c[k] / c.total * length;
            svg.append(s('circle', { cx: 80, cy: 80, r, fill: 'none', stroke: COLOR[k], 'stroke-width': 18, 'stroke-dasharray': `${Math.max(part - gap, 0.5)} ${length}`, 'stroke-dashoffset': -offset, transform: 'rotate(-90 80 80)' },
                s('title', {}, `${LABEL[k]}: ${c[k]} (${percent(c[k], c.total)})`)));
            offset += part;
        }
        svg.append(s('text', { x: 80, y: 78, 'text-anchor': 'middle', class: 'donut-value' }, c.total ? percent(c.online, c.total) : '-'),
            s('text', { x: 80, y: 97, 'text-anchor': 'middle', class: 'donut-label' }, 'online'));
        return h('div', { class: 'donut-wrap' }, svg, h('ul', { class: 'legend' }, ['online', 'offline', 'unknown'].map(k => h('li', null,
            h('button', { type: 'button', onclick: () => goDevices(k) }, dot(k), h('span', null, LABEL[k]), h('b', null, num(c[k])), h('small', null, percent(c[k], c.total)))))));
    }

    function connection(o) {
        const a = o.acs, sv = o.service;
        return h('div', { class: 'pad' }, kv([
            ['Status', a.ok ? badge('ok', 'Terhubung') : badge('bad', 'Terputus')],
            a.ok ? ['Waktu respons', a.ms + ' ms'] : ['Keterangan', a.message],
            ['Perangkat terdaftar', num(o.counts.total) + (a.ok ? '' : ' (data terakhir)')],
            ['Laporan terakhir', o.lastInform ? ago(o.lastInform) : '-'],
            ['Diukur', when(new Date(o.at))],
            ['Panel aktif sejak', when(sv.startedAt)],
            ['Discovery otomatis', badge(sv.autoDiscovery ? 'blue' : '', sv.autoDiscovery ? 'Aktif' : 'Mati')],
            ['Pemeriksaan berjalan', sv.running]
        ]));
    }

    function bars(items, total, extra) {
        const shown = items.slice(0, 8), rest = items.slice(8).reduce((sum, x) => sum + x.count, 0);
        if (rest) shown.push({ name: `Lainnya (${items.length - 8})`, count: rest, other: true });
        return h('div', { class: 'pad' }, shown.map(x => {
            const fill = h('i');
            fill.style.width = (total ? x.count / total * 100 : 0) + '%';
            return h('div', { class: 'dist' },
                h('div', { class: 'dist-head' }, h('span', null, x.name), h('span', null, h('b', null, num(x.count)), h('small', null, percent(x.count, total)))),
                h('div', { class: 'bar', title: `${x.name}: ${x.count} (${percent(x.count, total)})` }, fill),
                !x.other && extra ? extra(x) : null);
        }));
    }

    function trendChart(points, minutes) {
        if (points.length < 2) {
            return emptyState('history', 'Riwayat belum cukup', `Jumlah online dan offline dicatat tiap ${minutes} menit selama panel berjalan. Grafik muncul setelah dua pencatatan.`);
        }
        // lebar gambar mengikuti kelas layar agar teks dan tinggi tetap proporsional
        const W = innerWidth < 576 ? 340 : innerWidth < 992 ? 700 : 1100, H = 190, L = 34, R = 10, T = 10, B = 22;
        const maxGap = Math.max(minutes, 1) * 60000 * 2.5;
        const t0 = points[0].t, t1 = points[points.length - 1].t;
        const max = Math.max(1, ...points.map(p => Math.max(p.online, p.offline)));
        const x = t => L + (t - t0) / (t1 - t0 || 1) * (W - L - R), y = v => T + (1 - v / max) * (H - T - B);
        const clock = t => new Date(t).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
        const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'trend', role: 'img', 'aria-label': 'Perubahan jumlah perangkat online dan offline' });
        for (const v of [...new Set([0, Math.round(max / 2), max])]) {
            svg.append(s('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: '#E2E8F0' }), s('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, String(v)));
        }
        svg.append(s('text', { x: L, y: H - 4 }, clock(t0)), s('text', { x: W - R, y: H - 4, 'text-anchor': 'end' }, clock(t1)));
        for (const key of ['online', 'offline']) {
            // jeda panjang (panel mati) tidak disambung garis
            const d = points.map((p, i) => `${i && p.t - points[i - 1].t < maxGap ? 'L' : 'M'}${x(p.t).toFixed(1)} ${y(p[key]).toFixed(1)}`).join('');
            svg.append(s('path', { d, fill: 'none', stroke: COLOR[key], 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
            // titik terakhir selalu terlihat, juga bila terputus dari pencatatan sebelumnya
            const end = points[points.length - 1];
            svg.append(s('circle', { cx: x(end.t), cy: y(end[key]), r: 4, fill: COLOR[key], stroke: '#FFFFFF', 'stroke-width': 2 }));
        }
        const cursor = s('line', { y1: T, y2: H - B, stroke: '#94A3B8', 'stroke-dasharray': '3 3', visibility: 'hidden' });
        svg.append(cursor);
        const last = points[points.length - 1];
        const readout = h('p', { class: 'hint readout' });
        const read = p => { readout.textContent = `${when(new Date(p.t))}: ${p.online} online, ${p.offline} offline`; };
        const move = e => {
            const box = svg.getBoundingClientRect(), px = (e.clientX - box.left) / box.width * W;
            const p = points.reduce((best, q) => Math.abs(x(q.t) - px) < Math.abs(x(best.t) - px) ? q : best);
            cursor.setAttribute('x1', x(p.t)); cursor.setAttribute('x2', x(p.t)); cursor.setAttribute('visibility', 'visible');
            read(p);
        };
        svg.addEventListener('pointermove', move);
        svg.addEventListener('pointerdown', move);
        svg.addEventListener('pointerleave', () => { cursor.setAttribute('visibility', 'hidden'); read(last); });
        read(last);
        return h('div', { class: 'pad' }, h('div', { class: 'legend inline' }, ['online', 'offline'].map(k => h('span', null, dot(k), LABEL[k]))), svg, readout);
    }

    function conditions(c) {
        const item = (ic, kind, label, value, hint, onclick) => h('button', { type: 'button', class: 'cond ' + (value ? kind : 'clear'), onclick },
            h('span', { class: 'cond-ic' }, icon(ic, 16)), h('span', { class: 'grow' }, h('b', null, label), h('small', null, hint)), h('em', null, num(value)));
        return h('div', { class: 'pad conds' },
            item('alert', 'bad', 'RX Power critical', c.rxCritical, c.rxReporting + ' perangkat melaporkan RX', () => goIssues('Redaman', 'bad')),
            item('alert', 'warn', 'RX Power warning', c.rxWarning, 'Mendekati batas bawah', () => goIssues('Redaman', 'warn')),
            item('activity', 'warn', 'Suhu tinggi', c.tempHigh, c.tempReporting + ' perangkat melaporkan suhu', () => goIssues('Suhu')),
            item('list', 'warn', 'Parameter bermasalah', c.paramProblem, 'Gagal pada uji parameter', () => goIssues('Parameter')),
            item('clock', 'warn', 'Belum pernah melapor', c.neverReported, 'Status Unknown', () => goDevices('unknown')),
            h('p', { class: 'hint' }, 'Ambang bawaan: RX -27 sampai -8 dBm, suhu 65 °C. Ubah per vendor/model lewat Min dan Max pada Parameter Perangkat.'));
    }

    function attention(o) {
        if (!o.attention.length) return emptyState('check', 'Tidak ada perangkat yang perlu perhatian', o.counts.total ? 'Redaman, suhu, parameter, dan WAN dalam batas normal.' : 'Belum ada perangkat.');
        return table(['Serial Number', 'Model', 'Masalah', 'Nilai aktual', 'Detail'], o.attention.map(r => h('tr', null,
            td('Serial', h('span', { class: 'mono' }, r.sn), r.online ? null : h('small', null, 'offline, data terakhir')),
            td('Model', r.model || '-'),
            td('Masalah', badge(r.level, r.category)),
            td('Nilai', h('span', { class: r.level === 'bad' ? 'bad' : 'warn' }, r.value)),
            td('Detail', btn('Detail', () => openDevice(r.sn), { kind: 'sm', ic: 'eye' })))));
    }

    return (put, o) => {
        const c = o.counts;
        const modelInfo = m => h('div', { class: 'tags' }, m.support ? badge(m.level === 'tested' ? 'ok' : m.level === 'partial' ? 'warn' : m.level === 'unsupported' ? 'bad' : '', m.support) : badge('', 'Belum terdaftar'),
            m.checked ? badge('blue', `Parameter diperiksa ${m.checked}/${m.count}`) : null, h('small', null, m.vendor));
        // belum pernah ada data: jangan tampilkan angka nol seolah-olah hasil pengukuran
        if (!o.acs.ok && !o.acs.lastOk) {
            return put(h('p', { class: 'callout bad banner' }, 'ACS belum bisa dihubungi, jadi belum ada statistik untuk ditampilkan.'), card('Koneksi ACS', h('div', { class: 'pad' }, kv([['Status', badge('bad', 'Terputus')], ['Keterangan', o.acs.message], ['Dicoba', when(new Date(o.at))]]))));
        }
        put(
            o.acs.ok ? null : h('p', { class: 'callout bad banner' }, 'ACS tidak bisa dihubungi. Angka di bawah adalah data terakhir' + (o.acs.lastOk ? ' (' + ago(o.acs.lastOk) + ').' : '; belum pernah berhasil diambil.')),
            stats(c),
            h('div', { class: 'noc two-up' }, card('Status perangkat', donut(c)), card('Koneksi ACS', connection(o))),
            card('Tren perangkat (24 jam)', trendChart(o.trend, o.service.sampleMinutes)),
            h('div', { class: 'noc two-up' },
                card('Distribusi vendor', o.vendors.length ? bars(o.vendors, c.total) : emptyState('tag', 'Belum ada perangkat')),
                card('Distribusi model', o.models.length ? bars(o.models, c.total, modelInfo) : emptyState('box', 'Belum ada perangkat'))),
            h('div', { class: 'noc cond-row' },
                card('Kondisi perangkat', conditions(o.conditions)),
                card('Perangkat perlu perhatian', h('div', null, attention(o),
                    o.problemCount ? h('div', { class: 'pager' }, h('span', null, `Menampilkan ${o.attention.length} dari ${num(o.problemCount)} masalah`), h('div', { class: 'grow' }), btn('Lihat Semua', () => goIssues(''), { kind: 'sm' })) : null))));
    };
};
