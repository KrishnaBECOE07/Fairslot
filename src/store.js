import { randomUUID } from 'node:crypto';
import { costMode } from './config.js';
import { dispatchCost, minimumSamples, costUnitMs, observeDuration } from './cost.js';
import { recordJobMetrics } from './metrics.js';
import { chargeService, selectTenant } from './policy.js';
import { SQLite } from './sqlite.js';
import { ApiError, normalizeJob, quotaDefaults } from './validation.js';

const quotaColumns = Object.keys(quotaDefaults).join(', ');
export const jobStatuses = ['queued', 'running', 'succeeded', 'dead_letter', 'cancelled'];

function publicJob(row) {
  if (!row) return null;
  const { seq, lease_token, request_hash, payload, result, ...job } = row;
  return { ...job, payload: JSON.parse(payload), result: result === null ? null : JSON.parse(result) };
}

export class Ledger {
  constructor(database, { leaseMs = 6_000, agingMs = 30_000, schedulerLockWait, costMode: mode } = {}) {
    this.database = database;
    this.costMode = costMode(mode);
    this.leaseMs = leaseMs;
    this.agingMs = agingMs;
    this.schedulerLockWait = schedulerLockWait;
  }

  close() {
    this.closing ??= this.database.close();
    return this.closing;
  }

  async ready() {
    const row = await this.database.transaction(db =>
      db.one('SELECT id FROM scheduler_state WHERE id = 1'), { readOnly: true });
    return row?.id === 1;
  }

  addTenant(tenant) {
    return this.database.transaction(async (db) => {
      const { id, name, weight, max_running, quotas = quotaDefaults } = tenant;
      const changes = await db.run(`
        INSERT INTO tenants (id, name, weight, max_running, ${quotaColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO NOTHING
      `, id, name, weight, max_running, ...Object.keys(quotaDefaults).map((field) => quotas[field] ?? quotaDefaults[field]));
      if (!changes) throw new ApiError(409, 'Tenant already exists.');
      return tenant;
    });
  }

  async tenantQuotas(db, id) {
    const quotas = await db.one(`SELECT ${quotaColumns} FROM tenants WHERE id = ?`, id);
    if (!quotas) throw new ApiError(404, 'Tenant not found.');
    return quotas;
  }

  outstanding(db, id) {
    // Reserve a queue slot for every active attempt that could go back to the queue.
    return db.one(`
      SELECT count(*) AS backlog, count(CASE WHEN status = 'queued' OR
        (attempts < max_attempts AND cancel_requested_at IS NULL) THEN 1 END) AS reserved
      FROM jobs WHERE tenant_id = ? AND status IN ('queued', 'running')
    `, id);
  }

  updateQuotas(id, changes) {
    return this.database.transaction(async (db) => {
      const quotas = { ...await this.tenantQuotas(db, id), ...changes };
      const { backlog, reserved } = await this.outstanding(db, id);
      const { max_queued_jobs, max_backlog, max_payload_bytes, requests_per_minute } = quotas;
      if (reserved > max_queued_jobs || backlog > max_backlog) {
        throw new ApiError(409, 'The backlog must drain before lowering quotas below current usage.');
      }
      await db.run(`UPDATE tenants SET max_queued_jobs = ?, max_backlog = ?, max_payload_bytes = ?,
        requests_per_minute = ? WHERE id = ?`, max_queued_jobs, max_backlog, max_payload_bytes, requests_per_minute, id);
      return quotas;
    });
  }

  consumeTenantRequest(id) {
    return this.database.transaction(async (db) => {
      const now = await db.now();
      const tenant = await db.one(`SELECT request_window, request_count, requests_per_minute FROM tenants WHERE id = ?`, id);
      if (!tenant) throw new ApiError(403, 'This credential has no active tenant.');
      const window = Math.max(tenant.request_window, Math.floor(now / 60_000) * 60_000);
      const used = window === tenant.request_window ? tenant.request_count : 0;
      if (used >= tenant.requests_per_minute) {
        throw new ApiError(429, 'Tenant request rate exceeded.', { retryAfter: Math.ceil((window + 60_000 - now) / 1000) });
      }
      await db.run('UPDATE tenants SET request_window = ?, request_count = ? WHERE id = ?', window, used + 1, id);
    });
  }

