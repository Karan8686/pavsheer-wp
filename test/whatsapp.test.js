process.env.ALLOW_MISSING_SUPABASE_FOR_TEST = 'true';
process.env.MAX_DAILY_SENDS = '2';
process.env.MIN_SEND_DELAY_MS = '10';
process.env.MAX_SEND_DELAY_MS = '10';
process.env.SEND_RETRY_DELAY_MS = '20';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatToWhatsAppJid } = require('../src/whatsapp/connection');
const { useSupabaseAuthState } = require('../src/whatsapp/supabaseAuthState');
const { enqueueMessage, getQueueStatus, clearQueue } = require('../src/whatsapp/sendQueue');

test('formatToWhatsAppJid handles JIDs, 0-prefixed Indian numbers, and invalid inputs', () => {
  assert.equal(formatToWhatsAppJid('919876543210:12@s.whatsapp.net'), '919876543210@s.whatsapp.net');
  assert.equal(formatToWhatsAppJid('09876543210'), '919876543210@s.whatsapp.net');
  assert.equal(formatToWhatsAppJid('9876543210'), '919876543210@s.whatsapp.net');
  assert.equal(formatToWhatsAppJid('+91 98765-43210'), '919876543210@s.whatsapp.net');
  assert.equal(formatToWhatsAppJid('123'), null);
  assert.equal(formatToWhatsAppJid(null), null);
});

test('useSupabaseAuthState throws on transient read error instead of wiping creds', async () => {
  const failingClient = {
    from() {
      return {
        select() { return this; },
        eq() { return this; },
        maybeSingle: async () => ({ data: null, error: { message: 'network timeout' } }),
      };
    },
  };

  await assert.rejects(
    () => useSupabaseAuthState('test_session', failingClient),
    /Failed to read auth state/
  );
});

test('useSupabaseAuthState throws on keys.get and keys.set errors and serializes saveCreds', async () => {
  let upsertOrder = [];
  let failGet = false;
  let failSet = false;

  const mockClient = {
    from() {
      const chain = {
        _op: null,
        select() { this._op = 'select'; return this; },
        eq() { return this; },
        in: async () => {
          if (failGet) return { data: null, error: { message: 'db down' } };
          return { data: [], error: null };
        },
        maybeSingle: async () => ({ data: null, error: null }),
        upsert: async (rows) => {
          if (failSet) return { error: { message: 'upsert failed' } };
          if (!Array.isArray(rows) && rows?.key_type === 'creds') {
            upsertOrder.push(rows.data.registrationId);
          }
          return { error: null };
        },
        delete() {
          this._op = 'delete';
          return {
            eq() { return this; },
            in: async () => ({ error: failSet ? { message: 'delete failed' } : null }),
          };
        },
      };
      return chain;
    },
  };

  const { state, saveCreds } = await useSupabaseAuthState('test_session', mockClient);
  upsertOrder = [];

  // Concurrent saveCreds should preserve order
  const p1 = saveCreds({ registrationId: 101 });
  const p2 = saveCreds({ registrationId: 202 });
  await Promise.all([p1, p2]);
  assert.deepEqual(upsertOrder, [101, 202]);

  failGet = true;
  await assert.rejects(() => state.keys.get('pre-key', ['1']), /Failed to fetch signal keys/);

  failSet = true;
  await assert.rejects(() => state.keys.set({ 'pre-key': { '1': { key: 'val' } } }), /Failed to save signal keys/);
  await assert.rejects(() => state.keys.set({ 'pre-key': { '1': null } }), /Failed to delete signal keys/);
});

test('sendQueue enforces MAX_DAILY_SENDS including queued items and never wedges isProcessing', async () => {
  clearQueue('foods');
  let onErrorCount = 0;

  // Socket is disconnected, so sendMessage fails and invokes onError.
  // Even if onError throws, queue must not wedge!
  const r1 = await enqueueMessage({
    orderId: 'o1',
    phoneNumber: '9876543210',
    message: 'msg 1',
    onError: async () => {
      onErrorCount++;
      throw new Error('onError boom');
    },
  }, 'foods');
  assert.equal(r1.enqueued, true);

  const r2 = await enqueueMessage({
    orderId: 'o2',
    phoneNumber: '9876543210',
    message: 'msg 2',
    onError: async () => {
      onErrorCount++;
    },
  }, 'foods');
  assert.equal(r2.enqueued, true);

  // 3rd item exceeds MAX_DAILY_SENDS=2 (2 already queued)
  const r3 = await enqueueMessage({
    orderId: 'o3',
    phoneNumber: '9876543210',
    message: 'msg 3',
  }, 'foods');
  assert.equal(r3.enqueued, false);

  // Wait for queue to drain
  await new Promise((resolve) => setTimeout(resolve, 300));
  const status = getQueueStatus('foods');
  assert.equal(status.isProcessing, false);
  assert.equal(status.queueLength, 0);
  assert.equal(onErrorCount, 2);
});
