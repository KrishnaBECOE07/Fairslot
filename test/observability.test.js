import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { issueCredential, parseCredentials } from '../src/auth.js';
import { createLogger } from '../src/logging.js';
import { startCoordinator } from '../src/server.js';
import { Store } from '../src/store.js';

test('Prometheus metrics reflect committed job transitions and require monitoring access', async (t) => {
  let now = 20_000;
  const store = new Store(':memory:', { clock: () => now, leaseMs: 1_000 });
  const operator = issueCredential('operator', 'operator');
  const monitor = issueCredential('monitor', 'prometheus');
  const tenant = issueCredential('tenant', 'northstar');
  const worker = issueCredential('worker', 'worker');
  const credentials = parseCredentials([operator.credential, monitor.credential, tenant.credential, worker.credential]);
  const logs = [];
  const log = createLogger('coordinator', { level: 'debug', write: (line) => logs.push(JSON.parse(line)) });
  const server = startCoordinator({ store, credentials, port: 0, log });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await store.close();
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path, key) => fetch(base + path, {
    headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(4_000),
  });

  for (const [path, key, expected] of [
    ['/metrics', undefined, 401], ['/metrics', tenant.key, 403], ['/api/dashboard', monitor.key, 403],
    ['/api/metrics', undefined, 401], ['/api/metrics', tenant.key, 403],
    ['/api/metrics', worker.key, 403], ['/api/metrics', monitor.key, 403],
  ]) {
    const response = await get(path, key);
    assert.equal(response.status, expected);
    await response.arrayBuffer();
  }
  const payloadMarker = 'unlogged-payload-marker';
  const correlation = 'submission-test-1';
  const response = await fetch(`${base}/api/jobs`, {
    method: 'POST', headers: { Authorization: `Bearer ${operator.key}`, 'Content-Type': 'application/json', 'X-Request-Id': correlation },
    body: JSON.stringify({ kind: 'echo', tenant_id: 'northstar', delay_ms: 200, cost: 3, payload: { text: payloadMarker } }),
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('X-Request-Id'), correlation);
  const { id } = await response.json();
  await store.registerWorker('worker', 2);

  async function scrape() {
    const metrics = await get('/metrics', monitor.key);
    assert.equal(metrics.status, 200);
    assert.equal(metrics.headers.get('Content-Type'), 'text/plain; version=0.0.4; charset=utf-8');
    const body = await metrics.text();
    assert.ok(body.endsWith('\n'));
    return body;
  }
  const sample = (text, line) => assert.ok(text.split('\n').includes(line), line);
  const delayed = await scrape();
  sample(delayed, 'fairslot_jobs{tenant="northstar",status="queued"} 1');
  sample(delayed, 'fairslot_oldest_ready_seconds{tenant="northstar"} 0');
  now += 249;
  sample(await scrape(), 'fairslot_oldest_ready_seconds{tenant="northstar"} 0.049');
  const first = await store.claim('worker');
  let current = await scrape();
  sample(current, 'fairslot_worker_slots{state="busy"} 1');
  sample(current, 'fairslot_worker_slots{state="available"} 1');
  await store.finish(id, first.lease_token, { ok: false, retryable: true, error: 'Worker lease expired', handler_duration_ms: 23 });
  await assert.rejects(store.finish(id, first.lease_token, { ok: true, handler_duration_ms: 23 }), { status: 409 });
  now += 500;
  await store.claim('worker');
  now += 1_000;
  await store.sweep();
  sample(await scrape(), 'fairslot_lease_reclaims_total{tenant="northstar"} 0');
  now += 1_000;
  const third = await store.claim('worker');
  await store.finish(id, third.lease_token, { ok: true, handler_duration_ms: 40 });
  current = await scrape();
  sample(current, '# TYPE fairslot_queue_wait_seconds histogram');
  sample(current, 'fairslot_queue_wait_seconds_bucket{tenant="northstar",le="0.025"} 2');
  sample(current, 'fairslot_queue_wait_seconds_bucket{tenant="northstar",le="0.05"} 3');
  sample(current, 'fairslot_queue_wait_seconds_bucket{tenant="northstar",le="+Inf"} 3');
  sample(current, 'fairslot_queue_wait_seconds_sum{tenant="northstar"} 0.049');
  sample(current, 'fairslot_execution_duration_seconds_count{tenant="northstar"} 2');
  sample(current, 'fairslot_execution_duration_seconds_sum{tenant="northstar"} 0.063');
  sample(current, 'fairslot_jobs_completed_total{tenant="northstar",outcome="succeeded"} 1');
  sample(current, 'fairslot_dispatch_service_cost_total{tenant="northstar"} 9');
  sample(current, 'fairslot_retries_total{tenant="northstar"} 2');
  sample(current, 'fairslot_lease_expirations_total{tenant="northstar"} 1');
  sample(current, 'fairslot_lease_reclaims_total{tenant="northstar"} 1');
  sample(current, 'fairslot_worker_slots{state="busy"} 0');
  assert.ok(!current.includes('fairslot_scheduler_lock_wait_seconds'));
  assert.ok(!current.includes(id));
  const live = await get('/api/metrics', operator.key);
  assert.equal(live.status, 200);
  assert.equal(live.headers.get('cache-control'), 'no-store');
  const data = await live.json();
  assert.equal(data.at, now);
  assert.equal(data.succeeded, 1);
  assert.equal(data.lease_expirations, 1);
  assert.equal(data.lease_reclaims, 1);
  assert.equal(data.retries, 2);
  assert.equal(data.service.northstar, 9);
  assert.equal(data.lock, null);
  assert.equal(data.wait.reduce((total, count) => total + count, 0), 3);
  for (const secret of [id, operator.key, payloadMarker, third.lease_token]) {
    assert.ok(!JSON.stringify(data).includes(secret));
  }

  const invalid = await fetch(`${base}/health`, { headers: { 'X-Request-Id': 'invalid correlation id' } });
  assert.match(invalid.headers.get('X-Request-Id'), /^[0-9a-f-]{36}$/);
  await invalid.arrayBuffer();
  const submitted = logs.find(({ request_id }) => request_id === correlation);
  assert.equal(submitted.event, 'http_request');
  assert.equal(submitted.job_id, id);
  assert.equal(submitted.status, 201);
  assert.ok(submitted.duration_ms >= 0);
  const exported = JSON.stringify(logs);
  for (const unlogged of [operator.key, monitor.key, payloadMarker, first.lease_token]) assert.ok(!exported.includes(unlogged));
});
