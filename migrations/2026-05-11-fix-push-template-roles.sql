-- Migration: Fix Push Template Roles Mapping
-- Date: 2026-05-11
-- Description: Correcting the target_role for system templates that were defaulted to 'Customer'

-- 1. Admin Role
UPDATE push_templates 
SET target_role = 'Admin' 
WHERE id IN ('system_new_registration', 'system_new_trouble_ticket', 'system_installation_completed');

-- 2. Technician Role
UPDATE push_templates 
SET target_role = 'Technician' 
WHERE id IN ('system_technician_assigned', 'system_new_installation_job');

-- 3. Collector Role
UPDATE push_templates 
SET target_role = 'Collector' 
WHERE id = 'system_collector_commission';

-- 4. Customer Role (Ensure they are correct)
UPDATE push_templates 
SET target_role = 'Customer' 
WHERE id IN ('system_payment_success', 'system_customer_activated', 'system_trouble_status_update');

-- 5. Optional: Clean up any templates that might have been added with wrong IDs or roles
DELETE FROM push_templates WHERE id = 'template_id' OR id = '';
