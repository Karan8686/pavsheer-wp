const fs = require('fs');
const { default: makeWASocket, DisconnectReason, fetchLatestBaileysVersion, Browsers } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const { useSupabaseAuthState } = require('./supabaseAuthState');
const { supabase, gymSupabase } = require('../supabase/client');
const logger = require('../config/logger');

const ACCOUNTS = {
  foods: {
    key: 'foods',
    label: process.env.STORE_NAME || 'Pavsheer Foods',
    sessionId: process.env.SESSION_ID || 'pavsheer_foods_session',
    getSupabaseClient: () => supabase,
  },
  gym: {
    key: 'gym',
    label: process.env.GYM_NAME || 'Gym',
    sessionId: process.env.GYM_SESSION_ID || 'gym_session',
    getSupabaseClient: () => gymSupabase,
  },
};

const sessions = new Map();
const connectedListeners = new Map();

function onAccountConnected(accountKey, callback) {
  if (!connectedListeners.has(accountKey)) {
    connectedListeners.set(accountKey, new Set());
  }
  connectedListeners.get(accountKey).add(callback);
  return () => connectedListeners.get(accountKey)?.delete(callback);
}

function getOrCreateSession(accountKey = 'foods') {
  const key = ACCOUNTS[accountKey] ? accountKey : 'foods';
  if (!sessions.has(key)) {
    const config = ACCOUNTS[key];
    sessions.set(key, {
      key,
      label: config.label,
      sessionId: config.sessionId,
      getSupabaseClient: config.getSupabaseClient,
      sock: null,
      currentQr: null,
      connectionStatus: 'disconnected', // 'connecting' | 'connected' | 'disconnected' | 'awaiting_qr'
      lastError: null,
      clearAuthState: null,
      reconnectTimeout: null,
    });
  }
  return sessions.get(key);
}

/**
 * Extract clean phone number from Baileys user JID (e.g. "919876543210:12@s.whatsapp.net" -> "919876543210")
 */
function extractLinkedPhone(sock) {
  const rawId = sock?.user?.id;
  if (!rawId || typeof rawId !== 'string') return null;
  return rawId.split(':')[0].split('@')[0] || null;
}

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
 * Initialize WhatsApp socket connection for a specific account using Supabase auth state
 * @param {string} accountKey - 'foods' | 'gym'
 */
