import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { coordinatorConfig } from '../src/config.js';
import { dispatchCost, observeDuration } from '../src/cost.js';
import { compareCosts, scenarios } from '../src/cost-study.js';

test('mode selection is explicit and EWMA costs stay bounded through cold start and outliers', () => {
  assert.equal(coordinatorConfig({}).costMode, 'observe');
  assert.equal(coordinatorConfig({ FAIRSLOT_COST_MODE: 'adaptive' }).costMode, 'adaptive');
  assert.throws(() => coordinatorConfig({ FAIRSLOT_COST_MODE: 'automatic' }), /COST_MODE/);
  let profile;
  for (const ms of [100, 500, 1000]) {
    assert.equal(dispatchCost('adaptive', 7, profile).cost, 7);
    profile = observeDuration(profile, ms);
  }
  assert.equal(profile.ewma_ms, 344);
  assert.equal(dispatchCost('adaptive', 7, profile).cost, 3);
  assert.equal(dispatchCost('observe', 7, profile).cost, 7);
  assert.equal(dispatchCost('static', 7, profile).cost, 7);
  for (const [ms, expected] of [
    [0, 1],
    [86400000, 1000],
  ]) {
    let state;
    for (let n = 0; n < 3; n++) state = observeDuration(state, ms);
    assert.equal(dispatchCost('adaptive', 5, state).cost, expected);
  }
  assert.throws(() => observeDuration(null, -1), RangeError);
});

test('runtime fairness improves with understated costs and can regress for sub-unit jobs', () => {
  for (const name of Object.keys(scenarios)) {
    const [baseline, shadow, adaptive] = compareCosts(name).results;
    assert.equal(baseline.deviation_pp, shadow.deviation_pp);
    assert.equal(adaptive.tenants[0].jobs + adaptive.tenants[1].jobs, 1000);
    if (name === 'understated') {
      assert.ok(baseline.deviation_pp > 48 && adaptive.deviation_pp < 5);
      assert.equal(adaptive.tenants[1].next.cost, 50);
    }
    if (name === 'accurate') assert.equal(adaptive.deviation_pp, baseline.deviation_pp);
    if (name === 'short') assert.ok(adaptive.deviation_pp > 30 && baseline.deviation_pp < 1);
    if (name === 'shift') assert.ok(adaptive.deviation_pp > baseline.deviation_pp);
  }
  assert.throws(() => compareCosts('unknown'), RangeError);
  assert.throws(() => compareCosts('short', 0), RangeError);
});

test('published PostgreSQL gaps and median table agree with the recorded trials', () => {
  const read = (file) => readFileSync(new URL('../docs/' + file, import.meta.url), 'utf8');
  const records = read('adaptive-postgres-2026-12-15.jsonl')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const guide = read('ADAPTIVE-COSTS.md');
  assert.equal(records.length, 18);
  for (const run of records) {
    const [a, b] = run.tenants;
    assert.equal(a.opening_jobs + b.opening_jobs, run.opening_dispatches);
    const share = (100 * a.opening_handler_ms) / (a.opening_handler_ms + b.opening_handler_ms);
    assert.equal(run.deviation_pp, Number(Math.abs(share - 50).toFixed(3)));
  }
  for (const [workload, label] of [
    ['understated', 'Understated'],
    ['below-unit', 'Short'],
  ]) {
    for (const mode of ['static', 'observe', 'adaptive']) {
      const runs = records.filter((run) => run.workload === workload && run.mode === mode);
      assert.deepEqual(
        runs.map((run) => run.trial),
        [1, 2, 3],
      );
      const median = (field) => runs.map(field).sort((a, b) => a - b)[1];
      const row = [
        label,
        mode,
        median((r) => r.deviation_pp).toFixed(3),
        median((r) => r.jobs_per_second).toFixed(3),
        ...[0, 1].map((i) => median((r) => r.tenants[i].p95_wait_ms).toLocaleString('en-US')),
        median((r) => r.coordinator_cpu_ms),
        median((r) => r.retries),
      ];
      assert.ok(guide.includes('| ' + row.join(' | ') + ' |'), row.join(' '));
    }
  }
});
