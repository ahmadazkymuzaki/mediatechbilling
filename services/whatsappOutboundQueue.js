/**
 * MediaTechBilling — WhatsApp Outbound Queue (persistent, ordered, ACK-aware)
 *
 * Replaces direct, concurrent `sock.sendMessage()` calls with ONE serialized worker per session.
 *
 * Message lifecycle (identical in DB, API and dashboard):
 *   PENDING     menunggu giliran
 *   PROCESSING  sedang dikirim oleh worker (dikunci: locked_by/locked_at)
 *   RETRYING    gagal sementara / hasil tidak pasti, dijadwalkan ulang (backoff)
 *   SENT        diterima socket & diteruskan ke server WhatsApp (ack_level 1, atau 2 = server ack)
 *   DELIVERED   perangkat penerima mengirim delivery/read receipt (ack_level >= 3)
 *   FAILED      gagal permanen / percobaan habis (alasan di last_error)
 *
 * Anti-duplicate: every message owns a stable WhatsApp message-id (wa_message_id) that is reused on every
 * attempt. If the connection drops after the write began, the outcome is RECONCILED against received ACKs
 * before any resend; when still unknown the SAME id is resent (WhatsApp de-duplicates by id).
 *
 * Safe additive schema only (CREATE TABLE IF NOT EXISTS). Rollback = DROP the 4 wa_* tables below.
 */
const crypto = require('crypto');
const os = require('os');
const logger = require('../config/logger');
const { toWhatsAppJid } = require('../utils/phone');

const SESSION_ID = 'default';
const WORKER_ID = `${os.hostname()}-${process.pid}-${crypto.randomBytes(2).toString('hex')}`;

const STATUS = Object.freeze({
    PENDING: 'PENDING', PROCESSING: 'PROCESSING', RETRYING: 'RETRYING',
    SENT: 'SENT', DELIVERED: 'DELIVERED', FAILED: 'FAILED'
});
const PRIORITY = Object.freeze({ OTP: 0, TRANSACTIONAL: 1, NORMAL: 3, BROADCAST: 5 });

const cfg = {
    maxAttempts: 3,
    sendTimeoutMs: 45000,
    stuckAfterMs: 90000,
    broadcastGapMs: null,           // null => read setting whatsapp_rate_limit.delayBetweenMessages (default 2s)
    broadcastJitterMs: 1000,
    backoffBaseMs: 4000,
    backoffMaxMs: 60000,
    idlePollMs: 1500,
    reconcileSettleMs: 2500,
    directWaitMs: 60000
};

const state = {
    started: false,
    timer: null,
    running: false,
    wakeRequested: false,
    nextBroadcastAt: 0,
    currentMessageId: null,
    sock: null,
    probe: null,           // () => boolean : actual connection state supplied by whatsapp.js
    db: null,
    directPayloads: new Map(), // rowId -> { content, resolve, settled }
    ackSeen: new Map(),        // waMessageId -> { level, at }
    lastTickAt: null,
    schemaReady: null
};

/* ------------------------------ helpers ------------------------------ */
const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getDb() {
    if (!state.db) state.db = require('./dbService');
    return state.db;
}
const dbRun = (sql, p = []) => getDb().dbRun(sql, p);
const dbGet = (sql, p = []) => getDb().dbGet(sql, p);
const dbAll = (sql, p = []) => getDb().dbAll(sql, p);

function maskJid(jid) {
    const d = String(jid || '').split('@')[0].replace(/\D/g, '');
    if (d.length <= 6) return '***';
    return `${d.slice(0, 4)}${'*'.repeat(Math.max(2, d.length - 6))}${d.slice(-2)}`;
}

function newWaMessageId() {
    return '3EB0' + crypto.randomBytes(9).toString('hex').toUpperCase();
}

function slog(level, event, fields = {}) {
    // Structured log. NEVER include message text, payloads, tokens, credentials.
    const entry = { event, session: SESSION_ID, worker: WORKER_ID, ...fields };
    try { logger[level](`[WA-QUEUE] ${JSON.stringify(entry)}`); } catch (_) { /* ignore */ }
}

function getGapMs() {
    if (cfg.broadcastGapMs !== null) return cfg.broadcastGapMs;
    try {
        const { getSetting } = require('../config/settingsManager');
        const s = Number(getSetting('whatsapp_rate_limit.delayBetweenMessages', 2));
        return Math.max(1, Number.isFinite(s) ? s : 2) * 1000;
    } catch (_) { return 2000; }
}

