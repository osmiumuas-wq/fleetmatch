// Fastify application factory: security plugins, authentication, error contract, OpenAPI, module routes.

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { loadConfig, type Config } from './config.ts';
import { Database } from './db/client.ts';
import { migrate } from './db/migrate.ts';
import { createAdapters } from './adapters/mock.ts';
import type { Adapters } from './adapters/ports.ts';
import { AppError, fromDbError } from './lib/errors.ts';
import { initServices, S } from './platform/services.ts';
import { resolveApiKey, resolveSession, SESSION_COOKIE } from './platform/auth.ts';
import { drainOutbox, setDispatchEnabled } from './platform/events.ts';
import { startWorkers, stopWorkers } from './platform/jobs.ts';
import { registerIdempotency } from './platform/idempotency.ts';
import { ensurePlatformBootstrap } from './platform/bootstrap.ts';
import { routes } from './routes.ts';

export interface BuildOptions {
  config?: Partial<Config>;
  adapters?: Adapters;
}

export async function buildApp(opts: BuildOptions = {}): Promise<FastifyInstance> {
  const cfg = loadConfig(opts.config);
  const app = Fastify({
    logger: cfg.logLevel === 'silent' ? false : { level: cfg.logLevel, redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]'] },
    trustProxy: true,
    bodyLimit: 15 * 1024 * 1024,
    genReqId: () => `req_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    ajv: { customOptions: { removeAdditional: 'all', coerceTypes: 'array', useDefaults: true, allErrors: false } },
  }).withTypeProvider<TypeBoxTypeProvider>();

  const db = await Database.connect(cfg.databaseUrl);
  await migrate(db, (m) => app.log.info(m));
  initServices({ cfg, db, log: app.log, adapters: opts.adapters ?? createAdapters({ storageDir: cfg.storageDir, inMemoryStorage: cfg.isTest }), platformOrgId: '' });
  S.platformOrgId = await ensurePlatformBootstrap();
  // Fail fast if the database cannot switch to the tenant role (row-level security depends on it).
  try {
    await db.tx({ orgId: S.platformOrgId, userId: null, orgType: 'PLATFORM', platform: true }, (sql) => sql.query('SELECT 1'));
  } catch (e) {
    throw new Error(`DATABASE_ROLE_SETUP: the database user cannot SET ROLE fm_app (${(e as Error).message}). Grant it with: GRANT fm_app TO <db user> WITH SET TRUE;`);
  }
  setDispatchEnabled(true);

  // ---------------------------------------------------------------- security & transport plugins
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://*.openfreemap.org', 'https://tiles.openfreemap.org'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        connectSrc: ["'self'", 'https://tiles.openfreemap.org', 'https://*.openfreemap.org'],
        workerSrc: ["'self'", 'blob:'],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  });
  await app.register(cors, { origin: cfg.corsOrigins, credentials: true });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 12 * 1024 * 1024, files: 1 } });
  await app.register(rateLimit, {
    max: cfg.rateLimitPerMinute,
    timeWindow: '1 minute',
    keyGenerator: (req) => req.actor?.orgId ?? req.ip,
    allowList: (req) => cfg.isTest || req.url.startsWith('/health'),
  });

  // Keep raw bodies for signature verification on inbound webhooks.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    try {
      const text = typeof body === 'string' ? body : body.toString('utf8');
      if (req.url.startsWith('/api/v1/webhooks/')) (req as FastifyRequest & { rawBody?: string }).rawBody = text;
      done(null, text.length ? JSON.parse(text) : {});
    } catch {
      done(new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON'), undefined);
    }
  });
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(typeof body === 'string' ? body : body.toString('utf8'))));
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'FleetMatch Ω API',
        version: '1.0.0',
        description:
          'Logistics ecosystem platform: freight marketplace, control tower, tamper-evident evidence, tri-track settlement ledger, compliance, service networks and intelligence.\n\nAuthenticate with `Authorization: Bearer <session token>` or `x-api-key: fmk_live_…`. Mutating requests accept an `Idempotency-Key` header.',
      },
      servers: [{ url: cfg.apiBaseUrl }],
      components: {
        securitySchemes: {
          bearer: { type: 'http', scheme: 'bearer' },
          apiKey: { type: 'apiKey', in: 'header', name: 'x-api-key' },
        },
      },
      security: [{ bearer: [] }, { apiKey: [] }],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs', uiConfig: { docExpansion: 'list', deepLinking: true } });

  // ---------------------------------------------------------------- authentication
  app.decorateRequest('actor', null);
  app.addHook('onRequest', async (req) => {
    req.actor = null;
    const ip = req.ip ?? null;
    const authz = req.headers.authorization;
    const apiKey = req.headers['x-api-key'];
    if (typeof apiKey === 'string' && apiKey.startsWith('fmk_')) {
      req.actor = await resolveApiKey(apiKey, ip);
      return;
    }
    if (authz?.startsWith('Bearer ')) {
      req.actor = await resolveSession(authz.slice(7).trim(), ip);
      return;
    }
    const c = req.cookies?.[SESSION_COOKIE];
    if (c) {
      const actor = await resolveSession(c, ip);
      // Cookie-authenticated writes must carry a custom header, which browsers only send same-origin
      // or after a CORS preflight — this blocks cross-site request forgery.
      if (actor && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.url.startsWith('/api/') && req.headers['x-fm-csrf'] !== '1') {
        throw new AppError(403, 'CSRF_HEADER_MISSING', 'Missing x-fm-csrf header');
      }
      req.actor = actor;
    }
  });

  registerIdempotency(app);

  // ---------------------------------------------------------------- error contract
  app.setErrorHandler((err, req, reply) => {
    const e = err as Error & { validation?: unknown; statusCode?: number; code?: string };
    if (e instanceof AppError) {
      return reply.status(e.status).send({ error: { code: e.code, message: e.message, details: e.details ?? null }, requestId: req.id });
    }
    if (e.validation) {
      return reply.status(400).send({ error: { code: 'VALIDATION_FAILED', message: e.message, details: { issues: e.validation } }, requestId: req.id });
    }
    const dbErr = fromDbError(e);
    if (dbErr) {
      if (dbErr.status >= 500) req.log.error({ err: e }, 'database error');
      return reply.status(dbErr.status).send({ error: { code: dbErr.code, message: dbErr.message, details: dbErr.details ?? null }, requestId: req.id });
    }
    if (e.statusCode && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ error: { code: e.code ?? 'BAD_REQUEST', message: e.message, details: null }, requestId: req.id });
    }
    req.log.error({ err: e }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'INTERNAL', message: cfg.isProd ? 'Something went wrong' : e.message, details: null }, requestId: req.id });
  });
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/') || !cfg.webDistDir) {
      return reply.status(404).send({ error: { code: 'ROUTE_NOT_FOUND', message: `No route ${req.method} ${req.url.split('?')[0]}`, details: null }, requestId: req.id });
    }
    return reply.sendFile('index.html');
  });

  // ---------------------------------------------------------------- routes
  await routes(app);

  // Serve the built web app (single deployable) when present.
  if (cfg.webDistDir && existsSync(cfg.webDistDir)) {
    await app.register(fastifyStatic, { root: resolve(cfg.webDistDir), prefix: '/', wildcard: false, maxAge: '1h' });
  }

  if (cfg.workers) {
    const { backgroundLoops } = await import('./worker.ts');
    startWorkers(backgroundLoops());
  }

  app.addHook('onClose', async () => {
    stopWorkers();
    setDispatchEnabled(false);
    await drainOutbox().catch(() => undefined);
    await db.close();
  });
  return app;
}
