-- Apply the PF salary bands requested for the current payroll roster from
-- November 2026 onward. Historical payroll_items are intentionally untouched.
BEGIN;

DO $$
DECLARE
  rec record;
  v_employee_id uuid;
  v_source hrms.salary_structures%ROWTYPE;
  v_source_effective_to date;
  v_next_effective_from date;
  v_components jsonb;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      ('IF2026002', NULL::boolean), -- Himani: ₹25,000 salary band, ₹1,500 employee + ₹1,500 employer
      ('IF2026001', NULL::boolean), -- Ekta Pattanaik: ₹1,500 employee + ₹1,500 employer at full month
      ('IF2026009', NULL::boolean), -- Gangaram Sumanth Reddy: ₹3,000 employee + ₹3,000 employer
      ('IF2026018', true),  -- Vivek Rawat: capped at ₹25,000 PF wages; existing member per payroll sheet
      ('IF2026021', NULL::boolean), -- Shakshay Gupta: ₹3,000 employee + ₹3,000 employer
      ('IF2026023', NULL::boolean)  -- Naman Thapliyal: ₹1,980 employee + ₹1,980 employer
    ) AS configured(employee_code, previously_member)
  LOOP
    SELECT e.id
      INTO v_employee_id
    FROM hrms.employees AS e
    WHERE e.organization_id = 'a0000000-0000-4000-8000-000000000001'::uuid
      AND upper(replace(e.employee_code, ' ', '')) = upper(replace(rec.employee_code, ' ', ''))
      AND e.deleted_at IS NULL
    ORDER BY e.created_at DESC
    LIMIT 1;

    IF v_employee_id IS NULL THEN
      CONTINUE;
    END IF;

    -- Respect any PF wage basis already confirmed in a future-dated structure;
    -- otherwise use the actual Basic salary component, never gross salary.
    UPDATE hrms.salary_structures AS ss
    SET components = COALESCE(ss.components, '{}'::jsonb) || jsonb_build_object(
          'pfEligible', true,
          'pfBasicWage', COALESCE(NULLIF(ss.components ->> 'pfBasicWage', '')::numeric, ss.basic_salary),
          'pfDaWage', COALESCE(NULLIF(ss.components ->> 'pfDaWage', '')::numeric, 0),
          'pfWagesConfirmed', true,
          'pfPreviouslyMember', COALESCE(
            NULLIF(ss.components ->> 'pfPreviouslyMember', '')::boolean,
            rec.previously_member
          )
        ),
        updated_at = public.utc_now()
    WHERE ss.employee_id = v_employee_id
      AND ss.effective_from >= DATE '2026-11-01'
      AND ss.deleted_at IS NULL
      AND ss.status = 'active';

    IF EXISTS (
      SELECT 1
      FROM hrms.salary_structures AS ss
      WHERE ss.employee_id = v_employee_id
        AND ss.effective_from = DATE '2026-11-01'
        AND ss.deleted_at IS NULL
        AND ss.status = 'active'
    ) THEN
      CONTINUE;
    END IF;

    SELECT ss.*
      INTO v_source
    FROM hrms.salary_structures AS ss
    WHERE ss.employee_id = v_employee_id
      AND ss.effective_from < DATE '2026-11-01'
      AND (ss.effective_to IS NULL OR ss.effective_to >= DATE '2026-11-01')
      AND ss.deleted_at IS NULL
      AND ss.status = 'active'
    ORDER BY ss.effective_from DESC, ss.created_at DESC
    LIMIT 1;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    v_source_effective_to := v_source.effective_to;
    SELECT MIN(ss.effective_from)
      INTO v_next_effective_from
    FROM hrms.salary_structures AS ss
    WHERE ss.employee_id = v_employee_id
      AND ss.effective_from > DATE '2026-11-01'
      AND ss.deleted_at IS NULL
      AND ss.status = 'active';

    UPDATE hrms.salary_structures
    SET effective_to = DATE '2026-10-31',
        updated_at = public.utc_now()
    WHERE id = v_source.id;

    v_components := COALESCE(v_source.components, '{}'::jsonb) || jsonb_build_object(
      'pfEligible', true,
      'pfBasicWage', COALESCE(NULLIF(v_source.components ->> 'pfBasicWage', '')::numeric, v_source.basic_salary),
      'pfDaWage', COALESCE(NULLIF(v_source.components ->> 'pfDaWage', '')::numeric, 0),
      'pfWagesConfirmed', true,
      'pfPreviouslyMember', COALESCE(
        NULLIF(v_source.components ->> 'pfPreviouslyMember', '')::boolean,
        rec.previously_member
      )
    );

    INSERT INTO hrms.salary_structures (
      employee_id, effective_from, effective_to, currency_code,
      basic_salary, hra_amount, transport_allowance, other_allowances,
      tax_deduction, other_deductions, gross_salary, net_salary,
      components, status, created_by, updated_by
    ) VALUES (
      v_source.employee_id,
      DATE '2026-11-01',
      CASE
        WHEN v_next_effective_from IS NULL THEN v_source_effective_to
        WHEN v_source_effective_to IS NULL THEN v_next_effective_from - 1
        ELSE LEAST(v_source_effective_to, v_next_effective_from - 1)
      END,
      v_source.currency_code,
      v_source.basic_salary,
      v_source.hra_amount,
      v_source.transport_allowance,
      v_source.other_allowances,
      v_source.tax_deduction,
      v_source.other_deductions,
      v_source.gross_salary,
      v_source.net_salary,
      v_components,
      v_source.status,
      v_source.created_by,
      v_source.updated_by
    );
  END LOOP;
END;
$$;

COMMIT;
