-- DDL Schema for Gym Supabase Project
-- Run this in the Gym Supabase SQL Editor.

-- ============================================================================
-- 1. WhatsApp Baileys Auth Session State Table
-- ============================================================================
CREATE TABLE IF NOT EXISTS whatsapp_auth_state (
  session_id TEXT NOT NULL,
  key_type TEXT NOT NULL,
  key_id TEXT NOT NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (session_id, key_type, key_id)
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_auth_state_session
ON whatsapp_auth_state (session_id, key_type);

ALTER TABLE whatsapp_auth_state ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow all for whatsapp_auth_state" ON whatsapp_auth_state;
DROP POLICY IF EXISTS "Service role full access whatsapp_auth_state" ON whatsapp_auth_state;
CREATE POLICY "Service role full access whatsapp_auth_state"
ON whatsapp_auth_state FOR ALL TO service_role USING (true) WITH CHECK (true);

-- ============================================================================
-- 2. Gym Members Table (if not already created by the Flutter app)
-- ============================================================================
CREATE TABLE IF NOT EXISTS members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sr_no INTEGER,
  name TEXT NOT NULL,
  phone_no TEXT,
  membership_fees NUMERIC,
  start_date DATE,
  due_date DATE,
  payment_date DATE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================================
-- 3. Gym Bulk WhatsApp Jobs Table
-- ============================================================================
CREATE TABLE IF NOT EXISTS whatsapp_bulk_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status TEXT NOT NULL DEFAULT 'running', -- 'running', 'completed', 'failed', 'cancelled'
  total INTEGER NOT NULL DEFAULT 0,
  processed INTEGER NOT NULL DEFAULT 0,
  sent INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  current_member_name TEXT,
  cancel_requested BOOLEAN NOT NULL DEFAULT FALSE,
  error TEXT,
  started_at TIMESTAMPTZ DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

-- Only one running bulk job at a time (23505 on concurrent start)
CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_bulk_jobs_single_running
ON whatsapp_bulk_jobs (status)
WHERE status = 'running';

ALTER TABLE whatsapp_bulk_jobs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role full access whatsapp_bulk_jobs" ON whatsapp_bulk_jobs;
CREATE POLICY "Service role full access whatsapp_bulk_jobs"
ON whatsapp_bulk_jobs FOR ALL TO service_role USING (true) WITH CHECK (true);

-- ============================================================================
-- 4. Gym Due Reminder Log Table
-- ============================================================================
CREATE TABLE IF NOT EXISTS due_reminder_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id UUID REFERENCES members(id) ON DELETE CASCADE,
  due_date DATE,
  phone_no TEXT,
  member_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending', 'sent', 'failed', 'skipped', 'cancelled'
  error_message TEXT,
  whatsapp_message_id TEXT,
  job_id UUID REFERENCES whatsapp_bulk_jobs(id) ON DELETE SET NULL,
  sent_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Prevent duplicate active/sent reminders for the same member & due_date (23505 on race)
CREATE UNIQUE INDEX IF NOT EXISTS idx_due_reminder_log_unique_active
ON due_reminder_log (member_id, due_date)
WHERE member_id IS NOT NULL AND due_date IS NOT NULL AND status IN ('sent', 'pending');

CREATE INDEX IF NOT EXISTS idx_due_reminder_log_job_status
ON due_reminder_log (job_id, status);

CREATE INDEX IF NOT EXISTS idx_due_reminder_log_sent_at
ON due_reminder_log (sent_at);

ALTER TABLE due_reminder_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role full access due_reminder_log" ON due_reminder_log;
CREATE POLICY "Service role full access due_reminder_log"
ON due_reminder_log FOR ALL TO service_role USING (true) WITH CHECK (true);
