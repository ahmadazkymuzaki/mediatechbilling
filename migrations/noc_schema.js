/**
 * NOC (Network Operations Center) Database Schema Migration
 * Idempotent & aman dijalankan berkali-kali tanpa merusak tabel Billing existing.
 */
const billingManager = require('../config/billing');

const db = () => billingManager.db;
const dbRun = (sql, params = []) => new Promise((resolve, reject) =>
    db().run(sql, params, function (err) { return err ? reject(err) : resolve(this); }));

const NOC_PERMISSIONS = [
    // Dashboard & Monitoring
    ['noc.dashboard.view', 'Dashboard', 'Melihat NOC Dashboard utama'],
    ['noc.monitoring.view', 'Monitoring', 'Melihat status monitoring & snapshot jaringan'],
    // Router / MikroTik
    ['noc.router.view', 'MikroTik', 'Melihat daftar & detail router MikroTik'],
    ['noc.router.resource.view', 'MikroTik', 'Melihat resource CPU, RAM, Storage & log router'],
    ['noc.router.interface.view', 'MikroTik', 'Melihat daftar interface & trafik RX/TX'],
    ['noc.router.interface.manage', 'MikroTik', 'Enable/Disable interface router (berisiko tinggi — perlu approval jika kritikal)'],
    ['noc.router.pppoe.view', 'MikroTik', 'Melihat active sessions PPPoE'],
    ['noc.router.pppoe.disconnect', 'MikroTik', 'Memutus sesi PPPoE pelanggan untuk troubleshooting'],
    ['noc.router.command.execute', 'MikroTik', 'Menjalankan perintah allowlist pada router (mis. ping)'],
    // OLT ZTE C300
    ['noc.olt.view', 'OLT', 'Melihat daftar & detail OLT ZTE C300'],
    ['noc.olt.board.view', 'OLT', 'Melihat informasi board/slot & chassis OLT'],
    ['noc.olt.pon.view', 'OLT', 'Melihat status port PON & jumlah ONU'],
    ['noc.olt.onu.view', 'OLT', 'Melihat daftar ONU, status & optical power'],
    ['noc.olt.command.execute', 'OLT', 'Menjalankan perintah allowlist OLT (perlu approval untuk tindakan kritikal)'],
    // GenieACS
    ['noc.genieacs.view', 'GenieACS', 'Melihat inventory & status perangkat GenieACS'],
    ['noc.genieacs.device.view', 'GenieACS', 'Melihat detail parameter & riwayat task perangkat'],
    ['noc.genieacs.task.execute', 'GenieACS', 'Menjalankan task allowlist GenieACS (refresh/reboot)'],
    // Customer Troubleshooting
    ['noc.customer.view', 'Troubleshooting', 'Mencari & melihat info operasional pelanggan (tanpa ubah billing)'],
    // Incident & Maintenance
    ['noc.incident.view', 'Incident', 'Melihat daftar & detail tiket incident'],
    ['noc.incident.manage', 'Incident', 'Membuat, memperbarui, dan mengeskalasi tiket incident'],
    ['noc.maintenance.manage', 'Operasional', 'Mengelola jadwal maintenance & shift handover'],
    // Upstream, Topology, Alert, Report, Audit
    ['noc.upstream.view', 'Upstream', 'Melihat & memantau target Metro/Upstream'],
    ['noc.topology.view', 'Topologi', 'Melihat visualisasi topologi jaringan'],
    ['noc.alert.view', 'Alert', 'Melihat & menangani alert monitoring'],
    ['noc.report.view', 'Laporan', 'Melihat laporan uptime, downtime & kinerja NOC'],
    ['noc.audit.view', 'Audit', 'Melihat audit log aktivitas & perintah perangkat NOC'],
    // Firebase Cloud Messaging (Hanya aktif jika diberikan khusus oleh Super Admin)
    ['noc.fcm.view', 'FCM Management', 'Melihat dashboard monitoring & diagnostik perangkat FCM'],
    ['noc.fcm.manage', 'FCM Management', 'Mengirim Test Notification & mengelola status perangkat FCM']
];

