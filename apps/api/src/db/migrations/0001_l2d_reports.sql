-- L2D v2.1 report/event persistence with lease/fencing/report hashes and worktree pins.
-- Proposed; not applied.
CREATE TABLE IF NOT EXISTS l2d_run_reports (
  task_id INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  report_schema TEXT NOT NULL,
  real_provider INTEGER NOT NULL,
  provider TEXT,
  model TEXT,
  http_status INTEGER,
  telemetry_json TEXT NOT NULL,
  audit_json TEXT NOT NULL,
  audit_digest TEXT NOT NULL,
  worktree_json TEXT NOT NULL,
  allowlist_sha256 TEXT NOT NULL,
  changed_paths_json TEXT NOT NULL,
  base_HEAD TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  fencing_generation INTEGER NOT NULL,
  report_hash TEXT NOT NULL,
  lease_binding_hash TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  worktree_branch TEXT NOT NULL,
  local_merge INTEGER NOT NULL,
  push INTEGER NOT NULL,
  remote_merge INTEGER NOT NULL,
  production_writes INTEGER NOT NULL,
  dry_run INTEGER NOT NULL,
  writes_disabled INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, run_id)
);

CREATE INDEX IF NOT EXISTS idx_l2d_run_reports_task ON l2d_run_reports(task_id);
CREATE INDEX IF NOT EXISTS idx_l2d_run_reports_lease ON l2d_run_reports(lease_id);

-- insertL2DReport is defined in apps/api/src/db/l2dReports.js. On conflict it compares
-- report_hash, lease_id, fencing_generation, lease_binding_hash, worktree_path,
-- worktree_branch, and base_HEAD; mismatch raises idempotency_conflict.
