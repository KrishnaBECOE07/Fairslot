import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export class HandlerFailure extends Error {
  constructor(message, { retryable = false } = {}) {
    super(message);
    this.retryable = retryable;
  }
}

function validateInteger(value, max, name) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new TypeError(`${name} must be an integer from 0 to ${max}.`);
  }
}

function validateDuration(payload) {
  validateInteger(payload.duration_ms ?? 250, 60_000, 'payload.duration_ms');
}

async function wait(payload, { signal }) {
  const duration_ms = payload.duration_ms ?? 250;
  await sleep(duration_ms, undefined, { signal });
  return { duration_ms };
}

const builtins = {
  echo: { run: (payload) => payload },
  hash: { run: (payload) => ({ sha256: createHash('sha256').update(JSON.stringify(payload)).digest('hex') }) },
  wait: { validate: validateDuration, run: wait, timeoutMs: 65_000 },
  flaky: {
    validate(payload) {
      validateDuration(payload);
      validateInteger(payload.fail_attempts ?? 1, 10, 'payload.fail_attempts');
    },
    async run(payload, context) {
      const result = await wait(payload, context);
      if (context.attempt <= (payload.fail_attempts ?? 1)) {
        throw new HandlerFailure('Simulated transient handler failure', { retryable: true });
      }
      return result;
    },
    timeoutMs: 65_000,
  },
};

export function createHandlerRegistry(extensions = {}) {
  if (!extensions || typeof extensions !== 'object' || Array.isArray(extensions) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(extensions))) {
    throw new Error('A handler module must default-export an object of handler definitions.');
  }
  const registry = new Map();
  for (const [kind, entry] of [...Object.entries(builtins), ...Object.entries(extensions)]) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(kind) || registry.has(kind) || !entry ||
        typeof entry.run !== 'function' || (entry.validate !== undefined && typeof entry.validate !== 'function')) {
      throw new Error(`Invalid or duplicate handler registration for '${kind}'.`);
    }
    const timeoutMs = entry.timeoutMs ?? 10_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
      throw new Error(`Handler '${kind}' requires a timeout from 1 to 300000 ms.`);
    }
    registry.set(kind, Object.freeze({ run: entry.run, validate: entry.validate, timeoutMs }));
  }
  return registry;
}

export const defaultHandlers = createHandlerRegistry();

export async function loadHandlers(filename) {
  if (!filename) return defaultHandlers;
  const module = await import(pathToFileURL(resolve(filename)).href);
  if (!Object.hasOwn(module, 'default')) throw new Error('A handler module must have a default export.');
  return createHandlerRegistry(module.default);
}

export async function executeJob(registry, job, leaseSignal) {
  const handler = registry.get(job.kind);
  if (!handler) return { ok: false, error: 'Handler unavailable on this worker', retryable: false };
  const deadline = new AbortController();
  const timeout = new HandlerFailure('Handler timed out', { retryable: true });
  const timer = setTimeout(() => deadline.abort(timeout), handler.timeoutMs);
  const signal = AbortSignal.any([leaseSignal, deadline.signal]);
  let onAbort;
  try {
    signal.throwIfAborted();
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const context = { signal, jobId: job.id, tenantId: job.tenant_id, attempt: job.attempts };
    const result = await Promise.race([Promise.resolve().then(() => handler.run(job.payload, context)), aborted]);
    if (deadline.signal.aborted) throw timeout;
    leaseSignal.throwIfAborted();
    let serialized;
    try {
      serialized = JSON.stringify(result ?? null);
    } catch {
      throw new HandlerFailure('Handler result must be JSON serializable');
    }
    if (serialized === undefined || Buffer.byteLength(serialized) > 96 * 1024) {
      throw new HandlerFailure('Handler result must be JSON and fit within 96 KiB');
    }
    return { ok: true, result: JSON.parse(serialized) };
  } catch (error) {
    leaseSignal.throwIfAborted();
    const failure = deadline.signal.aborted ? timeout : error;
    if (failure instanceof HandlerFailure) {
      return { ok: false, error: failure.message.trim().slice(0, 500) || 'Handler failed', retryable: failure.retryable === true };
    }
    return { ok: false, error: 'Handler failed unexpectedly', retryable: true };
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
