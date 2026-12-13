import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import multer from 'multer';
import { ipKeyGenerator } from 'express-rate-limit';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { LIMITS, RATE_LIMITS, ROLES } from './config.js';
import { createDocumentStore } from './documents.js';
import { ImportRejected, convertUpload, sanitizeDocumentHtml } from './content.js';
import { createLogger, createMetrics, requestTelemetry } from './observability.js';
import { createRateLimiter } from './rateLimit.js';
import { createSearch } from './search.js';
import { createQueryEmbeddingCache } from './embeddings.js';

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const SESSION_COOKIE = 'ajaia_session';
const CLIENT_HEADER = 'x-ajaia-client';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireTitle(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_title', 'Title must be text.');
  const title = value.replace(/[\u0000-\u001f]/g, '').trim();
  if (title.length === 0) throw new HttpError(400, 'invalid_title', 'Title cannot be empty.');
  if (title.length > LIMITS.titleMaxLength) {
    throw new HttpError(400, 'invalid_title', `Title must be at most ${LIMITS.titleMaxLength} characters.`);
  }
  return title;
}

function requireContent(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_content', 'Content must be an HTML string.');
  if (Buffer.byteLength(value) > LIMITS.contentMaxBytes) {
    throw new HttpError(413, 'content_too_large', 'This document is larger than 1 MB. Split it into smaller documents.');
  }
  return sanitizeDocumentHtml(value);
}

