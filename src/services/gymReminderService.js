const fs = require('fs');
const path = require('path');
const { gymSupabase, gymSupabaseUrl, gymSupabaseKey } = require('../supabase/client');
const { sendMessage, getConnectionStatus } = require('../whatsapp/connection');
const { formatCurrency } = require('../utils/receiptFormatter');
const logger = require('../config/logger');

let cachedLogColumns = null;
let isBatchRunning = false;
let lastCronRunDateIst = null;
let cronInterval = null;

const bulkJobState = {
  running: false,
  total: 0,
  processed: 0,
  sent: 0,
  failed: 0,
  skipped: 0,
  currentMemberName: null,
  startedAt: null,
  finishedAt: null,
  error: null,
};

function getBulkStatus() {
  return { ...bulkJobState };
}

/**
 * Resolve payment_qr.jpg from local disk or env URL
 * @returns {{ imagePath?: string, imageUrl?: string }}
 */
function getPaymentQrMedia() {
  const candidates = [
    process.env.GYM_PAYMENT_QR_PATH,
    path.resolve(process.cwd(), 'assets', 'payment_qr.jpg'),
    path.resolve(process.cwd(), 'payment_qr.jpg'),
  ].filter(Boolean);

  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      return { imagePath: filePath };
    }
  }

  if (process.env.GYM_PAYMENT_QR_URL) {
    return { imageUrl: process.env.GYM_PAYMENT_QR_URL };
  }

  return {};
}

/**
 * Format a date in Indian Standard Time as M/d/yyyy (matching Flutter SharingUtils)
 */
function formatGymDate(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  const valid = Number.isNaN(d.getTime()) ? new Date() : d;
  return valid.toLocaleDateString('en-US', {
    timeZone: 'Asia/Kolkata',
    month: 'numeric',
    day: 'numeric',
    year: 'numeric',
  });
}

/**
 * Get YYYY-MM-DD string in IST
 */
function getIstDateString(date = new Date()) {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/**
 * Normalize a date input to IST YYYY-MM-DD string
 */
function toIstDueKey(dateInput) {
  if (!dateInput) return getIstDateString(new Date());
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateInput))) return String(dateInput);
  const d = new Date(dateInput);
  return Number.isNaN(d.getTime()) ? getIstDateString(new Date()) : getIstDateString(d);
}

/**
 * Format Gym membership due / payment message (matches Flutter SharingUtils.buildReminderMessage)
 */
function formatGymReminderMessage(member = {}) {
  const gymName = process.env.GYM_NAME || 'LIONS GYM';
  const name = (member.name || 'Member').trim();
  const dueStr = formatGymDate(member.due_date);

  return [
    `Hi *${name}*,`,
    `This is reminder that your Gym Membership Fee Is Due On, ${dueStr}`,
    'Please Make your Payment online using the QR code or at the front desk to avoid any Interruption',
    'In your Membership ',
    '',
    'In Case you have already paid the fee than please Inform To the Front desk  ',
    'or If you are not coming to the gym than reply on this message ',
    '',
    'Thank You ',
    gymName,
  ].join('\n');
}

/**
 * Inspect exact column names of `due_reminder_log` via Supabase PostgREST OpenAPI spec
 * so we never assume column names blindly.
 */
