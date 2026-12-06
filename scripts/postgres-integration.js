import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchProcess, postgresFixture, startPostgresCoordinator } from './postgres-fixture.js';
import { openPostgresStore } from '../src/postgres.js';

test('PostgreSQL coordinators share claims and a worker survives the loss of its coordinator', { timeout: 25_000 }, async (t) => {
  const { url, cleanups } = await postgresFixture(t);

  const coordinator = () => startPostgresCoordinator(url, cleanups, { leaseMs: 2_400 });

  async function http(base, path, body) {
    const response = await fetch(`${base}${path}`, {
      signal: AbortSignal.timeout(4_000),
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return { status: response.status, data: response.status === 204 ? null : await response.json() };
  }

  async function expect(base, path, body, status = 200) {
    const response = await http(base, path, body);
    assert.equal(response.status, status, JSON.stringify(response.data));
    return response.data;
  }

  async function waitForJob(base, id, status) {
    for (let i = 0; i < 120; i++) {
      const job = await expect(base, `/api/jobs/${id}`);
      if (job.status === status) return job;
      await sleep(75);
    }
    assert.fail(`Job ${id} did not reach ${status}.`);
  }

  const [first, second] = await Promise.all([coordinator(), coordinator()]);
  const a = first.base;
  const b = second.base;
  const echo = { tenant_id: 'orbit', kind: 'echo', idempotency_key: 'concurrent-submit' };
  const submissions = await Promise.all([http(a, '/api/jobs', echo), http(b, '/api/jobs', echo)]);
  assert.deepEqual(submissions.map(({ status }) => status).sort(), [200, 201]);
  assert.equal(submissions[0].data.id, submissions[1].data.id);
  await expect(a, '/api/jobs', { tenant_id: 'orbit', kind: 'echo' }, 201);

  const claims = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    http(i % 2 ? a : b, '/api/worker/v1/claim', { worker_id: `manual-${i}` })));
  assert.deepEqual(claims.map(({ status }) => status).sort(), [200, 204, 204, 204, 204, 204, 204, 204]);
  const winner = claims.findIndex(({ status }) => status === 200);
  const leased = claims[winner].data;
  assert.equal(leased.id, submissions[0].data.id);
  const finish = { lease_token: leased.lease_token, ok: true };
  const other = winner % 2 ? b : a;
  await expect(other, `/api/worker/v1/jobs/${leased.id}/finish`, finish);
  await expect(a, `/api/worker/jobs/${leased.id}/finish`, finish, 409);

  for (const tenant_id of ['northstar', 'lumen', 'terrace']) {
    await expect(a, '/api/jobs', { tenant_id, kind: 'echo' }, 201);
  }
  const wave = await Promise.all(Array.from({ length: 4 }, (_, i) =>
    expect(i % 2 ? a : b, '/api/worker/v1/claim', { worker_id: `wave-${i}` })));
  assert.equal(new Set(wave.map(({ id }) => id)).size, 4);
  assert.equal(new Set(wave.map(({ tenant_id }) => tenant_id)).size, 4);
  for (const job of wave) {
    await expect(b, `/api/worker/v1/jobs/${job.id}/finish`, { ok: true, lease_token: job.lease_token });
  }

  const worker_id = 'shared-slots';
  await expect(a, '/api/worker/v1/register', { worker_id, slots: 2 });
  for (let index = 0; index < 4; index++) {
    await expect(a, '/api/jobs', { tenant_id: 'northstar', kind: 'echo' }, 201);
  }
  const simultaneous = await Promise.all(Array.from({ length: 8 }, (_, index) =>
    http(index % 2 ? a : b, '/api/worker/v1/claim', { worker_id })));
  assert.deepEqual(simultaneous.map(({ status }) => status).sort(), [200, 200, 204, 204, 204, 204, 204, 204]);
  await expect(b, '/api/worker/v1/register', { worker_id, slots: 1 }, 409);
  for (const { data: job } of simultaneous.filter(({ status }) => status === 200)) {
    await expect(b, `/api/worker/v1/jobs/${job.id}/finish`, { ok: true, lease_token: job.lease_token });
    const next = await expect(a, '/api/worker/v1/claim', { worker_id });
    await expect(b, `/api/worker/v1/jobs/${next.id}/finish`, { ok: true, lease_token: next.lease_token });
  }

  const work = await expect(a, '/api/jobs', { tenant_id: 'orbit', kind: 'wait', payload: { duration_ms: 4_200 } }, 201);
  launchProcess('src/worker.js', {
    FAIRSLOT_URLS: `${a},${b}`, FAIRSLOT_WORKER_ID: 'failover-worker', FAIRSLOT_SLOTS: '1',
    FAIRSLOT_KEY: '', FAIRSLOT_WORKER_KEY: '', FAIRSLOT_HANDLERS_MODULE: '',
  }, cleanups);
  const running = await waitForJob(b, work.id, 'running');
  assert.equal(running.worker_id, 'failover-worker');
  const dashboard = await expect(b, '/api/dashboard');
  assert.equal(dashboard.workers.find(({ id }) => id === 'failover-worker')?.slots, 1);
  await first.stop();
  const finished = await waitForJob(b, work.id, 'succeeded');
  assert.equal(finished.attempts, 1);
  assert.deepEqual(finished.events.map(({ event }) => event), ['submitted', 'claimed', 'succeeded']);

  const next = await expect(b, '/api/jobs', { tenant_id: 'lumen', kind: 'echo' }, 201);
  assert.equal((await waitForJob(b, next.id, 'succeeded')).attempts, 1);

  const restarted = await coordinator();
  assert.deepEqual(await expect(restarted.base, `/api/jobs/${work.id}`), finished);
  const final = await expect(restarted.base, '/api/dashboard');
  assert.deepEqual(final.counts, { queued: 0, running: 0, succeeded: 11, dead_letter: 0, cancelled: 0 });
  assert.equal(final.dispatches, 11);
  const jobs = await Promise.all(final.jobs.map(({ id }) => expect(restarted.base, `/api/jobs/${id}`)));
  const dispatches = jobs.flatMap(({ events }) => events.filter(({ event }) => event === 'claimed')
    .map(({ details }) => details.dispatch)).sort((left, right) => left - right);
  assert.deepEqual(dispatches, Array.from({ length: 11 }, (_, index) => index + 1));

  const scrapes = await Promise.all([b, restarted.base].map(async (base) => {
    const response = await fetch(`${base}/metrics`, { signal: AbortSignal.timeout(3_000) });
    assert.equal(response.status, 200);
    return response.text();
  }));
  const durable = (scrape) => scrape.split('\n').filter((line) => line.startsWith('fairslot_jobs_completed_total{'));
  assert.deepEqual(durable(scrapes[0]), durable(scrapes[1]));
  assert.equal(durable(scrapes[0]).reduce((total, line) => total + Number(line.split(' ').at(-1)), 0), 11);
  const lockCount = (scrape) => Number(/^fairslot_scheduler_lock_wait_seconds_count (\d+)$/m.exec(scrape)?.[1]);
  assert.ok(lockCount(scrapes[0]) > 0);
  assert.ok(lockCount(scrapes[1]) < lockCount(scrapes[0]));
});

