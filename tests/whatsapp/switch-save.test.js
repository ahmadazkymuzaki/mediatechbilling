const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

test('sakelar bot tersimpan langsung dan bertahan setelah dibaca ulang', async () => {
    const store = { is_bot_active: 0, ai_sop_prompt: 'SOP', hero_title: 'x' };
    const saved = [];
    const billingPath = require.resolve(path.join('../..', 'config/billing.js'));
    require.cache[billingPath] = { id: billingPath, filename: billingPath, loaded: true, exports: {
        getWebSettings: async () => ({ ...store }),
        updateWebSettings: async (d) => { Object.assign(store, d); saved.push(d); }
    } };
    const router = require('../../routes/adminWhatsAppChats');
    const layer = router.stack.find((l) => l.route && l.route.path === '/api/whatsapp/switch' && l.route.methods.post);
    const call = async (body) => { let out; await layer.route.stack.at(-1).handle({ body }, { status(c) { this.code = c; return this; }, json(j) { out = { code: this.code || 200, ...j }; } }); return out; };

    assert.equal((await call({})).code, 400);
    const on = await call({ is_bot_active: true });
    assert.equal(on.success, true);
    assert.equal(on.is_bot_active, true);
    assert.equal(store.is_bot_active, 1, 'tersimpan di penyimpanan');
    assert.equal(store.ai_sop_prompt, 'SOP', 'isian lain tidak tersentuh');
    assert.equal((await call({ is_bot_active: false })).is_bot_active, false);
    assert.equal(store.is_bot_active, 0);
});
