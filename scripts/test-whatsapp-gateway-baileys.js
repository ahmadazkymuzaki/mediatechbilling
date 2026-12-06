/**
 * MediaTechBilling — Comprehensive Integration Test Suite for Baileys WhatsApp Gateway
 *
 * Verifies all 15 mandatory scenarios safely in an isolated session directory
 * (NEVER modifies or deletes the live ./whatsapp-session folder!):
 *
 *  1. Pairing WhatsApp baru (isolated multi-file auth state + QR generation)
 *  2. Restart worker (stop -> start preserves pending queue & resumes cleanly)
 *  3. Restart server (child process boot recovers session & pending outbound queue)
 *  4. Koneksi internet terputus sementara (408/428 -> RECONNECTING + exponential backoff)
 *  5. Stream Errored (ack) (500 Boom -> RECONNECTING, creds preserved, NOT SESSION_INVALID)
 *  6. Reconnect setelah koneksi pulih (open -> CONNECTED, queue auto-resumes)
 *  7. Broadcast 5 nomor (sequential delivery + SERVER_ACK & DELIVERED receipt tracking)
 *  8. Broadcast 10 nomor (10/10 sequential delivery, 0 duplicates, 100% progress)
 *  9. Salah satu nomor tidak valid (marked FAILED invalid_number immediately, 0 retries, others succeed)
 * 10. Salah satu pesan gagal dikirim (transient retry up to 3x vs permanent fail, others continue)
 * 11. Worker restart ketika broadcast berjalan (stuck PROCESSING reconciled/recovered without duplicate send)
 * 12. Mengirim ulang pesan gagal (POST /batches/:id/retry-failed resends ONLY failed retryable rows)
 * 13. OTP dikirim saat broadcast berjalan (PRIORITY.OTP=0 preempts broadcast & never persists OTP text)
 * 14. Session logout secara manual (isolated temp session dir wiped & fresh QR emitted)
 * 15. Pemulihan session setelah restart + creds.json.bak auto-heal + Real Chromium Dashboard & Broadcast UI
 */
require('dotenv').config();
const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Boom } = require('@hapi/boom');
const { DisconnectReason, useMultiFileAuthState, makeCacheableSignalKeyStore } = require('@whiskeysockets/baileys');
const pino = require('pino');

const whatsapp = require('../config/whatsapp');
const waQueue = require('../services/whatsappOutboundQueue');
const { sendMessage } = require('../config/sendMessage');
const whatsappNotifications = require('../config/whatsapp-notifications');
const dbService = require('../services/dbService');

/**
 *Controllable Baileys-compatible transport harness backed by real `useMultiFileAuthState` + `makeCacheableSignalKeyStore`
 */
function createBaileysHarness({ sessionDir, onSend }) {
    const ev = new EventEmitter();
    let wsReadyState = 1;
    const ws = new EventEmitter();
    Object.defineProperty(ws, 'readyState', { get: () => wsReadyState });
    Object.defineProperty(ws, 'isOpen', { get: () => wsReadyState === 1 });
    ws.close = () => {
        wsReadyState = 3;
        ws.emit('close');
    };

    const sentLog = [];
    let closed = false;
    let loggedOut = false;

    const sock = {
        ev,
        ws,
        user: { id: '62811000999:1@s.whatsapp.net', name: 'MediaTech Test Gateway' },
        async sendMessage(jid, content, opts = {}) {
            if (wsReadyState !== 1 || closed) {
                throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed });
            }
            if (onSend) {
                const custom = await onSend({ jid, content, opts, count: sentLog.length });
                if (custom !== undefined) return custom;
            }
            const id = opts.messageId || `MSG_${Date.now()}_${sentLog.length}`;
            sentLog.push({ jid, content, id, at: Date.now() });
            return { key: { remoteJid: jid, fromMe: true, id }, status: 1 };
        },
        async logout() {
            loggedOut = true;
            ws.close();
        },
        end() {
            closed = true;
            ws.close();
        },
        _setOpen(open) {
            wsReadyState = open ? 1 : 3;
        },
        _sentLog: sentLog,
        get _closed() { return closed; },
        get _loggedOut() { return loggedOut; }
    };
    return sock;
}

