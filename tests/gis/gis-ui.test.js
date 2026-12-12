const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');

const ROOT = path.join(__dirname, '../..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('view GIS Integration dapat dikompilasi dan memakai berkas JS/CSS terpisah (tanpa data inline)', () => {
    const src = read('views/admin/network/gis-integration.ejs');
    ejs.compile(src, { filename: path.join(ROOT, 'views/admin/network/gis-integration.ejs') });
    assert.ok(src.includes('/js/gis-integration.js') && src.includes('/css/gis-integration.css'));
    assert.ok(!/<script>[\s\S]*?<\/script>/.test(src), 'tidak ada skrip inline');
    assert.ok(!/<%[=-]/.test(src.replace(/<%- include\('..\/partials\/sidebar'\) %>/, '').replace(/<%= typeof title[^%]*%>/, '')), 'tidak ada output EJS lain (tidak ada data dinamis di halaman)');
});

test('JS dashboard valid, memakai esc() untuk data dinamis, dan tidak menyimpan rahasia', () => {
    const js = read('public/js/gis-integration.js');
    assert.doesNotThrow(() => new Function(js));
    assert.ok(/function esc\(/.test(js));
    assert.ok(!/api[_-]?key|password|secret/i.test(js.replace(/(PPPoE\/ONU)/g, '')), 'tidak ada kata rahasia/kunci di JS klien');
    // setiap innerHTML dinamis yang memuat nilai dari API harus lewat esc(); tidak ada eval/document.write
    assert.ok(!/\beval\(|document\.write\(/.test(js));
});

test('menu sidebar & rute halaman terpasang', () => {
    assert.ok(read('views/admin/partials/sidebar.ejs').includes("I('/admin/gis', 'GIS Integration', 'gis')"));
    const app = read('app.js');
    assert.ok(app.includes("require('./routes/adminGis')"));
    assert.ok(app.includes("'/api/gis/google-earth'") && app.indexOf("'/api/gis/google-earth'") < app.indexOf("app.use('/api/gis', blockTechnicianAccess"), 'router publik Earth dipasang SEBELUM router admin');
    assert.ok(app.includes("require('./routes/gisApi').createGisRouter({") && /auth: require\('\.\/routes\/adminAuth'\)\.adminAuth/.test(app), 'router admin memakai adminAuth');
});

test('halaman Network Mapping memuat tautan GIS dan navigasi aman (noopener)', () => {
    const v = read('views/admin/network/mapping-new.ejs');
    assert.ok(v.includes('href="/admin/gis"'));
    assert.ok(v.includes('function navFooter') && v.includes('noopener noreferrer'));
});

test('route adminGis termuat dan hanya melayani GET /gis dengan adminAuth', () => {
    const router = require('../../routes/adminGis');
    const layer = router.stack.find((l) => l.route && l.route.path === '/gis');
    assert.ok(layer && layer.route.methods.get);
    assert.equal(layer.route.stack.length, 2, 'adminAuth + handler');
    assert.equal(router.stack.filter((l) => l.route).length, 1);
});
