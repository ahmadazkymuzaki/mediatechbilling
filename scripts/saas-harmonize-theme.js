/**
 * One-time, idempotent theme harmonization for Enterprise SaaS redesign.
 * 1. Replaces hardcoded <html ... data-theme="dark"> with data-theme="light" in admin & technician views.
 * 2. Adds data-theme="light" to <html lang="id"> in admin views missing data-theme (excluding print/slip views).
 * 3. Replaces inline JS fallbacks `localStorage.getItem(...) || 'dark'` with `'light'` so pages never
 *    flip back to dark mode on fresh sessions or partial PJAX navigations.
 * 4. Creates a .bak backup copy under backups/views_pre_saas/ before modifying any file.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TARGET_DIRS = ['views/admin', 'views/technician'];
const BACKUP_DIR = path.join(ROOT, 'backups', 'views_pre_saas');
const DRY = process.argv.includes('--dry');

function walk(dir) {
    let out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) out = out.concat(walk(full));
        else if (full.endsWith('.ejs')) out = out.concat([full]);
    }
    return out;
}

const changed = [];

for (const d of TARGET_DIRS) {
    for (const file of walk(path.join(ROOT, d))) {
        const rel = path.relative(ROOT, file);
        if (/print|slip/i.test(rel)) continue;

        const orig = fs.readFileSync(file, 'utf8');
        let next = orig;

        // 1. <html ... data-theme="dark"> -> data-theme="light"
        next = next.replace(/(<html\b[^>]*?)\sdata-theme\s*=\s*["']dark["']/i, '$1 data-theme="light"');

        // 2. <html lang="id"> without data-theme -> <html lang="id" data-theme="light">
        if (/<html\b/i.test(next) && !/<html\b[^>]*data-theme=/i.test(next)) {
            next = next.replace(/<html\b([^>]*)>/i, '<html$1 data-theme="light">');
        }

        // 3. Inline JS theme fallback || 'dark' -> || 'light'
        next = next.replace(
            /localStorage\.getItem\(['"]admin-theme['"]\)\s*\|\|\s*localStorage\.getItem\(['"]dashboard-theme['"]\)\s*\|\|\s*['"]dark['"]/g,
            "localStorage.getItem('admin-theme') || localStorage.getItem('dashboard-theme') || 'light'"
        );
        next = next.replace(
            /localStorage\.getItem\(['"]dashboard-theme['"]\)\s*\|\|\s*['"]dark['"]/g,
            "localStorage.getItem('admin-theme') || localStorage.getItem('dashboard-theme') || 'light'"
        );
        next = next.replace(
            /html\.getAttribute\(['"]data-theme['"]\)\s*\|\|\s*['"]dark['"]/g,
            "html.getAttribute('data-theme') || 'light'"
        );

        if (next !== orig) {
            changed.push(rel);
            if (!DRY) {
                const bak = path.join(BACKUP_DIR, rel);
                fs.mkdirSync(path.dirname(bak), { recursive: true });
                if (!fs.existsSync(bak)) fs.writeFileSync(bak, orig);
                fs.writeFileSync(file, next);
            }
        }
    }
}

console.log(`${DRY ? '[DRY RUN] ' : ''}Harmonized ${changed.length} view(s):`);
changed.forEach((f) => console.log('  - ' + f));