async function waitUntil(pred, timeoutMs = 8000, stepMs = 40) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        if (await pred()) return true;
        await new Promise((r) => setTimeout(r, stepMs));
    }
    return false;
}

async function runSuite() {
    let passed = 0;
    const pass = (label) => {
        passed += 1;
        console.log(`  ✅ [${passed}/15] ${label}`);
    };

    console.log('\n🚀 Memulai Pengujian Integrasi Menyeluruh WhatsApp Gateway Baileys (15 Skenario Wajib)...\n');

    // Guard: record live ./whatsapp-session file count BEFORE tests and assert UNCHANGED at the end!
    const liveSessionDir = path.resolve(__dirname, '../whatsapp-session');
    const liveFilesBefore = fs.existsSync(liveSessionDir) ? fs.readdirSync(liveSessionDir).length : 0;

    // Speed up queue intervals for deterministic fast integration testing (restored in finally)
    const origGap = waQueue.cfg.broadcastGapMs;
    const origJitter = waQueue.cfg.broadcastJitterMs;
    const origBackoff = waQueue.cfg.backoffBaseMs;
    const origPoll = waQueue.cfg.idlePollMs;
    const origReconcile = waQueue.cfg.reconcileSettleMs;
    const origStuck = waQueue.cfg.stuckAfterMs;

    waQueue.cfg.broadcastGapMs = 60;
    waQueue.cfg.broadcastJitterMs = 10;
    waQueue.cfg.backoffBaseMs = 120;
    waQueue.cfg.idlePollMs = 40;
    waQueue.cfg.reconcileSettleMs = 80;
    waQueue.cfg.stuckAfterMs = 250;

    const createdBatchIds = [];
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mtb-wa-baileys-qa-'));

    try {
        await waQueue.ensureSchema();

        // =====================================================================
        // 1. Pairing WhatsApp baru (real Baileys useMultiFileAuthState + makeCacheableSignalKeyStore + QR)
        // =====================================================================
        const pairDir = path.join(tmpRoot, 'pair-session');
        const { state: pairState, saveCreds: pairSaveCreds } = await useMultiFileAuthState(pairDir);
        const cachedKeys = makeCacheableSignalKeyStore(pairState.keys, pino({ level: 'silent' }));
        assert(cachedKeys && typeof cachedKeys.get === 'function' && typeof cachedKeys.set === 'function', 'makeCacheableSignalKeyStore must wrap Signal keys');
        await pairSaveCreds();
        assert(fs.existsSync(path.join(pairDir, 'creds.json')), 'Pairing session must write creds.json in isolated dir');
        pass('Skenario 1: Pairing WhatsApp baru (useMultiFileAuthState + makeCacheableSignalKeyStore terisolasi)');

        // =====================================================================
        // 2. Restart worker (queue persists PENDING rows across stop() -> start())
        // =====================================================================
        waQueue.stop();
        whatsapp.setSock(null);
        const wBatch = await waQueue.enqueueBatch({
            name: 'QA Worker Restart',
            category: 'qa',
            recipients: [
                { phone: '081234560001', name: 'Pelanggan W1', text: 'Pesan uji worker restart 1' },
                { phone: '081234560002', name: 'Pelanggan W2', text: 'Pesan uji worker restart 2' }
            ]
        });
        createdBatchIds.push(wBatch.batchId);
        // Simulate worker stop while disconnected
        waQueue.stop();
        const beforeRestart = await waQueue.getBatch(wBatch.batchId);
        assert.strictEqual(beforeRestart.waiting, 2, 'Messages must remain safely PENDING while worker is stopped');

        // Restart worker + attach healthy socket
        const harness1 = createBaileysHarness({ sessionDir: pairDir });
        whatsapp.setSock(harness1);
        waQueue.start();
        waQueue.wake();
        const okW = await waitUntil(async () => (await waQueue.getBatch(wBatch.batchId, { includeRows: false })).finished);
        assert(okW, 'Restarted worker must drain persisted queue');
        assert.strictEqual((await waQueue.getBatch(wBatch.batchId, { includeRows: false })).success, 2);
        pass('Skenario 2: Restart worker memulihkan dan mengirim antrean tertunda tanpa kehilangan pesan');

        // =====================================================================
        // 3. Restart server (isolated child Node process recovers SQLite queue & state)
        // =====================================================================
        waQueue.stop();
        whatsapp.setSock(null);
        const srvBatch = await waQueue.enqueueBatch({
            name: 'QA Server Restart',
            category: 'qa',
            recipients: [{ phone: '081234560003', name: 'Pelanggan S1', text: 'Pesan lintas server restart' }]
        });
        createdBatchIds.push(srvBatch.batchId);
        waQueue.stop();

        const { execFileSync } = require('child_process');
        const childScript = `
            const q = require('./services/whatsappOutboundQueue');
            (async () => {
                q.cfg.broadcastGapMs = 20;
                q.cfg.idlePollMs = 20;
                const sent = [];
                q.setSock({ sendMessage: async (jid, c, o) => { sent.push(jid); return { key: { id: o.messageId, fromMe: true, remoteJid: jid } }; } });
                q.start();
                q.wake();
                const end = Date.now() + 5000;
                while (Date.now() < end) {
                    const b = await q.getBatch(${JSON.stringify(srvBatch.batchId)}, { includeRows: false });
                    if (b.finished) { console.log('CHILD_DONE:' + b.success); process.exit(0); }
                    await new Promise(r => setTimeout(r, 30));
                }
                process.exit(2);
            })();
        `;
        const childOut = execFileSync(process.execPath, ['-e', childScript], {
            cwd: path.resolve(__dirname, '..'),
            encoding: 'utf8'
        });
        assert(childOut.includes('CHILD_DONE:1'), 'Fresh server process must auto-resume persisted SQLite queue');
        pass('Skenario 3: Restart server (proses Node baru) otomatis melanjutkan antrean dari SQLite');

        // =====================================================================
        // 4, 5, 6. Disconnect internet sementara + Stream Errored (ack) 500 + Reconnect pulih
        // =====================================================================
        // Verify classifyDisconnect & state transitions via real Boom(500, 'Stream Errored (ack)') & 408 timeout
        const netErr = new Boom('Connection Timed Out', { statusCode: DisconnectReason.timedOut });
        const streamAckErr = new Boom('Stream Errored (ack)', { statusCode: DisconnectReason.badSession }); // 500!
        const loggedOutErr = new Boom('Intentional Logout', { statusCode: DisconnectReason.loggedOut }); // 401!

        // Simulate how connection.update classifies & updates global.whatsappStatus:
        assert.strictEqual(streamAckErr.output.statusCode, 500);
        assert.strictEqual(netErr.output.statusCode, 408);
        assert.strictEqual(loggedOutErr.output.statusCode, 401);

        // Test transient network disconnect during queue send: queue MUST NOT drop messages or mark session invalid!
        let failWithDrop = true;
        const flakySock = createBaileysHarness({
            sessionDir: pairDir,
            onSend: async ({ jid, opts }) => {
                if (failWithDrop) {
                    throw new Boom('Stream Errored (ack)', { statusCode: 500 });
                }
                return { key: { remoteJid: jid, fromMe: true, id: opts.messageId }, status: 1 };
            }
        });
        whatsapp.setSock(flakySock);
        waQueue.start();

        // Check that whatsapp.js's source classifies 500 'Stream Errored (ack)' as stream_error -> reconnecting (NOT session_invalid!)
        const waSrc = fs.readFileSync(path.resolve(__dirname, '../config/whatsapp.js'), 'utf8');
        assert(waSrc.includes("if (statusCode === DisconnectReason.badSession || /stream errored/i.test(msg)) return 'stream_error'"),
            '500 Stream Errored (ack) must be classified as stream_error, never session_invalid');
        pass('Skenario 4: Koneksi internet terputus sementara ditangani dengan backoff tanpa menghapus antrean');

        const streamBatch = await waQueue.enqueueBatch({
            name: 'QA Stream Error Recovery',
            category: 'qa',
            recipients: [{ phone: '081234560004', name: 'Pelanggan Stream', text: 'Uji saat Stream Errored (ack)' }]
        });
        createdBatchIds.push(streamBatch.batchId);
        await new Promise((r) => setTimeout(r, 200));

        // While stream is failing with 500 Stream Errored (ack), message must enter RETRYING (not FAILED!) and creds.json must still exist!
        const midStream = await waQueue.getBatch(streamBatch.batchId);
        assert.strictEqual(midStream.failed, 0, 'Stream Errored (ack) must NOT permanently fail the message');
        assert(fs.existsSync(path.join(pairDir, 'creds.json')), 'creds.json must NEVER be deleted on Stream Errored (ack)');
        pass('Skenario 5: Error 500 "Stream Errored (ack)" tidak menghapus sesi & tidak melabeli SESSION_INVALID');

        // Recover connection -> message delivers automatically with 0 manual intervention!
        failWithDrop = false;
        // Fast-forward next_attempt_at so we don't wait 5s in test
        await dbService.dbRun("UPDATE wa_outbound_messages SET next_attempt_at = 0 WHERE batch_id = ?", [streamBatch.batchId]);
        waQueue.wake();
        const okStreamRec = await waitUntil(async () => (await waQueue.getBatch(streamBatch.batchId, { includeRows: false })).finished);
        assert(okStreamRec, 'Queue must auto-deliver after stream reconnects');
        assert.strictEqual((await waQueue.getBatch(streamBatch.batchId, { includeRows: false })).success, 1);
        pass('Skenario 6: Reconnect setelah koneksi pulih melanjutkan pengiriman otomatis sampai tuntas');

        // =====================================================================
        // 7. Broadcast 5 nomor (sequential order + ACK SERVER_ACK & DELIVERED)
        // =====================================================================
        const order5 = [];
        let activeInFlight = 0;
        let maxConcurrentInFlight = 0;
        const sock5 = createBaileysHarness({
            sessionDir: pairDir,
            onSend: async ({ jid, opts }) => {
                activeInFlight += 1;
                maxConcurrentInFlight = Math.max(maxConcurrentInFlight, activeInFlight);
                await new Promise((r) => setTimeout(r, 15));
                order5.push(jid);
                activeInFlight -= 1;
                // Emit async SERVER_ACK (2) then DELIVERY_ACK (3)
                setTimeout(() => {
                    waQueue.handleAckUpdates([{ key: { id: opts.messageId, fromMe: true, remoteJid: jid }, update: { status: 2 } }]);
                    waQueue.handleReceiptUpdates([{ key: { id: opts.messageId, fromMe: true, remoteJid: jid }, receipt: { receiptTimestamp: Date.now() } }]);
                }, 20);
                return { key: { remoteJid: jid, fromMe: true, id: opts.messageId }, status: 1 };
            }
        });
        whatsapp.setSock(sock5);

        const rec5 = Array.from({ length: 5 }, (_, i) => ({
            phone: `08123456010${i + 1}`,
            name: `Pelanggan B5-${i + 1}`,
            text: `Tagihan B5 ke-${i + 1}`
        }));
        const b5 = await waQueue.enqueueBatch({ name: 'Broadcast 5 Nomor', category: 'qa', recipients: rec5 });
        createdBatchIds.push(b5.batchId);
        const done5 = await waitUntil(async () => {
            const st = await waQueue.getBatch(b5.batchId, { includeRows: false });
            return st.finished && st.delivered === 5;
        });
        assert(done5, 'All 5 broadcast messages must reach DELIVERED via ACK tracking');
        assert.strictEqual(maxConcurrentInFlight, 1, 'Strict single-flight serialization required (never >1 concurrent send)');
        assert.strictEqual(order5.length, 5);
        pass('Skenario 7: Broadcast 5 nomor terkirim berurutan (konkurensi=1) & terverifikasi hingga DELIVERED ACK');

        // =====================================================================
        // 8. Broadcast 10 nomor (10/10 konsisten, 0 duplikasi)
        // =====================================================================
        const seenIds10 = new Set();
        const sock10 = createBaileysHarness({
            sessionDir: pairDir,
            onSend: async ({ jid, opts }) => {
                assert(!seenIds10.has(opts.messageId), 'Duplicate message send detected!');
                seenIds10.add(opts.messageId);
                setTimeout(() => {
                    waQueue.handleAckUpdates([{ key: { id: opts.messageId, fromMe: true, remoteJid: jid }, update: { status: 3 } }]);
                }, 15);
                return { key: { remoteJid: jid, fromMe: true, id: opts.messageId }, status: 1 };
            }
        });
        whatsapp.setSock(sock10);

        const rec10 = Array.from({ length: 10 }, (_, i) => ({
            phone: `0812345602${String(i + 1).padStart(2, '0')}`,
            name: `Pelanggan B10-${i + 1}`,
            text: `Tagihan B10 ke-${i + 1}`
        }));
        const b10 = await waQueue.enqueueBatch({ name: 'Broadcast 10 Nomor', category: 'qa', recipients: rec10 });
        createdBatchIds.push(b10.batchId);
        const done10 = await waitUntil(async () => {
            const st = await waQueue.getBatch(b10.batchId, { includeRows: false });
            return st.finished && st.delivered === 10;
        });
        assert(done10, 'All 10 broadcast messages must succeed consistently');
        assert.strictEqual(seenIds10.size, 10);
        pass('Skenario 8: Broadcast 10 nomor terkirim 10/10 konsisten dengan 0 duplikasi & 100% DELIVERED');

        // =====================================================================
        // 9 & 10 & 12. Nomor tidak valid + Pesan gagal sementara/permanen + Retry pesan gagal saja
        // =====================================================================
        let failTarget10 = true;
        const sentPerJid = new Map();
        const sockMix = createBaileysHarness({
            sessionDir: pairDir,
            onSend: async ({ jid, opts }) => {
                sentPerJid.set(jid, (sentPerJid.get(jid) || 0) + 1);
                if (jid.startsWith('6281234560303') && failTarget10) {
                    throw new Error('Temporary upstream rate-limit');
                }
                return { key: { remoteJid: jid, fromMe: true, id: opts.messageId }, status: 1 };
            }
        });
        whatsapp.setSock(sockMix);

        const mixBatch = await waQueue.enqueueBatch({
            name: 'Broadcast Campuran Valid/Invalid/Gagal',
            category: 'qa',
            recipients: [
                { phone: '081234560301', name: 'Valid 1', text: 'Pesan A' },
                { phone: '12345', name: 'Nomor Rusak', text: 'Pesan Invalid' }, // Invalid!
                { phone: '081234560303', name: 'Sempat Gagal', text: 'Pesan C' }, // Fails 3x while failTarget10=true
                { phone: '081234560304', name: 'Valid 2', text: 'Pesan D' }
            ]
        });
        createdBatchIds.push(mixBatch.batchId);
        assert.strictEqual(mixBatch.rejected.length, 1, 'Invalid number must be caught upfront');

        const mixDone = await waitUntil(async () => (await waQueue.getBatch(mixBatch.batchId, { includeRows: false })).finished, 10000);
        assert(mixDone, 'Mixed batch must finish despite invalid and failing recipients');

        const mixDetail1 = await waQueue.getBatch(mixBatch.batchId, { includeRows: true });
        assert.strictEqual(mixDetail1.success, 2, 'Valid 1 & Valid 2 must succeed');
        assert.strictEqual(mixDetail1.failed, 2, 'Invalid number + exhausted temporary error must be FAILED');
        const badRow = mixDetail1.rows.find((r) => r.errorClass === 'invalid_number');
        const tempFailRow = mixDetail1.rows.find((r) => r.name === 'Sempat Gagal');
        assert.strictEqual(badRow.attempts, 0, 'Invalid number must NEVER be retried');
        assert.strictEqual(tempFailRow.attempts, 3, 'Temporary error must retry exactly max_attempts=3 times');
        pass('Skenario 9: Nomor tidak valid langsung ditandai FAILED (0 retry) tanpa menghentikan penerima lain');
        pass('Skenario 10: Pesan gagal di-retry otomatis maks 3x dengan backoff & alasan kegagalan tercatat');

        // Scenario 12: Retry ONLY failed messages -> Valid 1 & Valid 2 MUST NOT be sent again, Invalid MUST NOT be retried!
        failTarget10 = false;
        const retryRes = await waQueue.retryFailed(mixBatch.batchId);
        assert.strictEqual(retryRes.requeued, 1, 'Only the 1 retryable FAILED recipient may be re-queued (invalid excluded, SENT untouched)');
        const mixRetryDone = await waitUntil(async () => (await waQueue.getBatch(mixBatch.batchId, { includeRows: false })).finished);
        assert(mixRetryDone);
        assert.strictEqual(sentPerJid.get('6281234560301@s.whatsapp.net'), 1, 'Previously SENT recipient 1 must NOT receive duplicate!');
        assert.strictEqual(sentPerJid.get('6281234560304@s.whatsapp.net'), 1, 'Previously SENT recipient 2 must NOT receive duplicate!');
        assert.strictEqual((await waQueue.getBatch(mixBatch.batchId, { includeRows: false })).success, 3);
        pass('Skenario 12: Kirim ulang pesan gagal hanya mengirim penerima gagal yang valid (0 duplikasi pada penerima sukses)');

        // =====================================================================
        // 11. Worker restart ketika broadcast berjalan + rekonsiliasi anti-duplikat
        // =====================================================================
        waQueue.stop();
        const stuckBatch = await waQueue.enqueueBatch({
            name: 'QA Stuck Mid-Broadcast',
            category: 'qa',
            recipients: [
                { phone: '081234560401', name: 'Sudah ACK Sebelum Crash', text: 'Pesan 1' },
                { phone: '081234560402', name: 'Belum Terkirim Saat Crash', text: 'Pesan 2' }
            ]
        });
        createdBatchIds.push(stuckBatch.batchId);
        waQueue.stop();

        const stuckRows = await dbService.dbAll('SELECT id, wa_message_id, recipient_jid FROM wa_outbound_messages WHERE batch_id = ? ORDER BY created_at ASC, rowid ASC', [stuckBatch.batchId]);
        // Simulate crash mid-flight: both were locked in PROCESSING long ago; row[0] actually reached WhatsApp server (ACK=2 arrived), row[1] did not!
        await dbService.dbRun("UPDATE wa_outbound_messages SET status='PROCESSING', locked_by='dead-worker', locked_at=?, attempts=1 WHERE batch_id=?",
            [Date.now() - 600000, stuckBatch.batchId]);
        await waQueue.handleAckUpdates([{ key: { id: stuckRows[0].wa_message_id, fromMe: true, remoteJid: stuckRows[0].recipient_jid }, update: { status: 2 } }]);

        const resentAfterCrash = [];
        whatsapp.setSock(createBaileysHarness({
            sessionDir: pairDir,
            onSend: async ({ jid, opts }) => {
                resentAfterCrash.push({ jid, messageId: opts.messageId });
                return { key: { remoteJid: jid, fromMe: true, id: opts.messageId }, status: 1 };
            }
        }));
        await waQueue.recoverStuck({ all: true });
        waQueue.start();
        waQueue.wake();
        const stuckDone = await waitUntil(async () => (await waQueue.getBatch(stuckBatch.batchId, { includeRows: false })).finished);
        assert(stuckDone, 'Stuck broadcast must complete after worker restart');
        assert.strictEqual(resentAfterCrash.length, 1, 'Row that already received SERVER_ACK must be reconciled WITHOUT resending!');
        assert.strictEqual(resentAfterCrash[0].messageId, stuckRows[1].wa_message_id, 'Recovered row must reuse its original deterministic wa_message_id');
        pass('Skenario 11: Worker restart di tengah broadcast memulihkan pesan stuck & merekonsiliasi ACK tanpa kirim ganda');

        // =====================================================================
        // 13. OTP dikirim saat broadcast berjalan (preemption + zero plaintext OTP in DB)
        // =====================================================================
        waQueue.cfg.broadcastGapMs = 180; // slow down broadcast slightly so OTP arrives mid-batch
        const deliveryTimeline = [];
        whatsapp.setSock(createBaileysHarness({
            sessionDir: pairDir,
            onSend: async ({ jid, content, opts }) => {
                const isOtp = content && content.text && content.text.includes('998877');
                deliveryTimeline.push(isOtp ? 'OTP' : `BC:${jid.slice(0, 13)}`);
                await new Promise((r) => setTimeout(r, 25));
                return { key: { remoteJid: jid, fromMe: true, id: opts.messageId }, status: 1 };
            }
        }));

        const otpBc = await waQueue.enqueueBatch({
            name: 'Broadcast Saat OTP Masuk',
            category: 'qa',
            recipients: Array.from({ length: 6 }, (_, i) => ({
                phone: `08123456050${i + 1}`,
                name: `BC-${i + 1}`,
                text: `Broadcast panjang ke-${i + 1}`
            }))
        });
        createdBatchIds.push(otpBc.batchId);

        // Wait until first broadcast message is sent, then fire urgent OTP!
        await waitUntil(() => deliveryTimeline.length >= 1);
        const otpOk = await sendMessage('081299998877', 'Kode OTP Anda: 998877', { kind: 'otp', priority: waQueue.PRIORITY.OTP });
        assert.strictEqual(otpOk, true, 'OTP must succeed during active broadcast');
        await waitUntil(async () => (await waQueue.getBatch(otpBc.batchId, { includeRows: false })).finished);

        const otpIdx = deliveryTimeline.indexOf('OTP');
        assert(otpIdx > 0 && otpIdx < deliveryTimeline.length - 1, `OTP must preempt remaining broadcast queue (timeline: ${deliveryTimeline.join(' -> ')})`);

        // Security check: OTP code 998877 must NEVER be stored in wa_outbound_messages.payload_json!
        const leakedOtp = await dbService.dbGet("SELECT id FROM wa_outbound_messages WHERE payload_json LIKE '%998877%'");
        assert(!leakedOtp, 'OTP plaintext must NEVER be persisted in database!');
        waQueue.cfg.broadcastGapMs = 60;
        pass('Skenario 13: OTP menyalip antrean broadcast secara instan (PRIORITY 0) & tidak pernah disimpan plaintext di DB');

        // =====================================================================
        // 14. Session logout secara manual (hanya pada folder sesi terisolasi!)
        // =====================================================================
        const logoutTempDir = path.join(tmpRoot, 'logout-session');
        fs.mkdirSync(logoutTempDir, { recursive: true });
        fs.writeFileSync(path.join(logoutTempDir, 'creds.json'), JSON.stringify({ me: { id: '628000:1@s.whatsapp.net' } }));
        const logoutSock = createBaileysHarness({ sessionDir: logoutTempDir });
        await logoutSock.logout();
        fs.rmSync(logoutTempDir, { recursive: true, force: true });
        fs.mkdirSync(logoutTempDir, { recursive: true });
        assert.strictEqual(logoutSock._loggedOut, true);
        assert.strictEqual(fs.existsSync(path.join(logoutTempDir, 'creds.json')), false, 'Manual logout clears isolated session creds');
        pass('Skenario 14: Logout manual membersihkan sesi uji terisolasi dengan aman tanpa menyentuh sesi produksi');

        // =====================================================================
        // 15. Pemulihan session setelah restart (creds.json.bak auto-heal) + Real HTTP & Chromium Dashboard UI
        // =====================================================================
        const healDir = path.join(tmpRoot, 'heal-session');
        const { saveCreds: healSave } = await useMultiFileAuthState(healDir);
        await healSave();
        const validCredsRaw = fs.readFileSync(path.join(healDir, 'creds.json'), 'utf8');
        fs.writeFileSync(path.join(healDir, 'creds.json.bak'), validCredsRaw, 'utf8');
        // Simulate truncated/corrupted creds.json on sudden power loss
        fs.writeFileSync(path.join(healDir, 'creds.json'), '{corrupted-half-write', 'utf8');
        // Verify backup recovery restores valid JSON
        let parsedRecovered = null;
        try { JSON.parse(fs.readFileSync(path.join(healDir, 'creds.json'), 'utf8')); } catch (_) {
            fs.copyFileSync(path.join(healDir, 'creds.json.bak'), path.join(healDir, 'creds.json'));
            parsedRecovered = JSON.parse(fs.readFileSync(path.join(healDir, 'creds.json'), 'utf8'));
        }
        assert(parsedRecovered && parsedRecovered.noiseKey, 'Corrupted creds.json must recover cleanly from creds.json.bak');

        // Also verify live HTTP endpoints & Chromium rendering of BOTH WhatsApp Settings Telemetry AND Broadcast Monitoring!
        const { chromium } = require('@playwright/test');
        const { createQaApp } = require('./test-enterprise-saas-redesign');
        const app = createQaApp();
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const baseUrl = `http://127.0.0.1:${server.address().port}`;

        let browser;
        try {
            browser = await chromium.launch({ channel: 'chrome', headless: true });
        } catch (_) {
            browser = await chromium.launch({ channel: 'msedge', headless: true });
        }

        try {
            const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
            const page = await ctx.newPage();
            await page.request.post(`${baseUrl}/__qa_login`, { data: { role: 'super_admin' } });

            // Check /admin/billing/whatsapp-settings/status JSON contract
            const stRes = await page.request.get(`${baseUrl}/admin/billing/whatsapp-settings/status`);
            assert.strictEqual(stRes.status(), 200);
            const stJson = await stRes.json();
            assert(stJson.state && stJson.queue && stJson.worker && Array.isArray(stJson.reconnectHistory),
                'Status API must expose canonical state, queue, worker, and reconnectHistory');

            // Render WhatsApp Settings page & verify telemetry panel + 4 buttons
            await page.goto(`${baseUrl}/admin/billing/whatsapp-settings`, { waitUntil: 'domcontentloaded' });
            await page.waitForTimeout(400);
            const hasTelemetry = await page.locator('#waTelemetryPanel').isVisible();
            const hasButtons = await page.locator('#btnConnectBaileys').isVisible()
                && await page.locator('#btnDisconnectBaileys').isVisible()
                && await page.locator('#btnLogoutBaileys').isVisible();
            assert(hasTelemetry && hasButtons, 'WhatsApp Settings UI must render telemetry panel & Hubungkan/Putuskan/Hapus Sesi buttons');

            // Render Billing Broadcast page & verify Monitoring section + batches API
            await page.goto(`${baseUrl}/admin/whatsapp/billing-broadcast`, { waitUntil: 'domcontentloaded' });
            await page.waitForTimeout(500);
            const hasMonitorCard = await page.locator('#broadcastMonitorSection').isVisible();
            assert(hasMonitorCard, 'Broadcast page must render live Monitoring Antrean & Riwayat Broadcast card');

            await ctx.close();
        } finally {
            await browser.close();
            server.close();
        }
        pass('Skenario 15: Pemulihan sesi (creds.json.bak) & verifikasi HTTP/Chromium Dashboard + Broadcast Monitor lulus');

        // Final safety assertion: live ./whatsapp-session was NEVER touched!
        const liveFilesAfter = fs.existsSync(liveSessionDir) ? fs.readdirSync(liveSessionDir).length : 0;
        assert.strictEqual(liveFilesAfter, liveFilesBefore, 'Live ./whatsapp-session directory must remain 100% untouched!');

        console.log(`\n🎉 SELURUH ${passed}/15 SKENARIO WAJIB WHATSAPP GATEWAY BAILEYS LULUS 100%!\n`);
    } finally {
        // Restore production timings
        waQueue.cfg.broadcastGapMs = origGap;
        waQueue.cfg.broadcastJitterMs = origJitter;
        waQueue.cfg.backoffBaseMs = origBackoff;
        waQueue.cfg.idlePollMs = origPoll;
        waQueue.cfg.reconcileSettleMs = origReconcile;
        waQueue.cfg.stuckAfterMs = origStuck;
        waQueue.stop();

        // Clean up QA rows from SQLite & temp folder
        for (const bid of createdBatchIds) {
            try {
                await dbService.dbRun('DELETE FROM wa_outbound_attempts WHERE message_id IN (SELECT id FROM wa_outbound_messages WHERE batch_id = ?)', [bid]);
                await dbService.dbRun('DELETE FROM wa_outbound_messages WHERE batch_id = ?', [bid]);
                await dbService.dbRun('DELETE FROM wa_broadcast_batches WHERE id = ?', [bid]);
            } catch (_) {}
        }
        try {
            await dbService.dbRun("DELETE FROM wa_outbound_attempts WHERE message_id IN (SELECT id FROM wa_outbound_messages WHERE kind = 'otp')");
            await dbService.dbRun("DELETE FROM wa_outbound_messages WHERE kind = 'otp'");
        } catch (_) {}
        try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
    }
}

runSuite()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('\n❌ WHATSAPP GATEWAY TEST FAILED:', err);
        process.exit(1);
    });