async function getDueReminderLogColumns() {
  if (cachedLogColumns) return cachedLogColumns;

  const fallback = {
    all: new Set(['id', 'member_id', 'due_date', 'phone_no', 'status', 'error_message', 'sent_at']),
    memberId: 'member_id',
    dueDate: 'due_date',
    phone: 'phone_no',
    memberName: null,
    status: 'status',
    error: 'error_message',
    messageId: null,
    sentAt: 'sent_at',
  };

  if (!gymSupabaseUrl || !gymSupabaseKey) {
    return fallback;
  }

  try {
    const res = await fetch(`${gymSupabaseUrl.replace(/\/$/, '')}/rest/v1/`, {
      headers: {
        apikey: gymSupabaseKey,
        Authorization: `Bearer ${gymSupabaseKey}`,
      },
    });

    if (!res.ok) {
      logger.warn({ status: res.status }, 'Could not fetch PostgREST OpenAPI spec for due_reminder_log; using fallback columns');
      return fallback;
    }

    const spec = await res.json();
    const props = spec?.definitions?.due_reminder_log?.properties || spec?.components?.schemas?.due_reminder_log?.properties;
    if (!props) {
      logger.warn('due_reminder_log definition not found in OpenAPI spec; using fallback columns');
      return fallback;
    }

    const cols = new Set(Object.keys(props));
    const pick = (candidates) => candidates.find((c) => cols.has(c)) || null;

    cachedLogColumns = {
      all: cols,
      memberId: pick(['member_id', 'memberId']),
      dueDate: pick(['due_date', 'dueDate', 'reminder_date']),
      phone: pick(['phone_no', 'phone_number', 'phone']),
      memberName: pick(['member_name', 'name']),
      status: pick(['status']),
      error: pick(['error_message', 'error', 'reason']),
      messageId: pick(['whatsapp_message_id', 'message_id']),
      sentAt: pick(['sent_at', 'created_at', 'updated_at']),
    };

    logger.info({ detectedColumns: Array.from(cols) }, 'Verified due_reminder_log schema from Supabase');
    return cachedLogColumns;
  } catch (err) {
    logger.warn({ err }, 'Exception inspecting due_reminder_log schema; using fallback columns');
    return fallback;
  }
}

/**
 * Insert a log row into `due_reminder_log` using only verified columns
 */
async function logDueReminderAttempt({ memberId, dueDate, phone, memberName, status, errorMessage, messageId }) {
  try {
    const cols = await getDueReminderLogColumns();
    const row = {};

    if (cols.memberId && memberId) row[cols.memberId] = memberId;
    if (cols.dueDate && dueDate) row[cols.dueDate] = dueDate;
    if (cols.phone && phone) row[cols.phone] = phone;
    if (cols.memberName && memberName) row[cols.memberName] = memberName;
    if (cols.status && status) row[cols.status] = status;
    if (cols.error && errorMessage) row[cols.error] = errorMessage;
    if (cols.messageId && messageId) row[cols.messageId] = messageId;
    if (cols.sentAt) row[cols.sentAt] = new Date().toISOString();

    if (Object.keys(row).length === 0) return;

    const { error } = await gymSupabase.from('due_reminder_log').insert(row);
    if (error) {
      logger.error({ error, memberId }, 'Failed to insert into due_reminder_log');
    }
  } catch (err) {
    logger.error({ err, memberId }, 'Exception inserting into due_reminder_log');
  }
}

/**
 * Fetch recent reminder logs from `due_reminder_log`
 */
async function getReminderLogs(limit = 50) {
  const cols = await getDueReminderLogColumns();
  const orderCol = cols.sentAt || 'id';

  const { data, error } = await gymSupabase
    .from('due_reminder_log')
    .select('*')
    .order(orderCol, { ascending: false })
    .limit(limit);

  if (error) {
    throw new Error(`Failed to fetch due_reminder_log: ${error.message}`);
  }

  return data || [];
}

/**
 * Send an immediate single Gym message (with payment_qr.jpg attached if available)
 */
