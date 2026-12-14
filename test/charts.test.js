import assert from 'node:assert/strict';
import test from 'node:test';
import { measurement, quantile, serviceShares } from '../web/public/charts.js';
import { recording, samples } from '../web/public/recording.js';
import { durationBucketsMs, lockBucketsMs } from '../src/metrics.js';

test('percentiles use interval histogram counts and distinguish missing samples from overflow', () => {
  const before = [1000, 0, 0, 0];
  const after = [1050, 45, 4, 1];
  const estimate = q => quantile(after, before, [1, 10, 100], q);
  assert.equal(estimate(.5), 1);
  assert.equal(estimate(.95), 10);
  assert.equal(estimate(.99), 100);
  assert.equal(estimate(1), Infinity);
  assert.equal(quantile(before, before, [1, 10, 100], .95), null);
  assert.equal(quantile(before, after, [1, 10, 100], .95), null);
  assert.equal(quantile(null, null, [], .95), null);
});

test('rates use elapsed seconds and restart after clock changes, coordinator changes or polling gaps', () => {
  const start = { ...samples[0], source: 'one', at: 2000, succeeded: 100 };
  const end = { ...start, at: 4500, succeeded: 110, busy: 2, capacity: 4 };
  const point = changes => measurement([start, { ...end, ...changes }], 1, recording);
  assert.equal(point().succeeded, 4);
  assert.equal(point().utilization, 50);
  assert.equal(point({ busy: 0, capacity: 0 }).utilization, null);
  for (const change of [{ source: 'two' }, { at: 2000 }, { at: 1950 }, { at: 10000 }, { succeeded: 1 }]) {
    const gap = point(change);
    assert.equal(gap.gap, true);
    assert.equal(gap.succeeded, null);
    assert.equal(gap.lease_expirations, null);
    assert.equal(gap.lock95, null);
  }
  const stream = Array.from({ length: 9 }, (_, i) => ({ ...start, at: i * 1000, succeeded: i ? 120 : 100 }));
  assert.equal(measurement(stream, 8, recording).succeeded, 0);
});

test('tenant shares use cost deltas and handle new or idle queues', () => {
  const first = { service: { a: 100, b: 1 } };
  assert.ok(serviceShares(first, first).every(t => t.percent === null));
  assert.deepEqual(serviceShares(first, { service: { a: 101, b: 6, c: 2 } }), [
    { id: 'b', cost: 5, percent: 62.5 }, { id: 'c', cost: 2, percent: 25 }, { id: 'a', cost: 1, percent: 12.5 },
  ]);
});

test('published replay contains only relative time and aggregate readings for a complete workload and drill', () => {
  assert.deepEqual(recording.waitBounds, durationBucketsMs);
  assert.deepEqual(recording.lockBounds, lockBucketsMs);
  assert.equal(samples[0].at, 0);
  const counters = ['at','queued','running','busy','capacity','succeeded','retries','dead_lettered','lease_expirations','lease_reclaims'];
  for (const [i, data] of samples.entries()) {
    assert.deepEqual(Object.keys(data).sort(), [...counters, 'wait', 'lock', 'service'].sort());
    assert.deepEqual(Object.keys(data.service).sort(), ['lumen','northstar','orbit','terrace']);
    for (const n of [...counters.map(key => data[key]), ...data.wait, ...data.lock, ...Object.values(data.service)]) {
      assert.ok(Number.isSafeInteger(n) && n >= 0);
    }
    assert.equal(data.wait.length, durationBucketsMs.length + 1);
    assert.equal(data.lock.length, lockBucketsMs.length + 1);
    assert.ok(data.capacity === 3 && data.busy <= data.capacity);
    assert.ok(data.lease_reclaims <= data.lease_expirations);
    if (i) assert.equal(measurement(samples, i, recording).gap, false);
  }
  const drained = samples.find(s => s.at === recording.drillAt);
  assert.equal(drained.succeeded, 113);
  assert.equal(drained.dead_lettered, 2);
  const last = samples.at(-1);
  assert.equal(last.succeeded, 114);
  assert.equal(last.lease_expirations, 1);
  assert.equal(last.lease_reclaims, 1);
  assert.equal(last.queued + last.running, 0);
  assert.equal(last.wait.reduce((sum, n) => sum + n), 116 + last.retries);
});