  async event(db, id, now, event, details, tenant) {
    await db.run('INSERT INTO job_events (job_id, at, event, details) VALUES (?, ?, ?, ?)',
      id, now, event, JSON.stringify(details));
    if (tenant !== undefined) await recordJobMetrics(db, tenant, event, details);
  }

  jobRow(db, id) {
    return db.one('SELECT * FROM jobs WHERE id = ?', id);
  }

  getJob(id, tenantId, { timeline = false } = {}) {
    return this.database.transaction(async (db) => {
      const row = tenantId === undefined ? await this.jobRow(db, id) :
        await db.one('SELECT * FROM jobs WHERE id = ? AND tenant_id = ?', id, tenantId);
      if (!row) throw new ApiError(404, 'Job not found.');
      const events = await db.all('SELECT at, event, details FROM job_events WHERE job_id = ? ORDER BY seq', id);
      const job = timeline ? {
        id, at: await db.now(), tenant_id: row.tenant_id, status: row.status,
        attempts: row.attempts, max_attempts: row.max_attempts, lease_until: row.lease_until,
        available_at: row.available_at, lease_ms: this.leaseMs, worker_id: row.worker_id,
      } : publicJob(row);
      return { ...job, events: events.map((row) => ({ ...row, details: JSON.parse(row.details) })) };
    }, { readOnly: true });
  }

  async insert(db, input, now, { replayOf = null, actor, drill = false } = {}) {
    const { tenant_id, kind, payload, priority, cost, max_attempts, delay_ms, idempotency_key, request_hash } = input;
    if (idempotency_key !== null) {
      const existing = await db.one('SELECT * FROM jobs WHERE tenant_id = ? AND idempotency_key = ?',
        tenant_id, idempotency_key);
      if (existing) {
        if (existing.request_hash !== request_hash) throw new ApiError(409, 'Idempotency key already used with another request.');
        return { created: false, job: publicJob(existing) };
      }
    }

    const quotas = await this.tenantQuotas(db, tenant_id);
    if (Buffer.byteLength(payload) > quotas.max_payload_bytes) throw new ApiError(413, 'Tenant payload limit exceeded.');
    const { backlog, reserved } = await this.outstanding(db, tenant_id);
    if (backlog >= quotas.max_backlog) throw new ApiError(429, 'Tenant backlog limit reached.');
    if (reserved >= quotas.max_queued_jobs) throw new ApiError(429, 'Tenant queue limit reached.');
    const id = randomUUID();
    const available = now + delay_ms;
    const job = await db.one(`
      INSERT INTO jobs (id, tenant_id, kind, payload, status, priority, cost, max_attempts,
        created_at, available_at, updated_at, idempotency_key, request_hash, replay_of)
      VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING *
    `, id, tenant_id, kind, payload, priority, cost, max_attempts, now, available, now, idempotency_key, request_hash, replayOf);
    await this.event(db, id, now, 'submitted', {
      available_at: available, ...(replayOf && { replay_of: replayOf, actor }), ...(drill && { drill, actor }),
    });
    return { created: true, job: publicJob(job) };
  }

  submit(input) {
    return this.database.transaction(async (db) => this.insert(db, input, await db.now()));
  }

  submitBatch(inputs) {
    return this.database.transaction(async (db) => {
      const now = await db.now();
      const jobs = [];
      for (const input of inputs) jobs.push(await this.insert(db, input, now));
      return jobs;
    });
  }

