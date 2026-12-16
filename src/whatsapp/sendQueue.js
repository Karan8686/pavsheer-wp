const { sendMessage, ACCOUNTS } = require('./connection');
const logger = require('../config/logger');

function parsePositiveInt(val, fallback) {
  const parsed = parseInt(val, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const MAX_DAILY_SENDS = parsePositiveInt(process.env.MAX_DAILY_SENDS, 100);
const MIN_SEND_DELAY_MS = parsePositiveInt(process.env.MIN_SEND_DELAY_MS, 3000);
const MAX_SEND_DELAY_MS = Math.max(MIN_SEND_DELAY_MS, parsePositiveInt(process.env.MAX_SEND_DELAY_MS, 6000));
const RETRY_DELAY_MS = parsePositiveInt(process.env.SEND_RETRY_DELAY_MS, 3000);

const queues = new Map();
let stopping = false;

function getIstDateString(date = new Date()) {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function getAccountQueue(accountKey = 'foods') {
  if (!ACCOUNTS[accountKey]) {
    throw new Error(`Unknown queue account key: "${accountKey}"`);
  }
  if (!queues.has(accountKey)) {
    queues.set(accountKey, {
      key: accountKey,
      items: [],
      isProcessing: false,
      inFlightCount: 0,
      dailySentCount: 0,
      lastResetDate: getIstDateString(),
    });
  }
  return queues.get(accountKey);
}

/**
 * Returns a random delay in milliseconds between MIN and MAX config
 */
function getRandomDelay() {
  return Math.floor(Math.random() * (MAX_SEND_DELAY_MS - MIN_SEND_DELAY_MS + 1)) + MIN_SEND_DELAY_MS;
}

/**
 * Reset daily send counter if current IST date has rolled over
 */
function checkDailyReset(q) {
  const today = getIstDateString();
  if (today !== q.lastResetDate) {
    logger.info({ account: q.key, previousDate: q.lastResetDate, today }, 'Resetting daily WhatsApp send counter');
    q.dailySentCount = 0;
    q.lastResetDate = today;
  }
}

async function invokeCallbackSafely(cb, arg, label, context) {
  if (typeof cb !== 'function') return;
  try {
    await cb(arg);
  } catch (cbErr) {
    logger.error({ err: cbErr, ...context }, `Queue ${label} callback threw an error`);
  }
}

function isTransientDisconnectError(errorText) {
  if (!errorText) return false;
  const lower = String(errorText).toLowerCase();
  return (
    lower.includes('not connected') ||
    lower.includes('connection closed') ||
    lower.includes('timed out')
  );
}

/**
 * Enqueue a WhatsApp message task for a specific account
 */
async function enqueueMessage(payload, accountKey = 'foods') {
  const targetAccount = payload.account || accountKey || 'foods';
  const q = getAccountQueue(targetAccount);
  checkDailyReset(q);

  if (q.dailySentCount + q.items.length + q.inFlightCount >= MAX_DAILY_SENDS) {
    logger.warn(
      { account: q.key, dailySentCount: q.dailySentCount, queued: q.items.length, inFlight: q.inFlightCount, MAX_DAILY_SENDS },
      'Daily WhatsApp send limit cap reached (including queued/in-flight items). Rejecting queue item.'
    );
    return {
      enqueued: false,
      queuePosition: -1,
      reason: `Daily send cap limit reached (${MAX_DAILY_SENDS} messages/day).`,
    };
  }

  q.items.push(payload);
  const queuePosition = q.items.length;

  logger.info({ account: q.key, orderId: payload.orderId, phoneNumber: payload.phoneNumber, queuePosition }, 'Message enqueued for delivery');

  if (!q.isProcessing && !stopping) {
    processQueue(q.key).catch((err) => {
      logger.error({ err, account: q.key }, 'Unhandled error in processQueue');
    });
  }

  return {
    enqueued: true,
    queuePosition,
  };
}

/**
 * Sequential queue processing loop with anti-spam random delay
 */
async function processQueue(accountKey = 'foods') {
  const q = getAccountQueue(accountKey);
  if (q.isProcessing) return;
  q.isProcessing = true;

  try {
    while (q.items.length > 0 && !stopping) {
      checkDailyReset(q);

      if (q.dailySentCount >= MAX_DAILY_SENDS) {
        logger.warn({ account: q.key, remaining: q.items.length }, 'Daily send cap reached during queue processing; failing remaining items.');
        while (q.items.length > 0) {
          const stranded = q.items.shift();
          await invokeCallbackSafely(
            stranded.onError,
            { success: false, error: `Daily send cap limit reached (${MAX_DAILY_SENDS} messages/day).` },
            'onError',
            { account: q.key, orderId: stranded.orderId }
          );
        }
        break;
      }

      const item = q.items.shift();
      q.inFlightCount++;
      let result;

      try {
        logger.info({ account: q.key, orderId: item.orderId, phoneNumber: item.phoneNumber }, 'Processing queued WhatsApp message...');
        result = await sendMessage(item.phoneNumber, item.message, q.key);

        // Single retry after short backoff on transient disconnect
        if (!result.success && !stopping && isTransientDisconnectError(result.error)) {
          logger.warn({ account: q.key, orderId: item.orderId }, `Transient send failure; retrying once in ${RETRY_DELAY_MS}ms...`);
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
          if (!stopping) {
            result = await sendMessage(item.phoneNumber, item.message, q.key);
          }
        }
      } catch (err) {
        logger.error({ err, account: q.key, orderId: item.orderId }, 'Unexpected exception during sendMessage');
        result = { success: false, error: err.message || 'Unexpected send error' };
      } finally {
        q.inFlightCount = Math.max(0, q.inFlightCount - 1);
      }

      if (result.success) {
        q.dailySentCount++;
        logger.info({ account: q.key, orderId: item.orderId, messageId: result.messageId, dailySentCount: q.dailySentCount }, 'WhatsApp message sent successfully');
        await invokeCallbackSafely(item.onSuccess, result, 'onSuccess', { account: q.key, orderId: item.orderId });
      } else {
        logger.error({ account: q.key, orderId: item.orderId, error: result.error }, 'Failed to send WhatsApp message from queue');
        await invokeCallbackSafely(item.onError, result, 'onError', { account: q.key, orderId: item.orderId });
      }

      if (q.items.length > 0 && !stopping) {
        const delay = getRandomDelay();
        logger.debug({ account: q.key }, `Waiting ${delay}ms before processing next message in queue...`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  } finally {
    q.isProcessing = false;
  }
}

function getQueueStatus(accountKey = 'foods') {
  const q = getAccountQueue(accountKey);
  checkDailyReset(q);
  return {
    account: q.key,
    queueLength: q.items.length,
    dailySentCount: q.dailySentCount,
    maxDailySends: MAX_DAILY_SENDS,
    isProcessing: q.isProcessing,
    todayDate: q.lastResetDate,
  };
}

function clearQueue(accountKey = 'foods') {
  const q = getAccountQueue(accountKey);
  const clearedCount = q.items.length;
  q.items.length = 0;
  logger.warn({ account: q.key, clearedCount }, 'Cleared all pending items from send queue');
  return clearedCount;
}

function stopAllQueues() {
  stopping = true;
}

module.exports = {
  enqueueMessage,
  getQueueStatus,
  clearQueue,
  stopAllQueues,
};
