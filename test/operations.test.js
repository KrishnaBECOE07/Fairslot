import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { issueCredential, parseCredentials, readSecret } from '../src/auth.js';
import { createHandlerRegistry, executeJob, HandlerFailure } from '../src/handlers.js';
import { startCoordinator } from '../src/server.js';
import { Store } from '../src/store.js';

test('file-backed secrets accept a trailing newline and fail closed on bad configuration', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fairslot-secret-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'test-key');
  assert.equal(readSecret('TEST', {}), undefined);
  assert.equal(readSecret('TEST', { TEST: 'direct' }), 'direct');
  assert.throws(() => readSecret('TEST', { TEST_FILE: file }), { code: 'ENOENT' });
  writeFileSync(file, 'from-file\r\n');
  assert.equal(readSecret('TEST', { TEST_FILE: file }), 'from-file');
  assert.throws(() => readSecret('TEST', { TEST_FILE: file, TEST: 'direct' }), /only one/);
  writeFileSync(file, '  \n');
  assert.throws(() => readSecret('TEST', { TEST_FILE: file }), /empty/);
});

test('readiness probes the ledger while liveness remains available during an outage', async (t) => {
  const store = new Store(':memory:');
  const server = startCoordinator({ port: 0, store, log: () => {} });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const get = path => fetch(`http://127.0.0.1:${server.address().port}` + path);
  assert.equal((await get('/ready')).status, 200);
  await store.close();
  const response = await get('/ready');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: 'unavailable' });
  assert.equal((await get('/health')).status, 200);
});

test('scoped HTTP credentials isolate tenants, operators, and worker leases', async (t) => {
  const operator = issueCredential('operator', 'release-operator');
  const north = issueCredential('tenant', 'northstar');
  const rotated = issueCredential('tenant', 'northstar');
  const lumen = issueCredential('tenant', 'lumen');
  const worker = issueCredential('worker', 'worker-1', 2);
  const other = issueCredential('worker', 'worker-2');
  const records = [operator, north, rotated, lumen, worker, other].map(({ credential }) => credential);
  assert.ok(!JSON.stringify(records).includes(operator.key));
  assert.throws(() => parseCredentials([...records, worker.credential]), /unique/);
  const credentials = parseCredentials(records);
  const store = new Store(':memory:', { clock: () => 10_000 });
  const server = startCoordinator({ store, port: 0, credentials, publicOrigin: 'https://fairslot.example', log: () => {} });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await store.close();
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  async function request(path, { key, method = 'GET', body, raw, origin, contentType = 'application/json' } = {}, status = 200) {
    const headers = {};
    if (key) headers.Authorization = `Bearer ${key}`;
    if (body !== undefined || raw !== undefined) headers['Content-Type'] = contentType;
    if (origin) headers.Origin = origin;
    const response = await fetch(base + path, { method, headers, body: raw ?? JSON.stringify(body), signal: AbortSignal.timeout(4_000) });
    const data = response.status === 204 ? null : await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return { data, headers: response.headers };
  }

  const unauthenticated = await request('/api/dashboard', {}, 401);
  assert.equal(unauthenticated.headers.get('WWW-Authenticate'), 'Bearer');
  await request('/api/dashboard', { key: operator.credential.digest }, 401);
  await request('/api/dashboard', { key: operator.key, origin: 'https://unrelated.example' }, 403);
  await request('/api/dashboard', { key: operator.key, origin: 'https://fairslot.example' });
  await request('/api/dashboard?status=invalid', { key: operator.key }, 400);
  const write = { key: operator.key, method: 'POST' };
  await request('/api/jobs', { ...write, raw: '{' }, 400);
  await request('/api/jobs', { ...write, body: [] }, 400);
  await request('/api/jobs', { ...write, body: {}, contentType: 'text/plain' }, 415);
  await request('/api/jobs', { ...write, body: { tenant_id: 'lumen', kind: 'unknown' } }, 400);
  await request('/api/jobs', { ...write, body: { tenant_id: 'lumen', kind: 'echo', payload: { data: 'x'.repeat(66_000) } } }, 413);
  await request('/api/dashboard', { key: north.key }, 403);
  await request('/api/dashboard', { key: worker.key }, 403);
  await request('/api/tenants', { key: north.key, method: 'POST', body: {} }, 403);
  await request('/api/jobs', { key: north.key, method: 'POST', body: { kind: 'echo', tenant_id: 'lumen' } }, 403);
  const { data: first } = await request('/api/jobs', { key: north.key, method: 'POST', body: { kind: 'echo' } }, 201);
  assert.equal(first.tenant_id, 'northstar');
  await request(`/api/jobs/${first.id}`, { key: north.key });
  const missing = await request(`/api/jobs/${first.id}`, { key: lumen.key }, 404);
  assert.deepEqual(missing.data, (await request('/api/jobs/unknown-id', { key: lumen.key }, 404)).data);
  await request(`/api/jobs/${first.id}`, { key: worker.key }, 403);
  await request(`/api/jobs/${first.id}/cancel`, { key: north.key, method: 'POST' }, 403);

  const claim = '/api/worker/v1/claim';
  const register = '/api/worker/v1/register';
  await request(claim, { key: worker.key, method: 'POST', body: {} }, 409);
  await request(claim, { key: operator.key, method: 'POST', body: {} }, 403);
  await request(claim, { key: north.key, method: 'POST', body: {} }, 403);
  await request(register, { key: worker.key, method: 'POST', body: { worker_id: 'worker-2', slots: 1 } }, 403);
  await request(register, { key: worker.key, method: 'POST', body: { slots: 3 } }, 403);
  await request(register, { key: worker.key, method: 'POST', body: { slots: 2 } });
  const { data: leased } = await request(claim, { key: worker.key, method: 'POST', body: {} });
  assert.equal(leased.id, first.id);
  const finish = `/api/worker/v1/jobs/${leased.id}/finish`;
  const body = { ok: false, retryable: false, error: 'Permanent', lease_token: leased.lease_token };
  await request(finish, { key: worker.key, method: 'POST', body: { ...body, handler_duration_ms: -1 } }, 400);
  await request(finish, { key: other.key, method: 'POST', body }, 409);
  await request(finish, { key: worker.key, method: 'POST', body });
  const replay = `/api/jobs/${first.id}/replay`;
  const { data: replayed } = await request(replay, { key: operator.key, method: 'POST' }, 201);
  assert.equal((await request(replay, { key: operator.key, method: 'POST' })).data.id, replayed.id);
  assert.equal((await request(`/api/jobs/${replayed.id}/cancel`, { key: operator.key, method: 'POST' })).data.status, 'cancelled');

  const config = '/api/tenants/northstar/quotas';
  await request(config, { key: north.key, method: 'PATCH', body: { requests_per_minute: 1 } }, 403);
  await request(config, { key: operator.key, method: 'PATCH', body: { max_payload_bytes: 16 } });
  await request(config, { key: operator.key, method: 'PATCH', body: { max_queued_jobs: 1 } });
  await request('/api/jobs', { key: north.key, method: 'POST', body: { kind: 'echo', payload: { text: 'éééé' } } }, 413);
  const queue = { key: north.key, method: 'POST', body: { kind: 'echo' } };
  await request('/api/jobs', queue, 201);
  await request('/api/jobs', queue, 429);
  await request(config, { key: operator.key, method: 'PATCH', body: { requests_per_minute: 1 } });
  const limited = await request(`/api/jobs/${first.id}`, { key: rotated.key }, 429);
  assert.equal(limited.headers.get('Retry-After'), '50');
  await request('/api/jobs', { key: lumen.key, method: 'POST', body: { kind: 'echo' } }, 201);
});

