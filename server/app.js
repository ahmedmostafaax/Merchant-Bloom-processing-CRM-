import express from 'express';
import { randomUUID } from 'node:crypto';
import { one } from './db.js';
import { attachUser, HttpError } from './http.js';
import { logAudit } from './audit.js';
import { assertConfig, environment } from './config.js';
import { isTrustedProxy, resolveClientIp } from './lib/client-ip.js';
import { BUILD } from './lib/build-info.js';
import { logError, logInfo, safePath } from './lib/log.js';
import { errorHookConfigured, notifyError } from './lib/alerts.js';

import authRoutes from './routes/auth.js';
import accountRoutes from './routes/accounts.js';
import partnerRoutes from './routes/partners.js';
import leadRoutes from './routes/leads.js';
import importRoutes from './routes/imports.js';
import correctionRoutes from './routes/corrections.js';
import exceptionRoutes from './routes/exceptions.js';
import payOrderRoutes from './routes/payorders.js';
import depositRoutes from './routes/deposits.js';
import payoutRoutes from './routes/payouts.js';
import documentRoutes from './routes/documents.js';
import userRoutes from './routes/users.js';
import auditRoutes from './routes/audit.js';
import dashboardRoutes from './routes/dashboard.js';
import residualRoutes from './routes/residuals.js';
import agreementRoutes from './routes/agreements.js';
import processorRoutes from './routes/processors.js';
import migrationRoutes from './routes/migrations.js';
import supportRoutes from './routes/support.js';
import reportRoutes from './routes/reports.js';
import opsRoutes from './routes/ops.js';
import auditItemRoutes from './routes/audits.js';
import planningRoutes from './routes/planning.js';
import costRoutes from './routes/costs.js';
import portfolioRoutes from './routes/portfolio.js';
import portalRoutes, { publicRouter as portalPublicRoutes } from './routes/portals.js';

// Every entry point imports this module, so the configuration check lives here rather than in one
// start script. A weak secret or an unusable vault key stops the process wherever it is started.
assertConfig();

export { HttpError };

