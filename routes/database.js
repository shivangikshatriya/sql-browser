const express        = require('express');
const mysql          = require('mysql2/promise');
const authMiddleware = require('../middleware/auth');
const { connectionStore } = require('../sessions');
const { MAX_ROWS, QUERY_TIMEOUT } = require('../config');
const { startDbSession, endDbSession, logAction, getAuditHistory, sqlPreview } = require('../lib/auditLogger');

const router = express.Router();
const undoStore = new Map();
const liveQueryHistory = [];

function historyKey(item) {
  return [
    item && item.ts ? item.ts : '',
    item && item.type ? item.type : '',
    item && item.username ? item.username : '',
    item && item.role ? item.role : '',
    item && item.sql ? item.sql : '',
    item && Number.isFinite(item.durationMs) ? item.durationMs : ''
  ].join('|');
}

function pushLiveQueryEvent(event) {
  const record = {
    ts: new Date().toISOString(),
    ...event
  };
  liveQueryHistory.push(record);
  if (liveQueryHistory.length > 5000) {
    liveQueryHistory.shift();
  }
}

function mergeHistorySources(primaryEvents, limit) {
  const merged = [];
  const seen = new Set();

  function pushUnique(item) {
    if (!item) return;
    const key = historyKey(item);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(item);
  }

  (Array.isArray(primaryEvents) ? primaryEvents : []).forEach(pushUnique);
  liveQueryHistory.forEach(pushUnique);

  merged.sort(function (a, b) {
    const ta = Date.parse(a && a.ts ? a.ts : '') || 0;
    const tb = Date.parse(b && b.ts ? b.ts : '') || 0;
    return tb - ta;
  });

  return merged.slice(0, limit);
}

function getUndoStack(sessionId) {
  if (!undoStore.has(sessionId)) {
    undoStore.set(sessionId, []);
  }
  return undoStore.get(sessionId);
}

function pushUndoAction(sessionId, action) {
  const stack = getUndoStack(sessionId);
  stack.push(action);
  // Keep only recent actions to avoid unbounded growth.
  if (stack.length > 50) {
    stack.shift();
  }
}

function popUndoAction(sessionId) {
  const stack = getUndoStack(sessionId);
  return stack.pop() || null;
}

function peekUndoAction(sessionId) {
  const stack = getUndoStack(sessionId);
  return stack.length ? stack[stack.length - 1] : null;
}

// All /api/db routes require a valid JWT
router.use(authMiddleware);

// ── SQL Read-Only Validator ───────────────────────────────────────────────────
/**
 * Role-aware whitelist/blacklist validator.
 * user  -> read-only only
 * admin -> read-only + UPDATE (no INSERT/DELETE)
 */
