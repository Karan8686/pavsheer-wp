require('dotenv').config();
const express = require('express');
const cors = require('cors');
const logger = require('./config/logger');
const salesRouter = require('./routes/sales');
const gymRouter = require('./routes/gym');
const errorHandler = require('./middleware/errorHandler');
const {
  ACCOUNTS,
  connectAllWhatsApp,
  getConnectionStatus,
  getAllConnectionStatuses,
  resetSession,
} = require('./whatsapp/connection');
const { initOrderRealtimeListener } = require('./listeners/orderRealtimeListener');
const { initGymReminderCron } = require('./services/gymReminderService');

const app = express();
const PORT = process.env.PORT || 3000;

// Middlewares
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Health Check Endpoint
app.get('/health', (req, res) => {
  const allStatuses = getAllConnectionStatuses();
  res.status(200).json({
    status: 'ok',
    service: 'pavsheer-whatsapp-backend',
    accounts: {
      foods: {
        label: allStatuses.foods?.label,
        status: allStatuses.foods?.status,
        linkedPhone: allStatuses.foods?.linkedPhone,
      },
      gym: {
        label: allStatuses.gym?.label,
        status: allStatuses.gym?.status,
        linkedPhone: allStatuses.gym?.linkedPhone,
      },
    },
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

// Endpoint to force reset session & purge corrupt auth keys (used by /qr page)
app.all('/api/whatsapp/reset', async (req, res) => {
  try {
    const account = (req.query.account || req.body?.account) === 'gym' ? 'gym' : 'foods';
    const result = await resetSession(account);
    if (req.headers.accept && req.headers.accept.includes('text/html')) {
      return res.redirect(`/qr?account=${account}`);
    }
    res.json(result);
  } catch (err) {
    logger.error({ err }, 'Error resetting session');
    res.status(500).json({ success: false, error: err.message });
  }
});

function renderAccountSwitcher(activeAccount, allStatuses) {
  const tabs = Object.keys(ACCOUNTS).map((key) => {
    const info = allStatuses[key] || { label: ACCOUNTS[key].label, status: 'disconnected' };
    const isActive = key === activeAccount;
    const dotColor =
      info.status === 'connected'
        ? '#0b8457'
        : info.status === 'awaiting_qr'
          ? '#d97706'
          : '#8696a0';
    return `
      <a href="/qr?account=${key}" class="tab ${isActive ? 'active' : ''}">
        <span class="dot" style="background:${dotColor};"></span>
        <span>${info.label}</span>
      </a>
    `;
  });

  return `<div class="tabs">${tabs.join('')}</div>`;
}

const SHARED_QR_STYLES = `
  body {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    min-height: 100vh;
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    background-color: #f0f2f5;
    color: #111b21;
    text-align: center;
    padding: 20px;
    box-sizing: border-box;
  }
  .card {
    background: white;
    padding: 28px 28px 34px;
    border-radius: 16px;
    box-shadow: 0 4px 24px rgba(0,0,0,0.08);
    max-width: 440px;
    width: 100%;
  }
  .tabs {
    display: flex;
    gap: 8px;
    background: #f0f2f5;
    padding: 5px;
    border-radius: 10px;
    margin-bottom: 22px;
  }
  .tab {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 8px;
    text-decoration: none;
    color: #54656f;
    font-size: 14px;
    font-weight: 600;
    transition: all 0.15s ease;
  }
  .tab.active {
    background: #ffffff;
    color: #111b21;
    box-shadow: 0 1px 4px rgba(0,0,0,0.08);
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    display: inline-block;
  }
  .status-badge {
    display: inline-block;
    background: #e7f8ee;
    color: #0b8457;
    padding: 6px 16px;
    border-radius: 20px;
    font-weight: 600;
    font-size: 14px;
    margin-bottom: 16px;
  }
  h2 { margin: 0 0 10px 0; color: #111b21; font-size: 21px; }
  p { color: #54656f; font-size: 14px; margin: 6px 0; line-height: 1.5; }
  .spinner {
    border: 4px solid #f3f3f3;
    border-top: 4px solid #00a884;
    border-radius: 50%;
    width: 40px;
    height: 40px;
    animation: spin 1s linear infinite;
    margin: 10px auto 20px auto;
  }
  @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
  .canvas-wrapper {
    margin: 16px auto;
    padding: 12px;
    background: #fff;
    border: 1px solid #e9edef;
    border-radius: 12px;
    display: inline-block;
  }
  canvas { display: block; border-radius: 4px; }
  .instructions {
    text-align: left;
    background: #f8f9fa;
    border-radius: 10px;
    padding: 14px 18px;
    margin-top: 12px;
    font-size: 13px;
    color: #3b4a54;
    line-height: 1.6;
  }
  .instructions ol { margin: 6px 0 0 0; padding-left: 18px; }
  .refresh-hint { color: #8696a0; font-size: 12px; margin-top: 14px; }
  .btn-reset {
    display: inline-block;
    margin-top: 16px;
    padding: 9px 18px;
    background-color: #ffffff;
    color: #d93025;
    border: 1px solid #fad2cf;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }
  .btn-reset:hover { background-color: #fce8e6; }
`;

// Serve live QR code page for remote client scanning with 2-account selector
app.get('/qr', (req, res) => {
  const activeAccount = req.query.account === 'gym' ? 'gym' : 'foods';
  const allStatuses = getAllConnectionStatuses();
  const { status, qr, label, linkedPhone } = allStatuses[activeAccount];
  const switcherHtml = renderAccountSwitcher(activeAccount, allStatuses);

  if (status === 'connected') {
    return res.send(`
      <!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>${label} - WhatsApp Connected</title>
          <style>${SHARED_QR_STYLES}</style>
        </head>
        <body>
          <div class="card">
            ${switcherHtml}
            <span class="status-badge">✅ Connected</span>
            <h2>${label} is Connected</h2>
            <p>${linkedPhone ? `Linked number: <strong>+${linkedPhone}</strong>` : 'WhatsApp session is active and ready.'}</p>
            <form action="/api/whatsapp/reset?account=${activeAccount}" method="POST" onsubmit="return confirm('Are you sure you want to disconnect and reset the ${label} WhatsApp session?');">
              <button type="submit" class="btn-reset">Disconnect & Re-link</button>
            </form>
          </div>
        </body>
      </html>
    `);
  }

  if (!qr) {
    return res.send(`
      <!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta http-equiv="refresh" content="4">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>${label} - Initializing QR</title>
          <style>${SHARED_QR_STYLES}</style>
        </head>
        <body>
          <div class="card">
            ${switcherHtml}
            <div class="spinner"></div>
            <h2>${label} is Initializing</h2>
            <p>Generating a fresh pairing QR code...</p>
            <p class="refresh-hint">Auto-refreshing every 4 seconds.</p>
            <form action="/api/whatsapp/reset?account=${activeAccount}" method="POST">
              <button type="submit" class="btn-reset">🔄 Force Reset Session</button>
            </form>
          </div>
        </body>
      </html>
    `);
  }

  res.send(`
    <!DOCTYPE html>
    <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta http-equiv="refresh" content="5">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Scan ${label} WhatsApp QR</title>
        <script src="https://cdn.jsdelivr.net/npm/qrcode/build/qrcode.min.js"></script>
        <style>${SHARED_QR_STYLES}</style>
      </head>
      <body>
        <div class="card">
          ${switcherHtml}
          <h2>Scan ${label} QR Code</h2>
          <div class="canvas-wrapper">
            <canvas id="canvas"></canvas>
          </div>
          <div class="instructions">
            <strong>How to link (${label}):</strong>
            <ol>
              <li>Open <strong>WhatsApp</strong> on your ${label} mobile phone</li>
              <li>Tap <strong>Settings (⚙️)</strong> or <strong>Menu (⋮)</strong></li>
              <li>Select <strong>Linked Devices</strong> &rarr; <strong>Link a Device</strong></li>
              <li>Point your camera at this QR code</li>
            </ol>
          </div>
          <p class="refresh-hint">🔄 This page automatically refreshes every 5 seconds.</p>
          <form action="/api/whatsapp/reset?account=${activeAccount}" method="POST">
            <button type="submit" class="btn-reset">🔄 Reset & Generate Fresh QR</button>
          </form>
          <script>
            QRCode.toCanvas(document.getElementById('canvas'), ${JSON.stringify(qr)}, {
              width: 280,
              margin: 2,
              color: { dark: '#000000', light: '#ffffff' }
            }, function (error) {
              if (error) console.error('QR Render Error:', error);
            });
          </script>
        </div>
      </body>
    </html>
  `);
});

// API Routes
app.use(salesRouter);
app.use(gymRouter);

// Error Handler
app.use(errorHandler);

// Start Server & Subscriptions
async function startServer() {
  try {
    app.listen(PORT, () => {
      logger.info(`🚀 WhatsApp Backend running on port ${PORT}`);
      logger.info(`Health check: http://localhost:${PORT}/health`);
      logger.info(`WhatsApp QR page (Foods & Gym): http://localhost:${PORT}/qr`);
    });

    // 1. Initialize WhatsApp connections for both Foods and Gym accounts
    await connectAllWhatsApp();

    // 2. Initialize Supabase Realtime Listener for Pavsheer Foods sales
    initOrderRealtimeListener();

    // 3. Initialize daily Gym due-date reminder cron
    initGymReminderCron();
  } catch (err) {
    logger.error({ err }, 'Fatal error during server startup');
    process.exit(1);
  }
}

startServer();
