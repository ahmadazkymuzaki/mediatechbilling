/**
 * Invoice PDF dan verifikasinya, memakai database sementara.
 * Jalankan: node --test --test-force-exit tests/invoice/invoice-pdf.test.js
 * INVOICE_SAMPLE_DIR=<folder> menyimpan contoh PDF untuk diperiksa mata.
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'invpdf-'));
process.env.DB_PATH = path.join(tmp, 'billing.db'); // tidak menyentuh data/billing.db

const billing = require('../../config/billing');
const invoices = require('../../services/invoicePdfService');

const run = (sql, p = []) => new Promise((res, rej) => billing.db.run(sql, p, function (e) { return e ? rej(e) : res(this.lastID); }));
// objek halaman ditulis ulang saat ditandatangani, jadi jumlah halaman dibaca dari pohon halaman
const pages = (buf) => Number((buf.toString('latin1').match(/\/Type \/Pages\s*\/Count (\d+)/) || [])[1]);
const codeOf = async () => (await new Promise((res) => billing.db.all('SELECT * FROM invoice_signatures ORDER BY id', (e, r) => res(r))));
const sample = (name, buf) => { if (process.env.INVOICE_SAMPLE_DIR) fs.writeFileSync(path.join(process.env.INVOICE_SAMPLE_DIR, name + '.pdf'), buf); };
const ids = [];

test.before(async () => {
    await new Promise((r) => setTimeout(r, 2500)); // tabel dibuat billing saat dimuat
    // kolom yang di instalasi nyata ditambahkan lewat migrasi
    for (const col of ['amount_paid REAL DEFAULT 0', 'arrears_amount REAL DEFAULT 0', 'discount REAL DEFAULT 0', 'notes TEXT', 'payment_date TEXT', 'tax_rate REAL']) {
        await run('ALTER TABLE invoices ADD COLUMN ' + col).catch(() => {});
    }
    const pk = await run("INSERT INTO packages (name, speed, price) VALUES ('Paket Rumah', '20 Mbps', 165000)");
    const c = await run("INSERT INTO customers (name, phone, username, address, status, package_id) VALUES (?, '081200000001', 'budi01', ?, 'active', ?)",
        ['Budi Santoso Wijayakusuma', 'Jalan Raya Kebasen RT 003 RW 005, Desa Kalisalak, Kecamatan Kebasen, Kabupaten Banyumas, Jawa Tengah 53172', pk]);
    for (let m = 1; m <= 12; m++) {
        ids.push(await run('INSERT INTO invoices (customer_id, package_id, invoice_number, amount, status, due_date) VALUES (?, ?, ?, 165000, ?, ?)',
            [c, pk, `INV-2026${String(m).padStart(2, '0')}-0001`, 'unpaid', `2026-${String(m).padStart(2, '0')}-10`]));
    }
});

const get = (i) => billing.getInvoiceById(ids[i]);

test('satu halaman A4, bertanda tangan, kode tetap saat dicetak ulang', async () => {
    const a = await invoices.build([await get(6)], 'https://contoh.test');
    sample('belum-lunas', a.buffer);
    const text = a.buffer.toString('latin1');
    assert.strictEqual(a.filename, 'Invoice-INV-202607-0001.pdf');
    assert.strictEqual(pages(a.buffer), 1);
    assert.match(text, /MediaBox \[0 0 595\.28 841\.89\]/);
    assert.match(text, /\/ByteRange/);
    await invoices.build([await get(6)]);
    assert.strictEqual((await codeOf()).length, 1);
});

test('verifikasi: nilai dan status terkini, nama disamarkan', async () => {
    const code = (await codeOf())[0].verify_code;
    let v = await invoices.verify(code);
    assert.deepStrictEqual([v.valid, v.total, v.due, v.invoices[0].status], [true, 'Rp 165.000', 'Rp 165.000', 'TERLAMBAT']);
    assert.ok(!v.customer.includes('Santoso'));
    await run("UPDATE invoices SET status = 'paid', payment_date = '2026-07-09 10:00:00' WHERE id = ?", [ids[6]]);
    v = await invoices.verify(code);
    assert.deepStrictEqual([v.due, v.invoices[0].status], ['Rp 0', 'LUNAS']);
    assert.strictEqual((await invoices.verify('AAAA-BBBB-CCCC-DDDD')).valid, false);
    assert.strictEqual((await invoices.verify('../etc')).valid, false);
});

test('lunas, tunggakan dan diskon, serta cetak gabungan', async () => {
    const lunas = await get(6);
    assert.deepStrictEqual([invoices.totals([lunas]).total, invoices.totals([lunas]).due], [165000, 0]);
    sample('lunas', (await invoices.build([lunas])).buffer);
    await run("UPDATE invoices SET arrears_amount = 50000, discount = 15000, amount_paid = 100000, status = 'partial', tax_rate = 11, notes = 'Kompensasi gangguan dua hari' WHERE id = ?", [ids[7]]);
    const partial = await get(7);
    assert.deepStrictEqual([invoices.totals([partial]).total, invoices.totals([partial]).due], [200000, 100000]);
    const p = await invoices.build([partial]);
    sample('tunggakan-diskon', p.buffer);
    assert.strictEqual(pages(p.buffer), 1);
    const three = await invoices.build([await get(0), await get(1), await get(2)]);
    sample('gabungan-3', three.buffer);
    assert.strictEqual(pages(three.buffer), 1);
    const all = await invoices.build(await Promise.all(ids.map((_, i) => get(i))));
    sample('gabungan-12', all.buffer);
    assert.strictEqual(pages(all.buffer), 2);
});

test('template resmi: bertanda tangan, satu halaman, dan bisa lebih dari satu halaman', async () => {
    const one = await invoices.build([await get(6)], '', 'resmi');
    sample('resmi-lunas', one.buffer);
    assert.strictEqual(pages(one.buffer), 1);
    assert.match(one.buffer.toString('latin1'), /\/ByteRange/);
    const partial = await invoices.build([await get(7)], '', 'resmi');
    sample('resmi-tunggakan', partial.buffer);
    assert.strictEqual(pages(partial.buffer), 1);
    const all = await invoices.build(await Promise.all(ids.map((_, i) => get(i))), '', 'resmi');
    sample('resmi-gabungan-12', all.buffer);
    assert.strictEqual(pages(all.buffer), 2);
    assert.strictEqual(pages((await invoices.build([await get(6)], '', '__proto__')).buffer), 1);
});

test('tagihan yang dihapus tidak lagi terverifikasi', async () => {
    await invoices.build([await get(11)]);
    const code = (await codeOf()).at(-1).verify_code;
    await run('DELETE FROM invoices WHERE id = ?', [ids[11]]);
    assert.deepStrictEqual(await invoices.verify(code), { valid: false, reason: 'invoice_missing' });
});
