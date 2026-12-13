/**
 * FNMS Phase I — Google Earth (KML/KMZ/GeoJSON) Export, Import Preview & QR Code Service.
 */
const { PassThrough } = require('stream');
const archiver = require('../utils/archiverCompat');
const QRCode = require('qrcode');
const mapLayers = require('../utils/mapLayers');

const DEFAULT_EXPORT_LAYERS = ['metro', 'router', 'olt', 'odc', 'odp', 'closures', 'splitters', 'poles', 'backbone', 'cables', 'outages'];

function escXml(v) {
    return String(v === null || v === undefined ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

async function exportLayersToGeoJson(db, layerNames = DEFAULT_EXPORT_LAYERS) {
    const requested = (Array.isArray(layerNames) && layerNames.length ? layerNames : DEFAULT_EXPORT_LAYERS)
        .filter(l => mapLayers.LAYERS.includes(l));
    const features = [];
    for (const layerName of requested) {
        const feats = await mapLayers.loadLayer(db, layerName);
        for (const f of feats) {
            features.push({
                type: 'Feature',
                geometry: f.geometry,
                properties: {
                    layer: layerName,
                    ...(f.properties || {})
                }
            });
        }
    }
    return {
        type: 'FeatureCollection',
        generated_at: new Date().toISOString(),
        features
    };
}

function geoJsonToKml(featureCollection, docName = 'MediaTech Billing FNMS') {
    const byLayer = new Map();
    for (const f of (featureCollection.features || [])) {
        const layer = (f.properties && f.properties.layer) || 'other';
        if (!byLayer.has(layer)) byLayer.set(layer, []);
        byLayer.get(layer).push(f);
    }

    const styles = `
    <Style id="st_point"><IconStyle><scale>1.0</scale></IconStyle></Style>
    <Style id="st_feeder"><LineStyle><color>ffed3a7c</color><width>4</width></LineStyle></Style>
    <Style id="st_dist"><LineStyle><color>ffc78402</color><width>3</width></LineStyle></Style>
    <Style id="st_drop"><LineStyle><color>ff699605</color><width>2</width></LineStyle></Style>
    <Style id="st_issue"><LineStyle><color>ff2626dc</color><width>4</width></LineStyle></Style>`;

    const folders = [];
    for (const [layer, feats] of byLayer.entries()) {
        const placemarks = [];
        for (const f of feats) {
            if (!f.geometry || !f.geometry.coordinates) continue;
            const p = f.properties || {};
            const title = p.name || p.title || p.code || `${layer}#${p.id || ''}`;
            const descRows = Object.entries(p)
                .filter(([k, v]) => v !== null && v !== undefined && k !== 'layer')
                .map(([k, v]) => `${k}: ${v}`)
                .join('\n');

            if (f.geometry.type === 'Point') {
                const [lng, lat] = f.geometry.coordinates;
                placemarks.push(`      <Placemark>
        <name>${escXml(title)}</name>
        <description>${escXml(descRows)}</description>
        <styleUrl>#st_point</styleUrl>
        <Point><coordinates>${lng},${lat},0</coordinates></Point>
      </Placemark>`);
            } else if (f.geometry.type === 'LineString') {
                const coords = f.geometry.coordinates.map(c => `${c[0]},${c[1]},0`).join(' ');
                const st = String(p.status || '').toLowerCase();
                const isIssue = ['damaged', 'disconnected', 'inactive', 'cut'].includes(st);
                const styleId = isIssue ? 'st_issue' : (p.tier === 'feeder' ? 'st_feeder' : (p.tier === 'distribution' ? 'st_dist' : 'st_drop'));
                placemarks.push(`      <Placemark>
        <name>${escXml(title)}</name>
        <description>${escXml(descRows)}</description>
        <styleUrl>#${styleId}</styleUrl>
        <LineString><tessellate>1</tessellate><coordinates>${coords}</coordinates></LineString>
      </Placemark>`);
            }
        }
        folders.push(`    <Folder>
      <name>${escXml(layer.toUpperCase())}</name>
${placemarks.join('\n')}
    </Folder>`);
    }

    return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>${escXml(docName)}</name>${styles}
${folders.join('\n')}
  </Document>
</kml>`;
}

async function exportLayersToKmzBuffer(db, layerNames = DEFAULT_EXPORT_LAYERS, docName = 'MediaTech Billing FNMS') {
    const fc = await exportLayersToGeoJson(db, layerNames);
    const kml = geoJsonToKml(fc, docName);
    return new Promise((resolve, reject) => {
        const archive = archiver('zip', { zlib: { level: 9 } });
        const stream = new PassThrough();
        const chunks = [];
        stream.on('data', c => chunks.push(c));
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', reject);
        archive.on('error', reject);
        archive.pipe(stream);
        archive.append(kml, { name: 'doc.kml' });
        archive.finalize();
    });
}

async function generateInfraQrDataUrl(baseUrl, type, id) {
    const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
    const targetUrl = `${cleanBase}/technician/fnms/scan/${encodeURIComponent(type)}/${encodeURIComponent(id)}`;
    const qrDataUrl = await QRCode.toDataURL(targetUrl, { width: 260, margin: 2 });
    return { targetUrl, qrDataUrl };
}

module.exports = {
    DEFAULT_EXPORT_LAYERS,
    exportLayersToGeoJson,
    geoJsonToKml,
    exportLayersToKmzBuffer,
    generateInfraQrDataUrl
};