async function connectToWhatsApp(accountKey = 'foods') {
  const session = getOrCreateSession(accountKey);

  try {
    if (session.reconnectTimeout) {
      clearTimeout(session.reconnectTimeout);
      session.reconnectTimeout = null;
    }

    session.connectionStatus = 'connecting';
    session.lastError = null;
    logger.info({ account: session.key, sessionId: session.sessionId }, `Initializing ${session.label} WhatsApp connection via Supabase Auth State...`);

    const { state, saveCreds, clearState } = await useSupabaseAuthState(
      session.sessionId,
      session.getSupabaseClient()
    );
    session.clearAuthState = clearState;

    const { version, isLatest } = await fetchLatestBaileysVersion().catch(() => ({
      version: [2, 3000, 1043857760],
      isLatest: false,
    }));
    logger.info({ account: session.key, version, isLatest }, 'Using Baileys version');

    const sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: logger.child({ module: 'baileys', account: session.key }),
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      fireInitQueries: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 90000,
      keepAliveIntervalMs: 30000,
      qrTimeout: 60000,
      getMessage: async () => undefined,
    });

    session.sock = sock;

    // Save auth credentials whenever updated
    sock.ev.on('creds.update', saveCreds);

    // Handle connection updates
    sock.ev.on('connection.update', async (update) => {
      // Ignore events from stale sockets replaced during reset
      if (session.sock !== sock) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        session.currentQr = qr;
        session.connectionStatus = 'awaiting_qr';
        session.lastError = null;
        logger.warn('====================================================');
        logger.warn(`${session.label} (${session.key}) WhatsApp QR Code. Scan with handset:`);
        logger.warn('====================================================');
        try {
          qrcode.generate(qr, { small: true });
        } catch (err) {
          logger.error({ err, account: session.key }, 'Failed to display QR in terminal');
        }
      }

      if (connection === 'open') {
        session.currentQr = null;
        session.connectionStatus = 'connected';
        session.lastError = null;
        logger.info({ account: session.key, linkedPhone: extractLinkedPhone(sock) }, `✅ ${session.label} WhatsApp connection established successfully!`);
        const listeners = connectedListeners.get(session.key);
        if (listeners) {
          for (const cb of listeners) {
            Promise.resolve().then(() => cb(session.key)).catch((err) => {
              logger.error({ err, account: session.key }, 'Error in onAccountConnected listener');
            });
          }
        }
      }

      if (connection === 'close') {
        session.connectionStatus = 'disconnected';
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || '';
        const isConflict = statusCode === 440 || reason.toLowerCase().includes('conflict');
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;

        session.lastError = reason || (statusCode ? `Disconnected (code ${statusCode})` : 'Connection closed');
        logger.warn({ account: session.key, statusCode, reason }, 'WhatsApp connection closed');

        if (isLoggedOut) {
          logger.error({ account: session.key }, 'Session logged out from WhatsApp handset. Clearing auth state in Supabase...');
          if (session.clearAuthState) {
            await session.clearAuthState();
          }
          session.currentQr = null;
          session.reconnectTimeout = setTimeout(() => connectToWhatsApp(session.key), 3000);
        } else if (isConflict) {
          logger.error({ account: session.key }, '⚠️ Conflict detected: Another instance of this bot is connected to WhatsApp.');
          logger.info({ account: session.key }, 'Waiting 15 seconds before retry...');
          session.reconnectTimeout = setTimeout(() => connectToWhatsApp(session.key), 15000);
        } else {
          logger.info({ account: session.key }, 'Attempting automatic reconnect in 5 seconds...');
          session.reconnectTimeout = setTimeout(() => connectToWhatsApp(session.key), 5000);
        }
      }
    });

    return sock;
  } catch (err) {
    session.connectionStatus = 'disconnected';
    session.lastError = err.message || 'Error setting up WhatsApp connection';
    logger.error({ err, account: session.key }, 'Error setting up WhatsApp connection');
    session.reconnectTimeout = setTimeout(() => connectToWhatsApp(session.key), 10000);
  }
}

/**
 * Initialize all configured WhatsApp sessions (staggered to avoid CPU/network spikes on startup)
 */