// Default permission untuk role `noc` (prinsip least privilege: tidak otomatis dapat perintah kritikal OLT/interface manage)
const DEFAULT_NOC_ROLE_PERMISSIONS = [
    'noc.dashboard.view',
    'noc.monitoring.view',
    'noc.router.view',
    'noc.router.resource.view',
    'noc.router.interface.view',
    'noc.router.pppoe.view',
    'noc.router.pppoe.disconnect',
    'noc.router.command.execute',
    'noc.olt.view',
    'noc.olt.board.view',
    'noc.olt.pon.view',
    'noc.olt.onu.view',
    'noc.genieacs.view',
    'noc.genieacs.device.view',
    'noc.genieacs.task.execute',
    'noc.customer.view',
    'noc.incident.view',
    'noc.incident.manage',
    'noc.maintenance.manage',
    'noc.upstream.view',
    'noc.topology.view',
    'noc.alert.view',
    'noc.report.view',
    'noc.audit.view'
];

const DEFAULT_TECHNICIAN_NOC_PERMISSIONS = [
    'noc.incident.view',
    'noc.customer.view'
];

// Grup preset permission untuk pembuatan akun NOC
const NOC_PERMISSION_GROUPS = {
    noc_operator: {
        label: 'NOC Operator (Standar)',
        permissions: DEFAULT_NOC_ROLE_PERMISSIONS
    },
    noc_senior: {
        label: 'NOC Senior (Termasuk pengajuan perintah Interface & OLT)',
        permissions: [
            ...DEFAULT_NOC_ROLE_PERMISSIONS,
            'noc.router.interface.manage',
            'noc.olt.command.execute'
        ]
    },
    noc_viewer: {
        label: 'NOC Monitoring Read-Only',
        permissions: [
            'noc.dashboard.view',
            'noc.monitoring.view',
            'noc.router.view',
            'noc.router.resource.view',
            'noc.router.interface.view',
            'noc.router.pppoe.view',
            'noc.olt.view',
            'noc.olt.board.view',
            'noc.olt.pon.view',
            'noc.olt.onu.view',
            'noc.genieacs.view',
            'noc.genieacs.device.view',
            'noc.customer.view',
            'noc.incident.view',
            'noc.upstream.view',
            'noc.topology.view',
            'noc.alert.view',
            'noc.report.view',
            'noc.audit.view'
        ]
    }
};

let migrationPromise = null;

