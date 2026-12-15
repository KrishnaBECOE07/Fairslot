CREATE TABLE cost_profiles (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  kind TEXT NOT NULL,
  samples BIGINT NOT NULL CHECK (samples > 0),
  ewma_ms DOUBLE PRECISION NOT NULL CHECK (ewma_ms BETWEEN 0 AND 100000),
  last_duration_ms BIGINT NOT NULL CHECK (last_duration_ms >= 0),
  last_declared_cost INTEGER NOT NULL CHECK (last_declared_cost BETWEEN 1 AND 1000),
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, kind)
);
CREATE INDEX cost_profiles_latest ON cost_profiles(updated_at DESC, tenant_id, kind);
