require('dotenv').config();
const express = require('express');
const cors = require('cors');
const logger = require('./config/logger');
const salesRouter = require('./routes/sales');
const errorHandler = require('./middleware/errorHandler');
const { connectToWhatsApp, getConnectionStatus, resetSession } = require('./whatsapp/connection');
const { initOrderRealtimeListener } = require('./listeners/orderRealtimeListener');

const app = express();
const PORT = process.env.PORT || 3000;

// Middlewares
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Health Check Endpoint
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'pavsheer-foods-whatsapp-receipts',
    store: process.env.STORE_NAME || 'Pavsheer Foods',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

// Endpoint to force reset session & purge corrupt auth keys
app.all('/api/whatsapp/reset', async (req, res) => {
  try {
    const result = await resetSession();
    if (req.headers.accept && req.headers.accept.includes('text/html')) {
      return res.redirect('/qr');
    }
    res.json(result);
  } catch (err) {
    logger.error({ err }, 'Error resetting session');
    res.status(500).json({ success: false, error: err.message });
  }
});

// Serve live QR code page for remote client scanning
app.get('/qr', (req, res) => {
  const { status, qr } = getConnectionStatus();

  if (status === 'connected') {
    return res.send(`
      <!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>WhatsApp Status - Connected</title>
          <style>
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
              padding: 40px 36px;
              border-radius: 16px;
              box-shadow: 0 4px 24px rgba(0,0,0,0.08);
              max-width: 420px;
              width: 100%;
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
            h2 { margin: 0 0 10px 0; color: #111b21; }
            p { color: #54656f; font-size: 15px; margin: 6px 0; line-height: 1.5; }
            .btn-reset {
              display: inline-block;
              margin-top: 20px;
              padding: 10px 20px;
              background-color: #f0f2f5;
              color: #ea3943;
              border: 1px solid #e1e5e8;
              border-radius: 8px;
              font-size: 13px;
              font-weight: 600;
              text-decoration: none;
              cursor: pointer;
              transition: all 0.2s ease;
            }
            .btn-reset:hover {
              background-color: #fee2e2;
              border-color: #fca5a5;
            }
          </style>
        </head>
        <body>
          <div class="card">
            <span class="status-badge">✅ Connected</span>
            <h2>WhatsApp is Connected</h2>
            <p>Pavsheer Foods WhatsApp bot is active and ready to deliver receipts.</p>
            <form action="/api/whatsapp/reset" method="POST" onsubmit="return confirm('Are you sure you want to disconnect and reset the WhatsApp session?');">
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
          <title>Scan WhatsApp QR - Initializing</title>
          <style>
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
              padding: 40px 36px;
              border-radius: 16px;
              box-shadow: 0 4px 24px rgba(0,0,0,0.08);
              max-width: 420px;
              width: 100%;
            }
            .spinner {
              border: 4px solid #f3f3f3;
              border-top: 4px solid #00a884;
              border-radius: 50%;
              width: 40px;
              height: 40px;
              animation: spin 1s linear infinite;
              margin: 0 auto 20px auto;
            }
            @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
            h2 { margin: 0 0 10px 0; color: #111b21; }
            p { color: #54656f; font-size: 15px; margin: 6px 0; line-height: 1.5; }
            .btn-reset {
              display: inline-block;
              margin-top: 18px;
              padding: 8px 16px;
              background-color: #f0f2f5;
              color: #ea3943;
              border: 1px solid #e1e5e8;
              border-radius: 8px;
              font-size: 13px;
              font-weight: 600;
              text-decoration: none;
              cursor: pointer;
            }
          </style>
        </head>
        <body>
          <div class="card">
            <div class="spinner"></div>
            <h2>WhatsApp is Initializing</h2>
            <p>Generating a fresh pairing QR code...</p>
            <p style="font-size: 13px; color: #8696a0; margin-top: 14px;">Auto-refreshing every 4 seconds.</p>
            <form action="/api/whatsapp/reset" method="POST">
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
        <title>Scan WhatsApp QR</title>
        <script src="https://cdn.jsdelivr.net/npm/qrcode/build/qrcode.min.js"></script>
        <style>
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
            padding: 32px 28px;
            border-radius: 16px;
            box-shadow: 0 4px 24px rgba(0,0,0,0.08);
            max-width: 440px;
            width: 100%;
          }
          h2 { margin: 0 0 8px 0; color: #111b21; font-size: 22px; }
          .canvas-wrapper {
            margin: 18px auto;
            padding: 12px;
            background: #fff;
            border: 1px solid #e9edef;
            border-radius: 12px;
            display: inline-block;
          }
          canvas {
            display: block;
            border-radius: 4px;
          }
          .instructions {
            text-align: left;
            background: #f8f9fa;
            border-radius: 10px;
            padding: 14px 18px;
            margin-top: 14px;
            font-size: 13px;
            color: #3b4a54;
            line-height: 1.6;
          }
          .instructions ol {
            margin: 6px 0 0 0;
            padding-left: 18px;
          }
          .refresh-hint {
            color: #8696a0;
            font-size: 12px;
            margin-top: 14px;
          }
          .btn-reset {
            display: inline-block;
            margin-top: 14px;
            padding: 8px 16px;
            background-color: #ffffff;
            color: #d93025;
            border: 1px solid #fad2cf;
            border-radius: 8px;
            font-size: 12px;
            font-weight: 600;
            text-decoration: none;
            cursor: pointer;
            transition: all 0.2s ease;
          }
          .btn-reset:hover {
            background-color: #fce8e6;
          }
        </style>
      </head>
      <body>
        <div class="card">
          <h2>Scan WhatsApp QR Code</h2>
          <div class="canvas-wrapper">
            <canvas id="canvas"></canvas>
          </div>
          <div class="instructions">
            <strong>How to link:</strong>
            <ol>
              <li>Open <strong>WhatsApp</strong> on your mobile phone</li>
              <li>Tap <strong>Settings (⚙️)</strong> or <strong>Menu (⋮)</strong></li>
              <li>Select <strong>Linked Devices</strong> &rarr; <strong>Link a Device</strong></li>
              <li>Point your camera at this QR code</li>
            </ol>
          </div>
          <p class="refresh-hint">🔄 This page automatically refreshes every 5 seconds.</p>
          <form action="/api/whatsapp/reset" method="POST">
            <button type="submit" class="btn-reset">🔄 Reset & Generate Fresh QR</button>
          </form>
          <script>
            QRCode.toCanvas(document.getElementById('canvas'), "${qr}", {
              width: 280,
              margin: 2,
              color: {
                dark: '#000000',
                light: '#ffffff'
              }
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

// Error Handler
app.use(errorHandler);

// Start Server & Subscriptions
async function startServer() {
  try {
    app.listen(PORT, () => {
      logger.info(`🚀 Pavsheer Foods WhatsApp Backend running on port ${PORT}`);
      logger.info(`Health check: http://localhost:${PORT}/health`);
      logger.info(`WhatsApp QR page: http://localhost:${PORT}/qr`);
    });

    // 1. Initialize WhatsApp connection (Supabase auth state)
    await connectToWhatsApp();

    // 2. Initialize Supabase Realtime Listener for new sales
    initOrderRealtimeListener();

  } catch (err) {
    logger.error({ err }, 'Fatal error during server startup');
    process.exit(1);
  }
}

startServer();

