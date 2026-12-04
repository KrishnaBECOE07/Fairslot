ALTER TABLE tenants ADD COLUMN max_queued_jobs INTEGER NOT NULL DEFAULT 10000 CHECK (max_queued_jobs > 0);
ALTER TABLE tenants ADD COLUMN max_backlog INTEGER NOT NULL DEFAULT 10064 CHECK (max_backlog > 0);
ALTER TABLE tenants ADD COLUMN max_payload_bytes INTEGER NOT NULL DEFAULT 49152 CHECK (max_payload_bytes BETWEEN 2 AND 49152);
ALTER TABLE tenants ADD COLUMN requests_per_minute INTEGER NOT NULL DEFAULT 600 CHECK (requests_per_minute > 0);
ALTER TABLE tenants ADD COLUMN request_window BIGINT NOT NULL DEFAULT 0;
ALTER TABLE tenants ADD COLUMN request_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE jobs DROP CONSTRAINT jobs_status_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_status_check CHECK (status IN ('queued', 'running', 'succeeded', 'dead_letter', 'cancelled'));
ALTER TABLE jobs ADD COLUMN cancel_requested_at BIGINT;
ALTER TABLE jobs ADD COLUMN replay_of TEXT UNIQUE REFERENCES jobs(id);
