const { supabase } = require('../supabase/client');
const { processOrderSaleNotification } = require('../services/saleNotificationService');
const logger = require('../config/logger');

let realtimeChannel = null;

/**
 * Initialize Supabase Realtime Listener on `orders` table INSERT events
 */
function initOrderRealtimeListener() {
  const enabled = process.env.ENABLE_REALTIME_LISTENER !== 'false';
  if (!enabled) {
    logger.info('Supabase Realtime order listener is disabled by configuration.');
    return;
  }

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
          logger.info('✅ Subscribed to Supabase Realtime `orders` INSERT channel');
        } else if (status === 'CHANNEL_ERROR') {
          logger.error({ err }, 'Error in Supabase Realtime `orders` channel subscription');
        } else if (status === 'TIMED_OUT') {
          logger.warn('Supabase Realtime `orders` subscription timed out. Retrying...');
        }
      });

    return realtimeChannel;
  } catch (err) {
    logger.error({ err }, 'Failed to initialize Supabase Realtime listener');
  }
}

module.exports = {
  initOrderRealtimeListener,
};
