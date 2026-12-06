import assert from 'node:assert/strict';
import { availableParallelism, cpus, platform, release, totalmem } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { lockBucketsMs } from '../src/metrics.js';
import { tenants as demoTenants } from '../src/scenario.js';
import { launchProcess, openPostgresFixture, startPostgresCoordinator } from './postgres-fixture.js';

const usage = 'Usage: npm run benchmark:postgres -- [bulk jobs, 20–5000] or --suite [--jobs=120] [--runs=3] [--seed=42] [--case=name]';
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  suite: { type: 'boolean' }, jobs: { type: 'string' }, runs: { type: 'string' },
  seed: { type: 'string' }, case: { type: 'string' },
} });

function option(text, fallback, min, max) {
  const value = Number(text ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(usage);
  return value;
}

function benchmarkCases() {
  if (!values.suite) {
    if (positionals.length > 1 || Object.keys(values).length) throw new Error(usage);
    const counts = [option(positionals[0], 360, 20, 5_000), 48, 36, 36];
    return [1, 2].map((coordinators) => ({ name: 'baseline', coordinators, workers: 4, slots: 2,
      tenants: demoTenants, counts, costs: [1], duration: 25 }));
  }
  if (positionals.length) throw new Error(usage);
  const n = option(values.jobs, 120, 12, 500);
  const uniform = [n, n, n];
  const tenantSet = (weights) => weights.map((weight, index) => ({
    id: `bench-${index + 1}`, name: `Benchmark ${index + 1}`, weight, max_running: 16,
  }));
  const equal = tenantSet([1, 1, 1]);
  const weighted = tenantSet([1, 2, 4]);
  const standard = { coordinators: 1, workers: 4, slots: 2, counts: uniform, costs: [1], duration: 12 };
  const cases = [
    { ...standard, name: 'equal', tenants: equal, workers: 2 },
    { ...standard, name: 'equal', tenants: equal },
    { ...standard, name: 'weighted', tenants: weighted },
    ...[1, 2].map((coordinators) => ({ ...standard, name: 'mixed-cost', tenants: weighted, costs: [1, 2, 4], coordinators })),
    { ...standard, name: 'noisy-neighbor', tenants: demoTenants, coordinators: 2,
      counts: [n * 10, Math.ceil(n / 2), Math.ceil(n / 2), Math.ceil(n / 3)] },
    { ...standard, name: 'worker-crash', tenants: equal, coordinators: 2, duration: 30,
      counts: uniform.map((count) => Math.max(36, count)), crash: true },
  ];
  const selected = cases.filter(({ name }) => !values.case || name === values.case);
  if (!selected.length) throw new Error(`Unknown case '${values.case}'. Choose ${[...new Set(cases.map(({ name }) => name))].join(', ')}.`);
  return selected;
}

function makeWorkload({ tenants, counts, costs, duration, crash }, seed) {
  let state = seed;
  const jobs = tenants.flatMap(({ id }, tenantIndex) => Array.from({ length: counts[tenantIndex] }, () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    const cost = costs[Math.floor(state / (2 ** 32) * costs.length)];
    return { tenant_id: id, kind: 'wait', cost, payload: { duration_ms: duration * cost } };
  }));
  if (crash) jobs[0].payload.duration_ms = 2_000;
  return jobs;
}

