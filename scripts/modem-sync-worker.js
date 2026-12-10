/**
 * Sinkron cache modem di proses terpisah dari web (opsional).
 *   ACSLITE_SYNC_IN_WEB=false di .env, lalu: node scripts/modem-sync-worker.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
process.chdir(require('path').join(__dirname, '..'));
require('../services/acslite/sync').start({ worker: true });