function backoffMs(attempt) {
    const base = Math.min(cfg.backoffBaseMs * Math.pow(2, Math.max(0, attempt - 1)), cfg.backoffMaxMs);
    return base + Math.floor(Math.random() * Math.min(1000, cfg.backoffBaseMs));
}

/**
 * Classify a send error.
 *  invalid_number | permanent  -> FAILED, never retried
 *  connection                  -> outcome possibly unknown, does NOT burn an attempt
 *  temporary                   -> retry with exponential backoff (max 3 attempts)
 */
function classifyError(err) {
    const msg = String((err && (err.message || err)) || 'unknown error');
    const code = (err && (err.output?.statusCode || err.statusCode || err.data)) || null;
    const m = msg.toLowerCase();
    if (/invalid (phone|number|jid)|not registered|not-registered|no whatsapp account|exists.*false/.test(m)) return { cls: 'invalid_number', message: msg };
    if (/not-authorized|forbidden|bad-request|item-not-found|blocked|account.*banned|privacy/.test(m) || code === 403 || code === 401) return { cls: 'permanent', message: msg };
    if (/connection closed|connection lost|not connected|socket|stream errored|stream:error|precondition required|\b428\b|restart required|ws not open|timed out.*connection/.test(m) || code === 428 || code === 408 && /connection/.test(m)) return { cls: 'connection', message: msg };
    return { cls: 'temporary', message: msg };
}

/* ------------------------------ schema ------------------------------ */
function ensureSchema() {
    if (state.schemaReady) return state.schemaReady;
    state.schemaReady = (async () => {
        await dbRun(`CREATE TABLE IF NOT EXISTS wa_outbound_messages (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL DEFAULT 'default',
            batch_id TEXT,
            kind TEXT NOT NULL DEFAULT 'notification',
            priority INTEGER NOT NULL DEFAULT 3,
            recipient_jid TEXT NOT NULL,
            recipient_masked TEXT,
            recipient_name TEXT,
            payload_json TEXT,
            payload_hash TEXT,
            status TEXT NOT NULL DEFAULT 'PENDING',
            attempts INTEGER NOT NULL DEFAULT 0,
            max_attempts INTEGER NOT NULL DEFAULT 3,
            next_attempt_at INTEGER NOT NULL DEFAULT 0,
            locked_by TEXT,
            locked_at INTEGER,
            wa_message_id TEXT,
            ack_level INTEGER NOT NULL DEFAULT 0,
            unknown_outcome INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            last_error_class TEXT,
            meta_json TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            sent_at TEXT,
            server_ack_at TEXT,
            delivered_at TEXT,
            read_at TEXT
        )`);
        await dbRun('CREATE INDEX IF NOT EXISTS idx_wa_out_pick ON wa_outbound_messages(status, priority, next_attempt_at, created_at)');
        await dbRun('CREATE INDEX IF NOT EXISTS idx_wa_out_batch ON wa_outbound_messages(batch_id)');
        await dbRun('CREATE INDEX IF NOT EXISTS idx_wa_out_waid ON wa_outbound_messages(wa_message_id)');
        await dbRun(`CREATE TABLE IF NOT EXISTS wa_outbound_attempts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            message_id TEXT NOT NULL,
            attempt_no INTEGER NOT NULL,
            worker_id TEXT,
            started_at TEXT NOT NULL,
            finished_at TEXT,
            duration_ms INTEGER,
            outcome TEXT,
            error_class TEXT,
            error TEXT,
            wa_message_id TEXT
        )`);
        await dbRun('CREATE INDEX IF NOT EXISTS idx_wa_att_msg ON wa_outbound_attempts(message_id)');
        await dbRun(`CREATE TABLE IF NOT EXISTS wa_broadcast_batches (
            id TEXT PRIMARY KEY,
            name TEXT,
            category TEXT,
            created_by TEXT,
            total INTEGER NOT NULL DEFAULT 0,
            rejected INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        )`);
        await dbRun(`CREATE TABLE IF NOT EXISTS wa_session_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL DEFAULT 'default',
            event TEXT NOT NULL,
            state TEXT,
            status_code INTEGER,
            detail TEXT,
            created_at TEXT NOT NULL
        )`);
        await dbRun('CREATE INDEX IF NOT EXISTS idx_wa_evt_time ON wa_session_events(created_at)');
    })();
    return state.schemaReady;
}

/* ------------------------------ socket binding ------------------------------ */
function setSock(sockInstance) { state.sock = sockInstance || null; if (sockInstance) wake(); }
function setConnectionProbe(fn) { state.probe = typeof fn === 'function' ? fn : null; }
function isConnected() {
    if (!state.sock) return false;
    if (state.probe) { try { return !!state.probe(state.sock); } catch (_) { return false; } }
    return true;
}

