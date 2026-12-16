const express = require('express');
const router = express.Router();
const { processOrderSaleNotification } = require('../services/saleNotificationService');
const { getQueueStatus, clearQueue, enqueueMessage } = require('../whatsapp/sendQueue');
const { ACCOUNTS, getConnectionStatus, getAllConnectionStatuses } = require('../whatsapp/connection');
const { formatSaleReceipt } = require('../utils/receiptFormatter');
const { requireApiKey } = require('../middleware/auth');
const logger = require('../config/logger');

/**
 * POST /api/sales/notify
 * Triggers WhatsApp receipt notification for a specific sale order object or ID
 */
router.post('/api/sales/notify', requireApiKey, async (req, res, next) => {
  try {
    const orderData = req.body;
    if (!orderData || typeof orderData !== 'object' || Object.keys(orderData).length === 0) {
      return res.status(400).json({ error: 'Missing required order payload in request body' });
    }

    logger.info({ triggeredBy: req.ip, orderId: orderData.id || orderData.orderId }, 'Sale receipt notification requested via API');
    const result = await processOrderSaleNotification(orderData);

    return res.status(200).json({
      message: 'Sale notification request processed',
      result,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/sales/send-single
 * Sends a custom WhatsApp message or single sale receipt directly to a phone number
 */
router.post('/api/sales/send-single', requireApiKey, async (req, res, next) => {
  try {
    const { phoneNumber, buyerName, items, totalAmount, paid, paymentMethod, message } = req.body || {};

    if (!phoneNumber) {
      return res.status(400).json({ error: 'Missing required field: phoneNumber in JSON body' });
    }

    let textToSend = typeof message === 'string' && message.trim() ? message : null;
    if (!textToSend) {
      textToSend = formatSaleReceipt({
        buyerName: buyerName || 'Customer',
        items: items || [],
        totalAmount: totalAmount || 0,
        paid: paid ?? true,
        paymentMethod: paymentMethod || 'Cash',
      });
    }

    const result = await enqueueMessage({
      orderId: `manual-${Date.now()}`,
      phoneNumber: String(phoneNumber),
      buyerName: buyerName ? String(buyerName) : 'Customer',
      message: textToSend,
    });

    return res.status(200).json({
      message: `Single message enqueued for ${phoneNumber}`,
      result,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /reminders/clear-queue
 * Clears any pending messages from memory queue
 */
router.post('/reminders/clear-queue', requireApiKey, (req, res) => {
  const account = req.query.account || req.body?.account || 'foods';
  if (!ACCOUNTS[account]) {
    return res.status(400).json({ error: `Unknown account: ${account}` });
  }
  const clearedCount = clearQueue(account);
  return res.status(200).json({
    message: `Cleared ${clearedCount} pending message(s) from ${account} queue`,
    clearedCount,
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /api/sales/status
 * Returns reminder queue statistics and daily cap metrics (authenticated)
 */
router.get('/api/sales/status', requireApiKey, (req, res) => {
  const account = req.query.account || 'foods';
  if (!ACCOUNTS[account]) {
    return res.status(400).json({ error: `Unknown account: ${account}` });
  }
  const queueStatus = getQueueStatus(account);
  return res.status(200).json({
    queue: queueStatus,
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /whatsapp/connection-status
 * Returns current Baileys socket connection state (authenticated)
 */
router.get('/whatsapp/connection-status', requireApiKey, (req, res) => {
  const account = req.query.account || 'foods';
  if (!ACCOUNTS[account]) {
    return res.status(400).json({ error: `Unknown account: ${account}` });
  }
  const conn = getConnectionStatus(account);
  return res.status(200).json({
    connection: conn,
    accounts: getAllConnectionStatuses(),
    timestamp: new Date().toISOString(),
  });
});

module.exports = router;
