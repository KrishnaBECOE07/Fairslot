import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeAuthenticator, requireRole } from './auth.js';
import { coordinatorConfig } from './config.js';
import { defaultHandlers, loadHandlers } from './handlers.js';
import { createLogger, errorFields, requestId } from './logging.js';
import { metricSnapshot, prometheusMetrics } from './metrics.js';
import { publicRoutes } from './public-site.js';
import { simulate } from './scenario.js';
import { jobStatuses, Store } from './store.js';
import { ApiError, identifier, integer, normalizeJob, normalizeQuotas, normalizeTenant, object } from './validation.js';

const demoFiles = publicRoutes();
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const staticFiles = new Map([
  ['/console', ['index.html', 'text/html; charset=utf-8']],
  ['/console/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/recovery.js', ['recovery.js', 'text/javascript; charset=utf-8']],
  ['/live.js', ['live.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);
const localHosts = ['127.0.0.1', 'localhost', '::1', '[::1]'];

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readJson(request, limit = 65_536) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, 'Content-Type must be application/json.');
  }
  if (Number(request.headers['content-length']) > limit) throw new ApiError(413, 'Request body is too large.');
  let size = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new ApiError(413, 'Request body is too large.');
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError(400, 'Invalid JSON.');
  }
  return object(body);
}

function workerIdentity(principal, supplied) {
  requireRole(principal, 'worker');
  if (principal.role === 'worker') {
    if (supplied !== undefined && supplied !== principal.id) throw new ApiError(403, 'Worker identity does not match the key.');
    return principal.id;
  }
  return identifier(supplied, 'worker_id');
}

async function runProbe(store, job, log) {
  let crashed = false;
  try {
    const file = fileURLToPath(new URL('./probe-worker.js', import.meta.url));
    const delay = Math.min(1200, Math.floor(job.lease_ms / 3));
    const child = spawn(process.execPath, [file, job.id, String(job.payload.duration_ms), String(delay)], {
      env: {}, stdio: 'ignore', windowsHide: true, timeout: 5000,
    });
    const [code] = await once(child, 'exit');
    crashed = code === 70;
  } catch (error) {
    log('error', 'probe_start_failed', { job_id: job.id, ...errorFields(error) });
  }
  await store.recordDrillExit(job, crashed);
}

