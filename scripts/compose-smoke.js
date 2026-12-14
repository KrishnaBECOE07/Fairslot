import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

function compose(...args) {
  return execFileSync('docker', ['compose', '--profile', 'monitoring', ...args],
    { encoding: 'utf8', timeout: 30_000 }).trim();
}

function endpoint(service, port) {
  const address = compose('port', service, String(port));
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  return 'http://' + address;
}

function secret(name) {
  return compose('run', '--rm', '--no-deps', '-T', 'setup', 'node', 'deploy/init.js', name);
}

async function until(check, message) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (await check()) return;
    await sleep(500);
  }
  assert.fail(message);
}

const base = endpoint('coordinator', 4317);
const prometheus = endpoint('prometheus', 9090);
const auth = 'Bearer ' + secret('operator');
const request = (url, options = {}) => fetch(url, { signal: AbortSignal.timeout(8000), ...options });
async function json(url, authorization) {
  const response = await request(url, { headers: authorization ? { Authorization: authorization } : {} });
  assert.equal(response.status, 200, url);
  return response.json();
}

assert.equal((await json(base + '/ready')).status, 'ready');
assert.equal((await request(base + '/console')).status, 200);
for (const path of ['/api/dashboard', '/api/recovery', '/metrics']) {
  assert.equal((await request(base + path)).status, 401);
}
await until(async () => {
  const { workers } = await json(base + '/api/dashboard', auth);
  return ['worker-1','worker-2','worker-3'].every(id => workers.some(w => w.id === id && w.slots >= 1));
}, 'Expected all three workers to register');
console.log('Ready, scoped access enforced, three workers registered.');

const job = { tenant_id: 'lumen', kind: 'flaky', payload: { fail_attempts: 1, duration_ms: 100 },
  idempotency_key: 'compose-' + randomUUID() };
const submit = () => request(base + '/api/jobs', {
  method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify(job),
});
const created = await submit();
assert.equal(created.status, 201);
const { id } = await created.json();
const repeated = await submit();
assert.equal(repeated.status, 200);
assert.equal((await repeated.json()).id, id);
await until(async () => {
  const result = await json(base + '/api/jobs/' + id, auth);
  if (result.status !== 'succeeded') return false;
  assert.equal(result.attempts, 2);
  assert.deepEqual(result.events.map(e => e.event), ['submitted','claimed','retry_scheduled','claimed','succeeded']);
  return true;
}, 'Expected a retry and successful completion');
console.log('Idempotent submission, retry and successful completion verified.');

if (process.argv.includes('--recovery')) {
  const drill = await request(base + '/api/recovery', {
    method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(drill.status, 201);
  const { id } = await drill.json();
  await until(async () => {
    const trace = await json(base + '/api/recovery/' + id, auth);
    if (trace.status !== 'succeeded') return false;
    assert.deepEqual(trace.events.map(e => e.event),
      ['submitted', 'claimed', 'worker_exited', 'retry_scheduled', 'claimed', 'succeeded']);
    const [, first, exit, retry, replacement, done] = trace.events;
    assert.equal(exit.details.crashed, true);
    assert.equal(first.details.worker_id, exit.details.worker_id);
    assert.equal(retry.details.reason, 'lease_expired');
    assert.ok(exit.at < retry.details.lease_until && retry.details.lease_until <= retry.at);
    assert.ok(replacement.at >= retry.details.available_at);
    assert.match(replacement.details.worker_id, /^worker-[123]$/);
    assert.equal(done.details.worker_id, replacement.details.worker_id);
    const history = await json(base + '/api/recovery', auth);
    assert.ok(history.incidents.some(item => item.id === id && item.drill));
    return true;
  }, 'Expected a confirmed crash, expired lease, reassignment and completion');
  console.log('Recovery drill completed on a regular worker after the probe exited.');
}

await until(async () => {
  const query = encodeURIComponent('up{job="fairslot"}');
  const { data } = await json(prometheus + '/api/v1/query?query=' + query);
  return data.result[0]?.value[1] === '1';
}, 'Prometheus did not successfully scrape the coordinator');
console.log('Prometheus target up.');

if (process.argv.includes('--monitoring')) {
  const grafana = endpoint('grafana', 3000);
  const basic = 'Basic ' + Buffer.from('admin:' + secret('grafana')).toString('base64');
  const dashboard = await json(grafana + '/api/dashboards/uid/fairslot', basic);
  assert.equal(dashboard.dashboard.panels.length, 8);
  const health = await json(grafana + '/api/datasources/uid/fairslot-prometheus/health', basic);
  assert.equal(health.status, 'OK');
  console.log('Grafana dashboard provisioned and connected to Prometheus.');
}
