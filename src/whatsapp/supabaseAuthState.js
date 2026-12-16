const { initAuthCreds, BufferJSON, proto } = require('@whiskeysockets/baileys');
const { supabase: defaultSupabase } = require('../supabase/client');
const logger = require('../config/logger');

/**
 * Custom Supabase Auth State provider for Baileys.
 * Replaces local disk useMultiFileAuthState with Supabase database persistence.
 * Fails loudly on transient DB/network errors so valid sessions are never overwritten.
 *
 * @param {string} sessionId - Identifier for the WhatsApp session
 * @param {import('@supabase/supabase-js').SupabaseClient} [supabaseClient] - Supabase client instance
 */
async function useSupabaseAuthState(
  sessionId = process.env.SESSION_ID || 'pavsheer_foods_session',
  supabaseClient = defaultSupabase
) {
  const supabase = supabaseClient || defaultSupabase;
  if (!supabase) {
    throw new Error(`Supabase client is not configured for WhatsApp session "${sessionId}".`);
  }

  const serialize = (data) => JSON.parse(JSON.stringify(data, BufferJSON.replacer));
  const deserialize = (data) => JSON.parse(JSON.stringify(data), BufferJSON.reviver);

  // Read raw database row for a specific key; throws on DB/network error
  const readData = async (keyType, keyId = '') => {
    const { data, error } = await supabase
      .from('whatsapp_auth_state')
      .select('data')
      .eq('session_id', sessionId)
      .eq('key_type', keyType)
      .eq('key_id', keyId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to read auth state (${keyType}/${keyId}): ${error.message}`);
    }
    if (!data) {
      return null;
    }
    return deserialize(data.data);
  };

  // Write/Upsert a single key row in Supabase; throws on DB/network error
  const writeData = async (keyType, keyId, val) => {
    if (val === null || val === undefined) {
      const { error } = await supabase
        .from('whatsapp_auth_state')
        .delete()
        .eq('session_id', sessionId)
        .eq('key_type', keyType)
        .eq('key_id', keyId);
      if (error) {
        throw new Error(`Failed to delete auth state (${keyType}/${keyId}): ${error.message}`);
      }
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
      throw new Error(`Failed to save auth state (${keyType}/${keyId}): ${error.message}`);
    }
  };

  // Fetch or initialize credentials (only initialize if row genuinely does not exist)
  let creds = await readData('creds', '');
  if (!creds) {
    creds = initAuthCreds();
    await writeData('creds', '', creds);
  }

  // Serialize concurrent saveCreds calls to prevent out-of-order overwrites
  let credsWriteQueue = Promise.resolve();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!ids || ids.length === 0) return data;

          const { data: rows, error } = await supabase
            .from('whatsapp_auth_state')
            .select('key_id, data')
            .eq('session_id', sessionId)
            .eq('key_type', type)
            .in('key_id', ids.map(String));

          if (error) {
            logger.error({ error, type, count: ids.length }, 'Error fetching signal keys from Supabase');
            throw new Error(`Failed to fetch signal keys (${type}): ${error.message}`);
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

          return data;
        },
        set: async (data) => {
          const upserts = [];
          const deletesByType = new Map();

          for (const type in data) {
            for (const id in data[type]) {
              const val = data[type][id];
              const keyId = String(id);
              if (val === null || val === undefined) {
                if (!deletesByType.has(type)) {
                  deletesByType.set(type, []);
                }
                deletesByType.get(type).push(keyId);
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

          if (upserts.length > 0) {
            const { error } = await supabase
              .from('whatsapp_auth_state')
              .upsert(upserts, { onConflict: 'session_id,key_type,key_id' });

            if (error) {
              logger.error({ error, count: upserts.length }, 'Error batch saving auth keys to Supabase');
              throw new Error(`Failed to save signal keys: ${error.message}`);
            }
          }

          for (const [keyType, keyIds] of deletesByType.entries()) {
            const { error } = await supabase
              .from('whatsapp_auth_state')
              .delete()
              .eq('session_id', sessionId)
              .eq('key_type', keyType)
              .in('key_id', keyIds);

            if (error) {
              logger.error({ error, keyType, count: keyIds.length }, 'Error deleting auth keys from Supabase');
              throw new Error(`Failed to delete signal keys (${keyType}): ${error.message}`);
            }
          }
        },
      },
    },
    saveCreds: (newCreds) => {
      credsWriteQueue = credsWriteQueue
        .catch(() => {}) // Keep queue alive if a previous write failed
        .then(async () => {
          if (newCreds && typeof newCreds === 'object') {
            Object.assign(creds, newCreds);
          }
          await writeData('creds', '', creds);
        });
      return credsWriteQueue;
    },
    clearState: async () => {
      const { error } = await supabase
        .from('whatsapp_auth_state')
        .delete()
        .eq('session_id', sessionId);
      if (error) {
        logger.error({ error, sessionId }, 'Error clearing session auth state from Supabase');
        throw new Error(`Failed to clear auth state: ${error.message}`);
      }
      logger.info({ sessionId }, 'Cleared WhatsApp session auth state from Supabase');
    },
  };
}

module.exports = { useSupabaseAuthState };
