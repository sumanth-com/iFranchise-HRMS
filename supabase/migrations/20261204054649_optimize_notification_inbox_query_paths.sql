-- Notifications are read by organization, status, recipient, and (for the
-- administration queue) priority. Composite partial indexes keep these exact
-- count and page queries from scanning unrelated organizations or deleted rows.
CREATE INDEX IF NOT EXISTS notifications_org_status_priority_created_active_idx
  ON hrms.notifications (organization_id, notification_status, priority, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS notifications_org_user_status_created_active_idx
  ON hrms.notifications (organization_id, user_id, notification_status, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS notification_deliveries_org_status_active_idx
  ON hrms.notification_deliveries (organization_id, delivery_status)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS notification_deliveries_org_channel_status_active_idx
  ON hrms.notification_deliveries (organization_id, channel, delivery_status)
  WHERE deleted_at IS NULL;
