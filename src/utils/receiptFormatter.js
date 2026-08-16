/**
 * Format currency in Indian Rupees format (₹)
 * @param {number} amount 
 * @returns {string} e.g. "₹250.00"
 */
function formatCurrency(amount) {
  const num = typeof amount === 'number' ? amount : parseFloat(amount || 0);
  return `₹${num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Format Date string
 * @param {string|Date} dateInput 
 * @returns {string} e.g. "11 Aug 2026, 01:15 PM"
 */
function formatDate(dateInput) {
  const date = dateInput ? new Date(dateInput) : new Date();
  return date.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

/**
 * Formats a clean, beautiful WhatsApp order receipt message with Thank You greetings
 * 
 * @param {Object} params
 * @param {string} params.buyerName - Name of the buyer
 * @param {Array<Object>} params.items - List of order line items
 * @param {number} params.totalAmount - Total order amount
 * @param {boolean} [params.paid=false] - Whether order is paid
 * @param {string} [params.paymentMethod] - Payment method (cash, upi, card, etc.)
 * @param {string|Date} [params.soldAt] - Date/time of purchase
 * @param {string} [params.storeName] - Store brand name
 * @returns {string} Formatted WhatsApp message string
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
  const dateStr = formatDate(soldAt);
  const paymentStatusStr = paid
    ? (paymentMethod ? `Paid (${paymentMethod.toUpperCase()})` : 'Paid')
    : 'Unpaid / Credit';

  const itemsBuffer = [];
  if (Array.isArray(items) && items.length > 0) {
    items.forEach((item, index) => {
      let name = item.item_name || item.itemName || item.name || item.displayTitle || item.title;
      
      // If name is missing but variant/spice info exists
      if (!name && item.spiceName) {
        const weightStr = item.weightGrams
          ? (item.weightGrams >= 1000 ? `${(item.weightGrams / 1000)}kg` : `${item.weightGrams}g`)
          : '';
        name = weightStr ? `${item.spiceName} (${weightStr})` : item.spiceName;
      }
      
      if (!name || !name.trim()) {
        name = `Item ${index + 1}`;
      }

      const qty = item.qty ?? item.quantity ?? 1;
      const unitPrice = item.unit_price ?? item.unitPrice ?? item.price ?? 0;
      const itemTotal = item.total_price ?? item.totalPrice ?? (unitPrice ? unitPrice * qty : 0);

      const pricePart = itemTotal > 0 ? ` - ${formatCurrency(itemTotal)}` : '';
      itemsBuffer.push(`  • *${name.trim()}* x ${qty}${pricePart}`);
    });
  } else {
    itemsBuffer.push('  • General Purchase');
  }

  const message = `
✨ *Thank You for Shopping with ${storeName}!* 🙏

Dear *${(buyerName || 'Valued Customer').trim()}*,
We have received your purchase details:

🛒 *Products Bought:*
${itemsBuffer.join('\n')}

💰 *Total Amount:* ${formatCurrency(totalAmount)}
💳 *Payment Status:* ${paymentStatusStr}
📅 *Date:* ${dateStr}

We truly appreciate your business and hope you enjoy our products! 🌶️❤️

Warm Regards,
*${storeName}*
`.trim();

  return message;
}

module.exports = {
  formatSaleReceipt,
  formatCurrency,
  formatDate,
};
