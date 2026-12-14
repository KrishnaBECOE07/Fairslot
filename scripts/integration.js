import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { issueCredential, parseCredentials } from '../src/auth.js';
import { loadHandlers } from '../src/handlers.js';
import { startCoordinator } from '../src/server.js';
import { launchProcess } from './postgres-fixture.js';

test('a replacement HTTP worker recovers a crashed attempt and its result survives restart', { timeout: 18_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'fairslot-http-'));
  const filename = join(directory, 'ledger.db');
  let coordinator;
  let baseUrl;
  const children = [];

  async function listen() {
    coordinator = startCoordinator({ port: 0, filename, leaseMs: 2_400, log: () => {} });
    await once(coordinator, 'listening');
    baseUrl = `http://127.0.0.1:${coordinator.address().port}`;
  }

  async function stopCoordinator() {
    if (!coordinator?.listening) return;
    const closed = once(coordinator, 'close');
    coordinator.close();
    coordinator.closeAllConnections();
    await closed;
  }

  function worker(id) {
    const child = spawn(process.execPath, ['src/worker.js'], {
      env: { ...process.env, FAIRSLOT_URLS: baseUrl, FAIRSLOT_WORKER_ID: id, FAIRSLOT_SLOTS: '1',
        FAIRSLOT_KEY: '', FAIRSLOT_WORKER_KEY: '', FAIRSLOT_HANDLERS_MODULE: '' },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    const exit = once(child, 'exit');
    children.push({ child, exit });
    return { child, exit };
  }

  async function http(path, body, status = 200) {
    const response = await fetch(`${baseUrl}${path}`, {
      signal: AbortSignal.timeout(2_000),
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const output = await response.json();
    assert.equal(response.status, status, JSON.stringify(output));
    return output;
  }

  async function waitForJob(id, predicate) {
    for (let n = 0; n < 120; n++) {
      const job = await http(`/api/jobs/${id}`);
      if (predicate(job)) return job;
      await sleep(100);
    }
    assert.fail('Job did not reach the expected state.');
  }

  t.after(async () => {
    for (const { child, exit } of children) {
      child.kill();
      await exit;
    }
    await stopCoordinator();
    rmSync(directory, { recursive: true, force: true });
  });

  await listen();
  assert.equal((await http('/health')).status, 'ok');
  const submission = { tenant_id: 'orbit', kind: 'wait', payload: { duration_ms: 3_200 }, idempotency_key: 'crash-demo' };
  const submitted = await http('/api/jobs', submission, 201);
  assert.equal((await http('/api/jobs', submission)).id, submitted.id);
  const first = worker('crash-test-1');
  await waitForJob(submitted.id, (job) => job.worker_id === 'crash-test-1');
  assert.ok(first.child.kill('SIGKILL'), 'The active worker must be terminated.');
  const [, signal] = await first.exit;
  assert.equal(signal, 'SIGKILL');

  worker('crash-test-2');
  const finished = await waitForJob(submitted.id, (job) => job.status === 'succeeded');
  assert.equal(finished.attempts, 2);
  assert.deepEqual(finished.result, { duration_ms: 3_200 });
  assert.deepEqual(finished.events.map((event) => event.event),
    ['submitted', 'claimed', 'retry_scheduled', 'claimed', 'succeeded']);
  assert.equal(finished.events[2].details.reason, 'lease_expired');
  assert.equal(finished.events[3].details.worker_id, 'crash-test-2');

  await stopCoordinator();
  await listen();
  const restored = await http(`/api/jobs/${submitted.id}`);
  assert.deepEqual(restored, finished);
  const history = await http('/api/recovery');
  assert.equal(history.incidents[0].id, submitted.id);
  assert.equal(history.incidents[0].drill, false);
  const trace = await http(`/api/recovery/${submitted.id}`);
  assert.deepEqual(trace.events, finished.events);
  assert.ok(trace.events[2].details.lease_until <= trace.events[2].at);
});

test('a scoped worker runs an extension and acknowledges cancellation of an active job', { timeout: 14_000 }, async (t) => {
  const operator = issueCredential('operator', 'integration');
  const worker = issueCredential('worker', 'scoped-worker', 1);
  const credentials = parseCredentials([operator.credential, worker.credential]);
  const modulePath = 'examples/report-handlers.js';
  const handlers = await loadHandlers(modulePath);
  const requests = [];
  const coordinator = startCoordinator({ port: 0, filename: ':memory:', leaseMs: 3_000, credentials, handlers,
    log: (_, event, fields) => { if (event === 'http_request') requests.push(fields); } });
  const cleanups = [];
  t.after(async () => {
    await Promise.all(cleanups.map((cleanup) => cleanup()));
    await new Promise((resolve) => coordinator.close(resolve));
  });
  await once(coordinator, 'listening');
  const url = `http://127.0.0.1:${coordinator.address().port}`;
  async function request(path, { method = 'GET', body, status = 200 } = {}) {
    const response = await fetch(url + path, {
      method, body: JSON.stringify(body), signal: AbortSignal.timeout(3_000),
      headers: { Authorization: `Bearer ${operator.key}`, 'Content-Type': 'application/json' },
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  async function untilStatus(id, status) {
    for (let poll = 0; poll < 90; poll++) {
      const job = await request(`/api/jobs/${id}`);
      if (job.status === status) return job;
      await sleep(80);
    }
    assert.fail(`Job did not reach ${status}.`);
  }
  launchProcess('src/worker.js', {
    FAIRSLOT_URLS: url, FAIRSLOT_WORKER_ID: 'scoped-worker', FAIRSLOT_SLOTS: '1', FAIRSLOT_KEY: '',
    FAIRSLOT_WORKER_KEY: worker.key, FAIRSLOT_HANDLERS_MODULE: modulePath,
  }, cleanups);
  const report = await request('/api/jobs', { method: 'POST', status: 201, body: {
    tenant_id: 'lumen', kind: 'sales-summary', payload: { orders: [{ region: 'East', amount_cents: 1250 }] },
  } });
  assert.deepEqual((await untilStatus(report.id, 'succeeded')).result, { orders: 1, totals_by_region_cents: { East: 1250 } });
  const wait = await request('/api/jobs', { method: 'POST', status: 201, body: {
    tenant_id: 'northstar', kind: 'wait', payload: { duration_ms: 20_000 },
  } });
  await untilStatus(wait.id, 'running');
  await request(`/api/jobs/${wait.id}/cancel`, { method: 'POST', status: 202 });
  const cancelled = await untilStatus(wait.id, 'cancelled');
  assert.deepEqual(cancelled.events.map(({ event }) => event), ['submitted', 'claimed', 'cancellation_requested', 'cancelled']);
  assert.equal(cancelled.events.at(-1).details.reason, 'worker_finished');
  const trail = requests.filter(({ job_id, role }) => job_id === wait.id && role === 'worker');
  assert.equal(trail[0]?.route, '/api/worker/claim');
  assert.ok(trail.some(({ route }) => route === '/api/worker/jobs/:id/heartbeat'));
  assert.equal(trail.at(-1)?.route, '/api/worker/jobs/:id/finish');
  assert.equal(new Set(trail.map(({ request_id }) => request_id)).size, 1);
});