  registerWorker(worker, slots) {
    return this.database.transaction(async (db) => {
      const now = await db.now();
      await this.recover(db, now);
      const running = await this.runningForWorker(db, worker);
      if (running > slots) throw new ApiError(409, 'Worker has more active leases than the requested slot capacity.');
      await db.run(`
        INSERT INTO workers (id, last_seen, slots) VALUES (?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET last_seen = excluded.last_seen, slots = excluded.slots
      `, worker, now, slots);
      return { worker_id: worker, slots, protocol_version: 1 };
    });
  }

  async runningForWorker(db, worker) {
    const { count } = await db.one(`SELECT count(*) AS count FROM jobs
      WHERE worker_id = ? AND status = 'running'`, worker);
    return count;
  }

  seen(db, worker, now) {
    return db.run(`
      INSERT INTO workers (id, last_seen) VALUES (?, ?)
      ON CONFLICT (id) DO UPDATE SET last_seen = excluded.last_seen
      WHERE workers.last_seen < excluded.last_seen - 750
    `, worker, now);
  }

  recoveryHistory() {
    return this.database.transaction(async db => {
      // Bound work even on ledgers with millions of successful jobs.
      const recent = await db.all(`
        SELECT e.job_id, e.at, e.event, e.details, j.status FROM
          (SELECT seq, job_id, at, event, details FROM job_events ORDER BY seq DESC LIMIT 1000) e
        JOIN jobs j ON j.id = e.job_id
        WHERE e.event IN ('submitted', 'worker_exited', 'retry_scheduled', 'dead_lettered', 'cancelled')
        ORDER BY e.seq DESC
      `);
      const incidents = new Map();
      for (const entry of recent) {
        const details = JSON.parse(entry.details);
        if (!details.drill && details.reason !== 'lease_expired' && entry.event !== 'worker_exited') continue;
        const item = incidents.get(entry.job_id) ?? { id: entry.job_id, at: entry.at, status: entry.status, drill: false };
        if (details.drill || entry.event === 'worker_exited') item.drill = true;
        incidents.set(item.id, item);
      }
      return [...incidents.values()].slice(0, 12);
    }, { readOnly: true });
  }

  startDrill(actor) {
    const input = normalizeJob({ tenant_id: 'orbit', kind: 'wait', max_attempts: 2, payload: { duration_ms: 2500 } });
    return this.claim('probe-' + randomUUID().slice(0, 8), { drill: { actor, input } });
  }

  recordDrillExit(job, crashed) {
    return this.database.transaction(async db => {
      const current = await this.jobRow(db, job.id);
      if (current?.lease_token !== job.lease_token) return;
      await this.event(db, job.id, await db.now(), 'worker_exited', {
        worker_id: job.worker_id, attempt: 1, lease_until: current.lease_until, crashed,
      });
    });
  }

  async profile(db, job) {
    if (this.costMode === 'static') return null;
    return db.one('SELECT samples, ewma_ms FROM cost_profiles WHERE tenant_id = ? AND kind = ?',
      job.tenant_id, job.kind);
  }

  // The scheduler lock serializes updates even if another coordinator finishes a
  // second lease for this tenant and handler at the same time.
  async learn(db, job, duration, now) {
    const next = observeDuration(await this.profile(db, job), duration);
    await db.run(`INSERT INTO cost_profiles
      (tenant_id, kind, samples, ewma_ms, last_duration_ms, last_declared_cost, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (tenant_id, kind) DO UPDATE SET samples = excluded.samples, ewma_ms = excluded.ewma_ms,
        last_duration_ms = excluded.last_duration_ms, last_declared_cost = excluded.last_declared_cost,
        updated_at = excluded.updated_at`,
    job.tenant_id, job.kind, next.samples, next.ewma_ms, duration, job.cost, now);
  }

