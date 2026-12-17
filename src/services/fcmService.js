const { initializeApp, getApps, getApp, cert } = require('firebase-admin/app');
const { getMessaging: getFirebaseMessaging } = require('firebase-admin/messaging');
const { gymSupabase } = require('../supabase/client');
const logger = require('../config/logger');

const DEFAULT_CHANNEL_ID = 'whatsapp_updates';
const MAX_TOKENS_PER_BATCH = 500;
const INVALID_TOKEN_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

let cachedMessaging = null;
let warnedUnconfigured = false;

/**
 * Parse FIREBASE_SERVICE_ACCOUNT_JSON from raw JSON or base64-encoded JSON.
 * Returns null if unset or invalid (logs warning, never throws).
 * @param {string|undefined|null} raw
 * @returns {object|null}
 */
function parseServiceAccount(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const jsonStr = trimmed.startsWith('{')
      ? trimmed
      : Buffer.from(trimmed, 'base64').toString('utf8');
    const parsed = JSON.parse(jsonStr);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      logger.warn('FIREBASE_SERVICE_ACCOUNT_JSON did not parse to a JSON object; FCM disabled.');
      return null;
    }
    return parsed;
  } catch (err) {
    logger.warn({ err }, 'Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON; FCM disabled.');
    return null;
  }
}

/**
 * Lazily initialize and return firebase-admin Messaging instance, or null if unconfigured.
 * @returns {import('firebase-admin/messaging').Messaging|null}
 */
function getMessaging() {
  if (cachedMessaging) return cachedMessaging;

  const serviceAccount = parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  if (!serviceAccount) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      logger.warn('FIREBASE_SERVICE_ACCOUNT_JSON is not configured; FCM push notifications disabled.');
    }
    return null;
  }

  try {
    const app = getApps().length > 0
      ? getApp()
      : initializeApp({
          credential: cert(serviceAccount),
        });
    cachedMessaging = getFirebaseMessaging(app);
    return cachedMessaging;
  } catch (err) {
    logger.warn({ err }, 'Failed to initialize firebase-admin; FCM push notifications disabled.');
    return null;
  }
}

function resetFcmStateForTest() {
  cachedMessaging = null;
  warnedUnconfigured = false;
}

/**
 * Coerce all FCM data payload values to strings as required by FCM.
 * @param {Record<string, unknown>} data
 * @returns {Record<string, string>}
 */
function stringifyData(data = {}) {
  const out = {};
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined && value !== null) {
      out[key] = String(value);
    }
  }
  return out;
}

/**
 * Format summary body: "Sent to X/Y members (F failed, S skipped)"
 */
function formatSummaryBody({ sent = 0, total = 0, failed = 0, skipped = 0 } = {}) {
  return `Sent to ${sent}/${total} members (${failed} failed, ${skipped} skipped)`;
}

/**
 * Deactivate invalid FCM tokens in public.user_push_tokens.
 */
async function deactivateTokens(supabaseClient, invalidRecords) {
  if (!supabaseClient || !invalidRecords || invalidRecords.length === 0) return 0;

  const ids = invalidRecords.map((r) => r.id).filter(Boolean);
  const tokens = invalidRecords.map((r) => r.token).filter(Boolean);

  try {
    let query = supabaseClient
      .from('user_push_tokens')
      .update({ is_active: false });

    if (ids.length > 0) {
      query = query.in('id', ids);
    } else if (tokens.length > 0) {
      query = query.in('token', tokens);
    } else {
      return 0;
    }

    const { error } = await query;
    if (error) {
      logger.warn({ error, count: invalidRecords.length }, 'Failed to deactivate invalid FCM tokens');
      return 0;
    }

    logger.info({ count: invalidRecords.length }, 'Deactivated invalid FCM push tokens');
    return invalidRecords.length;
  } catch (err) {
    logger.warn({ err }, 'Error deactivating invalid FCM tokens');
    return 0;
  }
}

/**
 * Send an FCM notification to all active tokens in public.user_push_tokens.
 * Degrades gracefully if Firebase or Gym Supabase is unconfigured.
 *
 * @param {object} payload
 * @param {string} payload.title
 * @param {string} payload.body
 * @param {Record<string, unknown>} [payload.data]
 * @param {string} [payload.tag]
 * @param {string} [payload.channelId]
 * @param {object} [deps] Optional overrides for testing
 */
