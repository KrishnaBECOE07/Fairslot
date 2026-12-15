import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { describe } from 'node:test';
import { postgresFixture } from '../scripts/postgres-fixture.js';
import { simulate } from '../src/scenario.js';
import { Store } from '../src/store.js';
import { normalizeJob } from '../src/validation.js';

async function engine(t, open) {
  let now = 10_000;
  const database = await open(t);
  const store = await database({ clock: () => now, leaseMs: 1_000, agingMs: 2_000 });
  return {
    store,
    submit: async (input = {}) => (await store.submit(normalizeJob({ tenant_id: 'northstar', kind: 'echo', ...input }))).job,
    advance: (ms) => { now += ms; },
  };
}

function contract(name, open) {
  describe(name, () => {
    test('observations survive restart, charge future claims and leave keyed submissions intact', async (t) => {
      const database = await open(t, true);
      const observe = await database({});
      const input = { kind: 'wait', tenant_id: 'northstar', cost: 2 };
      const request = normalizeJob({ ...input, idempotency_key: 'adaptive-example' });
      const { job } = await observe.submit(request);
      for (let i = 0; i < 4; i++) {
        if (i) await observe.submit(normalizeJob(input));
        const work = await observe.claim('worker');
        const decision = (await observe.getJob(work.id)).events.at(-1).details;
        assert.equal(decision.cost, 2);
        assert.equal(decision.cost_mode, 'observe');
        assert.equal(decision.cost_samples, i);
        assert.equal(decision.estimated_cost, i ? 5 : null);
        await observe.finish(work.id, work.lease_token, { ok: true, handler_duration_ms: 500 });
        await assert.rejects(
          observe.finish(work.id, work.lease_token, { ok: true, handler_duration_ms: 5000 }),
          { status: 409 },
        );
      }
      await observe.close();
      const active = await database({ costMode: 'adaptive' });
      assert.equal((await active.submit(request)).job.id, job.id);
      for (const [change, expected] of [
        [{}, 5],
        [{ kind: 'echo' }, 2],
        [{ tenant_id: 'lumen' }, 2],
      ]) {
        await active.submit(normalizeJob({ ...input, ...change }));
        const work = await active.claim('worker');
        const d = (await active.getJob(work.id)).events.at(-1).details;
        assert.equal(work.cost, 2);
        assert.equal(d.declared_cost, 2);
        assert.equal(d.cost, expected);
        assert.equal(d.service_after - d.service_before, expected);
        assert.equal(d.cost_source, expected === 5 ? 'history' : 'declared');
        await active.finish(work.id, work.lease_token, { ok: true });
      }
      const { profiles } = (await active.dashboard()).estimator;
      assert.equal(profiles.length, 1);
      assert.equal(profiles[0].samples, 4);
      const { totals } = await active.metrics();
      assert.equal(
        totals.find((r) => r.metric === 'dispatch_cost' && r.tenant_id === 'northstar').amount,
        15,
      );
      await active.close();
      const fixed = await database({ costMode: 'static' });
      await fixed.submit(normalizeJob(input));
      const work = await fixed.claim('worker');
      assert.equal((await fixed.getJob(work.id)).events.at(-1).details.cost, 2);
      await fixed.finish(work.id, work.lease_token, { ok: true, handler_duration_ms: 7000 });
      await fixed.close();
      assert.equal((await (await database({})).dashboard()).estimator.profiles[0].samples, 4);
    });

    test('concurrent successful finishes train once each while cancellations and failures are excluded', async (t) => {
      const { store, submit } = await engine(t, open);
      for (let i = 0; i < 5; i++) await submit({ max_attempts: 1 });
      const [a, b] = await Promise.all([store.claim('a'), store.claim('b')]);
      const success = { ok: true, handler_duration_ms: 800 };
      await Promise.all([
        store.finish(a.id, a.lease_token, success),
        store.finish(b.id, b.lease_token, success),
      ]);
      const failed = await store.claim('a');
      await store.finish(failed.id, failed.lease_token, {
        ok: false,
        retryable: false,
        error: 'test',
        handler_duration_ms: 9000,
      });
      const cancelled = await store.claim('a');
      await store.cancel(cancelled.id, 'operator');
      await store.finish(cancelled.id, cancelled.lease_token, { ...success, handler_duration_ms: 9000 });
      const last = await store.claim('a');
      await store.finish(last.id, last.lease_token, { ...success, handler_duration_ms: 300 });
      const [profile] = (await store.dashboard()).estimator.profiles;
      assert.equal(profile.samples, 3);
      assert.equal(profile.ewma_ms, 700);
      assert.equal(profile.estimated_cost, 7);
    });

    test('retention preserves active work, keys, replay lineage and recent history', async (t) => {
      const { store, submit, advance } = await engine(t, open);
      async function finish(ok = true) {
        const job = await store.claim('runner');
        await store.finish(job.id, job.lease_token, ok ? { ok } : { ok, retryable: false, error: 'test' });
      }
      const completed = await submit();
      await finish();
      const cancelled = await submit();
      await store.cancel(cancelled.id, 'operator');
      const keyed = await submit({ idempotency_key: 'retained' });
      await finish();
      const failed = await submit();
      await finish(false);
      const replay = await store.replay(failed.id, 'operator');
      await finish();
      const queued = await submit();
      advance(86_400_001);
      const recent = await submit();
      await store.cancel(recent.id, 'operator');
      assert.throws(() => store.prune(0), RangeError);
      assert.equal(await store.prune(1), 2);
      assert.equal(await store.prune(1), 0);
      for (const job of [completed, cancelled]) await assert.rejects(store.getJob(job.id), /not found/);
      assert.equal((await store.getJob(queued.id)).status, 'queued');
      assert.equal((await store.getJob(recent.id)).status, 'cancelled');
      assert.equal((await submit({ idempotency_key: 'retained' })).id, keyed.id);
      assert.equal((await store.replay(failed.id, 'operator')).job.id, replay.job.id);
      assert.equal((await store.getJob(replay.job.id)).events.at(-1).event, 'succeeded');
    });

    test('dispatch spreads a burst across eligible tenants and persists the decision', async (t) => {
      const { store, submit } = await engine(t, open);
      for (let n = 0; n < 10; n++) await submit();
      for (const tenant_id of ['lumen', 'orbit', 'terrace']) await submit({ tenant_id });
      const jobs = [];
      for (let n = 0; n < 4; n++) jobs.push(await store.claim('worker'));
      assert.equal(new Set(jobs.map((job) => job.tenant_id)).size, 4);
      const { events, lease_token } = await store.getJob(jobs[0].id);
      assert.equal(events[1].event, 'claimed');
      assert.equal(events[1].details.eligible_tenants, 4);
      assert.equal(lease_token, undefined);
    });

    test('weighted share tracks estimated cost under continuously eligible demand', async (t) => {
      const { store, submit } = await engine(t, open);
      await store.addTenant({ id: 'a', name: 'A', weight: 2, max_running: 1 });
      await store.addTenant({ id: 'b', name: 'B', weight: 1, max_running: 1 });
      for (let n = 0; n < 100; n++) {
        await submit({ tenant_id: 'a', cost: 3 });
        await submit({ tenant_id: 'b', cost: 1 });
      }
      const service = { a: 0, b: 0 };
      for (let n = 0; n < 100; n++) {
        const job = await store.claim('worker');
        service[job.tenant_id] += job.cost;
        await store.finish(job.id, job.lease_token, { ok: true });
      }
      assert.ok(Math.abs(service.a - 2 * service.b) <= 3, JSON.stringify(service));
    });

    test('new tenants join at the global floor and cannot spend accumulated idle credit', async (t) => {
      const { store, submit } = await engine(t, open);
      for (let n = 0; n < 35; n++) await submit();
      for (let n = 0; n < 20; n++) {
        const job = await store.claim('worker');
        await store.finish(job.id, job.lease_token, { ok: true });
      }
      for (let n = 0; n < 10; n++) await submit({ tenant_id: 'lumen' });
      const ids = [];
      for (let n = 0; n < 6; n++) {
        const job = await store.claim('worker');
        ids.push(job.tenant_id);
        await store.finish(job.id, job.lease_token, { ok: true });
      }
      assert.equal(ids.filter((id) => id === 'lumen').length, 3);
    });

    test('concurrent limits, eligibility, priority, and aging', async (t) => {
      const { store, submit, advance } = await engine(t, open);
      const older = await submit({ tenant_id: 'orbit', priority: 0 });
      const high = await submit({ tenant_id: 'orbit', priority: 2 });
      const delayed = await submit({ tenant_id: 'orbit', priority: 2, delay_ms: 5_000 });
      const first = await store.claim('worker-1');
      assert.equal(first.id, high.id);
      assert.equal(await store.claim('worker-2'), null);
      await store.finish(first.id, first.lease_token, { ok: true });
      advance(2_000);
      const later = await submit({ tenant_id: 'orbit', priority: 2 });
      const second = await store.claim('worker-2');
      assert.equal(second.id, older.id);
      assert.equal((await store.getJob(second.id)).events.at(-1).details.rule, 'aging');
      await store.finish(second.id, second.lease_token, { ok: true });
      const third = await store.claim('worker-3');
      assert.equal(third.id, later.id);
      await store.finish(third.id, third.lease_token, { ok: true });
      assert.equal(await store.claim('worker-3'), null);
      advance(3_000);
      assert.equal((await store.claim('worker-3')).id, delayed.id);
    });

    test('heartbeat postpones recovery, expired leases are fenced, and exhausted jobs dead-letter', async (t) => {
      const { store, submit, advance } = await engine(t, open);
      const job = await submit({ max_attempts: 2 });
      const first = await store.claim('worker-1');
      advance(700);
      await store.heartbeat(job.id, first.lease_token);
      advance(350);
      await store.sweep();
      assert.equal((await store.getJob(job.id)).status, 'running');

      advance(650);
      await assert.rejects(store.finish(job.id, first.lease_token, { ok: true }), { status: 409 });
      await store.sweep();
      assert.equal((await store.getJob(job.id)).events.at(-1).details.reason, 'lease_expired');
      assert.equal(await store.claim('worker-2'), null);
      advance(500);
      const second = await store.claim('worker-2');
      assert.equal(second.id, first.id);
      assert.notEqual(second.lease_token, first.lease_token);
      await assert.rejects(store.heartbeat(job.id, first.lease_token), { status: 409 });
      await store.finish(job.id, second.lease_token, { ok: false, error: 'Still failing', retryable: true });
      assert.equal((await store.getJob(job.id)).status, 'dead_letter');
    });

    test('worker slots cap simultaneous claims and reject an unsafe capacity reduction', async (t) => {
      const { store, submit } = await engine(t, open);
      for (let index = 0; index < 4; index++) await submit();
      const claim = () => store.claim('worker', { requireRegistration: true });
      await assert.rejects(claim(), { status: 409 });
      await store.registerWorker('worker', 2);
      const busy = (await Promise.all(Array.from({ length: 6 }, claim))).filter(Boolean);
      assert.equal(busy.length, 2);
      assert.equal(new Set(busy.map(({ id }) => id)).size, 2);
      const decisions = await Promise.all(busy.map(async ({ id }) => (await store.getJob(id)).events.at(-1).details));
      assert.deepEqual(decisions.map(({ worker_running }) => worker_running).sort(), [1, 2]);
      assert.ok(decisions.every(({ worker_slots }) => worker_slots === 2));
      await assert.rejects(store.registerWorker('worker', 1), { status: 409 });
      await assert.rejects(store.finish(busy[0].id, busy[0].lease_token, { ok: true }, 'intruder'), { status: 409 });
      await store.finish(busy[0].id, busy[0].lease_token, { ok: true }, 'worker');
      assert.equal(await store.claim('worker', { maxSlots: 1 }), null);
      await store.registerWorker('worker', 1);
      assert.equal(await claim(), null);
      await store.finish(busy[1].id, busy[1].lease_token, { ok: true }, 'worker');
      assert.equal((await claim()).worker_id, 'worker');
    });

    test('admission preserves queue space for retries and shares a durable tenant rate limit', async (t) => {
      const { store, submit, advance } = await engine(t, open);
      await store.updateQuotas('northstar', { max_queued_jobs: 1, max_backlog: 2, max_payload_bytes: 16, requests_per_minute: 2 });
      await assert.rejects(submit({ payload: { text: 'éééé' } }), { status: 413 });
      const first = await submit({ idempotency_key: 'keep' });
      const lease = await store.claim('worker');
      assert.equal(lease.id, first.id);
      await assert.rejects(submit(), { status: 429, message: 'Tenant queue limit reached.' });
      assert.equal((await submit({ idempotency_key: 'keep' })).id, first.id);
      await store.finish(first.id, lease.lease_token, { ok: false, retryable: true, error: 'Retry' });
      assert.equal((await store.dashboard()).counts.queued, 1);
      await store.cancel(first.id, 'operator');
      const second = await submit({ max_attempts: 1 });
      await store.claim('worker');
      await submit();
      await assert.rejects(submit(), { status: 429, message: 'Tenant backlog limit reached.' });
      await assert.rejects(store.updateQuotas('northstar', { max_backlog: 1 }), { status: 409 });
      assert.equal((await store.getJob(second.id)).status, 'running');
      assert.equal((await submit({ tenant_id: 'lumen' })).status, 'queued');
      const rates = await Promise.allSettled(Array.from({ length: 5 }, () => store.consumeTenantRequest('northstar')));
      assert.equal(rates.filter(({ status }) => status === 'fulfilled').length, 2);
      assert.ok(rates.filter(({ status }) => status === 'rejected')
        .every(({ reason }) => reason.status === 429 && reason.retryAfter === 50));
      await store.consumeTenantRequest('lumen');
      advance(50_000);
      await store.consumeTenantRequest('northstar');
    });

    test('a retry storm respects exponential backoff, reserved queue space and attempt limits', async (t) => {
      const { store, submit, advance } = await engine(t, open);
      const size = 12;
      await store.updateQuotas('northstar', { max_queued_jobs: size, max_backlog: size });
      const accepted = new Set();
      for (let index = 0; index < size; index++) accepted.add((await submit({ max_attempts: 3 })).id);
      await assert.rejects(submit(), { status: 429 });

      for (const [wave, delay] of [500, 1_000, 0].entries()) {
        const seen = new Set();
        for (let index = 0; index < size; index++) {
          const job = await store.claim('retry-worker');
          assert.equal(job.attempts, wave + 1);
          seen.add(job.id);
          const finished = await store.finish(job.id, job.lease_token, { ok: false, retryable: true, error: 'Dependency unavailable' });
          assert.equal(finished.status, delay ? 'queued' : 'dead_letter');
        }
        assert.deepEqual(seen, accepted);
        assert.equal(await store.claim('retry-worker'), null);
        if (delay) {
          await assert.rejects(submit(), { status: 429 });
          advance(delay - 1);
          assert.equal(await store.claim('retry-worker'), null);
          advance(1);
        }
      }
      const { counts, dispatches } = await store.dashboard();
      assert.equal(counts.queued, 0);
      assert.equal(counts.dead_letter, size);
      assert.equal(dispatches, size * 3);
      const { totals } = await store.metrics();
      assert.equal(totals.find(({ metric }) => metric === 'retries').amount, size * 2);
    });

    test('cancellation holds an active lease until acknowledgment or expiry and prevents further dispatch', async (t) => {
      const { store, submit, advance } = await engine(t, open);
      await store.registerWorker('worker', 1);
      const queued = await submit();
      const active = await submit();
      const next = await submit();
      assert.equal((await store.cancel(queued.id, 'operator')).status, 'cancelled');
      await store.cancel(queued.id, 'operator');
      assert.equal((await store.getJob(queued.id)).events.length, 2);
      const lease = await store.claim('worker');
      assert.equal(lease.id, active.id);
      assert.equal((await store.cancel(active.id, 'operator')).status, 'running');
      assert.equal(await store.claim('worker'), null);
      assert.deepEqual(await store.heartbeat(active.id, lease.lease_token, 'worker'), {
        lease_until: lease.lease_until, cancel_requested: true,
      });
      const completed = await store.finish(active.id, lease.lease_token, { ok: true, result: 'discarded' }, 'worker');
      assert.equal(completed.status, 'cancelled');
      assert.equal(completed.result, null);
      await assert.rejects(store.finish(active.id, lease.lease_token, { ok: true }, 'worker'), { status: 409 });
      const abandoned = await store.claim('worker');
      assert.equal(abandoned.id, next.id);
      await store.cancel(next.id, 'operator');
      advance(1_000);
      await store.sweep();
      const expired = await store.getJob(next.id);
      assert.equal(expired.status, 'cancelled');
      assert.equal(expired.events.at(-1).details.reason, 'lease_expired');
      assert.equal(await store.claim('worker'), null);
      assert.equal((await store.dashboard()).counts.cancelled, 3);
    });

    test('concurrent dead-letter replays create one linked job and preserve the source failure', async (t) => {
      const { store, submit } = await engine(t, open);
      const source = await submit({ payload: { order: 42 } });
      await assert.rejects(store.replay(source.id, 'operator'), { status: 409 });
      const claim = await store.claim('worker');
      await store.finish(source.id, claim.lease_token, { ok: false, retryable: false, error: 'Source failure' });
      const replays = await Promise.all(Array.from({ length: 5 }, () => store.replay(source.id, 'operator')));
      assert.equal(replays.filter(({ created }) => created).length, 1);
      assert.equal(new Set(replays.map(({ job }) => job.id)).size, 1);
      const { job } = replays[0];
      assert.equal(job.replay_of, source.id);
      assert.equal(job.attempts, 0);
      assert.deepEqual(job.payload, source.payload);
      const details = await store.getJob(source.id);
      assert.equal(details.error, 'Source failure');
      assert.deepEqual(details.events.at(-1).details, { actor: 'operator', replay_job_id: job.id });
      assert.equal((await store.getJob(job.id)).events[0].details.replay_of, source.id);
      assert.equal((await store.claim('worker')).attempts, 1);
    });

    test('a restart preserves job state, dispatch history, and tenant-scoped idempotency', async (t) => {
      const database = await open(t, true);
      const original = await database();
      const submitted = normalizeJob({
        tenant_id: 'northstar', kind: 'echo', payload: { z: 2, a: 1 }, idempotency_key: 'order-42',
      });
      const { job } = await original.submit(submitted);
      const lease = await original.claim('worker');
      await original.finish(job.id, lease.lease_token, { ok: true, result: { accepted: true } });
      await original.close();

      const reopened = await database();
      const repeated = normalizeJob({
        tenant_id: 'northstar', kind: 'echo', payload: { a: 1, z: 2 }, idempotency_key: 'order-42',
      });
      const restored = await reopened.getJob(job.id);
      assert.deepEqual(restored.result, { accepted: true });
      assert.deepEqual(restored.events.map((e) => e.event), ['submitted', 'claimed', 'succeeded']);
      assert.equal((await reopened.dashboard()).dispatches, 1);
      assert.equal((await reopened.submit(repeated)).created, false);
      await assert.rejects(reopened.submit(normalizeJob({ ...repeated, payload: {} })), { status: 409 });
      assert.equal((await reopened.submit(normalizeJob({ ...repeated, tenant_id: 'lumen', payload: {} }))).created, true);
    });
  });
}

