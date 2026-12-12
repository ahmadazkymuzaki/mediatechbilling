/** Tautan navigasi ke Google Maps / Google Earth Web (hanya URL publik resmi, tanpa API key). */
function navLinks(lat, lng) {
    const la = Number(lat); const ln = Number(lng);
    if (!Number.isFinite(la) || !Number.isFinite(ln)) return null;
    const c = `${la.toFixed(6)},${ln.toFixed(6)}`;
    return {
        google_maps: `https://www.google.com/maps/search/?api=1&query=${c}`,
        directions: `https://www.google.com/maps/dir/?api=1&destination=${c}&travelmode=driving`,
        street_view: `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${c}`,
        earth_web: `https://earth.google.com/web/search/${c}`
    };
}
module.exports = { navLinks };
