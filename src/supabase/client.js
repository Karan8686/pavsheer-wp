const { createClient } = require('@supabase/supabase-js');
const logger = require('../config/logger');
require('dotenv').config();

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SERVICE_KEY ||
  process.env.SUPABASE_KEY;

if (!supabaseUrl || !supabaseKey) {
  const msg = 'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY / SUPABASE_SERVICE_KEY are required.';
  logger.error(`❌ ${msg}`);
  if (process.env.ALLOW_MISSING_SUPABASE_FOR_TEST !== 'true') {
    throw new Error(msg);
  }
}

const supabase =
  supabaseUrl && supabaseKey
    ? createClient(supabaseUrl, supabaseKey, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      })
    : null;

// Separate Supabase client for Gym project (never fall back to Foods DB)
const gymSupabaseUrl = process.env.GYM_SUPABASE_URL || null;
const gymSupabaseKey =
  process.env.GYM_SUPABASE_SERVICE_ROLE_KEY ||
  process.env.GYM_SUPABASE_SERVICE_KEY ||
  process.env.GYM_SUPABASE_KEY ||
  null;

if (!gymSupabaseUrl || !gymSupabaseKey) {
  logger.warn('⚠️ GYM_SUPABASE_URL or GYM_SUPABASE_SERVICE_KEY is not configured. Gym endpoints and cron will be disabled.');
}

const gymSupabase =
  gymSupabaseUrl && gymSupabaseKey
    ? createClient(gymSupabaseUrl, gymSupabaseKey, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      })
    : null;

module.exports = {
  supabase,
  gymSupabase,
  gymSupabaseUrl,
  gymSupabaseKey,
};