export function createApp({ nextHandler = null } = {}) {
  const app = express();
  // Only the platform's own proxy may set the client address. A direct caller's X-Forwarded-For is ignored.
  app.set('trust proxy', (ip) => isTrustedProxy(ip));
  app.disable('x-powered-by');

  // One id per request, echoed back and written on every line about it. A caller may supply its own
  // (a proxy or a support ticket), but only in a shape that cannot forge a log field.
  app.use((req, res, next) => {
    const given = String(req.headers['x-request-id'] || '').trim();
    req.requestId = /^[A-Za-z0-9._-]{8,64}$/.test(given) ? given : randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      logInfo('request', {
        request_id: req.requestId,
        method: req.method,
        path: safePath(req.originalUrl || req.url),
        status: res.statusCode,
        ms: Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10,
        user_id: req.user?.id || null,
        ip: req.clientIp || null,
      });
    });
    next();
  });
  app.use(express.json({ limit: '8mb' }));
  app.use(express.urlencoded({ extended: false, limit: '8mb' }));
  // Baseline response headers. The inline allowances in the CSP are for Next.js hydration and its
  // inline styles; everything else is limited to this origin.
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // Pages get their nonce-based policy from web/middleware.js. This one covers API responses,
    // which never load scripts, so nothing inline is allowed here at all.
    res.setHeader('Content-Security-Policy', [
      "default-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ].join('; '));
    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });
  // The address we record and rate-limit on: the socket peer when the caller is a client, or the
  // left-most untrusted hop when the caller is one of our proxies. A header from anyone else is ignored.
  app.use((req, _res, next) => {
    req.clientIp = resolveClientIp(req.socket?.remoteAddress, req.headers['x-forwarded-for']);
    next();
  });
  app.use(attachUser);

  // What a platform health check and a human both need: is the process up, can it reach the
  // database, and which build is this. A database that cannot answer makes the whole check fail, so a
  // deploy that broke the connection shows up here rather than as a 500 on the first page load.
  app.get('/healthz', async (req, res) => {
    const started = Date.now();
    const base = {
      service: BUILD.service,
      version: BUILD.version,
      commit: BUILD.commit,
      environment: environment(),
      uptime_s: Math.round(process.uptime()),
      started_at: BUILD.started_at,
      at: new Date().toISOString(),
      request_id: req.requestId,
    };
    try {
      const r = await one('select 1 as ok');
      res.json({ ...base, ok: r.ok === 1, db: { ok: r.ok === 1, ms: Date.now() - started } });
    } catch (err) {
      logError('health check failed', { request_id: req.requestId, code: err.code || null, error: err.message });
      res.status(503).json({ ...base, ok: false, db: { ok: false, ms: Date.now() - started, error: err.code || 'unreachable' } });
    }
  });

  const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  function sameOrigin(req) {
    const source = req.headers.origin || req.headers.referer || '';
    if (!source) return true; // curl and server-to-server calls send neither; browsers always do
    let url;
    try {
      url = new URL(source);
    } catch {
      return false;
    }
    // A URL like http://good.test@evil.test has userinfo; compare the real origin only.
    if (url.username || url.password) return false;
    const configured = String(process.env.PUBLIC_ORIGIN || '').trim();
    if (configured) {
      let expected;
      try {
        expected = new URL(configured);
      } catch {
        return false;
      }
      return url.protocol === expected.protocol && url.host === expected.host;
    }
    return url.host === String(req.headers.host || '');
  }

  const api = express.Router();

  // State-changing API calls must be same-origin JSON. A cross-site form can only send urlencoded
  // or plain text, so it is refused before it reaches a route, and a foreign Origin is refused too.
  api.use((req, _res, next) => {
    if (!MUTATING.has(req.method)) return next();
    const length = Number(req.headers['content-length'] || 0);
    const hasBody = length > 0 || Boolean(req.headers['transfer-encoding']);
    if (hasBody && !String(req.headers['content-type'] || '').includes('application/json')) {
      return next(new HttpError(415, 'Send JSON with content-type application/json'));
    }
    if (!sameOrigin(req)) return next(new HttpError(403, 'Cross-origin request refused'));
    return next();
  });
  api.use('/auth', authRoutes);
  api.use('/accounts', accountRoutes);
  api.use('/partners', partnerRoutes);
  api.use('/leads', leadRoutes);
  api.use('/imports', importRoutes);
  api.use('/corrections', correctionRoutes);
  api.use('/exceptions', exceptionRoutes);
  api.use('/pay-orders', payOrderRoutes);
  api.use('/deposits', depositRoutes);
  api.use('/payouts', payoutRoutes);
  api.use('/documents', documentRoutes);
  api.use('/users', userRoutes);
  api.use('/audit', auditRoutes);
  api.use('/dashboard', dashboardRoutes);
  api.use('/residuals', residualRoutes);
  api.use('/agreements', agreementRoutes);
  api.use('/processors', processorRoutes);
  api.use('/migrations', migrationRoutes);
  api.use('/support', supportRoutes);
  api.use('/reports', reportRoutes);
  api.use('/ops', opsRoutes);
  api.use('/audits', auditItemRoutes);
  api.use('/planning', planningRoutes);
  api.use('/costs', costRoutes);
  api.use('/portfolio', portfolioRoutes);
  api.use('/portals', portalRoutes);
  api.use('/portal', portalPublicRoutes);
  api.use((req, _res, next) => next(new HttpError(404, `Unknown API route ${req.method} ${req.originalUrl}`)));
  app.use('/api', api);

  // Database mistakes are the caller's input problem, not a server crash: map them to 400/409 and
  // never leak a Postgres message to the client.
  const PG_STATUS = {
    '22P02': [400, 'One of the identifiers or values is not in the expected format'],
    '22001': [400, 'One of the values is too long'],
    '22003': [400, 'One of the numbers is out of range'],
    '23502': [400, 'A required value is missing'],
    '23503': [400, 'That record references something that does not exist'],
    '23505': [409, 'That record already exists'],
    '23514': [400, 'That value is not allowed here'],
  };

  // eslint-disable-next-line no-unused-vars
  app.use(async (err, req, res, _next) => {
    let status = err.status || 500;
    let message = err.message;
    if (err.code && PG_STATUS[err.code]) {
      [status, message] = PG_STATUS[err.code];
    }
    if (status >= 500) {
      logError('request failed', {
        request_id: req.requestId,
        method: req.method,
        path: safePath(req.originalUrl),
        status,
        user_id: req.user?.id || null,
        error: err.message,
        stack: String(err.stack || '').split('\n').slice(0, 6).join(' | '),
      });
      if (req.user) await logAudit(req, 'error', null, null, { note: `${req.method} ${safePath(req.originalUrl)}: ${err.message}` });
      // A deliberate HttpError(503, ...) keeps its message so an operator can see the cause; anything
      // unexpected is masked.
      if (!err.expose) message = 'Server error';
      // Out of band, after the response: the webhook must never hold a request open.
      if (errorHookConfigured()) {
        const payload = {
          service: BUILD.service, version: BUILD.version, commit: BUILD.commit,
          environment: environment(), request_id: req.requestId, status, method: req.method,
          path: safePath(req.originalUrl), message: err.message, user_id: req.user?.id || null,
        };
        setImmediate(() => { notifyError(payload).catch(() => {}); });
      }
    }
    res.status(status).json({
      error: message || 'Server error',
      request_id: req.requestId,
      details: status < 500 ? err.details || undefined : undefined,
    });
  });

  if (nextHandler) {
    app.all('*', (req, res) => nextHandler(req, res));
  }
  return app;
}
