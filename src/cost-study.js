import { dispatchCost, observeDuration } from './cost.js';
import { chargeService, selectTenant } from './policy.js';

export const scenarios = {
  understated: { title: 'Understated cost', duration: [100, 5000], declared: [1, 1] },
  accurate: { title: 'Accurate costs', duration: [100, 5000], declared: [1, 50] },
  short: { title: 'Short jobs', duration: [20, 100], declared: [1, 5] },
  shift: { title: 'Runtime shift', duration: [100, 500], declared: [1, 1], changeAt: 501 },
};

// One worker, equal weights and continuous demand. Complete a job before selecting the next.
// The scheduler sees the declared cost and past observations only.
export function compareCosts(name, dispatches = 1000) {
  if (!Object.hasOwn(scenarios, name)) throw new RangeError('Unknown scenario');
  if (!Number.isInteger(dispatches) || dispatches < 1 || dispatches > 1000)
    throw new RangeError('Invalid dispatch count');
  const scenario = scenarios[name];
  const run = (mode) => {
    const queues = ['northstar', 'lumen'].map((id, i) => ({
      id,
      i,
      virtual_service: 0,
      last_dispatch: 0,
      jobs: 0,
      busy_ms: 0,
      profile: null,
    }));
    let floor = 0;
    for (let n = 1; n <= dispatches; n++) {
      const { tenant, service } = selectTenant(queues, floor);
      const decision = dispatchCost(mode, scenario.declared[tenant.i], tenant.profile);
      floor = service;
      tenant.virtual_service = chargeService(service, decision.cost, 1);
      tenant.last_dispatch = n;
      const swapped = scenario.changeAt && n >= scenario.changeAt;
      const duration = scenario.duration[swapped ? 1 - tenant.i : tenant.i];
      tenant.jobs++;
      tenant.busy_ms += duration;
      if (mode !== 'static') tenant.profile = observeDuration(tenant.profile, duration);
    }
    const total = queues[0].busy_ms + queues[1].busy_ms;
    const tenants = queues.map(({ id, i, jobs, busy_ms, profile }) => ({
      id,
      jobs,
      busy_ms,
      share_pct: (100 * busy_ms) / total,
      next: dispatchCost(mode, scenario.declared[i], profile),
    }));
    return { mode, tenants, deviation_pp: Math.abs(tenants[0].share_pct - 50) };
  };
  return { name, dispatches, results: ['static', 'observe', 'adaptive'].map(run) };
}
