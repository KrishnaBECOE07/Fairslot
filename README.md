# FairSlot

[![CI on main](https://github.com/KrishnaBECOE07/Fairslot/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/KrishnaBECOE07/Fairslot/actions/workflows/ci.yml?query=branch%3Amain)

**A multi-tenant background job engine that keeps small queues moving when one tenant floods the worker pool.** FairSlot uses weighted scheduling, leases work to independent workers, and records why each job was dispatched.

[Interactive demo](https://krishnabecoe07.github.io/Fairslot/) · [Sandbox](https://krishnabecoe07.github.io/Fairslot/demo/) · [Fairness Lab](https://krishnabecoe07.github.io/Fairslot/lab/) · [Docker quick start](#run-with-docker-compose) · [Architecture](#architecture) · [Benchmarks](#benchmarks) · [Verification](#testing-and-verification) · [Production deployment](docs/PRODUCTION.md)

[![FairSlot scheduler overview and local PostgreSQL benchmark results](docs/media/overview.jpg)](https://krishnabecoe07.github.io/Fairslot/)

| FIFO simulation | Live PostgreSQL benchmarks |
| --- | --- |
| **101,000 simulated jobs.** Smaller tenants' p95 queue wait fell from about 105 minutes under FIFO to 47–91 seconds. | **10,560 completed jobs across 21 runs.** Mixed-cost service shares stayed within 0.65 percentage points of the configured weights while all tenants were eligible. |

## Demo

**[Try the browser sandbox](https://krishnabecoe07.github.io/Fairslot/demo/)**. Select **Run workload**, then **Simulate crash**. Watch the recovery timeline mark lease expiry, reassignment and the successful retry.

**[Compare four schedulers in the Fairness Lab](https://krishnabecoe07.github.io/Fairslot/lab/)**. Start with **Mixed costs** and switch to **Service shares**. Northstar and Lumen have the same weight, but a Northstar job costs eight times as much. See how each policy divides the work, then change the estimates and rerun.

**[Test adaptive costs](https://krishnabecoe07.github.io/Fairslot/lab/#costs)**. Give a 100 ms job and a 5,000 ms job the same declared cost. Drag the slider to see the scheduler learn, then try **Short jobs** to find a case where learning hurts fairness.

**[Replay real worker metrics](https://krishnabecoe07.github.io/Fairslot/performance/)**. Follow a recorded PostgreSQL run from a 115-job burst to an isolated recovery drill. Select a point on any chart to compare queue wait, throughput, worker utilization and lock contention at the same instant.

The public demo runs the scheduler’s tenant selection and service accounting in your browser. It simulates workers and leases on a virtual clock. Each tab has its own data, makes no API calls and requires no key. The recording below shows the local operator console with real worker processes.

[![24-second FairSlot demo showing a live queue, job retries and replay, and a simulated FIFO comparison](docs/media/fairslot-demo.gif)](docs/media/fairslot-demo.gif)

The 24-second walkthrough follows a 115-job local workload, inspects and replays a dead letter, and reruns the Fairness Lab simulation with a different worker count.

## Features

| Capability | What FairSlot does |
| --- | --- |
| Fair scheduling | Allocates dispatches by estimated job cost and tenant weight. Priority aging helps older eligible jobs advance within a tenant. |
| Runtime estimation | Learns from successful completions per tenant and handler. Operators can compare estimates with declarations before opting into adaptive scheduling. |
| Tenant isolation | Scopes API keys to tenant, worker, operator, or monitor access. Admission quotas and transactional slot limits protect shared capacity. |
| Failure recovery | Uses durable leases, heartbeats, bounded retries, and stale-lease rejection. PostgreSQL lets two coordinators share the same ledger. |
| Operator workflow | Shows dispatch decisions and job history. Supports cancellation and audited dead-letter replay from the console. |
| Observability and extensibility | Exposes Prometheus metrics and correlated JSON logs. Workers can load custom handlers with validation and deadlines. |

## Architecture

```mermaid
flowchart LR
    P["Job producers"] -->|Submit and read jobs| C["HTTP coordinator replicas"]
    O["Operator console"] -->|Review, cancel, replay| C
    W["Worker processes"] -->|Claim, heartbeat, finish| C
    C -->|Transactional dispatch and leases| D[("Shared PostgreSQL ledger")]
    M["Prometheus"] -->|Scrape metrics| C
```

PostgreSQL coordinators share job state, quotas, and scheduling decisions. The one-command demo runs a single coordinator and uses SQLite through the same ledger interface. [Architecture and scheduling policy](docs/PROJECT-PLAN.md#architecture)

## Technology stack

| Layer | Tools |
| --- | --- |
| API and workers | Node.js 22.20+, JavaScript ES modules, HTTP/JSON |
| Storage | PostgreSQL for coordinator replicas, SQLite for local runs |
| Operator console | HTML, CSS, and browser JavaScript |
| Deployment and monitoring | Docker Compose, Prometheus, Grafana, JSON logs |
| Verification | Node.js test runner, GitHub Actions |

## Screenshots

| Operator dashboard | Fairness Lab |
| --- | --- |
| [![Operator dashboard showing live queue counts, tenant backlogs, and worker slots](docs/media/operator-dashboard.jpg)](docs/media/operator-dashboard.jpg) | [![Fairness Lab showing dispatch order and simulated p95 queue waits by tenant](docs/media/fairness-lab.jpg)](docs/media/fairness-lab.jpg) |

[Open the job audit screenshot](docs/media/job-audit.jpg) to see a dispatch explanation, a retry, and the replay action.

## Watch a worker recover a job

Start [Docker Compose](#run-with-docker-compose) or `npm run demo`, then open [Recovery](http://127.0.0.1:4317/console#recovery) in the operator console.

1. With the queue empty and a worker online, select **Run recovery drill**. A disposable Node.js process starts a fixed Orbit test job and exits mid-attempt. Regular workers stay online.
2. Watch the six-second lease count down. The scheduler retries the same job after a short backoff. A regular worker claims attempt two and completes it. The dashboard shows both worker IDs and the time from observed exit to reclaim.
3. Select an event, drag the slider or choose **Play timeline**. Playback reads recorded events without submitting another job. **Follow latest** resumes live tracking. You can also open any job in Overview and choose **View timeline**.

The drill uses real capacity and leaves a job in the ledger. For ordinary workers a missed heartbeat can have several causes. The timeline shows **Lease expired** and measures expiry to reclaim when no process exit was observed. A handler retry alone does not count as a recovered lease.

## Run with Docker Compose

Run the real engine with Docker Desktop in Linux container mode or Docker Engine with Compose v2. The stack builds one Node.js image, initializes local credentials and starts PostgreSQL, a coordinator, three workers and Prometheus. No local Node.js installation or `.env` file is needed.

```sh
docker compose up --build --wait
docker compose run --rm --no-deps -T setup node deploy/init.js operator
```

The second command prints your private local operator key. Paste it into the [operator console](http://127.0.0.1:4317/console) and choose **Run live workload**. On a fresh stack, the 115-job sample finishes with 113 successes and two intentional dead letters. The [landing page](http://127.0.0.1:4317/) still runs the isolated browser simulation.

For the 16-panel Grafana dashboard, run `docker compose --profile monitoring up --build --wait`. Open [Grafana](http://127.0.0.1:3000/d/fairslot) as `admin` and get the generated password with `docker compose run --rm --no-deps -T setup node deploy/init.js grafana`. [Prometheus targets](http://127.0.0.1:9090/targets) and [live console metrics](http://127.0.0.1:4317/console#metrics) are available with either configuration.

Stop with `docker compose --profile monitoring down`. Named volumes retain jobs, metrics and credentials. See the [Docker guide](docs/DOCKER.md) for port overrides, health checks, verification and troubleshooting.

## Run locally

Requires Node.js 22.20 or newer. The default demo uses built-in Node.js modules and a local SQLite database.

```sh
npm run demo
```

Open [the operator console](http://127.0.0.1:4317/console). Select **Run live workload** to submit 115 jobs across four tenants. The demo starts one coordinator and three independent worker processes. The sample includes transient and exhausted failures.

The [landing page](http://127.0.0.1:4317/), [sandbox](http://127.0.0.1:4317/demo/), [Fairness Lab](http://127.0.0.1:4317/lab/) and [guide](http://127.0.0.1:4317/docs/) are also available locally. For a static host, run `npm run build:demo` in a clean checkout and serve only `dist/` over HTTP. [CI](.github/workflows/ci.yml) gates GitHub Pages deployment on the quality, database, browser and Docker checks, then verifies the published revision and the SHA-256 checksum of every deployed file. The operator console and database stay on the coordinator.

- **Overview** shows queue counts, worker slots, and recent jobs. Open a job to inspect its scheduling decision and audit history, cancel it, or replay a dead letter.
- **Metrics** charts live worker and scheduler activity. [Inspect the last minute or five minutes](#live-metrics) and pause on any sample.
- **Recovery** follows a job through lease expiry, retry, reclaim and completion. [Run a crash drill](#watch-a-worker-recover-a-job) to see it live.
- **Fairness Lab** compares FIFO, Round Robin, Weighted Round Robin and FairSlot. The [workload editor and results](#advanced-fairness-lab) run entirely in the browser.

The default database is `data/fairslot.db`. Jobs, results, and dispatch history persist across runs. For separate processes, run `npm start` in one terminal and `npm run worker` in each worker terminal.

For a quick walkthrough, open **Fairness Lab** to see how the first dispatches are allocated. Then run the live workload from **Overview** and inspect a dead-lettered job to see its retries and final failure.

## Run two coordinators with PostgreSQL

Use a dedicated PostgreSQL database with a role that can create tables in its schema. Install the locked dependencies with `npm ci`.

In the first PowerShell 7 terminal, provide a PostgreSQL connection URL and start the coordinator. The first startup applies the schema migrations. A second startup loads the same ledger.

```powershell
$env:FAIRSLOT_DATABASE_URL = Read-Host 'PostgreSQL connection URL' -MaskInput
$env:FAIRSLOT_PORT = '4317'
npm start
```

Repeat in a second terminal with the same URL and port `4318`. Use matching scheduler settings, credential digests, and handler modules on both coordinators. In a third terminal, start a worker with both coordinator addresses.

```powershell
$env:FAIRSLOT_URLS = 'http://127.0.0.1:4317,http://127.0.0.1:4318'
npm run worker
```

Open both consoles to inspect the same jobs. Submit work from either console, then stop one coordinator. The worker switches addresses after a connection or server failure and can renew or finish an active lease through the surviving coordinator. If a claim commits and its response is lost, the claim expires and the job follows its normal retry policy.

PostgreSQL starts with its own ledger. Existing SQLite jobs and events stay in `data/fairslot.db`.

## Production deployment

The [production Compose template](compose.production.yml) runs a non-root coordinator and worker behind a host HTTPS proxy with external PostgreSQL and mounted secrets. Production starts without sample tenants, refuses demo workloads and requires scoped identities. The [release runbook](docs/PRODUCTION.md) covers image publication, smoke checks, optional history retention, backups and rollback.

## Secured operation

Generate a separate credential for each identity. The worker example caps this identity at two slots. Attach a tenant key to an existing tenant ID, such as the seeded `lumen`, or create the tenant through the operator API.

```sh
npm run key:generate -- operator portfolio-operator
npm run key:generate -- tenant lumen
npm run key:generate -- worker demo-worker 2
```

Each command prints a secret `key` and a `credential` object with its SHA-256 digest. Put only the `credential` objects in a JSON array in `fairslot-credentials.json`. Keep the raw keys in your secret store. Use an overlapping key for the same identity during rotation, then remove the old digest and restart each coordinator to revoke it.

```powershell
# Coordinator terminal
$env:FAIRSLOT_CREDENTIALS_FILE = 'fairslot-credentials.json'
npm start

# Worker terminal
$env:FAIRSLOT_WORKER_ID = 'demo-worker'
$env:FAIRSLOT_SLOTS = '2'
$env:FAIRSLOT_WORKER_KEY = Read-Host 'Worker key' -MaskInput
npm run worker
```

Use `Authorization: Bearer <key>` for API requests. The console prompts for an operator key and keeps it in memory until the console locks or the page reloads. Tenant keys submit and read their own jobs. Worker keys register and claim under their assigned identity and renew or finish only that identity's current leases. Operator keys manage tenants, quotas, and jobs. The local demo also supports credentials-free loopback use. The legacy shared key remains available in loopback mode.

For non-loopback deployments, configure scoped credentials and put the coordinator behind TLS. Set `FAIRSLOT_PUBLIC_ORIGIN` to the exact browser origin, such as `https://fairslot.example`, when using an HTTPS reverse proxy.

## Submit a job

PowerShell example

```powershell
$job = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:4317/api/jobs' -ContentType 'application/json' -Body '{"tenant_id":"lumen","kind":"echo","payload":{"order_id":"42"},"priority":2,"idempotency_key":"order-42"}'
Invoke-RestMethod -Uri "http://127.0.0.1:4317/api/jobs/$($job.id)"
```

| Endpoint | Behavior |
| --- | --- |
| `GET /version` | Public package version, build revision and runtime mode. |
| `GET /health` | Public liveness probe. Returns 200 when the coordinator responds. |
| `GET /ready` | Public readiness probe. Returns 200 when the scheduler state can be read, or 503 when unavailable. |
| `POST /api/jobs` | Submit a job. A tenant key supplies its tenant ID automatically. Returns 201 for a new job, 200 for a matching idempotent submission, or 409 if the key was reused with a changed request. |
| `GET /api/jobs/{id}` | Inspect the job, stored result, and ordered event timeline. |
| `POST /api/jobs/{id}/cancel` | Operator only. Cancels queued work immediately with 200 and requests cancellation of running work with 202. |
| `POST /api/jobs/{id}/replay` | Operator only. Creates a linked job from a dead letter with 201. Repeated calls return the same replay with 200. |
| `POST /api/tenants` | Operator only. Create a tenant using `id`, `name`, `weight`, `max_running`, and optional `quotas`. |
| `PATCH /api/tenants/{id}/quotas` | Operator only. Update one or more quotas. |
| `GET /api/dashboard?status=running` | Read counts, tenants, workers, and up to 25 recent jobs. The status filter is optional and applies to the jobs list. |
| `GET /api/recovery` | Operator only. Lists up to 12 drills and lease losses from the latest 1,000 ledger events and reports whether drills are enabled. |
| `GET /api/recovery/{id}` | Operator only. Returns job timing, status and events without the payload, result or lease token. |
| `POST /api/recovery` | Operator only. Send `{}` to start one fixed drill. Returns 201 with the job ID, 403 if disabled, or 409 for a busy queue or no recently active worker. |
| `GET /api/lab?bulk=100000&workers=4` | Original fixed-duration FIFO and FairSlot benchmark. The advanced browser lab runs locally and needs no API calls. |
| `GET /metrics` | Prometheus text exposition. Accessible to operator and monitor keys in scoped mode. |
| `GET /api/metrics` | Operator only. JSON snapshot with ledger time, slot and queue gauges, cumulative counters, estimated cost by tenant and histogram bins. |
| `POST /api/worker/v1/register` | Record a `worker_id` and its advertised `slots` (1–64). |
| `POST /api/worker/v1/claim` | Claim with a worker identity. Returns 204 when its registered capacity is full or no job is eligible. |
| `POST /api/worker/v1/jobs/{id}/heartbeat` | Renew a current lease. `cancel_requested: true` signals that work should stop. |
| `POST /api/worker/v1/jobs/{id}/finish` | Finish using `lease_token` and `ok`. Success takes an optional `result`. Failure requires `error` and `retryable`. Workers may report integer `handler_duration_ms`. |

Requests with a body use `application/json`. Built-in handlers are `echo`, `hash`, `wait`, and `flaky`. Optional job fields include `priority` (0–2), estimated `cost` (1–1,000), `max_attempts` (1–10), and `delay_ms` (0–86,400,000). Register worker capacity before claiming in scoped mode. A capacity reduction below the worker's running lease count returns 409.

Existing workers can continue using the unversioned claim, heartbeat, and finish routes.

### Tenant quotas

| Field | Default | Behavior |
| --- | ---: | --- |
| `max_queued_jobs` | 10,000 | Counts queued and scheduled jobs, and reserves space for running attempts that can still retry. |
| `max_backlog` | 10,064 | Counts queued and running jobs, including running jobs awaiting cancellation. |
| `max_payload_bytes` | 49,152 | Limits the UTF-8 size of the normalized job payload. |
| `requests_per_minute` | 600 | Counts authenticated tenant API calls in a fixed one-minute window shared across coordinators and keys for that tenant. |

Queue, backlog, and rate rejections return 429. Rate rejections include `Retry-After` in seconds. Oversized payloads return 413. A matching idempotent submission can return its original job when the queue is full. Quotas also apply to jobs opened by operators and replayed jobs. A quota change below current queue or backlog usage returns 409.

### Job lifecycle and handlers

A running cancellation holds its worker and tenant slots until the worker finishes or the lease expires. The worker passes an abort signal to the handler. The coordinator records the cancellation and suppresses retries once the operator's request wins the transaction. A dead-letter replay preserves the original failure and starts a new attempt counter on a linked job. Each dead letter has one direct replay. If that replay dead-letters, it can be replayed in turn.

Set `FAIRSLOT_HANDLERS_MODULE=examples/report-handlers.js` on both the coordinator and worker to try `sales-summary`. Submit a payload such as `{"orders":[{"region":"East","amount_cents":1250}]}`. The [example module](examples/report-handlers.js) shows the registry contract. A module is trusted deployment code and default-exports handler definitions keyed by kind. Each definition has `run(payload, { signal, jobId, tenantId, attempt })`, an optional synchronous `validate(payload)`, and an optional `timeoutMs`.

Handlers should observe the signal during asynchronous work and use a stable job ID when deduplicating external side effects. A timeout yields a retryable failure. `HandlerFailure` from `src/handlers.js` lets a handler specify whether a failure can retry. Keep the same registry across the worker pool and coordinators so every worker can execute admitted jobs.

## Observability

### Live metrics

Open [Metrics](http://127.0.0.1:4317/console#metrics), wait for the first sample and select **Run live workload**. This submits 115 real jobs. Watch the queue drain and use **Pause** or the slider to inspect all eight charts together. **Resume live** continues sampling. The SQLite demo omits the PostgreSQL lock measurement.

The visible console polls about once a second. Concurrent viewers share a snapshot for 500 ms. Up to five minutes of samples stay in the tab and are cleared on lock or reload. Rates use counter differences over roughly five seconds. Queue wait and scheduler lock p50, p95 and p99 show upper bounds from histogram bins over the same interval. Idle intervals show a dash. Long gaps break the lines and a coordinator change starts a new history. Tenant share divides estimated dispatch cost since the left edge of the chart by total cost in that period.

The [public replay](https://krishnabecoe07.github.io/Fairslot/performance/) uses [37 aggregate samples](web/public/recording.js) captured from three local Docker workers and PostgreSQL. The workload finished with 113 successes and two intentional dead letters. The following recovery drill added a successful job, an expired lease and a reclaim. The recording contains relative timestamps and aggregate measurements only. It runs without coordinator access.

### Prometheus and Grafana

The local demo serves [metrics on loopback](http://127.0.0.1:4317/metrics). In scoped mode, generate a dedicated scrape key with `npm run key:generate -- monitor prometheus`, add the digest to the coordinator's credentials, and give Prometheus the raw key through a secret file. The endpoint uses the Prometheus text format with counters, gauges, and classic histograms. [Exposition format](https://prometheus.io/docs/instrumenting/exposition_formats/) · [Scrape configuration](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#http_config)

```yaml
scrape_configs:
  - job_name: fairslot
    metrics_path: /metrics
    scheme: https
    authorization:
      credentials_file: /run/secrets/fairslot-monitor-key
    static_configs:
      - targets: ['fairslot.internal:443']
```

| Signal | Metric or calculation |
| --- | --- |
| Queue depth | `fairslot_jobs{status="queued"}` includes ready and delayed jobs. |
| Oldest ready job | `fairslot_oldest_ready_seconds` excludes jobs whose delay has yet to expire. Zero means no waiting time. |
| Throughput | `rate(fairslot_jobs_completed_total{outcome="succeeded"}[5m])` gives completed jobs per second by tenant. |
| Queue wait and execution time | `fairslot_queue_wait_seconds` measures eligibility to claim. `fairslot_execution_duration_seconds` measures handler time reported by workers. |
| Retry and lease recovery | Compare `rate(fairslot_lease_expirations_total[5m])` with `rate(fairslot_lease_reclaims_total[5m])`. A reclaim counts a new claim after an expiry retry. Expiry can also lead to cancellation or dead letter. `fairslot_retries_total` includes retries from handler failures. |
| Dead letters | `fairslot_jobs_completed_total{outcome="dead_letter"}` counts jobs that reached dead letter, including original jobs with a replay. |
| Worker utilization | Divide `fairslot_worker_slots{state="busy"}` by the sum of both slot states on a single ledger target. This measures leased worker capacity. |
| Tenant service share | Divide a tenant's rate of `fairslot_dispatch_service_cost_total` by the total rate. Use `fairslot_tenant_weight` for the expected share while all compared tenants are eligible. |
| Scheduler contention | `fairslot_scheduler_lock_wait_seconds` measures the PostgreSQL row-lock acquisition round trip, including database communication. |

Use one scrape target per ledger when aggregating shared job metrics. Keep the `instance` label when comparing lock contention across replicas. Terminal counters include migrated jobs. The other counters and timing histograms start with this migration, and handler timing requires a worker that reports it. The lock histogram is local to each PostgreSQL coordinator process and resets on restart.

Coordinators and workers write JSON logs to standard output. Each request returns `X-Request-Id`. Clients can send their own request ID, and a worker reuses its claim request ID for the attempt's heartbeats and finish. Join submission and worker logs on `job_id`. Log records omit authorization headers, lease tokens, and job payloads. Set `FAIRSLOT_LOG_LEVEL=debug` to include successful read requests, idle claims, and heartbeats.

## Testing and verification

```sh
npm ci
npm run lint
npm run format:check
npm audit --audit-level=high
npm run test:coverage
npm run test:integration
npx playwright install chromium --only-shell
npm run test:e2e
```

[GitHub Actions](.github/workflows/ci.yml) saves LCOV results and enforces 85% line coverage for source modules exercised by the unit tests. The Chromium suite uses an in-memory coordinator to check phone layouts, reduced motion, worker recovery, workload comparisons, interactive charts, status filters and the operator replay audit trail. The container checks restore a PostgreSQL backup, interrupt the database, verify recovery and run the production template on an isolated network.

The integration tests kill an active worker, verify that a replacement recovers the job, and reopen the coordinator to check the persisted outcome. The automated suite also covers role boundaries, malformed requests, quota enforcement, idempotency, competing claims, cancellation, replay, weighted service, and bounded retries under a failing workload. GitHub Actions runs the SQLite and PostgreSQL suites and a smaller version of the benchmark matrix.

To run the same ledger contract against PostgreSQL and test failover between two coordinator processes, set `FAIRSLOT_TEST_DATABASE_URL` to a test database whose role can create schemas, then run `npm run test:postgres`. The tests create and remove their own schemas.

## Benchmarks

### Adaptive job costs

In 18 local PostgreSQL runs covering 1,728 jobs, adaptive charging reduced the median gap from a 50/50 worker-time split from **32.50 to 8.33 percentage points** when both queues declared cost 1 for 100 ms and 500 ms jobs. For accurately priced 20 ms and 100 ms jobs, the gap grew from **5.08 to 20.06 points** because both runtimes round to one cost unit. The default `observe` mode learns while continuing to charge submitted costs.

Run `npm run benchmark:adaptive` for the virtual-clock comparison or `npm run benchmark:adaptive:postgres` with `FAIRSLOT_TEST_DATABASE_URL` set to a test database. [Method, measured waits and trade-offs](docs/ADAPTIVE-COSTS.md) · [Raw PostgreSQL trials](docs/adaptive-postgres-2026-12-15.jsonl)

### Advanced Fairness Lab

Open the [public lab](https://krishnabecoe07.github.io/Fairslot/lab/) or the [operator console lab](http://127.0.0.1:4317/console#lab). All four policies see the same jobs, grouped in tenant order and ready at time zero. They skip queues at their concurrency cap. FairSlot uses the [same selection and service accounting](src/policy.js) as the coordinator.

| Preset | What to look for |
| --- | --- |
| Mixed costs | In the first 800 dispatches, the largest gap between estimated cost share and weight target is 0.17 percentage points for FairSlot and 33.50 for Weighted Round Robin. Round Robin has a slightly shorter overall p95 wait at 429.250 seconds versus FairSlot’s 429.375 seconds. |
| Noisy neighbor | Reproduce the 101,000-job comparison below. Switch the tenant table to **First dispatch** to see how long small queues wait. |
| Concurrency caps | Northstar has the largest weight and a one-slot cap. Raise its cap and inspect how utilization and service shares change. |

**Configure workload** accepts 2–8 tenants and 1–64 worker slots. For each tenant, set 1–200,000 jobs, weight 1–100, duration 1–60,000 ms, estimated cost 1–1,000 and slot cap 1–64. All jobs in one queue use its settings. **Export JSON** includes the inputs, metrics and first 24 dispatches per policy. **Export CSV** gives one row per tenant and policy with inputs and metrics. To reproduce a JSON run in Node.js, pass the report’s `settings` to [`comparePolicies`](src/lab.js).

The lab measures service deviation over the first 1,000 dispatches or the shortest queue’s job count, whichever is smaller. This gives each policy the same sample size while all queues have demand. It compares each tenant’s fraction of dispatched estimated cost with its fraction of total weight. Caps can make those targets unreachable. The other metrics cover the full run. Virtual time excludes scheduler, storage and network overhead. See [the tests](test/lab.test.js) for reproducible examples and the PostgreSQL results below for live measurements.

### FIFO simulation

```sh
npm run benchmark
# Override the bulk backlog and worker slots
npm run benchmark -- 50000 8
```

With 101,000 simulated jobs on four worker slots, all tenants start in the first dispatch wave under FairSlot. The smaller tenants' p95 queue waits range from 47.25 to 90.5 seconds, compared with 104.7 to 105.2 minutes under global FIFO. The comparison uses virtual time and fixed-duration jobs. It measures dispatch policy under that workload.

![Simulated p95 queue wait for three smaller tenants. FairSlot takes 47 to 91 seconds and FIFO takes about 105 minutes. The time axis is logarithmic.](docs/media/benchmark-simulation.png)

### Live PostgreSQL benchmark

Set `FAIRSLOT_TEST_DATABASE_URL` as above and run the matrix.

```sh
npm ci
npm run --silent benchmark:postgres -- --suite --jobs=120 --runs=3 --seed=42 > results.jsonl
# Run just a worker-crash case or use the original 480-job comparison.
npm run benchmark:postgres -- --suite --case=worker-crash --runs=1
npm run benchmark:postgres
```

The matrix preloads each workload in a fresh PostgreSQL schema and launches real coordinators and workers. It varies worker count with equal weights, tests weights of 1:2:4, varies estimated costs and handler durations, compares one and two coordinators on the same mixed workload, and runs a noisy-neighbor case and a forced worker crash. The concurrent claims use both coordinators when a case starts two. Each case checks finished jobs, unique dispatches, and worker and tenant caps.

Queue and execution percentiles use the nearest-rank method. Overall queue wait covers every attempt from eligibility to claim, including time spent preloading a backlog after a job becomes eligible. Per-tenant wait uses first attempts. Throughput divides finished jobs by the time from first claim to final success. Service-share deviation uses estimated costs during the initial period when every participating tenant could claim work. Recovery time starts at a PostgreSQL timestamp sampled immediately before the benchmark kills the worker. Slot utilization measures occupied lease time across the available worker capacity, excluding the killed worker after the fault. Lock p95 is a bucket upper bound per coordinator.

#### Measured results

The table reports medians from three runs per configuration on one Windows machine with an Intel Core i5-12500H, 16 logical CPUs, 15.68 GiB RAM, Node.js 22.20.0, and PostgreSQL 17.4. All 10,560 jobs across the 21 runs completed. These results describe the recorded local workloads and machine. [Raw JSONL with p50/p95/p99, service shares, recovery, contention, and utilization](docs/postgres-benchmark-2026-12-06.jsonl)

![Median throughput and p95 queue wait across seven live PostgreSQL workload configurations](docs/media/benchmark-postgresql.png)

| Workload | Coordinators | Workers × slots | Jobs per run | Jobs/s | Overall p95 queue wait |
| --- | ---: | ---: | ---: | ---: | ---: |
| Equal weights | 1 | 2 × 2 | 360 | 98.04 | 4.09 s |
| Equal weights | 1 | 4 × 2 | 360 | 98.85 | 4.06 s |
| Weights 1:2:4 | 1 | 4 × 2 | 360 | 97.99 | 4.41 s |
| Mixed costs, weights 1:2:4 | 1 | 4 × 2 | 360 | 102.13 | 4.21 s |
| Mixed costs, weights 1:2:4 | 2 | 4 × 2 | 360 | 89.69 | 4.91 s |
| Noisy neighbor | 2 | 4 × 2 | 1,360 | 78.74 | 17.30 s |
| Worker crash | 2 | 4 × 2 | 360 | 60.13 | 4.70 s |

- In the six mixed-cost runs, estimated service shares stayed within **0.65 percentage points** of their configured targets over 209–211 dispatches with all tenants eligible. Lock-acquisition p95 fell in a bucket with a 50 ms upper bound on each measured coordinator.
- In the noisy-neighbor case, the 1,200-job tenant's p95 wait reached **17.24–17.72 seconds**. The three smaller tenants' p95 waits ranged from **2.67 to 3.55 seconds**. All four tenants appeared in the first four claims in every run.
- In each worker-crash run, two abandoned jobs were reclaimed and completed. The designated long job was reclaimed **3.79–4.13 seconds** after the pre-crash timestamp, including lease expiry, backoff, and waiting behind other runnable jobs.

## Design trade-offs and limitations

- **Shared scheduler lock.** PostgreSQL serializes scheduler writes so replicas agree on dispatch order and lease limits. That lock can limit throughput under contention.
- **At-least-once delivery.** A worker crash can leave a job eligible for another attempt. Handlers with external side effects should deduplicate by job ID. Running cancellation is cooperative until the worker acknowledges it or the lease expires.
- **Estimated service share.** The scheduler divides estimated cost by tenant weight. Job duration, eligibility, and concurrency caps affect the share of wall-clock worker time each tenant receives.
- **Deployment evidence.** The recorded load runs used one machine. CI verifies a small logical restore and database recovery. Multi-host load validation and recovery objectives measured on production-sized backups remain open. [Roadmap and acceptance criteria](docs/PROJECT-PLAN.md#roadmap-and-acceptance-criteria)

## Configuration

| Environment variable | Applies to | Default |
| --- | --- | --- |
| `FAIRSLOT_HOST` | Coordinator | `127.0.0.1` |
| `FAIRSLOT_PORT` | Coordinator and demo | `4317` |
| `FAIRSLOT_DB` | Coordinator | `data/fairslot.db` |
| `FAIRSLOT_DATABASE_URL` | Coordinator | Unset. Set a PostgreSQL URL to use PostgreSQL. |
| `FAIRSLOT_DATABASE_URL_FILE` | Coordinator | Alternative path to a file containing the PostgreSQL URL. |
| `FAIRSLOT_LEASE_MS` | Coordinator | `6000` |
| `FAIRSLOT_COST_MODE` | Coordinator | `observe`. Use `static` to stop learning or `adaptive` to apply learned costs after three samples. |
| `FAIRSLOT_RECOVERY_DRILLS` | Coordinator | `0` for standalone use, `1` in Compose and `npm run demo`. Set to `0` to keep the timeline read-only. |
| `FAIRSLOT_AGING_MS` | Coordinator | `30000` |
| `FAIRSLOT_URL` | Worker | `http://127.0.0.1:4317` |
| `FAIRSLOT_URLS` | Worker | Optional comma-separated list of coordinators sharing one PostgreSQL ledger. Takes precedence over `FAIRSLOT_URL`. |
| `FAIRSLOT_WORKER_ID` | Worker | Generated process identifier |
| `FAIRSLOT_SLOTS` | Worker | `1` |
| `FAIRSLOT_CREDENTIALS_FILE` | Coordinator | Unset. JSON file containing scoped credential digests. Required for a non-loopback bind. |
| `FAIRSLOT_WORKER_KEY` | Worker | Unset. Use the secret for the worker's configured identity. |
| `FAIRSLOT_WORKER_KEY_FILE` | Worker | Alternative path to a file containing the worker key. |
| `FAIRSLOT_WORKER_HEALTH_FILE` | Worker | Optional writable timestamp file used by the Compose worker health check. |
| `FAIRSLOT_PUBLIC_ORIGIN` | Coordinator | Unset. Configure the exact browser origin when forwarding HTTPS through a proxy. |
| `FAIRSLOT_HANDLERS_MODULE` | Coordinator and worker | Unset. Path to a trusted module that registers extra kinds. |
| `FAIRSLOT_KEY` | Coordinator and worker | Optional legacy shared API bearer key for loopback mode. |
| `FAIRSLOT_LOG_LEVEL` | Coordinator and worker | `info`. Also accepts `debug`, `warn`, `error`, and `silent`. The coordinator always emits its startup record. |

Use SQLite for a single local coordinator and PostgreSQL for multiple coordinators. See the [operations guide](docs/PRODUCTION.md) for retention and the project plan for adaptive capacity and production load validation.
