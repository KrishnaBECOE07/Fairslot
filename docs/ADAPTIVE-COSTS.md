# When should FairSlot learn job costs?

Two tenants have equal weight and each submits jobs at cost 1. If one job takes five times as long, alternating tenants gives the slower queue about five sixths of the available worker time. FairSlot can learn this difference from completed jobs.

[Try the interactive experiment](https://krishnabecoe07.github.io/Fairslot/lab/#costs) · [Download the PostgreSQL results](adaptive-postgres-2026-12-15.jsonl) · [Inspect the estimator](../src/cost.js)

**Start in observation mode.** In 18 local PostgreSQL runs, learning reduced the median gap from an equal split by 24.17 percentage points when one queue understated its cost. For short jobs with accurate relative costs, learning increased the gap by 14.98 points. The rounding rule explains why.

## What the coordinator charges

| `FAIRSLOT_COST_MODE` | Learns from completions | Cost charged at dispatch |
| --- | --- | --- |
| `static` | No | Submitted cost |
| `observe` (default) | Yes | Submitted cost |
| `adaptive` | Yes | Submitted cost until three valid samples, then the estimate |

The coordinator keeps a separate history for each tenant and handler kind. A successful completion with a valid lease and a worker-reported duration updates its history in the same database transaction. Failures, missing durations, cancellations and stale leases contribute no samples. Existing jobs keep their submitted costs. Each retry incurs its own dispatch charge.

1. Cap each runtime sample at 100,000 ms. The first sample sets the estimate.
2. Update the exponentially weighted moving average with `0.8 × previous + 0.2 × sample`.
3. Divide by 100 ms, round to the nearest integer and clamp the result to 1–1,000 units.
4. At dispatch, add the selected cost divided by the tenant weight to virtual service. A completion affects future decisions only.

Open **Overview → Runtime estimates** in the operator console to compare recent declarations, runtimes and estimated costs. The dashboard returns the 50 most recently updated profiles. The `claimed` event records the mode, declared cost, estimate, sample count, charge source and actual charge. The `succeeded` event records the reported duration when available.

## PostgreSQL measurements

Each cell is the median of three runs. The **gap** is the absolute distance in percentage points between Northstar's share of measured handler time and 50%. Smaller is closer to equal worker time. The wait columns show the 95th percentile for Northstar and Lumen.

| Workload | Mode | Gap (pp) | Jobs/s | Northstar wait (ms) | Lumen wait (ms) | CPU (ms) | Retries |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Understated | static | 32.501 | 5.885 | 15,994 | 15,620 | 891 | 0 |
| Understated | observe | 32.476 | 5.843 | 16,066 | 15,709 | 782 | 0 |
| Understated | adaptive | 8.332 | 5.725 | 7,005 | 16,140 | 750 | 0 |
| Short | static | 5.079 | 19.847 | 2,473 | 5,017 | 578 | 0 |
| Short | observe | 6.351 | 19.508 | 2,567 | 5,135 | 484 | 0 |
| Short | adaptive | 20.055 | 19.580 | 4,207 | 5,065 | 766 | 0 |

- **Understated** uses 100 ms and 500 ms timers, both at cost 1. Adaptive scheduling gave Northstar 37 of the first 48 dispatches at the median, up from 24. Lumen's tail wait rose slightly.
- **Short** uses 20 ms and 100 ms timers with costs 1 and 5. Both estimates round to one unit. Northstar's median dispatch count fell from 40 to 30 and its tail wait increased.

### Method and reproduction

On December 15, 2026, the [benchmark](../scripts/adaptive-postgres.js) ran on one Windows machine with an Intel Core i5-12500H, Node 22.20.0 and PostgreSQL 17.12 in Docker. Each run used a fresh schema, one coordinator, one separate HTTP worker with two slots and 48 preloaded `wait` jobs per tenant. The tenants had equal weight. Policy order rotated across trials. All 1,728 jobs succeeded on their first attempt.

For fairness we sum worker-reported handler durations for the **first 48 dispatches** in dispatch order, including warm-up. The harness asserts that both tenants were eligible throughout that window. Measuring the full drain would give each queue its entire submitted workload regardless of scheduling order. Throughput covers all 96 jobs from first claim to last success. Wait uses nearest-rank p95 across all jobs for each tenant, including startup delay. Process CPU includes coordinator and polling code during worker startup and drain. The worker and database run in separate processes.

Set `FAIRSLOT_TEST_DATABASE_URL` to an isolated PostgreSQL test database where the test user can create schemas. The harness creates and drops its own schema for each run.

```sh
npm ci
npm run benchmark:adaptive:postgres -- --smoke
npm run --silent benchmark:adaptive:postgres > runs.jsonl
```

The smoke test runs the short workload once per mode with ten jobs per tenant. Each line in the full output contains one trial. Group by `workload` and `mode` and take the middle of each set of three values to reproduce the table from the [recorded data](adaptive-postgres-2026-12-15.jsonl). New timings will vary. Three trials on a single host with timer jobs provide limited evidence about production throughput or CPU overhead.

## Explore the limits

Run `npm run benchmark:adaptive` without a database or use the [Fairness Lab](https://krishnabecoe07.github.io/Fairslot/lab/#costs). The simulation uses the same selection and estimation functions with one continuously busy slot, exact runtimes and a virtual clock. Try **Understated cost** at 24 dispatches and then at 1,000. With 100 ms and 5,000 ms jobs declared at cost 1, the adaptive gap falls from 40.91 to 4.07 points as the initial error matters less. The static gap stays at 48.04 points. **Accurate costs**, **Short jobs** and **Runtime shift** show when learning adds little or makes the split worse.

Worker time includes waits and depends on trustworthy duration reports. One history can mix fast and slow payloads of the same kind. Estimates lag changes, survive restarts and do not expire with job history. Compare representative samples before enabling adaptive charges on all coordinators. See the [rollout guide](PRODUCTION.md#runtime-settings).
