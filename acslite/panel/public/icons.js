/* Ikon garis (gaya Lucide, lisensi ISC) dibuat lewat DOM, tanpa innerHTML dan tanpa dependensi. */
(() => {
    'use strict';
    const NS = 'http://www.w3.org/2000/svg';
    const circle = (x, y, r) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
    const PATHS = {
        dashboard: 'M3 3h7v9H3zM14 3h7v5h-7zM14 12h7v9h-7zM3 16h7v5H3z',
        router: 'M4 14h16a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2zM6 17.5h.01M10 17.5h.01M15 10v4M17.8 7.2a4 4 0 0 0-5.7 0M20.6 4.4a8 8 0 0 0-11.3 0',
        alert: 'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01',
        template: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h6',
        sliders: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
        users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' + circle(9, 7, 4) + 'M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8',
        history: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l4 2',
        menu: 'M3 6h18M3 12h18M3 18h18',
        close: 'M18 6 6 18M6 6l12 12',
        left: 'M15 18l-6-6 6-6',
        right: 'M9 18l6-6-6-6',
        down: 'M6 9l6 6 6-6',
        up: 'M18 15l-6-6-6 6',
        search: circle(11, 11, 7) + 'M21 21l-4.3-4.3',
        download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
        refresh: 'M21 12a9 9 0 0 1-15 6.7L3 16M3 21v-5h5M3 12a9 9 0 0 1 15-6.7L21 8M21 3v5h-5',
        logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
        key: circle(7.5, 15.5, 4.5) + 'M10.7 12.3 21 2M16 7l3 3M14 9l2 2',
        more: circle(12, 5, 1) + circle(12, 12, 1) + circle(12, 19, 1),
        wifi: 'M2 8.8a15 15 0 0 1 20 0M5 12.9a10 10 0 0 1 14 0M8.5 16.4a5 5 0 0 1 7 0M12 20h.01',
        power: 'M18.4 6.6a9 9 0 1 1-12.8 0M12 2v10',
        eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z' + circle(12, 12, 3),
        edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
        trash: 'M3 6h18M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2',
        plus: 'M12 5v14M5 12h14',
        check: 'M22 11v1a10 10 0 1 1-5.9-9.1M9 11l3 3L22 4',
        offline: circle(12, 12, 10) + 'M15 9l-6 6M9 9l6 6',
        activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
        clock: circle(12, 12, 10) + 'M12 6v6l4 2',
        shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
        sidebar: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM9 3v18',
        tag: 'M12 2H2v10l9.3 9.3a2.4 2.4 0 0 0 3.4 0l6.6-6.6a2.4 2.4 0 0 0 0-3.4zM7 7h.01',
        box: 'M21 8l-9-5-9 5v8l9 5 9-5zM3.3 7.8 12 13l8.7-5.2M12 22V13',
        list: 'M9 6h12M9 12h12M9 18h12M3.5 6h.01M3.5 12h.01M3.5 18h.01',
        user: circle(12, 7, 4) + 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2'
    };
    window.icon = (name, size = 18) => {
        const svg = document.createElementNS(NS, 'svg');
        for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'ic' })) svg.setAttribute(k, v);
        const path = document.createElementNS(NS, 'path');
        path.setAttribute('d', PATHS[name] || PATHS.activity);
        svg.append(path);
        return svg;
    };
})();