function validateQuery(sql, role) {
  const stripped = sql
    .replace(/--[^\n]*/g, ' ')           // remove -- comments
    .replace(/\/\*[\s\S]*?\*\//g, ' ')   // remove /* */ comments
    .replace(/\s+/g, ' ')
    .trim();

  if (!stripped) {
    return { valid: false, reason: 'Empty query.' };
  }

  const firstWord = stripped.split(/\s+/)[0].toUpperCase();
  const READ_ONLY_FIRST = ['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'USE', 'WITH'];
  const ADMIN_EXTRA_FIRST = ['UPDATE'];
  const isAdmin = role === 'admin';
  const allowedFirst = isAdmin ? READ_ONLY_FIRST.concat(ADMIN_EXTRA_FIRST) : READ_ONLY_FIRST;

  if (!allowedFirst.includes(firstWord)) {
    const modeHelp = isAdmin
      ? 'Allowed for admin: SELECT, SHOW, DESCRIBE, EXPLAIN, USE, WITH, UPDATE.'
      : 'Allowed for user: SELECT, SHOW, DESCRIBE, EXPLAIN, USE, WITH.';
    return {
      valid: false,
      reason: `"${firstWord}" is not permitted. ` +
        modeHelp + ' DELETE and schema-changing statements are disabled.'
    };
  }

  // Always blocked for every role (including admin)
  const ALWAYS_BLOCKED = /\b(DELETE|DROP|TRUNCATE|CREATE|ALTER|GRANT|REVOKE|REPLACE|MERGE|RENAME|LOCK|UNLOCK|CALL|EXECUTE|LOAD\s+DATA|IMPORT)\b/i;
  const alwaysMatch = stripped.match(ALWAYS_BLOCKED);
  if (alwaysMatch) {
    return {
      valid: false,
      reason: `"${alwaysMatch[0].toUpperCase()}" is not permitted. DELETE and destructive/schema-changing operations are disabled.`
    };
  }

  // Non-admin cannot run UPDATE operations
  if (!isAdmin) {
    const USER_BLOCKED = /\bUPDATE\b/i;
    const userMatch = stripped.match(USER_BLOCKED);
    if (userMatch) {
      return {
        valid: false,
        reason: `"${userMatch[0].toUpperCase()}" is admin-only. Your account is read-only.`
      };
    }
  }

  // Defense-in-depth scan for blocked tokens inside complex statements.
  const match = stripped.match(ALWAYS_BLOCKED);
  if (match) {
    return {
      valid: false,
      reason: `"${match[0].toUpperCase()}" operation detected. This operation is not permitted.`
    };
  }

  return { valid: true };
}

function stripTrailingSemicolon(sql) {
  return String(sql || '').replace(/;\s*$/, '');
}

function hasLimitClause(sql) {
  return /\blimit\s+\d+(\s*,\s*\d+)?\b/i.test(sql);
}

function getFirstWord(sql) {
  const stripped = String(sql || '')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped ? stripped.split(/\s+/)[0].toUpperCase() : '';
}

function isShowDatabasesQuery(sql) {
  const normalized = String(sql || '')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

  return /^SHOW\s+DATABASES(\s+LIKE\s+.+|\s+WHERE\s+.+)?$/.test(normalized);
}

function isDefaultTablePreviewQuery(sql) {
  const normalized = stripTrailingSemicolon(String(sql || '').replace(/\s+/g, ' ').trim());
  return /^SELECT\s+\*\s+FROM\s+`[a-zA-Z0-9_$\-]+`\.`[a-zA-Z0-9_$\-]+`$/i.test(normalized);
}

function parseInsertTarget(sql) {
  const stripped = String(sql || '')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const match = stripped.match(/^INSERT\s+INTO\s+(?:`?([a-zA-Z0-9_$\-]+)`?\.)?`?([a-zA-Z0-9_$\-]+)`?/i);
  if (!match) return null;
  return {
    database: match[1] || null,
    table: match[2]
  };
}

function parseUpdateTarget(sql) {
  const stripped = String(sql || '')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const match = stripped.match(
    /^UPDATE\s+(?:`?([a-zA-Z0-9_$\-]+)`?\.)?`?([a-zA-Z0-9_$\-]+)`?\s+SET\s+(.+?)\s+WHERE\s+(.+)$/i
  );
  if (!match) return null;

  return {
    database: match[1] || null,
    table: match[2],
    setClause: match[3],
    whereTail: match[4]
  };
}

function splitSqlCsv(segment) {
  const parts = [];
  let current = '';
  let quote = '';
  let depth = 0;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    const prev = i > 0 ? segment[i - 1] : '';

    if (quote) {
      current += ch;
      if (ch === quote && prev !== '\\') {
        quote = '';
      }
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === '(') {
      depth += 1;
      current += ch;
      continue;
    }

    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }

    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }

    current += ch;
  }

  if (current.trim()) {
    parts.push(current.trim());
  }

  return parts;
}

function normalizeSqlIdentifier(name) {
  return String(name || '').trim().replace(/^`|`$/g, '').toLowerCase();
}

function parseSqlLiteralValue(rawValue) {
  const value = String(rawValue || '').trim();
  if (!value || /^null$/i.test(value)) return null;

  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
    return value.slice(1, -1).replace(/\\'/g, "'").replace(/\\"/g, '"');
  }

  if (/^-?\d+$/.test(value)) {
    return Number(value);
  }

  if (/^-?\d+\.\d+$/.test(value)) {
    return Number(value);
  }

  return value;
}

function parseInsertPrimaryKeyValues(sql, pkColumn) {
  // Normalise whitespace so multiline SQL becomes a single line for matching
  const stripped = stripTrailingSemicolon(
    String(sql || '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()
  );
  const match = stripped.match(
    /^INSERT\s+INTO\s+(?:`?[a-zA-Z0-9_$\-]+`?\.)?`?[a-zA-Z0-9_$\-]+`?\s*\(([^)]+)\)\s*VALUES\s*([\s\S]+)$/i
  );
  if (!match) {
    console.error('[undo] parseInsertPrimaryKeyValues: regex did not match sql:', stripped.slice(0, 200));
    return [];
  }

  const columns = splitSqlCsv(match[1]).map(normalizeSqlIdentifier);
  const pkIndex = columns.indexOf(normalizeSqlIdentifier(pkColumn));
  if (pkIndex === -1) return [];

  const tuples = [];
  const valuesSql = match[2];
  let quote = '';
  let depth = 0;
  let tupleStart = -1;

  for (let i = 0; i < valuesSql.length; i += 1) {
    const ch = valuesSql[i];
    const prev = i > 0 ? valuesSql[i - 1] : '';

    if (quote) {
      if (ch === quote && prev !== '\\') {
        quote = '';
      }
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }

    if (ch === '(') {
      if (depth === 0) {
        tupleStart = i + 1;
      }
      depth += 1;
      continue;
    }

    if (ch === ')') {
      depth -= 1;
      if (depth === 0 && tupleStart >= 0) {
        tuples.push(valuesSql.slice(tupleStart, i));
        tupleStart = -1;
      }
    }
  }

  return tuples
    .map((tupleSql) => splitSqlCsv(tupleSql)[pkIndex])
    .filter((value) => value !== undefined)
    .map(parseSqlLiteralValue)
    .filter((value) => value !== null && value !== '');
}