  claim(worker, { requireRegistration = false, maxSlots = 64, drill } = {}) {
    return this.database.transaction(async (db) => {
      const now = await db.now();
      await this.recover(db, now);
      const registration = await db.one('SELECT slots FROM workers WHERE id = ?', worker);
      if (requireRegistration && registration?.slots == null) throw new ApiError(409, 'Register worker slots before claiming jobs.');
      let probeId;
      if (drill) {
        // Admission and first claim share the scheduler lock. Never lend the probe a user's job.
        if (await db.one("SELECT 1 FROM jobs WHERE status IN ('queued', 'running') LIMIT 1")) {
          throw new ApiError(409, 'Wait for the queue to drain before starting a recovery drill.');
        }
        if (!await db.one('SELECT 1 FROM workers WHERE slots > 0 AND last_seen >= ? LIMIT 1', now - 10_000)) {
          throw new ApiError(409, 'Start a regular worker to recover the test job.');
        }
        const { job } = await this.insert(db, drill.input, now, { drill: true, actor: drill.actor });
        probeId = job.id;
      } else {
        await this.seen(db, worker, now);
      }
      const workerSlots = registration?.slots == null ? null : Math.min(registration.slots, maxSlots);
      const workerRunning = workerSlots === null ? null : await this.runningForWorker(db, worker);
      if (workerSlots !== null && workerRunning >= workerSlots) return null;
      const state = await db.one('SELECT floor, dispatches FROM scheduler_state WHERE id = 1');
      const candidates = (await db.all(`
        SELECT t.*, (SELECT count(*) FROM jobs r WHERE r.tenant_id = t.id AND r.status = 'running') AS running
        FROM tenants t
        WHERE EXISTS (
          SELECT 1 FROM jobs q WHERE q.tenant_id = t.id AND q.status = 'queued' AND q.available_at <= ?
        )
      `, now)).filter((tenant) => tenant.running < tenant.max_running);
      const winner = selectTenant(candidates, state.floor);
      if (!winner && drill) throw new ApiError(409, 'The recovery drill could not obtain a lease.');
      if (!winner) return null;

      const { tenant, service } = winner;
      const aged = await db.one(`
        SELECT * FROM jobs WHERE tenant_id = ? AND status = 'queued' AND available_at <= ?
        ORDER BY available_at, seq LIMIT 1
      `, tenant.id, now - this.agingMs);
      const byPriority = `
        SELECT * FROM jobs WHERE tenant_id = ? AND status = 'queued' AND priority = ? AND available_at <= ?
        ORDER BY available_at, seq LIMIT 1
      `;
      const job = aged ?? await db.one(byPriority, tenant.id, 2, now) ??
        await db.one(byPriority, tenant.id, 1, now) ?? await db.one(byPriority, tenant.id, 0, now);
      if (drill && job.id !== probeId) throw new Error('Unexpected drill dispatch.');
      // Only the scheduler's retry event establishes lease loss. A handler can
      // return the same error text without ever losing its lease.
      let reclaimed = false;
      if (job.attempts > 0) {
        const previous = await db.one('SELECT event, details FROM job_events WHERE job_id = ? ORDER BY seq DESC LIMIT 1', job.id);
        reclaimed = previous?.event === 'retry_scheduled' && JSON.parse(previous.details).reason === 'lease_expired';
      }
      const decision = dispatchCost(this.costMode, job.cost, await this.profile(db, job));
      const charged = chargeService(service, decision.cost, tenant.weight);
      const token = randomUUID();
      const dispatch = state.dispatches + 1;
      await db.run('UPDATE scheduler_state SET floor = ?, dispatches = ? WHERE id = 1', service, dispatch);
      await db.run('UPDATE tenants SET virtual_service = ?, last_dispatch = ? WHERE id = ?', charged, dispatch, tenant.id);
      const claimed = await db.one(`
        UPDATE jobs SET status = 'running', attempts = attempts + 1,
          first_started_at = COALESCE(first_started_at, ?), updated_at = ?, worker_id = ?,
          lease_token = ?, lease_until = ?, error = NULL WHERE id = ?
        RETURNING *
      `, now, now, worker, token, now + this.leaseMs, job.id);
      await this.event(db, job.id, now, 'claimed', {
        worker_id: worker, attempt: job.attempts + 1, dispatch, lease_until: now + this.leaseMs,
        ...(reclaimed && { reclaimed: true }),
        eligible_tenants: candidates.length, service_before: service, service_after: charged,
        weight: tenant.weight, ...decision, priority: job.priority,
        running: tenant.running + 1, max_running: tenant.max_running,
        queue_wait_ms: Math.max(0, now - job.available_at),
        ...(workerSlots !== null && { worker_running: workerRunning + 1, worker_slots: workerSlots }),
        rule: aged ? 'aging' : 'priority',
      }, tenant.id);
      return { ...publicJob(claimed), lease_token: token, lease_ms: this.leaseMs };
    });
  }

