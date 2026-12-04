const { gymSupabase } = require('../supabase/client');
const logger = require('../config/logger');

/**
 * Middleware to enforce API Key header authentication
 */
function requireApiKey(req, res, next) {
  const apiKey = process.env.API_KEY;
  if (!apiKey) {
    logger.warn('API_KEY environment variable is not configured. Protection is disabled.');
    return next();
  }

  const clientKey = req.headers['x-api-key'] || req.headers['authorization']?.replace('Bearer ', '');

  if (!clientKey || clientKey !== apiKey) {
    logger.warn({ ip: req.ip }, 'Unauthorized API access attempt');
    return res.status(401).json({ error: 'Unauthorized: Invalid or missing API key header (x-api-key).' });
  }

  next();
}

/**
 * Middleware to protect /api/whatsapp/* routes:
 * Accepts either x-api-key (matching GYM_API_KEY or API_KEY)
 * or a valid Flutter user Supabase JWT in Authorization: Bearer <token>.
 */
async function requireGymAuth(req, res, next) {
  const configuredKey = process.env.GYM_API_KEY || process.env.API_KEY;
  const xApiKey = req.headers['x-api-key'];
  const authHeader = req.headers['authorization'];
  const bearerToken =
    typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : null;

  // 1. Check x-api-key or Bearer matching configured API key
  if (configuredKey) {
    if (xApiKey === configuredKey || bearerToken === configuredKey) {
      return next();
    }
  }

  // 2. Verify Supabase JWT if Bearer token is provided
  if (bearerToken) {
    try {
      const { data, error } = await gymSupabase.auth.getUser(bearerToken);
      if (!error && data?.user) {
        req.user = data.user;
        return next();
      }
      logger.warn({ ip: req.ip, error: error?.message }, 'Invalid Supabase JWT on /api/whatsapp/*');
      return res.status(401).json({ error: 'Unauthorized: Invalid or expired Supabase JWT.' });
    } catch (err) {
      logger.error({ err, ip: req.ip }, 'Exception verifying Supabase JWT');
      return res.status(401).json({ error: 'Unauthorized: Token verification failed.' });
    }
  }

  // 3. If neither API_KEY nor JWT is configured at all, warn & allow (matches sales.js behavior)
  if (!configuredKey) {
    logger.warn('Neither API_KEY/GYM_API_KEY nor Bearer JWT provided; protection is disabled.');
    return next();
  }

  logger.warn({ ip: req.ip }, 'Unauthorized access attempt to /api/whatsapp/*');
  return res.status(401).json({
    error: 'Unauthorized: Provide a valid x-api-key header or Authorization: Bearer <supabase_jwt>.',
  });
}

module.exports = {
  requireApiKey,
  requireGymAuth,
};