async function sendToActiveAdmins(
  { title, body, data = {}, tag, channelId = DEFAULT_CHANNEL_ID },
  deps = {},
) {
  const messaging = deps.messaging !== undefined ? deps.messaging : getMessaging();
  const supabaseClient = deps.supabase !== undefined ? deps.supabase : gymSupabase;

  if (!messaging || !supabaseClient) {
    return { skipped: true, sent: 0, failed: 0, deactivated: 0 };
  }

  try {
    const { data: rows, error } = await supabaseClient
      .from('user_push_tokens')
      .select('id, token')
      .eq('is_active', true);

    if (error) {
      logger.warn({ error }, 'Failed to query user_push_tokens');
      return { skipped: false, sent: 0, failed: 0, deactivated: 0, error: error.message };
    }

    const tokenRows = (rows || []).filter((r) => r && r.token && String(r.token).trim() !== '');
    if (tokenRows.length === 0) {
      return { skipped: false, sent: 0, failed: 0, deactivated: 0 };
    }

    const stringData = stringifyData(data);
    const androidNotification = {
      channelId,
      ...(tag ? { tag } : {}),
    };

    let totalSent = 0;
    let totalFailed = 0;
    const invalidRecords = [];

    for (let i = 0; i < tokenRows.length; i += MAX_TOKENS_PER_BATCH) {
      const chunk = tokenRows.slice(i, i + MAX_TOKENS_PER_BATCH);
      const tokens = chunk.map((r) => r.token);

      const response = await messaging.sendEachForMulticast({
        tokens,
        notification: { title, body },
        data: stringData,
        android: {
          priority: 'high',
          notification: androidNotification,
        },
      });

      totalSent += response.successCount || 0;
      totalFailed += response.failureCount || 0;

      const responses = response.responses || [];
      for (let idx = 0; idx < responses.length; idx++) {
        const resp = responses[idx];
        if (!resp.success) {
          const code = resp.error?.code;
          if (INVALID_TOKEN_ERROR_CODES.has(code)) {
            invalidRecords.push(chunk[idx]);
          }
        }
      }
    }

    const deactivated = await deactivateTokens(supabaseClient, invalidRecords);

    return {
      skipped: false,
      sent: totalSent,
      failed: totalFailed,
      deactivated,
    };
  } catch (err) {
    logger.warn({ err }, 'Failed to send FCM notification');
    return { skipped: false, sent: 0, failed: 0, deactivated: 0, error: err.message };
  }
}

/**
 * Send throttled bulk progress notification.
 */
async function notifyBulkProgress({ jobId, processed = 0, total = 0, sent = 0, failed = 0, skipped = 0 }, deps = {}) {
  return sendToActiveAdmins(
    {
      title: 'Sending Gym WhatsApp Reminders',
      body: `Processed ${processed}/${total} members (${sent} sent, ${failed} failed, ${skipped} skipped)`,
      tag: `bulk_${jobId}`,
      data: {
        type: 'bulk_progress',
        job_id: jobId,
        status: 'running',
        processed,
        total,
        sent,
        failed,
        skipped,
      },
    },
    deps,
  );
}

/**
 * Send final bulk job result notification (completed, cancelled, or failed).
 */
async function notifyBulkResult(
  { jobId, status, total = 0, processed = 0, sent = 0, failed = 0, skipped = 0, error },
  deps = {},
) {
  const titleMap = {
    completed: 'Bulk WhatsApp Completed',
    cancelled: 'Bulk WhatsApp Cancelled',
    failed: 'Bulk WhatsApp Failed',
  };
  const title = titleMap[status] || 'Bulk WhatsApp Update';
  const summary = formatSummaryBody({ sent, total, failed, skipped });
  const body = status === 'failed' && error ? `${summary} — ${error}` : summary;

  return sendToActiveAdmins(
    {
      title,
      body,
      tag: `bulk_${jobId}`,
      data: {
        type: 'bulk_result',
        job_id: jobId,
        status,
        total,
        processed,
        sent,
        failed,
        skipped,
        ...(error ? { error } : {}),
      },
    },
    deps,
  );
}

/**
 * Send due reminder batch result or failure alert.
 */
async function notifyReminderResult(
  { trigger = 'manual', total = 0, sent = 0, failed = 0, skipped = 0, error, title },
  deps = {},
) {
  const isFailure = Boolean(error);
  const resolvedTitle = title || (isFailure ? 'Gym Reminders Failed' : 'Gym Reminders Completed');
  const body = isFailure && total === 0
    ? error
    : `${formatSummaryBody({ sent, total, failed, skipped })}${error ? ` — ${error}` : ''}`;

  return sendToActiveAdmins(
    {
      title: resolvedTitle,
      body,
      tag: 'gym_reminders',
      data: {
        type: isFailure ? 'reminder_failed' : 'reminder_result',
        trigger,
        total,
        sent,
        failed,
        skipped,
        ...(error ? { error } : {}),
      },
    },
    deps,
  );
}

/**
 * Creates a throttled progress notifier for a bulk job.
 * Fires every `everyN` processed members OR every `intervalMs` milliseconds.
 */
function createBulkProgressNotifier({
  everyN = 5,
  intervalMs = 30000,
  nowFn = Date.now,
  sender = notifyBulkProgress,
} = {}) {
  let lastNotifiedAt = 0;
  let lastNotifiedProcessed = 0;

  return function maybeNotify(progress) {
    const processed = progress?.processed ?? 0;
    if (processed <= 0) return Promise.resolve(null);

    const now = nowFn();
    const countReached = processed - lastNotifiedProcessed >= everyN;
    const timeReached = lastNotifiedAt > 0 ? now - lastNotifiedAt >= intervalMs : false;

    if (!countReached && !timeReached) {
      return Promise.resolve(null);
    }

    lastNotifiedAt = now;
    lastNotifiedProcessed = processed;

    return Promise.resolve()
      .then(() => sender(progress))
      .catch((err) => {
        logger.warn({ err, jobId: progress?.jobId }, 'Throttled bulk FCM progress notification failed');
        return null;
      });
  };
}

module.exports = {
  DEFAULT_CHANNEL_ID,
  MAX_TOKENS_PER_BATCH,
  INVALID_TOKEN_ERROR_CODES,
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
};