/* ------------------------------ enqueue ------------------------------ */
async function insertMessage({ id, batchId, kind, priority, jid, name, content, meta, persistPayload }) {
    const ts = nowIso();
    const payloadJson = persistPayload ? JSON.stringify(content) : null;
    const hash = crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, 16);
    await dbRun(
        `INSERT INTO wa_outbound_messages
         (id, session_id, batch_id, kind, priority, recipient_jid, recipient_masked, recipient_name, payload_json, payload_hash,
          status, attempts, max_attempts, next_attempt_at, wa_message_id, meta_json, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?, 'PENDING', 0, ?, 0, ?, ?, ?, ?)`,
        [id, SESSION_ID, batchId || null, kind, priority, jid, maskJid(jid), name || null, payloadJson, hash,
            cfg.maxAttempts, newWaMessageId(), meta ? JSON.stringify(meta) : null, ts, ts]
    );
}

/**
 * Persistent enqueue (broadcast / scheduled). Validates every recipient first; invalid numbers are recorded
 * as FAILED(invalid_number) immediately and NEVER retried. Survives restarts (payload stored in DB).
 */
async function enqueueBatch({ recipients, kind = 'broadcast', priority = PRIORITY.BROADCAST, name = null, category = null, createdBy = null }) {
    await ensureSchema();
    const batchId = crypto.randomUUID();
    const accepted = [];
    const rejected = [];
    const ts = nowIso();
    const seen = new Set();

    for (const r of recipients || []) {
        const phone = r && r.phone;
        const text = r && r.text;
        const jid = phone ? toWhatsAppJid(phone) : null;
        if (!jid) { rejected.push({ phone: phone || '', reason: 'Nomor tidak valid', meta: r && r.meta }); continue; }
        if (!text || !String(text).trim()) { rejected.push({ phone, reason: 'Isi pesan kosong', meta: r && r.meta }); continue; }
        // de-dupe identical (recipient + text) inside one batch
        const key = `${jid}|${crypto.createHash('md5').update(String(text)).digest('hex')}`;
        if (seen.has(key)) { rejected.push({ phone, reason: 'Duplikat dalam batch', meta: r && r.meta }); continue; }
        seen.add(key);
        accepted.push({ jid, text: String(text), name: r.name || null, meta: r.meta || null });
    }

    await dbRun(`INSERT INTO wa_broadcast_batches (id, name, category, created_by, total, rejected, created_at) VALUES (?,?,?,?,?,?,?)`,
        [batchId, name, category, createdBy, accepted.length + rejected.length, rejected.length, ts]);

    for (const a of accepted) {
        await insertMessage({
            id: crypto.randomUUID(), batchId, kind, priority, jid: a.jid, name: a.name,
            content: { text: a.text }, meta: a.meta, persistPayload: true
        });
    }
    for (const rj of rejected) {
        const id = crypto.randomUUID();
        await dbRun(
            `INSERT INTO wa_outbound_messages (id, session_id, batch_id, kind, priority, recipient_jid, recipient_masked, status, attempts, max_attempts,
              next_attempt_at, last_error, last_error_class, meta_json, created_at, updated_at)
             VALUES (?,?,?,?,?,?,?, 'FAILED', 0, ?, 0, ?, 'invalid_number', ?, ?, ?)`,
            [id, SESSION_ID, batchId, kind, priority, String(rj.phone || ''), maskJid(rj.phone), cfg.maxAttempts, rj.reason,
                rj.meta ? JSON.stringify(rj.meta) : null, ts, ts]);
    }
    slog('info', 'batch_enqueued', { batchId, accepted: accepted.length, rejected: rejected.length, kind, priority });
    start();
    wake();
    return { batchId, accepted: accepted.length, rejected: rejected.map((x) => ({ phone: x.phone, reason: x.reason })) };
}

/**
 * In-process "send and wait" used by OTP / notifications / bot replies. Goes through the same serialized
 * worker (high priority jumps ahead of broadcast). Payload is kept ONLY in memory (never persisted: OTP safety).
 */