async function buildInsertUndoAction(conn, executableSql, fallbackDatabase, sessionCfg, resultObj) {
  const target = parseInsertTarget(executableSql);
  if (!target || !target.table) {
    console.error('[undo] buildInsertUndoAction: could not parse INSERT target from sql');
    return null;
  }

  const dbName = target.database || fallbackDatabase || (sessionCfg && sessionCfg.database) || null;
  if (!dbName || !isValidIdentifier(dbName) || !isValidIdentifier(target.table)) {
    console.error('[undo] buildInsertUndoAction: invalid dbName or table', { dbName, table: target.table });
    return null;
  }

  const insertId = Number(resultObj && resultObj.insertId);
  const affectedRows = Number(resultObj && resultObj.affectedRows);
  if (!Number.isFinite(affectedRows) || affectedRows <= 0) {
    console.error('[undo] buildInsertUndoAction: affectedRows invalid', { affectedRows });
    return null;
  }

  const [pkRows] = await conn.execute(
    `SELECT COLUMN_NAME
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
        AND COLUMN_KEY = 'PRI'
      ORDER BY ORDINAL_POSITION`,
    [dbName, target.table]
  );

  // Safe rollback is supported only for single-column primary key inserts.
  if (!Array.isArray(pkRows) || pkRows.length !== 1 || !pkRows[0].COLUMN_NAME) {
    console.error('[undo] buildInsertUndoAction: PK lookup failed', { pkRows });
    return null;
  }

  const pkColumn = pkRows[0].COLUMN_NAME;
  if (!isValidIdentifier(pkColumn)) {
    console.error('[undo] buildInsertUndoAction: pkColumn failed identifier check', { pkColumn });
    return null;
  }

  let ids = [];
  if (Number.isFinite(insertId) && insertId > 0 && Number.isFinite(affectedRows) && affectedRows > 0) {
    for (let i = 0; i < affectedRows; i += 1) {
      ids.push(insertId + i);
    }
  } else {
    ids = parseInsertPrimaryKeyValues(executableSql, pkColumn);
    console.log('[undo] buildInsertUndoAction: parsed explicit PK ids', { pkColumn, ids });
  }

  if (!ids.length) {
    console.error('[undo] buildInsertUndoAction: no PK ids resolved', { insertId, affectedRows, pkColumn });
    return null;
  }

  const placeholders = ids.map(() => '?').join(', ');
  const undoSql =
    'DELETE FROM `' + dbName + '`.`' + target.table + '` ' +
    'WHERE `' + pkColumn + '` IN (' + placeholders + ')';

  return {
    kind: 'insert',
    sql: undoSql,
    params: ids,
    description: 'Rollback INSERT on ' + dbName + '.' + target.table
  };
}

