/**
 * MediaTech Digital — Compact Compass & 360° Map Rotation Control for Leaflet (leaflet-rotate).
 * Supports:
 *  - Interactive Compass needle (click to reset North 0°)
 *  - Rotate Left (-30°) / Rotate Right (+30°) buttons
 *  - Smooth Right-Click + Drag rotation on desktop (just like Google Maps / MapLibre)
 *  - Shift+Alt+Drag (leaflet-rotate) & 2-finger twist on touch devices
 */
(function () {
    'use strict';

    function injectStyles() {
        if (document.getElementById('mtb-compass-style')) return;
        const style = document.createElement('style');
        style.id = 'mtb-compass-style';
        style.textContent = `
            .mtb-compass-ctrl {
                display: flex;
                flex-direction: column;
                align-items: center;
                gap: 2px;
                background: rgba(255, 255, 255, 0.96);
                border: 1px solid #cbd5e1;
                border-radius: 8px;
                padding: 3px;
                box-shadow: 0 2px 8px rgba(15, 23, 42, 0.18);
                user-select: none;
            }
            [data-theme="dark"] .mtb-compass-ctrl {
                background: rgba(15, 23, 42, 0.92);
                border-color: rgba(255, 255, 255, 0.16);
                color: #e2e8f0;
            }
            .mtb-compass-btn {
                width: 28px;
                height: 26px;
                border: none;
                border-radius: 6px;
                background: transparent;
                color: #334155;
                display: flex;
                align-items: center;
                justify-content: center;
                cursor: pointer;
                padding: 0;
                font-size: 12px;
                transition: background .12s ease, color .12s ease;
            }
            [data-theme="dark"] .mtb-compass-btn { color: #cbd5e1; }
            .mtb-compass-btn:hover { background: #eef2ff; color: #4f46e5; }
            [data-theme="dark"] .mtb-compass-btn:hover { background: rgba(99, 102, 241, 0.2); color: #a5b4fc; }
            .mtb-compass-dial {
                width: 28px;
                height: 28px;
                border: 1px solid #e2e8f0;
                border-radius: 50%;
                background: #f8fafc;
                display: flex;
                align-items: center;
                justify-content: center;
                cursor: pointer;
                padding: 0;
                position: relative;
                transition: border-color .15s ease;
            }
            [data-theme="dark"] .mtb-compass-dial {
                background: #1e293b;
                border-color: rgba(255, 255, 255, 0.18);
            }
            .mtb-compass-dial:hover { border-color: #4f46e5; }
            .mtb-compass-needle {
                width: 18px;
                height: 18px;
                transition: transform 0.12s ease-out;
                display: block;
            }
            .mtb-compass-deg {
                font-size: 9px;
                font-weight: 700;
                color: #64748b;
                line-height: 1;
                padding: 1px 0 2px;
                font-variant-numeric: tabular-nums;
            }
            [data-theme="dark"] .mtb-compass-deg { color: #94a3b8; }
        `;
        document.head.appendChild(style);
    }

    function normalizeDeg(deg) {
        let d = Math.round(Number(deg) || 0) % 360;
        if (d < 0) d += 360;
        return d;
    }

    function cardinalLabel(deg) {
        const dirs = ['U', 'TL', 'T', 'TG', 'S', 'BD', 'B', 'BL'];
        return dirs[Math.round(normalizeDeg(deg) / 45) % 8];
    }

    function attach(map, options) {
        if (!map || typeof map.setBearing !== 'function') {
            return null;
        }
        injectStyles();

        const opts = Object.assign({ position: 'bottomright', step: 30 }, options || {});

        const CompassControl = L.Control.extend({
            options: { position: opts.position },
            onAdd: function () {
                const wrap = L.DomUtil.create('div', 'mtb-compass-ctrl leaflet-bar');
                L.DomEvent.disableClickPropagation(wrap);
                L.DomEvent.disableScrollPropagation(wrap);

                const btnLeft = L.DomUtil.create('button', 'mtb-compass-btn', wrap);
                btnLeft.type = 'button';
                btnLeft.title = 'Putar Kiri (-30°)';
                btnLeft.innerHTML = '<i class="fas fa-undo"></i>';

                const dial = L.DomUtil.create('button', 'mtb-compass-dial', wrap);
                dial.type = 'button';
                dial.title = 'Kompas — Klik untuk reset ke Utara (0°). Klik-kanan + geser di peta untuk putar bebas.';
                dial.innerHTML = `
                    <svg class="mtb-compass-needle" viewBox="0 0 24 24" aria-hidden="true">
                        <polygon points="12,2 16,12 12,10 8,12" fill="#ef4444"/>
                        <polygon points="12,22 16,12 12,14 8,12" fill="#94a3b8"/>
                        <circle cx="12" cy="12" r="2" fill="#0f172a"/>
                    </svg>
                `;

                const degLabel = L.DomUtil.create('div', 'mtb-compass-deg', wrap);
                degLabel.textContent = '0° U';

                const btnRight = L.DomUtil.create('button', 'mtb-compass-btn', wrap);
                btnRight.type = 'button';
                btnRight.title = 'Putar Kanan (+30°)';
                btnRight.innerHTML = '<i class="fas fa-redo"></i>';

                const needle = dial.querySelector('.mtb-compass-needle');

                const syncVisual = () => {
                    const b = normalizeDeg(typeof map.getBearing === 'function' ? map.getBearing() : 0);
                    if (needle) needle.style.transform = `rotate(${b}deg)`;
                    degLabel.textContent = `${b}° ${cardinalLabel(b)}`;
                };

                btnLeft.addEventListener('click', () => {
                    const cur = typeof map.getBearing === 'function' ? map.getBearing() : 0;
                    map.setBearing(normalizeDeg(cur - opts.step));
                    syncVisual();
                });

                btnRight.addEventListener('click', () => {
                    const cur = typeof map.getBearing === 'function' ? map.getBearing() : 0;
                    map.setBearing(normalizeDeg(cur + opts.step));
                    syncVisual();
                });

                dial.addEventListener('click', () => {
                    map.setBearing(0);
                    syncVisual();
                });

                map.on('rotate', syncVisual);
                syncVisual();

                // Right-click + drag on map for smooth 360° free rotation on desktop
                const container = map.getContainer();
                let rotating = false;
                let startX = 0;
                let startBearing = 0;

                const onContextMenu = (e) => {
                    if (rotating) e.preventDefault();
                };
                const onMouseDown = (e) => {
                    if (e.button === 2) {
                        rotating = true;
                        startX = e.clientX;
                        startBearing = typeof map.getBearing === 'function' ? map.getBearing() : 0;
                        container.style.cursor = 'grabbing';
                        e.preventDefault();
                    }
                };
                const onMouseMove = (e) => {
                    if (!rotating) return;
                    const delta = (e.clientX - startX) * 0.45;
                    map.setBearing(normalizeDeg(startBearing + delta));
                    syncVisual();
                };
                const onMouseUp = () => {
                    if (!rotating) return;
                    rotating = false;
                    container.style.cursor = '';
                };

                container.addEventListener('mousedown', onMouseDown);
                container.addEventListener('contextmenu', (e) => e.preventDefault());
                window.addEventListener('mousemove', onMouseMove);
                window.addEventListener('mouseup', onMouseUp);

                wrap._cleanupCompass = () => {
                    container.removeEventListener('mousedown', onMouseDown);
                    container.removeEventListener('contextmenu', onContextMenu);
                    window.removeEventListener('mousemove', onMouseMove);
                    window.removeEventListener('mouseup', onMouseUp);
                };

                return wrap;
            },
            onRemove: function (m) {
                const el = this.getContainer();
                if (el && typeof el._cleanupCompass === 'function') el._cleanupCompass();
            }
        });

        const ctrl = new CompassControl();
        ctrl.addTo(map);
        return ctrl;
    }

    window.MTBMapCompass = { attach: attach };
})();
