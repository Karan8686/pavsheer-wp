-- DDL Schema for Pavsheer Foods WhatsApp Automation

-- 1. WhatsApp Baileys Auth Session State Table
CREATE TABLE IF NOT EXISTS whatsapp_auth_state (
  session_id TEXT NOT NULL,
  key_type TEXT NOT NULL,
  key_id TEXT NOT NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (session_id, key_type, key_id)
);

-- Index for fast lookup of session auth state
CREATE INDEX IF NOT EXISTS idx_whatsapp_auth_state_session 
ON whatsapp_auth_state (session_id, key_type);

-- 2. Sale WhatsApp Receipt Log Table
CREATE TABLE IF NOT EXISTS sale_whatsapp_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  buyer_id UUID REFERENCES buyers(id) ON DELETE SET NULL,
  phone_number TEXT NOT NULL,
  buyer_name TEXT,
  total_amount NUMERIC,
  items_summary TEXT,
  whatsapp_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'sent', -- 'sent', 'failed', 'queued'
  error_message TEXT,
  sent_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sale_whatsapp_log_order_id
ON sale_whatsapp_log (order_id);

CREATE INDEX IF NOT EXISTS idx_sale_whatsapp_log_sent_at
ON sale_whatsapp_log (sent_at);

-- Disable RLS on whatsapp_auth_state (internal bot backend session state)
ALTER TABLE whatsapp_auth_state DISABLE ROW LEVEL SECURITY;

-- Or if RLS is desired, allow anon, authenticated, and service_role:
-- ALTER TABLE whatsapp_auth_state ENABLE ROW LEVEL SECURITY;
-- DROP POLICY IF EXISTS "Allow all for whatsapp_auth_state" ON whatsapp_auth_state;
-- CREATE POLICY "Allow all for whatsapp_auth_state" ON whatsapp_auth_state FOR ALL TO public, anon, authenticated, service_role USING (true) WITH CHECK (true);

ALTER TABLE sale_whatsapp_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow all for sale_whatsapp_log" ON sale_whatsapp_log;
CREATE POLICY "Allow all for sale_whatsapp_log" ON sale_whatsapp_log FOR ALL TO public, anon, authenticated, service_role USING (true) WITH CHECK (true);

