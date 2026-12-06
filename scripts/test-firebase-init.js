require('dotenv').config();
const assert = require('assert');
const fcm = require('../services/fcmService');

(async () => {
    // concurrent init must not throw duplicate-app
    const rs = await Promise.all([fcm.reInitialize(), fcm.reInitialize(), fcm._noop ? 0 : 0]);
    assert(rs[0].success && rs[1].success, 'Concurrent init must succeed: ' + JSON.stringify(rs));
    const st = fcm.getStatus();
    assert.strictEqual(st.initialized, true);
    assert.strictEqual(st.appsCount, 1, 'Exactly one default app');
    console.log('✅ init singleton OK, project:', st.projectId);

    // validation message names missing fields without leaking key
    try { fcm._parseAndValidateServiceAccount(JSON.stringify({ type: 'service_account', project_id: 'p', private_key: 'SECRET_KEY_X' })); }
    catch (e) {
        assert(/client_email/.test(e.message) && !/SECRET_KEY_X/.test(e.message));
        console.log('✅ missing-field message:', e.message);
    }

    const dr = await fcm.dryRunSend();
    console.log('dry-run:', JSON.stringify(dr));
    assert.strictEqual(dr.credentialValid, true, 'Google must accept the credential');
    console.log('✅ FCM dry-run (validate_only) authenticated against Google');
    process.exit(0);
})().catch((e) => { console.error('❌', e); process.exit(1); });