async function request(base, path, body) {
  const response = await fetch(`${base}${path}`, {
    signal: AbortSignal.timeout(5_000),
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json();
  assert.equal(response.status, body ? 201 : 200, `${path}: ${JSON.stringify(data)}`);
  return data;
}

async function mapInBatches(items, operation) {
  const results = [];
  for (let i = 0; i < items.length; i += 8) {
    const batch = items.slice(i, i + 8);
    results.push(...await Promise.all(batch.map((item, index) => operation(item, i + index))));
  }
  return results;
}

const round = (value) => Number(value.toFixed(2));

function percentiles(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (p) => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

async function lockSamples(coordinators) {
  return Promise.all(coordinators.map(async ({ base }) => {
    const response = await fetch(`${base}/metrics`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    const content = await response.text();
    const sample = (suffix) => Number(new RegExp(`^fairslot_scheduler_lock_wait_seconds_${suffix} (\\S+)$`, 'm').exec(content)?.[1]);
    const buckets = [...content.matchAll(/^fairslot_scheduler_lock_wait_seconds_bucket\{le="[^"]+"\} (\d+)$/gm)]
      .map(([, value]) => Number(value));
    assert.equal(buckets.length, lockBucketsMs.length + 1);
    const count = sample('count');
    const sum = sample('sum');
    assert.equal(buckets.at(-1), count);
    assert.ok(Number.isFinite(sum));
    return { count, sum, buckets };
  }));
}

function lockStats(before, after) {
  return after.map(({ count, sum, buckets }, index) => {
    const previous = before[index];
    const observed = count - previous.count;
    assert.ok(observed > 0);
    const bucket = buckets.findIndex((total, bin) => total - previous.buckets[bin] >= Math.ceil(observed * 0.95));
    return { coordinator: index + 1, acquisitions: observed,
      mean_ms: round((sum - previous.sum) * 1_000 / observed), p95_bucket_upper_bound_ms: lockBucketsMs[bucket] ?? null };
  });
}

function summarize(jobs, config, failure) {
  const attempts = [];
  for (const job of jobs) {
    assert.equal(job.status, 'succeeded');
    assert.deepEqual(job.result, { duration_ms: job.payload.duration_ms });
    assert.equal(job.events[0].event, 'submitted');
    assert.equal(job.events.at(-1).event, 'succeeded');
    const history = job.events.slice(1);
    assert.equal(history.length, 2 * job.attempts);
    assert.ok(job.attempts === 1 || (failure && job.attempts === 2));
    for (let index = 0; index < history.length; index += 2) {
      const [claim, disposition] = history.slice(index, index + 2);
      assert.equal(claim.event, 'claimed');
      assert.equal(claim.details.attempt, index / 2 + 1);
      assert.equal(claim.details.attempt, disposition.details.attempt);
      assert.equal(claim.details.worker_id, disposition.details.worker_id);
      assert.ok(claim.details.running <= claim.details.max_running);
      assert.equal(claim.details.worker_slots, config.slots);
      assert.ok(claim.details.worker_running > 0 && claim.details.worker_running <= config.slots);
      if (index < history.length - 2) {
        assert.equal(disposition.event, 'retry_scheduled');
        assert.equal(disposition.details.reason, 'lease_expired');
        assert.equal(claim.details.worker_id, failure.worker_id);
        const replacement = history[index + 2];
        assert.ok(replacement.at >= disposition.details.available_at);
        assert.notEqual(replacement.details.worker_id, failure.worker_id);
      } else {
        assert.ok(Number.isSafeInteger(disposition.details.handler_duration_ms));
      }
      attempts.push({ claim, disposition, tenant: job.tenant_id, job_id: job.id });
    }
  }
  attempts.sort((a, b) => a.claim.details.dispatch - b.claim.details.dispatch);
  for (const [index, { claim }] of attempts.entries()) assert.equal(claim.details.dispatch, index + 1);
  const firstDispatches = attempts.slice(0, config.tenants.length).map(({ tenant }) => tenant);
  assert.equal(new Set(firstDispatches).size, config.tenants.length);
  const start = attempts[0].claim.at;
  const finish = Math.max(...jobs.map(({ updated_at }) => updated_at));
  const drain = finish - start;
  assert.ok(drain > 0);
  const firstIneligible = attempts.findIndex(({ claim }) => claim.details.eligible_tenants !== config.tenants.length);
  const window = firstIneligible < 0 ? attempts : attempts.slice(0, firstIneligible);
  const serviceTotal = window.reduce((sum, { claim }) => sum + claim.details.cost, 0);
  const weightTotal = config.tenants.reduce((sum, { weight }) => sum + weight, 0);
  let leasedMs = 0;
  for (const { claim, disposition } of attempts) {
    const end = failure?.worker_id === claim.details.worker_id ? Math.min(disposition.at, failure.at) : disposition.at;
    leasedMs += Math.max(0, end - claim.at);
  }
  const capacityMs = config.slots * (config.workers * drain - (failure ? finish - failure.at : 0));
  const utilization = leasedMs / capacityMs;
  assert.ok(utilization >= 0 && utilization <= 1);
  const rows = config.tenants.map(({ id, weight }, index) => {
    const own = attempts.filter(({ tenant }) => tenant === id);
    const first = own.filter(({ claim }) => claim.details.attempt === 1);
    assert.equal(first.length, config.counts[index]);
    const service = window.filter(({ tenant }) => tenant === id).reduce((sum, { claim }) => sum + claim.details.cost, 0);
    return { tenant: id, jobs: first.length, first_dispatch_ms: first[0].claim.at - start,
      queue_wait_ms: percentiles(first.map(({ claim }) => claim.details.queue_wait_ms)),
      expected_share_pct: round(weight * 100 / weightTotal), observed_share_pct: round(service * 100 / serviceTotal),
      deviation_pp: round(100 * (service / serviceTotal - weight / weightTotal)) };
  });
  let recovery;
  if (failure) {
    const retries = attempts.filter(({ claim }) => claim.details.attempt === 2);
    const sentinel = retries.find(({ job_id }) => job_id === failure.job_id);
    assert.ok(sentinel, 'The killed worker must leave a lease to recover.');
    recovery = { queued_at_failure: failure.queued, recovered_jobs: retries.length,
      sentinel_reclaim_ms: sentinel.claim.at - failure.at,
      sentinel_finish_ms: sentinel.disposition.at - failure.at,
      slowest_reclaim_ms: Math.max(...retries.map(({ claim }) => claim.at - failure.at)) };
  }
  return { completed: jobs.length, attempts: attempts.length, drain_ms: drain, jobs_per_second: round(jobs.length * 1_000 / drain),
    queue_wait_ms: percentiles(attempts.map(({ claim }) => claim.details.queue_wait_ms)),
    execution_ms: percentiles(attempts.map(({ disposition }) => disposition.details.handler_duration_ms).filter(Number.isFinite)),
    full_eligibility_dispatches: window.length, worker_slot_utilization_pct: round(utilization * 100),
    first_dispatches: firstDispatches, ...(recovery && { recovery }), tenants: rows };
}

async function benchmark(config, seed) {
  const fixture = await openPostgresFixture();
  try {
    const { url, cleanups } = fixture;
    const postgres = await fixture.version();
    const coordinators = await Promise.all(Array.from({ length: config.coordinators }, () =>
      startPostgresCoordinator(url, cleanups, { leaseMs: config.crash ? 1_500 : 6_000 })));
    const select = (index) => coordinators[index % coordinators.length].base;
    for (const tenant of config.tenants) {
      if (!demoTenants.includes(tenant)) await request(select(0), '/api/tenants', tenant);
    }
    const workload = makeWorkload(config, seed);
    const submitted = await mapInBatches(workload, (job, index) => request(select(index), '/api/jobs', job));
    const before = await lockSamples(coordinators);
    const started = performance.now();
    const workers = new Map(Array.from({ length: config.workers }, (_, index) => {
      const id = `benchmark-${index + 1}`;
      const worker = launchProcess('src/worker.js', { FAIRSLOT_URLS: select(index), FAIRSLOT_WORKER_ID: id,
        FAIRSLOT_SLOTS: String(config.slots), FAIRSLOT_KEY: '', FAIRSLOT_WORKER_KEY: '', FAIRSLOT_HANDLERS_MODULE: '',
        FAIRSLOT_LOG_LEVEL: 'error' }, cleanups);
      return [id, worker];
    }));
    let failure;
    const unexpectedExit = new Promise((_, reject) => {
      for (const [id, { exit }] of [...workers, ...coordinators.map((running, index) => [`coordinator-${index + 1}`, running])]) {
        exit.then(([code, signal]) => {
          if (failure?.worker_id !== id) reject(new Error(`${id} exited early (${signal ?? `code ${code}`}).`));
        }, reject);
      }
    });
    await Promise.race([unexpectedExit, (async () => {
      while (performance.now() - started < 150_000) {
        const dashboard = await request(select(0), '/api/dashboard');
        assert.equal(dashboard.counts.dead_letter, 0);
        if (dashboard.counts.succeeded === workload.length) {
          assert.deepEqual(dashboard.counts, { queued: 0, running: 0, succeeded: workload.length, dead_letter: 0, cancelled: 0 });
          assert.ok(!config.crash || failure, 'The workload finished before the worker fault was injected.');
          return;
        }
        if (config.crash && !failure) {
          const sentinel = await request(select(0), `/api/jobs/${submitted[0].id}`);
          if (sentinel.status === 'running') {
            const snapshot = await request(select(0), '/api/dashboard');
            assert.ok(snapshot.counts.queued > config.workers, 'The worker crash requires a sustained backlog.');
            failure = { at: snapshot.at, queued: snapshot.counts.queued, worker_id: sentinel.worker_id, job_id: sentinel.id };
            await workers.get(sentinel.worker_id).stop();
          }
        }
        await sleep(75);
      }
      throw new Error(`Timed out waiting for ${workload.length} jobs to finish.`);
    })()]);
    const after = await lockSamples(coordinators);
    const jobs = await mapInBatches(submitted, ({ id }, index) => request(select(index), `/api/jobs/${id}`));
    return { postgres, ...summarize(jobs, config, failure), scheduler_lock: lockStats(before, after) };
  } finally {
    await fixture.close();
  }
}

const cases = benchmarkCases();
const runs = option(values.runs, values.suite ? 3 : 1, 1, 10);
const seed = option(values.seed, 42, 0, 2 ** 32 - 1);
console.log(JSON.stringify({ type: 'environment', node: process.version, os: `${platform()} ${release()}`,
  cpu: cpus()[0]?.model, logical_cpus_available: availableParallelism(), memory_gib: round(totalmem() / (1024 ** 3)), seed, runs }));
for (const config of cases) {
  const results = [];
  const { name, coordinators, workers, slots, costs, counts, duration, tenants } = config;
  const workload = { scenario: name, coordinators, workers, slots_per_worker: slots, costs, base_handler_ms: duration,
    jobs_by_tenant: Object.fromEntries(tenants.map(({ id }, index) => [id, counts[index]])),
    weights: Object.fromEntries(tenants.map(({ id, weight }) => [id, weight])) };
  for (let run = 1; run <= runs; run++) {
    const result = await benchmark(config, seed);
    results.push(result);
    console.log(JSON.stringify({ type: 'run', run, ...workload, ...result }));
  }
  if (runs > 1) console.log(JSON.stringify({ type: 'summary', ...workload,
    median_jobs_per_second: percentiles(results.map(({ jobs_per_second }) => jobs_per_second)).p50,
    median_p95_queue_wait_ms: percentiles(results.map(({ queue_wait_ms }) => queue_wait_ms.p95)).p50 }));
}
