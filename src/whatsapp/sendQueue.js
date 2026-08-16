const { sendMessage } = require('./connection');
const logger = require('../config/logger');

const sendQueue = [];
let isProcessing = false;
let dailySentCount = 0;
let lastResetDate = new Date().toISOString().split('T')[0];

const MAX_DAILY_SENDS = parseInt(process.env.MAX_DAILY_SENDS || '100', 10);
const MIN_SEND_DELAY_MS = parseInt(process.env.MIN_SEND_DELAY_MS || '3000', 10);
const MAX_SEND_DELAY_MS = parseInt(process.env.MAX_SEND_DELAY_MS || '6000', 10);

/**
 * Returns a random delay in milliseconds between MIN and MAX config
 */
function getRandomDelay() {
  return Math.floor(Math.random() * (MAX_SEND_DELAY_MS - MIN_SEND_DELAY_MS + 1)) + MIN_SEND_DELAY_MS;
}

/**
 * Reset daily send counter if current date has rolled over
 */
function checkDailyReset() {
  const today = new Date().toISOString().split('T')[0];
  if (today !== lastResetDate) {
    logger.info({ previousDate: lastResetDate, today }, 'Resetting daily WhatsApp send counter');
    dailySentCount = 0;
    lastResetDate = today;
  }
}

/**
 * Enqueue a WhatsApp message task
 * @param {Object} payload
 * @param {string} payload.orderId
 * @param {string} payload.phoneNumber
 * @param {string} payload.buyerName
 * @param {string} payload.message
 * @param {Function} [payload.onSuccess]
 * @param {Function} [payload.onError]
 * @returns {Promise<{ enqueued: boolean, queuePosition: number, reason?: string }>}
 */
async function enqueueMessage(payload) {
  checkDailyReset();

  if (dailySentCount >= MAX_DAILY_SENDS) {
    logger.warn({ dailySentCount, MAX_DAILY_SENDS }, 'Daily WhatsApp send limit cap reached. Rejecting queue item.');
    return {
      enqueued: false,
      queuePosition: -1,
      reason: `Daily send cap limit reached (${MAX_DAILY_SENDS} messages/day).`,
    };
  }

  sendQueue.push(payload);
  const queuePosition = sendQueue.length;

  logger.info({ orderId: payload.orderId, phoneNumber: payload.phoneNumber, queuePosition }, 'Message enqueued for delivery');

  // Trigger processing loop if not active
  if (!isProcessing) {
    processQueue();
  }

  return {
    enqueued: true,
    queuePosition,
  };
}

/**
 * Sequential queue processing loop with anti-spam random delay
 */
async function processQueue() {
  if (isProcessing) return;
  isProcessing = true;

  while (sendQueue.length > 0) {
    checkDailyReset();

    if (dailySentCount >= MAX_DAILY_SENDS) {
      logger.warn('Daily send cap reached during queue processing. Halting send loop.');
      break;
    }

    const item = sendQueue.shift();

    try {
      logger.info({ orderId: item.orderId, phoneNumber: item.phoneNumber }, 'Processing queued WhatsApp message...');
      const result = await sendMessage(item.phoneNumber, item.message);

      if (result.success) {
        dailySentCount++;
        logger.info({ orderId: item.orderId, messageId: result.messageId, dailySentCount }, 'WhatsApp message sent successfully');
        if (item.onSuccess) {
          await item.onSuccess(result);
        }
      } else {
        logger.error({ orderId: item.orderId, error: result.error }, 'Failed to send WhatsApp message from queue');
        if (item.onError) {
          await item.onError(result);
        }
      }
    } catch (err) {
      logger.error({ err, item }, 'Unexpected exception during queue item processing');
      if (item.onError) {
        await item.onError({ success: false, error: err.message });
      }
    }

    // Apply anti-spam random delay if queue is not empty
    if (sendQueue.length > 0) {
      const delay = getRandomDelay();
      logger.debug(`Waiting ${delay}ms before processing next message in queue...`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  isProcessing = false;
}

/**
 * Returns current queue operational status
 */
function getQueueStatus() {
  checkDailyReset();
  return {
    queueLength: sendQueue.length,
    dailySentCount,
    maxDailySends: MAX_DAILY_SENDS,
    isProcessing,
    todayDate: lastResetDate,
  };
}

/**
 * Clears pending queue items
 */
function clearQueue() {
  const clearedCount = sendQueue.length;
  sendQueue.length = 0;
  logger.warn({ clearedCount }, 'Cleared all pending items from send queue');
  return clearedCount;
}

module.exports = {
  enqueueMessage,
  getQueueStatus,
  clearQueue,
};
