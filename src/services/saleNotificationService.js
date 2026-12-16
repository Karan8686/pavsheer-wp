const { supabase } = require('../supabase/client');
const { formatSaleReceipt } = require('../utils/receiptFormatter');
const { enqueueMessage } = require('../whatsapp/sendQueue');
const logger = require('../config/logger');

// Local in-flight lock to prevent duplicate enqueueing for the same orderId
const inFlightOrderIds = new Set();

/**
 * Insert initial WhatsApp receipt log row (e.g. 'queued' or 'failed')
 * Returns { data, error } so callers can detect 23505 unique-index conflicts.
 */
async function insertSaleWhatsAppLog({
  orderId,
  buyerId,
  phoneNumber,
  buyerName,
  totalAmount,
  itemsSummary,
  whatsappMessageId,
  status,
  errorMessage,
}) {
  try {
    const { data, error } = await supabase
      .from('sale_whatsapp_log')
      .insert({
        order_id: orderId || null,
        buyer_id: buyerId || null,
        phone_number: phoneNumber,
        buyer_name: buyerName || null,
        total_amount: totalAmount ?? 0,
        items_summary: itemsSummary || '',
        whatsapp_message_id: whatsappMessageId || null,
        status,
        error_message: errorMessage || null,
        sent_at: new Date().toISOString(),
      })
      .select('id')
      .maybeSingle();

    if (error && error.code !== '23505') {
      logger.error({ error, orderId }, 'Failed to insert into sale_whatsapp_log');
    }
    return { data, error };
  } catch (err) {
    logger.error({ err, orderId }, 'Exception inserting into sale_whatsapp_log');
    return { data: null, error: err };
  }
}

async function updateSaleWhatsAppLog(logId, { status, whatsappMessageId, errorMessage }) {
  if (!logId || !supabase) return;
  try {
    const patch = {
      status,
      error_message: errorMessage ?? null,
    };
    if (whatsappMessageId) {
      patch.whatsapp_message_id = whatsappMessageId;
    }
    if (status === 'sent') {
      patch.sent_at = new Date().toISOString();
    }
    const { error } = await supabase
      .from('sale_whatsapp_log')
      .update(patch)
      .eq('id', logId);

    if (error) {
      logger.error({ error, logId }, 'Failed to update sale_whatsapp_log row');
    }
  } catch (err) {
    logger.error({ err, logId }, 'Exception updating sale_whatsapp_log row');
  }
}

/**
 * Process order notification and enqueue WhatsApp receipt
 *
 * @param {Object} rawOrder - Raw order record from Supabase or API payload
 * @returns {Promise<{ success: boolean, enqueued: boolean, reason?: string }>}
 */
