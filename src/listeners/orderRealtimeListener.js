const { supabase } = require('../supabase/client');
const { processOrderSaleNotification } = require('../services/saleNotificationService');
const logger = require('../config/logger');

let realtimeChannel = null;
let retryTimeout = null;
let retryAttempts = 0;
let stopped = false;

function scheduleResubscribe() {
  if (stopped || retryTimeout) return;
  const delayMs = Math.min(5000 * Math.pow(2, retryAttempts), 60000);
  retryAttempts = Math.min(retryAttempts + 1, 5);
  logger.warn({ delayMs, retryAttempts }, 'Scheduling Supabase Realtime `orders` resubscribe...');
  retryTimeout = setTimeout(async () => {
    retryTimeout = null;
    if (stopped) return;
    await stopOrderRealtimeListener({ keepStoppedFalse: true });
    initOrderRealtimeListener();
  }, delayMs);
}

/**
 * Initialize Supabase Realtime Listener on `orders` table INSERT events
 */
function initOrderRealtimeListener() {
  const enabled = process.env.ENABLE_REALTIME_LISTENER !== 'false';
  if (!enabled) {
    logger.info('Supabase Realtime order listener is disabled by configuration.');
    return null;
  }

  if (!supabase) {
    logger.error('Cannot initialize Supabase Realtime listener: supabase client is not configured.');
    return null;
  }

  stopped = false;
  logger.info('📡 Initializing Supabase Realtime listener on `orders` table INSERT events...');

  try {
    realtimeChannel = supabase
      .channel('public:orders:insert')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'orders' },
        async (payload) => {
          logger.info({ orderId: payload.new?.id, event: payload.eventType }, '⚡ New sale detected via Supabase Realtime!');
          try {
            await processOrderSaleNotification(payload.new);
          } catch (err) {
            logger.error({ err, payload: payload.new }, 'Failed to process realtime sale notification');
          }
        }
      )
      .subscribe((status, err) => {
        if (status === 'SUBSCRIBED') {
          retryAttempts = 0;
          logger.info('✅ Subscribed to Supabase Realtime `orders` INSERT channel');
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          logger.error({ err, status }, 'Supabase Realtime `orders` channel disconnected/errored');
          scheduleResubscribe();
        }
      });

    return realtimeChannel;
  } catch (err) {
    logger.error({ err }, 'Failed to initialize Supabase Realtime listener');
    scheduleResubscribe();
    return null;
  }
}

async function stopOrderRealtimeListener({ keepStoppedFalse = false } = {}) {
  if (!keepStoppedFalse) {
    stopped = true;
  }
  if (retryTimeout) {
    clearTimeout(retryTimeout);
    retryTimeout = null;
  }
  if (realtimeChannel && supabase) {
    const ch = realtimeChannel;
    realtimeChannel = null;
    try {
      await supabase.removeChannel(ch);
    } catch (err) {
      logger.warn({ err }, 'Error removing Supabase Realtime channel');
    }
  }
}

module.exports = {
  initOrderRealtimeListener,
  stopOrderRealtimeListener,
};