async function connectAllWhatsApp() {
  const keys = Object.keys(ACCOUNTS);
  for (let i = 0; i < keys.length; i++) {
    await connectToWhatsApp(keys[i]);
    if (i < keys.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

/**
 * Reset or disconnect WhatsApp session for a specific account
 * @param {string} accountKey - 'foods' | 'gym'
 * @param {Object} [options]
 * @param {boolean} [options.reconnect=true] - Whether to automatically start reconnecting after reset
 * @param {boolean} [options.logout=false] - Whether to call sock.logout() before closing
 */
async function resetSession(accountKey = 'foods', { reconnect = true, logout = false } = {}) {
  const session = getOrCreateSession(accountKey);
  logger.warn({ account: session.key, reconnect, logout }, `Resetting ${session.label} WhatsApp session and clearing auth state...`);

  if (session.reconnectTimeout) {
    clearTimeout(session.reconnectTimeout);
    session.reconnectTimeout = null;
  }

  if (session.sock) {
    try {
      session.sock.ev.removeAllListeners('connection.update');
      session.sock.ev.removeAllListeners('creds.update');
      if (logout && session.connectionStatus === 'connected') {
        await session.sock.logout().catch(() => {});
      }
      session.sock.end(undefined);
    } catch (e) {
      // ignore
    }
    session.sock = null;
  }

  session.currentQr = null;
  session.connectionStatus = 'disconnected';
  session.lastError = null;

  if (session.clearAuthState) {
    await session.clearAuthState();
  } else {
    const { clearState } = await useSupabaseAuthState(
      session.sessionId,
      session.getSupabaseClient()
    );
    await clearState();
  }

  if (reconnect) {
    setTimeout(() => {
      connectToWhatsApp(session.key);
    }, 1500);
  }

  return {
    success: true,
    account: session.key,
    label: session.label,
    message: reconnect
      ? `${session.label} session reset successfully. Fresh QR code is generating.`
      : `${session.label} session disconnected and auth state cleared.`,
  };
}

/**
 * Send a WhatsApp text or image+caption message to a specific phone number using a specific account
 * @param {string} phoneNumber - Recipient phone number (digits or E.164)
 * @param {string} message - Message text (or caption when sending an image)
 * @param {string} [accountKey='foods'] - 'foods' | 'gym'
 * @param {Object} [options]
 * @param {Buffer} [options.imageBuffer] - Optional image buffer
 * @param {string} [options.imagePath] - Optional local image file path
 * @param {string} [options.imageUrl] - Optional remote image URL
 * @returns {Promise<{ success: boolean, messageId?: string, error?: string }>}
 */
async function sendMessage(phoneNumber, message, accountKey = 'foods', options = {}) {
  const session = getOrCreateSession(accountKey);

  if (!session.sock || session.connectionStatus !== 'connected') {
    logger.error({ account: session.key, connectionStatus: session.connectionStatus }, 'Cannot send message: WhatsApp socket is not connected');
    return { success: false, error: `${session.label} WhatsApp not connected (Status: ${session.connectionStatus})` };
  }

  const jid = formatToWhatsAppJid(phoneNumber);
  if (!jid) {
    logger.error({ account: session.key, phoneNumber }, 'Invalid phone number format provided');
    return { success: false, error: 'Invalid phone number format. Must be E.164 digits.' };
  }

  if (!message || typeof message !== 'string' || message.trim() === '') {
    return { success: false, error: 'Message content cannot be empty' };
  }

  try {
    let payload = { text: message };

    if (options.imageBuffer && Buffer.isBuffer(options.imageBuffer)) {
      payload = { image: options.imageBuffer, caption: message };
    } else if (options.imagePath && fs.existsSync(options.imagePath)) {
      payload = { image: fs.readFileSync(options.imagePath), caption: message };
    } else if (options.imageUrl) {
      payload = { image: { url: options.imageUrl }, caption: message };
    }

    if (options.simulateTyping) {
      try {
        await session.sock.sendPresenceUpdate('composing', jid);
        const typingMs = 1500 + Math.floor(Math.random() * 1500);
        await new Promise((resolve) => setTimeout(resolve, typingMs));
        await session.sock.sendPresenceUpdate('paused', jid);
      } catch (presenceErr) {
        logger.debug({ err: presenceErr, account: session.key, jid }, 'Presence update skipped');
      }
    }

    const result = await session.sock.sendMessage(jid, payload);
    logger.info({ account: session.key, jid, messageId: result?.key?.id, hasImage: !!payload.image }, 'WhatsApp message sent successfully');
    return { success: true, messageId: result?.key?.id };
  } catch (err) {
    session.lastError = err.message || 'Send message failed';
    logger.error({ err, account: session.key, jid }, 'Failed to send WhatsApp message via Baileys socket');
    return { success: false, error: err.message || 'Send message failed' };
  }
}

/**
 * Get current WhatsApp connection metadata for an account
 * @param {string} [accountKey='foods']
 */
function getConnectionStatus(accountKey = 'foods') {
  const session = getOrCreateSession(accountKey);
  return {
    account: session.key,
    label: session.label,
    sessionId: session.sessionId,
    status: session.connectionStatus,
    linkedPhone: session.connectionStatus === 'connected' ? extractLinkedPhone(session.sock) : null,
    lastError: session.lastError,
    hasQr: !!session.currentQr,
    qr: session.currentQr,
  };
}

/**
 * Get connection statuses for all configured accounts
 */
function getAllConnectionStatuses() {
  const result = {};
  for (const key of Object.keys(ACCOUNTS)) {
    result[key] = getConnectionStatus(key);
  }
  return result;
}

module.exports = {
  ACCOUNTS,
  connectToWhatsApp,
  connectAllWhatsApp,
  onAccountConnected,
  resetSession,
  sendMessage,
  getConnectionStatus,
  getAllConnectionStatuses,
  formatToWhatsAppJid,
};
