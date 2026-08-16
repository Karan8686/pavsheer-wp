const logger = require('../config/logger');

function errorHandler(err, req, res, next) {
  logger.error({ err, url: req.originalUrl, method: req.method }, 'Unhandled API request error');

  const statusCode = err.statusCode || 500;
  const message = err.message || 'Internal Server Error';

  res.status(statusCode).json({
    error: message,
    timestamp: new Date().toISOString(),
  });
}

module.exports = errorHandler;
