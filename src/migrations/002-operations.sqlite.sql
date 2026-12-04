ALTER TABLE tenants ADD COLUMN max_queued_jobs INTEGER NOT NULL DEFAULT 10000 CHECK (max_queued_jobs > 0);
ALTER TABLE tenants ADD COLUMN max_backlog INTEGER NOT NULL DEFAULT 10064 CHECK (max_backlog > 0);
ALTER TABLE tenants ADD COLUMN max_payload_bytes INTEGER NOT NULL DEFAULT 49152 CHECK (max_payload_bytes BETWEEN 2 AND 49152);
ALTER TABLE tenants ADD COLUMN requests_per_minute INTEGER NOT NULL DEFAULT 600 CHECK (requests_per_minute > 0);
ALTER TABLE tenants ADD COLUMN request_window INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tenants ADD COLUMN request_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE jobs_v2 (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'dead_letter', 'cancelled')),
  priority INTEGER NOT NULL CHECK (priority BETWEEN 0 AND 2),
  cost INTEGER NOT NULL CHECK (cost > 0),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
  created_at INTEGER NOT NULL,
  available_at INTEGER NOT NULL,
  first_started_at INTEGER,
  updated_at INTEGER NOT NULL,
  worker_id TEXT,
  lease_token TEXT,
  lease_until INTEGER,
  result TEXT,
  error TEXT,
  idempotency_key TEXT,
  request_hash TEXT,
  cancel_requested_at INTEGER,
  replay_of TEXT UNIQUE REFERENCES jobs(id),
  UNIQUE (tenant_id, idempotency_key),
  CHECK (
    (status = 'running' AND worker_id IS NOT NULL AND lease_token IS NOT NULL AND lease_until IS NOT NULL)
    OR (status != 'running' AND worker_id IS NULL AND lease_token IS NULL AND lease_until IS NULL)
  )
) STRICT;

INSERT INTO jobs_v2 (seq, id, tenant_id, kind, payload, status, priority, cost, attempts, max_attempts,
  created_at, available_at, first_started_at, updated_at, worker_id, lease_token, lease_until, result, error,
  idempotency_key, request_hash)
SELECT seq, id, tenant_id, kind, payload, status, priority, cost, attempts, max_attempts,
  created_at, available_at, first_started_at, updated_at, worker_id, lease_token, lease_until, result, error,
  idempotency_key, request_hash FROM jobs;
DROP TABLE jobs;
ALTER TABLE jobs_v2 RENAME TO jobs;
PRAGMA user_version = 2;
