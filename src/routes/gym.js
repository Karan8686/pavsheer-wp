const express = require('express');
const router = express.Router();
const { requireGymAuth } = require('../middleware/auth');
const {
  connectToWhatsApp,
  resetSession,
  getConnectionStatus,
} = require('../whatsapp/connection');
const {
  sendGymSingleMessage,
  runDueReminderBatch,
  getReminderLogs,
} = require('../services/gymReminderService');
const logger = require('../config/logger');

function mapApiStatus(internalStatus) {
  if (internalStatus === 'awaiting_qr') return 'qr_ready';
  return internalStatus || 'disconnected';
}

function resolveAccount(req) {
  const raw = req.query.account || req.body?.account;
  return raw === 'foods' ? 'foods' : 'gym';
}

/**
 * GET /api/whatsapp/status
 * Returns current connection state (connected, connecting, qr_ready, disconnected),
 * linked phone number, and last error.
 */
router.get('/api/whatsapp/status', requireGymAuth, (req, res) => {
  const account = resolveAccount(req);
  const conn = getConnectionStatus(account);
  return res.status(200).json({
    account: conn.account,
    label: conn.label,
    status: mapApiStatus(conn.status),
    linkedPhone: conn.linkedPhone,
    lastError: conn.lastError,
    hasQr: conn.hasQr,
    timestamp: new Date().toISOString(),
  });
});

/**
 * Shared handler for POST /api/whatsapp/connect and GET /api/whatsapp/qr
 */
async function handleConnectOrQr(req, res) {
  const account = resolveAccount(req);
  let conn = getConnectionStatus(account);

  if (conn.status === 'disconnected') {
    connectToWhatsApp(account);
    // Wait briefly (up to 3s) for QR generation so immediate callers can receive it
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 500));
      conn = getConnectionStatus(account);
      if (conn.qr || conn.status === 'connected') break;
    }
  }

  return res.status(200).json({
    account: conn.account,
    label: conn.label,
    status: mapApiStatus(conn.status),
    linkedPhone: conn.linkedPhone,
    qr: conn.qr || null,
    lastError: conn.lastError,
    timestamp: new Date().toISOString(),
  });
}

router.post('/api/whatsapp/connect', requireGymAuth, handleConnectOrQr);
router.get('/api/whatsapp/qr', requireGymAuth, handleConnectOrQr);

/**
 * POST /api/whatsapp/disconnect
 * Logs out of the WhatsApp session and clears whatsapp_auth_state.
 */
router.post('/api/whatsapp/disconnect', requireGymAuth, async (req, res, next) => {
  try {
    const account = resolveAccount(req);
    const result = await resetSession(account, { reconnect: false, logout: true });
    return res.status(200).json({
      ...result,
      status: 'disconnected',
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/whatsapp/send
 * Sends an immediate single message (text + payment_qr.jpg image) to a given phone / member_id.
 */
router.post('/api/whatsapp/send', requireGymAuth, async (req, res, next) => {
  try {
    const { phone, phoneNumber, member_id, memberId, message, attachQr } = req.body || {};
    const targetPhone = phone || phoneNumber;
    const targetMemberId = member_id || memberId;

    if (!targetPhone && !targetMemberId) {
      return res.status(400).json({
        success: false,
        error: 'Provide phone (or phoneNumber) or member_id in request body.',
      });
    }

    const result = await sendGymSingleMessage({
      phone: targetPhone,
      memberId: targetMemberId,
      message,
      attachQr: attachQr !== false,
    });

    if (!result.success) {
      return res.status(400).json(result);
    }

    return res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/whatsapp/send-reminders
 * Triggers the due-date reminder batch manually.
 */
router.post('/api/whatsapp/send-reminders', requireGymAuth, async (req, res, next) => {
  try {
    const runAsync = req.query.async === 'true' || req.body?.async === true;
    if (runAsync) {
      runDueReminderBatch({ trigger: 'manual_async' }).catch((err) => {
        logger.error({ err }, 'Async due-date reminder batch failed');
      });
      return res.status(202).json({
        success: true,
        message: 'Due-date reminder batch started in background.',
        timestamp: new Date().toISOString(),
      });
    }

    const result = await runDueReminderBatch({ trigger: 'manual' });
    const statusCode = result.success ? 200 : 400;
    return res.status(statusCode).json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/whatsapp/logs
 * Returns recent due_reminder_log entries.
 */
router.get('/api/whatsapp/logs', requireGymAuth, async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit || '50', 10) || 50, 1), 200);
    const logs = await getReminderLogs(limit);
    return res.status(200).json({
      logs,
      count: logs.length,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
