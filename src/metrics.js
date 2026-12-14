export const durationBucketsMs = [5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 300_000];
export const lockBucketsMs = [0.25, 0.5, 1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000];

function bucketOf(bounds, value) {
  const index = bounds.findIndex((bound) => value <= bound);
  return index === -1 ? bounds.length : index;
}

export function lockWaitHistogram() {
  const bins = Array.from({ length: lockBucketsMs.length + 1 }, () => ({ samples: 0, amount: 0 }));
  return {
    observe(ms) {
      const bin = bins[bucketOf(lockBucketsMs, ms)];
      bin.samples++;
      bin.amount += ms;
    },
    snapshot: () => bins.map((bin) => ({ ...bin })),
  };
}

export async function recordJobMetrics(db, tenant, event, details) {
  const observations = [];
  if (event === 'claimed') {
    if (details.reclaimed) observations.push(['lease_reclaims', -1, 1]);
    observations.push(['dispatch_cost', -1, details.cost]);
    observations.push(['queue_wait', bucketOf(durationBucketsMs, details.queue_wait_ms), details.queue_wait_ms]);
  }
  if (details.handler_duration_ms !== undefined) {
    observations.push(['execution_duration', bucketOf(durationBucketsMs, details.handler_duration_ms), details.handler_duration_ms]);
  }
  if (event === 'retry_scheduled') observations.push(['retries', -1, 1]);
  if (details.reason === 'lease_expired') observations.push(['lease_expirations', -1, 1]);
  if (['succeeded', 'dead_lettered', 'cancelled'].includes(event)) observations.push([event, -1, 1]);
  if (!observations.length) return;

  // Update one bin per observation. The ledger transaction commits the event and its counters together.
  await db.run(`INSERT INTO metric_totals (tenant_id, metric, bucket, samples, amount)
    VALUES ${observations.map(() => '(?, ?, ?, 1, ?)').join(', ')}
    ON CONFLICT (tenant_id, metric, bucket) DO UPDATE SET
      samples = metric_totals.samples + excluded.samples, amount = metric_totals.amount + excluded.amount`,
  ...observations.flatMap((values) => [tenant, ...values]));
}

function labelValue(value) {
  return String(value).replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"');
}

// Compact cumulative snapshots. Keep the raw, non-cumulative bin counts so
// the console can subtract any two samples without averaging percentiles.
export function metricSnapshot({ at, tenants, workers, totals, schedulerLockWait }) {
  const counters = { succeeded: 0, retries: 0, dead_lettered: 0, lease_expirations: 0, lease_reclaims: 0 };
  const costs = new Map(tenants.map(t => [t.id, 0]));
  const wait = Array(durationBucketsMs.length + 1).fill(0);
  for (const { tenant_id, metric, bucket, samples, amount } of totals) {
    if (metric === 'queue_wait') wait[bucket] += samples;
    else if (metric === 'dispatch_cost') costs.set(tenant_id, amount);
    else if (Object.hasOwn(counters, metric)) counters[metric] += amount;
  }
  return {
    at, ...workers, ...counters,
    queued: tenants.reduce((n, t) => n + t.counts.queued, 0),
    running: tenants.reduce((n, t) => n + t.counts.running, 0),
    service: Object.fromEntries(costs),
    wait, lock: schedulerLockWait?.map(bin => bin.samples) ?? null,
    waitBounds: durationBucketsMs, lockBounds: lockBucketsMs,
  };
}

export function prometheusMetrics({ tenants, workers, totals, schedulerLockWait }) {
  const lines = [];
  const type = (name, kind, help) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${kind}`);
  };
  const sample = (name, value, labels = {}) => {
    const pairs = Object.entries(labels).map(([key, val]) => `${key}="${labelValue(val)}"`);
    lines.push(`${name}${pairs.length ? `{${pairs.join(',')}}` : ''} ${value}`);
  };
  const histogram = (name, bins, bounds, labels) => {
    let count = 0;
    let sum = 0;
    for (let index = 0; index <= bounds.length; index++) {
      count += bins[index]?.samples ?? 0;
      sum += bins[index]?.amount ?? 0;
      sample(`${name}_bucket`, count, { ...labels, le: index === bounds.length ? '+Inf' : bounds[index] / 1_000 });
    }
    sample(`${name}_count`, count, labels);
    sample(`${name}_sum`, sum / 1_000, labels);
  };
  const recorded = new Map();
  for (const { tenant_id, metric, bucket, samples, amount } of totals) {
    const key = `${tenant_id}/${metric}`;
    if (!recorded.has(key)) recorded.set(key, {});
    recorded.get(key)[bucket] = { samples, amount };
  }
  const counter = (id, metric) => recorded.get(`${id}/${metric}`)?.[-1]?.amount ?? 0;

  type('fairslot_jobs', 'gauge', 'Queued and running jobs currently recorded by tenant.');
  for (const { id, counts } of tenants) {
    for (const [status, count] of Object.entries(counts)) sample('fairslot_jobs', count, { tenant: id, status });
  }
  type('fairslot_tenant_weight', 'gauge', 'Configured relative dispatch weight.');
  for (const { id, weight } of tenants) sample('fairslot_tenant_weight', weight, { tenant: id });
  type('fairslot_oldest_ready_seconds', 'gauge', 'Age of the oldest eligible queued job, zero if none are ready.');
  for (const tenant of tenants) sample('fairslot_oldest_ready_seconds', (tenant.oldest_ready_ms ?? 0) / 1000, { tenant: tenant.id });

  for (const [name, metric, help] of [
    ['fairslot_dispatch_service_cost_total', 'dispatch_cost', 'Estimated cost charged at dispatch.'],
    ['fairslot_retries_total', 'retries', 'Attempts rescheduled for retry.'],
    ['fairslot_lease_expirations_total', 'lease_expirations', 'Running leases expired by the coordinator.'],
    ['fairslot_lease_reclaims_total', 'lease_reclaims', 'New claims following a lease expiration retry.'],
  ]) {
    type(name, 'counter', help);
    for (const { id } of tenants) sample(name, counter(id, metric), { tenant: id });
  }
  type('fairslot_jobs_completed_total', 'counter', 'Jobs reaching a terminal state, including migrated terminal jobs.');
  for (const { id } of tenants) {
    for (const [outcome, metric] of [['succeeded', 'succeeded'], ['dead_letter', 'dead_lettered'], ['cancelled', 'cancelled']]) {
      sample('fairslot_jobs_completed_total', counter(id, metric), { tenant: id, outcome });
    }
  }
  for (const [name, metric, help] of [
    ['fairslot_queue_wait_seconds', 'queue_wait', 'Seconds from eligibility to claim for each attempt.'],
    ['fairslot_execution_duration_seconds', 'execution_duration', 'Handler wall-clock seconds reported on accepted worker finishes.'],
  ]) {
    type(name, 'histogram', help);
    for (const { id } of tenants) histogram(name, recorded.get(`${id}/${metric}`) ?? {}, durationBucketsMs, { tenant: id });
  }
  type('fairslot_worker_slots', 'gauge', 'Registered slots on recently seen workers, by state.');
  sample('fairslot_worker_slots', workers.busy, { state: 'busy' });
  sample('fairslot_worker_slots', Math.max(0, workers.capacity - workers.busy), { state: 'available' });
  if (schedulerLockWait) {
    type('fairslot_scheduler_lock_wait_seconds', 'histogram', 'Process-local PostgreSQL scheduler lock acquisition round trip in seconds.');
    histogram('fairslot_scheduler_lock_wait_seconds', schedulerLockWait, lockBucketsMs);
  }
  return `${lines.join('\n')}\n`;
}
