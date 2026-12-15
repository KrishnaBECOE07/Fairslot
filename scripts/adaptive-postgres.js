import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cpus } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchProcess, openPostgresFixture } from './postgres-fixture.js';
import { startCoordinator } from '../src/server.js';
import { openPostgresStore } from '../src/postgres.js';
import { normalizeJob } from '../src/validation.js';

const smoke = process.argv.includes('--smoke');
const count = smoke ? 10 : 48;
const modes = ['static', 'observe', 'adaptive'];
const workloads = [
  { name: 'understated', duration: [100, 500], cost: [1, 1] },
  { name: 'below-unit', duration: [20, 100], cost: [1, 5] },
];
const tenants = ['northstar', 'lumen'];
const round = (value) => Number(value.toFixed(3));

async function run({ name, duration, cost }, mode, trial) {
  const fixture = await openPostgresFixture();
  let server, ledger, worker;
  try {
    ledger = await openPostgresStore(fixture.url, { costMode: mode });
    const jobs = await ledger.submitBatch(
      tenants.flatMap((tenant_id, i) =>
        Array.from({ length: count }, () =>
          normalizeJob({
            tenant_id,
            kind: 'wait',
            cost: cost[i],
            payload: { duration_ms: duration[i] },
          }),
        ),
      ),
    );
    server = startCoordinator({ port: 0, store: ledger, log: () => {} });
    await once(server, 'listening');
    const cpu = process.cpuUsage();
    worker = launchProcess(
      'src/worker.js',
      {
        FAIRSLOT_MODE: 'demo',
        FAIRSLOT_URLS: `http://127.0.0.1:${server.address().port}`,
        FAIRSLOT_WORKER_ID: 'runner',
        FAIRSLOT_SLOTS: '2',
        FAIRSLOT_WORKER_HEALTH_FILE: '',
        FAIRSLOT_KEY: '',
        FAIRSLOT_WORKER_KEY: '',
        FAIRSLOT_WORKER_KEY_FILE: '',
        FAIRSLOT_HANDLERS_MODULE: '',
      },
      [],
    );
    const deadline = Date.now() + 90000;
    let dashboard;
    do {
      await sleep(250);
      assert.equal(worker.child.exitCode, null, 'Worker stopped early');
      assert.ok(Date.now() < deadline, 'Timed out waiting for completion');
      dashboard = await ledger.dashboard();
    } while (dashboard.counts.succeeded < jobs.length);
    const usage = process.cpuUsage(cpu);
    assert.equal(dashboard.dispatches, jobs.length);
    const events = [];
    for (const { job } of jobs) {
      const { events: history, tenant_id } = await ledger.getJob(job.id);
      assert.deepEqual(
        history.map((e) => e.event),
        ['submitted', 'claimed', 'succeeded'],
      );
      const [, claim, finish] = history;
      const d = claim.details;
      assert.equal(d.cost_mode, mode);
      assert.equal(d.declared_cost, cost[tenants.indexOf(tenant_id)]);
      if (mode !== 'adaptive') assert.equal(d.cost, d.declared_cost);
      assert.ok(Number.isInteger(finish.details.handler_duration_ms));
      events.push({
        tenant_id,
        ...d,
        start: claim.at,
        end: finish.at,
        ms: finish.details.handler_duration_ms,
      });
    }
    events.sort((a, b) => a.dispatch - b.dispatch);
    assert.ok(events.every((e, i) => e.dispatch === i + 1));
    assert.ok(events.slice(0, count).every((e) => e.eligible_tenants === 2));
    if (mode === 'adaptive') assert.ok(events.some((e) => e.cost_source === 'history'));
    const opening = events.slice(0, count);
    const perTenant = tenants.map((tenant_id, i) => {
      const work = opening.filter((e) => e.tenant_id === tenant_id);
      const waits = events
        .filter((e) => e.tenant_id === tenant_id)
        .map((e) => e.queue_wait_ms)
        .sort((a, b) => a - b);
      return {
        tenant_id,
        duration_ms: duration[i],
        declared_cost: cost[i],
        opening_jobs: work.length,
        opening_handler_ms: work.reduce((sum, e) => sum + e.ms, 0),
        opening_charged: work.reduce((sum, e) => sum + e.cost, 0),
        p95_wait_ms: waits[Math.ceil(count * 0.95) - 1],
      };
    });
    const [a, b] = perTenant.map((t) => t.opening_handler_ms);
    const elapsed = Math.max(...events.map((e) => e.end)) - events[0].start;
    return {
      workload: name,
      mode,
      trial,
      postgres: await fixture.version(),
      node: process.version,
      platform: process.platform,
      cpu: cpus()[0].model.trim(),
      jobs: jobs.length,
      slots: 2,
      opening_dispatches: count,
      deviation_pp: round(Math.abs((100 * a) / (a + b) - 50)),
      jobs_per_second: round((jobs.length * 1000) / elapsed),
      coordinator_cpu_ms: round((usage.user + usage.system) / 1000),
      retries: dashboard.dispatches - jobs.length,
      tenants: perTenant,
    };
  } finally {
    try {
      if (worker) await worker.stop();
      if (server?.listening) await new Promise((resolve) => server.close(resolve));
      await ledger?.close();
    } finally {
      await fixture.close();
    }
  }
}

// Rotate execution order to avoid giving a single mode every cold start.
for (let trial = 0; trial < (smoke ? 1 : 3); trial++) {
  for (const workload of smoke ? workloads.slice(1) : workloads) {
    for (let i = 0; i < modes.length; i++) {
      const report = await run(workload, modes[(trial + i) % modes.length], trial + 1);
      console.log(JSON.stringify(report));
    }
  }
}
