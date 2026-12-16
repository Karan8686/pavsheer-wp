process.env.ALLOW_MISSING_SUPABASE_FOR_TEST = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatSaleReceipt, formatCurrency, formatDate, sanitizeWhatsAppText } = require('../src/utils/receiptFormatter');
const errorHandler = require('../src/middleware/errorHandler');
const { resetSentLogs } = require('../src/services/gymReminderService');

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
