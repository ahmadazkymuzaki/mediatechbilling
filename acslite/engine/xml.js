/**
 * Pembaca XML kecil untuk pesan SOAP CWMP. Tanpa DTD dan tanpa entitas buatan (tidak ada celah XXE).
 * Hasil: { name (tanpa prefix), tag (lengkap), attrs, children, text }.
 */
const MAX_DEPTH = 40;
const MAX_NODES = 200000;
const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

const decode = s => s.includes('&') ? s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-z]{2,4});/g, (all, e) => {
    if (e[0] !== '#') return Object.hasOwn(ENT, e) ? ENT[e] : all;
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
}) : s;

const encode = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]))
    // karakter kontrol tidak sah di XML 1.0
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

function parse(xml) {
    const root = { name: '', tag: '', attrs: {}, children: [], text: '' };
    const stack = [root];
    let i = 0, nodes = 0;
    const fail = why => { throw new Error('XML tidak sah: ' + why); };
    const skipTo = (end, from) => { const j = xml.indexOf(end, from); if (j < 0) fail('tidak ditutup'); return j; };
    while (i < xml.length) {
        const lt = xml.indexOf('<', i);
        const top = stack[stack.length - 1];
        if (lt < 0) { top.text += decode(xml.slice(i)); break; }
        if (lt > i) top.text += decode(xml.slice(i, lt));
        if (xml.startsWith('<!--', lt)) { i = skipTo('-->', lt + 4) + 3; continue; }
        if (xml.startsWith('<![CDATA[', lt)) { const j = skipTo(']]>', lt + 9); top.text += xml.slice(lt + 9, j); i = j + 3; continue; }
        if (xml.startsWith('<!', lt)) fail('DTD tidak diizinkan');
        if (xml.startsWith('<?', lt)) { i = skipTo('?>', lt + 2) + 2; continue; }
        // cari ">" di luar tanda kutip
        let j = lt + 1, quote = '';
        for (; j < xml.length; j++) {
            const c = xml[j];
            if (quote) { if (c === quote) quote = ''; } else if (c === '"' || c === "'") quote = c; else if (c === '>') break;
        }
        if (j >= xml.length) fail('tag tidak ditutup');
        let inner = xml.slice(lt + 1, j);
        i = j + 1;
        if (inner[0] === '/') {
            if (stack.length < 2 || top.tag !== inner.slice(1).trim()) fail('tag penutup tidak cocok');
            stack.pop();
            continue;
        }
        const selfClose = inner.endsWith('/');
        if (selfClose) inner = inner.slice(0, -1);
        const m = /^([^\s]+)/.exec(inner);
        if (!m) fail('tag kosong');
        const tag = m[1], attrs = {};
        for (const a of inner.slice(tag.length).matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = decode(a[2] !== undefined ? a[2] : a[3]);
        const node = { name: tag.slice(tag.indexOf(':') + 1), tag, attrs, children: [], text: '' };
        if (++nodes > MAX_NODES) fail('terlalu banyak elemen');
        top.children.push(node);
        if (!selfClose) { if (stack.length > MAX_DEPTH) fail('terlalu dalam'); stack.push(node); }
    }
    if (stack.length !== 1) fail('elemen tidak ditutup');
    return root;
}

const child = (node, name) => node && node.children.find(c => c.name === name);
const childrenOf = (node, name) => node ? node.children.filter(c => c.name === name) : [];
const textOf = (node, name) => { const c = name ? child(node, name) : node; return c ? c.text.trim() : ''; };

module.exports = { parse, encode, child, childrenOf, textOf };