  async currentLease(db, id, token, now, worker) {
    const job = await this.jobRow(db, id);
    if (!job || job.status !== 'running' || job.lease_token !== token || job.lease_until <= now ||
        (worker !== undefined && job.worker_id !== worker)) {
      throw new ApiError(409, 'Lease is expired or no longer current.');
    }
    return job;
  }

  heartbeat(id, token, worker) {
    return this.database.transaction(async (db) => {
      const now = await db.now();
      const job = await this.currentLease(db, id, token, now, worker);
      await this.seen(db, job.worker_id, now);
      if (job.cancel_requested_at !== null) return { lease_until: job.lease_until, cancel_requested: true };
      await db.run('UPDATE jobs SET lease_until = ? WHERE id = ?', now + this.leaseMs, id);
      return { lease_until: now + this.leaseMs };
    });
  }

  finish(id, token, outcome, worker) {
    return this.database.transaction(async (db) => {
      const now = await db.now();
      const job = await this.currentLease(db, id, token, now, worker);
      await this.seen(db, job.worker_id, now);
      const timing = outcome.handler_duration_ms === undefined ? {} : { handler_duration_ms: outcome.handler_duration_ms };
      if (job.cancel_requested_at !== null) {
        await this.markCancelled(db, job, now, { reason: 'worker_finished', worker_id: job.worker_id, ...timing });
      } else if (outcome.ok) {
        if (this.costMode !== 'static' && timing.handler_duration_ms !== undefined) {
          await this.learn(db, job, timing.handler_duration_ms, now);
        }
        await db.run(`
          UPDATE jobs SET status = 'succeeded', updated_at = ?, result = ?,
            lease_token = NULL, lease_until = NULL, worker_id = NULL WHERE id = ?
        `, now, JSON.stringify(outcome.result ?? null), id);
        await this.event(db, id, now, 'succeeded', { attempt: job.attempts, worker_id: job.worker_id, ...timing }, job.tenant_id);
      } else {
        await this.fail(db, job, now, outcome.error, outcome.retryable, 'handler_failed', timing);
      }
      return publicJob(await this.jobRow(db, id));
    });
  }

  async markCancelled(db, job, now, details) {
    await db.run(`UPDATE jobs SET status = 'cancelled', updated_at = ?, worker_id = NULL,
      lease_token = NULL, lease_until = NULL WHERE id = ?`, now, job.id);
    await this.event(db, job.id, now, 'cancelled', { attempt: job.attempts, ...details }, job.tenant_id);
  }

  cancel(id, actor) {
    return this.database.transaction(async (db) => {
      const job = await this.jobRow(db, id);
      if (!job) throw new ApiError(404, 'Job not found.');
      if (job.status === 'cancelled' || job.cancel_requested_at !== null) return publicJob(job);
      const now = await db.now();
      if (job.status === 'queued') {
        await this.markCancelled(db, job, now, { reason: 'queued', actor });
      } else if (job.status === 'running') {
        await db.run('UPDATE jobs SET cancel_requested_at = ?, updated_at = ? WHERE id = ?', now, now, id);
        await this.event(db, id, now, 'cancellation_requested', { actor, attempt: job.attempts, worker_id: job.worker_id });
      } else {
        throw new ApiError(409, 'Only queued and running jobs can be cancelled.');
      }
      return publicJob(await this.jobRow(db, id));
    });
  }