async function buildUpdateUndoAction(conn, executableSql, fallbackDatabase, sessionCfg) {
  const target = parseUpdateTarget(executableSql);
  if (!target || !target.table || !target.whereTail) return null;

  const dbName = target.database || fallbackDatabase || (sessionCfg && sessionCfg.database) || null;
  if (!dbName || !isValidIdentifier(dbName) || !isValidIdentifier(target.table)) return null;

  const [pkRows] = await conn.execute(
    `SELECT COLUMN_NAME
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
        AND COLUMN_KEY = 'PRI'
      ORDER BY ORDINAL_POSITION`,
    [dbName, target.table]
  );

  // Safe rollback is supported only for single-column primary key updates.
  if (!Array.isArray(pkRows) || pkRows.length !== 1 || !pkRows[0].COLUMN_NAME) {
    return null;
  }

  const pkColumn = pkRows[0].COLUMN_NAME;
  if (!isValidIdentifier(pkColumn)) return null;

  // If update modifies primary key, automatic rollback can be unsafe.
  const pkSetRegex = new RegExp('(^|\\s|,|`)'+ pkColumn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +'(`?\\s*=)', 'i');
  if (pkSetRegex.test(target.setClause)) {
    return null;
  }

  const [colRows] = await conn.execute(
    `SELECT COLUMN_NAME
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
      ORDER BY ORDINAL_POSITION`,
    [dbName, target.table]
  );

  const allColumns = (colRows || [])
    .map(r => r.COLUMN_NAME)
    .filter(name => isValidIdentifier(name));

  const restoreColumns = allColumns.filter(name => name !== pkColumn);
  if (!restoreColumns.length) return null;

  const hasLimit = /\blimit\b/i.test(target.whereTail);
  const snapshotSql =
    'SELECT * FROM `' + dbName + '`.`' + target.table + '` WHERE ' + target.whereTail +
    (hasLimit ? '' : ' LIMIT 200');

  const [beforeRows] = await conn.query(snapshotSql);
  if (!Array.isArray(beforeRows) || beforeRows.length === 0) {
    return null;
  }

  const setSql = restoreColumns.map(col => '`' + col + '` = ?').join(', ');
  const stepSql =
    'UPDATE `' + dbName + '`.`' + target.table + '` SET ' + setSql +
    ' WHERE `' + pkColumn + '` = ? LIMIT 1';

  const steps = beforeRows.map((row) => ({
    sql: stepSql,
    params: restoreColumns.map(col => row[col]).concat([row[pkColumn]])
  }));

  if (!steps.length) return null;

  return {
    kind: 'update',
    steps,
    description: 'Rollback UPDATE on ' + dbName + '.' + target.table
  };
}

// ── Helper: create a fresh MySQL connection from stored session config ─────────
async function getConnection(sessionId) {
  const cfg = connectionStore.get(sessionId);
  if (!cfg) {
    const err = new Error('No active database connection. Please connect first.');
    err.status = 400;
    throw err;
  }
  return mysql.createConnection({
    host:           cfg.host,
    port:           cfg.port,
    user:           cfg.user,
    password:       cfg.password,
    database:       cfg.database || undefined,
    connectTimeout: QUERY_TIMEOUT,
    ssl:            cfg.ssl ? { rejectUnauthorized: false } : undefined
  });
}

// ── Helper: sanitise a bare identifier (db / table name in URL params) ────────
function isValidIdentifier(name) {
  return /^[a-zA-Z0-9_$\-]+$/.test(name);
}

// ── POST /api/db/connect ──────────────────────────────────────────────────────
router.post('/connect', async (req, res) => {
  let cfg;
  try {
    const { host, port, user, password, database, connectionString, ssl } = req.body;

    if (connectionString) {
      // Parse  mysql://user:pass@host:port/database
      let url;
      try { url = new URL(connectionString); } catch {
        return res.status(400).json({ error: 'Invalid connection string format. Expected: mysql://user:pass@host:port/database' });
      }
      if (!['mysql:', 'mysql2:'].includes(url.protocol)) {
        return res.status(400).json({ error: 'Connection string must use the mysql:// protocol.' });
      }
      cfg = {
        host:     url.hostname,
        port:     parseInt(url.port, 10) || 3306,
        user:     decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        database: url.pathname.replace(/^\//, '') || null,
        ssl:      false
      };
    } else {
      if (!host || !user) {
        return res.status(400).json({ error: 'Host and User are required.' });
      }
      cfg = {
        host:     String(host).trim(),
        port:     parseInt(port, 10) || 3306,
        user:     String(user).trim(),
        password: password ? String(password) : '',
        database: database ? String(database).trim() : null,
        ssl:      ssl || false
      };
    }

    if (cfg.port < 1 || cfg.port > 65535) {
      return res.status(400).json({ error: 'Invalid port number (1–65535).' });
    }

    // Test connectivity
    const conn = await mysql.createConnection({
      host:           cfg.host,
      port:           cfg.port,
      user:           cfg.user,
      password:       cfg.password,
      database:       cfg.database || undefined,
      connectTimeout: 10000
    });
    await conn.ping();
    await conn.end();

    // Store config keyed by a unique session id
    const sessionId = `${req.user.id}_${Date.now()}`;
    connectionStore.set(sessionId, cfg);
    startDbSession(sessionId, req.user, cfg);

    return res.json({
      success: true,
      sessionId,
      message: `Connected to ${cfg.host}:${cfg.port} as ${cfg.user}.`,
      info: { host: cfg.host, port: cfg.port, user: cfg.user, database: cfg.database }
    });

  } catch (err) {
    logAction({
      type: 'db_connect_failed',
      username: req.user && req.user.username,
      role: req.user && req.user.role,
      host: cfg && cfg.host,
      port: cfg && cfg.port,
      database: cfg && cfg.database,
      error: err.message,
      code: err.code || null
    });
    const msg =
      err.code === 'ER_ACCESS_DENIED_ERROR' ? 'Access denied. Check username and password.' :
      err.code === 'ECONNREFUSED'           ? 'Connection refused. Verify host and port.' :
      err.code === 'ENOTFOUND'              ? 'Host not found. Check the hostname.' :
      err.code === 'ETIMEDOUT'              ? 'Connection timed out.' :
      `Connection failed: ${err.message}`;
    return res.status(400).json({ error: msg });
  }
});

// ── POST /api/db/disconnect ───────────────────────────────────────────────────
router.post('/disconnect', (req, res) => {
  const { sessionId } = req.body;
  if (sessionId) connectionStore.delete(sessionId);
  if (sessionId) undoStore.delete(sessionId);
  endDbSession(sessionId, 'disconnect', req.user);
  return res.json({ success: true });
});

// ── GET /api/db/activity-history ─────────────────────────────────────────────
router.get('/activity-history', async (req, res) => {
  try {
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit) ? requestedLimit : 200;
    const events = await getAuditHistory({ limit, username: null });
    const mergedEvents = mergeHistorySources(events, limit);
    const filteredEvents = mergedEvents.filter((ev) => {
      const sql = ev && typeof ev.sql === 'string' ? ev.sql : '';
      // Hide hardcoded table-preview queries from activity output, even if old entries exist.
      if (ev && ev.type === 'view_query' && isDefaultTablePreviewQuery(sql)) {
        return false;
      }
      return true;
    });
    return res.json({ events: filteredEvents });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load activity history.' });
  }
});

