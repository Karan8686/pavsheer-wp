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
let shuttingDown = false;

function onAccountConnected(accountKey, callback) {
  if (!connectedListeners.has(accountKey)) {
    connectedListeners.set(accountKey, new Set());
  }
  connectedListeners.get(accountKey).add(callback);
  return () => connectedListeners.get(accountKey)?.delete(callback);
}

function getOrCreateSession(accountKey = 'foods') {
  if (!ACCOUNTS[accountKey]) {
    throw new Error(`Unknown WhatsApp account key: "${accountKey}"`);
  }
  if (!sessions.has(accountKey)) {
    const config = ACCOUNTS[accountKey];
    sessions.set(accountKey, {
      key: accountKey,
      label: config.label,
      sessionId: config.sessionId,
      getSupabaseClient: config.getSupabaseClient,
      sock: null,
      currentQr: null,
      connectionStatus: 'disconnected', // 'connecting' | 'connected' | 'disconnected' | 'awaiting_qr'
      lastError: null,
      clearAuthState: null,
      reconnectTimeout: null,
      reconnectAttempts: 0,
      connectPromise: null,
    });
  }
  return sessions.get(accountKey);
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
 * Format raw phone number or JID into standard WhatsApp JID format
 * @param {string} phone
 * @returns {string|null} JID formatted string (e.g. 919876543210@s.whatsapp.net)
 */
function formatToWhatsAppJid(phone) {
  if (!phone || typeof phone !== 'string') return null;

  // Strip JID domain and device suffix before cleaning digits (e.g. 919876543210:12@s.whatsapp.net)
  const basePart = phone.split('@')[0].split(':')[0];
  let cleaned = basePart.replace(/[^\d]/g, '');

  // Strip leading 0 from 11-digit Indian mobile numbers (e.g. 09876543210 -> 9876543210)
  if (cleaned.length === 11 && cleaned.startsWith('0') && /^[6-9]/.test(cleaned.slice(1))) {
    cleaned = cleaned.slice(1);
  }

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

function closeSocketCleanly(sock) {
  if (!sock) return;
  try {
    sock.ev.removeAllListeners('connection.update');
    sock.ev.removeAllListeners('creds.update');
    sock.end(undefined);
  } catch {
    // ignore cleanup errors
  }
}

function scheduleReconnect(session, baseDelayMs) {
  if (shuttingDown) return;
  if (session.reconnectTimeout) {
    clearTimeout(session.reconnectTimeout);
    session.reconnectTimeout = null;
  }
  const attempt = session.reconnectAttempts;
  session.reconnectAttempts = Math.min(attempt + 1, 6);
  const backoffMs = Math.min(baseDelayMs * Math.pow(2, attempt), 60000);
  const jitterMs = Math.floor(Math.random() * 1000);
  const delayMs = backoffMs + jitterMs;

  session.reconnectTimeout = setTimeout(() => {
    session.reconnectTimeout = null;
    connectToWhatsApp(session.key);
  }, delayMs);
}

/**
 * Initialize WhatsApp socket connection for a specific account using Supabase auth state
 * @param {string} accountKey - 'foods' | 'gym'
 */
async function connectToWhatsApp(accountKey = 'foods') {
  if (shuttingDown) return null;
  const session = getOrCreateSession(accountKey);

  // Coalesce concurrent connection attempts
  if (session.connectPromise) {
    return session.connectPromise;
  }

  session.connectPromise = (async () => {
    try {
      const supabaseClient = session.getSupabaseClient();
      if (!supabaseClient) {
        session.connectionStatus = 'disconnected';
        session.lastError = `Supabase client not configured for ${session.label}`;
        logger.warn({ account: session.key }, session.lastError);
        return null;
      }

      if (session.reconnectTimeout) {
        clearTimeout(session.reconnectTimeout);
        session.reconnectTimeout = null;
      }

      if (session.sock) {
        closeSocketCleanly(session.sock);
        session.sock = null;
      }

      session.connectionStatus = 'connecting';
      session.lastError = null;
      logger.info({ account: session.key, sessionId: session.sessionId }, `Initializing ${session.label} WhatsApp connection via Supabase Auth State...`);

      const { state, saveCreds, clearState } = await useSupabaseAuthState(
        session.sessionId,
        supabaseClient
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

      sock.ev.on('creds.update', (newCreds) => {
        saveCreds(newCreds).catch((err) => {
          logger.error({ err, account: session.key }, 'Failed to persist WhatsApp creds update');
        });
      });

      sock.ev.on('connection.update', async (update) => {
        // Ignore events from stale sockets replaced during reset/reconnect
        if (session.sock !== sock || shuttingDown) return;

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
          session.reconnectAttempts = 0;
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
              await session.clearAuthState().catch((err) => {
                logger.error({ err, account: session.key }, 'Failed to clear auth state on logout');
              });
            }
            session.currentQr = null;
            session.reconnectAttempts = 0;
            scheduleReconnect(session, 3000);
          } else if (isConflict) {
            logger.error({ account: session.key }, '⚠️ Conflict detected: Another instance of this bot is connected to WhatsApp.');
            scheduleReconnect(session, 15000);
          } else {
            scheduleReconnect(session, 5000);
          }
        }
      });

      return sock;
    } catch (err) {
      session.connectionStatus = 'disconnected';
      session.lastError = err.message || 'Error setting up WhatsApp connection';
      logger.error({ err, account: session.key }, 'Error setting up WhatsApp connection');
      scheduleReconnect(session, 10000);
      return null;
    } finally {
      session.connectPromise = null;
    }
  })();

  return session.connectPromise;
}

