-- Migration: Assign coverage areas to collectors
-- Date: 2026-03-12
-- Description: Create table for mapping collectors to coverage areas

CREATE TABLE IF NOT EXISTS collector_coverage_areas (
    collector_id INTEGER NOT NULL,
    coverage_area_id INTEGER NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (collector_id, coverage_area_id),
    FOREIGN KEY (collector_id) REFERENCES collectors(id) ON DELETE CASCADE,
    FOREIGN KEY (coverage_area_id) REFERENCES coverage_areas(id) ON DELETE CASCADE
);

-- Create index for performance
CREATE INDEX IF NOT EXISTS idx_collector_coverage_areas_collector_id ON collector_coverage_areas(collector_id);
CREATE INDEX IF NOT EXISTS idx_collector_coverage_areas_coverage_area_id ON collector_coverage_areas(coverage_area_id);
