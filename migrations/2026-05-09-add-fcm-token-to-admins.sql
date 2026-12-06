-- Migration: Add FCM Token to Admins
-- Date: 2026-05-09

ALTER TABLE admins ADD COLUMN fcm_token TEXT;
