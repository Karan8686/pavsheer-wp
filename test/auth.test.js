process.env.ALLOW_MISSING_SUPABASE_FOR_TEST = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  requireApiKey,
  requireAdminBrowserOrApiAuth,
  requireGymAuth,
  safeEqual,
  isAuthorizedGymAdmin,
} = require('../src/middleware/auth');

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

test('safeEqual compares strings safely', () => {
  assert.equal(safeEqual('secret', 'secret'), true);
  assert.equal(safeEqual('secret', 'secret2'), false);
  assert.equal(safeEqual('', ''), false);
  assert.equal(safeEqual(null, 'secret'), false);
});

test('requireApiKey fails closed when API_KEY is unset', () => {
  const prev = process.env.API_KEY;
  delete process.env.API_KEY;
  try {
    const req = { headers: {}, ip: '127.0.0.1', originalUrl: '/api/sales/status' };
    const res = mockRes();
    let calledNext = false;
    requireApiKey(req, res, () => { calledNext = true; });
    assert.equal(calledNext, false);
    assert.equal(res.statusCode, 503);
  } finally {
    if (prev !== undefined) process.env.API_KEY = prev;
  }
});

test('requireApiKey accepts valid x-api-key and rejects invalid', () => {
  const prev = process.env.API_KEY;
  process.env.API_KEY = 'test-secret-key';
  try {
    const badReq = { headers: { 'x-api-key': 'wrong' }, ip: '127.0.0.1', originalUrl: '/test' };
    const badRes = mockRes();
    let badNext = false;
    requireApiKey(badReq, badRes, () => { badNext = true; });
    assert.equal(badNext, false);
    assert.equal(badRes.statusCode, 401);

    const goodReq = { headers: { 'x-api-key': 'test-secret-key' }, ip: '127.0.0.1', originalUrl: '/test' };
    const goodRes = mockRes();
    let goodNext = false;
    requireApiKey(goodReq, goodRes, () => { goodNext = true; });
    assert.equal(goodNext, true);
  } finally {
    if (prev !== undefined) process.env.API_KEY = prev;
    else delete process.env.API_KEY;
  }
});

test('requireAdminBrowserOrApiAuth prompts Basic auth for HTML and accepts Basic secret', () => {
  const prev = process.env.API_KEY;
  process.env.API_KEY = 'qr-secret';
  try {
    const unauthReq = { headers: { accept: 'text/html' }, ip: '127.0.0.1', originalUrl: '/qr' };
    const unauthRes = mockRes();
    requireAdminBrowserOrApiAuth(unauthReq, unauthRes, () => {});
    assert.equal(unauthRes.statusCode, 401);
    assert.ok(unauthRes.headers['WWW-Authenticate']?.includes('Basic'));

    const token = Buffer.from('admin:qr-secret').toString('base64');
    const authReq = { headers: { authorization: `Basic ${token}` }, ip: '127.0.0.1', originalUrl: '/qr' };
    const authRes = mockRes();
    let nextCalled = false;
    requireAdminBrowserOrApiAuth(authReq, authRes, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
  } finally {
    if (prev !== undefined) process.env.API_KEY = prev;
    else delete process.env.API_KEY;
  }
});

test('requireGymAuth fails closed when no keys or gymSupabase configured', async () => {
  const prevApi = process.env.API_KEY;
  const prevGym = process.env.GYM_API_KEY;
  delete process.env.API_KEY;
  delete process.env.GYM_API_KEY;
  try {
    const req = { headers: {}, ip: '127.0.0.1', originalUrl: '/api/whatsapp/status' };
    const res = mockRes();
    let nextCalled = false;
    await requireGymAuth(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 503);
  } finally {
    if (prevApi !== undefined) process.env.API_KEY = prevApi;
    if (prevGym !== undefined) process.env.GYM_API_KEY = prevGym;
  }
});

test('isAuthorizedGymAdmin allows any logged-in user unless GYM_ADMIN_EMAILS is set', () => {
  const prev = process.env.GYM_ADMIN_EMAILS;
  delete process.env.GYM_ADMIN_EMAILS;
  try {
    assert.equal(isAuthorizedGymAdmin(null), false);
    assert.equal(isAuthorizedGymAdmin({ email: 'user@example.com', app_metadata: {} }), true);

    process.env.GYM_ADMIN_EMAILS = 'boss@gym.com, owner@gym.com';
    assert.equal(isAuthorizedGymAdmin({ email: 'user@gym.com', app_metadata: { role: 'admin' } }), false);
    assert.equal(isAuthorizedGymAdmin({ email: 'Boss@gym.com', app_metadata: {} }), true);
  } finally {
    if (prev !== undefined) process.env.GYM_ADMIN_EMAILS = prev;
    else delete process.env.GYM_ADMIN_EMAILS;
  }
});