async function sendDirect({ jid, content, kind = 'notification', priority = PRIORITY.TRANSACTIONAL, meta = null, timeoutMs }) {
    if (!jid) return { success: false, error: 'Invalid phone number format', errorClass: 'invalid_number' };
    if (!isConnected()) return { success: false, error: 'WhatsApp not connected', errorClass: 'connection' };
    try { await ensureSchema(); } catch (e) { return directFallback(jid, content, e); }

    const id = crypto.randomUUID();
    await insertMessage({ id, batchId: null, kind, priority, jid, content, meta, persistPayload: false });
    const row = await dbGet('SELECT wa_message_id FROM wa_outbound_messages WHERE id = ?', [id]);

    return new Promise((resolve) => {
        const entry = { content, resolve, settled: false };
        state.directPayloads.set(id, entry);
        const t = setTimeout(async () => {
            if (entry.settled) return;
            entry.settled = true;
            state.directPayloads.delete(id);
            const cur = await dbGet('SELECT status FROM wa_outbound_messages WHERE id = ?', [id]).catch(() => null);
            if (cur && cur.status === STATUS.PENDING) {
                await markFailed(id, 'Timeout menunggu antrean (dibatalkan agar tidak terkirim terlambat)', 'temporary');
            }
            resolve({ success: false, error: 'queue timeout', errorClass: 'temporary', messageRowId: id, waMessageId: row && row.wa_message_id });
        }, timeoutMs || cfg.directWaitMs);
        entry.timer = t;
        start();
        wake();
    });
}

async function directFallback(jid, content, cause) {
    // Queue DB unavailable: never block critical messages (OTP). Send straight through the socket.
    slog('error', 'queue_db_unavailable_direct_send', { to: maskJid(jid), reason: String(cause && cause.message) });
    try {
        await state.sock.sendMessage(jid, content);
        return { success: true, fallback: true };
    } catch (e) { return { success: false, error: e.message }; }
}

/* ------------------------------ state transitions ------------------------------ */
async function markFailed(id, error, cls) {
    await dbRun(`UPDATE wa_outbound_messages SET status='FAILED', last_error=?, last_error_class=?, locked_by=NULL, locked_at=NULL, updated_at=?,
                 payload_json = CASE WHEN kind='otp' THEN NULL ELSE payload_json END WHERE id=?`,
        [String(error).slice(0, 500), cls || 'temporary', nowIso(), id]);
}

async function markSent(row, waMessageId, level = 1) {
    const ts = nowIso();
    await dbRun(`UPDATE wa_outbound_messages SET status = CASE WHEN status='DELIVERED' THEN status ELSE 'SENT' END,
                 sent_at = COALESCE(sent_at, ?), ack_level = MAX(ack_level, ?), unknown_outcome = 0,
                 last_error = NULL, last_error_class = NULL, locked_by=NULL, locked_at=NULL, updated_at=?,
                 wa_message_id = COALESCE(?, wa_message_id),
                 payload_json = CASE WHEN kind='otp' THEN NULL ELSE payload_json END
                 WHERE id=?`, [ts, level, ts, waMessageId || null, row.id]);
    // Billing integration: only mark last_broadcast_at after the message really left the socket
    try {
        const meta = row.meta_json ? JSON.parse(row.meta_json) : null;
        if (meta && meta.invoice_id) {
            await dbRun("UPDATE invoices SET last_broadcast_at = datetime('now','+7 hours') WHERE id = ?", [meta.invoice_id]);
        } else if (meta && meta.customer_id) {
            await dbRun("UPDATE customers SET last_broadcast_at = datetime('now','+7 hours') WHERE id = ?", [meta.customer_id]);
        }
    } catch (e) { slog('warn', 'broadcast_marker_update_failed', { messageId: row.id, reason: e.message }); }
}

async function scheduleRetry(row, errorMsg, cls, { burnAttempt = true, unknown = false, delayMs } = {}) {
    const attempts = burnAttempt ? row.attempts : Math.max(0, row.attempts - 1);
    const wait = delayMs !== undefined ? delayMs : (burnAttempt ? backoffMs(row.attempts) : 5000);
    await dbRun(`UPDATE wa_outbound_messages SET status='RETRYING', attempts=?, next_attempt_at=?, last_error=?, last_error_class=?,
                 unknown_outcome = ?, locked_by=NULL, locked_at=NULL, updated_at=? WHERE id=?`,
        [attempts, Date.now() + wait, String(errorMsg).slice(0, 500), cls, unknown ? 1 : 0, nowIso(), row.id]);
}

