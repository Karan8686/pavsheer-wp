const logger = require('../config/logger');

function errorHandler(err, req, res, next) {
  logger.error({ err, url: req.originalUrl, method: req.method }, 'Unhandled API request error');

  if (res.headersSent) {
    return next(err);
  }

  const statusCode = Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 600
    ? err.statusCode
    : 500;

  const isProd = process.env.NODE_ENV === 'production';
  const message = statusCode >= 500 && isProd
    ? 'Internal Server Error'
    : (err.message || 'Internal Server Error');

  res.status(statusCode).json({
    error: message,
    timestamp: new Date().toISOString(),
  });
}

module.exports = errorHandler;
