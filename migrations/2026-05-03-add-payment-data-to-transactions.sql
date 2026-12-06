-- Migration: Add payment_data column to payment_gateway_transactions
-- Description: Stores the full JSON response from payment gateways for local checkout display.

ALTER TABLE payment_gateway_transactions ADD COLUMN payment_data TEXT;
