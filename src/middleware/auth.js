const crypto = require('crypto');
const { gymSupabase } = require('../supabase/client');
const logger = require('../config/logger');

/**
 * Constant-time string comparison using SHA-256 digests.
 */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) {
    return false;
  }
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Extract bearer token from Authorization header.
 */
function extractBearerToken(req) {
  const authHeader = req.headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim() || null;
  }
  return null;
}

/**
 * Extract password (or token) from HTTP Basic Auth header.
 */
function extractBasicAuthSecret(req) {
  const authHeader = req.headers['authorization'];
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Basic ')) {
    return null;
  }
  try {
    const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
    const colonIdx = decoded.indexOf(':');
    if (colonIdx === -1) return decoded || null;
    const password = decoded.slice(colonIdx + 1);
    const username = decoded.slice(0, colonIdx);
    return password || username || null;
  } catch {
    return null;
  }
}

/**
 * Check whether a Supabase user is authorized for Gym admin routes.
 * Since the Gym Flutter app is admin-only, any authenticated Supabase user is
 * authorized unless GYM_ADMIN_EMAILS is explicitly configured to restrict access.
 */
function isAuthorizedGymAdmin(user) {
  if (!user) return false;

  const allowlistRaw = process.env.GYM_ADMIN_EMAILS;
  if (allowlistRaw && allowlistRaw.trim()) {
    const allowedEmails = new Set(
      allowlistRaw
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
    );
    const email = typeof user.email === 'string' ? user.email.toLowerCase() : '';
    return !!email && allowedEmails.has(email);
  }

  return true;
}

/**
 * Middleware to enforce fail-closed API Key header authentication.
 */
function requireApiKey(req, res, next) {
  const apiKey = process.env.API_KEY;
  if (!apiKey) {
    logger.error('API_KEY environment variable is not configured; denying request (fail-closed).');
    return res.status(503).json({ error: 'Service unavailable: API authentication is not configured.' });
  }

  const xApiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
  const bearerToken = extractBearerToken(req) || '';

  if (!safeEqual(xApiKey, apiKey) && !safeEqual(bearerToken, apiKey)) {
    logger.warn({ ip: req.ip, path: req.originalUrl }, 'Unauthorized API access attempt');
    return res.status(401).json({ error: 'Unauthorized: Invalid or missing API key.' });
  }

  next();
}

/**
 * Middleware for browser-accessible admin pages (/qr, /api/whatsapp/reset).
 * Accepts x-api-key, Bearer token, or HTTP Basic Auth matching API_KEY or GYM_API_KEY.
 */
function requireAdminBrowserOrApiAuth(req, res, next) {
  const validKeys = [process.env.API_KEY, process.env.GYM_API_KEY].filter(
    (k) => typeof k === 'string' && k.length > 0
  );

  if (validKeys.length === 0) {
    logger.error('API_KEY / GYM_API_KEY not configured; denying admin route (fail-closed).');
    return res.status(503).json({ error: 'Service unavailable: API authentication is not configured.' });
  }

  const xApiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
  const bearerToken = extractBearerToken(req) || '';
  const basicSecret = extractBasicAuthSecret(req) || '';

  const authorized = validKeys.some(
    (key) =>
      safeEqual(xApiKey, key) ||
      safeEqual(bearerToken, key) ||
      safeEqual(basicSecret, key)
  );

  if (authorized) {
    return next();
  }

  logger.warn({ ip: req.ip, path: req.originalUrl }, 'Unauthorized admin/QR access attempt');
  if (req.headers.accept && req.headers.accept.includes('text/html')) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Pavsheer WhatsApp Admin"');
    return res.status(401).send('Authentication required.');
  }
  return res.status(401).json({ error: 'Unauthorized: Valid API key or Basic Auth required.' });
}

/**
 * Middleware to protect /api/whatsapp/* routes (fail-closed):
 * Accepts either x-api-key/Bearer matching GYM_API_KEY or API_KEY,
 * or a valid Supabase JWT belonging to an authorized Gym admin.
 */
async function requireGymAuth(req, res, next) {
  const configuredKeys = [process.env.GYM_API_KEY, process.env.API_KEY].filter(
    (k) => typeof k === 'string' && k.length > 0
  );
  const xApiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
  const bearerToken = extractBearerToken(req);

  // 1. Check x-api-key or Bearer matching configured API key
  if (configuredKeys.some((key) => safeEqual(xApiKey, key) || safeEqual(bearerToken || '', key))) {
    return next();
  }

  // 2. Verify Supabase JWT if Bearer token is provided
  if (bearerToken) {
    if (!gymSupabase) {
      logger.error('Gym Supabase client is not configured; cannot verify JWT.');
      return res.status(503).json({ error: 'Service unavailable: Gym authentication backend is not configured.' });
    }

    try {
      const { data, error } = await gymSupabase.auth.getUser(bearerToken);
      if (error || !data?.user) {
        logger.warn({ ip: req.ip, error: error?.message }, 'Invalid Supabase JWT on /api/whatsapp/*');
        return res.status(401).json({ error: 'Unauthorized: Invalid or expired Supabase JWT.' });
      }

      if (!isAuthorizedGymAdmin(data.user)) {
        logger.warn({ ip: req.ip, userId: data.user.id }, 'Forbidden: Supabase user lacks Gym admin privileges');
        return res.status(403).json({ error: 'Forbidden: Gym admin privileges required.' });
      }

      req.user = data.user;
      return next();
    } catch (err) {
      logger.error({ err, ip: req.ip }, 'Exception verifying Supabase JWT');
      return res.status(401).json({ error: 'Unauthorized: Token verification failed.' });
    }
  }

  if (configuredKeys.length === 0 && !gymSupabase) {
    logger.error('Neither API_KEY/GYM_API_KEY nor GYM_SUPABASE is configured; denying request (fail-closed).');
    return res.status(503).json({ error: 'Service unavailable: Authentication is not configured.' });
  }

  logger.warn({ ip: req.ip, path: req.originalUrl }, 'Unauthorized access attempt to /api/whatsapp/*');
  return res.status(401).json({
    error: 'Unauthorized: Provide a valid x-api-key header or Authorization: Bearer <supabase_jwt>.',
  });
}

module.exports = {
  requireApiKey,
  requireAdminBrowserOrApiAuth,
  requireGymAuth,
  safeEqual,
  isAuthorizedGymAdmin,
};
