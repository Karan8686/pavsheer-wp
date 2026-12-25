const fs = require('fs');
const path = require('path');
const { gymSupabase, gymSupabaseUrl, gymSupabaseKey } = require('../supabase/client');
const { sendMessage, getConnectionStatus, onAccountConnected } = require('../whatsapp/connection');
const { sanitizeWhatsAppText } = require('../utils/receiptFormatter');
const {
  notifyBulkResult,
  notifyReminderResult,
  createBulkProgressNotifier,
} = require('./fcmService');
const logger = require('../config/logger');

let cachedLogColumns = null;
let isBatchRunning = false;
let activeBulkJobId = null;
let lastCronRunDateIst = null;
let lastCronDisconnectAlertDateIst = null;
let lastCronErrorAlertDateIst = null;
let lastCronDisabledLogDateIst = null;
let cronInterval = null;

function parsePositiveInt(val, fallback) {
  const parsed = parseInt(val, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(val, fallback) {
  const parsed = parseInt(val, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const MAX_BULK_BATCH_SIZE = parsePositiveInt(process.env.GYM_MAX_BULK_BATCH_SIZE, 50);
const MAX_DAILY_GYM_SENDS = parsePositiveInt(process.env.GYM_MAX_DAILY_SENDS, 80);
const DEFAULT_MIN_DELAY_MS = parsePositiveInt(process.env.GYM_REMINDER_MIN_DELAY_MS, 12000);
const DEFAULT_MAX_DELAY_MS = Math.max(DEFAULT_MIN_DELAY_MS, parsePositiveInt(process.env.GYM_REMINDER_MAX_DELAY_MS, 25000));
const BATCH_PAUSE_EVERY = parseNonNegativeInt(process.env.GYM_BATCH_PAUSE_EVERY, 15);
const BATCH_PAUSE_MIN_MS = parsePositiveInt(process.env.GYM_BATCH_PAUSE_MIN_MS, 60000);
const BATCH_PAUSE_MAX_MS = Math.max(BATCH_PAUSE_MIN_MS, parsePositiveInt(process.env.GYM_BATCH_PAUSE_MAX_MS, 90000));
const PHONE_COOLDOWN_HOURS = parseNonNegativeInt(process.env.GYM_PHONE_COOLDOWN_HOURS, 24);

function emptyBulkStatus() {
  return {
    jobId: null,
    status: 'idle',
    running: false,
    total: 0,
    processed: 0,
    sent: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
    currentMemberName: null,
    startedAt: null,
    finishedAt: null,
    error: null,
  };
}

function mapJobRowToStatus(row) {
  if (!row) return emptyBulkStatus();
  const total = row.total ?? 0;
  const sent = row.sent ?? 0;
  const failed = row.failed ?? 0;
  const skipped = row.skipped ?? 0;
  const processed = row.processed ?? 0;
  const cancelled =
    row.status === 'cancelled'
      ? Math.max(0, total - processed)
      : 0;
  return {
    jobId: row.id,
    status: row.status || 'idle',
    running: row.status === 'running',
    total,
    processed,
    sent,
    failed,
    skipped,
    cancelled,
    currentMemberName: row.current_member_name || null,
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
    error: row.error || null,
  };
}

async function getBulkStatus() {
  if (!gymSupabase) return emptyBulkStatus();
  const { data, error } = await gymSupabase
    .from('whatsapp_bulk_jobs')
    .select('*')
    .order('started_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    logger.error({ error }, 'Failed to fetch latest whatsapp_bulk_jobs row');
    throw new Error(`Failed to fetch bulk status: ${error.message}`);
  }
  return mapJobRowToStatus(data);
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
  const gymName = sanitizeWhatsAppText(process.env.GYM_NAME || 'LIONS GYM', 'LIONS GYM');
  const name = sanitizeWhatsAppText(member.name, 'Member');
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
    all: new Set(['id', 'member_id', 'due_date', 'phone_no', 'status', 'error_message', 'sent_at', 'job_id', 'updated_at']),
    memberId: 'member_id',
    dueDate: 'due_date',
    phone: 'phone_no',
    memberName: null,
    status: 'status',
    error: 'error_message',
    messageId: null,
    sentAt: 'sent_at',
    jobId: 'job_id',
    updatedAt: 'updated_at',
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
      jobId: pick(['job_id']),
      updatedAt: pick(['updated_at']),
    };

    logger.info({ detectedColumns: Array.from(cols) }, 'Verified due_reminder_log schema from Supabase');
    return cachedLogColumns;
  } catch (err) {
    logger.warn({ err }, 'Exception inspecting due_reminder_log schema; using fallback columns');
    return fallback;
  }
}

/**
 * Insert a log row into `due_reminder_log` using only verified columns.
 * Returns { data, error } so callers can detect 23505 unique-index conflicts.
 */
async function logDueReminderAttempt({ memberId, dueDate, phone, memberName, status, errorMessage, messageId, jobId }) {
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
    if (cols.jobId && jobId) row[cols.jobId] = jobId;
    if (cols.sentAt) row[cols.sentAt] = new Date().toISOString();

    if (Object.keys(row).length === 0) return { data: null, error: null };

    const { data, error } = await gymSupabase
      .from('due_reminder_log')
      .insert(row)
      .select('id')
      .maybeSingle();

    if (error && error.code !== '23505') {
      logger.error({ error, memberId }, 'Failed to insert into due_reminder_log');
    }
    return { data, error };
  } catch (err) {
    logger.error({ err, memberId }, 'Exception inserting into due_reminder_log');
    return { data: null, error: err };
  }
}

async function updateDueReminderLogRow(logId, { status, errorMessage, messageId }) {
  if (!logId || !gymSupabase) return;
  try {
    const cols = await getDueReminderLogColumns();
    const patch = {};
    if (cols.status && status) patch[cols.status] = status;
    if (cols.error) patch[cols.error] = errorMessage ?? null;
    if (cols.messageId && messageId) patch[cols.messageId] = messageId;
    if (cols.sentAt && status === 'sent') patch[cols.sentAt] = new Date().toISOString();
    if (Object.keys(patch).length === 0) return;

    const { error } = await gymSupabase
      .from('due_reminder_log')
      .update(patch)
      .eq('id', logId);
    if (error) {
      logger.error({ error, logId }, 'Failed to update due_reminder_log row');
    }
  } catch (err) {
    logger.error({ err, logId }, 'Exception updating due_reminder_log row');
  }
}

async function getTodayGymSentCount() {
  if (!gymSupabase) return 0;
  const cols = await getDueReminderLogColumns();
  const todayIst = getIstDateString(new Date());
  const startOfDayIso = new Date(`${todayIst}T00:00:00+05:30`).toISOString();
  const { count, error } = await gymSupabase
    .from('due_reminder_log')
    .select('id', { count: 'exact', head: true })
    .eq(cols.status || 'status', 'sent')
    .gte(cols.sentAt || 'sent_at', startOfDayIso);
  if (error) {
    logger.warn({ error }, 'Failed to count today gym sends');
    return 0;
  }
  return count ?? 0;
}

async function isPhoneInCooldown(phone, hours = PHONE_COOLDOWN_HOURS) {
  if (!gymSupabase || !phone || hours <= 0) return false;
  const cols = await getDueReminderLogColumns();
  if (!cols.phone || !cols.sentAt) return false;
  const cutoffIso = new Date(Date.now() - hours * 3600 * 1000).toISOString();
  const { data, error } = await gymSupabase
    .from('due_reminder_log')
    .select('id')
    .eq(cols.phone, String(phone))
    .eq(cols.status || 'status', 'sent')
    .gte(cols.sentAt, cutoffIso)
    .limit(1);
  if (error) {
    logger.warn({ error, phone }, 'Failed to check phone cooldown');
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

/**
 * Fetch recent reminder logs from `due_reminder_log`
 */
async function getReminderLogs(limit = 50) {
  if (!gymSupabase) {
    throw new Error('Gym Supabase is not configured.');
  }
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
  if (!gymSupabase) {
    return { success: false, statusCode: 503, error: 'Gym Supabase is not configured.' };
  }
  if (isBatchRunning || activeBulkJobId !== null) {
    return { success: false, statusCode: 409, error: 'A reminder or bulk batch is currently running.' };
  }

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

  const dailyCount = await getTodayGymSentCount();
  if (dailyCount >= MAX_DAILY_GYM_SENDS) {
    return {
      success: false,
      statusCode: 429,
      error: `Daily gym WhatsApp send limit reached (${MAX_DAILY_GYM_SENDS}/day).`,
    };
  }

  if (await isPhoneInCooldown(String(targetPhone).trim())) {
    return {
      success: false,
      statusCode: 429,
      error: `Phone number is within the ${PHONE_COOLDOWN_HOURS}h cooldown window.`,
    };
  }

  let pendingLogId = null;
  const dueKey = member?.id && member?.due_date ? toIstDueKey(member.due_date) : null;
  if (member?.id && dueKey) {
    const { data: pendingRow, error: pendingErr } = await logDueReminderAttempt({
      memberId: member.id,
      dueDate: dueKey,
      phone: String(targetPhone),
      memberName: member.name,
      status: 'pending',
    });
    if (pendingErr?.code === '23505') {
      return {
        success: false,
        statusCode: 409,
        error: 'Reminder already sent or in progress for this member and due date.',
      };
    }
    pendingLogId = pendingRow?.id || null;
  }

  const qrMedia = attachQr ? getPaymentQrMedia() : {};
  if (attachQr && !qrMedia.imagePath && !qrMedia.imageUrl) {
    logger.warn('payment_qr.jpg not found on disk and GYM_PAYMENT_QR_URL not set; sending text-only message');
  }

  const result = await sendMessage(String(targetPhone), finalMessage, 'gym', {
    ...qrMedia,
    simulateTyping: true,
  });

  if (pendingLogId) {
    await updateDueReminderLogRow(pendingLogId, {
      status: result.success ? 'sent' : 'failed',
      messageId: result.messageId,
      errorMessage: result.success ? null : result.error,
    });
  } else if (result.success && member?.id && dueKey) {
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

  const { data: existingLogs, error } = await gymSupabase
    .from('due_reminder_log')
    .select('*')
    .in(cols.memberId, candidateIds);

  if (error) {
    throw new Error(`Failed to query due_reminder_log: ${error.message}`);
  }

  for (const log of existingLogs || []) {
    const logStatus = cols.status ? log[cols.status] : 'sent';
    if (logStatus && logStatus !== 'sent' && logStatus !== 'pending') continue;
    const mId = log[cols.memberId];
    const rawDue = cols.dueDate ? log[cols.dueDate] : null;
    if (!rawDue) continue;
    const dDate = toIstDueKey(rawDue);
    alreadySentKeys.add(`${mId}::${dDate}`);
  }

  return alreadySentKeys;
}

/**
 * Run due-date reminder batch for expiring/due members
 */
async function isAutoSendEnabled(supabaseClient = gymSupabase) {
  if (!supabaseClient) return false;
  try {
    const { data, error } = await supabaseClient
      .from('app_config')
      .select('value')
      .eq('key', 'whatsapp_auto_send_enabled')
      .maybeSingle();
    if (error) {
      logger.warn({ error }, 'Failed to read whatsapp_auto_send_enabled from app_config; skipping auto-send');
      return false;
    }
    return String(data?.value ?? '').trim().toLowerCase() === 'true';
  } catch (err) {
    logger.warn({ err }, 'Error reading whatsapp_auto_send_enabled from app_config; skipping auto-send');
    return false;
  }
}

async function runDueReminderBatch({ trigger = 'manual', suppressDisconnectAlert = false, suppressErrorAlert = false } = {}) {
  if (!gymSupabase) {
    return { success: false, statusCode: 503, error: 'Gym Supabase is not configured.' };
  }
  if (isBatchRunning || activeBulkJobId !== null) {
    return { success: false, statusCode: 409, skipped: true, reason: 'Reminder or bulk batch is already running' };
  }

  const conn = getConnectionStatus('gym');
  if (conn.status !== 'connected') {
    const errorMsg = `Gym WhatsApp is not connected (status: ${conn.status})`;
    if (!suppressDisconnectAlert) {
      notifyReminderResult({
        trigger,
        error: errorMsg,
      }).catch((err) => logger.warn({ err }, 'FCM reminder disconnect alert failed'));
    }
    return { success: false, disconnected: true, error: errorMsg };
  }

  const initialDailyCount = await getTodayGymSentCount();
  if (initialDailyCount >= MAX_DAILY_GYM_SENDS) {
    return {
      success: false,
      statusCode: 429,
      error: `Daily gym WhatsApp send limit reached (${MAX_DAILY_GYM_SENDS}/day).`,
    };
  }

  isBatchRunning = true;
  const startedAt = new Date().toISOString();

  try {
    const upcomingDays = parseNonNegativeInt(process.env.GYM_REMINDER_UPCOMING_DAYS, 7);
    const overdueDays = parseNonNegativeInt(process.env.GYM_REMINDER_OVERDUE_DAYS, 7);
    const minDelayMs = parsePositiveInt(process.env.GYM_REMINDER_MIN_DELAY_MS, 15000);
    const maxDelayMs = Math.max(minDelayMs, parsePositiveInt(process.env.GYM_REMINDER_MAX_DELAY_MS, 45000));

    const now = new Date();
    const minDue = getIstDateString(new Date(now.getTime() - overdueDays * 86400000));
    const maxDue = getIstDateString(new Date(now.getTime() + upcomingDays * 86400000));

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

    const alreadySentKeys = await getAlreadySentKeys(candidates.map((c) => c.id));

    const qrMedia = getPaymentQrMedia();
    let sentCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let abortedReason = null;

    for (let i = 0; i < candidates.length; i++) {
      if (getConnectionStatus('gym').status !== 'connected') {
        abortedReason = 'Gym WhatsApp disconnected mid-batch';
        logger.warn({ abortedReason }, 'Aborting due-date reminder batch');
        break;
      }

      const dailyCount = await getTodayGymSentCount();
      if (dailyCount >= MAX_DAILY_GYM_SENDS) {
        abortedReason = `Daily gym WhatsApp send limit reached (${MAX_DAILY_GYM_SENDS}/day)`;
        logger.warn({ abortedReason }, 'Stopping due-date reminder batch at daily cap');
        break;
      }

      const member = candidates[i];
      const dueKey = toIstDueKey(member.due_date);
      const phoneStr = String(member.phone_no).trim();

      if (alreadySentKeys.has(`${member.id}::${dueKey}`)) {
        skippedCount++;
        continue;
      }

      if (await isPhoneInCooldown(phoneStr)) {
        skippedCount++;
        continue;
      }

      const { data: pendingRow, error: pendingErr } = await logDueReminderAttempt({
        memberId: member.id,
        dueDate: dueKey,
        phone: phoneStr,
        memberName: member.name,
        status: 'pending',
      });
      if (pendingErr?.code === '23505') {
        skippedCount++;
        continue;
      }
      const pendingLogId = pendingRow?.id || null;

      const text = formatGymReminderMessage(member);
      const sendRes = await sendMessage(phoneStr, text, 'gym', qrMedia);

      if (sendRes.success) {
        sentCount++;
        if (pendingLogId) {
          await updateDueReminderLogRow(pendingLogId, {
            status: 'sent',
            messageId: sendRes.messageId,
            errorMessage: null,
          });
        } else {
          await logDueReminderAttempt({
            memberId: member.id,
            dueDate: dueKey,
            phone: phoneStr,
            memberName: member.name,
            status: 'sent',
            messageId: sendRes.messageId,
          });
        }
      } else {
        failedCount++;
        if (pendingLogId) {
          await updateDueReminderLogRow(pendingLogId, {
            status: 'failed',
            errorMessage: sendRes.error,
          });
        } else {
          await logDueReminderAttempt({
            memberId: member.id,
            dueDate: dueKey,
            phone: phoneStr,
            memberName: member.name,
            status: 'failed',
            errorMessage: sendRes.error,
          });
        }

        if (await isRateLimitOrLogoutError(sendRes.error)) {
          abortedReason = `Stopped for safety: ${sendRes.error}`;
          logger.error({ abortedReason }, 'Aborting due-date reminder batch due to rate limit/logout');
          break;
        }
      }

      if (i < candidates.length - 1) {
        const delay = Math.floor(Math.random() * (maxDelayMs - minDelayMs + 1)) + minDelayMs;
        logger.debug({ delay, memberId: member.id }, 'Waiting before next gym due-date reminder...');
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    if (sentCount + failedCount > 0 || abortedReason) {
      notifyReminderResult({
        trigger,
        total: candidates.length,
        sent: sentCount,
        failed: failedCount,
        skipped: skippedCount,
        ...(abortedReason ? { error: abortedReason, title: 'Gym Reminders Stopped' } : {}),
      }).catch((err) => logger.warn({ err }, 'FCM reminder completion alert failed'));
    }

    return {
      success: !abortedReason,
      trigger,
      startedAt,
      finishedAt: new Date().toISOString(),
      totalCandidates: candidates.length,
      sent: sentCount,
      skippedAlreadyLogged: skippedCount,
      failed: failedCount,
      ...(abortedReason ? { error: abortedReason } : {}),
    };
  } catch (err) {
    if (!suppressErrorAlert) {
      notifyReminderResult({
        trigger,
        error: err.message,
      }).catch((notifyErr) => logger.warn({ err: notifyErr }, 'FCM reminder error alert failed'));
    }
    throw err;
  } finally {
    isBatchRunning = false;
  }
}

/**
 * Sleep in short intervals so a bulk cancel or disconnect aborts delays immediately.
 * @returns {Promise<boolean>} true if sleep completed, false if cancelled/disconnected
 */
async function sleepWithCancelCheck(jobId, totalMs) {
  const stepMs = 2000;
  let elapsed = 0;
  while (elapsed < totalMs) {
    const chunk = Math.min(stepMs, totalMs - elapsed);
    await new Promise((resolve) => setTimeout(resolve, chunk));
    elapsed += chunk;

    if (getConnectionStatus('gym').status !== 'connected') {
      return false;
    }

    const { data } = await gymSupabase
      .from('whatsapp_bulk_jobs')
      .select('cancel_requested, status')
      .eq('id', jobId)
      .maybeSingle();

    if (!data || data.status !== 'running' || data.cancel_requested) {
      return false;
    }
  }
  return true;
}

async function finalizeCancelledJob(jobId) {
  if (!jobId || !gymSupabase) return;
  const cols = await getDueReminderLogColumns();
  const statusCol = cols.status || 'status';
  const jobIdCol = cols.jobId || 'job_id';

  await gymSupabase
    .from('due_reminder_log')
    .update({ [statusCol]: 'cancelled' })
    .eq(jobIdCol, jobId)
    .eq(statusCol, 'pending');

  const { data: cancelledJob } = await gymSupabase
    .from('whatsapp_bulk_jobs')
    .update({
      status: 'cancelled',
      current_member_name: null,
      finished_at: new Date().toISOString(),
    })
    .eq('id', jobId)
    .select('total, processed, sent, failed, skipped')
    .maybeSingle();

  notifyBulkResult({
    jobId,
    status: 'cancelled',
    total: cancelledJob?.total ?? 0,
    processed: cancelledJob?.processed ?? 0,
    sent: cancelledJob?.sent ?? 0,
    failed: cancelledJob?.failed ?? 0,
    skipped: cancelledJob?.skipped ?? 0,
  }).catch((err) => logger.warn({ err, jobId }, 'FCM bulk cancel alert failed'));
}

async function isRateLimitOrLogoutError(errorText) {
  if (!errorText) return false;
  const lower = String(errorText).toLowerCase();
  return (
    lower.includes('401') ||
    lower.includes('loggedout') ||
    lower.includes('logged out') ||
    lower.includes('429') ||
    lower.includes('rate-overlimit') ||
    lower.includes('rate limit')
  );
}

async function processBulkJob(jobId) {
  if (!jobId || activeBulkJobId) return;
  activeBulkJobId = jobId;

  let sentInThisJob = 0;
  const maybeNotifyProgress = createBulkProgressNotifier();
  let lastKnownJob = null;
  try {
    const cols = await getDueReminderLogColumns();
    const statusCol = cols.status || 'status';
    const jobIdCol = cols.jobId || 'job_id';
    const memberIdCol = cols.memberId || 'member_id';
    const dueDateCol = cols.dueDate || 'due_date';
    const qrMedia = getPaymentQrMedia();

    while (true) {
      const { data: job, error: jobErr } = await gymSupabase
        .from('whatsapp_bulk_jobs')
        .select('*')
        .eq('id', jobId)
        .maybeSingle();

      if (jobErr || !job || job.status !== 'running') {
        break;
      }
      lastKnownJob = job;

      if (job.cancel_requested) {
        await finalizeCancelledJob(jobId);
        break;
      }

      const conn = getConnectionStatus('gym');
      if (conn.status !== 'connected') {
        const errorMsg = `Gym WhatsApp disconnected (status: ${conn.status})`;
        await gymSupabase
          .from('whatsapp_bulk_jobs')
          .update({
            status: 'failed',
            error: errorMsg,
            current_member_name: null,
            finished_at: new Date().toISOString(),
          })
          .eq('id', jobId);
        notifyBulkResult({
          jobId,
          status: 'failed',
          total: job.total ?? 0,
          processed: job.processed ?? 0,
          sent: job.sent ?? 0,
          failed: job.failed ?? 0,
          skipped: job.skipped ?? 0,
          error: errorMsg,
        }).catch((err) => logger.warn({ err, jobId }, 'FCM bulk disconnect alert failed'));
        break;
      }

      const dailyCount = await getTodayGymSentCount();
      if (dailyCount >= MAX_DAILY_GYM_SENDS) {
        const errorMsg = `Daily gym WhatsApp send limit reached (${MAX_DAILY_GYM_SENDS}/day).`;
        await gymSupabase
          .from('whatsapp_bulk_jobs')
          .update({
            status: 'failed',
            error: errorMsg,
            current_member_name: null,
            finished_at: new Date().toISOString(),
          })
          .eq('id', jobId);
        notifyBulkResult({
          jobId,
          status: 'failed',
          total: job.total ?? 0,
          processed: job.processed ?? 0,
          sent: job.sent ?? 0,
          failed: job.failed ?? 0,
          skipped: job.skipped ?? 0,
          error: errorMsg,
        }).catch((err) => logger.warn({ err, jobId }, 'FCM bulk daily limit alert failed'));
        break;
      }

      const { data: nextLog, error: nextErr } = await gymSupabase
        .from('due_reminder_log')
        .select('*')
        .eq(jobIdCol, jobId)
        .eq(statusCol, 'pending')
        .order('id', { ascending: true })
        .limit(1)
        .maybeSingle();

      if (nextErr) {
        throw new Error(`Failed to fetch next pending log: ${nextErr.message}`);
      }

      if (!nextLog) {
        await gymSupabase
          .from('whatsapp_bulk_jobs')
          .update({
            status: 'completed',
            current_member_name: null,
            finished_at: new Date().toISOString(),
          })
          .eq('id', jobId);
        notifyBulkResult({
          jobId,
          status: 'completed',
          total: job.total ?? 0,
          processed: job.processed ?? 0,
          sent: job.sent ?? 0,
          failed: job.failed ?? 0,
          skipped: job.skipped ?? 0,
        }).catch((err) => logger.warn({ err, jobId }, 'FCM bulk completion alert failed'));
        break;
      }

      const memberId = nextLog[memberIdCol];
      const { data: member } = await gymSupabase
        .from('members')
        .select('id, sr_no, name, phone_no, membership_fees, start_date, due_date, payment_date')
        .eq('id', memberId)
        .maybeSingle();

      if (!member || !member.phone_no || String(member.phone_no).trim() === '') {
        await updateDueReminderLogRow(nextLog.id, {
          status: 'skipped',
          errorMessage: 'Member missing or has no phone number',
        });
        const nextSkipped = (job.skipped ?? 0) + 1;
        const nextProcessed = (job.processed ?? 0) + 1;
        await gymSupabase
          .from('whatsapp_bulk_jobs')
          .update({
            skipped: nextSkipped,
            processed: nextProcessed,
          })
          .eq('id', jobId);
        maybeNotifyProgress({
          jobId,
          processed: nextProcessed,
          total: job.total ?? 0,
          sent: job.sent ?? 0,
          failed: job.failed ?? 0,
          skipped: nextSkipped,
        });
        continue;
      }

      const phoneStr = String(member.phone_no).trim();
      const inCooldown = await isPhoneInCooldown(phoneStr);
      if (inCooldown) {
        await updateDueReminderLogRow(nextLog.id, {
          status: 'skipped',
          errorMessage: `${PHONE_COOLDOWN_HOURS}h phone cooldown active`,
        });
        const nextSkipped = (job.skipped ?? 0) + 1;
        const nextProcessed = (job.processed ?? 0) + 1;
        await gymSupabase
          .from('whatsapp_bulk_jobs')
          .update({
            skipped: nextSkipped,
            processed: nextProcessed,
          })
          .eq('id', jobId);
        maybeNotifyProgress({
          jobId,
          processed: nextProcessed,
          total: job.total ?? 0,
          sent: job.sent ?? 0,
          failed: job.failed ?? 0,
          skipped: nextSkipped,
        });
        continue;
      }

      await gymSupabase
        .from('whatsapp_bulk_jobs')
        .update({ current_member_name: member.name || phoneStr })
        .eq('id', jobId);

      const text = formatGymReminderMessage({
        ...member,
        due_date: nextLog[dueDateCol] || member.due_date,
      });

      const sendRes = await sendMessage(phoneStr, text, 'gym', {
        ...qrMedia,
        simulateTyping: true,
      });

      let currentSent = job.sent ?? 0;
      let currentFailed = job.failed ?? 0;
      const currentSkipped = job.skipped ?? 0;
      const currentProcessed = (job.processed ?? 0) + 1;

      if (sendRes.success) {
        sentInThisJob++;
        currentSent++;
        await updateDueReminderLogRow(nextLog.id, {
          status: 'sent',
          messageId: sendRes.messageId,
          errorMessage: null,
        });
        await gymSupabase
          .from('whatsapp_bulk_jobs')
          .update({
            sent: currentSent,
            processed: currentProcessed,
          })
          .eq('id', jobId);
      } else {
        currentFailed++;
        await updateDueReminderLogRow(nextLog.id, {
          status: 'failed',
          errorMessage: sendRes.error,
        });
        await gymSupabase
          .from('whatsapp_bulk_jobs')
          .update({
            failed: currentFailed,
            processed: currentProcessed,
          })
          .eq('id', jobId);

        if (await isRateLimitOrLogoutError(sendRes.error)) {
          const errorMsg = `Stopped for safety: ${sendRes.error}`;
          await gymSupabase
            .from('whatsapp_bulk_jobs')
            .update({
              status: 'failed',
              error: errorMsg,
              current_member_name: null,
              finished_at: new Date().toISOString(),
            })
            .eq('id', jobId);
          notifyBulkResult({
            jobId,
            status: 'failed',
            total: job.total ?? 0,
            processed: currentProcessed,
            sent: currentSent,
            failed: currentFailed,
            skipped: currentSkipped,
            error: errorMsg,
          }).catch((err) => logger.warn({ err, jobId }, 'FCM bulk safety stop alert failed'));
          break;
        }
      }

      // Check if more pending items remain before sleeping
      const { count: remainingCount } = await gymSupabase
        .from('due_reminder_log')
        .select('id', { count: 'exact', head: true })
        .eq(jobIdCol, jobId)
        .eq(statusCol, 'pending');

      if (!remainingCount || remainingCount === 0) {
        await gymSupabase
          .from('whatsapp_bulk_jobs')
          .update({
            status: 'completed',
            current_member_name: null,
            finished_at: new Date().toISOString(),
          })
          .eq('id', jobId);
        notifyBulkResult({
          jobId,
          status: 'completed',
          total: job.total ?? 0,
          processed: currentProcessed,
          sent: currentSent,
          failed: currentFailed,
          skipped: currentSkipped,
        }).catch((err) => logger.warn({ err, jobId }, 'FCM bulk completion alert failed'));
        break;
      }

      maybeNotifyProgress({
        jobId,
        processed: currentProcessed,
        total: job.total ?? 0,
        sent: currentSent,
        failed: currentFailed,
        skipped: currentSkipped,
      });

      const isBatchPause =
        BATCH_PAUSE_EVERY > 0 &&
        sentInThisJob > 0 &&
        sentInThisJob % BATCH_PAUSE_EVERY === 0;
      const delay = isBatchPause
        ? Math.floor(Math.random() * (BATCH_PAUSE_MAX_MS - BATCH_PAUSE_MIN_MS + 1)) + BATCH_PAUSE_MIN_MS
        : Math.floor(Math.random() * (DEFAULT_MAX_DELAY_MS - DEFAULT_MIN_DELAY_MS + 1)) + DEFAULT_MIN_DELAY_MS;

      logger.info({ jobId, delay, isBatchPause, sentInThisJob }, 'Waiting before next bulk gym message...');
      const keepGoing = await sleepWithCancelCheck(jobId, delay);
      if (!keepGoing) {
        const { data: latest } = await gymSupabase
          .from('whatsapp_bulk_jobs')
          .select('cancel_requested')
          .eq('id', jobId)
          .maybeSingle();
        if (latest?.cancel_requested) {
          await finalizeCancelledJob(jobId);
        }
        break;
      }
    }
  } catch (err) {
    logger.error({ err, jobId }, 'Bulk expired messages job failed');
    await gymSupabase
      .from('whatsapp_bulk_jobs')
      .update({
        status: 'failed',
        error: err.message,
        current_member_name: null,
        finished_at: new Date().toISOString(),
      })
      .eq('id', jobId);
    notifyBulkResult({
      jobId,
      status: 'failed',
      total: lastKnownJob?.total ?? 0,
      processed: lastKnownJob?.processed ?? 0,
      sent: lastKnownJob?.sent ?? 0,
      failed: lastKnownJob?.failed ?? 0,
      skipped: lastKnownJob?.skipped ?? 0,
      error: err.message,
    }).catch((notifyErr) => logger.warn({ err: notifyErr, jobId }, 'FCM bulk error alert failed'));
  } finally {
    activeBulkJobId = null;
  }
}

/**
 * Start a DB-backed bulk WhatsApp reminder job for a specific list of memberIds
 */
async function startBulkExpiredMessages({ memberIds = [] } = {}) {
  if (!gymSupabase) {
    return { success: false, statusCode: 503, error: 'Gym Supabase is not configured.' };
  }
  if (!Array.isArray(memberIds) || memberIds.length === 0) {
    return { success: false, statusCode: 400, error: 'memberIds must be a non-empty array' };
  }
  if (isBatchRunning || activeBulkJobId !== null) {
    return { success: false, statusCode: 409, error: 'A reminder or bulk batch is already running' };
  }

  const uniqueIds = Array.from(new Set(memberIds.map((id) => String(id).trim()).filter(Boolean)));
  if (uniqueIds.length > MAX_BULK_BATCH_SIZE) {
    return {
      success: false,
      statusCode: 400,
      error: `Bulk batch exceeds maximum limit of ${MAX_BULK_BATCH_SIZE} members.`,
    };
  }

  const currentStatus = await getBulkStatus();
  if (currentStatus.running) {
    return { success: false, statusCode: 409, alreadyRunning: true, status: currentStatus };
  }

  const conn = getConnectionStatus('gym');
  if (conn.status !== 'connected') {
    return { success: false, statusCode: 400, error: `Gym WhatsApp is not connected (status: ${conn.status})` };
  }

  const dailyCount = await getTodayGymSentCount();
  if (dailyCount >= MAX_DAILY_GYM_SENDS) {
    return {
      success: false,
      statusCode: 429,
      error: `Daily gym WhatsApp send limit reached (${MAX_DAILY_GYM_SENDS}/day).`,
    };
  }

  const { data: members, error: membersErr } = await gymSupabase
    .from('members')
    .select('id, sr_no, name, phone_no, membership_fees, start_date, due_date, payment_date')
    .in('id', uniqueIds);

  if (membersErr) {
    throw new Error(`Failed to query members: ${membersErr.message}`);
  }

  const candidates = (members || []).filter((m) => m.phone_no && String(m.phone_no).trim() !== '');
  const { data: job, error: jobCreateErr } = await gymSupabase
    .from('whatsapp_bulk_jobs')
    .insert({
      status: candidates.length === 0 ? 'completed' : 'running',
      total: candidates.length,
      processed: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
      finished_at: candidates.length === 0 ? new Date().toISOString() : null,
    })
    .select('*')
    .single();

  if (jobCreateErr) {
    if (jobCreateErr.code === '23505') {
      const active = await getBulkStatus();
      return { success: false, statusCode: 409, alreadyRunning: true, status: active };
    }
    throw new Error(`Failed to create bulk job: ${jobCreateErr.message}`);
  }

  if (candidates.length === 0) {
    return { success: true, statusCode: 202, status: mapJobRowToStatus(job) };
  }

  let skippedCount = 0;
  let failedInsertCount = 0;
  let lastInsertError = null;
  for (const member of candidates) {
    const dueKey = toIstDueKey(member.due_date);
    const { error: insertErr } = await logDueReminderAttempt({
      memberId: member.id,
      dueDate: dueKey,
      phone: String(member.phone_no),
      memberName: member.name,
      status: 'pending',
      jobId: job.id,
    });
    if (insertErr?.code === '23505') {
      skippedCount++;
    } else if (insertErr) {
      failedInsertCount++;
      lastInsertError = insertErr.message || String(insertErr);
    }
  }

  if (failedInsertCount > 0 && skippedCount + failedInsertCount >= candidates.length) {
    const errorMsg = `Failed to queue reminders: ${lastInsertError}`;
    const { data: failedJob } = await gymSupabase
      .from('whatsapp_bulk_jobs')
      .update({
        status: 'failed',
        error: errorMsg,
        skipped: skippedCount,
        failed: failedInsertCount,
        processed: skippedCount + failedInsertCount,
        finished_at: new Date().toISOString(),
      })
      .eq('id', job.id)
      .select('*')
      .single();

    return {
      success: false,
      statusCode: 500,
      error: errorMsg,
      status: mapJobRowToStatus(failedJob || job),
    };
  }

  if (skippedCount > 0 || failedInsertCount > 0) {
    const processedCount = skippedCount + failedInsertCount;
    const allDone = processedCount >= candidates.length;
    const { data: updatedJob } = await gymSupabase
      .from('whatsapp_bulk_jobs')
      .update({
        skipped: skippedCount,
        failed: failedInsertCount,
        processed: processedCount,
        ...(failedInsertCount > 0 ? { error: lastInsertError } : {}),
        ...(allDone
          ? { status: 'completed', finished_at: new Date().toISOString() }
          : {}),
      })
      .eq('id', job.id)
      .select('*')
      .single();

    if (allDone) {
      return { success: true, statusCode: 202, status: mapJobRowToStatus(updatedJob || job) };
    }
  }

  processBulkJob(job.id).catch((err) => {
    logger.error({ err, jobId: job.id }, 'Unhandled error in processBulkJob');
  });

  const latestStatus = await getBulkStatus();
  return { success: true, statusCode: 202, status: latestStatus };
}

async function cancelBulkJob({ jobId } = {}) {
  if (!gymSupabase) return emptyBulkStatus();
  let targetId = jobId;
  if (!targetId) {
    const { data: runningJob } = await gymSupabase
      .from('whatsapp_bulk_jobs')
      .select('id')
      .eq('status', 'running')
      .order('started_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    targetId = runningJob?.id || null;
  }

  if (!targetId) {
    return getBulkStatus();
  }

  await gymSupabase
    .from('whatsapp_bulk_jobs')
    .update({ cancel_requested: true })
    .eq('id', targetId)
    .eq('status', 'running');

  if (activeBulkJobId !== targetId) {
    await finalizeCancelledJob(targetId);
  }

  return getBulkStatus();
}

async function recoverAndResumeGymJobs() {
  if (!gymSupabase) return;
  try {
    const cols = await getDueReminderLogColumns();
    const statusCol = cols.status || 'status';
    const jobIdCol = cols.jobId || 'job_id';
    const updatedCol = cols.updatedAt || cols.sentAt || 'sent_at';
    const staleCutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();

    // Expire orphaned pending rows (>10m old) that have no running job
    const { data: runningJob } = await gymSupabase
      .from('whatsapp_bulk_jobs')
      .select('id')
      .eq('status', 'running')
      .order('started_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    let orphanQuery = gymSupabase
      .from('due_reminder_log')
      .update({
        [statusCol]: 'failed',
        [cols.error || 'error_message']: 'Orphaned pending reminder expired on startup',
      })
      .eq(statusCol, 'pending')
      .lt(updatedCol, staleCutoff);

    if (runningJob?.id) {
      orphanQuery = orphanQuery.or(`${jobIdCol}.is.null,${jobIdCol}.neq.${runningJob.id}`);
    }
    await orphanQuery;

    if (runningJob?.id && !activeBulkJobId && getConnectionStatus('gym').status === 'connected') {
      logger.info({ jobId: runningJob.id }, 'Resuming interrupted gym bulk WhatsApp job after restart...');
      processBulkJob(runningJob.id).catch((err) => {
        logger.error({ err, jobId: runningJob.id }, 'Failed to resume bulk job');
      });
    }
  } catch (err) {
    logger.error({ err }, 'Error in recoverAndResumeGymJobs');
  }
}

/**
 * Mark 'sent' rows as 'cancelled' in due_reminder_log (preserving sent_at history
 * while allowing re-send for the current due cycle)
 */
async function resetSentLogs({ memberIds = [], confirmAll = false } = {}) {
  if (!gymSupabase) {
    throw new Error('Gym Supabase is not configured.');
  }
  const hasIds = Array.isArray(memberIds) && memberIds.length > 0;
  if (!hasIds && confirmAll !== true) {
    throw new Error('Provide a non-empty memberIds array or set confirmAll: true to reset all sent logs.');
  }

  const cols = await getDueReminderLogColumns();
  const statusCol = cols.status || 'status';
  const memberIdCol = cols.memberId || 'member_id';

  let query = gymSupabase
    .from('due_reminder_log')
    .update({ [statusCol]: 'cancelled' }, { count: 'exact' })
    .eq(statusCol, 'sent');

  if (hasIds) {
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

function stopGymReminderCron() {
  if (cronInterval) {
    clearInterval(cronInterval);
    cronInterval = null;
  }
}

/**
 * Initialize daily IST cron for Gym due-date reminders
 */
function resetCronStateForTest() {
  lastCronRunDateIst = null;
  lastCronDisconnectAlertDateIst = null;
  lastCronErrorAlertDateIst = null;
  lastCronDisabledLogDateIst = null;
}

function getIstDateTimeParts(now = new Date()) {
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
  return {
    todayIst: `${getPart('year')}-${getPart('month')}-${getPart('day')}`,
    hourIst: parseInt(getPart('hour'), 10),
    minuteIst: parseInt(getPart('minute'), 10),
  };
}

async function runCronTick({
  now = new Date(),
  targetHour = parseNonNegativeInt(process.env.GYM_REMINDER_CRON_HOUR_IST, 9),
  targetMinute = parseNonNegativeInt(process.env.GYM_REMINDER_CRON_MINUTE_IST, 0),
  deps = {},
} = {}) {
  const {
    checkAutoSendEnabled = isAutoSendEnabled,
    getStatus = getConnectionStatus,
    notify = notifyReminderResult,
    runBatch = runDueReminderBatch,
  } = deps;

  const { todayIst, hourIst, minuteIst } = getIstDateTimeParts(now);
  const pastTargetTime = hourIst > targetHour || (hourIst === targetHour && minuteIst >= targetMinute);
  if (!pastTargetTime || lastCronRunDateIst === todayIst || isBatchRunning || activeBulkJobId !== null) {
    return { action: 'noop', todayIst };
  }

  const autoSendEnabled = await checkAutoSendEnabled();
  if (!autoSendEnabled) {
    if (lastCronDisabledLogDateIst !== todayIst) {
      lastCronDisabledLogDateIst = todayIst;
      logger.info({ todayIst }, 'Baileys auto-send is OFF; skipping scheduled Gym due-date reminders');
    }
    return { action: 'disabled', todayIst };
  }

  const conn = getStatus('gym');
  if (conn.status !== 'connected') {
    let alerted = false;
    if (lastCronDisconnectAlertDateIst !== todayIst) {
      lastCronDisconnectAlertDateIst = todayIst;
      alerted = true;
      const errorMsg = `Gym WhatsApp is not connected (status: ${conn.status}). Scan QR to send today's reminders.`;
      Promise.resolve(
        notify({
          trigger: 'cron',
          title: 'Gym WhatsApp Not Connected',
          error: errorMsg,
        })
      ).catch((err) => logger.warn({ err }, 'FCM reminder disconnect alert failed'));
    }
    return { action: 'disconnected', alerted, todayIst, status: conn.status };
  }

  logger.info({ todayIst }, '⏰ Triggering scheduled Gym due-date reminder batch...');
  try {
    const result = await runBatch({
      trigger: 'cron',
      suppressDisconnectAlert: true,
      suppressErrorAlert: lastCronErrorAlertDateIst === todayIst,
    });
    if (result?.success) {
      lastCronRunDateIst = todayIst;
      logger.info({ result }, 'Scheduled Gym due-date reminder batch finished');
      return { action: 'ran', success: true, todayIst, result };
    }
    if (result?.disconnected && lastCronDisconnectAlertDateIst !== todayIst) {
      lastCronDisconnectAlertDateIst = todayIst;
      const errorMsg = result.error || "Gym WhatsApp is not connected. Scan QR to send today's reminders.";
      Promise.resolve(
        notify({
          trigger: 'cron',
          title: 'Gym WhatsApp Not Connected',
          error: errorMsg,
        })
      ).catch((err) => logger.warn({ err }, 'FCM reminder disconnect alert failed'));
      return { action: 'disconnected', alerted: true, todayIst, result };
    }
    logger.info({ result }, 'Scheduled Gym due-date reminder batch finished');
    return { action: 'ran', success: false, todayIst, result };
  } catch (err) {
    logger.error({ err }, 'Error in scheduled Gym due-date reminder batch');
    if (lastCronErrorAlertDateIst !== todayIst) {
      lastCronErrorAlertDateIst = todayIst;
      Promise.resolve(
        notify({
          trigger: 'cron',
          error: err.message,
        })
      ).catch((notifyErr) => logger.warn({ err: notifyErr }, 'FCM reminder error alert failed'));
    }
    return { action: 'error', todayIst, error: err.message };
  }
}

function initGymReminderCron() {
  onAccountConnected('gym', () => {
    recoverAndResumeGymJobs();
  });

  const enabled = process.env.ENABLE_GYM_REMINDER_CRON !== 'false' && !!gymSupabase;
  if (!enabled) {
    logger.info('Gym due-date reminder cron is disabled or Gym Supabase is not configured.');
    return;
  }

  const targetHour = parseNonNegativeInt(process.env.GYM_REMINDER_CRON_HOUR_IST, 9);
  const targetMinute = parseNonNegativeInt(process.env.GYM_REMINDER_CRON_MINUTE_IST, 0);

  logger.info({ targetHourIST: targetHour, targetMinuteIST: targetMinute }, '⏰ Initialized Gym daily due-date reminder cron');

  cronInterval = setInterval(() => {
    runCronTick({ targetHour, targetMinute }).catch((err) => {
      logger.error({ err }, 'Unhandled error in scheduled Gym cron tick');
    });
  }, 30 * 1000);
}

module.exports = {
  getPaymentQrMedia,
  formatGymReminderMessage,
  getReminderLogs,
  sendGymSingleMessage,
  runDueReminderBatch,
  startBulkExpiredMessages,
  getBulkStatus,
  cancelBulkJob,
  recoverAndResumeGymJobs,
  resetSentLogs,
  isAutoSendEnabled,
  runCronTick,
  resetCronStateForTest,
  initGymReminderCron,
  stopGymReminderCron,
};
