import assert from 'node:assert/strict';
import test from 'node:test';
import { issueCredential } from '../src/auth.js';
import { coordinatorConfig, workerConfig } from '../src/config.js';

const operator = issueCredential('operator', 'admin');
const production = {
  NODE_ENV: 'production',
  FAIRSLOT_CREDENTIALS: JSON.stringify([operator.credential]),
  FAIRSLOT_DATABASE_URL: 'postgresql://db/fairslot',
  FAIRSLOT_PUBLIC_ORIGIN: 'https://queue.example',
};

test('production honors hosted ports and requires an explicit safe configuration', () => {
  const config = coordinatorConfig({ ...production, PORT: '8000' });
  assert.equal(config.production, true);
  assert.equal(config.port, 8000);
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.retentionDays, 0);
  assert.equal(config.recoveryDrills, false);
  assert.equal(config.credentials.size, 1);
  assert.equal(coordinatorConfig({ PORT: '8000', FAIRSLOT_PORT: '8042' }).port, 8042);
  assert.equal(coordinatorConfig({ NODE_ENV: 'production', FAIRSLOT_MODE: 'demo' }).production, false);
  for (const overrides of [
    { FAIRSLOT_MODE: 'prod' },
    { FAIRSLOT_CREDENTIALS: undefined },
    { FAIRSLOT_CREDENTIALS_FILE: 'conflicting' },
    { FAIRSLOT_KEY: 'legacy' },
    { FAIRSLOT_DATABASE_URL: undefined },
    { FAIRSLOT_DATABASE_URL: 'http://db' },
    { FAIRSLOT_DB: ':memory:' },
    { FAIRSLOT_PUBLIC_ORIGIN: undefined },
    { FAIRSLOT_PUBLIC_ORIGIN: 'http://localhost' },
    { FAIRSLOT_PUBLIC_ORIGIN: 'https://queue.example/path' },
    { FAIRSLOT_RECOVERY_DRILLS: '1' },
    { FAIRSLOT_RETENTION_DAYS: '-1' },
    { PORT: '65536' },
    { PORT: '0' },
    { FAIRSLOT_BUILD_SHA: 'invalid' },
    { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
  ])
    assert.throws(() => coordinatorConfig({ ...production, ...overrides }), Object.keys(overrides)[0]);
  assert.throws(
    () => coordinatorConfig({ ...production, FAIRSLOT_CREDENTIALS: 'malformed ' + operator.key }),
    (error) => error.message.includes('FAIRSLOT_CREDENTIALS') && !error.message.includes(operator.key),
  );
});

test('workers require scoped keys, explicit identity and a secure coordinator', () => {
  const env = {
    FAIRSLOT_MODE: 'production',
    FAIRSLOT_URL: 'https://queue.example',
    FAIRSLOT_WORKER_ID: 'runner',
    FAIRSLOT_WORKER_KEY: issueCredential('worker', 'runner').key,
  };
  assert.equal(workerConfig(env).drainMs, 70000);
  for (const overrides of [
    { FAIRSLOT_URL: undefined },
    { FAIRSLOT_URL: 'http://internal' },
    { FAIRSLOT_URLS: 'https://queue.example,http://other' },
    { FAIRSLOT_URL: 'https://user:pass@queue.example' },
    { FAIRSLOT_WORKER_KEY: 'legacy' },
    { FAIRSLOT_KEY: 'legacy' },
    { FAIRSLOT_WORKER_ID: '' },
    { FAIRSLOT_DRAIN_MS: '500' },
  ])
    assert.throws(() => workerConfig({ ...env, ...overrides }), Object.keys(overrides)[0]);
  assert.equal(
    workerConfig({ ...env, FAIRSLOT_PRIVATE_NETWORK: '1', FAIRSLOT_URL: 'http://internal' }).coordinators[0]
      .hostname,
    'internal',
  );
});
