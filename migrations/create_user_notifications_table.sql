-- Migration: Create User Notifications Table
-- Date: 2026-03-17
-- Description: Create a table for persistent notifications for Customers, Collectors, Technicians, Agents, and Admins.

CREATE TABLE IF NOT EXISTS user_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    user_role TEXT NOT NULL, -- 'Customer', 'Teknisi', 'Kolektor', 'Agent', 'Admin'
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    status TEXT DEFAULT 'unread', -- 'unread', 'read'
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Index for performance
CREATE INDEX IF NOT EXISTS idx_user_notif_target ON user_notifications(user_role, user_id, status);