async function processOrderSaleNotification(rawOrder) {
  if (!rawOrder || typeof rawOrder !== 'object' || (!rawOrder.id && !rawOrder.buyer_id && !rawOrder.items)) {
    logger.error({ rawOrder }, 'Invalid order payload received for WhatsApp receipt');
    return { success: false, enqueued: false, reason: 'Invalid order payload' };
  }

  const orderId = rawOrder.id || rawOrder.orderId || null;

  if (orderId) {
    if (inFlightOrderIds.has(orderId)) {
      logger.info({ orderId }, 'Order notification already in flight. Skipping duplicate.');
      return { success: true, enqueued: false, reason: 'Receipt already queued or in progress.' };
    }
    inFlightOrderIds.add(orderId);
  }

  try {
    // 1. Deduplication check: verify if receipt was already sent or queued for this order_id
    if (orderId) {
      const { data: existingLog, error: dedupErr } = await supabase
        .from('sale_whatsapp_log')
        .select('id, status')
        .eq('order_id', orderId)
        .in('status', ['sent', 'queued'])
        .limit(1)
        .maybeSingle();

      if (dedupErr) {
        logger.error({ error: dedupErr, orderId }, 'Error checking sale_whatsapp_log for duplicates; aborting to prevent duplicate send');
        return { success: false, enqueued: false, reason: 'Failed to verify deduplication state.' };
      }

      if (existingLog) {
        logger.info({ orderId, status: existingLog.status }, 'WhatsApp receipt already sent or queued for this order. Skipping duplicate delivery.');
        return { success: true, enqueued: false, reason: `Receipt already ${existingLog.status} previously.` };
      }
    }

    let buyerName = rawOrder.buyer_name || rawOrder.buyerName;
    let phoneNumber = rawOrder.phone || rawOrder.phone_number || rawOrder.phoneNumber;
    const buyerId = rawOrder.buyer_id || rawOrder.buyerId;

    // 2. Fetch buyer info from Supabase buyers table if missing
    if (buyerId && (!phoneNumber || !buyerName)) {
      try {
        const { data: buyer, error } = await supabase
          .from('buyers')
          .select('name, phone')
          .eq('id', buyerId)
          .maybeSingle();

        if (!error && buyer) {
          buyerName = buyerName || buyer.name;
          phoneNumber = phoneNumber || buyer.phone;
        }
      } catch (err) {
        logger.error({ err, buyerId }, 'Failed to fetch buyer details from database');
      }
    }

    if (!phoneNumber) {
      logger.error({ orderId, buyerId }, 'Cannot send WhatsApp receipt: Buyer phone number is missing');
      return { success: false, enqueued: false, reason: 'Buyer phone number is missing' };
    }

    // 3. Parse items
    let items = rawOrder.items || [];
    if (typeof items === 'string') {
      try {
        items = JSON.parse(items);
      } catch {
        items = [];
      }
    }

    const totalAmount = rawOrder.amount ?? rawOrder.total_amount ?? rawOrder.totalAmount ?? 0;
    const paid = rawOrder.paid ?? false;
    const paymentMethod = rawOrder.payment_method || rawOrder.paymentMethod;
    const soldAt = rawOrder.sold_at || rawOrder.soldAt || new Date();

    // 4. Format WhatsApp receipt text
    const messageText = formatSaleReceipt({
      buyerName,
      items,
      totalAmount,
      paid,
      paymentMethod,
      soldAt,
    });

    const itemsSummary = Array.isArray(items)
      ? items.map((i) => `${i?.item_name || i?.itemName || i?.name || 'Item'} (x${i?.qty ?? i?.quantity ?? 1})`).join(', ')
      : '';

    // 5. Claim orderId in DB ('queued') before enqueueing to prevent TOCTOU races
    let logId = null;
    if (orderId) {
      const { data: insertedRow, error: insertErr } = await insertSaleWhatsAppLog({
        orderId,
        buyerId,
        phoneNumber: String(phoneNumber),
        buyerName,
        totalAmount,
        itemsSummary,
        status: 'queued',
      });

      if (insertErr?.code === '23505') {
        logger.info({ orderId }, 'Concurrent duplicate receipt blocked by DB unique index.');
        return { success: true, enqueued: false, reason: 'Receipt already queued or sent.' };
      }
      logId = insertedRow?.id || null;
    }

    // 6. Enqueue message delivery
    const result = await enqueueMessage({
      orderId,
      phoneNumber: String(phoneNumber),
      buyerName: buyerName || 'Customer',
      message: messageText,
      onSuccess: async (sendResult) => {
        if (logId) {
          await updateSaleWhatsAppLog(logId, {
            status: 'sent',
            whatsappMessageId: sendResult.messageId,
          });
        } else {
          await insertSaleWhatsAppLog({
            orderId,
            buyerId,
            phoneNumber: String(phoneNumber),
            buyerName,
            totalAmount,
            itemsSummary,
            whatsappMessageId: sendResult.messageId,
            status: 'sent',
          });
        }
      },
      onError: async (sendResult) => {
        if (logId) {
          await updateSaleWhatsAppLog(logId, {
            status: 'failed',
            errorMessage: sendResult.error,
          });
        } else {
          await insertSaleWhatsAppLog({
            orderId,
            buyerId,
            phoneNumber: String(phoneNumber),
            buyerName,
            totalAmount,
            itemsSummary,
            status: 'failed',
            errorMessage: sendResult.error,
          });
        }
      },
    });

    if (!result.enqueued && logId) {
      await updateSaleWhatsAppLog(logId, {
        status: 'failed',
        errorMessage: result.reason || 'Failed to enqueue message',
      });
    }

    return {
      success: result.enqueued,
      enqueued: result.enqueued,
      reason: result.reason,
    };
  } finally {
    if (orderId) {
      inFlightOrderIds.delete(orderId);
    }
  }
}

module.exports = {
  processOrderSaleNotification,
  logSaleWhatsAppAttempt: insertSaleWhatsAppLog,
};
