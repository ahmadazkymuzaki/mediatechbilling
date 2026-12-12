/**
 * Adapter KML. Parsing memakai cheerio (xmlMode) tanpa memproses DTD/entitas eksternal.
 * Dokumen berisi DOCTYPE/ENTITY ditolak (perlindungan XXE & billion-laughs).
 */
const cheerio = require('cheerio');
const { splitAttributes, safeProps, layerFromName, xmlEsc, FOLDER_BY_LAYER } = require('./common');

const MAX_PLACEMARKS = 50000;

function parseCoords(text) {
    return String(text || '').trim().split(/\s+/).filter(Boolean).map((t) => {
        const [lng, lat] = t.split(',');
        return [Number(lng), Number(lat)];
    });
}
const closeRing = (r) => (r.length && (r[0][0] !== r[r.length - 1][0] || r[0][1] !== r[r.length - 1][1]) ? [...r, r[0]] : r);

function geometryOf($, el) {
    const e = $(el);
    const parts = [];
    e.find('Point, LineString, Polygon').each((i, g) => {
        const tag = g.tagName;
        // abaikan geometri bersarang yang bukan milik elemen ini (mis. Polygon di dalam MultiGeometry sudah dicakup)
        const gE = $(g);
        if (tag === 'Point') parts.push({ type: 'Point', coordinates: parseCoords(gE.children('coordinates').text())[0] });
        else if (tag === 'LineString') parts.push({ type: 'LineString', coordinates: parseCoords(gE.children('coordinates').text()) });
        else if (tag === 'Polygon') {
            const rings = [closeRing(parseCoords(gE.children('outerBoundaryIs').find('coordinates').first().text()))];
            gE.children('innerBoundaryIs').each((j, ib) => rings.push(closeRing(parseCoords($(ib).find('coordinates').first().text()))));
            parts.push({ type: 'Polygon', coordinates: rings });
        }
    });
    if (parts.length === 0) return null;
    if (parts.length === 1) return parts[0];
    const types = new Set(parts.map((p) => p.type));
    if (types.size === 1) {
        const t = parts[0].type;
        return { type: `Multi${t}`, coordinates: parts.map((p) => p.coordinates) };
    }
    return { type: '__mixed__', coordinates: [] };
}

function parse(text) {
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('KML ditolak: mengandung DOCTYPE/ENTITY');
    const $ = cheerio.load(text, { xmlMode: true, decodeEntities: true });
    if ($('kml').length === 0) throw new Error('Bukan dokumen KML');
    const out = [];
    $('Placemark').each((i, el) => {
        if (out.length >= MAX_PLACEMARKS) return false;
        const e = $(el);
        const attrs = {};
        e.children('ExtendedData').find('Data').each((j, d) => { attrs[$(d).attr('name')] = $(d).children('value').text(); });
        e.children('ExtendedData').find('SimpleData').each((j, d) => { attrs[$(d).attr('name')] = $(d).text(); });
        const s = splitAttributes(attrs);
        // layer dari nama Folder terdekat bila tidak ada di ExtendedData
        if (!s.layer_code) {
            let p = $(el).parent();
            while (p.length && !s.layer_code) {
                if (p.get(0).tagName === 'Folder') s.layer_code = layerFromName(p.children('name').first().text());
                p = p.parent();
            }
        }
        const name = e.children('name').first().text().trim();
        const desc = e.children('description').first().text().trim();
        const geom = geometryOf($, el);
        out.push({ ...s, name: s.name || name || null, description: s.description || (desc ? desc.slice(0, 2000) : null), geometry: geom, _index: out.length + 1 });
    });
    return out;
}

// '#rrggbb' -> 'aabbggrr'
const kmlColor = (hex, alpha = 'ff') => {
    const h = String(hex || '#3b82f6').replace('#', '').padEnd(6, '0');
    return `${alpha}${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`;
};