contract('SQLite ledger', (t, persistent) => {
  const directory = persistent ? mkdtempSync(join(tmpdir(), 'fairslot-')) : null;
  const stores = [];
  t.after(async () => {
    for (const store of stores) await store.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  return (options) => {
    const store = new Store(directory ? join(directory, 'ledger.db') : ':memory:', options);
    stores.push(store);
    return store;
  };
});

if (process.env.FAIRSLOT_TEST_DATABASE_URL) {
  const { openPostgresStore } = await import('../src/postgres.js');
  contract('PostgreSQL ledger', async (t) => {
    const { url, cleanups } = await postgresFixture(t);
    return async (options) => {
      const store = await openPostgresStore(url, options);
      cleanups.push(() => store.close());
      return store;
    };
  });
}

test('the reference simulation isolates smaller tenants from the bulk queue', () => {
  const result = simulate();
  assert.equal(result.total, 101_000);
  assert.equal(new Set(result.fairslot.first_24.slice(0, 4)).size, 4);
  assert.equal(new Set(result.fifo.first_24).size, 1);
  for (const tenant of result.fifo.tenants.slice(1)) assert.ok(tenant.first_ms >= 6_250_000);
  for (const tenant of result.fairslot.tenants.slice(1)) assert.equal(tenant.first_ms, 0);
});
