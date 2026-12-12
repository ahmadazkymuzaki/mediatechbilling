const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sqlite3 = require('sqlite3');
const { run } = require('../../scripts/backfill-payment-proofs');

test('skrip pemulihan: simulasi tidak menulis, apply mengisi hanya yang cocok', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-'));
    const src = path.join(dir, 'src'), dest = path.join(dir, 'dest'), dbPath = path.join(dir, 't.db');
    fs.mkdirSync(src); fs.writeFileSync(path.join(src, 'wa-1-aaa.jpg'), 'img');
    const db = new sqlite3.Database(dbPath);
    const ex = (q, p = []) => new Promise((r, j) => db.run(q, p, (e) => (e ? j(e) : r())));
    const all = (q) => new Promise((r, j) => db.all(q, (e, x) => (e ? j(e) : r(x))));
    await ex('CREATE TABLE invoices (id INTEGER PRIMARY KEY, invoice_number TEXT, payment_proof TEXT)');
    await ex('CREATE TABLE payments (id INTEGER PRIMARY KEY, invoice_id INTEGER, reference_number TEXT, proof_image TEXT)');
    await ex(`INSERT INTO invoices VALUES (1,'INV-1','wa-1-aaa.jpg'),(2,'INV-2','wa-9-hilang.jpg'),(3,'INV-3',NULL)`);
    await ex(`INSERT INTO payments VALUES (1,1,'VERIFIED-INV-1',NULL),(2,2,'VERIFIED-INV-2',NULL),(3,3,'VERIFIED-INV-3',NULL),(4,1,'LAIN',NULL),(5,1,'VERIFIED-INV-1','sudah-ada.jpg')`);
    const quiet = () => {};

    let s = await run({ dbPath, apply: false, srcDir: src, destDir: dest, log: quiet });
    assert.deepStrictEqual([s.candidates, s.filled, s.missingFile], [2, 1, 1]);
    assert.ok(!fs.existsSync(dest), 'simulasi tidak menyalin berkas');
    assert.strictEqual((await all('SELECT id FROM payments WHERE proof_image IS NOT NULL')).length, 1);

    s = await run({ dbPath, apply: true, srcDir: src, destDir: dest, log: quiet });
    assert.strictEqual(s.filled, 1);
    const rows = await all('SELECT id, proof_image FROM payments ORDER BY id');
    assert.match(rows[0].proof_image, /^proof-\d+-[0-9a-f]{12}\.jpg$/);
    assert.ok(fs.existsSync(path.join(dest, rows[0].proof_image)));
    assert.strictEqual(rows[1].proof_image, null);
    assert.strictEqual(rows[4].proof_image, 'sudah-ada.jpg', 'yang sudah berbukti tidak diubah');

    s = await run({ dbPath, apply: true, srcDir: src, destDir: dest, log: quiet });
    assert.strictEqual(s.filled, 0, 'dijalankan ulang tidak mengubah apa pun');
    db.close();
});