/* ------------------------------ ACK handling ------------------------------ */
/** Baileys `messages.update` : [{ key:{id,fromMe,remoteJid}, update:{status} }]  (status 2=server,3=delivered,4=read,5=played) */
async function handleAckUpdates(updates) {
    if (!Array.isArray(updates)) return;
    for (const u of updates) {
        try {
            const id = u && u.key && u.key.id;
            const status = u && u.update && u.update.status;
            if (!id || !u.key.fromMe || typeof status !== 'number') continue;
            state.ackSeen.set(id, { level: Math.max(status, (state.ackSeen.get(id) || { level: 0 }).level), at: Date.now() });
            if (state.ackSeen.size > 5000) {
                const cutoff = Date.now() - 3600000;
                for (const [k, v] of state.ackSeen) if (v.at < cutoff) state.ackSeen.delete(k);
            }
            await ensureSchema();
            const row = await dbGet('SELECT id, status, ack_level, kind, meta_json FROM wa_outbound_messages WHERE wa_message_id = ?', [id]);
            if (!row) continue;
            const ts = nowIso();
            if (status >= 2 && row.status !== STATUS.SENT && row.status !== STATUS.DELIVERED) {
                // reconciliation: the server DID receive it even though our attempt looked unknown/failed
                await markSent({ ...row }, id, status);
                slog('info', 'ack_reconciled', { messageId: row.id, ack: status });
            }
            if (status >= 2) await dbRun('UPDATE wa_outbound_messages SET ack_level=MAX(ack_level,?), server_ack_at=COALESCE(server_ack_at,?), updated_at=? WHERE id=?', [status, ts, ts, row.id]);
            if (status >= 3) await dbRun("UPDATE wa_outbound_messages SET status='DELIVERED', delivered_at=COALESCE(delivered_at,?), updated_at=? WHERE id=?", [ts, ts, row.id]);
            if (status >= 4) await dbRun('UPDATE wa_outbound_messages SET read_at=COALESCE(read_at,?) WHERE id=?', [ts, row.id]);
            slog('info', 'ack', { messageId: row.id, waMessageId: id, ack: status });
        } catch (e) { slog('warn', 'ack_handle_error', { reason: e.message }); }
    }
}

/** Baileys `message-receipt.update` : [{ key:{id,fromMe,remoteJid}, receipt:{receiptTimestamp,readTimestamp,playedTimestamp} }] */
async function handleReceiptUpdates(receipts) {
    if (!Array.isArray(receipts)) return;
    const items = [];
    for (const r of receipts) {
        const key = r && r.key;
        const rc = r && r.receipt;
        if (!key || !key.id || !key.fromMe || !rc) continue;
        let status = 3; // DELIVERY_ACK
        if (rc.playedTimestamp) status = 5;
        else if (rc.readTimestamp) status = 4;
        items.push({ key, update: { status } });
    }
    if (items.length > 0) {
        await handleAckUpdates(items);
    }
}

/* ------------------------------ worker ------------------------------ */
async function claimNext() {
    const now = Date.now();
    const lowPriorityBlocked = now < state.nextBroadcastAt;
    const row = await dbGet(
        `SELECT * FROM wa_outbound_messages
         WHERE session_id = ? AND status IN ('PENDING','RETRYING') AND next_attempt_at <= ? ${lowPriorityBlocked ? 'AND priority < 5' : ''}
         ORDER BY priority ASC, created_at ASC LIMIT 1`, [SESSION_ID, now]);
    if (!row) return null;
    const res = await dbRun(
        `UPDATE wa_outbound_messages SET status='PROCESSING', locked_by=?, locked_at=?, attempts=attempts+1, updated_at=?
         WHERE id=? AND status IN ('PENDING','RETRYING')`, [WORKER_ID, now, nowIso(), row.id]);
    if (!res || !res.changes) return null; // lost the race to another worker
    state.currentMessageId = row.id;
    return { ...row, status: STATUS.PROCESSING, attempts: row.attempts + 1 };
}

function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Send timed out (connection may be unstable)')), ms);
        promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
}

