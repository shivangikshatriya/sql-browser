/**
 * Shared in-memory store for active MySQL connection configs.
 * Key: sessionId (string)
 * Value: { host, port, user, password, database, ssl }
 *
 * In production, use Redis or a persistent session store.
 */
const connectionStore = new Map();

module.exports = { connectionStore };