// ── POST /api/db/undo-last ───────────────────────────────────────────────────
router.post('/undo-last', async (req, res) => {
  const sessionId = req.headers['x-session-id'] || req.body.sessionId;
  const role = (req.user && req.user.role) ? req.user.role : 'user';
  const t0 = Date.now();

  if (!sessionId || !connectionStore.has(sessionId)) {
    logAction({ type: 'undo_failed', username: req.user && req.user.username, role, sessionId, reason: 'no_active_connection' });
    return res.status(400).json({ error: 'No active connection. Please connect first.' });
  }
  if (role !== 'admin') {
    logAction({ type: 'undo_failed', username: req.user && req.user.username, role, sessionId, reason: 'forbidden' });
    return res.status(403).json({ error: 'Undo is available only for admin write actions.' });
  }

  const action = peekUndoAction(sessionId);
  if (!action) {
    logAction({ type: 'undo_failed', username: req.user && req.user.username, role, sessionId, reason: 'no_action' });
    return res.status(400).json({ error: 'Nothing to rollback.' });
  }

  let conn;
  try {
    conn = await getConnection(sessionId);

    let affectedRows = 0;
    if (Array.isArray(action.steps) && action.steps.length) {
      for (const step of action.steps) {
        const [stepResult] = await conn.execute(step.sql, step.params || []);
        affectedRows += Number(stepResult && stepResult.affectedRows) || 0;
      }
    } else {
      const [undoResult] = await conn.execute(action.sql, action.params || []);
      affectedRows = Number(undoResult && undoResult.affectedRows) || 0;
    }

    popUndoAction(sessionId);
    logAction({
      type: 'undo_success',
      username: req.user && req.user.username,
      role,
      sessionId,
      description: action.description || null,
      affectedRows,
      durationMs: Date.now() - t0
    });

    return res.json({
      success: true,
      message: action.description + ' completed.',
      affectedRows
    });
  } catch (err) {
    logAction({
      type: 'undo_failed',
      username: req.user && req.user.username,
      role,
      sessionId,
      reason: 'execution_error',
      error: err.message,
      durationMs: Date.now() - t0
    });
    return res.status(400).json({
      error: err.sqlMessage || err.message || 'Rollback failed.'
    });
  } finally {
    if (conn) await conn.end().catch(() => {});
  }
});

