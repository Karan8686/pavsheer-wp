const { sendMessage, ACCOUNTS } = require('./connection');
const logger = require('../config/logger');

const MAX_DAILY_SENDS = parseInt(process.env.MAX_DAILY_SENDS || '100', 10);
const MIN_SEND_DELAY_MS = parseInt(process.env.MIN_SEND_DELAY_MS || '3000', 10);
const MAX_SEND_DELAY_MS = parseInt(process.env.MAX_SEND_DELAY_MS || '6000', 10);

const queues = new Map();

function getAccountQueue(accountKey = 'foods') {
  const key = ACCOUNTS[accountKey] ? accountKey : 'foods';
  if (!queues.has(key)) {
    queues.set(key, {
      key,
      items: [],
      isProcessing: false,
      dailySentCount: 0,
      lastResetDate: new Date().toISOString().split('T')[0],
    });
  }
  return queues.get(key);
}

/**
 * Returns a random delay in milliseconds between MIN and MAX config
 */
function getRandomDelay() {
  return Math.floor(Math.random() * (MAX_SEND_DELAY_MS - MIN_SEND_DELAY_MS + 1)) + MIN_SEND_DELAY_MS;
}

/**
 * Reset daily send counter if current date has rolled over
 */
function checkDailyReset(q) {
  const today = new Date().toISOString().split('T')[0];
  if (today !== q.lastResetDate) {
    logger.info({ account: q.key, previousDate: q.lastResetDate, today }, 'Resetting daily WhatsApp send counter');
    q.dailySentCount = 0;
    q.lastResetDate = today;
  }
}

/**
 * Enqueue a WhatsApp message task for a specific account
 * @param {Object} payload
 * @param {string} [payload.orderId]
 * @param {string} payload.phoneNumber
 * @param {string} [payload.buyerName]
 * @param {string} payload.message
 * @param {string} [payload.account] - Optional account override ('foods' | 'gym')
 * @param {Function} [payload.onSuccess]
 * @param {Function} [payload.onError]
 * @param {string} [accountKey='foods'] - 'foods' | 'gym'
 * @returns {Promise<{ enqueued: boolean, queuePosition: number, reason?: string }>}
 */
async function enqueueMessage(payload, accountKey = 'foods') {
  const targetAccount = payload.account || accountKey || 'foods';
  const q = getAccountQueue(targetAccount);
  checkDailyReset(q);

  if (q.dailySentCount >= MAX_DAILY_SENDS) {
    logger.warn({ account: q.key, dailySentCount: q.dailySentCount, MAX_DAILY_SENDS }, 'Daily WhatsApp send limit cap reached. Rejecting queue item.');
    return {
      enqueued: false,
      queuePosition: -1,
      reason: `Daily send cap limit reached (${MAX_DAILY_SENDS} messages/day).`,
    };
  }

  q.items.push(payload);
  const queuePosition = q.items.length;

  logger.info({ account: q.key, orderId: payload.orderId, phoneNumber: payload.phoneNumber, queuePosition }, 'Message enqueued for delivery');

  // Trigger processing loop if not active
  if (!q.isProcessing) {
    processQueue(q.key);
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

  while (q.items.length > 0) {
    checkDailyReset(q);

    if (q.dailySentCount >= MAX_DAILY_SENDS) {
      logger.warn({ account: q.key }, 'Daily send cap reached during queue processing. Halting send loop.');
      break;
    }

    const item = q.items.shift();

    try {
      logger.info({ account: q.key, orderId: item.orderId, phoneNumber: item.phoneNumber }, 'Processing queued WhatsApp message...');
      const result = await sendMessage(item.phoneNumber, item.message, q.key);

      if (result.success) {
        q.dailySentCount++;
        logger.info({ account: q.key, orderId: item.orderId, messageId: result.messageId, dailySentCount: q.dailySentCount }, 'WhatsApp message sent successfully');
        if (item.onSuccess) {
          await item.onSuccess(result);
        }
      } else {
        logger.error({ account: q.key, orderId: item.orderId, error: result.error }, 'Failed to send WhatsApp message from queue');
        if (item.onError) {
          await item.onError(result);
        }
      }
    } catch (err) {
      logger.error({ err, account: q.key, item }, 'Unexpected exception during queue item processing');
      if (item.onError) {
        await item.onError({ success: false, error: err.message });
      }
    }

    // Apply anti-spam random delay if queue is not empty
    if (q.items.length > 0) {
      const delay = getRandomDelay();
      logger.debug({ account: q.key }, `Waiting ${delay}ms before processing next message in queue...`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  q.isProcessing = false;
}

/**
 * Returns current queue operational status for a specific account
 * @param {string} [accountKey='foods']
 */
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

/**
 * Clears pending queue items for a specific account
 * @param {string} [accountKey='foods']
 */
function clearQueue(accountKey = 'foods') {
  const q = getAccountQueue(accountKey);
  const clearedCount = q.items.length;
  q.items.length = 0;
  logger.warn({ account: q.key, clearedCount }, 'Cleared all pending items from send queue');
  return clearedCount;
}

module.exports = {
  enqueueMessage,
  getQueueStatus,
  clearQueue,
};