async function sendGymSingleMessage({ phone, memberId, message, attachQr = true }) {
  let targetPhone = phone;
  let member = null;

  if (memberId) {
    const { data, error } = await gymSupabase
      .from('members')
      .select('id, sr_no, name, phone_no, membership_fees, start_date, due_date, payment_date')
      .eq('id', memberId)
      .single();

    if (error || !data) {
      return { success: false, error: `Member not found (${memberId})` };
    }
    member = data;
    targetPhone = targetPhone || member.phone_no;
  }

  if (!targetPhone) {
    return { success: false, error: 'Missing phone number (or member has no phone_no)' };
  }

  const finalMessage = (message && message.trim()) || (member ? formatGymReminderMessage(member) : null);
  if (!finalMessage) {
    return { success: false, error: 'Missing message text' };
  }

  const qrMedia = attachQr ? getPaymentQrMedia() : {};
  if (attachQr && !qrMedia.imagePath && !qrMedia.imageUrl) {
    logger.warn('payment_qr.jpg not found on disk and GYM_PAYMENT_QR_URL not set; sending text-only message');
  }

  const result = await sendMessage(String(targetPhone), finalMessage, 'gym', qrMedia);

  if (result.success && member?.id && member?.due_date) {
    const dueKey = toIstDueKey(member.due_date);
    await logDueReminderAttempt({
      memberId: member.id,
      dueDate: dueKey,
      phone: String(targetPhone),
      memberName: member.name,
      status: 'sent',
      messageId: result.messageId,
    });
  }

  return {
    ...result,
    phone: String(targetPhone),
    memberId: member?.id || memberId || null,
    attachedQr: !!(qrMedia.imagePath || qrMedia.imageUrl),
  };
}

/**
 * Build a Set of "memberId::dueKey" keys for already-sent reminders
 */
async function getAlreadySentKeys(candidateIds) {
  const alreadySentKeys = new Set();
  if (!candidateIds || candidateIds.length === 0) return alreadySentKeys;

  const cols = await getDueReminderLogColumns();
  if (!cols.memberId) return alreadySentKeys;

  const { data: existingLogs } = await gymSupabase
    .from('due_reminder_log')
    .select('*')
    .in(cols.memberId, candidateIds);

  for (const log of existingLogs || []) {
    const logStatus = cols.status ? log[cols.status] : 'sent';
    if (logStatus && logStatus !== 'sent') continue;
    const mId = log[cols.memberId];
    const rawDue = cols.dueDate ? log[cols.dueDate] : null;
    const dDate = !rawDue ? '' : toIstDueKey(rawDue);
    alreadySentKeys.add(`${mId}::${dDate}`);
  }

  return alreadySentKeys;
}

/**
 * Run due-date reminder batch for expiring/due members
 */
