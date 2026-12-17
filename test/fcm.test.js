process.env.ALLOW_MISSING_SUPABASE_FOR_TEST = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_CHANNEL_ID,
  parseServiceAccount,
  getMessaging,
  resetFcmStateForTest,
  stringifyData,
  formatSummaryBody,
  sendToActiveAdmins,
  notifyBulkProgress,
  notifyBulkResult,
  notifyReminderResult,
  createBulkProgressNotifier,
} = require('../src/services/fcmService');

function createMockSupabase({ rows = [], selectError = null, updateError = null } = {}) {
  const updates = [];
  return {
    updates,
    from(table) {
      assert.equal(table, 'user_push_tokens');
      return {
        select(cols) {
          assert.equal(cols, 'id, token');
          return {
            async eq(col, val) {
              assert.equal(col, 'is_active');
              assert.equal(val, true);
              return { data: rows, error: selectError };
            },
          };
        },
        update(payload) {
          return {
            async in(col, values) {
              updates.push({ payload, col, values });
              return { error: updateError };
            },
          };
        },
      };
    },
  };
}

test('parseServiceAccount handles raw JSON, base64 JSON, and invalid inputs gracefully', () => {
  const sample = { project_id: 'demo-proj', client_email: 'a@b.iam.gserviceaccount.com', private_key: 'key' };
  const raw = JSON.stringify(sample);
  const b64 = Buffer.from(raw, 'utf8').toString('base64');

  assert.deepEqual(parseServiceAccount(raw), sample);
  assert.deepEqual(parseServiceAccount(`  ${b64}  `), sample);
  assert.equal(parseServiceAccount(''), null);
  assert.equal(parseServiceAccount(null), null);
  assert.equal(parseServiceAccount('{not-valid-json'), null);
  assert.equal(parseServiceAccount(Buffer.from('[1,2,3]').toString('base64')), null);
});

test('getMessaging and sendToActiveAdmins degrade gracefully when unconfigured', async () => {
  const prev = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  resetFcmStateForTest();

  try {
    assert.equal(getMessaging(), null);
    const res = await sendToActiveAdmins(
      { title: 'Test', body: 'Hello' },
      { supabase: createMockSupabase({ rows: [{ id: '1', token: 't1' }] }) },
    );
    assert.deepEqual(res, { skipped: true, sent: 0, failed: 0, deactivated: 0 });
  } finally {
    if (prev !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prev;
    resetFcmStateForTest();
  }
});

test('sendToActiveAdmins chunks tokens by 500 and stringifies all data values', async () => {
  const rows = Array.from({ length: 1200 }, (_, i) => ({
    id: `id-${i}`,
    token: `tok-${i}`,
  }));
  const mockSupabase = createMockSupabase({ rows });

  const multicastCalls = [];
  const mockMessaging = {
    async sendEachForMulticast(msg) {
      multicastCalls.push(msg);
      return {
        successCount: msg.tokens.length,
        failureCount: 0,
        responses: msg.tokens.map(() => ({ success: true })),
      };
    },
  };

  const res = await sendToActiveAdmins(
    {
      title: 'Bulk Update',
      body: 'Progress',
      tag: 'bulk_42',
      data: { job_id: 42, processed: 10, ok: true, empty: null },
    },
    { messaging: mockMessaging, supabase: mockSupabase },
  );

  assert.equal(res.skipped, false);
  assert.equal(res.sent, 1200);
  assert.equal(res.failed, 0);
  assert.equal(res.deactivated, 0);

  assert.equal(multicastCalls.length, 3);
  assert.equal(multicastCalls[0].tokens.length, 500);
  assert.equal(multicastCalls[1].tokens.length, 500);
  assert.equal(multicastCalls[2].tokens.length, 200);

  assert.deepEqual(multicastCalls[0].data, {
    job_id: '42',
    processed: '10',
    ok: 'true',
  });
  assert.equal(multicastCalls[0].android.notification.channelId, DEFAULT_CHANNEL_ID);
  assert.equal(multicastCalls[0].android.notification.tag, 'bulk_42');
});

test('sendToActiveAdmins deactivates only permanently invalid tokens', async () => {
  const rows = [
    { id: 'u1', token: 'valid-tok' },
    { id: 'u2', token: 'unregistered-tok' },
    { id: 'u3', token: 'invalid-tok' },
    { id: 'u4', token: 'transient-err-tok' },
  ];
  const mockSupabase = createMockSupabase({ rows });

  const mockMessaging = {
    async sendEachForMulticast() {
      return {
        successCount: 1,
        failureCount: 3,
        responses: [
          { success: true },
          { success: false, error: { code: 'messaging/registration-token-not-registered' } },
          { success: false, error: { code: 'messaging/invalid-registration-token' } },
          { success: false, error: { code: 'messaging/internal-error' } },
        ],
      };
    },
  };

  const res = await sendToActiveAdmins(
    { title: 'Alert', body: 'Test' },
    { messaging: mockMessaging, supabase: mockSupabase },
  );

  assert.equal(res.sent, 1);
  assert.equal(res.failed, 3);
  assert.equal(res.deactivated, 2);
  assert.equal(mockSupabase.updates.length, 1);
  assert.deepEqual(mockSupabase.updates[0], {
    payload: { is_active: false },
    col: 'id',
    values: ['u2', 'u3'],
  });
});

test('createBulkProgressNotifier throttles by count (every 5) and time (every 30s) and never throws', async () => {
  let now = 1000;
  const sentPayloads = [];
  const notifier = createBulkProgressNotifier({
    everyN: 5,
    intervalMs: 30000,
    nowFn: () => now,
    sender: async (p) => {
      if (p.processed === 11) throw new Error('FCM temporary outage');
      sentPayloads.push(p);
    },
  });

  // 1..4 should not trigger
  for (let i = 1; i <= 4; i++) {
    await notifier({ jobId: 7, processed: i, total: 20 });
  }
  assert.equal(sentPayloads.length, 0);

  // 5 triggers (countReached)
  await notifier({ jobId: 7, processed: 5, total: 20 });
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].processed, 5);

  // 6 at +10s should not trigger
  now += 10000;
  await notifier({ jobId: 7, processed: 6, total: 20 });
  assert.equal(sentPayloads.length, 1);

  // 7 at +30s from last notification triggers (timeReached)
  now += 20000;
  await notifier({ jobId: 7, processed: 7, total: 20 });
  assert.equal(sentPayloads.length, 2);
  assert.equal(sentPayloads[1].processed, 7);

  // +4 from 7 (processed=11) triggers and swallows sender error gracefully
  await notifier({ jobId: 7, processed: 11, total: 20 });
  assert.equal(sentPayloads.length, 2);
});