export function makeServer(store, {
  production = false, revision = 'local',
  recoveryDrills = false,
  key = '', credentials, localOnly = true, publicOrigin, handlers = defaultHandlers, log = createLogger('coordinator'),
} = {}) {
  const authenticate = makeAuthenticator(credentials, key);
  const source = randomUUID();
  // Coalesce simultaneous operator polls without a background sampling loop.
  let snapshot;
  function readSnapshot() {
    if (!snapshot) {
      snapshot = store.metrics().then(data => ({ ...metricSnapshot(data), source }))
        .finally(() => setTimeout(() => { snapshot = null; }, 500).unref());
    }
    return snapshot;
  }
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
    const correlation = requestId(request.headers['x-request-id']);
    const started = performance.now();
    const context = { request_id: correlation, method: request.method };
    response.setHeader('X-Request-Id', correlation);
    response.once('finish', () => {
      const status = response.statusCode;
      const severity = status >= 500 ? 'error' : status >= 400 ? 'warn' :
        request.method === 'GET' || status === 204 || context.route === '/api/worker/jobs/:id/heartbeat' ? 'debug' : 'info';
      log(severity, 'http_request', { route: 'unmatched', ...context, status,
        duration_ms: Number((performance.now() - started).toFixed(3)) });
    });
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");

    try {
      const origin = new URL(`http://${request.headers.host}`);
      if (localOnly && !localHosts.includes(origin.hostname)) throw new ApiError(403, 'Host is not allowed.');
      if (request.headers.origin && request.headers.origin !== (publicOrigin ?? origin.origin)) {
        throw new ApiError(403, 'Cross-origin requests are disabled.');
      }
      const url = new URL(request.url, origin);
      const { pathname } = url;
      const method = request.method;

      if (method === 'GET' && pathname === '/version') {
        context.route = pathname;
        return json(response, 200, { version, revision, mode: production ? 'production' : 'demo' });
      }
      if (production && method === 'GET' && pathname === '/') {
        response.writeHead(302, { Location: '/console' });
        return response.end();
      }
      if (method === 'GET' && demoFiles.has(pathname) &&
          (!production || /\.(?:js|css|svg|woff2)$/.test(pathname))) {
        context.route = pathname;
        const { body, type } = demoFiles.get(pathname);
        response.writeHead(200, { 'Content-Type': type });
        return response.end(body);
      }
      if (method === 'GET' && staticFiles.has(pathname)) {
        context.route = pathname;
        const [file, mime] = staticFiles.get(pathname);
        response.writeHead(200, { 'Content-Type': mime });
        const content = readFileSync(new URL(`../web/${file}`, import.meta.url));
        return response.end(production && file === 'index.html'
          ? content.toString().replaceAll('data-demo', 'data-demo hidden') : content);
      }
      if (method === 'GET' && pathname === '/health') {
        context.route = '/health';
        return json(response, 200, { status: 'ok' });
      }
      if (method === 'GET' && pathname === '/ready') {
        context.route = '/ready';
        const ready = await store.ready().catch(() => false);
        return json(response, ready ? 200 : 503, { status: ready ? 'ready' : 'unavailable' });
      }
      const principal = authenticate(request.headers.authorization);
      context.role = principal.role;
      const tenantId = principal.role === 'tenant' ? principal.id : undefined;
      if (tenantId !== undefined) await store.consumeTenantRequest(tenantId);

      if (method === 'GET' && pathname === '/metrics') {
        context.route = '/metrics';
        requireRole(principal, 'operator', 'monitor');
        const payload = prometheusMetrics(await store.metrics());
        response.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
        return response.end(payload);
      }
      if (method === 'GET' && pathname === '/api/metrics') {
        context.route = pathname;
        requireRole(principal, 'operator');
        return json(response, 200, await readSnapshot());
      }
      if (method === 'GET' && pathname === '/api/dashboard') {
        context.route = pathname;
        requireRole(principal, 'operator');
        const filter = url.searchParams.get('status');
        if (filter !== null && !jobStatuses.includes(filter)) throw new ApiError(400, 'Unknown status filter.');
        return json(response, 200, await store.dashboard(filter));
      }
      if (method === 'GET' && pathname === '/api/recovery') {
        context.route = pathname;
        requireRole(principal, 'operator');
        return json(response, 200, { enabled: recoveryDrills, incidents: await store.recoveryHistory() });
      }
      const timeline = pathname.match(/^\/api\/recovery\/([a-zA-Z0-9-]+)$/);
      if (method === 'GET' && timeline) {
        context.route = '/api/recovery/:id';
        requireRole(principal, 'operator');
        return json(response, 200, await store.getJob(timeline[1], undefined, { timeline: true }));
      }
      if (method === 'POST' && pathname === '/api/recovery') {
        context.route = pathname;
        requireRole(principal, 'operator');
        if (!recoveryDrills) throw new ApiError(403, 'Recovery drills are disabled.');
        if (Object.keys(await readJson(request)).length) throw new ApiError(400, 'Drills use a fixed test job.');
        const job = await store.startDrill(principal.id);
        context.job_id = job.id;
        void runProbe(store, job, log).catch(error =>
          log('error', 'probe_audit_failed', { job_id: job.id, ...errorFields(error) }));
        return json(response, 201, { id: job.id });
      }
      if (method === 'GET' && pathname === '/api/lab') {
        context.route = pathname;
        requireRole(principal, 'operator');
        const bulk = integer(Number(url.searchParams.get('bulk') ?? 100_000), 100, 200_000, 'bulk');
        const workers = integer(Number(url.searchParams.get('workers') ?? 4), 1, 64, 'workers');
        return json(response, 200, simulate({ bulk, workers }));
      }
      if (method === 'POST' && pathname === '/api/tenants') {
        context.route = pathname;
        requireRole(principal, 'operator');
        return json(response, 201, await store.addTenant(normalizeTenant(await readJson(request))));
      }
      const quotas = pathname.match(/^\/api\/tenants\/([a-zA-Z0-9._-]+)\/quotas$/);
      if (method === 'PATCH' && quotas) {
        context.route = '/api/tenants/:id/quotas';
        requireRole(principal, 'operator');
        return json(response, 200, await store.updateQuotas(identifier(quotas[1], 'tenant_id'), normalizeQuotas(await readJson(request))));
      }
      if (method === 'POST' && pathname === '/api/jobs') {
        context.route = pathname;
        requireRole(principal, 'tenant', 'operator');
        const body = await readJson(request);
        if (tenantId !== undefined) {
          if (body.tenant_id !== undefined && body.tenant_id !== tenantId) {
            throw new ApiError(403, 'This key can only submit for its own tenant.');
          }
          body.tenant_id = tenantId;
        }
        const result = await store.submit(normalizeJob(body, handlers));
        context.job_id = result.job.id;
        return json(response, result.created ? 201 : 200, result.job);
      }
      const detail = pathname.match(/^\/api\/jobs\/([a-zA-Z0-9-]+)$/);
      if (method === 'GET' && detail) {
        context.route = '/api/jobs/:id';
        requireRole(principal, 'tenant', 'operator');
        const job = await store.getJob(detail[1], tenantId);
        context.job_id = job.id;
        return json(response, 200, job);
      }
      const action = pathname.match(/^\/api\/jobs\/([a-zA-Z0-9-]+)\/(cancel|replay)$/);
      if (method === 'POST' && action) {
        const [, id, operation] = action;
        context.route = `/api/jobs/:id/${operation}`;
        requireRole(principal, 'operator');
        if (operation === 'cancel') {
          const job = await store.cancel(id, principal.id);
          context.job_id = job.id;
          return json(response, job.status === 'running' ? 202 : 200, job);
        }
        const result = await store.replay(id, principal.id);
        context.job_id = result.job.id;
        context.source_job_id = id;
        return json(response, result.created ? 201 : 200, result.job);
      }

      if (method === 'POST' && pathname === '/api/demo') {
        context.route = pathname;
        requireRole(principal, 'operator');
        if (production) throw new ApiError(403, 'Demo workloads are disabled in production.');
        await readJson(request);
        const jobs = [
          ['northstar', 90, 'wait', 0],
          ['lumen', 12, 'wait', 2],
          ['terrace', 8, 'flaky', 1],
          ['orbit', 5, 'wait', 2],
        ].flatMap(([tenant_id, count, kind, priority]) =>
          Array.from({ length: count }, (_, index) => normalizeJob({
            tenant_id, kind, priority,
            max_attempts: 3,
            payload: {
              duration_ms: 340 + (index % 6) * 65,
              ...(kind === 'flaky' ? { fail_attempts: index % 4 === 0 ? 3 : 1 } : {}),
            },
          })),
        );
        return json(response, 201, { queued: (await store.submitBatch(jobs)).length });
      }
      if (method === 'POST' && pathname === '/api/worker/v1/register') {
        context.route = pathname;
        requireRole(principal, 'worker');
        const body = await readJson(request);
        const worker = workerIdentity(principal, body.worker_id);
        const slots = integer(body.slots, 1, 64, 'slots');
        if (slots > principal.max_slots) throw new ApiError(403, 'Requested slots exceed this worker credential limit.');
        return json(response, 200, await store.registerWorker(worker, slots));
      }
      const workerRoute = pathname.match(/^\/api\/worker\/(?:v1\/)?(.+)$/)?.[1];
      if (method === 'POST' && workerRoute === 'claim') {
        context.route = '/api/worker/claim';
        requireRole(principal, 'worker');
        const body = await readJson(request);
        const worker = workerIdentity(principal, body.worker_id);
        const job = await store.claim(worker, { requireRegistration: principal.role === 'worker', maxSlots: principal.max_slots });
        if (job) {
          context.job_id = job.id;
          return json(response, 200, job);
        }
        response.writeHead(204);
        return response.end();
      }
      const lease = workerRoute?.match(/^jobs\/([a-zA-Z0-9-]+)\/(heartbeat|finish)$/);
      if (method === 'POST' && lease) {
        const [, id, operation] = lease;
        context.route = `/api/worker/jobs/:id/${operation}`;
        requireRole(principal, 'worker');
        const body = await readJson(request, 131_072);
        const token = identifier(body.lease_token, 'lease_token');
        const worker = principal.role === 'worker' ? principal.id : undefined;
        if (operation === 'heartbeat') {
          const result = await store.heartbeat(id, token, worker);
          if (id.length <= 64) context.job_id = id;
          return json(response, 200, result);
        }
        if (typeof body.ok !== 'boolean') throw new ApiError(400, 'ok must be a boolean.');
        if (!body.ok && (typeof body.error !== 'string' || !body.error.trim() || body.error.length > 500 ||
            typeof body.retryable !== 'boolean')) {
          throw new ApiError(400, 'A failure requires an error message up to 500 characters and a retryable boolean.');
        }
        if (body.handler_duration_ms !== undefined) integer(body.handler_duration_ms, 0, 86_400_000, 'handler_duration_ms');
        const job = await store.finish(id, token, body, worker);
        context.job_id = job.id;
        return json(response, 200, job);
      }
      throw new ApiError(404, 'Route not found.');
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
        if (error.retryAfter !== undefined) response.setHeader('Retry-After', error.retryAfter);
        return json(response, error.status, { error: error.message });
      }
      Object.assign(context, errorFields(error));
      return json(response, 500, { error: 'Coordinator could not process the request.' });
    }
  });
}

