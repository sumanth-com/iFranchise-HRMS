-- Keep the authenticated-user and permission lookups query-scoped in hot
-- policies. This preserves the existing row predicates and permissions while
-- allowing PostgreSQL to evaluate stable, row-independent checks once per
-- statement instead of once for every candidate row.

ALTER POLICY audit_logs_select_policy ON hrms.audit_logs
  USING (
    deleted_at IS NULL
    AND archived_at IS NULL
    AND (
      user_id = (SELECT auth.uid())
      OR (
        (SELECT hrms.user_has_permission('audit.view'::text))
        AND (
          organization_id IS NULL
          OR hrms.user_belongs_to_organization(organization_id)
        )
      )
    )
  );

ALTER POLICY notification_user_preferences_insert_policy
  ON hrms.notification_user_preferences
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  );

ALTER POLICY notification_user_preferences_select_policy
  ON hrms.notification_user_preferences
  USING (
    user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
    AND deleted_at IS NULL
  );

ALTER POLICY notification_user_preferences_update_policy
  ON hrms.notification_user_preferences
  USING (
    user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  );

ALTER POLICY notifications_select_policy ON hrms.notifications
  USING (
    deleted_at IS NULL
    AND user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  );

ALTER POLICY notifications_update_policy ON hrms.notifications
  USING (
    user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  );

ALTER POLICY onboarding_cases_org_access ON hrms.onboarding_cases
  USING (
    deleted_at IS NULL
    AND organization_id IN (
      SELECT e.organization_id
      FROM hrms.employees AS e
      JOIN hrms.user_roles AS ur ON ur.employee_id = e.id
      WHERE ur.deleted_at IS NULL
        AND ur.user_id = (SELECT auth.uid())
        AND e.deleted_at IS NULL
    )
    AND (
      (SELECT hrms.user_has_permission('onboarding.view'::text))
      OR (SELECT hrms.user_has_permission('onboarding.manage'::text))
    )
  )
  WITH CHECK (
    organization_id IN (
      SELECT e.organization_id
      FROM hrms.employees AS e
      JOIN hrms.user_roles AS ur ON ur.employee_id = e.id
      WHERE ur.deleted_at IS NULL
        AND ur.user_id = (SELECT auth.uid())
        AND e.deleted_at IS NULL
    )
    AND (SELECT hrms.user_has_permission('onboarding.manage'::text))
  );

ALTER POLICY user_login_sessions_insert_policy ON hrms.user_login_sessions
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  );

ALTER POLICY user_login_sessions_select_policy ON hrms.user_login_sessions
  USING (
    deleted_at IS NULL
    AND user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  );

ALTER POLICY user_login_sessions_update_policy ON hrms.user_login_sessions
  USING (
    user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  );

ALTER POLICY user_preferences_insert_policy ON hrms.user_preferences
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  );

ALTER POLICY user_preferences_select_policy ON hrms.user_preferences
  USING (
    deleted_at IS NULL
    AND user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  );

ALTER POLICY user_preferences_update_policy ON hrms.user_preferences
  USING (
    user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND hrms.user_belongs_to_organization(organization_id)
  );
