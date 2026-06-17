const crypto = require('crypto');

module.exports = {
  // Use env variable in production, generate random secret for dev
  JWT_SECRET: process.env.JWT_SECRET || crypto.randomBytes(64).toString('hex'),
  JWT_EXPIRY: '8h',
  PORT: process.env.PORT || 3000,
  MAX_ROWS: 0,           // 0 disables server-side row cap (use client/UI limit or SQL LIMIT explicitly)
  QUERY_TIMEOUT: 30000   // Query timeout in milliseconds
};