  replay(id, actor) {
    return this.database.transaction(async (db) => {
      const source = await this.jobRow(db, id);
      if (!source) throw new ApiError(404, 'Job not found.');
      if (source.status !== 'dead_letter') throw new ApiError(409, 'Only dead-lettered jobs can be replayed.');
      const previous = await db.one('SELECT * FROM jobs WHERE replay_of = ?', id);
      if (previous) return { created: false, job: publicJob(previous) };
      const now = await db.now();
      const result = await this.insert(db, { ...source, delay_ms: 0, idempotency_key: null, request_hash: null }, now,
        { replayOf: id, actor });
      await this.event(db, id, now, 'replayed', { actor, replay_job_id: result.job.id });
      return result;
    });
  }

  async fail(db, job, now, error, retryable, reason, timing = {}) {
    const retry = retryable && job.attempts < job.max_attempts;
    const available = retry ? now + Math.min(30_000, 500 * 2 ** (job.attempts - 1)) : job.available_at;
    await db.run(`
      UPDATE jobs SET status = ?, updated_at = ?, error = ?, available_at = ?,
        lease_token = NULL, lease_until = NULL, worker_id = NULL WHERE id = ?
    `, retry ? 'queued' : 'dead_letter', now, error, available, job.id);
    await this.event(db, job.id, now, retry ? 'retry_scheduled' : 'dead_lettered', {
      attempt: job.attempts, worker_id: job.worker_id, reason, error,
      ...timing,
      ...(retry ? { available_at: available } : {}),
    }, job.tenant_id);
  }

  async recover(db, now) {
    const expired = await db.all(`
      SELECT * FROM jobs WHERE status = 'running' AND lease_until <= ?
      ORDER BY lease_until, seq LIMIT 100
    `, now);
    for (const job of expired) {
      if (job.cancel_requested_at !== null) {
        await this.markCancelled(db, job, now, { reason: 'lease_expired', worker_id: job.worker_id, lease_until: job.lease_until });
      } else {
        await this.fail(db, job, now, 'Worker lease expired', true, 'lease_expired', { lease_until: job.lease_until });
      }
    }
  }

  async sweep() {
    const expired = await this.database.transaction(async (db) => db.one(`
      SELECT 1 FROM jobs WHERE status = 'running' AND lease_until <= ? LIMIT 1
    `, await db.now()), { readOnly: true });
    if (expired) await this.database.transaction(async (db) => this.recover(db, await db.now()));
  }

  // Only independent terminal jobs are eligible. Preserve replay history,
  // unresolved dead letters, and keys needed to deduplicate submissions.
  prune(days) {
    if (!Number.isInteger(days) || days < 1 || days > 3650) throw new RangeError('Invalid retention period.');
    return this.database.transaction(async db => {
      const cutoff = await db.now() - days * 86400000;
      const rows = await db.all(`SELECT id FROM jobs
        WHERE status IN ('succeeded', 'cancelled') AND updated_at < ?
          AND replay_of IS NULL AND idempotency_key IS NULL
        ORDER BY updated_at, seq LIMIT 100`, cutoff);
      if (!rows.length) return 0;
      const ids = rows.map(row => row.id);
      const placeholders = ids.map(() => '?').join(', ');
      await db.run(`DELETE FROM job_events WHERE job_id IN (${placeholders})`, ...ids);
      return db.run(`DELETE FROM jobs WHERE id IN (${placeholders})`, ...ids);
    });
  }

