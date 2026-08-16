const { supabase } = require('../supabase/client');
const { formatSaleReceipt } = require('../utils/receiptFormatter');
const { enqueueMessage } = require('../whatsapp/sendQueue');
const logger = require('../config/logger');

/**
 * Log WhatsApp receipt delivery attempt into Supabase DB
 */
async function logSaleWhatsAppAttempt({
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
    const { error } = await supabase
      .from('sale_whatsapp_log')
      .insert({
        order_id: orderId || null,
        buyer_id: buyerId || null,
        phone_number: phoneNumber,
        buyer_name: buyerName || null,
        total_amount: totalAmount || 0,
        items_summary: itemsSummary || '',
        whatsapp_message_id: whatsappMessageId || null,
        status,
        error_message: errorMessage || null,
        sent_at: new Date().toISOString(),
      });

    if (error) {
      logger.error({ error, orderId }, 'Failed to insert into sale_whatsapp_log');
    }
  } catch (err) {
    logger.error({ err, orderId }, 'Exception logging sale WhatsApp attempt to Supabase');
  }
}

/**
 * Process order notification and enqueue WhatsApp receipt
 * 
 * @param {Object} rawOrder - Raw order record from Supabase or API payload
 * @returns {Promise<{ success: boolean, enqueued: boolean, reason?: string }>}
 */
async function processOrderSaleNotification(rawOrder) {
  if (!rawOrder || (!rawOrder.id && !rawOrder.buyer_id && !rawOrder.items)) {
    logger.error({ rawOrder }, 'Invalid order payload received for WhatsApp receipt');
    return { success: false, enqueued: false, reason: 'Invalid order payload' };
  }

  const orderId = rawOrder.id;

  // 1. Deduplication check: verify if receipt was already sent for this order_id
  if (orderId) {
    const { data: existingLog } = await supabase
      .from('sale_whatsapp_log')
      .select('id, status')
      .eq('order_id', orderId)
      .eq('status', 'sent')
      .single();

    if (existingLog) {
      logger.info({ orderId }, 'WhatsApp receipt already sent for this order. Skipping duplicate delivery.');
      return { success: true, enqueued: false, reason: 'Receipt already sent previously.' };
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
        .single();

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
    } catch (e) {
      items = [];
    }
  }

  const totalAmount = rawOrder.amount || rawOrder.totalAmount || 0;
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
    ? items.map((i) => `${i.item_name || i.itemName || i.name || 'Item'} (x${i.qty ?? i.quantity ?? 1})`).join(', ')
    : '';

  // 5. Enqueue message delivery
  const result = await enqueueMessage({
    orderId,
    phoneNumber: String(phoneNumber),
    buyerName: buyerName || 'Customer',
    message: messageText,
    onSuccess: async (sendResult) => {
      await logSaleWhatsAppAttempt({
        orderId,
        buyerId,
        phoneNumber: String(phoneNumber),
        buyerName,
        totalAmount,
        itemsSummary,
        whatsappMessageId: sendResult.messageId,
        status: 'sent',
      });
    },
    onError: async (sendResult) => {
      await logSaleWhatsAppAttempt({
        orderId,
        buyerId,
        phoneNumber: String(phoneNumber),
        buyerName,
        totalAmount,
        itemsSummary,
        status: 'failed',
        errorMessage: sendResult.error,
      });
    },
  });

  return {
    success: result.enqueued,
    enqueued: result.enqueued,
    reason: result.reason,
  };
}

module.exports = {
  processOrderSaleNotification,
  logSaleWhatsAppAttempt,
};
