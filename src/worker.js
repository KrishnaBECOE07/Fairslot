import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { executeJob, loadHandlers } from './handlers.js';
import { workerConfig } from './config.js';
import { createLogger, errorFields } from './logging.js';
import { identifier, integer } from './validation.js';

const { coordinators, production, key, drainMs } = workerConfig();
let coordinatorIndex = 0;
let workerApi = '/api/worker/v1';
const worker = identifier(process.env.FAIRSLOT_WORKER_ID ??
  `${hostname().replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 20) || 'worker'}-${randomUUID().slice(0, 8)}`, 'worker ID');
const slots = integer(Number(process.env.FAIRSLOT_SLOTS ?? 1), 1, 64, 'worker slots');
const headers = { 'Content-Type': 'application/json' };
if (key) headers.Authorization = `Bearer ${key}`;
const handlers = await loadHandlers(process.env.FAIRSLOT_HANDLERS_MODULE);
const log = createLogger('worker');
const healthFile = process.env.FAIRSLOT_WORKER_HEALTH_FILE;
let nextHealthUpdate = 0;

// Idle claims (204) and busy heartbeats both prove coordinator connectivity.
function recordContact() {
  if (!healthFile || Date.now() < nextHealthUpdate) return;
  nextHealthUpdate = Date.now() + 2_000;
  try {
    writeFileSync(healthFile, String(Date.now()), { mode: 0o600 });
  } catch (error) {
    log('warn', 'health_file_failed', errorFields(error));
  }
}
const shutdown = new AbortController();
function drain() {
  if (shutdown.signal.aborted) return;
  shutdown.abort();
  setTimeout(() => {
    log('error', 'worker_drain_timeout', { worker_id: worker, drain_ms: drainMs });
    process.exit(1);
  }, drainMs).unref();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, drain);

async function post(path, body, timeout = 3_000, requestId = randomUUID()) {
  const index = coordinatorIndex;
  try {
    const response = await fetch(new URL(`${workerApi}${path}`, coordinators[index]), {
      method: 'POST', redirect: 'error', headers: { ...headers, 'X-Request-Id': requestId }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    if (response.ok) recordContact();
    if (response.status === 204) return null;
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
    return result;
  } catch (error) {
    // A failed response can hide a committed claim. Rotate for the next call and let any orphaned lease expire.
    if (coordinatorIndex === index && (!error.status || error.status >= 500)) {
      coordinatorIndex = (index + 1) % coordinators.length;
    }
    throw error;
  }
}

async function processJob(job, requestId) {
  const path = `/jobs/${job.id}`;
  const context = { request_id: requestId, job_id: job.id, worker_id: worker, attempt: job.attempts };
  const lease = { lease_token: job.lease_token };
  const controller = new AbortController();
  const cancellation = new AbortController();
  const interval = Math.floor(job.lease_ms / 3);
  const heartbeat = (async () => {
    let delay = interval;
    while (!controller.signal.aborted) {
      await sleep(delay, undefined, { signal: controller.signal });
      try {
        const heartbeat = await post(`${path}/heartbeat`, lease, interval, requestId);
        if (heartbeat.cancel_requested) {
          cancellation.abort();
          return;
        }
        delay = interval;
      } catch (error) {
        if ([401, 403, 409].includes(error.status)) controller.abort();
        delay = Math.floor(interval / 2);
      }
    }
  })().catch((error) => {
    if (error.name !== 'AbortError') log('error', 'heartbeat_failed', { ...context, ...errorFields(error) });
  });

  try {
    const signal = AbortSignal.any([controller.signal, cancellation.signal]);
    const started = performance.now();
    const outcome = await executeJob(handlers, job, signal).catch((error) => {
      if (!cancellation.signal.aborted || controller.signal.aborted) throw error;
      return { ok: false, error: 'Cancellation acknowledged', retryable: false };
    });
    const handler_duration_ms = Math.round(performance.now() - started);
    while (!controller.signal.aborted) {
      try {
        const result = await post(`${path}/finish`, { ...lease, ...outcome, handler_duration_ms }, interval, requestId);
        log('info', 'job_finished', { ...context, outcome: result.status, handler_duration_ms });
        return;
      } catch (error) {
        if (error.status && error.status < 500) throw error;
        await sleep(interval, undefined, { signal: controller.signal });
      }
    }
  } catch (error) {
    if (error.name !== 'AbortError' && error.status !== 409) log('error', 'job_finish_failed', { ...context, ...errorFields(error) });
  } finally {
    controller.abort();
    await heartbeat;
  }
}

async function work() {
  let delay = 200;
  while (!shutdown.signal.aborted) {
    const requestId = randomUUID();
    try {
      const job = await post('/claim', { worker_id: worker }, 3_000, requestId);
      if (job) {
        delay = 200;
        await processJob(job, requestId);
        continue;
      }
    } catch (error) {
      if (delay === 200 || error.status === 401) log('warn', 'claim_failed', { request_id: requestId, worker_id: worker, ...errorFields(error) });
      if (error.status === 409 && workerApi === '/api/worker/v1') {
        // A restored database may predate our registration.
        if (!await register()) return;
      } else if ([401, 403].includes(error.status)) {
        process.exitCode = 1;
        drain();
        return;
      }
    }
    await sleep(delay, undefined, { signal: shutdown.signal }).catch((error) => {
      if (error.name !== 'AbortError') throw error;
    });
    delay = Math.min(delay * 2, 1_600);
  }
}

async function register() {
  while (!shutdown.signal.aborted) {
    const requestId = randomUUID();
    try {
      await post('/register', { worker_id: worker, slots }, 3_000, requestId);
      return true;
    } catch (error) {
      if (!production && error.status === 404) {
        workerApi = '/api/worker';
        return true;
      }
      log('warn', 'registration_failed', { request_id: requestId, worker_id: worker, ...errorFields(error) });
      if (error.status >= 400 && error.status < 500) {
        process.exitCode = 1;
        drain();
        return false;
      }
      await sleep(800, undefined, { signal: shutdown.signal }).catch((error) => {
        if (error.name !== 'AbortError') throw error;
      });
    }
  }
  return false;
}

if (await register()) {
  log('info', 'worker_ready', { worker_id: worker, slots });
  await Promise.all(Array.from({ length: slots }, () => work()));
}
