# Deploy and operate FairSlot

[CI runs](https://github.com/KrishnaBECOE07/Fairslot/actions/workflows/ci.yml) · [Public demo](https://krishnabecoe07.github.io/Fairslot/) · [Production Compose file](../compose.production.yml) · [Local demo](DOCKER.md)

## Release path

Pull requests and pushes to `main` run four checks in parallel.

| Check | What must pass |
| --- | --- |
| Quality and Chromium | ESLint, Prettier checks for release and test files, npm high-severity audit, browser journeys through the sandbox, Fairness Lab, performance replay and operator console |
| SQLite and workers | Unit tests with an 85% line threshold for loaded source modules, an LCOV artifact, process restart, crash recovery and cancellation |
| PostgreSQL | Shared ledger contract, migrations, authenticated production startup, graceful worker drain on Linux, coordinator failover and benchmark smoke workloads |
| Containers | Image build, monitoring, worker crash, database restore, outage, re-registration, another successful submission and a production Compose run with temporary credentials. The production check verifies worker registration, protected endpoints and one dispatch for a retried submission |

A successful push to `main` deploys the static site to GitHub Pages. The build records a SHA-256 checksum for every file in the Pages artifact. After deployment the workflow waits for the expected commit in `revision.txt`, then downloads each page and asset from its public URL and compares the bytes against the build. A failed post-deploy check needs investigation because the new content may already be live. The coordinator, jobs and credentials remain outside the static site.

To publish a backend image, open **Actions → CI → Run workflow** on `main` and enable **Publish the tested image**. Only that release job gets package write permission. It loads the image saved by the Docker job and checks its revision before pushing `ghcr.io/krishnabecoe07/fairslot:sha-<commit>`. Record the resulting `ghcr.io/krishnabecoe07/fairslot@sha256:…` digest for deployment and rollback. Image publication requires GitHub Packages access. Host rollout is a separate operator action.

## Prepare the host

The template runs a single coordinator and one worker on a Docker host. Provide an HTTPS reverse proxy on that host, a dedicated PostgreSQL database and an independent backup destination. Keep the database and monitoring endpoints private. Configure the proxy to preserve the public host, terminate TLS, restrict access to operator routes and limit abusive traffic. Forward to `127.0.0.1:4317`. The example allows HTTP between these two containers on their dedicated Compose network. Use HTTPS for workers outside that network.

1. Give the application database role permission to create objects in its own schema. Use verified TLS for remote database connections. Start with a new database. Production skips sample tenants and leaves any existing data intact.
2. Generate scoped identities using the [credential guide](../README.md#secured-operation). Include an operator and a worker named `runner` with one slot. Keep the operator key in a secret manager. Grant a separate monitor key for Prometheus.
3. Mount the following files under `FAIRSLOT_SECRET_DIR`, which defaults to the ignored `./secrets` directory. Restrict access to the service account and ensure the non-root container user can read the mounted files.

| File | Contents |
| --- | --- |
| `credentials.json` | JSON array of credential records with digests, including the operator and worker |
| `database-url` | PostgreSQL connection URL for the dedicated role |
| `worker-key` | Raw key for `runner` only |

Set non-secret deployment values in the host environment. Replace the example hostname and digest. Sign in to the registry if the package is private.

```sh
export FAIRSLOT_IMAGE='ghcr.io/krishnabecoe07/fairslot@sha256:<tested-digest>'
export FAIRSLOT_PUBLIC_ORIGIN='https://queue.example.com'
export FAIRSLOT_WORKER_ID='runner'
export FAIRSLOT_SECRET_DIR='/etc/fairslot/secrets'
docker compose -f compose.production.yml config --quiet
docker compose -f compose.production.yml pull
docker compose -f compose.production.yml up -d --wait --wait-timeout 150
docker compose -f compose.production.yml ps
```

The first coordinator applies schema migrations. Keep the same credential digests, handler modules and scheduling settings on every replica. Give each additional worker its own ID and key. The single-host template can experience downtime during an upgrade.

## Verify the rollout

```sh
curl -fsS "$FAIRSLOT_PUBLIC_ORIGIN/health"
curl -fsS "$FAIRSLOT_PUBLIC_ORIGIN/ready"
curl -fsS "$FAIRSLOT_PUBLIC_ORIGIN/version"
curl -sS -o /dev/null -w '%{http_code}\n' "$FAIRSLOT_PUBLIC_ORIGIN/metrics"
```

Expect `ok`, `ready`, the deployed revision with mode `production`, and a 401 for unauthenticated metrics. Open `/console` and sign in with an operator key. Confirm the worker slots are visible. Create a tenant with `POST /api/tenants` using `{"id":"smoke","name":"Release checks"}` on first setup. Submit a harmless `echo` job with a unique idempotency key through [the jobs API](../README.md#submit-a-job). Repeat the same request and check that the first response returns 201 and the second returns 200 with the same job ID. Changing the payload while reusing that key should return 409. Inspect the job for a single submitted, claimed and succeeded sequence and confirm the echo result matches the payload. Production disables sample batches and recovery drills.

Use `/health` for process liveness and `/ready` for traffic routing. A database outage should return 503 from readiness. After reconnecting, workers can register again if a restored snapshot lacks their slots. Check queue age, lease reclaims, dead letters and errors before increasing traffic.

## Runtime settings

### Runtime estimation and schema version 4

Back up the database and verify a restore before upgrading. Drain workers and stop older coordinators before starting the new version. Startup adds the `cost_profiles` table and its index on SQLite and PostgreSQL. Older coordinators reject the newer schema. Restoring a version 3 backup loses later writes, so plan for reconciliation before a binary rollback.

Set `FAIRSLOT_COST_MODE` consistently across all coordinators. The default `observe` learns while charging declared costs. Compare **Runtime estimates** with actual work and inspect claim events before considering `adaptive`. Switching back to `observe` restores declared charges on future claims. Existing service balances remain intact. Use `static` to stop reading and updating profiles. Job retention leaves profile aggregates in place, including the last runtime and declared cost for each tenant and handler. [Policy and measured trade-offs](ADAPTIVE-COSTS.md)

### Coordinator and worker settings

The image defaults to production through `NODE_ENV=production`. The local [demo stack](../docker-compose.yml) explicitly selects `FAIRSLOT_MODE=demo`. Never point that stack at a production database.

- The production CLI requires PostgreSQL, scoped credentials and an exact HTTPS origin without a trailing slash. Clear `FAIRSLOT_DB` and `FAIRSLOT_KEY`. The host defaults to `0.0.0.0` in production. For direct process hosting, `FAIRSLOT_PORT` takes precedence over `PORT`, then 4317. In Compose, `FAIRSLOT_PORT` controls the loopback host port.
- A secret manager may inject `FAIRSLOT_DATABASE_URL`, `FAIRSLOT_CREDENTIALS` and `FAIRSLOT_WORKER_KEY` directly. Choose one source per secret, either the value or its `_FILE` path. The Compose template uses files.
- Set `FAIRSLOT_URL` or comma-separated `FAIRSLOT_URLS` on workers. Only opt into `FAIRSLOT_PRIVATE_NETWORK=1` on a trusted network. Each worker must have an ID, a matching scoped key and a slot count within its grant.
- SIGTERM stops new polling. Workers continue heartbeats while finishing accepted work for up to `FAIRSLOT_DRAIN_MS` (default 70000). Give the runtime a longer stop grace period. The coordinator allows 15 seconds for shutdown. A forced stop can cause redelivery after lease expiry. Deduplicate external effects by job ID.
- `FAIRSLOT_RETENTION_DAYS` defaults to 0, which keeps all history. Set 1–3650 to remove up to 100 old independent succeeded or cancelled jobs and their events per coordinator per minute. Enabling this creates a PostgreSQL index at startup. Allow time for the first build on large tables. Active jobs, dead letters, replay chains, idempotency keys and cumulative metrics survive cleanup. Monitor growth and define an archive policy for those records. Back up before enabling deletion.

## Restore and rollback

1. Record the last healthy image digest and configuration. Before a migration, take a database snapshot and check its restoration in isolation. Use the provider's encrypted backup and point-in-time recovery facilities when available.
2. For a logical restore drill, use PostgreSQL service profiles with credentials kept outside shell history. Point `fairslot_restore` at a new, empty, isolated database. Restrict and encrypt the archive.

```sh
umask 077
pg_dump -Fc -d 'service=fairslot_source' -f fairslot.dump
pg_restore --exit-on-error --no-owner --no-acl -d 'service=fairslot_restore' fairslot.dump
psql 'service=fairslot_restore' -c 'SELECT status, count(*) FROM jobs GROUP BY status'
psql 'service=fairslot_restore' -c 'SELECT count(*) FROM job_events'
```

3. Compare job IDs, attempts, status and ordered events with the backup point. Keep restored workers isolated from real side effects. [The CI drill](../scripts/verify-resilience.js) performs a logical restore into a temporary database and compares these fields on synthetic jobs.
4. If the schema is compatible, set `FAIRSLOT_IMAGE` to the previous digest, rerun the pull and rollout commands, then repeat the smoke checks. A coordinator rejects a schema newer than it supports. For an incompatible migration, pause producers and workers, preserve the current database, reconcile writes since the backup and validate a compatible restore before switching connections. Review any effects that could be repeated.
5. For a broken public demo, revert the offending change on `main` through the normal review process. Verify the replacement CI run and published revision.