  metrics() {
    return this.database.transaction(async (db) => {
      const now = await db.now();
      const rows = await db.all('SELECT id, weight FROM tenants ORDER BY id');
      const tenants = new Map(rows.map((tenant) => [tenant.id, { ...tenant, counts: { queued: 0, running: 0 } }]));
      const groups = await db.all(`SELECT tenant_id, status, count(*) AS count, min(available_at) AS earliest FROM jobs
        WHERE status IN ('queued', 'running') GROUP BY tenant_id, status`);
      for (const { tenant_id, status, count, earliest } of groups) {
        const tenant = tenants.get(tenant_id);
        tenant.counts[status] = count;
        if (status === 'queued') tenant.oldest_ready_ms = Math.max(0, now - earliest);
      }
      const { busy, capacity } = await db.one(`SELECT COALESCE(sum(slots), 0) AS capacity,
        COALESCE(sum((SELECT count(*) FROM jobs j WHERE j.worker_id = w.id AND j.status = 'running')), 0) AS busy
        FROM workers w WHERE w.slots IS NOT NULL AND w.last_seen >= ?`, now - Math.max(10_000, this.leaseMs * 2));
      const totals = await db.all('SELECT tenant_id, metric, bucket, samples, amount FROM metric_totals');
      return { at: now, tenants: [...tenants.values()], workers: { busy: Number(busy), capacity: Number(capacity) }, totals,
        schedulerLockWait: this.schedulerLockWait?.snapshot() };
    }, { readOnly: true });
  }

  dashboard(status) {
    return this.database.transaction(async (db) => {
      const now = await db.now();
      const grouped = await db.all(`
        SELECT tenant_id, status, count(*) AS total,
          sum(CASE WHEN available_at <= ? THEN 1 ELSE 0 END) AS eligible,
          min(CASE WHEN available_at <= ? THEN available_at END) AS earliest
        FROM jobs GROUP BY tenant_id, status
      `, now, now);
      const counts = Object.fromEntries(jobStatuses.map((state) => [state, 0]));
      const records = await db.all(`SELECT id, name, weight, max_running, ${quotaColumns} FROM tenants ORDER BY ${db.tenantOrder}`);
      const byId = new Map(records.map((tenant) => [tenant.id, Object.assign(tenant, {
        ...counts, ready: 0, oldest_ready_ms: null,
      })]));
      for (const { tenant_id, status: state, total, eligible, earliest } of grouped) {
        const tenant = byId.get(tenant_id);
        counts[state] += total;
        tenant[state] = total;
        if (state === 'queued') {
          tenant.ready = eligible;
          tenant.oldest_ready_ms = earliest === null ? null : now - earliest;
        }
      }
      const columns = 'id, tenant_id, kind, status, priority, attempts, max_attempts, created_at, updated_at, worker_id, cancel_requested_at';
      const jobs = status
        ? await db.all(`SELECT ${columns} FROM jobs WHERE status = ? ORDER BY seq DESC LIMIT 25`, status)
        : await db.all(`SELECT ${columns} FROM jobs ORDER BY seq DESC LIMIT 25`);
      const workers = await db.all(`
        SELECT w.id, w.last_seen, w.slots,
          (SELECT count(*) FROM jobs j WHERE j.worker_id = w.id AND j.status = 'running') AS running
        FROM workers w WHERE w.last_seen >= ? ORDER BY w.id
      `, now - Math.max(10_000, this.leaseMs * 2));
      const { dispatches } = await db.one('SELECT dispatches FROM scheduler_state WHERE id = 1');
      const profiles = this.costMode === 'static' ? [] : await db.all(`SELECT * FROM cost_profiles
        ORDER BY updated_at DESC, tenant_id, kind LIMIT 50`);
      const estimator = {
        mode: this.costMode, minimum_samples: minimumSamples, unit_ms: costUnitMs,
        profiles: profiles.map(profile => ({
          ...profile, estimated_cost: dispatchCost(this.costMode, profile.last_declared_cost, profile).estimated_cost,
        })),
      };
      return { at: now, counts, tenants: records, jobs, workers, lease_ms: this.leaseMs, dispatches, estimator };
    }, { readOnly: true });
  }
}

export class Store extends Ledger {
  constructor(filename, { clock = Date.now, ...options } = {}) {
    super(new SQLite(filename, clock), options);
  }
}
