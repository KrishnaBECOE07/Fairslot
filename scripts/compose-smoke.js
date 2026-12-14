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
const version = await json(base + '/version');
assert.equal(version.mode, 'demo');
if (process.env.FAIRSLOT_BUILD_SHA) assert.equal(version.revision, process.env.FAIRSLOT_BUILD_SHA);
assert.equal((await request(base + '/console')).status, 200);
for (const path of ['/api/dashboard', '/api/recovery', '/api/metrics', '/metrics']) {
  assert.equal((await request(base + path)).status, 401);
}
await until(async () => {
  const { workers } = await json(base + '/api/dashboard', auth);
  return ['worker-1','worker-2','worker-3'].every(id => workers.some(w => w.id === id && w.slots >= 1));
}, 'Expected all three workers to register');
console.log('Ready, scoped access enforced, three workers registered.');
const initial = await json(base + '/api/metrics', auth);
assert.ok(initial.capacity >= 3 && initial.lock.length > 0);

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
await until(async () => {
  const live = await json(base + '/api/metrics', auth);
  return live.succeeded > initial.succeeded && live.retries > initial.retries &&
    live.service.lumen > initial.service.lumen;
}, 'The live metrics snapshot did not capture completed work');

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
  const live = await json(base + '/api/metrics', auth);
  assert.ok(live.lease_reclaims > initial.lease_reclaims && live.lease_expirations > initial.lease_expirations);
  await until(async () => {
    const { data } = await json(prometheus + '/api/v1/query?query=sum(fairslot_lease_reclaims_total)');
    return Number(data.result[0]?.value[1]) > initial.lease_reclaims;
  }, 'Prometheus did not scrape the reclaim counter');
}

await until(async () => {
  const query = encodeURIComponent('up{job="fairslot"}');
  const { data } = await json(prometheus + '/api/v1/query?query=' + query);
  return data.result[0]?.value[1] === '1';
}, 'Prometheus did not successfully scrape the coordinator');
console.log('Prometheus target up.');

if (process.argv.includes('--monitoring')) {
  await until(async () => {
    const q = encodeURIComponent('count_over_time(fairslot_worker_slots{state="busy"}[1m])');
    const { data } = await json(prometheus + '/api/v1/query?query=' + q);
    return Number(data.result[0]?.value[1]) >= 2;
  }, 'Rate panels need two successful scrapes');
  const grafana = endpoint('grafana', 3000);
  const basic = 'Basic ' + Buffer.from('admin:' + secret('grafana')).toString('base64');
  const dashboard = await json(grafana + '/api/dashboards/uid/fairslot', basic);
  const panels = dashboard.dashboard.panels;
  assert.equal(panels.length, 16);
  const health = await json(grafana + '/api/datasources/uid/fairslot-prometheus/health', basic);
  assert.equal(health.status, 'OK');
  const proxy = grafana + '/api/datasources/proxy/uid/fairslot-prometheus/api/v1/query?query=';
  for (const panel of panels) {
    assert.equal(panel.datasource.uid, 'fairslot-prometheus');
    for (const target of panel.targets) {
      const result = await json(proxy + encodeURIComponent(target.expr), basic);
      assert.equal(result.status, 'success', panel.title);
      assert.ok(result.data.result.length > 0, panel.title);
    }
  }
  console.log('All Grafana panels queried the provisioned Prometheus data source.');
}