test('PostgreSQL migrates an existing v1 ledger and keeps its job audit history', { timeout: 15_000 }, async (t) => {
  const { url, cleanups } = await postgresFixture(t);
  const { default: { Pool } } = await import('pg');
  const pool = new Pool({ connectionString: url });
  try {
    await pool.query(await readFile(new URL('../src/migrations/001-initial.sql', import.meta.url), 'utf8'));
    await pool.query(`CREATE TABLE fairslot_migrations (version INTEGER PRIMARY KEY);
      INSERT INTO fairslot_migrations VALUES (1);
      INSERT INTO tenants (id, name, weight, max_running) VALUES ('legacy', 'Legacy', 1, 2);
      INSERT INTO jobs (id, tenant_id, kind, payload, status, priority, cost, created_at, available_at, updated_at, max_attempts)
        VALUES ('legacy-job', 'legacy', 'echo', '{}', 'queued', 1, 1, 1, 1, 1, 3);
      INSERT INTO job_events (job_id, at, event, details) VALUES ('legacy-job', 1, 'submitted', '{}');`);
  } finally {
    await pool.end();
  }
  const store = await openPostgresStore(url);
  cleanups.push(() => store.close());
  assert.equal((await store.getJob('legacy-job')).events[0].event, 'submitted');
  assert.equal((await store.cancel('legacy-job', 'migration-check')).status, 'cancelled');
  const reopened = await openPostgresStore(url);
  cleanups.push(() => reopened.close());
  assert.deepEqual((await reopened.getJob('legacy-job')).events.map(({ event }) => event), ['submitted', 'cancelled']);
});
