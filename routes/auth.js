const express = require('express');
const bcrypt  = require('bcryptjs');
const jwt     = require('jsonwebtoken');

const config            = require('../config');
const { connectionStore } = require('../sessions');
const authMiddleware = require('../middleware/auth');
const { startAuthSession, endAuthSession, endDbSession, logAction } = require('../lib/auditLogger');

const router = express.Router();

const ORG_EMAIL_PATTERN = /^[^@\s]+@bajajfinserv\.in$/i;
const ADMIN_EMAILS = new Set([
  'shivangi.kshatriya@bajajfinserv.in',
  'swati.nugula@bajajfinserv.in',
  'shubham.nemade@bajajfinserv.in',
  'ajay.singh@bajajfinserv.in'
]);

const ADMIN_PASSWORD_HASH = bcrypt.hashSync(process.env.ADMIN_PASS || 'Admin@1234', 10);
const USER_PASSWORD_HASH  = bcrypt.hashSync(process.env.APP_PASS || 'User@1234', 10);

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function buildUserFromEmail(email) {
  const isAdmin = ADMIN_EMAILS.has(email);
  const id = isAdmin ? Array.from(ADMIN_EMAILS).indexOf(email) + 1 : 1000;
  return {
    id,
    username: email,
    role: isAdmin ? 'admin' : 'user'
  };
}

// ── POST /api/auth/login ──────────────────────────────────────────────────────
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    const email = normalizeEmail(username);

    if (!username || !password ||
        typeof username !== 'string' || typeof password !== 'string') {
      logAction({ type: 'login_failed', username: email || null, reason: 'missing_credentials' });
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    if (!ORG_EMAIL_PATTERN.test(email)) {
      logAction({ type: 'login_failed', username: email, reason: 'outside_org' });
      return res.status(403).json({ error: 'This user is from outside the organisation.' });
    }

    const user = buildUserFromEmail(email);
    const hashForRole = user.role === 'admin' ? ADMIN_PASSWORD_HASH : USER_PASSWORD_HASH;

    // Always run bcrypt compare to prevent timing attacks
    const dummyHash = '$2a$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ123456';
    const hashToCompare = hashForRole || dummyHash;
    const isValid = await bcrypt.compare(password, hashToCompare);

    if (!isValid) {
      logAction({ type: 'login_failed', username: email, reason: 'invalid_credentials' });
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const authSessionId = startAuthSession(user);

    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role, authSessionId },
      config.JWT_SECRET,
      { expiresIn: config.JWT_EXPIRY }
    );

    return res.json({
      token,
      user: { id: user.id, username: user.username, role: user.role }
    });

  } catch (err) {
    console.error('Login error:', err);
    logAction({ type: 'login_failed', reason: 'server_error', detail: err.message });
    return res.status(500).json({ error: 'Login failed. Please try again.' });
  }
});

// ── POST /api/auth/logout ─────────────────────────────────────────────────────
router.post('/logout', authMiddleware, (req, res) => {
  // Clean up any server-side DB connection associated with this session
  const { sessionId } = req.body;
  if (sessionId && connectionStore.has(sessionId)) {
    connectionStore.delete(sessionId);
    endDbSession(sessionId, 'logout', req.user);
  }
  endAuthSession(req.user && req.user.authSessionId, 'logout', req.user);
  return res.json({ message: 'Logged out successfully.' });
});

module.exports = router;
