-- Speed up the paginated organization audit history query without blocking
-- concurrent writes to the large audit table while the index is built.
CREATE INDEX IF NOT EXISTS audit_logs_org_occurred_active_idx
  ON hrms.audit_logs (organization_id, occurred_at DESC)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