function coordsStr(c) { return c.map((p) => `${p[0]},${p[1]},0`).join(' '); }
function geomXml(g) {
    switch (g.type) {
        case 'Point': return `<Point><coordinates>${g.coordinates[0]},${g.coordinates[1]},0</coordinates></Point>`;
        case 'LineString': return `<LineString><tessellate>1</tessellate><coordinates>${coordsStr(g.coordinates)}</coordinates></LineString>`;
        case 'Polygon': {
            const [outer, ...inner] = g.coordinates;
            return `<Polygon><tessellate>1</tessellate><outerBoundaryIs><LinearRing><coordinates>${coordsStr(outer)}</coordinates></LinearRing></outerBoundaryIs>${inner.map((r) => `<innerBoundaryIs><LinearRing><coordinates>${coordsStr(r)}</coordinates></LinearRing></innerBoundaryIs>`).join('')}</Polygon>`;
        }
        case 'MultiPoint': return `<MultiGeometry>${g.coordinates.map((c) => geomXml({ type: 'Point', coordinates: c })).join('')}</MultiGeometry>`;
        case 'MultiLineString': return `<MultiGeometry>${g.coordinates.map((c) => geomXml({ type: 'LineString', coordinates: c })).join('')}</MultiGeometry>`;
        case 'MultiPolygon': return `<MultiGeometry>${g.coordinates.map((c) => geomXml({ type: 'Polygon', coordinates: c })).join('')}</MultiGeometry>`;
        default: return '';
    }
}

/**
 * features: keluaran repository. layers: [{layer_code, layer_name, color}] untuk gaya.
 * maskNames: samarkan nama pelanggan (wajib true untuk tautan publik, lihat M2).
 */
function build(features, { layers = [], documentName = 'MediaTech GIS', maskNames = false } = {}) {
    const colorOf = Object.fromEntries(layers.map((l) => [l.layer_code, l.color]));
    const grouped = new Map();
    features.forEach((f) => {
        const k = f.properties.layer || 'imported';
        if (!grouped.has(k)) grouped.set(k, []);
        grouped.get(k).push(f);
    });
    let styles = '';
    grouped.forEach((_, layer) => {
        const c = colorOf[layer] || '#3b82f6';
        styles += `<Style id="n-${xmlEsc(layer)}"><IconStyle><color>${kmlColor(c)}</color><scale>1.0</scale><Icon><href>http://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle><LabelStyle><scale>0.8</scale></LabelStyle><LineStyle><color>${kmlColor(c)}</color><width>3</width></LineStyle><PolyStyle><color>${kmlColor(c, '55')}</color></PolyStyle></Style>`;
        styles += `<Style id="h-${xmlEsc(layer)}"><IconStyle><color>${kmlColor(c)}</color><scale>1.3</scale><Icon><href>http://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle><LineStyle><color>${kmlColor(c)}</color><width>5</width></LineStyle><PolyStyle><color>${kmlColor(c, '88')}</color></PolyStyle></Style>`;
        styles += `<StyleMap id="s-${xmlEsc(layer)}"><Pair><key>normal</key><styleUrl>#n-${xmlEsc(layer)}</styleUrl></Pair><Pair><key>highlight</key><styleUrl>#h-${xmlEsc(layer)}</styleUrl></Pair></StyleMap>`;
    });
    let body = '';
    grouped.forEach((items, layer) => {
        body += `<Folder><name>${xmlEsc(FOLDER_BY_LAYER[layer] || layer)}</name>`;
        for (const f of items) {
            const p = f.properties;
            const masked = maskNames && layer === 'customers';
            const extra = safeProps(p);
            ['uuid', 'layer', 'code', 'name', 'description', 'status', 'revision', 'source_type', 'source_id', 'updated_at'].forEach((k) => delete extra[k]);
            const data = { uuid: p.uuid, layer, code: p.code, status: p.status, revision: p.revision, source_type: p.source_type, source_id: p.source_id, ...extra };
            const ext = Object.entries(data).filter(([, v]) => v !== undefined && v !== null && v !== '')
                .map(([k, v]) => `<Data name="${xmlEsc(k)}"><value>${xmlEsc(v)}</value></Data>`).join('');
            body += `<Placemark><name>${xmlEsc(masked ? 'Pelanggan' : p.name)}</name>${p.description ? `<description>${xmlEsc(p.description)}</description>` : ''}<styleUrl>#s-${xmlEsc(layer)}</styleUrl><ExtendedData>${ext}</ExtendedData>${geomXml(f.geometry)}</Placemark>`;
        }
        body += '</Folder>';
    });
    return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${xmlEsc(documentName)}</name>${styles}${body}</Document></kml>`;
}

module.exports = { parse, build };