export function startCoordinator({
  production = false, revision = 'local', retentionDays = 0, costMode = 'observe',
  recoveryDrills = false,
  host = '127.0.0.1', port = 4317, filename = resolve('data/fairslot.db'),
  key = '', credentials, publicOrigin, handlers, leaseMs = 6_000, agingMs = 30_000, store, log = createLogger('coordinator'),
} = {}) {
  const localOnly = localHosts.includes(host);
  if (production && (!store || !credentials || !publicOrigin?.startsWith('https://') || recoveryDrills)) {
    throw new Error('Production requires a configured database, scoped credentials, HTTPS origin and disabled drills.');
  }
  if (!localOnly && !credentials) throw new Error('Set FAIRSLOT_CREDENTIALS_FILE or FAIRSLOT_CREDENTIALS for a non-loopback bind.');
  if (credentials && key) throw new Error('Clear the legacy FAIRSLOT_KEY when enabling scoped credentials.');
  if (publicOrigin) {
    const url = new URL(publicOrigin);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== publicOrigin) {
      throw new Error('FAIRSLOT_PUBLIC_ORIGIN must be an HTTP or HTTPS origin without a trailing slash.');
    }
  }
  if (!store) {
    if (filename !== ':memory:') mkdirSync(dirname(resolve(filename)), { recursive: true });
    store = new Store(filename, { leaseMs, agingMs, costMode });
  }
  const server = makeServer(store, { key, credentials, localOnly, publicOrigin, handlers, log, recoveryDrills, production, revision });
  let pruning = false;
  const cleanup = retentionDays && setInterval(async () => {
    if (pruning) return;
    pruning = true;
    try {
      const deleted = await store.prune(retentionDays);
      if (deleted) log('info', 'retention_completed', { deleted });
    } catch (error) {
      log('error', 'retention_failed', errorFields(error));
    } finally {
      pruning = false;
    }
  }, 60000).unref();
  let sweeping = false;
  const sweeper = setInterval(async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      await store.sweep();
    } catch (error) {
      log('error', 'lease_sweep_failed', errorFields(error));
    } finally {
      sweeping = false;
    }
  }, 500);
  sweeper.unref();
  server.once('close', () => {
    clearInterval(sweeper);
    clearInterval(cleanup);
    store.close().catch((error) => log('error', 'ledger_close_failed', errorFields(error)));
  });
  server.listen(port, host);
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const { databaseUrl, ...config } = coordinatorConfig();
  config.handlers = await loadHandlers(process.env.FAIRSLOT_HANDLERS_MODULE);
  if (databaseUrl) {
    const { openPostgresStore } = await import('./postgres.js');
    config.store = await openPostgresStore(databaseUrl, config).catch(error => {
      createLogger('coordinator')('error', 'database_start_failed', errorFields(error));
      throw new Error('PostgreSQL startup failed. Check connection, role and schema version.');
    });
  }
  const server = startCoordinator(config);
  server.once('listening', () => {
    const { address, family, port } = server.address();
    const host = family === 'IPv6' ? `[${address}]` : address;
    createLogger('coordinator', { level: 'info' })('info', 'coordinator_ready', { url: `http://${host}:${port}` });
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    server.close();
    setTimeout(() => process.exit(1), 15000).unref();
  });
}