async function processRow(row) {
    const started = Date.now();
    state.currentMessageId = row.id;
    const direct = state.directPayloads.get(row.id);
    const attemptNo = row.attempts;
    let content = direct ? direct.content : null;
    if (!content && row.payload_json) { try { content = JSON.parse(row.payload_json); } catch (_) { content = null; } }

    const attemptRec = await dbRun(
        'INSERT INTO wa_outbound_attempts (message_id, attempt_no, worker_id, started_at, wa_message_id) VALUES (?,?,?,?,?)',
        [row.id, attemptNo, WORKER_ID, nowIso(), row.wa_message_id]);
    const finishAttempt = (outcome, cls, err) => dbRun(
        'UPDATE wa_outbound_attempts SET finished_at=?, duration_ms=?, outcome=?, error_class=?, error=? WHERE id=?',
        [nowIso(), Date.now() - started, outcome, cls || null, err ? String(err).slice(0, 300) : null, attemptRec.lastID]).catch(() => {});
    const settle = (result) => {
        if (direct && !direct.settled) {
            direct.settled = true; clearTimeout(direct.timer); state.directPayloads.delete(row.id);
            direct.resolve({ ...result, messageRowId: row.id, waMessageId: row.wa_message_id });
        }
    };

    try {
        if (!content) {
            await markFailed(row.id, 'Isi pesan tidak tersedia (proses restart sebelum terkirim)', 'permanent');
            await finishAttempt('failed', 'permanent', 'payload_lost');
            settle({ success: false, error: 'payload_lost', errorClass: 'permanent' });
            return;
        }

        // Reconcile first: an earlier attempt may already have been acknowledged by WhatsApp.
        if (row.unknown_outcome) {
            await sleep(cfg.reconcileSettleMs);
            const seen = state.ackSeen.get(row.wa_message_id);
            if (seen && seen.level >= 2) {
                await markSent(row, row.wa_message_id, seen.level);
                await finishAttempt('reconciled_sent', null, null);
                slog('info', 'reconciled_without_resend', { messageId: row.id, to: row.recipient_masked, ack: seen.level });
                settle({ success: true, reconciled: true });
                return;
            }
        }

        if (!isConnected()) {
            await scheduleRetry(row, 'WhatsApp belum terhubung', 'connection', { burnAttempt: false, unknown: !!row.unknown_outcome });
            await finishAttempt('deferred', 'connection', 'not_connected');
            settle({ success: false, error: 'WhatsApp not connected', errorClass: 'connection' });
            return;
        }

        const sock = state.sock;
        const result = await withTimeout(
            sock.sendMessage(row.recipient_jid, content, { messageId: row.wa_message_id }),
            cfg.sendTimeoutMs);
        const waId = (result && result.key && result.key.id) || row.wa_message_id;
        await markSent(row, waId, 1);
        await finishAttempt('sent', null, null);
        slog('info', 'sent', { messageId: row.id, to: row.recipient_masked, kind: row.kind, attempt: attemptNo, ms: Date.now() - started, waMessageId: waId });
        settle({ success: true });
    } catch (err) {
        const { cls, message } = classifyError(err);
        const timedOut = /timed out/i.test(message);
        const unknown = timedOut || cls === 'connection';
        slog('warn', 'send_failed', { messageId: row.id, to: row.recipient_masked, attempt: attemptNo, class: cls, reason: message.slice(0, 160), ms: Date.now() - started });
        await finishAttempt('error', cls, message);

        if (cls === 'invalid_number' || cls === 'permanent') {
            await markFailed(row.id, message, cls);
            settle({ success: false, error: message, errorClass: cls });
        } else if (cls === 'connection') {
            // Not the message's fault: don't burn an attempt; reconcile before resending (same message-id).
            await scheduleRetry(row, message, cls, { burnAttempt: false, unknown: true, delayMs: 5000 });
            settle({ success: false, error: message, errorClass: cls });
        } else if (row.attempts >= row.max_attempts) {
            await markFailed(row.id, `${message} (gagal setelah ${row.attempts} percobaan)`, cls);
            settle({ success: false, error: message, errorClass: cls });
        } else {
            await scheduleRetry(row, message, cls, { burnAttempt: true, unknown });
            settle({ success: false, error: message, errorClass: cls });
        }
    } finally {
        state.currentMessageId = null;
        if (row.priority >= PRIORITY.BROADCAST) {
            state.nextBroadcastAt = Date.now() + getGapMs() + Math.floor(Math.random() * cfg.broadcastJitterMs);
        }
    }
}

async function tick() {
    if (state.running) { state.wakeRequested = true; return; }
    state.running = true;
    state.lastTickAt = Date.now();
    let delay = cfg.idlePollMs;
    try {
        await ensureSchema();
        if (state.recoveryReady) {
            await state.recoveryReady;
            state.recoveryReady = null;
        }
        if (isConnected()) {
            let processedAny = false;
            while (state.started && isConnected()) {
                const row = await claimNext();
                if (!row) break;
                processedAny = true;
                await processRow(row);
            }
            if (processedAny) {
                delay = 20;
            } else if (Date.now() < state.nextBroadcastAt) {
                delay = Math.min(cfg.idlePollMs, Math.max(50, state.nextBroadcastAt - Date.now()));
            }
        } else {
            delay = 2000;
        }
    } catch (e) {
        slog('error', 'tick_error', { reason: e.message });
        delay = 3000;
    } finally {
        state.running = false;
        if (state.started) {
            if (state.wakeRequested) { state.wakeRequested = false; delay = 0; }
            state.timer = setTimeout(tick, delay);
            if (state.timer.unref) state.timer.unref();
        }
    }
}

