-- Migration: Add indexes for financial date columns to optimize sorting and filtering
-- Date: 2026-07-04

CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(expense_date);
CREATE INDEX IF NOT EXISTS idx_other_incomes_date ON other_incomes(income_date);
CREATE INDEX IF NOT EXISTS idx_transactions_timestamp ON transactions(timestamp);
