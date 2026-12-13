const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const fnmsCable = require('../../services/fnmsCableService');
const fnmsCore = require('../../services/fnmsCoreService');
const fnmsSplice = require('../../services/fnmsSpliceService');
const mapLayers = require('../../utils/mapLayers');

function makeDb() {
    return new sqlite3.Database(':memory:');
}

test('Phase E: Joint Closure, Straight Splice, Branch Splice, Termination & proteksi anti-double-fusion', async () => {
    const db = makeDb();
    await fnmsSplice.ensureTables(db);

    const cl = await fnmsSplice.createClosure(db, {
        code: 'JC-001',
        name: 'Joint Closure Simpang',
        closure_type: 'Dome',
        capacity_trays: 4,
        latitude: -7.505,
        longitude: 109.205
    });
    assert.strictEqual(cl.code, 'JC-001');

    // Muncul di layer closures GIS
    const closureFeats = await mapLayers.loadLayer(db, 'closures');
    assert.strictEqual(closureFeats.length, 1);
    assert.strictEqual(closureFeats[0].properties.code, 'JC-001');

    const c1 = await fnmsCable.createCable(db, { cable_code: 'FO-001', name: 'Utama', category: 'Backbone', fiber_count: 6 });
    const c2 = await fnmsCable.createCable(db, { cable_code: 'FO-002', name: 'Cabang A', category: 'Distribution', fiber_count: 4 });
    const c3 = await fnmsCable.createCable(db, { cable_code: 'FO-003', name: 'Cabang B', category: 'Distribution', fiber_count: 4 });

    const cores1 = await fnmsCore.ensureCoresForCable(db, c1.id);
    const cores2 = await fnmsCore.ensureCoresForCable(db, c2.id);
    const cores3 = await fnmsCore.ensureCoresForCable(db, c3.id);

    // 1. Straight Splice: FO-001 Core 1 -> FO-002 Core 1
    const s1 = await fnmsSplice.createSplice(db, {
        closure_id: cl.id,
        splice_type: 'STRAIGHT',
        in_cable_id: c1.id, in_core_id: cores1[0].id,
        out_cable_id: c2.id, out_core_id: cores2[0].id,
        splice_loss_db: 0.04
    });
    assert.strictEqual(s1.splice_type, 'STRAIGHT');

    // 2. Branch Splice: FO-001 Core 3 -> FO-002 Core 2 & FO-001 Core 4 -> FO-003 Core 1
    const s2 = await fnmsSplice.createSplice(db, {
        closure_id: cl.id,
        splice_type: 'BRANCH',
        in_cable_id: c1.id, in_core_id: cores1[2].id,
        out_cable_id: c2.id, out_core_id: cores2[1].id
    });
    const s3 = await fnmsSplice.createSplice(db, {
        closure_id: cl.id,
        splice_type: 'BRANCH',
        in_cable_id: c1.id, in_core_id: cores1[3].id,
        out_cable_id: c3.id, out_core_id: cores3[0].id
    });
    assert.strictEqual(s2.splice_type, 'BRANCH');
    assert.strictEqual(s3.splice_type, 'BRANCH');

    // 3. Aturan ketat: 1 core tidak boleh punya 2 output fusion (optical splitting wajib pakai Splitter termination)
    await assert.rejects(() => fnmsSplice.createSplice(db, {
        closure_id: cl.id,
        splice_type: 'BRANCH',
        in_cable_id: c1.id, in_core_id: cores1[0].id,
        out_cable_id: c3.id, out_core_id: cores3[1].id
    }), /sudah memiliki sambungan/i);

    // 4. Termination ke Splitter
    const s4 = await fnmsSplice.createSplice(db, {
        closure_id: cl.id,
        splice_type: 'TERMINATION',
        in_cable_id: c1.id, in_core_id: cores1[1].id,
        termination_target_type: 'SPLITTER',
        termination_target_label: 'SPL-ODC-01',
        termination_port: 'IN'
    });
    assert.strictEqual(s4.termination_target_type, 'SPLITTER');

    // Verifikasi status core otomatis In Use, lalu kembali Available setelah deleteSplice
    let c1Cores = await fnmsCore.listCoresByCable(db, c1.id);
    assert.strictEqual(c1Cores[0].status, 'In Use');
    await fnmsSplice.deleteSplice(db, s1.id);
    c1Cores = await fnmsCore.listCoresByCable(db, c1.id);
    assert.strictEqual(c1Cores[0].status, 'Available');
});
