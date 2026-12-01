-- Casual Leave is a fresh one-day monthly entitlement and does not carry forward.
-- The application reconciles current-month availability when an employee opens
-- their leave balance or submits a leave request.
UPDATE hrms.leave_types
SET
  is_carry_forward = false,
  max_carry_forward_days = 0,
  updated_at = public.utc_now()
WHERE upper(code) = 'CL'
  AND deleted_at IS NULL;
