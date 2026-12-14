import assert from 'node:assert/strict';
import test from 'node:test';
import { comparePolicies, limits, toCSV } from '../src/lab.js';
import { simulate } from '../src/scenario.js';
import { preset } from '../web/public/lab.js';

const queue = (count, changes) => ({ count, cost: 1, duration_ms: 250, weight: 1, max_running: 64, ...changes });
const order = r => r.first_24.map(job => job.id[0]).join('');

test('the noisy neighbor preset reproduces all published FIFO and FairSlot timing and dispatch results', () => {
  const old = simulate();
  const report = comparePolicies(preset('Noisy neighbor'));
  assert.equal(report.total, 101000);
  assert.equal(report.window_dispatches, 200);
  for (const r of [report.results[0], report.results[3]]) {
    const reference = old[r.policy];
    assert.deepEqual(r.first_24.map(j => j.id), reference.first_24);
    assert.deepEqual(r.tenants.map(t => [t.first_ms, t.p95_ms]), reference.tenants.map(t => [t.first_ms, t.p95_ms]));
    assert.equal(r.jobs_per_second, 16);
    assert.equal(r.utilization_pct, 100);
  }
});

test('mixed costs illustrate a tradeoff between weighted service and overall wait', () => {
  const { results: [, rr, wrr, fair], window_dispatches } = comparePolicies(preset('Mixed costs'));
  assert.equal(window_dispatches, 800);
  assert.equal(fair.deviation_pp.toFixed(2), '0.17');
  assert.equal(wrr.deviation_pp.toFixed(2), '33.50');
  assert.equal(rr.p95_ms, 429250);
  assert.equal(fair.p95_ms, 429375);
  const capped = comparePolicies(preset('Concurrency caps'));
  assert.ok(capped.results.every(r => r.utilization_pct < 35));
});

test('cyclic turns honor weights while FairSlot charges cost against each weight', () => {
  const settings = { workers: 1, queues: [queue(12, { weight: 2, cost: 4 }), queue(12)] };
  const [fifo, rr, wrr, fair] = comparePolicies(settings).results;
  assert.equal(order(fifo), 'n'.repeat(12) + 'l'.repeat(12));
  assert.equal(order(rr), 'nl'.repeat(12));
  assert.equal(order(wrr), 'nnl'.repeat(6) + 'l'.repeat(6));
  assert.equal(order(fair).slice(0, 12).split('n').length - 1, 4);
  assert.equal(fair.deviation_pp, 0);
  assert.deepEqual(fair.tenants.map(t => t.opening_cost), [16, 8]);
  assert.ok(wrr.deviation_pp > 22);
  const changed = comparePolicies({ workers: 1, queues: [queue(12, { weight: 2 }), queue(12)] });
  assert.deepEqual(changed.results.slice(0, 3).map(order), [fifo, rr, wrr].map(order));
  assert.notEqual(order(changed.results[3]), order(fair));
});

test('variable durations and caps release slots on completion and include idle time in utilization', () => {
  const queues = [queue(3, { duration_ms: 100, max_running: 1 }), queue(2, { duration_ms: 50, max_running: 1 })];
  for (const r of comparePolicies({ workers: 3, queues }).results) {
    assert.deepEqual(r.first_24.map(j => j.at_ms), [0, 0, 50, 100, 200]);
    assert.deepEqual(r.tenants.map(t => t.p95_ms), [200, 50]);
    assert.equal(r.p95_ms, 200);
    assert.equal(r.makespan_ms, 300);
    assert.equal(r.utilization_pct, 40000 / 900);
    assert.equal(r.jobs_per_second, 5000 / 300);
  }
});

test('nearest-rank p95 uses start times and makespan includes the last outstanding long job', () => {
  const queues = [queue(1, { duration_ms: 5000 }), queue(19, { duration_ms: 10 })];
  for (const r of comparePolicies({ workers: 2, queues }).results) {
    assert.equal(r.p95_ms, 170);
    assert.equal(r.tenants[1].p95_ms, 180);
    assert.equal(r.makespan_ms, 5000);
    assert.equal(r.jobs_per_second, 4);
  }
});

test('each schedule conserves jobs, respects both caps and uses only available slots', () => {
  for (let workers = 1; workers <= 8; workers++) {
    const queues = Array.from({ length: 8 }, (_, i) =>
      queue(3, { duration_ms: (i + 1) * 17, cost: i + 1, weight: 8 - i, max_running: i % 3 + 1 }));
    const { settings, results } = comparePolicies({ workers, queues });
    for (const r of results) {
      const active = [];
      for (const job of r.first_24) {
        const q = settings.queues.find(q => q.id === job.id);
        const busy = active.filter(j => j.finish_ms > job.at_ms);
        assert.ok(busy.length < workers);
        assert.ok(busy.filter(j => j.id === job.id).length < q.max_running);
        assert.equal(job.finish_ms - job.at_ms, q.duration_ms);
        active.push(job);
      }
      for (const q of settings.queues) assert.equal(active.filter(j => j.id === q.id).length, q.count);
      assert.ok(r.utilization_pct > 0 && r.utilization_pct <= 100);
    }
  }
});

test('reports are reproducible from exported settings and CSV carries all policy and tenant metrics', () => {
  const report = comparePolicies({ workers: 4, queues: [queue(1300), queue(1900, { weight: 3, cost: 2 })] });
  assert.equal(report.window_dispatches, 1000);
  const copy = JSON.parse(JSON.stringify(report));
  assert.deepEqual(comparePolicies(copy.settings), report);
  const [headers, ...rows] = toCSV(report).trim().split('\r\n').map(line => line.split(','));
  assert.equal(rows.length, 8);
  assert.ok(rows.every(row => row.length === headers.length));
  assert.equal(rows[0][0], 'FIFO');
  assert.equal(rows.at(-1)[0], 'FairSlot');
  for (const key of ['deviation_pp', 'utilization_pct', 'jobs_per_second', 'p95_ms']) {
    assert.equal(Number(rows.at(-1)[headers.indexOf(key)]), report.results.at(-1)[key]);
  }
  assert.equal(Number(rows.at(-1)[headers.indexOf('tenant_p95_ms')]), report.results[3].tenants[1].p95_ms);
});

test('invalid worker counts, queues and tenant settings fail before scheduling', () => {
  for (const workers of [0, 65, NaN, 1.5]) assert.throws(() => comparePolicies({ workers, queues: [queue(1), queue(1)] }), RangeError);
  for (const queues of [[], [queue(1)], Array(9).fill(queue(1)), Array(2), null]) {
    assert.throws(() => comparePolicies({ workers: 4, queues }), RangeError);
  }
  for (const [field, max] of Object.entries(limits)) {
    for (const value of [max + 1, 0, '2', Infinity, 1.2]) {
      assert.throws(() => comparePolicies({ workers: 4, queues: [queue(1), queue(1, { [field]: value })] }), RangeError);
    }
  }
});
