-- Migration: Add ODP Type and Fiber Tracking columns
-- Date: 2026-05-01
-- Description: Add type to ODPs and detailed tracking to network segments

-- Add type to ODPs
ALTER TABLE odps ADD COLUMN type VARCHAR(20) DEFAULT 'ODP';

-- Add fiber tracking to network segments
ALTER TABLE network_segments ADD COLUMN core_count INTEGER;
ALTER TABLE network_segments ADD COLUMN core_color VARCHAR(50);
ALTER TABLE network_segments ADD COLUMN tube_color VARCHAR(50);
ALTER TABLE network_segments ADD COLUMN coordinates TEXT;
