const { initAuthCreds, BufferJSON, proto } = require('@whiskeysockets/baileys');
const { supabase: defaultSupabase } = require('../supabase/client');
const logger = require('../config/logger');

/**
 * Custom Supabase Auth State provider for Baileys.
 * Replaces local disk useMultiFileAuthState with Supabase database persistence.
 * Optimized with batch upserts to eliminate connection bottlenecks during pairing.
 * 
 * @param {string} sessionId - Identifier for the WhatsApp session
 * @param {import('@supabase/supabase-js').SupabaseClient} [supabaseClient] - Supabase client instance
 * @returns {Promise<{ state: { creds: any, keys: any }, saveCreds: (newCreds?: any) => Promise<void>, clearState: () => Promise<void> }>}
 */
async function useSupabaseAuthState(
  sessionId = process.env.SESSION_ID || 'pavsheer_foods_session',
  supabaseClient = defaultSupabase
) {
  const supabase = supabaseClient || defaultSupabase;
  // Helper to serialize data with Baileys BufferJSON replacer
  const serialize = (data) => {
    return JSON.parse(JSON.stringify(data, BufferJSON.replacer));
  };

  // Helper to deserialize data with Baileys BufferJSON reviver
  const deserialize = (data) => {
    return JSON.parse(JSON.stringify(data), BufferJSON.reviver);
  };

  // Read raw database row for a specific key
  const readData = async (keyType, keyId = '') => {
    try {
      const { data, error } = await supabase
        .from('whatsapp_auth_state')
        .select('data')
        .eq('session_id', sessionId)
        .eq('key_type', keyType)
        .eq('key_id', keyId)
        .maybeSingle();

      if (error || !data) {
        return null;
      }
      return deserialize(data.data);
    } catch (err) {
      return null;
    }
  };

  // Write/Upsert a single key row in Supabase
  const writeData = async (keyType, keyId, val) => {
    try {
      if (val === null || val === undefined) {
        await supabase
          .from('whatsapp_auth_state')
          .delete()
          .eq('session_id', sessionId)
          .eq('key_type', keyType)
          .eq('key_id', keyId);
        return;
      }

      const serializedData = serialize(val);
      const { error } = await supabase
        .from('whatsapp_auth_state')
        .upsert(
          {
            session_id: sessionId,
            key_type: keyType,
            key_id: keyId,
            data: serializedData,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'session_id,key_type,key_id' }
        );

      if (error) {
        logger.error({ error, keyType, keyId }, 'Error saving WhatsApp auth state to Supabase');
      }
    } catch (err) {
      logger.error({ err, keyType, keyId }, 'Exception writing auth state to Supabase');
    }
  };

  // Fetch or initialize credentials
  let creds = await readData('creds', '');
  if (!creds) {
    creds = initAuthCreds();
    await writeData('creds', '', creds);
  }

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!ids || ids.length === 0) return data;

          try {
            const { data: rows, error } = await supabase
              .from('whatsapp_auth_state')
              .select('key_id, data')
              .eq('session_id', sessionId)
              .eq('key_type', type)
              .in('key_id', ids.map(String));

            if (error) {
              logger.error({ error, type, count: ids.length }, 'Error fetching signal keys from Supabase');
              return data;
            }

            if (rows && rows.length > 0) {
              for (const row of rows) {
                let value = deserialize(row.data);
                if (type === 'app-state-sync-key' && value) {
                  value = proto.Message.AppStateSyncKeyData.fromObject(value);
                }
                data[row.key_id] = value;
              }
            }
          } catch (err) {
            logger.error({ err, type }, 'Exception reading keys in get()');
          }

          return data;
        },
        set: async (data) => {
          const upserts = [];
          const deletes = [];

          for (const type in data) {
            for (const id in data[type]) {
              const val = data[type][id];
              const keyId = String(id);
              if (val === null || val === undefined) {
                deletes.push({ key_type: type, key_id: keyId });
              } else {
                upserts.push({
                  session_id: sessionId,
                  key_type: type,
                  key_id: keyId,
                  data: serialize(val),
                  updated_at: new Date().toISOString(),
                });
              }
            }
          }

          try {
            // Batch upsert in single query instead of N individual HTTP calls
            if (upserts.length > 0) {
              const { error } = await supabase
                .from('whatsapp_auth_state')
                .upsert(upserts, { onConflict: 'session_id,key_type,key_id' });

              if (error) {
                logger.error({ error, count: upserts.length }, 'Error batch saving auth keys to Supabase');
              }
            }

            // Execute deletes
            if (deletes.length > 0) {
              for (const d of deletes) {
                await supabase
                  .from('whatsapp_auth_state')
                  .delete()
                  .eq('session_id', sessionId)
                  .eq('key_type', d.key_type)
                  .eq('key_id', d.key_id);
              }
            }
          } catch (err) {
            logger.error({ err }, 'Exception batch saving auth keys');
          }
        },
      },
    },
    saveCreds: async (newCreds) => {
      if (newCreds && typeof newCreds === 'object') {
        Object.assign(creds, newCreds);
      }
      await writeData('creds', '', creds);
    },
    clearState: async () => {
      try {
        const { error } = await supabase
          .from('whatsapp_auth_state')
          .delete()
          .eq('session_id', sessionId);
        if (error) {
          logger.error({ error, sessionId }, 'Error clearing session auth state from Supabase');
        } else {
          logger.info({ sessionId }, 'Cleared WhatsApp session auth state from Supabase');
        }
      } catch (err) {
        logger.error({ err, sessionId }, 'Failed to clear session auth state');
      }
    },
  };
}

module.exports = { useSupabaseAuthState };

