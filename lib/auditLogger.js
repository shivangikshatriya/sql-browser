const fs = require('fs/promises');
const path = require('path');

const LOG_DIR = path.join(__dirname, '..', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'activity-history.jsonl');
const authSessions = new Map();
const dbSessions = new Map();
const recentEvents = [];
const RECENT_EVENTS_MAX = 5000;

function nowIso() {
  return new Date().toISOString();
}

function buildSessionToken(prefix) {
  return prefix + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
}

function sqlPreview(sql) {
  if (!sql || typeof sql !== 'string') return '';
  return sql.replace(/\s+/g, ' ').trim().slice(0, 1000);
}

async function appendEvent(event) {
  const record = {
    ts: nowIso(),
    ...event
  };

  recentEvents.push(record);
  if (recentEvents.length > RECENT_EVENTS_MAX) {
    recentEvents.shift();
  }

  try {
    await fs.mkdir(LOG_DIR, { recursive: true });
    await fs.appendFile(LOG_FILE, JSON.stringify(record) + '\n', 'utf8');
  } catch (err) {
    // Audit logging must never break request flow.
    console.error('[audit] append failed:', err.message);
  }
}

function startAuthSession(user) {
  const authSessionId = buildSessionToken('auth');
  authSessions.set(authSessionId, {
    authSessionId,
    userId: user.id,
    username: user.username,
    role: user.role,
    loginAt: Date.now()
  });
  appendEvent({
    type: 'login_success',
    authSessionId,
    userId: user.id,
    username: user.username,
    role: user.role
  });
  return authSessionId;
}

function endAuthSession(authSessionId, reason, user) {
  if (!authSessionId) return;
  const session = authSessions.get(authSessionId);
  const endedAt = Date.now();
  const durationMs = session ? Math.max(0, endedAt - session.loginAt) : null;
  appendEvent({
    type: 'logout',
    authSessionId,
    reason: reason || 'logout',
    userId: (session && session.userId) || (user && user.id) || null,
    username: (session && session.username) || (user && user.username) || null,
    role: (session && session.role) || (user && user.role) || null,
    loginAt: session ? new Date(session.loginAt).toISOString() : null,
    logoutAt: new Date(endedAt).toISOString(),
    durationMs
  });
  authSessions.delete(authSessionId);
}

function startDbSession(dbSessionId, user, cfg) {
  if (!dbSessionId) return;
  dbSessions.set(dbSessionId, {
    dbSessionId,
    username: user && user.username,
    role: user && user.role,
    connectedAt: Date.now(),
    host: cfg && cfg.host,
    database: (cfg && cfg.database) || null
  });
  appendEvent({
    type: 'db_connect',
    dbSessionId,
    username: user && user.username,
    role: user && user.role,
    host: cfg && cfg.host,
    port: cfg && cfg.port,
    database: (cfg && cfg.database) || null
  });
}

function endDbSession(dbSessionId, reason, user) {
  if (!dbSessionId) return;
  const session = dbSessions.get(dbSessionId);
  const endedAt = Date.now();
  const durationMs = session ? Math.max(0, endedAt - session.connectedAt) : null;
  appendEvent({
    type: 'db_disconnect',
    dbSessionId,
    reason: reason || 'disconnect',
    username: (session && session.username) || (user && user.username) || null,
    role: (session && session.role) || (user && user.role) || null,
    connectedAt: session ? new Date(session.connectedAt).toISOString() : null,
    disconnectedAt: new Date(endedAt).toISOString(),
    durationMs,
    host: session && session.host,
    database: session && session.database
  });
  dbSessions.delete(dbSessionId);
}

function logAction(event) {
  appendEvent(event);
}

async function getAuditHistory(options) {
  const opts = options || {};
  const limit = Number.isFinite(opts.limit) ? Math.max(1, Math.min(opts.limit, 5000)) : 200;
  const username = opts.username || null;

  function keyOf(item) {
    return [
      item && item.ts ? item.ts : '',
      item && item.type ? item.type : '',
      item && item.username ? item.username : '',
      item && item.role ? item.role : '',
      item && item.sql ? item.sql : '',
      item && Number.isFinite(item.durationMs) ? item.durationMs : ''
    ].join('|');
  }

  function filterByUser(item) {
    return !username || item.username === username;
  }

  function sortByTsDesc(a, b) {
    const ta = Date.parse(a && a.ts ? a.ts : '') || 0;
    const tb = Date.parse(b && b.ts ? b.ts : '') || 0;
    return tb - ta;
  }

  function mergeAndLimit(fileEvents) {
    const merged = [];
    const seen = new Set();

    function pushUnique(item) {
      if (!item || !filterByUser(item)) return;
      const k = keyOf(item);
      if (seen.has(k)) return;
      seen.add(k);
      merged.push(item);
    }

    if (Array.isArray(fileEvents)) {
      fileEvents.forEach(pushUnique);
    }
    recentEvents.forEach(pushUnique);

    merged.sort(sortByTsDesc);
    return merged.slice(0, limit);
  }

  try {
    const content = await fs.readFile(LOG_FILE, 'utf8');
    const lines = content.trim() ? content.trim().split('\n') : [];
    const events = [];
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const item = JSON.parse(lines[i]);
        events.push(item);
      } catch (_err) {
        // Ignore malformed lines
      }
    }
    return mergeAndLimit(events);
  } catch (err) {
    if (err.code === 'ENOENT') return mergeAndLimit([]);
    throw err;
  }
}

module.exports = {
  startAuthSession,
  endAuthSession,
  startDbSession,
  endDbSession,
  logAction,
  getAuditHistory,
  sqlPreview
};
