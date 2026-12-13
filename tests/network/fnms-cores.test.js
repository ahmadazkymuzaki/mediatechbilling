const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const fnmsCable = require('../../services/fnmsCableService');
const fnmsCore = require('../../services/fnmsCoreService');

function makeDb() {
    return new sqlite3.Database(':memory:');
}

test('Phase D: generate otomatis 6 core TIA-598, alokasi Core 1-2, tolak tabrakan & release', async () => {
    const db = makeDb();
    await fnmsCore.ensureTables(db);

    const cable = await fnmsCable.createCable(db, {
        cable_code: 'FO-METRO-001',
        name: 'Metro Uplink',
        category: 'Backbone',
        cable_type: 'Figure 8',
        fiber_count: 6
    });

    const cores = await fnmsCore.ensureCoresForCable(db, cable.id);
    assert.strictEqual(cores.length, 6);
    assert.deepStrictEqual(cores.map(c => c.core_color), ['Biru', 'Oranye', 'Hijau', 'Cokelat', 'Abu-abu', 'Putih']);
    assert.ok(cores.every(c => c.status === 'Available' && c.tube_number === 1));

    // Alokasi Core 1 dan Core 2 untuk Metro
    const c1 = await fnmsCore.allocateCore(db, cores[0].id, {
        status: 'In Use',
        assignment_type: 'METRO',
        assignment_label: 'Metro Astinet',
        source_label: 'POP Metro',
        dest_label: 'MikroTik CCR',
        connection_ref: 'SFP-01'
    });
    assert.strictEqual(c1.status, 'In Use');

    const c2 = await fnmsCore.allocateCore(db, cores[1].id, {
        status: 'In Use',
        assignment_type: 'METRO',
        assignment_label: 'Metro Backup',
        source_label: 'POP Metro',
        dest_label: 'MikroTik CCR',
        connection_ref: 'SFP-02'
    });
    assert.strictEqual(c2.status, 'In Use');

    // Validasi anti-tabrakan: Core 1 yang sedang In Use tidak boleh dialokasikan ke tujuan lain
    await assert.rejects(() => fnmsCore.allocateCore(db, cores[0].id, {
        status: 'In Use',
        assignment_label: 'Distribusi ODP-01',
        connection_ref: 'ODP-01'
    }), /sedang digunakan/);

    // Release Core 1 -> kembali Available, lalu bisa dialokasikan ulang
    const released = await fnmsCore.releaseCore(db, cores[0].id);
    assert.strictEqual(released.status, 'Available');
    assert.strictEqual(released.assignment_label, null);

    const reallocated = await fnmsCore.allocateCore(db, cores[0].id, {
        status: 'In Use',
        assignment_label: 'Distribusi ODP-01',
        connection_ref: 'ODP-01'
    });
    assert.strictEqual(reallocated.assignment_label, 'Distribusi ODP-01');

    const stats = await fnmsCore.getCoreStatsByCable(db, cable.id);
    assert.strictEqual(stats.total, 6);
    assert.strictEqual(stats['In Use'], 2);
    assert.strictEqual(stats.Available, 4);
});

test('Phase D: penambahan fiber_count otomatis generate core lanjutan tanpa menimpa core lama', async () => {
    const db = makeDb();
    await fnmsCore.ensureTables(db);
    const cable = await fnmsCable.createCable(db, { cable_code: 'FO-12C', name: 'Dist', category: 'Distribution', fiber_count: 6 });
    let cores = await fnmsCore.ensureCoresForCable(db, cable.id);
    await fnmsCore.allocateCore(db, cores[0].id, { status: 'In Use', assignment_label: 'Uplink' });

    await fnmsCable.updateCable(db, cable.id, { fiber_count: 14 });
    cores = await fnmsCore.ensureCoresForCable(db, cable.id);
    assert.strictEqual(cores.length, 14);
    assert.strictEqual(cores[0].status, 'In Use');
    assert.strictEqual(cores[12].tube_number, 2); // Core 13 masuk Tube 2
    assert.strictEqual(cores[12].core_color, 'Biru');
});
