const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const proof = require('../../services/paymentProof');

test('tujuan notifikasi: grup finance saja bila diatur; kosong/tidak valid -> nomor admin', () => {
    const admins = ['085225849110', '6281234567890'];
    assert.deepEqual(proof.targets({ group: '120363012345678901@g.us', admins }), ['120363012345678901@g.us']);
    assert.deepEqual(proof.targets({ group: '', admins }), ['6285225849110@s.whatsapp.net', '6281234567890@s.whatsapp.net']);
    assert.deepEqual(proof.targets({ group: 'bukan-grup', admins }), ['6285225849110@s.whatsapp.net', '6281234567890@s.whatsapp.net']);
    assert.deepEqual(proof.targets({ group: '', admins: undefined }), []);
});

test('pengaturan grup finance: disimpan, divalidasi, bisa dikosongkan', async () => {
    const store = {};
    const settingsPath = require.resolve(path.join('../..', 'config/settingsManager.js'));
    require.cache[settingsPath] = { id: settingsPath, filename: settingsPath, loaded: true, exports: {
        setSetting: async (k, v) => { store[k] = v; return true; },
        getSetting: (k, d) => (k in store ? store[k] : d),
        parseStrictBoolean: (v, d) => (v === undefined ? d : v === true || v === 'true' || v === 1),
        clearSettingsCache: () => {},
        getSettingsWithCache: () => ({}),
        getMaskedSettingsForFrontend: () => ({})
    } };
    const billingPath = require.resolve(path.join('../..', 'config/billing.js'));
    require.cache[billingPath] = { id: billingPath, filename: billingPath, loaded: true, exports: { getWebSettings: async () => ({ is_bot_active: 1 }), updateWebSettings: async () => {} } };

    const router = require('../../routes/adminWhatsAppChats');
    const layer = router.stack.find((l) => l.route && l.route.path === '/api/whatsapp/switch' && l.route.methods.post);
    const call = async (body) => { let out; await layer.route.stack.at(-1).handle({ body }, { status(c) { this.code = c; return this; }, json(j) { out = { code: this.code || 200, ...j }; } }); return out; };

    assert.equal((await call({ payment_proof_group_id: 'sembarang' })).code, 400);
    assert.equal(store.payment_proof_group_id, undefined);
    const ok = await call({ payment_proof_group_id: ' 120363012345678901@g.us ' });
    assert.equal(ok.success, true);
    assert.equal(ok.payment_proof_group_id, '120363012345678901@g.us');
    const cleared = await call({ payment_proof_group_id: '' });
    assert.equal(cleared.payment_proof_group_id, '');
});
