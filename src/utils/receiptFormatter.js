/**
 * Escape WhatsApp formatting characters in untrusted user-supplied strings
 * so names/items cannot inject bold/italic/strikethrough/monospace or extra lines.
 */
function sanitizeWhatsAppText(value, fallback = '') {
  if (value === null || value === undefined) return fallback;
  const str = String(value)
    .replace(/[\r\n]+/g, ' ')
    .replace(/[*_~`]/g, '')
    .trim();
  return str || fallback;
}

/**
 * Format currency in Indian Rupees format (₹)
 * @param {number|string} amount
 * @returns {string} e.g. "₹250.00"
 */
function formatCurrency(amount) {
  const parsed = typeof amount === 'number' ? amount : parseFloat(amount ?? 0);
  const num = Number.isFinite(parsed) ? parsed : 0;
  return `₹${num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Format Date string in Indian Standard Time (Asia/Kolkata)
 * @param {string|Date} dateInput
 * @returns {string} e.g. "11 Aug 2026, 01:15 pm"
 */
function formatDate(dateInput) {
  const raw = dateInput ? new Date(dateInput) : new Date();
  const date = Number.isNaN(raw.getTime()) ? new Date() : raw;
  return date.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

/**
 * Formats a clean WhatsApp order receipt message with Thank You greetings
 */
function formatSaleReceipt({
  buyerName,
  items = [],
  totalAmount = 0,
  paid = false,
  paymentMethod,
  soldAt,
  storeName = process.env.STORE_NAME || 'Pavsheer Foods',
}) {
  const safeStoreName = sanitizeWhatsAppText(storeName, 'Pavsheer Foods');
  const safeBuyerName = sanitizeWhatsAppText(buyerName, 'Valued Customer');
  const dateStr = formatDate(soldAt);
  const safePaymentMethod = paymentMethod ? sanitizeWhatsAppText(paymentMethod, '').toUpperCase() : '';
  const paymentStatusStr = paid
    ? (safePaymentMethod ? `Paid (${safePaymentMethod})` : 'Paid')
    : 'Unpaid / Credit';

  const itemsBuffer = [];
  if (Array.isArray(items) && items.length > 0) {
    items.forEach((item, index) => {
      if (!item || typeof item !== 'object') return;

      let name = item.item_name ?? item.itemName ?? item.name ?? item.displayTitle ?? item.title;

      if (!name && item.spiceName) {
        const weightGrams = Number(item.weightGrams);
        const weightStr = Number.isFinite(weightGrams) && weightGrams > 0
          ? (weightGrams >= 1000 ? `${weightGrams / 1000}kg` : `${weightGrams}g`)
          : '';
        name = weightStr ? `${item.spiceName} (${weightStr})` : item.spiceName;
      }

      const safeItemName = sanitizeWhatsAppText(name, `Item ${index + 1}`);
      const qtyRaw = Number(item.qty ?? item.quantity ?? 1);
      const qty = Number.isFinite(qtyRaw) && qtyRaw > 0 ? qtyRaw : 1;
      const unitPriceRaw = Number(item.unit_price ?? item.unitPrice ?? item.price ?? 0);
      const unitPrice = Number.isFinite(unitPriceRaw) ? unitPriceRaw : 0;
      const itemTotalRaw = Number(item.total_price ?? item.totalPrice ?? (unitPrice ? unitPrice * qty : 0));
      const itemTotal = Number.isFinite(itemTotalRaw) ? itemTotalRaw : 0;

      const pricePart = itemTotal > 0 ? ` - ${formatCurrency(itemTotal)}` : '';
      itemsBuffer.push(`  • *${safeItemName}* x ${qty}${pricePart}`);
    });
  }

  if (itemsBuffer.length === 0) {
    itemsBuffer.push('  • General Purchase');
  }

  return `
✨ *Thank You for Shopping with ${safeStoreName}!* 🙏

Dear *${safeBuyerName}*,
We have received your purchase details:

🛒 *Products Bought:*
${itemsBuffer.join('\n')}

💰 *Total Amount:* ${formatCurrency(totalAmount)}
💳 *Payment Status:* ${paymentStatusStr}
📅 *Date:* ${dateStr}

We truly appreciate your business and hope you enjoy our products! 🌶️❤️

Warm Regards,
*${safeStoreName}*
`.trim();
}

module.exports = {
  formatSaleReceipt,
  formatCurrency,
  formatDate,
  sanitizeWhatsAppText,
};