test('handlers validate registry entries and report bounded, controlled outcomes', async () => {
  assert.throws(() => createHandlerRegistry({ echo: { run() {} } }), /duplicate/);
  assert.throws(() => createHandlerRegistry({ slow: { timeoutMs: 0, run() {} } }), /timeout/);
  const registry = createHandlerRegistry({
    slow: { timeoutMs: 10, run: (_, { signal }) => sleep(10_000, null, { signal }) },
    malformed: { run: () => 1n },
    retry: { run() { throw new HandlerFailure('Transient', { retryable: true }); } },
  });
  const lease = new AbortController();
  const run = (kind) => executeJob(registry, { kind, payload: {} }, lease.signal);
  assert.deepEqual(await run('slow'), { ok: false, error: 'Handler timed out', retryable: true });
  assert.deepEqual(await run('retry'), { ok: false, error: 'Transient', retryable: true });
  assert.deepEqual(await run('malformed'), { ok: false, error: 'Handler result must be JSON serializable', retryable: false });
  const aborted = run('slow');
  lease.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
});

test('upgrading the original SQLite schema preserves jobs, events, and database constraints', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'fairslot-upgrade-'));
  const filename = join(directory, 'ledger.db');
  const db = new DatabaseSync(filename);
  try {
    db.exec(readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8'));
    db.exec(`INSERT INTO tenants (id, name, weight, max_running) VALUES ('legacy', 'Legacy', 1, 2);
      INSERT INTO jobs (id, tenant_id, kind, payload, status, priority, cost, created_at, available_at, updated_at, max_attempts)
        VALUES ('legacy-job', 'legacy', 'echo', '{}', 'queued', 1, 1, 1, 1, 1, 3),
          ('legacy-failure', 'legacy', 'echo', '{}', 'dead_letter', 1, 1, 1, 1, 1, 3);
      INSERT INTO job_events (job_id, at, event, details) VALUES ('legacy-job', 1, 'submitted', '{}');`);
  } finally {
    db.close();
  }
  let store;
  t.after(async () => {
    await store?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store = new Store(filename);
  const job = await store.getJob('legacy-job');
  assert.equal(job.status, 'queued');
  assert.equal(job.events[0].event, 'submitted');
  assert.equal((await store.cancel(job.id, 'operator')).status, 'cancelled');
  await store.close();
  store = new Store(filename);
  assert.equal((await store.getJob(job.id)).status, 'cancelled');
  const { totals } = await store.metrics();
  assert.equal(totals.find(({ metric }) => metric === 'dead_lettered').amount, 1);
  assert.equal(totals.find(({ metric }) => metric === 'cancelled').amount, 1);
});
