-- Migration: Add detailed tracking columns to cable routes
-- Date: 2026-05-04
-- Description: Add attenuation and ONT details to cable routes

ALTER TABLE cable_routes ADD COLUMN odp_attenuation DECIMAL(5,2);
ALTER TABLE cable_routes ADD COLUMN house_attenuation DECIMAL(5,2);
ALTER TABLE cable_routes ADD COLUMN connector_type VARCHAR(20);
ALTER TABLE cable_routes ADD COLUMN ont_sn VARCHAR(100);
