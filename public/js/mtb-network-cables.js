/**
 * MediaTech Billing — Unified FTTH Cable Topology, Lightweight Data-Flow & Zoom-Adaptive Map Engine
 * - Merender hierarki kabel lengkap (Feeder OLT->ODC/ODP, Distribusi ODC->ODP, Sub-ODP ODP->ODP, Dropcore ODP->Pelanggan)
 *   menggunakan dedicated SVG panes agar selalu tajam, kontras di peta terang (GIS) maupun gelap/satelit (NOC),
 *   dan kompatibel penuh dengan edit rute Leaflet-Geoman.
 * - Animasi paket data mengalir searah (Hulu -> Hilir) murni via CSS stroke-dashoffset (0 loop requestAnimationFrame JS,
 *   0 DOM marker bergerak, otomatis jeda saat pan/zoom, otomatis disederhanakan saat zoom jauh).
 * - Ukuran marker & ketebalan kabel otomatis menyesuaikan level zoom agar peta selalu rapi dan proporsional.
 */
(function (window) {
    'use strict';

    var ANIM_STORAGE_KEY = 'mtb_cable_anim';
    var MAX_ANIMATED_DROPCORES = 260;

    function esc(v) {
        return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function isAnimEnabled() {
        try {
            var v = window.localStorage.getItem(ANIM_STORAGE_KEY);
            return v === null ? true : v === '1';
        } catch (e) {
            return true;
        }
    }

    function saveAnimPref(on) {
        try { window.localStorage.setItem(ANIM_STORAGE_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
    }

    function normalizeLatLngs(coords) {
        if (typeof coords === 'string') {
            try { coords = JSON.parse(coords); } catch (e) { coords = null; }
        }
        if (!Array.isArray(coords)) return [];
        var out = [];
        for (var i = 0; i < coords.length; i++) {
            var p = coords[i];
            var la, lo;
            if (Array.isArray(p) && p.length >= 2) {
                la = Number(p[0]);
                lo = Number(p[1]);
            } else if (p && typeof p === 'object') {
                la = Number(p.lat !== undefined ? p.lat : p.latitude);
                lo = Number(p.lng !== undefined ? p.lng : p.longitude);
            }
            if (Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180 && !(la === 0 && lo === 0)) {
                out.push([la, lo]);
            }
        }
        return out;
    }

    function markerScaleForZoom(z) {
        if (!Number.isFinite(z)) return 0.9;
        if (z <= 11) return 0.56;
        if (z === 12) return 0.64;
        if (z === 13) return 0.72;
        if (z === 14) return 0.80;
        if (z === 15) return 0.88;
        if (z === 16) return 0.95;
        if (z === 17) return 1.00;
        if (z === 18) return 1.05;
        return 1.10;
    }

    function clusterScaleForZoom(z) {
        if (!Number.isFinite(z)) return 0.92;
        if (z <= 12) return 0.80;
        if (z <= 14) return 0.88;
        if (z <= 16) return 0.95;
        return 1.0;
    }

    function zoomTierOf(z) {
        if (z <= 13) return 'far';
        if (z <= 15) return 'mid';
        if (z <= 17) return 'near';
        return 'detail';
    }

    function weightsFor(z, tier, isOffline) {
        var zoom = Number.isFinite(z) ? z : 15;
        var base;
        if (tier === 'feeder') {
            base = zoom <= 13 ? 3.2 : (zoom <= 15 ? 4.0 : (zoom <= 17 ? 4.8 : 5.6));
        } else if (tier === 'distribution' || tier === 'backbone') {
            base = zoom <= 13 ? 2.6 : (zoom <= 15 ? 3.4 : (zoom <= 17 ? 4.2 : 5.0));
        } else if (tier === 'subodp') {
            base = zoom <= 13 ? 2.2 : (zoom <= 15 ? 2.9 : (zoom <= 17 ? 3.6 : 4.3));
        } else {
            // dropcore (ODP -> Pelanggan)
            base = zoom <= 13 ? 1.6 : (zoom <= 15 ? 2.2 : (zoom <= 17 ? 2.8 : 3.4));
        }
        if (isOffline && tier === 'dropcore') base = Math.max(1.5, base - 0.2);
        return {
            core: Number(base.toFixed(2)),
            casing: Number((base + (zoom <= 13 ? 1.4 : 2.0)).toFixed(2)),
            flow: Number(Math.max(1.4, base * 0.62).toFixed(2))
        };
    }

    function paletteFor(tier, status, darkMode) {
        var st = String(status || '').toLowerCase();
        var isOffline = st === 'disconnected' || st === 'offline' || st === 'inactive' || st === 'damaged' || st === 'cut';
        var isWarning = st === 'warning' || st === 'maintenance' || st === 'suspended' || st === 'isolated';

        if (isOffline) {
            return {
                core: darkMode ? '#f87171' : '#dc2626',
                flow: null,
                dashArray: '7 6',
                opacity: 0.92,
                isOffline: true,
                statusKey: 'offline'
            };
        }
        if (isWarning) {
            return {
                core: darkMode ? '#fbbf24' : '#d97706',
                flow: '#fef3c7',
                dashArray: null,
                opacity: 0.9,
                isOffline: false,
                statusKey: 'warning'
            };
        }

        if (tier === 'feeder') {
            return {
                core: darkMode ? '#a855f7' : '#7c3aed',
                flow: '#f5d0fe',
                dashArray: null,
                opacity: 0.94,
                isOffline: false,
                statusKey: 'online'
            };
        }
        if (tier === 'distribution' || tier === 'backbone') {
            return {
                core: darkMode ? '#38bdf8' : '#0284c7',
                flow: '#e0f2fe',
                dashArray: null,
                opacity: 0.92,
                isOffline: false,
                statusKey: 'online'
            };
        }
        if (tier === 'subodp') {
            return {
                core: darkMode ? '#818cf8' : '#4f46e5',
                flow: '#e0e7ff',
                dashArray: null,
                opacity: 0.9,
                isOffline: false,
                statusKey: 'online'
            };
        }
        // dropcore (ODP -> Pelanggan)
        return {
            core: darkMode ? '#10b981' : '#059669',
            flow: darkMode ? '#bbf7d0' : '#ecfdf5',
            dashArray: null,
            opacity: 0.88,
            isOffline: false,
            statusKey: 'online'
        };
    }

    function resolveDropcoreStatus(cable, onuDevices) {
        var st = String(cable.status || '').toLowerCase();
        var cst = String(cable.customer_status || '').toLowerCase();
        if (st === 'disconnected' || st === 'damaged' || st === 'cut' || cst === 'inactive' || cst === 'deleted') {
            return 'disconnected';
        }
        if (st === 'warning' || st === 'maintenance' || cst === 'suspended' || cst === 'isolated') {
            return 'warning';
        }
        // Cocokkan ONU spesifik milik pelanggan ini (BUKAN berdasarkan odpName yang membuat satu ODP ikut merah!)
        if (Array.isArray(onuDevices) && onuDevices.length > 0) {
            var targetName = String(cable.customer_name || cable.to || cable.to_customer || '').trim().toLowerCase();
            if (targetName) {
                for (var i = 0; i < onuDevices.length; i++) {
                    var onu = onuDevices[i];
                    var onuCust = String(onu.customerName || '').trim().toLowerCase();
                    if (onuCust && onuCust === targetName) {
                        if (String(onu.status || '').toLowerCase() === 'offline') return 'disconnected';
                        break;
                    }
                }
            }
        }
        return 'connected';
    }

    function createController(map, opts) {
        opts = opts || {};
        var container = map.getContainer();
        var records = [];
        var moveTimer = null;
        var darkBasemap = false;

        function ensurePane(name, zIndex, noPointer) {
            var pane = map.getPane(name);
            if (!pane) {
                pane = map.createPane(name, map._rotatePane || undefined);
                pane.style.zIndex = String(zIndex);
                if (noPointer) pane.style.pointerEvents = 'none';
            }
            return pane;
        }

        ensurePane('mtbCableCasingPane', 380, true);
        ensurePane('mtbDropcorePane', 390, false);
        ensurePane('mtbBackbonePane', 395, false);
        ensurePane('mtbCableFlowPane', 398, true);

        var renderers = {
            casing: L.svg({ pane: 'mtbCableCasingPane', padding: 0.6 }),
            dropcore: L.svg({ pane: 'mtbDropcorePane', padding: 0.6 }),
            backbone: L.svg({ pane: 'mtbBackbonePane', padding: 0.6 }),
            flow: L.svg({ pane: 'mtbCableFlowPane', padding: 0.6 })
        };

        map.on('rotate', function () {
            Object.keys(renderers).forEach(function (k) {
                var r = renderers[k];
                if (r && r._map && typeof r._update === 'function') {
                    try { r._update(); } catch (_) {}
                }
            });
        });

        function applyAnimClass() {
            if (!container) return;
            container.classList.toggle('mtb-anim-off', !isAnimEnabled());
        }

        function setBasemapMode(mode) {
            darkBasemap = (mode === 'dark' || mode === 'satellite');
            if (container) {
                container.classList.remove('mtb-basemap-light', 'mtb-basemap-dark', 'mtb-basemap-satellite');
                container.classList.add('mtb-basemap-' + (mode || 'light'));
            }
            refreshStyles();
        }

        function pruneRemovedRecords() {
            if (!records.length) return;
            var kept = [];
            for (var i = 0; i < records.length; i++) {
                if (map.hasLayer(records[i].core)) kept.push(records[i]);
            }
            records = kept;
        }

        function refreshStyles() {
            pruneRemovedRecords();
            var z = map.getZoom();
            for (var i = 0; i < records.length; i++) {
                var rec = records[i];
                var pal = paletteFor(rec.tier, rec.status, darkBasemap);
                var w = weightsFor(z, rec.tier, pal.isOffline);
                if (rec.casing) rec.casing.setStyle({ weight: w.casing });
                rec.core.setStyle({
                    color: pal.core,
                    weight: w.core,
                    opacity: pal.opacity,
                    dashArray: pal.dashArray
                });
                if (rec.flow) {
                    rec.flow.setStyle({
                        color: pal.flow || '#ffffff',
                        weight: w.flow,
                        opacity: darkBasemap ? 0.95 : 0.92
                    });
                }
            }
        }

        function syncZoom() {
            var z = map.getZoom();
            if (container) {
                container.style.setProperty('--mtb-mk', markerScaleForZoom(z).toFixed(3));
                container.style.setProperty('--mtb-cluster-mk', clusterScaleForZoom(z).toFixed(3));
                container.setAttribute('data-zoom-tier', zoomTierOf(z));
            }
            refreshStyles();
        }

        function onMoveStart() {
            clearTimeout(moveTimer);
            if (container) container.classList.add('mtb-map-moving');
        }

        function onMoveEnd() {
            clearTimeout(moveTimer);
            moveTimer = setTimeout(function () {
                if (container) container.classList.remove('mtb-map-moving');
            }, 90);
        }

        map.on('zoomend', syncZoom);
        map.on('movestart zoomstart', onMoveStart);
        map.on('moveend zoomend', onMoveEnd);

        applyAnimClass();
        syncZoom();

        function clearTierRecords(group) {
            records = records.filter(function (r) { return r.group !== group; });
        }

        function drawCables(list, targetGroup, options) {
            if (!targetGroup || !Array.isArray(list)) return;
            options = options || {};
            var isBackboneGroup = !!options.isBackbone;
            var hideSuspect = options.hideSuspect !== false;
            var onuDevices = options.onuDevices || null;
            var onCableClick = options.onClick || null;
            var onCableEdit = options.onEdit || null;

            clearTierRecords(targetGroup);
            var z = map.getZoom();
            var animatedDropCount = 0;

            for (var i = 0; i < list.length; i++) {
                var cable = list[i];
                if (hideSuspect && cable.suspect) continue;

                var latlngs = normalizeLatLngs(cable.coordinates);
                if (latlngs.length < 2 && cable.start_lat && cable.start_lng && cable.end_lat && cable.end_lng) {
                    latlngs = normalizeLatLngs([[cable.start_lat, cable.start_lng], [cable.end_lat, cable.end_lng]]);
                }
                if (latlngs.length < 2) continue;

                var tier = cable.tier || (isBackboneGroup ? 'backbone' : 'dropcore');
                var status = isBackboneGroup
                    ? (cable.status || 'active')
                    : resolveDropcoreStatus(cable, onuDevices);

                var pal = paletteFor(tier, status, darkBasemap);
                var w = weightsFor(z, tier, pal.isOffline);

                // 1. Casing / Halo bawah (non-interaktif, diabaikan Geoman)
                var casing = L.polyline(latlngs, {
                    renderer: renderers.casing,
                    pane: 'mtbCableCasingPane',
                    weight: w.casing,
                    interactive: false,
                    pmIgnore: true,
                    snapIgnore: true,
                    className: 'mtb-cable-casing'
                });
                targetGroup.addLayer(casing);

                // 2. Kabel Inti (interaktif & dapat diedit titik belokannya oleh Geoman)
                var core = L.polyline(latlngs, {
                    renderer: isBackboneGroup ? renderers.backbone : renderers.dropcore,
                    pane: isBackboneGroup ? 'mtbBackbonePane' : 'mtbDropcorePane',
                    color: pal.core,
                    weight: w.core,
                    opacity: pal.opacity,
                    dashArray: pal.dashArray,
                    lineCap: 'round',
                    lineJoin: 'round',
                    className: 'mtb-cable-core tier-' + tier + ' status-' + pal.statusKey
                });
                targetGroup.addLayer(core);

                // 3. Overlay Animasi Aliran Data (CSS stroke-dashoffset searah Hulu -> Hilir)
                var flow = null;
                var allowFlow = !pal.isOffline && pal.flow && (tier !== 'dropcore' || animatedDropCount < MAX_ANIMATED_DROPCORES);
                if (allowFlow) {
                    if (tier === 'dropcore') animatedDropCount++;
                    flow = L.polyline(latlngs, {
                        renderer: renderers.flow,
                        pane: 'mtbCableFlowPane',
                        color: pal.flow,
                        weight: w.flow,
                        opacity: darkBasemap ? 0.95 : 0.92,
                        interactive: false,
                        pmIgnore: true,
                        snapIgnore: true,
                        className: 'mtb-cable-flow tier-' + tier
                    });
                    targetGroup.addLayer(flow);
                }

                // Sinkronkan posisi casing & flow saat kabel digeser/dibengkokkan dengan Geoman
                (function (cableItem, coreLine, casingLine, flowLine, effStatus, effTier) {
                    var syncCompanionGeometry = function () {
                        var pts = coreLine.getLatLngs();
                        if (casingLine) casingLine.setLatLngs(pts);
                        if (flowLine) flowLine.setLatLngs(pts);
                    };
                    coreLine.on('pm:markerdrag pm:vertexadded pm:vertexremoved pm:drag', syncCompanionGeometry);
                    coreLine.on('pm:edit pm:dragend', function (e) {
                        syncCompanionGeometry();
                        if (typeof onCableEdit === 'function') {
                            onCableEdit(cableItem, (e && e.layer ? e.layer : coreLine).getLatLngs());
                        }
                    });
                    coreLine.on('pm:remove', function () {
                        if (casingLine && targetGroup.hasLayer(casingLine)) targetGroup.removeLayer(casingLine);
                        if (flowLine && targetGroup.hasLayer(flowLine)) targetGroup.removeLayer(flowLine);
                    });
                    if (typeof onCableClick === 'function') {
                        coreLine.on('click', function (ev) {
                            onCableClick(cableItem, effStatus, effTier, ev);
                        });
                    }
                })(cable, core, casing, flow, status, tier);

                records.push({
                    group: targetGroup,
                    tier: tier,
                    status: status,
                    casing: casing,
                    core: core,
                    flow: flow
                });
            }
        }

        return {
            drawCables: drawCables,
            setBasemapMode: setBasemapMode,
            syncZoom: syncZoom,
            refreshStyles: refreshStyles,
            setAnimEnabled: function (on) {
                saveAnimPref(!!on);
                applyAnimClass();
            },
            isAnimEnabled: isAnimEnabled,
            destroy: function () {
                clearTimeout(moveTimer);
                records = [];
                map.off('zoomend', syncZoom);
                map.off('movestart zoomstart', onMoveStart);
                map.off('moveend zoomend', onMoveEnd);
            }
        };
    }

    // ===== Ikon Marker Proporsional & Adaptif Zoom =====
    var icons = {
        customer: function (status) {
            var st = String(status || 'active').toLowerCase();
            var cls = 'is-customer-active';
            if (st === 'online') cls = 'is-customer-online';
            else if (st === 'inactive' || st === 'deleted' || st === 'offline') cls = 'is-customer-offline';
            else if (st === 'suspended' || st === 'isolated' || st === 'pending_approval') cls = 'is-customer-warning';
            return L.divIcon({
                className: 'mtb-div-icon custom-customer-icon',
                html: '<div class="mtb-pin-anchor"><div class="mtb-pin-body ' + cls + '"><i class="fas fa-home"></i></div></div>',
                iconSize: [22, 22],
                iconAnchor: [11, 22],
                popupAnchor: [0, -21]
            });
        },
        onu: function (status) {
            var isOff = String(status || '').toLowerCase() === 'offline';
            var cls = isOff ? 'is-onu-offline' : 'is-onu-online';
            var ico = isOff ? 'fas fa-wifi-slash' : 'fas fa-wifi';
            return L.divIcon({
                className: 'mtb-div-icon custom-onu-icon',
                html: '<div class="mtb-pin-anchor"><div class="mtb-pin-body ' + cls + '"><i class="' + ico + '"></i></div></div>',
                iconSize: [22, 22],
                iconAnchor: [11, 22],
                popupAnchor: [0, -21]
            });
        },
        odp: function (odp) {
            var o = odp || {};
            var isSplitter = String(o.type || '').toUpperCase() === 'SPLITTER';
            var isSub = !!(o.is_sub_odp || o.parent_odp_id);
            var isInactive = String(o.status || 'active').toLowerCase() !== 'active';
            var cls = 'mtb-node-odp' + (isSub ? ' is-sub-odp' : '') + (isInactive ? ' is-inactive' : '');
            var label = o.code || o.name || '';
            var badge = label ? '<span class="mtb-node-badge">' + esc(label) + '</span>' : '';
            var ico = isSplitter ? 'fas fa-code-branch' : 'fas fa-project-diagram';
            var bgStyle = isSplitter ? ' style="background:#0891b2;border-color:#fff;"' : '';
            return L.divIcon({
                className: 'mtb-div-icon custom-odp-icon',
                html: '<div class="mtb-node-anchor"><div class="' + cls + '"' + bgStyle + '><i class="' + ico + '"></i></div>' + badge + '</div>',
                iconSize: [26, 26],
                iconAnchor: isSplitter ? [-4, 13] : [13, 13],
                popupAnchor: isSplitter ? [17, -14] : [0, -14]
            });
        },
        odc: function (odc) {
            var o = odc || {};
            var label = o.code || o.name || 'ODC';
            var badge = '<span class="mtb-node-badge">' + esc(label) + '</span>';
            return L.divIcon({
                className: 'mtb-div-icon custom-odc-icon',
                html: '<div class="mtb-node-anchor"><div class="mtb-node-odc"><i class="fas fa-sitemap"></i></div>' + badge + '</div>',
                iconSize: [28, 28],
                iconAnchor: [14, 14],
                popupAnchor: [0, -15]
            });
        },
        olt: function (olt) {
            var o = olt || {};
            var label = o.name ? ('OLT ' + o.name) : 'OLT';
            return L.divIcon({
                className: 'mtb-div-icon custom-device-icon',
                html: '<div class="mtb-node-anchor"><div class="mtb-node-olt"><i class="fas fa-server"></i></div><span class="mtb-node-badge">' + esc(label) + '</span></div>',
                iconSize: [30, 30],
                iconAnchor: [15, 15],
                popupAnchor: [0, -16]
            });
        },
        router: function (router) {
            var r = router || {};
            var label = r.name ? ('MikroTik ' + r.name) : 'MikroTik';
            return L.divIcon({
                className: 'mtb-div-icon custom-device-icon',
                html: '<div class="mtb-node-anchor"><div class="mtb-node-router"><i class="bi bi-hdd-rack"></i></div><span class="mtb-node-badge">' + esc(label) + '</span></div>',
                iconSize: [30, 30],
                iconAnchor: [15, 15],
                popupAnchor: [0, -16]
            });
        },
        metro: function (metro) {
            var m = metro || {};
            var label = m.name ? ('Metro ' + m.name) : 'Metro';
            return L.divIcon({
                className: 'mtb-div-icon custom-device-icon',
                html: '<div class="mtb-node-anchor"><div class="mtb-node-metro"><i class="bi bi-globe2"></i></div><span class="mtb-node-badge">' + esc(label) + '</span></div>',
                iconSize: [30, 30],
                iconAnchor: [15, 15],
                popupAnchor: [0, -16]
            });
        },
        ap: function () {
            return L.divIcon({
                className: 'mtb-div-icon custom-device-icon',
                html: '<div class="mtb-node-anchor"><div class="mtb-node-ap"><i class="fas fa-broadcast-tower"></i></div></div>',
                iconSize: [24, 24],
                iconAnchor: [12, 12],
                popupAnchor: [0, -13]
            });
        },
        pole: function () {
            return L.divIcon({
                className: 'mtb-div-icon custom-pole-icon',
                html: '<div class="mtb-node-anchor"><div class="mtb-node-pole"></div></div>',
                iconSize: [14, 14],
                iconAnchor: [7, 7],
                popupAnchor: [0, -8]
            });
        },
        closure: function (closure) {
            var c = closure || {};
            var label = c.code || c.name || 'Closure';
            return L.divIcon({
                className: 'mtb-div-icon custom-device-icon',
                html: '<div class="mtb-node-anchor"><div class="mtb-node-closure"><i class="fas fa-box-open"></i></div><span class="mtb-node-badge">' + esc(label) + '</span></div>',
                iconSize: [26, 26],
                iconAnchor: [13, 13],
                popupAnchor: [0, -14]
            });
        },
        splitter: function (spl) {
            var s = spl || {};
            var label = s.ratio ? ('SPL ' + s.ratio) : (s.name || 'Splitter');
            return L.divIcon({
                className: 'mtb-div-icon custom-device-icon',
                html: '<div class="mtb-node-anchor"><div class="mtb-node-splitter"><i class="fas fa-code-branch"></i></div><span class="mtb-node-badge">' + esc(label) + '</span></div>',
                iconSize: [25, 25],
                iconAnchor: [12, 12],
                popupAnchor: [0, -13]
            });
        },
        outage: function (outage) {
            var o = outage || {};
            var label = o.outage_type || 'Gangguan';
            return L.divIcon({
                className: 'mtb-div-icon custom-device-icon',
                html: '<div class="mtb-node-anchor"><div class="mtb-node-outage"><i class="fas fa-exclamation-triangle"></i></div><span class="mtb-node-badge">' + esc(label) + '</span></div>',
                iconSize: [30, 30],
                iconAnchor: [15, 15],
                popupAnchor: [0, -16]
            });
        }
    };

    function createClusterIcon(cluster, variant) {
        var count = cluster.getChildCount();
        var size = count > 100 ? 46 : (count > 30 ? 40 : 34);
        var cls = 'marker-cluster-custom' + (variant === 'odp' ? ' marker-cluster-odp' : '');
        return new L.DivIcon({
            html: '<div><span>' + count + '</span></div>',
            className: cls,
            iconSize: new L.Point(size, size)
        });
    }

    function tierLabel(tier, fallbackType) {
        if (tier === 'feeder') return 'Feeder Backbone (OLT → ODC/ODP)';
        if (tier === 'distribution') return 'Distribusi (ODC → ODP)';
        if (tier === 'subodp') return 'Jalur Sub-ODP (ODP → ODP)';
        if (tier === 'dropcore') return 'Dropcore (ODP → Pelanggan)';
        return fallbackType || 'Backbone Fiber';
    }

    window.MTBNetworkMap = {
        setup: createController,
        icons: icons,
        createClusterIcon: createClusterIcon,
        tierLabel: tierLabel,
        isAnimEnabled: isAnimEnabled,
        setAnimEnabled: saveAnimPref
    };
})(window);
