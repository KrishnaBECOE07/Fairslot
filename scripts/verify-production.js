import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { issueCredential } from '../src/auth.js';

// Run only the locally built verification image, with one-time credentials and no host database.
const project = 'fairslot-test-' + randomUUID();
const directory = mkdtempSync(join(tmpdir(), 'fairslot-'));
const operator = issueCredential('operator', 'test');
const worker = issueCredential('worker', 'runner', 1);
const password = randomUUID();
const origin = 'https://fairslot.example';
const override = join(directory, 'database.json');
const save = (name, value) => writeFileSync(join(directory, name), value, { mode: 0o444 });
function compose(...args) {
  return execFileSync(
    'docker',
    ['compose', '-p', project, '-f', 'compose.production.yml', '-f', override, ...args],
    {
      encoding: 'utf8',
      timeout: 150000,
      env: {
        ...process.env,
        FAIRSLOT_IMAGE: 'fairslot-local:fairslot-hardening-verify',
        FAIRSLOT_SECRET_DIR: directory,
        FAIRSLOT_PUBLIC_ORIGIN: origin,
        FAIRSLOT_WORKER_ID: 'runner',
        FAIRSLOT_SLOTS: '1',
        FAIRSLOT_PORT: '0',
        FAIRSLOT_RETENTION_DAYS: '30',
      },
    },
  ).trim();
}

try {
  save('credentials.json', JSON.stringify([operator.credential, worker.credential]));
  save('worker-key', worker.key);
  save('database-url', `postgresql://fairslot:${password}@database:5432/fairslot`);
  // This override is the only place the production template gets a test database.
  save(
    'database.json',
    JSON.stringify({
      services: {
        database: {
          image: 'postgres:17-bookworm',
          environment: { POSTGRES_USER: 'fairslot', POSTGRES_PASSWORD: password },
          healthcheck: {
            test: ['CMD', 'pg_isready', '-h', '127.0.0.1', '-U', 'fairslot'],
            interval: '2s',
            timeout: '3s',
            retries: 30,
          },
        },
        coordinator: { depends_on: { database: { condition: 'service_healthy' } } },
      },
    }),
  );
  try {
    compose('up', '--pull', 'never', '--wait', '--wait-timeout', '100');
    const address = compose('port', 'coordinator', '4317');
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    const base = 'http://' + address;
    const request = (path, data) =>
      fetch(base + path, {
        signal: AbortSignal.timeout(5000),
        headers: {
          Authorization: 'Bearer ' + operator.key,
          Origin: origin,
          'Content-Type': 'application/json',
        },
        ...(data && { method: 'POST', body: JSON.stringify(data) }),
      });
    const version = await (await request('/version')).json();
    assert.equal(version.mode, 'production');
    if (process.env.FAIRSLOT_BUILD_SHA) assert.equal(version.revision, process.env.FAIRSLOT_BUILD_SHA);
    const dashboard = await (await request('/api/dashboard')).json();
    assert.deepEqual(dashboard.tenants, []);
    assert.equal(dashboard.estimator.mode, process.env.FAIRSLOT_COST_MODE || 'observe');
    assert.ok(dashboard.workers.some((entry) => entry.id === 'runner' && entry.slots === 1));
    for (const path of ['/metrics', '/api/dashboard']) {
      const response = await fetch(base + path, { signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 401, path);
    }
    assert.equal((await request('/api/demo', {})).status, 403);
    assert.equal((await request('/api/tenants', { id: 'test', name: 'Test' })).status, 201);
    const submission = {
      tenant_id: 'test',
      kind: 'echo',
      idempotency_key: randomUUID(),
      payload: { message: 'smoke' },
    };
    const response = await request('/api/jobs', submission);
    assert.equal(response.status, 201);
    const { id } = await response.json();
    const duplicate = await request('/api/jobs', submission);
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json()).id, id);
    const conflict = await request('/api/jobs', { ...submission, payload: { message: 'changed' } });
    assert.equal(conflict.status, 409);
    let job;
    for (let attempt = 0; attempt < 40; attempt++) {
      job = await (await request('/api/jobs/' + id)).json();
      if (job.status === 'succeeded') break;
      await sleep(250);
    }
    assert.equal(job.status, 'succeeded');
    assert.deepEqual(job.result, submission.payload);
    assert.equal(job.attempts, 1);
    assert.equal((await (await request('/api/dashboard')).json()).dispatches, 1);
    assert.deepEqual(
      job.events.map((e) => e.event),
      ['submitted', 'claimed', 'succeeded'],
    );
    assert.equal(job.events[1].details.worker_id, 'runner');
    console.log('Production image passed with mounted credentials, a clean database and a real worker.');
  } finally {
    compose('down', '--volumes');
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