// ── GET /api/db/databases ─────────────────────────────────────────────────────
router.get('/databases', async (req, res) => {
  const sessionId = req.headers['x-session-id'];
  if (!sessionId || !connectionStore.has(sessionId)) {
    return res.status(400).json({ error: 'No active connection. Please connect first.' });
  }

  const sessionCfg = connectionStore.get(sessionId);
  if (sessionCfg && sessionCfg.database) {
    logAction({
      type: 'list_databases',
      username: req.user && req.user.username,
      role: req.user && req.user.role,
      sessionId,
      count: 1
    });
    return res.json({ databases: [sessionCfg.database] });
  }

  let conn;
  try {
    conn = await getConnection(sessionId);
    const [rows] = await conn.execute('SHOW DATABASES');
    logAction({
      type: 'list_databases',
      username: req.user && req.user.username,
      role: req.user && req.user.role,
      sessionId,
      count: rows.length
    });
    return res.json({ databases: rows.map(r => Object.values(r)[0]) });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  } finally {
    if (conn) await conn.end().catch(() => {});
  }
});

// ── GET /api/db/tables/:database ──────────────────────────────────────────────
router.get('/tables/:database', async (req, res) => {
  const sessionId = req.headers['x-session-id'];
  const { database } = req.params;

  if (!sessionId || !connectionStore.has(sessionId)) {
    return res.status(400).json({ error: 'No active connection.' });
  }
  if (!isValidIdentifier(database)) {
    return res.status(400).json({ error: 'Invalid database name.' });
  }

  let conn;
  try {
    conn = await getConnection(sessionId);
    // SHOW FULL TABLES is generally more reliable across permission setups.
    const [rows] = await conn.query('SHOW FULL TABLES FROM `' + database + '`');

    const tableKey = 'Tables_in_' + database;
    const normalized = rows.map((r) => ({
      name: r[tableKey],
      type: r.Table_type,
      rows: null
    }));

    logAction({
      type: 'list_tables',
      username: req.user && req.user.username,
      role: req.user && req.user.role,
      sessionId,
      database,
      count: normalized.length
    });

    return res.json({ tables: normalized });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  } finally {
    if (conn) await conn.end().catch(() => {});
  }
});

// ── GET /api/db/columns/:database/:table ──────────────────────────────────────
router.get('/columns/:database/:table', async (req, res) => {
  const sessionId = req.headers['x-session-id'];
  const { database, table } = req.params;

  if (!sessionId || !connectionStore.has(sessionId)) {
    return res.status(400).json({ error: 'No active connection.' });
  }
  if (!isValidIdentifier(database) || !isValidIdentifier(table)) {
    return res.status(400).json({ error: 'Invalid database or table name.' });
  }

  let conn;
  try {
    conn = await getConnection(sessionId);
    const [rows] = await conn.execute(
      `SELECT COLUMN_NAME    AS name,
              DATA_TYPE      AS type,
              IS_NULLABLE    AS nullable,
              COLUMN_KEY     AS \`key\`,
              COLUMN_DEFAULT AS \`default\`,
              EXTRA          AS extra
       FROM   information_schema.COLUMNS
       WHERE  TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER  BY ORDINAL_POSITION`,
      [database, table]
    );
    logAction({
      type: 'list_columns',
      username: req.user && req.user.username,
      role: req.user && req.user.role,
      sessionId,
      database,
      table,
      count: rows.length
    });
    return res.json({ columns: rows });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  } finally {
    if (conn) await conn.end().catch(() => {});
  }
});

