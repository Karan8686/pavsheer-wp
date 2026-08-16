const { default: makeWASocket, DisconnectReason, fetchLatestBaileysVersion, Browsers } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const { useSupabaseAuthState } = require('./supabaseAuthState');
const logger = require('../config/logger');

let sock = null;
let currentQr = null;
let connectionStatus = 'disconnected'; // 'connecting' | 'connected' | 'disconnected' | 'awaiting_qr'
let clearAuthState = null;
let reconnectTimeout = null;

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
    if (reconnectTimeout) {
      clearTimeout(reconnectTimeout);
      reconnectTimeout = null;
    }

    connectionStatus = 'connecting';
    logger.info('Initializing Pavsheer Foods WhatsApp connection via Supabase Auth State...');

    const { state, saveCreds, clearState } = await useSupabaseAuthState();
    clearAuthState = clearState;

    const { version, isLatest } = await fetchLatestBaileysVersion().catch(() => ({
      version: [2, 3000, 1043857760],
      isLatest: false,
    }));
    logger.info({ version, isLatest }, 'Using Baileys version');

    sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: logger.child({ module: 'baileys' }),
      // Standard browser identity string recognized by WhatsApp Multi-Device
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 90000,
      keepAliveIntervalMs: 30000,
      qrTimeout: 60000,
      getMessage: async () => undefined,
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
        const reason = lastDisconnect?.error?.message || '';
        const isConflict = statusCode === 440 || reason.toLowerCase().includes('conflict');
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;

        logger.warn({ statusCode, reason }, 'WhatsApp connection closed');

        if (isLoggedOut) {
          logger.error('Session logged out from WhatsApp handset. Clearing auth state in Supabase...');
          if (clearAuthState) {
            await clearAuthState();
          }
          currentQr = null;
          // Re-initialize connection to generate fresh QR
          reconnectTimeout = setTimeout(() => connectToWhatsApp(), 3000);
        } else if (isConflict) {
          logger.error('⚠️ Conflict detected: Another instance of this bot is connected to WhatsApp (e.g. Render production server vs local machine). Only one active connection is allowed per session.');
          logger.info('Waiting 15 seconds before retry to avoid connection fighting loop...');
          reconnectTimeout = setTimeout(() => connectToWhatsApp(), 15000);
        } else {
          logger.info('Attempting automatic reconnect in 5 seconds...');
          reconnectTimeout = setTimeout(() => connectToWhatsApp(), 5000);
        }
      }
    });

    return sock;
  } catch (err) {
    connectionStatus = 'disconnected';
    logger.error({ err }, 'Error setting up WhatsApp connection');
    reconnectTimeout = setTimeout(() => connectToWhatsApp(), 10000);
  }
}

/**
 * Reset WhatsApp session: clear state from Supabase, close socket, and restart pairing fresh
 */
async function resetSession() {
  logger.warn('Resetting WhatsApp session and clearing auth state...');
  if (reconnectTimeout) {
    clearTimeout(reconnectTimeout);
    reconnectTimeout = null;
  }
  
  if (sock) {
    try {
      sock.ev.removeAllListeners('connection.update');
      sock.ev.removeAllListeners('creds.update');
      sock.end(undefined);
    } catch (e) {
      // ignore
    }
    sock = null;
  }

  currentQr = null;
  connectionStatus = 'disconnected';

  if (clearAuthState) {
    await clearAuthState();
  } else {
    const { clearState } = await useSupabaseAuthState();
    await clearState();
  }

  // Small pause before reconnecting fresh
  setTimeout(() => {
    connectToWhatsApp();
  }, 1500);

  return { success: true, message: 'Session reset successfully. Fresh QR code is generating.' };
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
  resetSession,
  sendMessage,
  getConnectionStatus,
  formatToWhatsAppJid,
};

