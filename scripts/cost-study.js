import { compareCosts, scenarios } from '../src/cost-study.js';

for (const [name, scenario] of Object.entries(scenarios)) {
  console.log(scenario.title);
  const rows = [];
  for (const count of [24, 500, 1000]) {
    for (const { mode, tenants, deviation_pp } of compareCosts(name, count).results) {
      rows.push({
        dispatches: count,
        mode,
        northstar_jobs: tenants[0].jobs,
        lumen_jobs: tenants[1].jobs,
        northstar_share_pct: tenants[0].share_pct.toFixed(2),
        error_pp: deviation_pp.toFixed(2),
      });
    }
  }
  console.table(rows);
}