async function runDueReminderBatch({ trigger = 'manual' } = {}) {
  if (isBatchRunning) {
    return { success: false, skipped: true, reason: 'Reminder batch is already running' };
  }

  const conn = getConnectionStatus('gym');
  if (conn.status !== 'connected') {
    return { success: false, error: `Gym WhatsApp is not connected (status: ${conn.status})` };
  }

  isBatchRunning = true;
  const startedAt = new Date().toISOString();

  try {
    const upcomingDays = parseInt(process.env.GYM_REMINDER_UPCOMING_DAYS || '7', 10);
    const overdueDays = parseInt(process.env.GYM_REMINDER_OVERDUE_DAYS || '7', 10);
    const minDelayMs = parseInt(process.env.GYM_REMINDER_MIN_DELAY_MS || '15000', 10);
    const maxDelayMs = parseInt(process.env.GYM_REMINDER_MAX_DELAY_MS || '45000', 10);

    const now = new Date();
    const minDue = new Date(now.getTime() - overdueDays * 86400000).toISOString();
    const maxDue = new Date(now.getTime() + upcomingDays * 86400000).toISOString();

    const { data: members, error: membersErr } = await gymSupabase
      .from('members')
      .select('id, sr_no, name, phone_no, membership_fees, start_date, due_date, payment_date')
      .not('due_date', 'is', null)
      .gte('due_date', minDue)
      .lte('due_date', maxDue)
      .order('due_date', { ascending: true });

    if (membersErr) {
      throw new Error(`Failed to query members: ${membersErr.message}`);
    }

    const candidates = (members || []).filter((m) => m.phone_no && String(m.phone_no).trim() !== '');
    if (candidates.length === 0) {
      return {
        success: true,
        trigger,
        startedAt,
        finishedAt: new Date().toISOString(),
        totalCandidates: 0,
        sent: 0,
        skippedAlreadyLogged: 0,
        failed: 0,
      };
    }

    // Check due_reminder_log to skip anyone already sent for that due_date
    const alreadySentKeys = await getAlreadySentKeys(candidates.map((c) => c.id));

    const qrMedia = getPaymentQrMedia();
    let sentCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    for (let i = 0; i < candidates.length; i++) {
      const member = candidates[i];
      const dueKey = toIstDueKey(member.due_date);

      if (alreadySentKeys.has(`${member.id}::${dueKey}`) || alreadySentKeys.has(`${member.id}::`)) {
        skippedCount++;
        continue;
      }

      const text = formatGymReminderMessage(member);
      const sendRes = await sendMessage(String(member.phone_no), text, 'gym', qrMedia);

      if (sendRes.success) {
        sentCount++;
        await logDueReminderAttempt({
          memberId: member.id,
          dueDate: dueKey,
          phone: String(member.phone_no),
          memberName: member.name,
          status: 'sent',
          messageId: sendRes.messageId,
        });
      } else {
        failedCount++;
        await logDueReminderAttempt({
          memberId: member.id,
          dueDate: dueKey,
          phone: String(member.phone_no),
          memberName: member.name,
          status: 'failed',
          errorMessage: sendRes.error,
        });
      }

      // Randomized delay between sends to avoid WhatsApp bans
      if (i < candidates.length - 1) {
        const delay = Math.floor(Math.random() * (maxDelayMs - minDelayMs + 1)) + minDelayMs;
        logger.debug({ delay, memberId: member.id }, 'Waiting before next gym due-date reminder...');
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    return {
      success: true,
      trigger,
      startedAt,
      finishedAt: new Date().toISOString(),
      totalCandidates: candidates.length,
      sent: sentCount,
      skippedAlreadyLogged: skippedCount,
      failed: failedCount,
    };
  } finally {
    isBatchRunning = false;
  }
}

/**
 * Send bulk WhatsApp reminder messages to a specific list of memberIds sequentially
 */
async function runBulkExpiredMessages({ memberIds = [] } = {}) {
  if (bulkJobState.running) {
    return { success: false, alreadyRunning: true, status: getBulkStatus() };
  }

  const conn = getConnectionStatus('gym');
  if (conn.status !== 'connected') {
    return { success: false, error: `Gym WhatsApp is not connected (status: ${conn.status})` };
  }

  if (!Array.isArray(memberIds) || memberIds.length === 0) {
    return { success: false, error: 'memberIds must be a non-empty array' };
  }

  Object.assign(bulkJobState, {
    running: true,
    total: memberIds.length,
    processed: 0,
    sent: 0,
    failed: 0,
    skipped: 0,
    currentMemberName: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  });

  try {
    const minDelayMs = parseInt(process.env.GYM_REMINDER_MIN_DELAY_MS || '15000', 10);
    const maxDelayMs = parseInt(process.env.GYM_REMINDER_MAX_DELAY_MS || '45000', 10);

    const { data: members, error: membersErr } = await gymSupabase
      .from('members')
      .select('id, sr_no, name, phone_no, membership_fees, start_date, due_date, payment_date')
      .in('id', memberIds);

    if (membersErr) {
      throw new Error(`Failed to query members: ${membersErr.message}`);
    }

    const candidates = (members || []).filter((m) => m.phone_no && String(m.phone_no).trim() !== '');
    bulkJobState.total = candidates.length;

    if (candidates.length === 0) {
      return { success: true, status: getBulkStatus() };
    }

    const alreadySentKeys = await getAlreadySentKeys(candidates.map((c) => c.id));
    const qrMedia = getPaymentQrMedia();

    for (let i = 0; i < candidates.length; i++) {
      const member = candidates[i];
      const dueKey = toIstDueKey(member.due_date);

      if (alreadySentKeys.has(`${member.id}::${dueKey}`) || alreadySentKeys.has(`${member.id}::`)) {
        bulkJobState.skipped++;
        bulkJobState.processed++;
        continue;
      }

      bulkJobState.currentMemberName = member.name || String(member.phone_no);
      const text = formatGymReminderMessage(member);
      const sendRes = await sendMessage(String(member.phone_no), text, 'gym', qrMedia);

      if (sendRes.success) {
        bulkJobState.sent++;
        await logDueReminderAttempt({
          memberId: member.id,
          dueDate: dueKey,
          phone: String(member.phone_no),
          memberName: member.name,
          status: 'sent',
          messageId: sendRes.messageId,
        });
      } else {
        bulkJobState.failed++;
        await logDueReminderAttempt({
          memberId: member.id,
          dueDate: dueKey,
          phone: String(member.phone_no),
          memberName: member.name,
          status: 'failed',
          errorMessage: sendRes.error,
        });
      }

      bulkJobState.processed++;

      if (i < candidates.length - 1) {
        const delay = Math.floor(Math.random() * (maxDelayMs - minDelayMs + 1)) + minDelayMs;
        logger.debug({ delay, memberId: member.id }, 'Waiting before next bulk gym message...');
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    return { success: true, status: getBulkStatus() };
  } catch (err) {
    bulkJobState.error = err.message;
    logger.error({ err }, 'Bulk expired messages job failed');
    return { success: false, error: err.message, status: getBulkStatus() };
  } finally {
    bulkJobState.running = false;
    bulkJobState.currentMemberName = null;
    bulkJobState.finishedAt = new Date().toISOString();
  }
}

/**
 * Delete 'sent' rows from due_reminder_log for specific memberIds, or all if empty
 */
async function resetSentLogs({ memberIds = [] } = {}) {
  const cols = await getDueReminderLogColumns();
  const statusCol = cols.status || 'status';
  const memberIdCol = cols.memberId || 'member_id';

  let query = gymSupabase
    .from('due_reminder_log')
    .delete({ count: 'exact' })
    .eq(statusCol, 'sent');

  if (Array.isArray(memberIds) && memberIds.length > 0) {
    query = query.in(memberIdCol, memberIds);
  }

  const { count, error } = await query;
  if (error) {
    throw new Error(`Failed to reset sent logs: ${error.message}`);
  }

  return {
    success: true,
    deleted: count ?? 0,
  };
}

/**
 * Initialize daily IST cron for Gym due-date reminders
 */
function initGymReminderCron() {
  const enabled = process.env.ENABLE_GYM_REMINDER_CRON !== 'false' && !!process.env.GYM_SUPABASE_URL;
  if (!enabled) {
    logger.info('Gym due-date reminder cron is disabled or GYM_SUPABASE_URL is not set.');
    return;
  }

  const targetHour = parseInt(process.env.GYM_REMINDER_CRON_HOUR_IST || '9', 10);
  const targetMinute = parseInt(process.env.GYM_REMINDER_CRON_MINUTE_IST || '0', 10);

  logger.info({ targetHourIST: targetHour, targetMinuteIST: targetMinute }, '⏰ Initialized Gym daily due-date reminder cron');

  cronInterval = setInterval(async () => {
    const now = new Date();
    const istParts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);

    const getPart = (type) => istParts.find((p) => p.type === type)?.value;
    const todayIst = `${getPart('year')}-${getPart('month')}-${getPart('day')}`;
    const hourIst = parseInt(getPart('hour'), 10);
    const minuteIst = parseInt(getPart('minute'), 10);

    if (hourIst === targetHour && minuteIst === targetMinute && lastCronRunDateIst !== todayIst) {
      lastCronRunDateIst = todayIst;
      logger.info({ todayIst }, '⏰ Triggering scheduled Gym due-date reminder batch...');
      try {
        const result = await runDueReminderBatch({ trigger: 'cron' });
        logger.info({ result }, 'Scheduled Gym due-date reminder batch finished');
      } catch (err) {
        logger.error({ err }, 'Error in scheduled Gym due-date reminder batch');
      }
    }
  }, 60 * 1000);
}

module.exports = {
  getPaymentQrMedia,
  formatGymReminderMessage,
  getReminderLogs,
  sendGymSingleMessage,
  runDueReminderBatch,
  runBulkExpiredMessages,
  getBulkStatus,
  resetSentLogs,
  initGymReminderCron,
};