// ── POST /api/db/query ────────────────────────────────────────────────────────
router.post('/query', async (req, res) => {
  const sessionId = req.headers['x-session-id'] || req.body.sessionId;
  const { sql, database, rowLimit, page } = req.body;
  const sessionCfg = connectionStore.get(sessionId);
  const role = (req.user && req.user.role) ? req.user.role : 'user';
  const t0 = Date.now();

  if (!sessionId || !connectionStore.has(sessionId)) {
    return res.status(400).json({ error: 'No active connection. Please connect first.' });
  }
  if (!sql || typeof sql !== 'string') {
    return res.status(400).json({ error: 'SQL query is required.' });
  }

  // ── READ-ONLY ENFORCEMENT ────────────────────────────────────────────────
  const validation = validateQuery(sql, role);
  if (!validation.valid) {
    logAction({
      type: 'query_blocked',
      username: req.user && req.user.username,
      role,
      sessionId,
      database: database || null,
      sql: sqlPreview(sql),
      reason: validation.reason
    });
    return res.status(403).json({ error: validation.reason });
  }

  // Optional limit: apply only when a client limit is provided or server cap is configured.
  const requestedLimit = Number.parseInt(rowLimit, 10);
  const requestedPage = Number.parseInt(page, 10);
  const hasRequestedLimit = Number.isFinite(requestedLimit) && requestedLimit > 0;
  const hasServerCap = Number.isFinite(MAX_ROWS) && MAX_ROWS > 0;
  const pageNumber = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  let effectiveLimit = null;

  if (hasRequestedLimit && hasServerCap) {
    effectiveLimit = Math.max(1, Math.min(requestedLimit, MAX_ROWS));
  } else if (hasRequestedLimit) {
    effectiveLimit = Math.max(1, requestedLimit);
  } else if (hasServerCap) {
    effectiveLimit = MAX_ROWS;
  }

  let conn;
  try {
    conn = await getConnection(sessionId);

    if (database) {
      if (!isValidIdentifier(database)) {
        return res.status(400).json({ error: 'Invalid schema name in request.' });
      }
      await conn.query('USE `' + database + '`');
    }

    let executableSql = stripTrailingSemicolon(sql);
    const firstWord = getFirstWord(executableSql);
    const isSelectLike = firstWord === 'SELECT' || firstWord === 'WITH';
    const userAlreadyLimited = hasLimitClause(executableSql);
    const skipActivityForDefaultQuery = isDefaultTablePreviewQuery(executableSql);

    // Prevent cross-database visibility: only expose the connected database.
    if (firstWord === 'SHOW' && isShowDatabasesQuery(executableSql)) {
      const activeDb = sessionCfg && sessionCfg.database ? sessionCfg.database : database;
      const rows = activeDb ? [{ Database: activeDb }] : [];
      return res.json({
        columns: ['Database'],
        rows,
        rowCount: rows.length,
        totalRows: rows.length,
        truncated: false,
        limitRows: effectiveLimit
      });
    }

    const shouldPaginate = Boolean(effectiveLimit && isSelectLike && !userAlreadyLimited);

    if (shouldPaginate) {
      const countSql = 'SELECT COUNT(*) AS totalRows FROM (' + executableSql + ') AS _sqlbr_count';
      const [countRows] = await conn.query(countSql);
      const totalRows = Number(countRows && countRows[0] && countRows[0].totalRows) || 0;
      const totalPages = Math.max(1, Math.ceil(totalRows / effectiveLimit));
      const safePage = Math.min(pageNumber, totalPages);
      const offset = (safePage - 1) * effectiveLimit;
      const pagedSql = executableSql + '\nLIMIT ' + effectiveLimit + ' OFFSET ' + offset;
      const [rows, fields] = await conn.execute(pagedSql);

      if (!skipActivityForDefaultQuery) {
        logAction({
          type: 'view_query',
          username: req.user && req.user.username,
          role,
          sessionId,
          database: database || (sessionCfg && sessionCfg.database) || null,
          sql: sqlPreview(sql),
          statementType: firstWord,
          rowCount: rows.length,
          totalRows,
          paginated: true,
          page: safePage,
          pageSize: effectiveLimit,
          durationMs: Date.now() - t0
        });
        pushLiveQueryEvent({
          type: 'view_query',
          username: req.user && req.user.username,
          role,
          sessionId,
          database: database || (sessionCfg && sessionCfg.database) || null,
          sql: sqlPreview(sql),
          statementType: firstWord,
          rowCount: rows.length,
          totalRows,
          paginated: true,
          page: safePage,
          pageSize: effectiveLimit,
          durationMs: Date.now() - t0
        });
      }

      return res.json({
        columns: fields ? fields.map(f => f.name) : [],
        rows,
        rowCount: rows.length,
        totalRows,
        truncated: safePage < totalPages,
        limitRows: effectiveLimit,
        paginated: true,
        page: safePage,
        pageSize: effectiveLimit,
        totalPages,
        hasPrevPage: safePage > 1,
        hasNextPage: safePage < totalPages
      });
    }

    let pendingUpdateUndoAction = null;
    let pendingUpdateUndoError = '';
    if (role === 'admin' && firstWord === 'UPDATE') {
      try {
        pendingUpdateUndoAction = await buildUpdateUndoAction(conn, executableSql, database, sessionCfg);
      } catch (prepErr) {
        pendingUpdateUndoError = prepErr.message;
      }
    }

    const [rows, fields] = await conn.execute(executableSql);

    if (Array.isArray(rows)) {
      const columns = fields ? fields.map(f => f.name) : [];
      if (!skipActivityForDefaultQuery) {
        logAction({
          type: 'view_query',
          username: req.user && req.user.username,
          role,
          sessionId,
          database: database || (sessionCfg && sessionCfg.database) || null,
          sql: sqlPreview(sql),
          statementType: firstWord,
          rowCount: rows.length,
          totalRows: rows.length,
          paginated: false,
          durationMs: Date.now() - t0
        });
        pushLiveQueryEvent({
          type: 'view_query',
          username: req.user && req.user.username,
          role,
          sessionId,
          database: database || (sessionCfg && sessionCfg.database) || null,
          sql: sqlPreview(sql),
          statementType: firstWord,
          rowCount: rows.length,
          totalRows: rows.length,
          paginated: false,
          durationMs: Date.now() - t0
        });
      }
      return res.json({
        columns,
        rows,
        rowCount: rows.length,
        totalRows: rows.length,
        truncated: false,
        limitRows: effectiveLimit,
        paginated: false,
        page: 1,
        pageSize: effectiveLimit,
        totalPages: 1,
        hasPrevPage: false,
        hasNextPage: false
      });
    }

    let undoAvailable = false;
    let undoNote = '';

    if (role === 'admin' && firstWord === 'INSERT') {
      try {
        const undoAction = await buildInsertUndoAction(conn, executableSql, database, sessionCfg, rows);
        if (undoAction) {
          pushUndoAction(sessionId, undoAction);
          undoAvailable = true;
          undoNote = 'Undo available for this INSERT.';
        } else {
          undoNote = 'Undo not available for this INSERT shape.';
        }
      } catch (undoErr) {
        undoNote = 'Undo preparation failed: ' + undoErr.message;
      }
    } else if (role === 'admin' && firstWord === 'UPDATE') {
      try {
        const affected = Number(rows && rows.affectedRows) || 0;
        if (affected > 0 && pendingUpdateUndoAction && Array.isArray(pendingUpdateUndoAction.steps) && pendingUpdateUndoAction.steps.length) {
          pushUndoAction(sessionId, pendingUpdateUndoAction);
          undoAvailable = true;
          undoNote = 'Undo available for this UPDATE.';
        } else if (affected === 0) {
          undoNote = 'No rows were updated; nothing to undo.';
        } else if (pendingUpdateUndoError) {
          undoNote = 'Undo preparation failed: ' + pendingUpdateUndoError;
        } else {
          undoNote = 'Undo not available for this UPDATE shape.';
        }
      } catch (undoErr) {
        undoNote = 'Undo preparation failed: ' + undoErr.message;
      }
    }

    // Non-SELECT results (INSERT/UPDATE/etc.)
    logAction({
      type: 'query_success',
      username: req.user && req.user.username,
      role,
      sessionId,
      database: database || (sessionCfg && sessionCfg.database) || null,
      sql: sqlPreview(sql),
      statementType: firstWord,
      affectedRows: rows && Number.isFinite(rows.affectedRows) ? rows.affectedRows : 0,
      insertId: rows && Number.isFinite(rows.insertId) ? rows.insertId : null,
      durationMs: Date.now() - t0
    });
    pushLiveQueryEvent({
      type: 'query_success',
      username: req.user && req.user.username,
      role,
      sessionId,
      database: database || (sessionCfg && sessionCfg.database) || null,
      sql: sqlPreview(sql),
      statementType: firstWord,
      affectedRows: rows && Number.isFinite(rows.affectedRows) ? rows.affectedRows : 0,
      insertId: rows && Number.isFinite(rows.insertId) ? rows.insertId : null,
      durationMs: Date.now() - t0
    });
    return res.json({
      columns: [],
      rows: [],
      rowCount: 0,
      affectedRows: rows && Number.isFinite(rows.affectedRows) ? rows.affectedRows : 0,
      insertId: rows && Number.isFinite(rows.insertId) ? rows.insertId : null,
      undoAvailable,
      undoNote
    });

  } catch (err) {
    logAction({
      type: 'query_failed',
      username: req.user && req.user.username,
      role,
      sessionId,
      database: database || (sessionCfg && sessionCfg.database) || null,
      sql: sqlPreview(sql),
      error: err.sqlMessage || err.message,
      code: err.code || null,
      sqlState: err.sqlState || null,
      durationMs: Date.now() - t0
    });
    pushLiveQueryEvent({
      type: 'query_failed',
      username: req.user && req.user.username,
      role,
      sessionId,
      database: database || (sessionCfg && sessionCfg.database) || null,
      sql: sqlPreview(sql),
      error: err.sqlMessage || err.message,
      code: err.code || null,
      sqlState: err.sqlState || null,
      durationMs: Date.now() - t0
    });
    return res.status(400).json({
      error:    err.sqlMessage || err.message || 'Query execution failed.',
      code:     err.code,
      sqlState: err.sqlState
    });
  } finally {
    if (conn) await conn.end().catch(() => {});
  }
});

module.exports = router;
