-- The inbox is paginated by newest first for both personal and HR views.
-- Keep organization scope and deleted-row filtering in the index so the
-- database can seek directly into each page without sorting unrelated rows.
CREATE INDEX IF NOT EXISTS notifications_org_user_created_active_idx
  ON hrms.notifications (organization_id, user_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS notifications_org_created_active_idx
  ON hrms.notifications (organization_id, created_at DESC)
  WHERE deleted_at IS NULL;
