process.env.ALLOW_MISSING_SUPABASE_FOR_TEST = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatSaleReceipt, formatCurrency, formatDate, sanitizeWhatsAppText } = require('../src/utils/receiptFormatter');
const errorHandler = require('../src/middleware/errorHandler');
const { resetSentLogs, isAutoSendEnabled, runCronTick, resetCronStateForTest } = require('../src/services/gymReminderService');

test('receiptFormatter formats IST dates, safe currency, and strips markdown injection', () => {
  assert.equal(formatCurrency('not-a-number'), '₹0.00');
  assert.equal(formatCurrency(250), '₹250.00');

  // 2026-08-11T07:45:00.000Z == 11 Aug 2026, 01:15 pm IST
  const formatted = formatDate('2026-08-11T07:45:00.000Z');
  assert.match(formatted, /11 Aug 2026/i);
  assert.match(formatted, /1:15|01:15/);

  assert.equal(sanitizeWhatsAppText('*Evil* _Name_\nLine2'), 'Evil Name Line2');

  const receipt = formatSaleReceipt({
    buyerName: '*Hacker*\n_Admin_',
    items: [{ name: '*Chilli* `Powder`', qty: 2, total_price: 100 }],
    totalAmount: 100,
    paid: true,
    paymentMethod: 'upi',
    soldAt: '2026-08-11T07:45:00.000Z',
  });
  assert.ok(receipt.includes('Dear *Hacker Admin*,'));
  assert.ok(receipt.includes('• *Chilli Powder* x 2 - ₹100.00'));
});

test('errorHandler hides 500 details in production and respects headersSent', () => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    let sentStatus = null;
    let sentJson = null;
    const res = {
      headersSent: false,
      status(code) { sentStatus = code; return this; },
      json(body) { sentJson = body; return this; },
    };
    errorHandler(new Error('secret db password'), { originalUrl: '/x', method: 'GET' }, res, () => {});
    assert.equal(sentStatus, 500);
    assert.equal(sentJson.error, 'Internal Server Error');

    let nextCalled = false;
    errorHandler(new Error('late'), { originalUrl: '/x', method: 'GET' }, { headersSent: true }, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
  } finally {
    if (prevEnv !== undefined) process.env.NODE_ENV = prevEnv;
    else delete process.env.NODE_ENV;
  }
});

test('resetSentLogs fails safely when gymSupabase is not configured or memberIds is empty', async () => {
  await assert.rejects(() => resetSentLogs({ memberIds: [] }), /Gym Supabase is not configured|Provide a non-empty memberIds/);
});

test('isAutoSendEnabled reads whatsapp_auto_send_enabled and fails closed', async () => {
  const makeClient = (result, shouldThrow = false) => ({
    from(table) {
      assert.equal(table, 'app_config');
      return {
        select() {
          return {
            eq() {
              return {
                async maybeSingle() {
                  if (shouldThrow) throw new Error('db down');
                  return result;
                },
              };
            },
          };
        },
      };
    },
  });

  assert.equal(await isAutoSendEnabled(null), false);
  assert.equal(await isAutoSendEnabled(makeClient({ data: { value: 'true' }, error: null })), true);
  assert.equal(await isAutoSendEnabled(makeClient({ data: { value: 'TRUE' }, error: null })), true);
  assert.equal(await isAutoSendEnabled(makeClient({ data: { value: 'false' }, error: null })), false);
  assert.equal(await isAutoSendEnabled(makeClient({ data: null, error: null })), false);
  assert.equal(await isAutoSendEnabled(makeClient({ data: null, error: { message: 'oops' } })), false);
  assert.equal(await isAutoSendEnabled(makeClient(null, true)), false);
});

test('runCronTick sends 0 alerts when auto-send is OFF', async () => {
  resetCronStateForTest();
  let notifications = 0;
  let batchRuns = 0;
  const afterNineDay1 = new Date('2026-12-24T04:00:00.000Z'); // 09:30 IST

  const deps = {
    checkAutoSendEnabled: async () => false,
    getStatus: () => ({ status: 'awaiting_qr' }),
    notify: async () => { notifications++; },
    runBatch: async () => { batchRuns++; return { success: true }; },
  };

  const r1 = await runCronTick({ now: afterNineDay1, targetHour: 9, targetMinute: 0, deps });
  const r2 = await runCronTick({ now: afterNineDay1, targetHour: 9, targetMinute: 0, deps });
  assert.equal(r1.action, 'disabled');
  assert.equal(r2.action, 'disabled');
  assert.equal(notifications, 0);
  assert.equal(batchRuns, 0);
});

test('runCronTick sends exactly 1 disconnect alert per IST day, runs once connected, and resets next day', async () => {
  resetCronStateForTest();
  const alerts = [];
  let batchRuns = 0;
  let status = 'awaiting_qr';
  const day1 = new Date('2026-12-24T04:00:00.000Z'); // 09:30 IST
  const day2 = new Date('2026-12-25T04:00:00.000Z'); // next day 09:30 IST

  const deps = {
    checkAutoSendEnabled: async () => true,
    getStatus: () => ({ status }),
    notify: async (payload) => { alerts.push(payload); },
    runBatch: async () => { batchRuns++; return { success: true }; },
  };

  // Multiple 30s ticks while QR is not scanned -> exactly 1 notification
  const d1a = await runCronTick({ now: day1, targetHour: 9, targetMinute: 0, deps });
  const d1b = await runCronTick({ now: day1, targetHour: 9, targetMinute: 0, deps });
  const d1c = await runCronTick({ now: day1, targetHour: 9, targetMinute: 0, deps });
  assert.equal(d1a.action, 'disconnected');
  assert.equal(d1a.alerted, true);
  assert.equal(d1b.alerted, false);
  assert.equal(d1c.alerted, false);
  assert.equal(alerts.length, 1);
  assert.equal(batchRuns, 0);

  // User scans QR later on day1 -> batch runs once
  status = 'connected';
  const d1Run = await runCronTick({ now: day1, targetHour: 9, targetMinute: 0, deps });
  const d1Noop = await runCronTick({ now: day1, targetHour: 9, targetMinute: 0, deps });
  assert.equal(d1Run.action, 'ran');
  assert.equal(d1Run.success, true);
  assert.equal(d1Noop.action, 'noop');
  assert.equal(batchRuns, 1);

  // Next day while disconnected -> 1 fresh notification
  status = 'disconnected';
  const d2a = await runCronTick({ now: day2, targetHour: 9, targetMinute: 0, deps });
  const d2b = await runCronTick({ now: day2, targetHour: 9, targetMinute: 0, deps });
  assert.equal(d2a.alerted, true);
  assert.equal(d2b.alerted, false);
  assert.equal(alerts.length, 2);
});

test('runCronTick sends at most 1 error alert per IST day on batch exceptions', async () => {
  resetCronStateForTest();
  let alerts = 0;
  const day1 = new Date('2026-12-24T04:00:00.000Z');
  const deps = {
    checkAutoSendEnabled: async () => true,
    getStatus: () => ({ status: 'connected' }),
    notify: async () => { alerts++; },
    runBatch: async () => { throw new Error('boom'); },
  };

  const r1 = await runCronTick({ now: day1, targetHour: 9, targetMinute: 0, deps });
  const r2 = await runCronTick({ now: day1, targetHour: 9, targetMinute: 0, deps });
  assert.equal(r1.action, 'error');
  assert.equal(r2.action, 'error');
  assert.equal(alerts, 1);
});
