const express = require('express');
const path    = require('path');
const cors    = require('cors');

const { PORT } = require('./config');
const authRoutes = require('./routes/auth');
const dbRoutes   = require('./routes/database');

const app = express();

// ── Security & Body Parsing ──────────────────────────────────────────────────
app.use(express.json({ limit: '1mb' }));
app.use(cors({
  origin: process.env.ALLOWED_ORIGIN || `http://localhost:${PORT}`,
  credentials: true
}));

// ── Static frontend ──────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'public')));

// ── API Routes ───────────────────────────────────────────────────────────────
app.use('/api/auth', authRoutes);
app.use('/api/db',   dbRoutes);

// ── SPA catch-all ────────────────────────────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Global error handler ─────────────────────────────────────────────────────
app.use((err, req, res, _next) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Internal server error.' });
});

app.listen(PORT, () => {
  console.log(`\n  MySQL Browser  →  http://localhost:${PORT}`);
  console.log(`  Login format   →  xyz@bajajfinserv.in`);
  console.log(`  Access model   →  Admin emails get UPDATE, others are read-only\n`);
});
