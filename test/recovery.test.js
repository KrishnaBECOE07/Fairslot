import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { issueCredential, parseCredentials } from '../src/auth.js';
import { startCoordinator } from '../src/server.js';
import { Store } from '../src/store.js';
import { normalizeJob } from '../src/validation.js';
import { recoverySteps, recoverySummary } from '../web/recovery.js';

async function fixture(t, recoveryDrills) {
  let now = 100_000;
  const store = new Store(':memory:', { clock: () => now });
  const operator = issueCredential('operator', 'ops');
  const worker = issueCredential('worker', 'regular');
  const tenant = issueCredential('tenant', 'orbit');
  const credentials = parseCredentials([operator, worker, tenant].map(c => c.credential));
  const server = startCoordinator({ port: 0, store, credentials, recoveryDrills, log: () => {} });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/recovery';
  const request = (actor, path = '', body) => fetch(url + path, {
    headers: { 'Content-Type': 'application/json', ...(actor && { Authorization: 'Bearer ' + actor.key }) },
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
  });
  return { store, request, operator, worker, tenant, advance: ms => { now += ms; } };
}

test('recovery is operator-only and a standalone coordinator defaults to observation', async t => {
  const { request, operator, worker, tenant } = await fixture(t);
  assert.equal((await request()).status, 401);
  for (const actor of [worker, tenant]) {
    assert.equal((await request(actor)).status, 403);
    assert.equal((await request(actor, '/unknown')).status, 403);
    assert.equal((await request(actor, '', {})).status, 403);
  }
  assert.deepEqual(await (await request(operator)).json(), { enabled: false, incidents: [] });
  assert.equal((await request(operator, '', {})).status, 403);
  assert.equal((await request(operator, '/unknown')).status, 404);
});

test('only one fixed drill can start on an idle queue and the timeline follows the actual probe exit', async t => {
  const { store, request, advance, operator } = await fixture(t, true);
  const start = () => request(operator, '', {});
  assert.equal((await request(operator, '', { worker_id: 'regular' })).status, 400);
  assert.equal((await start()).status, 409);
  await store.registerWorker('regular', 1);
  advance(10_001);
  assert.equal((await start()).status, 409);
  await store.registerWorker('regular', 1);
  const { job } = await store.submit(normalizeJob({ tenant_id: 'orbit', kind: 'echo' }));
  assert.equal((await start()).status, 409);
  assert.equal((await store.getJob(job.id)).attempts, 0);
  await store.cancel(job.id, 'ops');
  const responses = await Promise.all([start(), start()]);
  assert.deepEqual(responses.map(r => r.status).sort(), [201, 409]);
  const { id } = await responses.find(r => r.status === 201).json();
  const trace = async () => (await request(operator, '/' + id)).json();
  advance(1200);
  for (let i = 0; i < 60 && (await trace()).events.length < 3; i++) await sleep(75);
  const running = await trace();
  assert.equal(running.status, 'running');
  assert.equal(running.events[0].details.actor, 'ops');
  assert.match(running.worker_id, /^probe-/);
  assert.equal(running.events[2]?.details.crashed, true);
  assert.equal(running.events[2].details.worker_id, running.worker_id);
  assert.equal(await store.claim('regular'), null);
  advance(running.lease_until - running.at + 120);
  await store.sweep();
  assert.equal(await store.claim('regular'), null);
  advance(500);
  const retry = await store.claim('regular');
  assert.equal(retry.id, id);
  await store.finish(id, retry.lease_token, { ok: true, result: 'private' });
  const done = await trace();
  assert.doesNotMatch(JSON.stringify(done), /lease_token|payload|private/);
  const steps = recoverySteps(done.events);
  assert.deepEqual(steps.map(s => s.title), ['Submitted', 'Claimed', 'Worker crashed', 'Lease expired',
    'Retry scheduled', 'Reclaimed', 'Completed']);
  assert.equal(steps[3].at, running.lease_until);
  assert.equal(steps[4].at - steps[3].at, 120);
  const info = recoverySummary(done, steps);
  assert.equal(info.recovered, true);
  assert.equal(info.delay, steps[5].at - steps[2].at);
  assert.equal(info.replacement.details.worker_id, 'regular');
  const { incidents } = await (await request(operator)).json();
  assert.deepEqual(incidents.map(i => [i.id, i.drill, i.status]), [[id, true, 'succeeded']]);
});

test('a missed heartbeat uses the renewed deadline, rejects stale results and never asserts a crash', async t => {
  const { store, advance } = await fixture(t);
  const { job } = await store.submit(normalizeJob({ tenant_id: 'orbit', kind: 'echo' }));
  const first = await store.claim('one');
  advance(2000);
  const renewed = await store.heartbeat(job.id, first.lease_token);
  advance(first.lease_ms + 100);
  await store.sweep();
  advance(500);
  const next = await store.claim('two');
  await assert.rejects(store.finish(job.id, first.lease_token, { ok: true }), { status: 409 });
  await store.finish(job.id, next.lease_token, { ok: true });
  const done = await store.getJob(job.id);
  const info = recoverySummary(done, recoverySteps(done.events));
  assert.equal(info.exit, undefined);
  assert.equal(info.lost.at, renewed.lease_until);
  assert.equal(info.delay, 600);
  assert.equal(info.recovered, true);
  assert.equal((await store.recoveryHistory())[0].drill, false);
});

test('a normal handler retry stays out of recovery history even when another worker finishes', async t => {
  const { store, advance } = await fixture(t);
  const { job } = await store.submit(normalizeJob({ tenant_id: 'lumen', kind: 'echo' }));
  const first = await store.claim('one');
  await store.finish(job.id, first.lease_token, { ok: false, retryable: true, error: 'try again' });
  advance(500);
  const next = await store.claim('two');
  await store.finish(job.id, next.lease_token, { ok: true });
  const done = await store.getJob(job.id);
  const steps = recoverySteps(done.events);
  assert.equal(steps[3].title, 'Retry claimed');
  assert.equal(recoverySummary(done, steps).recovered, false);
  assert.deepEqual(await store.recoveryHistory(), []);
});

test('cancellation and exhausted retries end an expired lease without reporting a recovery', async t => {
  const { store, advance } = await fixture(t);
  for (const status of ['cancelled', 'dead_letter']) {
    const { job } = await store.submit(normalizeJob({ tenant_id: 'orbit', kind: 'echo', max_attempts: 1 }));
    const lease = await store.claim('one');
    if (status === 'cancelled') await store.cancel(job.id, 'ops');
    advance(lease.lease_ms);
    await store.sweep();
    const ended = await store.getJob(job.id);
    assert.equal(ended.status, status);
    const steps = recoverySteps(ended.events);
    assert.equal(steps.at(-2).event, 'lease_expired');
    const info = recoverySummary(ended, steps);
    assert.equal(info.recovered, false);
    assert.equal(info.delay, null);
    assert.equal((await store.recoveryHistory())[0].id, job.id);
  }
});
