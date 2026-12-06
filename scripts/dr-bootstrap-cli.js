#!/usr/bin/env node
/**
 * MediaTech Billing — Bare-Metal Disaster Recovery CLI Bootstrap Helper
 *
 * Safe Read / Staged-Only CLI utilities for new server installations:
 *   node scripts/dr-bootstrap-cli.js --list
 *   node scripts/dr-bootstrap-cli.js --preview <backup_id>
 *   node scripts/dr-bootstrap-cli.js --stage-full <backup_id>
 *   node scripts/dr-bootstrap-cli.js --decrypt-file <in.enc> <out>
 *
 * Note: Never overwrites production database automatically.
 */
require('dotenv').config();
const path = require('path');
const { decryptFileAesGcm, resolveBackupEncryptionPassphrase } = require('../migrations/backup_dr_schema');
const disasterRecoveryService = require('../services/disasterRecoveryService');

async function main() {
    const args = process.argv.slice(2);
    const cmd = args[0];

    if (!cmd || cmd === '--help' || cmd === '-h') {
        console.log([
            'MediaTech Billing — Disaster Recovery Bootstrap CLI',
            '',
            'Commands:',
            '  --list                          List available backup manifests from Google Drive & local cache',
            '  --preview <backup_id>           Validate manifest & checksums on Google Drive before recovery',
            '  --stage-full <backup_id>        Download, decrypt & stage Full DR into isolated recovery-staging/',
            '  --decrypt-file <in.enc> <out>   Decrypt a single MTBKP01 AES-256-GCM encrypted backup file',
            ''
        ].join('\n'));
        process.exit(0);
    }

    if (cmd === '--list') {
        const list = await disasterRecoveryService.listAvailableSnapshots();
        console.table(list.map((s) => ({
            source: s.source,
            backup_id: s.backup_id,
            type: s.backup_type,
            tier: s.tier,
            created_at: s.created_at,
            files: s.total_files ?? '-'
        })));
        process.exit(0);
    }

    if (cmd === '--preview' && args[1]) {
        const pv = await disasterRecoveryService.previewAndValidateSnapshot({
            backupId: args[1],
            verifyRemoteFiles: true
        });
        console.log(JSON.stringify({ ...pv, files: `[${pv.files?.length || 0} files omitted]` }, null, 2));
        process.exit(pv.manifest_valid ? 0 : 2);
    }

    if (cmd === '--stage-full' && args[1]) {
        const res = await disasterRecoveryService.executeStagedRecovery({
            backupId: args[1],
            recoveryType: 'full_dr',
            actor: { id: 'cli', name: 'CLI Bootstrap Admin' }
        });
        console.log('✅ Staged Recovery Verified (Production NOT overwritten):');
        console.log(JSON.stringify(res, null, 2));
        process.exit(0);
    }

    if (cmd === '--decrypt-file' && args[1] && args[2]) {
        const key = resolveBackupEncryptionPassphrase(args[3] || null);
        if (!key) {
            throw new Error('Set BACKUP_ENCRYPTION_KEY in .env or pass passphrase as 4th argument.');
        }
        await decryptFileAesGcm(path.resolve(args[1]), path.resolve(args[2]), key);
        console.log(`✅ Decrypted successfully -> ${path.resolve(args[2])}`);
        process.exit(0);
    }

    throw new Error(`Unknown command or missing arguments: ${args.join(' ')}`);
}

main().catch((err) => {
    console.error('❌ DR CLI Error:', err.message);
    process.exit(1);
});
