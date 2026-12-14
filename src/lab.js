import { chargeService, selectTenant } from './policy.js';
import { tenants } from './scenario.js';

export const names = [...tenants.map(t => t.name), 'Delta', 'Vega', 'Atlas', 'Pulse'];
export const limits = { count: 200_000, weight: 100, duration_ms: 60_000, cost: 1000, max_running: 64 };
export const policies = { fifo: 'FIFO', rr: 'Round Robin', wrr: 'Weighted Round Robin', fairslot: 'FairSlot' };

function check(value, max, label) {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${label} must be an integer from 1 to ${max}.`);
  }
  return value;
}

// All jobs arrive at zero in tenant order. Keep only active completions, never the backlog.
function run(policy, { workers, queues }, total, windowSize) {
  const groups = queues.map(q => ({
    ...q, dispatched: 0, running: 0, virtual_service: 0, last_dispatch: 0,
    first_ms: null, p95_ms: null, opening_cost: 0,
  }));
  const active = [];
  const eligible = [];
  const first_24 = [];
  let floor = 0, cursor = 0, quota = 0;
  let now = 0, end = 0, p95 = 0;
  const rank = Math.ceil(total * 0.95);

  function choose() {
    if (policy === 'fifo') return eligible[0];
    if (policy === 'fairslot') {
      const { tenant, service } = selectTenant(eligible, floor);
      floor = service;
      tenant.virtual_service = chargeService(service, tenant.cost, tenant.weight);
      return tenant;
    }
    // Cyclic WRR grants a consecutive quota per visit. Skip blocked queues and
    // discard unused quota so a newly eligible tenant can't bank extra turns.
    for (;;) {
      const group = groups[cursor];
      if (!quota) quota = policy === 'rr' ? 1 : group.weight;
      const ready = group.dispatched < group.count && group.running < group.max_running;
      if (!ready || --quota === 0) {
        cursor = (cursor + 1) % groups.length;
        quota = 0;
      }
      if (ready) return group;
    }
  }

  for (let n = 1; n <= total;) {
    eligible.length = 0;
    if (active.length < workers) {
      for (const g of groups) {
        if (g.dispatched < g.count && g.running < g.max_running) eligible.push(g);
      }
    }
    if (!eligible.length) {
      // Release simultaneous finishes together before making any new decision.
      now = Infinity;
      for (const slot of active) now = Math.min(now, slot.end);
      for (let i = active.length - 1; i >= 0; i--) {
        if (active[i].end === now) {
          active[i].group.running--;
          active[i] = active.at(-1);
          active.pop();
        }
      }
      continue;
    }
    const group = choose();
    group.last_dispatch = n;
    group.running++;
    group.dispatched++;
    const finish = now + group.duration_ms;
    active.push({ group, end: finish });
    end = Math.max(end, finish);
    if (n <= 24) first_24.push({ id: group.id, at_ms: now, finish_ms: finish });
    if (n <= windowSize) group.opening_cost += group.cost;
    if (n === rank) p95 = now;
    if (group.dispatched === 1) group.first_ms = now;
    if (group.dispatched === Math.ceil(group.count * 0.95)) group.p95_ms = now;
    n++;
  }

  const busy = groups.reduce((sum, g) => sum + g.count * g.duration_ms, 0);
  const service = groups.reduce((sum, g) => sum + g.opening_cost, 0);
  const weights = groups.reduce((sum, g) => sum + g.weight, 0);
  const results = groups.map(g => ({
    id: g.id, first_ms: g.first_ms, p95_ms: g.p95_ms, opening_cost: g.opening_cost,
    share_pct: 100 * g.opening_cost / service, target_pct: 100 * g.weight / weights,
  }));
  return {
    policy, makespan_ms: end, p95_ms: p95, jobs_per_second: total * 1000 / end,
    utilization_pct: 100 * busy / (workers * end),
    deviation_pp: Math.max(...results.map(g => Math.abs(g.share_pct - g.target_pct))),
    tenants: results, first_24,
  };
}

export function comparePolicies({ workers, queues } = {}) {
  check(workers, 64, 'Worker slots');
  if (!Array.isArray(queues) || queues.length < 2 || queues.length > names.length) {
    throw new RangeError('Choose 2 to 8 tenants.');
  }
  const settings = { workers, queues: Array.from(queues, (q, i) => {
    const row = { id: names[i].toLowerCase(), name: names[i] };
    for (const [key, max] of Object.entries(limits)) row[key] = check(q?.[key], max, key);
    return row;
  }) };
  const total = settings.queues.reduce((sum, q) => sum + q.count, 0);
  // Compare equal prefixes before any tenant can run out of jobs.
  const windowSize = Math.min(1000, ...settings.queues.map(q => q.count));
  return { settings, total, window_dispatches: windowSize,
    results: Object.keys(policies).map(policy => run(policy, settings, total, windowSize)) };
}

export function toCSV({ settings, window_dispatches, results }) {
  const fields = ['makespan_ms', 'p95_ms', 'jobs_per_second', 'utilization_pct', 'deviation_pp'];
  const rows = [['policy', 'workers', 'window_dispatches', ...fields, 'tenant', ...Object.keys(limits),
    'tenant_first_ms', 'tenant_p95_ms', 'opening_cost', 'share_pct', 'target_pct']];
  for (const result of results) {
    result.tenants.forEach((t, i) => {
      const q = settings.queues[i];
      rows.push([policies[result.policy], settings.workers, window_dispatches, ...fields.map(key => result[key]),
        q.name, ...Object.keys(limits).map(key => q[key]), t.first_ms, t.p95_ms, t.opening_cost, t.share_pct, t.target_pct]);
    });
  }
  // All labels come from the fixed policy and tenant lists. Remaining cells are numeric.
  return rows.map(row => row.join(',')).join('\r\n') + '\r\n';
}