test('bulk and reminder notification helpers format payloads and summary strings', async () => {
  assert.equal(
    formatSummaryBody({ sent: 18, total: 25, failed: 2, skipped: 5 }),
    'Sent to 18/25 members (2 failed, 5 skipped)',
  );
  assert.deepEqual(stringifyData({ a: 1, b: false, c: undefined }), { a: '1', b: 'false' });

  const captured = [];
  const mockDeps = {
    messaging: {
      async sendEachForMulticast(msg) {
        captured.push(msg);
        return { successCount: 1, failureCount: 0, responses: [{ success: true }] };
      },
    },
    supabase: createMockSupabase({ rows: [{ id: '1', token: 'tok-1' }] }),
  };

  await notifyBulkProgress(
    { jobId: 99, processed: 5, total: 20, sent: 4, failed: 0, skipped: 1 },
    mockDeps,
  );
  await notifyBulkResult(
    { jobId: 99, status: 'completed', total: 20, processed: 20, sent: 18, failed: 1, skipped: 1 },
    mockDeps,
  );
  await notifyBulkResult(
    { jobId: 100, status: 'cancelled', total: 10, processed: 3, sent: 2, failed: 0, skipped: 1 },
    mockDeps,
  );
  await notifyReminderResult(
    { trigger: 'cron', error: 'Gym WhatsApp is not connected (status: awaiting_qr)' },
    mockDeps,
  );
  await notifyReminderResult(
    { trigger: 'cron', total: 12, sent: 10, failed: 1, skipped: 1 },
    mockDeps,
  );

  assert.equal(captured.length, 5);
  assert.equal(captured[0].android.notification.tag, 'bulk_99');
  assert.equal(captured[0].data.type, 'bulk_progress');
  assert.equal(captured[1].notification.title, 'Bulk WhatsApp Completed');
  assert.equal(captured[1].notification.body, 'Sent to 18/20 members (1 failed, 1 skipped)');
  assert.equal(captured[2].notification.title, 'Bulk WhatsApp Cancelled');
  assert.equal(captured[2].notification.body, 'Sent to 2/10 members (0 failed, 1 skipped)');
  assert.equal(captured[3].notification.title, 'Gym Reminders Failed');
  assert.match(captured[3].notification.body, /awaiting_qr/);
  assert.equal(captured[4].notification.title, 'Gym Reminders Completed');
  assert.equal(captured[4].notification.body, 'Sent to 10/12 members (1 failed, 1 skipped)');
});

test('getMessaging initializes firebase-admin v14 modular SDK when configured', async () => {
  const crypto = require('crypto');
  const { getApps, deleteApp } = require('firebase-admin/app');
  const prev = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
    project_id: 'demo-proj',
    client_email: 'demo@demo-proj.iam.gserviceaccount.com',
    private_key: privateKey,
  });
  resetFcmStateForTest();

  try {
    const messaging = getMessaging();
    assert.ok(messaging);
    assert.equal(typeof messaging.sendEachForMulticast, 'function');
    assert.equal(getMessaging(), messaging);
  } finally {
    if (prev !== undefined) {
      process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prev;
    } else {
      delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    }
    resetFcmStateForTest();
    await Promise.all(getApps().map((app) => deleteApp(app)));
  }
});
