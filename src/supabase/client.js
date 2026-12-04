const { createClient } = require('@supabase/supabase-js');
const logger = require('../config/logger');
require('dotenv').config();

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SERVICE_KEY ||
  process.env.SUPABASE_KEY ||
  process.env.SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseKey) {
  logger.error('❌ SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY / SUPABASE_SERVICE_KEY is missing in environment variables.');
}

const supabase = createClient(
  supabaseUrl || 'https://placeholder.supabase.co',
  supabaseKey || 'placeholder_key',
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  }
);

// Separate Supabase client for Gym project
const gymSupabaseUrl = process.env.GYM_SUPABASE_URL;
const gymSupabaseKey =
  process.env.GYM_SUPABASE_SERVICE_ROLE_KEY ||
  process.env.GYM_SUPABASE_SERVICE_KEY ||
  process.env.GYM_SUPABASE_KEY;

if (!gymSupabaseUrl || !gymSupabaseKey) {
  logger.warn('⚠️ GYM_SUPABASE_URL or GYM_SUPABASE_SERVICE_KEY is not configured. Gym endpoints will fall back to default Supabase client.');
}

const gymSupabase =
  gymSupabaseUrl && gymSupabaseKey
    ? createClient(gymSupabaseUrl, gymSupabaseKey, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      })
    : supabase;

module.exports = {
  supabase,
  gymSupabase,
  gymSupabaseUrl: gymSupabaseUrl || supabaseUrl,
  gymSupabaseKey: gymSupabaseKey || supabaseKey,
};
