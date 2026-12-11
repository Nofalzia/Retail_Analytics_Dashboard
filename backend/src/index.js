/**
 * src/index.js
 * ──────────────────────────────────────────────────────────────────────────────
 * Retail Analytics Dashboard — Express API Server
 * Phase 2: Backend Foundation
 *
 * Route map:
 *   POST /api/auth/login           — issue JWT (Phase 2)
 *   GET  /api/overview             — BusinessOwnerDashboard data
 *   GET  /api/alerts               — anomaly alerts (StoreManagerDashboard)
 *   PATCH /api/alerts/:id/ack      — acknowledge alert
 *   PATCH /api/alerts/:id/dismiss  — dismiss alert
 *   GET  /api/stockout             — stockout prediction
 *   GET  /api/forecast             — per-product daily demand forecast
 *   POST /api/upload               — CSV/XLSX file ingest
 *   GET  /api/upload/:jobId/status — poll ingest job progress
 * ──────────────────────────────────────────────────────────────────────────────
 */

import 'dotenv/config';
import express          from 'express';
import cors             from 'cors';
import helmet           from 'helmet';
import rateLimit        from 'express-rate-limit';
import pool             from './db/pool.js';
import overviewRouter   from './routes/overview.js';
import alertsRouter     from './routes/alerts.js';
import stockoutRouter   from './routes/stockout.js';
import forecastRouter   from './routes/forecast.js';
import uploadRouter     from './routes/upload.js';
import recommendationsRouter from './routes/recommendations.js';
import { requireAuth } from './middleware/auth.js';
import { demoGuard } from './middleware/demoGuard.js';

const app  = express();
const PORT = process.env.PORT || 3001;

// ── Security middleware ────────────────────────────────────────────────────────
app.use(helmet());

// Hosted deployments commonly terminate TLS at a reverse proxy and forward
// the original client IP. Trust the first proxy hop so express-rate-limit
// can key limits by X-Forwarded-For instead of rejecting the header.
app.set('trust proxy', 1);

// CORS — accepts a comma-separated list of allowed frontend origins so local dev
// (http://localhost:5173) and the deployed Vercel app can both be listed, e.g.
//   CORS_ORIGIN=http://localhost:5173,https://retail-analytics-saas.vercel.app
const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5173')
  .split(',')
  .map((o) => o.trim());

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PATCH', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-tenant-id'],
}));

// ── Rate limiting ─────────────────────────────────────────────────────────────
// Two limiters, deliberately different, both in the same express-rate-limit
// style used before:
//
//   * general — a generous ceiling on /api so ordinary use (including a client
//     polling a long-running import) never trips it. RATE_LIMIT_MAX overrides.
//   * login   — a strict ceiling on POST /api/auth/login only, to blunt
//     credential stuffing. 20/15min is plenty for a human, far too little for
//     an attacker.
//
// GET /api/upload/:jobId/status is exempt from the general limiter: a client
// polling a 10-minute, 1M-row import every second would otherwise exhaust the
// budget and get 429s on a request that costs one indexed SELECT.
// /health is registered outside both limiters so monitoring always works.
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

const generalLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: Number(process.env.RATE_LIMIT_MAX) || 3000,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === 'GET'
    && /^(\/api)?\/upload\/[^/]+\/status\/?$/.test(req.path),
});

const loginLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'RATE_LIMITED',
    message: 'Too many login attempts. Please wait a few minutes.',
  },
});

app.use('/api', generalLimiter);
app.use('/api/auth/login', loginLimiter);

app.use(express.json({ limit: '1mb' }));

// ── Health check (no auth required) ──────────────────────────────────────────
app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.json({ status: 'ok', database: 'connected', timestamp: new Date().toISOString() });
  } catch {
    return res.status(503).json({ status: 'error', database: 'disconnected' });
  }
});