async function runNocMigration() {
    if (migrationPromise) return migrationPromise;
    migrationPromise = (async () => {
        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_permissions (
                code TEXT PRIMARY KEY,
                category TEXT NOT NULL,
                description TEXT NOT NULL
            )
        `);
        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_role_permissions (
                role TEXT NOT NULL,
                permission_code TEXT NOT NULL,
                allowed INTEGER NOT NULL DEFAULT 1,
                updated_by TEXT,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (role, permission_code)
            )
        `);
        // Tabel khusus Akun NOC (terpisah penuh dari tabel admins / User Management Administrasi)
        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_accounts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE,
                password TEXT NOT NULL,
                name TEXT NOT NULL,
                email TEXT DEFAULT '',
                phone_number TEXT DEFAULT '',
                phone_country_code TEXT DEFAULT 'ID',
                role TEXT NOT NULL DEFAULT 'noc' CHECK (role = 'noc'),
                permission_group TEXT NOT NULL DEFAULT 'noc_operator',
                is_active INTEGER NOT NULL DEFAULT 1,
                is_two_factor_enabled INTEGER NOT NULL DEFAULT 0,
                two_factor_secret TEXT,
                wa_otp_code TEXT,
                wa_otp_expires DATETIME,
                last_login_at DATETIME,
                last_active_at DATETIME,
                last_ip TEXT,
                created_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await dbRun('CREATE INDEX IF NOT EXISTS idx_noc_accounts_active ON noc_accounts(is_active, last_active_at DESC)');

        // Override permission per akun NOC
        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_account_permissions (
                noc_account_id INTEGER NOT NULL,
                permission_code TEXT NOT NULL,
                allowed INTEGER NOT NULL DEFAULT 1,
                updated_by TEXT,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (noc_account_id, permission_code)
            )
        `);

        // Izin NOC eksplisit untuk akun Admin tertentu (Admin TIDAK otomatis mendapat permission NOC!)
        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_admin_permissions (
                admin_id INTEGER NOT NULL,
                permission_code TEXT NOT NULL,
                allowed INTEGER NOT NULL DEFAULT 1,
                updated_by TEXT,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (admin_id, permission_code)
            )
        `);

        // Status aktual background monitoring worker
        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_worker_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                status TEXT NOT NULL DEFAULT 'idle', -- idle | running | stopped | error
                started_at DATETIME,
                last_poll_started_at DATETIME,
                last_poll_completed_at DATETIME,
                last_duration_ms INTEGER,
                total_cycles INTEGER NOT NULL DEFAULT 0,
                polled_devices INTEGER NOT NULL DEFAULT 0,
                polled_targets INTEGER NOT NULL DEFAULT 0,
                last_error TEXT,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await dbRun(`INSERT OR IGNORE INTO noc_worker_state (id, status, updated_at) VALUES (1, 'idle', CURRENT_TIMESTAMP)`);

        // Migrasi aman non-destruktif: pindahkan baris di tabel admins yang SECARA EKSPLISIT memiliki role = 'noc'
        // (tidak pernah menebak dari username Admin!)
        const misplacedNocRows = await new Promise((resolve) =>
            db().all(
                "SELECT * FROM admins WHERE LOWER(TRIM(COALESCE(role, ''))) = 'noc'",
                (err, rows) => resolve(rows || [])
            )
        );
        for (const oldRow of misplacedNocRows) {
            const existsInNoc = await new Promise((resolve) =>
                db().get('SELECT id FROM noc_accounts WHERE LOWER(username) = LOWER(?)', [oldRow.username], (e, r) => resolve(r || null))
            );
            let newNocId = existsInNoc ? existsInNoc.id : null;
            if (!newNocId) {
                const ins = await dbRun(
                    `INSERT INTO noc_accounts (
                        username, password, name, phone_number, phone_country_code,
                        role, permission_group, is_active, is_two_factor_enabled, two_factor_secret,
                        created_by, created_at, updated_at
                     ) VALUES (?, ?, ?, ?, ?, 'noc', 'noc_operator', ?, ?, ?, 'migration', COALESCE(?, CURRENT_TIMESTAMP), CURRENT_TIMESTAMP)`,
                    [
                        oldRow.username,
                        oldRow.password,
                        oldRow.name || oldRow.username,
                        oldRow.phone_number || '',
                        oldRow.phone_country_code || 'ID',
                        oldRow.is_active !== undefined && oldRow.is_active !== null ? Number(oldRow.is_active) : 1,
                        oldRow.is_two_factor_enabled ? 1 : 0,
                        oldRow.two_factor_secret || null,
                        oldRow.created_at || null
                    ]
                );
                newNocId = ins.lastID;
            }
            // Pindahkan override permission jika ada di noc_user_permissions lama
            const legacyPerms = await new Promise((resolve) =>
                db().all('SELECT * FROM noc_user_permissions WHERE admin_id = ?', [oldRow.id], (e, r) => resolve(r || []))
            );
            for (const lp of legacyPerms) {
                await dbRun(
                    `INSERT OR IGNORE INTO noc_account_permissions (noc_account_id, permission_code, allowed, updated_by)
                     VALUES (?, ?, ?, ?)`,
                    [newNocId, lp.permission_code, lp.allowed, lp.updated_by || 'migration']
                );
            }
            await dbRun('DELETE FROM noc_user_permissions WHERE admin_id = ?', [oldRow.id]);
            await dbRun("DELETE FROM admins WHERE id = ? AND LOWER(TRIM(COALESCE(role, ''))) = 'noc'", [oldRow.id]);
        }

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_devices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                device_type TEXT NOT NULL, -- mikrotik | olt_zte_c300 | genieacs | upstream | switch | other
                host TEXT,
                port INTEGER,
                protocol TEXT DEFAULT 'api', -- api | rest | telnet | ssh | snmp | icmp | http
                external_ref_table TEXT, -- routers | olts | null
                external_ref_id INTEGER,
                area_id INTEGER,
                location TEXT,
                vendor TEXT,
                model TEXT,
                is_active INTEGER NOT NULL DEFAULT 1,
                polling_interval_sec INTEGER NOT NULL DEFAULT 60,
                metadata_json TEXT DEFAULT '{}',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await dbRun('CREATE INDEX IF NOT EXISTS idx_noc_devices_type ON noc_devices(device_type, is_active)');
        await dbRun('CREATE INDEX IF NOT EXISTS idx_noc_devices_ref ON noc_devices(external_ref_table, external_ref_id)');

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_device_credentials (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id INTEGER NOT NULL UNIQUE,
                username_enc TEXT,
                password_enc TEXT,
                community_enc TEXT,
                token_enc TEXT,
                key_version INTEGER NOT NULL DEFAULT 1,
                updated_by TEXT,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_device_status (
                device_id INTEGER PRIMARY KEY,
                status TEXT NOT NULL DEFAULT 'not_configured', -- online | degraded | offline | unknown | not_configured
                identity TEXT,
                version TEXT,
                uptime TEXT,
                cpu_load REAL,
                memory_usage REAL,
                storage_usage REAL,
                temperature REAL,
                latency_ms REAL,
                packet_loss REAL,
                rx_bps REAL,
                tx_bps REAL,
                active_pppoe INTEGER,
                interfaces_down INTEGER,
                onu_total INTEGER,
                onu_online INTEGER,
                onu_offline INTEGER,
                details_json TEXT DEFAULT '{}',
                last_checked_at DATETIME,
                last_online_at DATETIME,
                last_error TEXT,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await dbRun(`
            CREATE TABLE IF NOT EXISTS logs_db.noc_monitoring_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id INTEGER NOT NULL,
                status TEXT NOT NULL,
                cpu_load REAL,
                memory_usage REAL,
                latency_ms REAL,
                packet_loss REAL,
                rx_bps REAL,
                tx_bps REAL,
                active_pppoe INTEGER,
                onu_online INTEGER,
                onu_offline INTEGER,
                captured_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await dbRun('CREATE INDEX IF NOT EXISTS logs_db.idx_noc_snap_dev_time ON noc_monitoring_snapshots(device_id, captured_at DESC)');

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_interface_metrics (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id INTEGER NOT NULL,
                interface_name TEXT NOT NULL,
                interface_type TEXT,
                running INTEGER,
                disabled INTEGER,
                rx_bps REAL DEFAULT 0,
                tx_bps REAL DEFAULT 0,
                mac_address TEXT,
                comment TEXT,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (device_id, interface_name)
            )
        `);

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_network_targets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                provider TEXT,
                gateway_ip TEXT,
                target_ips_json TEXT NOT NULL DEFAULT '[]', -- multi-target array untuk menghindari false positive
                router_id INTEGER,
                interface_name TEXT,
                bandwidth_mbps REAL,
                location TEXT,
                status TEXT NOT NULL DEFAULT 'not_configured', -- online | degraded | offline | unknown | not_configured
                latency_ms REAL,
                packet_loss REAL,
                rx_bps REAL,
                tx_bps REAL,
                utilization_pct REAL,
                targets_reachable INTEGER DEFAULT 0,
                targets_total INTEGER DEFAULT 0,
                last_checked_at DATETIME,
                last_downtime_at DATETIME,
                last_error TEXT,
                is_active INTEGER NOT NULL DEFAULT 1,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_alert_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                category TEXT NOT NULL,
                metric TEXT NOT NULL, -- device_offline | latency_high | packet_loss_high | cpu_high | ram_high | bandwidth_high | mass_outage
                operator TEXT NOT NULL DEFAULT 'gte',
                threshold REAL NOT NULL DEFAULT 0,
                time_window_sec INTEGER NOT NULL DEFAULT 300,
                cooldown_sec INTEGER NOT NULL DEFAULT 900,
                priority TEXT NOT NULL DEFAULT 'high',
                notify_whatsapp INTEGER NOT NULL DEFAULT 0,
                wa_recipients_json TEXT DEFAULT '[]',
                message_template TEXT,
                is_active INTEGER NOT NULL DEFAULT 1,
                updated_by TEXT,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_alerts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                dedup_key TEXT NOT NULL,
                rule_id INTEGER,
                category TEXT NOT NULL,
                priority TEXT NOT NULL DEFAULT 'medium', -- critical | high | medium | low
                device_id INTEGER,
                target_id INTEGER,
                area_id INTEGER,
                title TEXT NOT NULL,
                trigger_condition TEXT,
                status TEXT NOT NULL DEFAULT 'open', -- open | acknowledged | resolved
                incident_id INTEGER,
                wa_notified_at DATETIME,
                triggered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                acknowledged_by TEXT,
                acknowledged_at DATETIME,
                resolved_by TEXT,
                resolved_at DATETIME,
                history_json TEXT DEFAULT '[]'
            )
        `);
        await dbRun('CREATE INDEX IF NOT EXISTS idx_noc_alerts_status ON noc_alerts(status, priority, triggered_at DESC)');
        await dbRun('CREATE INDEX IF NOT EXISTS idx_noc_alerts_dedup ON noc_alerts(dedup_key, status)');

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_incidents (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                incident_number TEXT NOT NULL UNIQUE,
                title TEXT NOT NULL,
                category TEXT NOT NULL, -- Metro | Upstream | Core Router | Distribution Router | OLT | PON | ONU | ODP | PPPoE | Backbone | Pelanggan | Lainnya
                priority TEXT NOT NULL DEFAULT 'medium', -- critical | high | medium | low
                status TEXT NOT NULL DEFAULT 'open', -- open | acknowledged | investigating | escalated | resolved | closed
                area_id INTEGER,
                location TEXT,
                affected_customers_count INTEGER NOT NULL DEFAULT 0,
                is_mass_outage INTEGER NOT NULL DEFAULT 0,
                mass_outage_key TEXT,
                assigned_to TEXT,
                assigned_technician_id INTEGER,
                created_by TEXT NOT NULL,
                occurred_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                acknowledged_at DATETIME,
                resolved_at DATETIME,
                closed_at DATETIME,
                chronology TEXT,
                troubleshooting_steps TEXT,
                inspection_result TEXT,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await dbRun('CREATE INDEX IF NOT EXISTS idx_noc_incidents_status ON noc_incidents(status, priority, occurred_at DESC)');
        await dbRun('CREATE INDEX IF NOT EXISTS idx_noc_incidents_mass ON noc_incidents(mass_outage_key, status)');

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_incident_comments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                incident_id INTEGER NOT NULL,
                author_username TEXT NOT NULL,
                author_role TEXT NOT NULL,
                action_type TEXT DEFAULT 'comment', -- comment | status_change | escalation | field_report
                body TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await dbRun('CREATE INDEX IF NOT EXISTS idx_noc_inc_comments ON noc_incident_comments(incident_id, created_at ASC)');

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_incident_devices (
                incident_id INTEGER NOT NULL,
                device_id INTEGER NOT NULL,
                PRIMARY KEY (incident_id, device_id)
            )
        `);
        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_incident_customers (
                incident_id INTEGER NOT NULL,
                customer_id INTEGER NOT NULL,
                PRIMARY KEY (incident_id, customer_id)
            )
        `);

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_maintenances (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                device_id INTEGER,
                area_id INTEGER,
                target_label TEXT,
                scheduled_start DATETIME NOT NULL,
                scheduled_end DATETIME NOT NULL,
                description TEXT,
                assigned_staff TEXT,
                service_impact TEXT,
                status TEXT NOT NULL DEFAULT 'scheduled', -- scheduled | in_progress | completed | cancelled
                created_by TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_shift_handovers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                outgoing_staff TEXT NOT NULL,
                incoming_staff TEXT NOT NULL,
                open_incidents_json TEXT DEFAULT '[]',
                ongoing_issues TEXT,
                completed_activities TEXT,
                pending_tasks TEXT,
                handover_notes TEXT,
                handover_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                created_by TEXT NOT NULL
            )
        `);

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_topology_nodes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                label TEXT NOT NULL,
                node_type TEXT NOT NULL, -- upstream | core_router | distribution_router | olt | odc | odp | onu
                device_id INTEGER,
                external_ref_table TEXT,
                external_ref_id INTEGER,
                area_id INTEGER,
                pos_x REAL DEFAULT 0,
                pos_y REAL DEFAULT 0,
                metadata_json TEXT DEFAULT '{}',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_topology_connections (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                parent_node_id INTEGER NOT NULL,
                child_node_id INTEGER NOT NULL,
                link_label TEXT,
                link_type TEXT DEFAULT 'fiber',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (parent_node_id, child_node_id)
            )
        `);

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_device_commands (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id INTEGER,
                device_type TEXT NOT NULL,
                target_ref TEXT,
                command_key TEXT NOT NULL, -- allowlisted action key only
                params_json TEXT DEFAULT '{}', -- hanya parameter aman (tanpa secret)
                risk_level TEXT NOT NULL DEFAULT 'low', -- low | medium | high
                requires_approval INTEGER NOT NULL DEFAULT 0,
                approval_status TEXT NOT NULL DEFAULT 'not_required', -- not_required | pending | approved | rejected
                approved_by TEXT,
                approved_at DATETIME,
                approval_note TEXT,
                reason TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'queued', -- pending_approval | queued | running | succeeded | failed | rejected
                requested_by TEXT NOT NULL,
                requested_role TEXT NOT NULL,
                result_summary TEXT,
                result_json TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                executed_at DATETIME
            )
        `);
        await dbRun('CREATE INDEX IF NOT EXISTS idx_noc_cmd_status ON noc_device_commands(status, approval_status, created_at DESC)');

        await dbRun(`
            CREATE TABLE IF NOT EXISTS noc_audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                actor_username TEXT NOT NULL,
                actor_role TEXT NOT NULL,
                device_id INTEGER,
                device_label TEXT,
                action_type TEXT NOT NULL,
                safe_params_json TEXT DEFAULT '{}',
                reason TEXT,
                result_status TEXT NOT NULL, -- success | failed | denied | pending_approval
                result_message TEXT,
                source_ip TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await dbRun('CREATE INDEX IF NOT EXISTS idx_noc_audit_time ON noc_audit_logs(created_at DESC)');

        // Bersihkan auto-grant lama pada role 'admin' yang dibuat oleh 'system'
        // (Admin biasa TIDAK boleh otomatis mendapatkan seluruh permission NOC!)
        await dbRun("DELETE FROM noc_role_permissions WHERE role = 'admin' AND updated_by = 'system'");

        // Seed permissions & default role permissions (idempotent)
        for (const [code, category, description] of NOC_PERMISSIONS) {
            await dbRun(
                'INSERT OR IGNORE INTO noc_permissions (code, category, description) VALUES (?, ?, ?)',
                [code, category, description]
            );
            await dbRun(
                'INSERT OR IGNORE INTO noc_role_permissions (role, permission_code, allowed, updated_by) VALUES (?, ?, 1, ?)',
                ['super_admin', code, 'system']
            );
            // Role 'admin' default allowed = 0 (hanya aktif bila diberi izin eksplisit!)
            await dbRun(
                'INSERT OR IGNORE INTO noc_role_permissions (role, permission_code, allowed, updated_by) VALUES (?, ?, 0, ?)',
                ['admin', code, 'system_default_off']
            );
        }
        for (const code of DEFAULT_NOC_ROLE_PERMISSIONS) {
            await dbRun(
                'INSERT OR IGNORE INTO noc_role_permissions (role, permission_code, allowed, updated_by) VALUES (?, ?, 1, ?)',
                ['noc', code, 'system']
            );
        }
        for (const code of DEFAULT_TECHNICIAN_NOC_PERMISSIONS) {
            await dbRun(
                'INSERT OR IGNORE INTO noc_role_permissions (role, permission_code, allowed, updated_by) VALUES (?, ?, 1, ?)',
                ['technician', code, 'system']
            );
        }

        // Seed default alert rules jika tabel masih kosong
        const existingRules = await new Promise((resolve) =>
            db().get('SELECT COUNT(*) AS cnt FROM noc_alert_rules', (e, r) => resolve(r ? r.cnt : 0)));
        if (existingRules === 0) {
            const defaultRules = [
                ['Router / OLT Offline', 'Core Router', 'device_offline', 'eq', 1, 180, 900, 'critical'],
                ['Metro / Upstream Latency Tinggi', 'Upstream', 'latency_high', 'gte', 120, 300, 900, 'high'],
                ['Metro / Upstream Packet Loss Tinggi', 'Upstream', 'packet_loss_high', 'gte', 10, 300, 900, 'high'],
                ['CPU Router Tinggi (>85%)', 'Core Router', 'cpu_high', 'gte', 85, 300, 1200, 'medium'],
                ['RAM Router Tinggi (>85%)', 'Core Router', 'ram_high', 'gte', 85, 300, 1200, 'medium'],
                ['Utilisasi Bandwidth >85%', 'Upstream', 'bandwidth_high', 'gte', 85, 300, 1200, 'medium'],
                ['Indikasi Mass Outage Area', 'Backbone', 'mass_outage', 'gte', 15, 600, 1800, 'critical']
            ];
            for (const [name, cat, metric, op, thr, win, cd, prio] of defaultRules) {
                await dbRun(
                    `INSERT INTO noc_alert_rules (name, category, metric, operator, threshold, time_window_sec, cooldown_sec, priority, notify_whatsapp, updated_by)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'system')`,
                    [name, cat, metric, op, thr, win, cd, prio]
                );
            }
        }
    })().catch((err) => {
        migrationPromise = null;
        throw err;
    });
    return migrationPromise;
}

module.exports = {
    NOC_PERMISSIONS,
    DEFAULT_NOC_ROLE_PERMISSIONS,
    DEFAULT_TECHNICIAN_NOC_PERMISSIONS,
    NOC_PERMISSION_GROUPS,
    runNocMigration
};