/**
 * Initialize all configured WhatsApp sessions (staggered to avoid CPU/network spikes on startup)
 */
async function connectAllWhatsApp() {
  const keys = Object.keys(ACCOUNTS).filter((k) => !!ACCOUNTS[k].getSupabaseClient());
  for (let i = 0; i < keys.length; i++) {
    await connectToWhatsApp(keys[i]);
    if (i < keys.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

/**
 * Gracefully close all active WhatsApp sockets and cancel reconnect timers.
 */
async function disconnectAllWhatsApp() {
  shuttingDown = true;
  for (const session of sessions.values()) {
    if (session.reconnectTimeout) {
      clearTimeout(session.reconnectTimeout);
      session.reconnectTimeout = null;
    }
    if (session.sock) {
      closeSocketCleanly(session.sock);
      session.sock = null;
    }
    session.connectionStatus = 'disconnected';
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
    const oldSock = session.sock;
    session.sock = null;
    try {
      oldSock.ev.removeAllListeners('connection.update');
      oldSock.ev.removeAllListeners('creds.update');
      if (logout && session.connectionStatus === 'connected') {
        await oldSock.logout().catch(() => {});
      }
      oldSock.end(undefined);
    } catch {
      // ignore
    }
  }

  session.currentQr = null;
  session.connectionStatus = 'disconnected';
  session.lastError = null;
  session.reconnectAttempts = 0;

  if (session.clearAuthState) {
    await session.clearAuthState().catch((err) => {
      logger.error({ err, account: session.key }, 'Failed to clear auth state during reset');
    });
  } else if (session.getSupabaseClient()) {
    const { clearState } = await useSupabaseAuthState(
      session.sessionId,
      session.getSupabaseClient()
    );
    await clearState();
  }

  if (reconnect && !shuttingDown) {
    session.reconnectTimeout = setTimeout(() => {
      session.reconnectTimeout = null;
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
    } else if (options.imagePath) {
      try {
        const imgBuf = await fs.promises.readFile(options.imagePath);
        payload = { image: imgBuf, caption: message };
      } catch (readErr) {
        logger.warn({ err: readErr, imagePath: options.imagePath, account: session.key }, 'Image file unavailable; falling back to text-only message');
      }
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
  disconnectAllWhatsApp,
  onAccountConnected,
  resetSession,
  sendMessage,
  getConnectionStatus,
  getAllConnectionStatuses,
  formatToWhatsAppJid,
};
