import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

// This test interrupts a database. Never select the default Compose project.
const project = 'fairslot-hardening-verify';
assert.equal(process.env.COMPOSE_PROJECT_NAME, project, 'Use a disposable verification stack only');
function compose(args, options = {}) {
  return execFileSync('docker', ['compose', '-p', project, ...args], { timeout: 60000, ...options });
}
const postgres = ['exec', '-T', 'postgres'];
function query(database, sql) {
  return compose([
    ...postgres,
    'psql',
    '-U',
    'postgres',
    '-d',
    database,
    '-At',
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    sql,
  ])
    .toString()
    .trim();
}
const address = compose(['port', 'coordinator', '4317']).toString().trim();
assert.match(address, /^127\.0\.0\.1:\d+$/);
const base = 'http://' + address;
const request = (path) => fetch(base + path, { signal: AbortSignal.timeout(7000) });
assert.equal((await (await request('/version')).json()).mode, 'demo');
assert.equal(query('fairslot', "SELECT count(*) FROM jobs WHERE status IN ('queued','running')"), '0');
const history = `SELECT j.id, j.status, j.attempts, string_agg(e.event, ',' ORDER BY e.seq)
  FROM jobs j JOIN job_events e ON j.id=e.job_id GROUP BY j.id, j.status, j.attempts ORDER BY j.id`;
const before = query('fairslot', history);
assert.match(before, /succeeded\|2\|submitted,claimed,retry_scheduled,claimed,succeeded/);
const archive = compose([...postgres, 'pg_dump', '-U', 'postgres', '-Fc', 'fairslot'], {
  maxBuffer: 32 * 1024 * 1024,
});
const scratch = 'restore_' + randomUUID().replaceAll('-', '');
compose([...postgres, 'createdb', '-U', 'postgres', scratch]);
try {
  compose([...postgres, 'pg_restore', '--exit-on-error', '-U', 'postgres', '-d', scratch], {
    input: archive,
  });
  assert.equal(query(scratch, history), before);
  console.log('Restored job IDs, states, attempts and ordered event histories match.');
} finally {
  compose([...postgres, 'dropdb', '-U', 'postgres', scratch]);
}

try {
  compose(['stop', 'postgres']);
  assert.equal((await request('/health')).status, 200);
  assert.equal((await request('/ready')).status, 503);
} finally {
  compose(['start', 'postgres']);
}
async function until(check, message) {
  for (let i = 0; i < 60; i++) {
    if (await check()) return;
    await sleep(500);
  }
  assert.fail(message);
}
await until(async () => (await request('/ready')).status === 200, 'Coordinator failed to reconnect');
assert.equal(query('fairslot', history), before);
// Simulate a snapshot predating worker registration.
query('fairslot', "UPDATE workers SET slots=NULL WHERE id IN ('worker-1','worker-2','worker-3')");
await until(
  () =>
    query(
      'fairslot',
      "SELECT count(*) FROM workers WHERE id IN ('worker-1','worker-2','worker-3') AND slots>0",
    ) === '3',
  'Workers failed to register again',
);
console.log('Readiness dropped and recovered, history survived, and all three workers re-registered.');
