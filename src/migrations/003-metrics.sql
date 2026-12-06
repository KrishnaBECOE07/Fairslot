CREATE TABLE metric_totals (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  metric TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  samples BIGINT NOT NULL CHECK (samples > 0),
  amount BIGINT NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (tenant_id, metric, bucket)
);

INSERT INTO metric_totals (tenant_id, metric, bucket, samples, amount)
SELECT tenant_id, CASE WHEN status = 'dead_letter' THEN 'dead_lettered' ELSE status END,
  -1, count(*), count(*) FROM jobs
WHERE status IN ('succeeded', 'dead_letter', 'cancelled') GROUP BY tenant_id, status;
