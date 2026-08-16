const { default: makeWASocket, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const { useSupabaseAuthState } = require('./supabaseAuthState');
const logger = require('../config/logger');

let sock = null;
let currentQr = null;
let connectionStatus = 'disconnected'; // 'connecting' | 'connected' | 'disconnected' | 'awaiting_qr'
let clearAuthState = null;

/**
 * Format raw phone number into standard WhatsApp JID format
 * @param {string} phone 
 * @returns {string|null} JID formatted string (e.g. 919876543210@s.whatsapp.net)
 */
function formatToWhatsAppJid(phone) {
  if (!phone || typeof phone !== 'string') return null;
  
  // Remove non-numeric characters
  let cleaned = phone.replace(/[^\d]/g, '');

  // Auto-prepend country code 91 if 10-digit Indian mobile number
  if (cleaned.length === 10 && /^[6-9]/.test(cleaned)) {
    cleaned = `91${cleaned}`;
  }
  
  // Validate basic E.164 length rules (between 7 and 15 digits)
  if (cleaned.length < 7 || cleaned.length > 15) {
    return null;
  }
  
  return `${cleaned}@s.whatsapp.net`;
}

/**
 * Initialize WhatsApp socket connection using Supabase auth state
 */
async function connectToWhatsApp() {
  try {
    connectionStatus = 'connecting';
    logger.info('Initializing Pavsheer Foods WhatsApp connection via Supabase Auth State...');

    const { state, saveCreds, clearState } = await useSupabaseAuthState();
    clearAuthState = clearState;

    const { version, isLatest } = await fetchLatestBaileysVersion().catch(() => ({
      version: [2, 3000, 1015901307],
      isLatest: false,
    }));
    logger.info({ version, isLatest }, 'Using Baileys version');

    sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: logger.child({ module: 'baileys' }),
      browser: ['Pavsheer Foods Sales Bot', 'Chrome', '1.0.0'],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
    });

    // Save auth credentials whenever updated
    sock.ev.on('creds.update', saveCreds);

    // Handle connection updates
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        currentQr = qr;
        connectionStatus = 'awaiting_qr';
        logger.warn('====================================================');
        logger.warn('Pavsheer Foods WhatsApp QR Code. Scan with handset:');
        logger.warn('====================================================');
        try {
          qrcode.generate(qr, { small: true });
        } catch (err) {
          logger.error({ err }, 'Failed to display QR in terminal');
        }
      }

      if (connection === 'open') {
        currentQr = null;
        connectionStatus = 'connected';
        logger.info('✅ Pavsheer Foods WhatsApp connection established successfully!');
      }

      if (connection === 'close') {
        connectionStatus = 'disconnected';
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        logger.warn({ statusCode, reason: lastDisconnect?.error?.message }, 'WhatsApp connection closed');

        if (statusCode === DisconnectReason.loggedOut) {
          logger.error('Session logged out from WhatsApp handset. Clearing auth state in Supabase...');
          if (clearAuthState) {
            await clearAuthState();
          }
          currentQr = null;
          // Re-initialize connection to generate new QR
          setTimeout(() => connectToWhatsApp(), 5000);
        } else if (shouldReconnect) {
          logger.info('Attempting automatic reconnect in 5 seconds...');
          setTimeout(() => connectToWhatsApp(), 5000);
        }
      }
    });

    return sock;
  } catch (err) {
    connectionStatus = 'disconnected';
    logger.error({ err }, 'Error setting up WhatsApp connection');
    setTimeout(() => connectToWhatsApp(), 10000);
  }
}

/**
 * Send a WhatsApp text message to a specific phone number
 * @param {string} phoneNumber - Recipient phone number (digits or E.164)
 * @param {string} message - Message text
 * @returns {Promise<{ success: boolean, messageId?: string, error?: string }>}
 */
async function sendMessage(phoneNumber, message) {
  if (!sock || connectionStatus !== 'connected') {
    logger.error({ connectionStatus }, 'Cannot send message: WhatsApp socket is not connected');
    return { success: false, error: `WhatsApp not connected (Status: ${connectionStatus})` };
  }

  const jid = formatToWhatsAppJid(phoneNumber);
  if (!jid) {
    logger.error({ phoneNumber }, 'Invalid phone number format provided');
    return { success: false, error: 'Invalid phone number format. Must be E.164 digits.' };
  }

  if (!message || typeof message !== 'string' || message.trim() === '') {
    return { success: false, error: 'Message content cannot be empty' };
  }

  try {
    const result = await sock.sendMessage(jid, { text: message });
    logger.info({ jid, messageId: result?.key?.id }, 'WhatsApp sale receipt message sent successfully');
    return { success: true, messageId: result?.key?.id };
  } catch (err) {
    logger.error({ err, jid }, 'Failed to send WhatsApp message via Baileys socket');
    return { success: false, error: err.message || 'Send message failed' };
  }
}

/**
 * Get current WhatsApp connection metadata
 */
function getConnectionStatus() {
  return {
    status: connectionStatus,
    hasQr: !!currentQr,
    qr: currentQr,
  };
}

module.exports = {
  connectToWhatsApp,
  sendMessage,
  getConnectionStatus,
  formatToWhatsAppJid,
};
