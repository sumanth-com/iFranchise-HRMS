-- Gangaram Sumanth Reddy (IF2026009): 26 Nov 2026 check-in 10:03 AM IST.
BEGIN;

INSERT INTO hrms.attendance (
  organization_id,
  branch_id,
  employee_id,
  attendance_date,
  check_in_at,
  attendance_status,
  work_hours,
  overtime_hours,
  notes,
  status,
  created_at,
  updated_at
)
SELECT
  e.organization_id,
  e.branch_id,
  e.id,
  DATE '2026-11-26',
  TIMESTAMPTZ '2026-11-26 10:03:00+05:30',
  'present',
  0,
  0,
  NULL,
  'active',
  now(),
  now()
FROM hrms.employees e
WHERE upper(replace(e.employee_code, ' ', '')) = 'IF2026009'
  AND e.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM hrms.attendance a
    WHERE a.employee_id = e.id
      AND a.attendance_date = DATE '2026-11-26'
      AND a.deleted_at IS NULL
  );

UPDATE hrms.attendance
SET
  check_in_at = TIMESTAMPTZ '2026-11-26 10:03:00+05:30',
  attendance_status = 'present',
  notes = NULL,
  updated_at = now()
WHERE employee_id = (
  SELECT id
  FROM hrms.employees
  WHERE upper(replace(employee_code, ' ', '')) = 'IF2026009'
    AND deleted_at IS NULL
  LIMIT 1
)
AND attendance_date = DATE '2026-11-26'
AND deleted_at IS NULL;

COMMIT;
