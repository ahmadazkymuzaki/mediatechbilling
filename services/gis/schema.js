/**
 * Skema database GIS (mediatech_gis.sqlite). Hanya CREATE ... IF NOT EXISTS / ALTER ADD COLUMN.
 * Database billing TIDAK disentuh. Kolom tambahan di luar spesifikasi dasar ditandai "(+)".
 */
const SCHEMA_VERSION = 3;

const STATEMENTS = [
    `CREATE TABLE IF NOT EXISTS gis_meta (key TEXT PRIMARY KEY, value TEXT)`,

    `CREATE TABLE IF NOT EXISTS gis_features (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uuid TEXT NOT NULL UNIQUE,
        source_type TEXT,
        source_id TEXT,
        layer_code TEXT,                -- (+) layer asal fitur
        feature_code TEXT,
        name TEXT,
        description TEXT,
        status TEXT,
        latitude REAL,
        longitude REAL,
        geometry_type TEXT,
        properties_json TEXT,
        source_hash TEXT,               -- (+) hash data sumber untuk deteksi perubahan
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        deleted_at TEXT
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_gis_features_source ON gis_features(source_type, source_id) WHERE source_type IS NOT NULL AND source_id IS NOT NULL AND deleted_at IS NULL`,
    `CREATE INDEX IF NOT EXISTS idx_gis_features_layer ON gis_features(layer_code, deleted_at)`,
    `CREATE INDEX IF NOT EXISTS idx_gis_features_status ON gis_features(status)`,
    `CREATE INDEX IF NOT EXISTS idx_gis_features_code ON gis_features(feature_code)`,
    `CREATE INDEX IF NOT EXISTS idx_gis_features_name ON gis_features(name)`,
    `CREATE INDEX IF NOT EXISTS idx_gis_features_updated ON gis_features(updated_at)`,
    `CREATE INDEX IF NOT EXISTS idx_gis_features_coord ON gis_features(latitude, longitude)`,

    `CREATE TABLE IF NOT EXISTS gis_geometries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        feature_uuid TEXT NOT NULL UNIQUE,
        geometry_type TEXT NOT NULL,
        geometry_json TEXT NOT NULL,
        srid INTEGER NOT NULL DEFAULT 4326,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,

    // Indeks spasial: id = gis_features.id
    `CREATE VIRTUAL TABLE IF NOT EXISTS gis_feature_rtree USING rtree(id, min_lng, max_lng, min_lat, max_lat)`,

    `CREATE TABLE IF NOT EXISTS gis_layers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        layer_code TEXT NOT NULL UNIQUE,
        layer_name TEXT NOT NULL,
        description TEXT,
        icon TEXT,
        color TEXT,
        is_visible INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,

    `CREATE TABLE IF NOT EXISTS gis_feature_relations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_uuid TEXT NOT NULL,
        child_uuid TEXT NOT NULL,
        relation_type TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(parent_uuid, child_uuid, relation_type)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_gis_rel_child ON gis_feature_relations(child_uuid)`,

    `CREATE TABLE IF NOT EXISTS gis_external_mappings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        feature_uuid TEXT NOT NULL,
        provider TEXT NOT NULL,
        external_id TEXT,
        external_reference TEXT,
        last_synced_revision INTEGER NOT NULL DEFAULT 0,
        last_synced_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(feature_uuid, provider)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_gis_ext_lookup ON gis_external_mappings(provider, external_id)`,

    `CREATE TABLE IF NOT EXISTS gis_sync_connections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        connection_name TEXT NOT NULL,
        connection_config_json TEXT,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        last_success_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,

    `CREATE TABLE IF NOT EXISTS gis_sync_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_uuid TEXT NOT NULL UNIQUE,
        provider TEXT,
        direction TEXT,
        operation TEXT,
        feature_uuid TEXT,
        payload_json TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        available_at TEXT NOT NULL DEFAULT (datetime('now')),
        locked_at TEXT,
        completed_at TEXT,
        error_message TEXT,
        idempotency_key TEXT,           -- (+) mencegah pekerjaan ganda
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_gis_jobs_idem ON gis_sync_jobs(idempotency_key) WHERE idempotency_key IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_gis_jobs_pick ON gis_sync_jobs(status, available_at)`,

    `CREATE TABLE IF NOT EXISTS gis_sync_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_uuid TEXT,
        provider TEXT,
        direction TEXT,
        operation TEXT,
        status TEXT,
        records_processed INTEGER DEFAULT 0,
        records_failed INTEGER DEFAULT 0,
        duration_ms INTEGER DEFAULT 0,
        details_json TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,

    `CREATE TABLE IF NOT EXISTS gis_sync_conflicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        feature_uuid TEXT NOT NULL,
        provider TEXT,
        local_revision INTEGER,
        external_revision INTEGER,
        local_data_json TEXT,
        external_data_json TEXT,
        conflict_fields_json TEXT,
        resolution_status TEXT NOT NULL DEFAULT 'open',
        resolved_by TEXT,
        resolved_at TEXT,
        batch_uuid TEXT,                -- (+) asal konflik (batch impor)
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_gis_conf_status ON gis_sync_conflicts(resolution_status)`,

    `CREATE TABLE IF NOT EXISTS gis_import_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_uuid TEXT NOT NULL UNIQUE,
        filename TEXT,
        format TEXT,
        total_features INTEGER DEFAULT 0,
        new_features INTEGER DEFAULT 0,
        updated_features INTEGER DEFAULT 0,
        duplicate_features INTEGER DEFAULT 0,
        invalid_features INTEGER DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'preview',
        imported_by TEXT,
        plan_json TEXT,                 -- (+) hasil analisis untuk tahap apply
        options_json TEXT,              -- (+)
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        completed_at TEXT
    )`,

    `CREATE TABLE IF NOT EXISTS gis_export_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_uuid TEXT NOT NULL UNIQUE,
        format TEXT,
        layer_filter_json TEXT,
        total_features INTEGER DEFAULT 0,
        file_path TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        exported_by TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        completed_at TEXT
    )`,

    `CREATE TABLE IF NOT EXISTS gis_tombstones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        feature_uuid TEXT NOT NULL,
        source_type TEXT,
        source_id TEXT,
        deleted_revision INTEGER,
        deleted_at TEXT NOT NULL DEFAULT (datetime('now')),
        propagated_providers_json TEXT
    )`,

    // Token akses baca-saja (M2). Hanya hash SHA-256 yang disimpan, token asli tampil sekali saat dibuat.
    `CREATE TABLE IF NOT EXISTS gis_access_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        label TEXT,
        purpose TEXT NOT NULL DEFAULT 'google_earth',
        scope_json TEXT,
        expires_at TEXT,
        revoked_at TEXT,
        created_by TEXT,
        last_used_at TEXT,
        use_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,

    // Izin GIS per admin (menimpa bawaan peran). Disimpan di database GIS, bukan di billing.
    `CREATE TABLE IF NOT EXISTS gis_permission_overrides (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subject TEXT NOT NULL,
        permission TEXT NOT NULL,
        allowed INTEGER NOT NULL,
        updated_by TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(subject, permission)
    )`,

    `CREATE TABLE IF NOT EXISTS gis_audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor TEXT,
        action TEXT NOT NULL,
        feature_uuid TEXT,
        provider TEXT,
        old_value_json TEXT,
        new_value_json TEXT,
        result TEXT,
        details_json TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_gis_audit_time ON gis_audit_logs(created_at)`
];

const DEFAULT_LAYERS = [
    ['customers', 'Customers', 'Pelanggan', 'fa-home', '#3b82f6', 10],
    ['odc', 'ODC', 'Optical Distribution Cabinet', 'fa-server', '#8b5cf6', 20],
    ['odp', 'ODP', 'Optical Distribution Point', 'fa-circle', '#6366f1', 30],
    ['poles', 'Poles', 'Tiang', 'fa-bolt', '#f59e0b', 40],
    ['backbone', 'Fiber Backbone', 'Kabel backbone antar ODP/ODC', 'fa-project-diagram', '#c084fc', 50],
    ['feeder', 'Fiber Feeder', 'Kabel feeder', 'fa-project-diagram', '#a855f7', 55],
    ['cables', 'Fiber Distribution', 'Kabel distribusi ODP ke pelanggan', 'fa-minus', '#10b981', 60],
    ['pop', 'POP', 'Point of Presence', 'fa-building', '#ef4444', 70],
    ['olt', 'OLT', 'Optical Line Terminal', 'fa-network-wired', '#14b8a6', 80],
    ['ap', 'Access Point', 'Access Point', 'fa-wifi', '#06b6d4', 90],
    ['imported', 'Imported', 'Objek hasil impor file', 'fa-file-import', '#64748b', 100]
];

module.exports = { SCHEMA_VERSION, STATEMENTS, DEFAULT_LAYERS };
