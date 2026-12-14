# FairSlot with Docker Compose

Use Docker Desktop with Linux containers or Docker Engine with the Compose v2 plugin. Run all commands from the repository root. The public GitHub Pages site continues to run entirely in the browser. This stack runs independent processes on your computer.

## Start and inspect

```sh
docker compose up --build --wait
docker compose ps -a
docker compose run --rm --no-deps -T setup node deploy/init.js operator
```

Keep the last command's output private. Use it to unlock the [operator console](http://127.0.0.1:4317/console). The `setup` service should show `Exited (0)`. It generates keys once and exits. All long-running services should become healthy.

1. Select **Run live workload**. The queue receives 115 jobs. The three workers start claiming them.
2. Filter by **Dead letter** once the queue drains. Two sample jobs intentionally exhaust their retries. Inspect their dispatch decisions and retry history. Replaying these same inputs will exhaust the retries again.
3. Open [Prometheus targets](http://127.0.0.1:9090/targets) and check that `fairslot` is up. Query `sum by (outcome) (fairslot_jobs_completed_total)` to see cumulative outcomes.
4. Stop and start the stack with the commands below. Unlock the console with the same key and confirm that the jobs are still present.

```sh
docker compose --profile monitoring down
docker compose up --wait
```

### Optional Grafana dashboard

```sh
docker compose --profile monitoring up --build --wait
docker compose run --rm --no-deps -T setup node deploy/init.js grafana
```

Open [FairSlot · Queue overview](http://127.0.0.1:3000/d/fairslot). Sign in as `admin` with the password from the second command. Grafana loads its data source and dashboard from [deploy/grafana](../deploy/grafana). The initial password is set on first startup. If you later change it in Grafana, use your new password.

The dashboard shows queue depth, busy slots, successful jobs, retries, tenant backlogs, slot usage, throughput and estimated p95 queue wait. Prometheus samples every five seconds. Rate and percentile charts need multiple samples and recent work. Run a workload after the first scrape. The cumulative counters persist across application restarts.

## Configuration

Defaults work without an environment file. Copy [.env.example](../.env.example) to `.env` to override ports or capacity and run `docker compose --profile monitoring up --build --wait` again. Compose reads `.env` from the project directory. Values exported in your shell take precedence.

| Variable | Default | Purpose |
| --- | --- | --- |
| `FAIRSLOT_PORT` | 4317 | Operator console and HTTP API on 127.0.0.1 |
| `PROMETHEUS_PORT` | 9090 | Local Prometheus interface |
| `GRAFANA_PORT` | 3000 | Local Grafana interface with the monitoring profile |
| `FAIRSLOT_SLOTS` | 1 | Choose 1 or 2 per worker for 3 or 6 total slots |
| `FAIRSLOT_RECOVERY_DRILLS` | 1 | Set to 0 to disable new drills while keeping recovery history available |

PostgreSQL has no published host port. Its internal network connects only the coordinator and database. Each worker uses a distinct registered identity. To add a worker beyond the three examples, provision its own key and volume and add an instance to the Compose file. Replicas sharing one identity also share its slot cap.

## How the stack starts

- `setup` runs without network access. It generates random credentials in a named volume and distributes per-service files. Subsequent starts reuse them. Avoid printing keys in logs, issue reports or screenshots.
- PostgreSQL initializes a dedicated application role with permission to create schema objects. The coordinator applies the built-in migrations and reads the scheduler row before becoming ready.
- The coordinator and workers run as the unprivileged `node` user with read-only root filesystems. Worker contact timestamps live on temporary storage. Their credentials and the database URL come from read-only files. Configure either a direct value or the corresponding `_FILE` variable for each secret.
- Workers wait for readiness. They have a 75-second shutdown grace period to drain built-in handlers. A forced exit leaves active leases for normal recovery.
- Prometheus collects authenticated metrics using a monitor-only credential and retains seven days of samples. Grafana queries Prometheus over the Compose network.

## Verification and troubleshooting

For an interactive check, open [Recovery](http://127.0.0.1:4317/console#recovery) with the operator key. Wait for the queue to drain and select **Run recovery drill**. A separate process in the coordinator container exits during a fixed test job. The coordinator records its exit and a regular worker takes over after lease expiry. The drill requires a registered worker seen within ten seconds. It leaves an auditable Orbit job and uses no Docker socket. [Timeline walkthrough](../README.md#watch-a-worker-recover-a-job)

With Node.js 22.20+ on the host, use the same smoke test as CI. No host package installation is necessary. Each run submits one synthetic job, repeats the submission with the same idempotency key, and verifies one retry and a successful result. It also checks authentication, worker registration and metrics collection.

```sh
npm run test:compose
# With the optional dashboard running
npm run test:compose -- --monitoring
# Full CI check with monitoring and an extra crash drill on an idle stack
npm run test:compose -- --monitoring --recovery
```

| Symptom | Check |
| --- | --- |
| Port already in use | Stop the local Node demo or choose an unused host port in `.env`. |
| Startup fails | Inspect `docker compose ps -a` and `docker compose logs --tail 50 setup postgres coordinator`. |
| API responds but cannot run jobs | Compare [/health](http://127.0.0.1:4317/health) with [/ready](http://127.0.0.1:4317/ready). A 503 from readiness indicates the scheduler row could not be read. |
| Worker unhealthy | Check `docker compose logs --tail 30 worker-1`. The probe expects a successful coordinator response within 15 seconds. Check the configured slot count. |
| Monitoring unavailable | Inspect `docker compose --profile monitoring logs --tail 30 prometheus grafana` and the Prometheus target page. |
| Console asks for a key | Retrieve the operator key with the setup command above. The console deliberately forgets it on reload. |

## Data and deployment boundaries

Use `docker compose --profile monitoring down` to stop everything while keeping data. Avoid `down --volumes` unless you intend to erase the entire local stack. Keep the credential and database volumes together. Removing only the credentials can strand the existing database. The host SQLite file under `data/` is independent.

This setup is for local development and demonstrations. The services use loopback host bindings and local HTTP. For an internet deployment, provide managed secrets, TLS, restricted monitoring access, database backups and a tested restore procedure. Anyone with access to the Docker daemon can read local volumes.
