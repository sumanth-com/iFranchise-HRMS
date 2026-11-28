-- Gangaram Sumanth Reddy (IF2026009): keep 27 Nov 2026 as full-day Casual Leave.
-- Leave request 4c7bfedc-df50-4904-9cb4-f9d90635abd3 stays CL (approved) and
-- attendance shows on_leave / src:CL so calendars, history, and payroll agree.
BEGIN;

UPDATE hrms.leave_requests
SET
  leave_status = 'approved',
  total_days = 1,
  is_half_day = false,
  half_day_period = NULL,
  updated_at = now()
WHERE id = '4c7bfedc-df50-4904-9cb4-f9d90635abd3'
  AND employee_id = (
    SELECT id FROM hrms.employees
    WHERE upper(replace(employee_code, ' ', '')) = 'IF2026009'
      AND deleted_at IS NULL
    LIMIT 1
  )
  AND start_date = DATE '2026-11-27'
  AND end_date = DATE '2026-11-27'
  AND deleted_at IS NULL;

UPDATE hrms.leave_approvals
SET
  approval_status = 'approved',
  comments = COALESCE(comments, 'Approved so 27 Nov remains Casual Leave'),
  acted_at = COALESCE(acted_at, now()),
  updated_at = now()
WHERE leave_request_id = '4c7bfedc-df50-4904-9cb4-f9d90635abd3'
  AND approver_employee_id = (
    SELECT id FROM hrms.employees
    WHERE upper(replace(employee_code, ' ', '')) = 'IF2024001'
      AND deleted_at IS NULL
    LIMIT 1
  )
  AND approval_status = 'pending'
  AND deleted_at IS NULL;

UPDATE hrms.leave_approvals
SET
  approval_status = 'skipped',
  comments = COALESCE(comments, 'Closed after 27 Nov CL was recorded'),
  acted_at = COALESCE(acted_at, now()),
  updated_at = now()
WHERE leave_request_id = '4c7bfedc-df50-4904-9cb4-f9d90635abd3'
  AND approval_status = 'pending'
  AND deleted_at IS NULL;

INSERT INTO hrms.attendance (
  organization_id, branch_id, employee_id, attendance_date,
  attendance_status, check_in_at, check_out_at, work_hours, overtime_hours,
  notes, status, created_at, updated_at
)
SELECT
  e.organization_id,
  e.branch_id,
  e.id,
  DATE '2026-11-27',
  'on_leave',
  NULL,
  NULL,
  0,
  0,
  'src:CL|src:leave:4c7bfedc-df50-4904-9cb4-f9d90635abd3',
  'active',
  now(),
  now()
FROM hrms.employees e
WHERE upper(replace(e.employee_code, ' ', '')) = 'IF2026009'
  AND e.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM hrms.attendance a
    WHERE a.employee_id = e.id
      AND a.attendance_date = DATE '2026-11-27'
      AND a.deleted_at IS NULL
  );

UPDATE hrms.attendance
SET
  attendance_status = 'on_leave',
  check_in_at = NULL,
  check_out_at = NULL,
  work_hours = 0,
  overtime_hours = 0,
  notes = 'src:CL|src:leave:4c7bfedc-df50-4904-9cb4-f9d90635abd3',
  updated_at = now()
WHERE employee_id = (
  SELECT id FROM hrms.employees
  WHERE upper(replace(employee_code, ' ', '')) = 'IF2026009'
    AND deleted_at IS NULL
  LIMIT 1
)
AND attendance_date = DATE '2026-11-27'
AND deleted_at IS NULL;

UPDATE hrms.leave_balances
SET
  used_days = 2,
  pending_days = 0,
  balance_days = 0,
  updated_at = now()
WHERE id = 'aacd1f66-74c9-4282-9c8d-a36460e2e007';

COMMIT;