function wake() {
    if (!state.started) return;
    if (state.running) { state.wakeRequested = true; return; }
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(tick, 0);
    if (state.timer.unref) state.timer.unref();
}

/** Detect messages stuck in PROCESSING (crash / worker restart) and reconcile them. */
async function recoverStuck({ all = false, foreignOnly = false } = {}) {
    await ensureSchema();
    const cutoff = Date.now() - cfg.stuckAfterMs;
    let rows;
    if (foreignOnly) {
        rows = await dbAll(`SELECT * FROM wa_outbound_messages WHERE status='PROCESSING' AND COALESCE(locked_by,'') != ?`, [WORKER_ID]);
    } else if (all) {
        rows = await dbAll(`SELECT * FROM wa_outbound_messages WHERE status='PROCESSING'`);
    } else {
        rows = await dbAll(`SELECT * FROM wa_outbound_messages WHERE status='PROCESSING' AND locked_at < ?`, [cutoff]);
    }
    let recovered = 0;
    for (const row of rows) {
        if (row.id === state.currentMessageId) continue;
        const seen = state.ackSeen.get(row.wa_message_id);
        if (seen && seen.level >= 2) {
            await markSent(row, row.wa_message_id, seen.level);
        } else if (!row.payload_json && !state.directPayloads.has(row.id)) {
            await markFailed(row.id, 'Worker restart saat pengiriman (isi pesan tidak disimpan demi keamanan)', 'permanent');
        } else if (row.attempts >= row.max_attempts) {
            await markFailed(row.id, 'Tersangkut saat diproses dan percobaan habis', 'temporary');
        } else {
            await scheduleRetry(row, 'Tersangkut saat diproses (worker restart/crash) — rekonsiliasi lalu kirim ulang dengan ID yang sama', 'temporary',
                { burnAttempt: false, unknown: true, delayMs: 0 });
        }
        recovered++;
        slog('warn', 'stuck_recovered', { messageId: row.id, to: row.recipient_masked, attempts: row.attempts });
    }
    return recovered;
}

function start() {
    if (state.started) return;
    state.started = true;
    state.recoveryReady = ensureSchema()
        .then(() => recoverStuck({ foreignOnly: true }))
        .then((n) => { if (n) slog('warn', 'startup_recovery', { recovered: n }); })
        .catch((e) => slog('error', 'startup_recovery_failed', { reason: e.message }));
    state.timer = setTimeout(tick, 50);
    if (state.timer.unref) state.timer.unref();
    state.stuckTimer = setInterval(() => recoverStuck().catch(() => {}), 30000);
    if (state.stuckTimer.unref) state.stuckTimer.unref();
}

function stop() {
    state.started = false;
    if (state.timer) clearTimeout(state.timer);
    if (state.stuckTimer) clearInterval(state.stuckTimer);
    state.timer = null; state.stuckTimer = null;
}

/* ------------------------------ queries / admin actions ------------------------------ */
async function getBatch(batchId, { includeRows = true } = {}) {
    await ensureSchema();
    const batch = await dbGet('SELECT * FROM wa_broadcast_batches WHERE id = ?', [batchId]);
    if (!batch) return null;
    const c = await dbAll('SELECT status, COUNT(*) n FROM wa_outbound_messages WHERE batch_id=? GROUP BY status', [batchId]);
    const counts = { PENDING: 0, PROCESSING: 0, RETRYING: 0, SENT: 0, DELIVERED: 0, FAILED: 0 };
    c.forEach((r) => { counts[r.status] = r.n; });
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const success = counts.SENT + counts.DELIVERED;
    const waiting = counts.PENDING + counts.RETRYING;
    const done = success + counts.FAILED;
    const out = {
        id: batch.id, name: batch.name, category: batch.category, createdAt: batch.created_at,
        total, success, failed: counts.FAILED, waiting, processing: counts.PROCESSING,
        retrying: counts.RETRYING, delivered: counts.DELIVERED,
        progress: total ? Math.round((done / total) * 100) : 100,
        finished: total > 0 && waiting + counts.PROCESSING === 0,
        counts
    };
    if (includeRows) {
        out.rows = (await dbAll(
            `SELECT id, recipient_masked AS recipient, recipient_name AS name, status, attempts, max_attempts, ack_level AS ackLevel, unknown_outcome AS unknownOutcome,
                    last_error AS error, last_error_class AS errorClass, created_at AS createdAt, sent_at AS sentAt,
                    server_ack_at AS serverAckAt, delivered_at AS deliveredAt, read_at AS readAt, meta_json
             FROM wa_outbound_messages WHERE batch_id=? ORDER BY created_at ASC, rowid ASC`, [batchId]))
            .map((r) => { const { meta_json, ...rest } = r; return rest; });
    }
    return out;
}