// ── API routes ────────────────────────────────────────────────────────────────
app.use('/api/overview', requireAuth, demoGuard, overviewRouter);
app.use('/api/alerts',   requireAuth, demoGuard, alertsRouter);
app.use('/api/stockout', requireAuth, demoGuard, stockoutRouter);
app.use('/api/forecast', requireAuth, demoGuard, forecastRouter);
app.use('/api/upload',   requireAuth, demoGuard, uploadRouter);
app.use('/api/recommendations', requireAuth, demoGuard, recommendationsRouter);

// ── Minimal auth endpoint ─────────────────────────────────────────────────────
// A full auth system is out of Phase 2 scope, but we need something to issue
// tokens for testing. Replace with a proper registration/login flow in Phase 3.
import jwt       from 'jsonwebtoken';
import bcrypt    from 'bcryptjs';
import { query } from './db/pool.js';

app.post('/api/auth/login', async (req, res) => {
  const { email, password, tenantSlug } = req.body;

  if (!email || !password || !tenantSlug) {
    return res.status(400).json({ error: 'MISSING_FIELDS', message: 'email, password, and tenantSlug are required.' });
  }

  try {
    const { rows } = await query(
      `SELECT u.id, u.password_hash, u.role, u.store_id, u.tenant_id,
              t.name AS tenant_name, t.slug AS tenant_slug, t.brand_accent
       FROM users u
       JOIN tenants t ON t.id = u.tenant_id
       WHERE u.email = $1 AND t.slug = $2 AND u.is_active = TRUE AND t.is_active = TRUE`,
      [email.toLowerCase(), tenantSlug],
    );

    if (rows.length === 0) {
      return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect.' });
    }

    const user = rows[0];
    const passwordMatch = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatch) {
      return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect.' });
    }

    // Update last login timestamp
    await query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [user.id]);

    const token = jwt.sign(
      {
        sub:      user.id,
        tenantId: user.tenant_id,
        role:     user.role,
        storeId:  user.store_id,
      },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' },
    );

    // Branding for the signed-in store's own UI (additive: the existing token,
    // role and tenantId fields are unchanged, and the JWT payload is untouched).
    // brandAccent is null when no brand colour has been configured for the tenant.
    const tenant = {
      name:        user.tenant_name,
      slug:        user.tenant_slug,
      brandAccent: user.brand_accent ?? null,
    };

    return res.json({ token, role: user.role, tenantId: user.tenant_id, tenant });
  } catch (err) {
    console.error('[auth/login] Error:', err.message);
    return res.status(500).json({ error: 'INTERNAL_ERROR' });
  }
});

// ── 404 handler ───────────────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ error: 'NOT_FOUND', message: 'Route does not exist.' });
});

// ── Global error handler ──────────────────────────────────────────────────────
// Catches any unhandled errors thrown by route handlers.
// Never leaks stack traces to the client in production.
app.use((err, _req, res, _next) => {
  console.error('[server] Unhandled error:', err.message, err.stack);

  // Multer file size error
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({
      error: 'FILE_TOO_LARGE',
      message: `File exceeds the ${process.env.MAX_FILE_SIZE_MB || 60}MB limit.`,
    });
  }

  if (err.message && err.message.startsWith('Unsupported file type:')) {
    return res.status(400).json({
      error: 'FILE_TYPE_NOT_ALLOWED',
      message: err.message,
    });
  }

  return res.status(500).json({
    error: 'INTERNAL_ERROR',
    message: process.env.NODE_ENV === 'production'
      ? 'An unexpected error occurred.'
      : err.message,
  });
});

// ── Start server ──────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n✅ Retail Analytics API running on port ${PORT}`);
  console.log(`   Environment : ${process.env.NODE_ENV || 'development'}`);
  console.log(`   CORS origin : ${process.env.CORS_ORIGIN || 'http://localhost:5173'}`);
  console.log(`   Health check: http://localhost:${PORT}/health\n`);
});

export default app;