export function createApp({
  db,
  sessionSecret,
  production = false,
  logger = createLogger(),
  rateLimits = RATE_LIMITS,
  staticDir,
  redis = null,
  embedder = null,
  runInBackground = (promise) => promise,
} = {}) {
  if (!sessionSecret) throw new Error('sessionSecret is required');

  const app = express();
  const metrics = createMetrics();
  const documents = createDocumentStore(db);
  const userById = async (id) => (await db.query('SELECT id, email, name FROM users WHERE id = $1', [id]))[0];
  const userByEmail = async (email) => (await db.query('SELECT id, email, name FROM users WHERE email = $1', [email]))[0];
  const allUsers = () => db.query('SELECT id, email, name FROM users ORDER BY name');

  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.locals.metrics = metrics;
  const rateLimiter = createRateLimiter({ redis, metrics, logger });
  const search = createSearch({ db, embedder, queryCache: createQueryEmbeddingCache({ redis, metrics }), metrics, logger, runInBackground });
  app.locals.search = search;

  app.use(requestTelemetry({ metrics, logger }));
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          'style-src': ["'self'", "'unsafe-inline'"],
          'img-src': ["'self'", 'data:'],
          'upgrade-insecure-requests': production ? [] : null,
        },
      },
    }),
  );
  app.use(express.json({ limit: '1.5mb' }));
  app.use(cookieParser(sessionSecret));

  // Requests from other sites can't set custom headers without a CORS preflight we never grant,
  // so requiring one on every mutation closes cross-site request forgery alongside SameSite cookies.
  app.use('/api', (request, _response, next) => {
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.get(CLIENT_HEADER) !== '1') {
      return next(new HttpError(403, 'missing_client_header', 'Requests must come from the Ajaia Docs app.'));
    }
    next();
  });

  const limited = () => {
    metrics.increment('rate_limited');
    return new HttpError(429, 'rate_limited', 'Too many requests. Wait a moment and try again.');
  };
  const writeLimiter = rateLimiter.middleware('write', rateLimits.writesPerMinutePerUser, (request) => `user:${request.user.id}`, limited);
  const importLimiter = rateLimiter.middleware('import', rateLimits.importsPerMinutePerUser, (request) => `user:${request.user.id}`, limited);
  const searchLimiter = rateLimiter.middleware('search', rateLimits.searchesPerMinutePerUser ?? 60, (request) => `user:${request.user.id}`, limited);
  const signInLimiter = rateLimiter.middleware('signin', rateLimits.signInsPerMinutePerIp, (request) => `ip:${ipKeyGenerator(request.ip ?? '')}`, limited);

  const requireUser = async (request, _response, next) => {
    const userId = Number(request.signedCookies?.[SESSION_COOKIE]);
    const user = Number.isInteger(userId) ? await userById(userId) : undefined;
    if (!user) return next(new HttpError(401, 'unauthenticated', 'Please sign in.'));
    request.user = user;
    next();
  };

  const loadAccessible = async (request) => {
    // Malformed IDs get the same 404 as inaccessible ones, and never reach the database as invalid UUIDs.
    if (!UUID_PATTERN.test(request.params.id)) throw new HttpError(404, 'not_found', 'Document not found, or you no longer have access to it.');
    const document = await documents.findAccessible(request.user.id, request.params.id);
    if (!document) throw new HttpError(404, 'not_found', 'Document not found, or you no longer have access to it.');
    return document;
  };

  const requireOwner = async (request) => {
    const document = await loadAccessible(request);
    if (document.role !== 'owner') throw new HttpError(403, 'owner_only', 'Only the owner can manage sharing.');
    return document;
  };

  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: LIMITS.uploadMaxBytes, files: 1 } });

  const api = express.Router();

  api.get('/health', async (_request, response) => {
    try {
      await db.query('SELECT 1');
      response.json({ status: 'ok', rateLimit: rateLimiter.backend, embeddings: embedder?.name ?? 'off' });
    } catch {
      response.status(503).json({ status: 'unavailable' });
    }
  });

  api.get('/metrics', (_request, response) => response.json(metrics.snapshot()));

  api.get('/demo-accounts', async (_request, response) => response.json({ accounts: await allUsers() }));

  api.post('/session', signInLimiter, async (request, response) => {
    const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : '';
    if (!EMAIL_PATTERN.test(email)) throw new HttpError(400, 'invalid_email', 'Enter a valid email address.');
    const user = await userByEmail(email);
    if (!user) throw new HttpError(404, 'unknown_user', 'No account with that email. Use one of the demo accounts.');
    response.cookie(SESSION_COOKIE, String(user.id), {
      signed: true,
      httpOnly: true,
      sameSite: 'lax',
      secure: production,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });
    response.json({ user });
  });

  api.get('/session', requireUser, (request, response) => response.json({ user: request.user }));

  api.delete('/session', (_request, response) => {
    response.clearCookie(SESSION_COOKIE);
    response.status(204).end();
  });

  api.get('/users', requireUser, async (_request, response) => response.json({ users: await allUsers() }));

  api.get('/documents', requireUser, async (request, response) => response.json(await documents.listFor(request.user.id)));

  api.post('/documents', requireUser, writeLimiter, async (request, response) => {
    const title = request.body?.title === undefined ? 'Untitled document' : requireTitle(request.body.title);
    const document = await documents.create(request.user.id, { title, content: '' });
    search.scheduleIndex(document.id);
    response.status(201).json({ document });
  });

  api.post(
    '/documents/import',
    requireUser,
    importLimiter,
    (request, response, next) => upload.single('file')(request, response, next),
    async (request, response) => {
      if (!request.file) throw new HttpError(400, 'missing_file', 'Choose a file to import.');
      let converted;
      try {
        converted = await convertUpload({ filename: request.file.originalname, buffer: request.file.buffer });
      } catch (error) {
        if (error instanceof ImportRejected) {
          metrics.increment(`import_rejected_${error.reason}`);
          throw new HttpError(422, error.reason, error.message);
        }
        throw error;
      }
      const document = await documents.create(request.user.id, {
        title: converted.title,
        content: converted.html,
        action: 'import',
        detail: request.file.originalname.slice(0, 200),
      });
      metrics.increment('imports_succeeded');
      search.scheduleIndex(document.id);
      response.status(201).json({ document });
    },
  );

  api.get('/documents/:id', requireUser, async (request, response) => {
    const document = await loadAccessible(request);
    response.json({ document });
  });

  api.get('/documents/:id/meta', requireUser, async (request, response) => {
    const { content: _content, ...meta } = await loadAccessible(request);
    response.json({ document: meta });
  });

  api.patch('/documents/:id', requireUser, writeLimiter, async (request, response) => {
    if (!UUID_PATTERN.test(request.params.id)) throw new HttpError(404, 'not_found', 'Document not found, or you no longer have access to it.');
    const body = request.body ?? {};
    if (!Number.isInteger(body.baseVersion)) {
      throw new HttpError(400, 'missing_base_version', 'baseVersion is required so concurrent edits are never silently overwritten.');
    }
    if (body.title === undefined && body.content === undefined) {
      throw new HttpError(400, 'empty_update', 'Nothing to update.');
    }
    const update = {
      baseVersion: body.baseVersion,
      title: body.title === undefined ? undefined : requireTitle(body.title),
      content: body.content === undefined ? undefined : requireContent(body.content),
    };

    const result = await documents.update(request.user.id, request.params.id, update);
    metrics.increment(`save_${result.outcome}`);
    if (update.content !== undefined && result.outcome === 'saved') metrics.increment('saved_bytes', Buffer.byteLength(update.content));
    // Re-index after the response, never inside the save path: saves keep their latency budget and
    // the index is marked stale (indexed_version < version) until the job lands.
    if (result.outcome === 'saved') search.scheduleIndex(request.params.id);

    switch (result.outcome) {
      case 'not_found':
        throw new HttpError(404, 'not_found', 'Document not found, or you no longer have access to it.');
      case 'forbidden':
        throw new HttpError(403, 'read_only', 'You have view-only access to this document.');
      case 'conflict':
        return response.status(409).json({
          error: { code: 'version_conflict', message: 'Someone else saved a newer version of this document.', requestId: request.id },
          document: result.document,
        });
      default:
        return response.json({ document: result.document, outcome: result.outcome });
    }
  });

  api.delete('/documents/:id', requireUser, writeLimiter, async (request, response) => {
    if (!UUID_PATTERN.test(request.params.id)) throw new HttpError(404, 'not_found', 'Document not found, or you no longer have access to it.');
    const outcome = await documents.remove(request.user.id, request.params.id);
    if (outcome === 'not_found') throw new HttpError(404, 'not_found', 'Document not found, or you no longer have access to it.');
    if (outcome === 'forbidden') throw new HttpError(403, 'owner_only', 'Only the owner can delete this document.');
    response.status(204).end();
  });

  const sharingState = async (documentId) => {
    const [shares, activity] = await Promise.all([documents.shares(documentId), documents.activity(documentId)]);
    return { shares, activity };
  };

  api.get('/documents/:id/shares', requireUser, async (request, response) => {
    const document = await requireOwner(request);
    response.json(await sharingState(document.id));
  });

  api.put('/documents/:id/shares', requireUser, writeLimiter, async (request, response) => {
    const document = await requireOwner(request);
    const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : '';
    const role = request.body?.role;
    if (!EMAIL_PATTERN.test(email)) throw new HttpError(400, 'invalid_email', 'Enter a valid email address.');
    if (!ROLES.includes(role)) throw new HttpError(400, 'invalid_role', `Role must be one of: ${ROLES.join(', ')}.`);
    const target = await userByEmail(email);
    if (!target) throw new HttpError(404, 'unknown_user', `No user with the email ${email}.`);
    if (target.id === request.user.id) throw new HttpError(400, 'share_with_self', 'You already own this document.');

    const outcome = await documents.share(request.user.id, document.id, target.id, role);
    response.json({ outcome, ...(await sharingState(document.id)) });
  });

  api.delete('/documents/:id/shares/:userId', requireUser, writeLimiter, async (request, response) => {
    const document = await requireOwner(request);
    const targetUserId = Number(request.params.userId);
    if (!Number.isInteger(targetUserId)) throw new HttpError(400, 'invalid_user', 'Invalid user.');
    if ((await documents.unshare(request.user.id, document.id, targetUserId)) === 'not_found') {
      throw new HttpError(404, 'share_not_found', 'That person does not have access.');
    }
    response.json(await sharingState(document.id));
  });

  api.get('/search', requireUser, searchLimiter, async (request, response) => {
    // Input guardrails: one string, bounded length, no control characters.
    const raw = request.query.q;
    if (typeof raw !== 'string') throw new HttpError(400, 'invalid_query', 'Search needs a single text query.');
    const query = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (query.length < 2) throw new HttpError(400, 'query_too_short', 'Type at least 2 characters to search.');
    if (query.length > LIMITS.searchQueryMaxLength) {
      throw new HttpError(400, 'query_too_long', `Search queries can be at most ${LIMITS.searchQueryMaxLength} characters.`);
    }
    const result = await search.search({ userId: request.user.id, query, timings: request.timings });
    response.json(result);
  });

  api.use((_request, _response, next) => next(new HttpError(404, 'no_route', 'Unknown API route.')));

  app.use('/api', api);

  if (staticDir && existsSync(staticDir)) {
    app.use(express.static(staticDir, { index: false, maxAge: '1h' }));
    app.use((request, response, next) => {
      if (request.method !== 'GET' || request.path.startsWith('/api')) return next();
      response.sendFile(join(staticDir, 'index.html'));
    });
  }

  // Express 5 forwards rejected promises from async handlers here.
  app.use((error, request, response, _next) => {
    let httpError = error;
    if (error?.code === 'LIMIT_FILE_SIZE') {
      httpError = new HttpError(413, 'file_too_large', `Files must be ${LIMITS.uploadMaxBytes / 1_000_000} MB or smaller.`);
    } else if (error?.type === 'entity.too.large') {
      httpError = new HttpError(413, 'payload_too_large', 'This request is too large.');
    } else if (error?.type === 'entity.parse.failed') {
      httpError = new HttpError(400, 'invalid_json', 'Request body is not valid JSON.');
    } else if (error instanceof multer.MulterError) {
      httpError = new HttpError(400, 'invalid_upload', 'Upload exactly one file in the "file" field.');
    }

    if (!(httpError instanceof HttpError)) {
      logger.error({ requestId: request.id, message: error?.message, stack: error?.stack });
      httpError = new HttpError(500, 'internal_error', 'Something went wrong on our side. Your changes are kept on this device.');
    }
    response.status(httpError.status).json({ error: { code: httpError.code, message: httpError.message, requestId: request.id } });
  });

  return app;
}