async function listRecentBatches(limit = 10) {
    await ensureSchema();
    const batches = await dbAll('SELECT id FROM wa_broadcast_batches ORDER BY created_at DESC LIMIT ?', [limit]);
    const out = [];
    for (const b of batches) {
        const detail = await getBatch(b.id, { includeRows: false });
        if (detail) out.push(detail);
    }
    return out;
}

/** Re-queue FAILED only. Never touches SENT/DELIVERED; invalid numbers are excluded. Same wa_message_id => no duplicates. */
async function retryFailed(batchId) {
    await ensureSchema();
    const res = await dbRun(
        `UPDATE wa_outbound_messages SET status='PENDING', attempts=0, next_attempt_at=0, last_error=NULL, locked_by=NULL, locked_at=NULL, updated_at=?
         WHERE batch_id=? AND status='FAILED' AND COALESCE(last_error_class,'') NOT IN ('invalid_number') AND payload_json IS NOT NULL`,
        [nowIso(), batchId]);
    if (res.changes) { start(); wake(); }
    slog('info', 'batch_retry_failed', { batchId, requeued: res.changes });
    return { requeued: res.changes };
}

async function getQueueStats() {
    await ensureSchema();
    const rows = await dbAll(`SELECT status, COUNT(*) n FROM wa_outbound_messages WHERE status IN ('PENDING','PROCESSING','RETRYING') GROUP BY status`);
    const counts = { PENDING: 0, PROCESSING: 0, RETRYING: 0 };
    rows.forEach((r) => { counts[r.status] = r.n; });
    const oldest = await dbGet(`SELECT MIN(created_at) t FROM wa_outbound_messages WHERE status IN ('PENDING','RETRYING')`);
    const stuck = await dbGet(`SELECT COUNT(*) n FROM wa_outbound_messages WHERE status='PROCESSING' AND locked_at < ?`, [Date.now() - cfg.stuckAfterMs]);
    const noAck = await dbGet(`SELECT COUNT(*) n FROM wa_outbound_messages WHERE status='SENT' AND ack_level < 2 AND sent_at < ?`, [new Date(Date.now() - 180000).toISOString()]);
    return {
        pending: counts.PENDING, processing: counts.PROCESSING, retrying: counts.RETRYING,
        total: counts.PENDING + counts.PROCESSING + counts.RETRYING,
        oldestWaitingAt: oldest && oldest.t || null, stuck: stuck ? stuck.n : 0, sentWithoutAck: noAck ? noAck.n : 0,
        worker: { id: WORKER_ID, running: state.started, lastTickAt: state.lastTickAt ? new Date(state.lastTickAt).toISOString() : null,
            socketConnected: isConnected() }
    };
}

async function recordSessionEvent(event, stateName, statusCode, detail) {
    try {
        await ensureSchema();
        await dbRun('INSERT INTO wa_session_events (session_id, event, state, status_code, detail, created_at) VALUES (?,?,?,?,?,?)',
            [SESSION_ID, event, stateName || null, statusCode ?? null, detail ? String(detail).slice(0, 300) : null, nowIso()]);
        await dbRun("DELETE FROM wa_session_events WHERE id NOT IN (SELECT id FROM wa_session_events ORDER BY id DESC LIMIT 500)");
    } catch (_) { /* never break connection handling */ }
}

async function getSessionEvents(limit = 20) {
    await ensureSchema();
    return dbAll('SELECT event, state, status_code AS statusCode, detail, created_at AS at FROM wa_session_events ORDER BY id DESC LIMIT ?', [limit]);
}

/** Retention: purge finished rows older than N days (keeps queue lean). */
async function purgeOld(days = 30) {
    await ensureSchema();
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    const r = await dbRun("DELETE FROM wa_outbound_messages WHERE status IN ('SENT','DELIVERED','FAILED') AND updated_at < ?", [cutoff]);
    return r.changes || 0;
}

module.exports = {
    STATUS, PRIORITY, SESSION_ID, WORKER_ID, cfg,
    ensureSchema, setSock, setConnectionProbe, isConnected,
    enqueueBatch, sendDirect, handleAckUpdates, handleReceiptUpdates,
    start, stop, wake, recoverStuck,
    getBatch, listRecentBatches, retryFailed, getQueueStats,
    recordSessionEvent, getSessionEvents, purgeOld,
    classifyError, maskJid, _state: state
};
