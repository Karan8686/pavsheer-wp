require('dotenv').config();
const express = require('express');
const cors = require('cors');
const logger = require('./config/logger');
const salesRouter = require('./routes/sales');
const errorHandler = require('./middleware/errorHandler');
const { connectToWhatsApp } = require('./whatsapp/connection');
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
