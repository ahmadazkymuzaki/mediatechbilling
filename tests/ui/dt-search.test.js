const test = require('node:test');
const assert = require('node:assert');
const { attach } = require('../../public/js/admin-dt-search');

function fakeDt({ stuck = false, drawThrows = false } = {}) {
    const st = { bAjaxDataGet: !stuck };
    const calls = { search: [], draw: 0, reload: 0, processing: [] };
    const handlers = {};
    const dt = {
        settings: () => [st],
        processing: (v) => calls.processing.push(v),
        one: (ev, fn) => { handlers[ev] = fn; },
        off: (ev) => { delete handlers[ev]; },
        search(v) { calls.search.push(v); return this; },
        draw() { if (drawThrows) throw new Error('render gagal'); calls.draw += 1; if (st.bAjaxDataGet) calls.requested = (calls.requested || 0) + 1; return this; },
        ajax: { reload: () => { calls.reload += 1; } }
    };
    return { dt, st, calls, handlers };
}
function clock() {
    const jobs = []; let id = 0;
    return { setTimeout: (fn, ms) => { jobs.push({ id: ++id, fn, ms }); return id; }, clearTimeout: (i) => { const k = jobs.findIndex((j) => j.id === i); if (k >= 0) jobs.splice(k, 1); }, jobs, fire(ms) { jobs.filter((j) => j.ms === ms).forEach((j) => { jobs.splice(jobs.indexOf(j), 1); j.fn(); }); } };
}

test('pencarian memulihkan penanda macet sebelum menggambar ulang', () => {
    const f = fakeDt({ stuck: true }); const c = clock(); const notes = [];
    const g = attach({ getDt: () => f.dt, getValue: () => 'wasun', setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, notify: (m) => notes.push(m) });
    g.onInput(); c.fire(350);
    assert.equal(f.st.bAjaxDataGet, true);
    assert.deepEqual(f.calls.search, ['wasun']);
    assert.equal(f.calls.requested, 1); // server benar-benar dipanggil
});

test('ketikan beruntun hanya memicu satu pencarian (debounce)', () => {
    const f = fakeDt(); const c = clock(); let val = '';
    const g = attach({ getDt: () => f.dt, getValue: () => val, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout });
    for (const v of ['w', 'wa', 'was', 'wasun']) { val = v; g.onInput(); }
    assert.equal(c.jobs.filter((j) => j.ms === 350).length, 1);
    c.fire(350);
    assert.deepEqual(f.calls.search, ['wasun']);
});

test('tidak dijawab server dalam batas waktu: pulihkan, beri tahu, ulangi', () => {
    const f = fakeDt(); const c = clock(); const notes = [];
    const g = attach({ getDt: () => f.dt, getValue: () => 'x', setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, notify: (m) => notes.push(m) });
    g.run();
    c.fire(10000);
    assert.equal(f.calls.reload, 1);
    assert.equal(notes.length, 1);
});

test('bila server menjawab, pengawas tidak mengulang', () => {
    const f = fakeDt(); const c = clock(); const notes = [];
    const g = attach({ getDt: () => f.dt, getValue: () => 'x', setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, notify: (m) => notes.push(m) });
    g.run();
    f.handlers['xhr.dt']();
    c.fire(10000);
    assert.equal(f.calls.reload, 0);
    assert.equal(notes.length, 0);
});

test('pencarian lama tidak mengulang bila sudah ada pencarian yang lebih baru', () => {
    const f = fakeDt(); const c = clock();
    const g = attach({ getDt: () => f.dt, getValue: () => 'x', setTimeout: c.setTimeout, clearTimeout: c.clearTimeout });
    g.run(); g.run();
    c.fire(10000);
    assert.equal(f.calls.reload, 1); // hanya pengawas pencarian terbaru yang memulihkan
});

test('draw yang melempar error tidak membuat tabel macet', () => {
    const f = fakeDt({ drawThrows: true }); const c = clock(); const notes = [];
    const g = attach({ getDt: () => f.dt, getValue: () => 'x', setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, notify: (m) => notes.push(m) });
    assert.doesNotThrow(() => g.run());
    assert.equal(f.calls.reload, 1);
    assert.equal(notes.length, 1);
});
