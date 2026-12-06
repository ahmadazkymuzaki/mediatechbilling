-- Add fcm_token column to collectors table
-- Already has push_subscription but missing fcm_token

ALTER TABLE collectors ADD COLUMN fcm_token TEXT;
