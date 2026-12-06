-- Centralized User Management: Telegram Bot Accounts & Role Mapping
CREATE TABLE IF NOT EXISTS telegram_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_user_id TEXT UNIQUE NOT NULL,
    username TEXT,
    name TEXT NOT NULL,
    linked_role TEXT NOT NULL DEFAULT 'admin',
    linked_user_id INTEGER,
    linked_username TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    notes TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE INDEX IF NOT EXISTS idx_telegram_users_tg_id ON telegram_users(telegram_user_id);
CREATE INDEX IF NOT EXISTS idx_telegram_users_status ON telegram_users(status);
CREATE INDEX IF NOT EXISTS idx_telegram_users_linked_role ON telegram_users(linked_role);

-- Backfill from any active telegram_sessions if present
INSERT OR IGNORE INTO telegram_users (telegram_user_id, username, name, linked_role, linked_username, status, created_at, updated_at)
SELECT
    CAST(telegram_user_id AS TEXT),
    username,
    COALESCE(NULLIF(username, ''), 'Telegram #' || CAST(telegram_user_id AS TEXT)),
    COALESCE(NULLIF(role, ''), 'admin'),
    username,
    'active',
    COALESCE(login_time, datetime('now', '+7 hours')),
    datetime('now', '+7 hours')
FROM telegram_sessions
WHERE telegram_user_id IS NOT NULL;
