import type { AuthSupabaseClient } from "@/lib/auth/profile-loader";
import { formatDesignationDisplay } from "@/lib/employees/designation-display";
import {
  activeEmploymentStatusFilter,
  isActiveEmploymentStatus,
} from "@/lib/employees/employment-eligibility";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  canRewritePayrollHeader,
  dedupePayrollEmployees,
  evaluatePayrollIntegrity,
  isActiveWorkforcePayrollEmployee,
  isPayrollEligibleEmployee,
  mergePayrollIntegrityNotes,
  payrollRunIncludesOnlyActiveWorkforce,
  PayrollIntegrityError,
  type PayrollIntegrityEmployee,
  type PayrollIntegrityItem,
} from "@/lib/payroll/payroll-integrity";
import { loadLeavePolicyRuntime } from "@/lib/leave/services/leave-policy-runtime";
import { resolvePayrollApplicablePeriod } from "@/lib/payroll/payroll-period";
import {
  assertCeoOnlyReimbursementDecision,
} from "@/lib/payroll/reimbursement-approval-routing";
import { getEmployeeLeaveBalanceSnapshot } from "@/lib/leave/services/leave-queries";
import { getCurrentBalanceYear } from "@/lib/leave/services/leave-utils";
import { LEAVE_BALANCE_CARD_CODES } from "@/lib/leave/constants";
import { emitHrmsWebhook } from "@/lib/public-api/emit";
import {
  loadPrimaryBankSnapshot,
  resolvePayslipBankAccount,
} from "@/lib/payroll/services/employee-accounts-mutations";
import { getPayslipBranding } from "@/lib/payroll/services/payslip-branding";
import { PayslipEmailError } from "@/lib/payroll/services/payslip-email-errors";
import { sendPayslipReadyEmail } from "@/lib/payroll/services/payslip-email-service";
import { storePayslipPdf } from "@/lib/payroll/services/payslip-storage";
import { upsertPayslipEmployeeDocument } from "@/lib/payroll/services/payslip-to-employee-document";
import {
  buildEmployerContributions,
  parseStatutoryIds,
  totalEarnings,
} from "@/lib/payroll/services/payslip-document-helpers";
import {
  PAYSLIP_VERSION,
  PAYROLL_BUSINESS_TIMEZONE,
  canAccessPayslipDuringReview,
  computePayslipSchedule,
  isPayslipHrSent,
  isPayslipPublishedToEmployee,
  resolveEmployeePayslipReleaseAt,
  resolvePayslipAvailability,
  resolvePayslipSchedule,
} from "@/lib/payroll/services/payslip-publication";
import type { LeaveCalendarContext } from "@/lib/leave/services/leave-calendar-engine";
import {
  DEFAULT_LEAVE_CALENDAR,
  extraSandwichLopDays,
} from "@/lib/leave/services/leave-calendar-engine";
import type { UserProfile } from "@/types/auth";
import type {
  PayrollBreakdown,
  PayrollBreakdownLine,
  PayrollDetail,
  PayrollPreviewResult,
  PayrollStatus,
  PayslipDetail,
  EmployeePayrollRunBreakdown,
} from "@/types/payroll";
import {
  listApprovedReimbursementsForPeriod,
  toCalculatorReimbursementRows,
} from "@/lib/payroll/services/approved-reimbursements";
import {
  calculateEmployeePayroll,
  normalizePayrollCalculationResult,
  type AttendanceSummary,
  type LeaveMonthSummary,
  type PayrollCalculationResult,
  type SalaryStructureRow,
} from "@/lib/payroll/services/payroll-calculator";
import {
  applyOfficialHolidaysToAttendanceSummary,
  applySundayHolidaysToAttendanceSummary,
  collectPaidPayrollDates,
} from "@/lib/payroll/services/payroll-attendance-holidays";
import {
  applyPayrollAttendanceDay,
  mergePayrollLeaveSummary,
  tallyAttendanceLeaveMarkers,
  type PayrollAttendanceDayRow,
} from "@/lib/payroll/services/payroll-attendance-leave-sync";
import {
  officialPayslipNumber,
  resolveDisplayedPayslipNumber,
  formatPayrollMonth,
  formatPayrollMonthLabel,
  getMonthDateRange,
  getPayrollMonthDate,
  parsePayrollMonthFromPayslipNumber,
  roundCurrency,
  resolvePayrollReimbursement,
  hasExplicitHrReimbursementAdjustment,
  isReimbursementEarningLine,
  sumPayrollEmployeeRowTotals,
} from "@/lib/payroll/services/payroll-utils";
import { persistOfficialPayslipNumber } from "@/lib/payroll/services/payslip-number-backfill";
import { isRowLevelSecurityError } from "@/lib/errors/user-messages";
import { PORTAL_PERMISSIONS } from "@/lib/auth/portals";
import {
  assertReimbursementReceiptPaths,
  PAYROLL_ROUTES,
} from "@/lib/payroll/constants";
import { getPayrollSettings } from "@/lib/payroll/services/payroll-settings";
import { notifyEmployee } from "@/lib/notifications/services/notification-service";
import type { PayrollRunInput } from "@/lib/validations/payroll";
import {
  salaryRevisionFormSchema,
  salaryStructureFormSchema,
} from "@/lib/validations/payroll";

function unwrapRelation<T>(value: T | T[] | null): T | null {
  if (!value) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

function payrollItemAmountFields(calc: PayrollCalculationResult) {
  const normalized = normalizePayrollCalculationResult(calc);
  return {
    basic_salary: normalized.basicSalary,
    total_allowances: normalized.totalAllowances,
    total_deductions: normalized.totalDeductions,
    gross_salary: normalized.grossSalary,
    net_salary: normalized.netSalary,
    breakdown: normalized.breakdown,
  };
}

function throwPayrollItemPersistenceError(error: { message?: string; code?: string }): never {
  const raw = error.message ?? "Failed to save payroll item.";
  if (
    /payroll_items_net_salary_check|payroll_items_net_consistency|violates check constraint/i.test(
      raw,
    )
  ) {
    throw new Error(
      "Payroll could not be saved because calculated amounts were invalid. Refresh Company Payroll to recalculate.",
    );
  }
  throw new Error(raw);
}

async function syncEmployeeEmploymentType(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  employeeId: string,
  employmentTypeId: string | undefined,
) {
  if (!employmentTypeId) return;

  const { data: typeRow, error: typeError } = await supabase
    .schema("hrms")
    .from("employment_types")
    .select("id")
    .eq("id", employmentTypeId)
    .eq("organization_id", profile.employee.organizationId)
    .is("deleted_at", null)
    .maybeSingle();

  if (typeError) throw new Error(typeError.message);
  if (!typeRow) throw new Error("Select a valid employment type.");

  const { error } = await supabase
    .schema("hrms")
    .from("employees")
    .update({
      employment_type_id: employmentTypeId,
      updated_by: actorUserId(profile),
    })
    .eq("id", employeeId)
    .eq("organization_id", profile.employee.organizationId)
    .is("deleted_at", null);

  if (error) throw new Error(error.message);
}

/** auth.users FK — cron / system actors must use null, not a fake string. */
function actorUserId(profile: UserProfile): string | null {
  const id = profile.userId?.trim();
  if (!id || id === "system-cron") return null;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    id,
  )
    ? id
    : null;
}

async function getActiveEmployees(
  _supabase: AuthSupabaseClient,
  organizationId: string,
  periodEnd?: string,
) {
  // Use service role so eligible employees are never omitted from payroll
  // because of caller RLS/visibility quirks. IT system account is excluded
  // via isPayrollEligibleEmployee (not a workforce payroll member).
  const admin = createAdminClient();
  const { data, error } = await admin
    .schema("hrms")
    .from("employees")
    .select(
      `
        id,
        employee_code,
        first_name,
        last_name,
        email,
        date_of_joining,
        app_hidden_at,
        deleted_at,
        departments:department_id (name),
        designations:designation_id (title),
        employment_types:employment_type_id (name)
      `,
    )
    .eq("organization_id", organizationId)
    .in("employment_status", activeEmploymentStatusFilter())
    .is("deleted_at", null)
    .is("app_hidden_at", null)
    .order("employee_code", { ascending: true });

  if (error) throw new Error(error.message);
  const eligible = (data ?? []).filter((row) => {
    const designation = unwrapRelation(
      row.designations as { title: string } | { title: string }[] | null,
    );
    return isPayrollEligibleEmployee(
      {
        id: row.id,
        employee_code: row.employee_code,
        first_name: row.first_name,
        last_name: row.last_name,
        email: row.email,
        date_of_joining: row.date_of_joining as string | null,
        app_hidden_at: row.app_hidden_at,
        deleted_at: row.deleted_at,
        designationTitle: designation?.title ?? null,
      },
      periodEnd,
    );
  });
  return dedupePayrollEmployees(eligible);
}

async function syncPayrollAfterSalaryChange(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  employeeId: string,
) {
  try {
    await refreshDraftPayrollItemsForEmployee(supabase, profile, employeeId);
  } catch (error) {
    if (isRowLevelSecurityError(error)) return;
    throw error;
  }
}

function payrollEmployeeFromJoin(row: {
  id?: string | null;
  employee_code?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
  date_of_joining?: string | null;
  app_hidden_at?: string | null;
  deleted_at?: string | null;
  employment_status?: string | null;
  designations?: { title: string } | { title: string }[] | null;
} | null): PayrollIntegrityEmployee | null {
  if (!row) return null;
  const designation = unwrapRelation(row.designations ?? null);
  return {
    id: row.id,
    employee_code: row.employee_code,
    first_name: row.first_name,
    last_name: row.last_name,
    email: row.email,
    date_of_joining: row.date_of_joining,
    app_hidden_at: row.app_hidden_at,
    deleted_at: row.deleted_at,
    designationTitle: designation?.title ?? null,
    employment_status: row.employment_status ?? null,
  };
}

function calcSettingsFromPayroll(payrollSettings: Awaited<ReturnType<typeof getPayrollSettings>>) {
  const settings = payrollSettings.settings;
  return {
    workingDaysCalculation: settings.workingDaysCalculation,
    lossOfPayDeduction: settings.leaveIntegration.lossOfPayDeduction,
    halfDayDeduction: settings.leaveIntegration.halfDayDeduction,
    paidLeaveDeduction: settings.leaveIntegration.paidLeaveDeduction,
    salaryComponents: {
      pf: settings.salaryComponents.pf,
      esi: settings.salaryComponents.esi,
      professionalTax: settings.salaryComponents.professionalTax,
      incomeTax: settings.salaryComponents.incomeTax,
    },
  };
}

async function loadPayrollCalendarContext(
  supabase: AuthSupabaseClient,
  organizationId: string,
  month: number,
  year: number,
  asOfDate?: Date,
): Promise<LeaveCalendarContext> {
  const monthRange = getMonthDateRange(month, year);
  const applicable = resolvePayrollApplicablePeriod(month, year, { today: asOfDate });
  const holidayQueryEnd =
    applicable.kind === "future" ? monthRange.startDate : monthRange.endDate;

  const [leaveRuntime, officialHolidays] = await Promise.all([
    loadLeavePolicyRuntime(supabase, organizationId),
    loadOfficialHolidayDates(
      supabase,
      organizationId,
      monthRange.startDate,
      holidayQueryEnd,
    ),
  ]);

  return {
    ...leaveRuntime.calendar,
    holidays: officialHolidays,
  };
}

async function loadPayrollIntegrityItems(
  supabase: AuthSupabaseClient,
  payrollId: string,
): Promise<PayrollIntegrityItem[]> {
  const { data, error } = await supabase
    .schema("hrms")
    .from("payroll_items")
    .select(
      `
        id,
        employee_id,
        gross_salary,
        total_deductions,
        net_salary,
        employees (
          id,
          employee_code,
          first_name,
          last_name,
          email,
          date_of_joining,
          app_hidden_at,
          deleted_at,
          employment_status,
          designations:designation_id (title)
        )
      `,
    )
    .eq("payroll_id", payrollId)
    .is("deleted_at", null);
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => ({
    id: String(row.id),
    employeeId: String(row.employee_id),
    grossSalary: Number(row.gross_salary ?? 0),
    totalDeductions: Number(row.total_deductions ?? 0),
    netSalary: Number(row.net_salary ?? 0),
    employee: payrollEmployeeFromJoin(
      unwrapRelation(
        row.employees as
          | Parameters<typeof payrollEmployeeFromJoin>[0]
          | Parameters<typeof payrollEmployeeFromJoin>[0][]
          | null,
      ),
    ),
  }));
}

async function persistPayrollHeaderFromValidItems(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payroll: {
    id: string;
    payroll_month: string;
    payroll_status: string;
    is_locked?: boolean | null;
    total_gross?: number | string | null;
    total_deductions?: number | string | null;
    total_net?: number | string | null;
    notes?: string | null;
  },
) {
  const monthDate = new Date(`${String(payroll.payroll_month).slice(0, 10)}T00:00:00.000Z`);
  const periodEnd = getMonthDateRange(
    monthDate.getUTCMonth() + 1,
    monthDate.getUTCFullYear(),
  ).endDate;
  const items = await loadPayrollIntegrityItems(supabase, payroll.id);
  const requireActiveEmployment = payrollRunIncludesOnlyActiveWorkforce({
    payrollStatus: payroll.payroll_status,
    isLocked: payroll.is_locked,
    payrollMonth: String(payroll.payroll_month),
  });
  const report = evaluatePayrollIntegrity({
    items,
    headerGross: Number(payroll.total_gross ?? 0),
    headerDeductions: Number(payroll.total_deductions ?? 0),
    headerNet: Number(payroll.total_net ?? 0),
    periodEnd,
    requireActiveEmployment,
  });

  const mayRewrite = canRewritePayrollHeader({
    payrollStatus: payroll.payroll_status,
    isLocked: payroll.is_locked,
    payrollMonth: String(payroll.payroll_month),
  });

  if (!mayRewrite) {
    if (!report.ok) {
      const { error } = await supabase
        .schema("hrms")
        .from("payrolls")
        .update({
          notes: mergePayrollIntegrityNotes(payroll.notes, report.issues),
        })
        .eq("id", payroll.id);
      if (error && !isRowLevelSecurityError(error)) throw new Error(error.message);
    }
    return report;
  }

  const { error } = await supabase
    .schema("hrms")
    .from("payrolls")
    .update({
      total_gross: report.totals.totalGross,
      total_deductions: report.totals.totalDeductions,
      total_net: report.totals.totalNet,
      notes: mergePayrollIntegrityNotes(payroll.notes, []),
      updated_by: actorUserId(profile),
    })
    .eq("id", payroll.id);
  if (error && !isRowLevelSecurityError(error)) throw new Error(error.message);
  return report;
}

async function assertPayrollIntegrityForFinalize(
  supabase: AuthSupabaseClient,
  payrollId: string,
) {
  const { data: payroll, error } = await supabase
    .schema("hrms")
    .from("payrolls")
    .select(
      "id, payroll_month, payroll_status, is_locked, total_gross, total_deductions, total_net, notes",
    )
    .eq("id", payrollId)
    .is("deleted_at", null)
    .single();
  if (error || !payroll) throw new Error("Payroll run not found.");

  const monthDate = new Date(`${String(payroll.payroll_month).slice(0, 10)}T00:00:00.000Z`);
  const periodEnd = getMonthDateRange(
    monthDate.getUTCMonth() + 1,
    monthDate.getUTCFullYear(),
  ).endDate;
  const items = await loadPayrollIntegrityItems(supabase, payrollId);
  const requireActiveEmployment = payrollRunIncludesOnlyActiveWorkforce({
    payrollStatus: payroll.payroll_status,
    isLocked: payroll.is_locked,
    payrollMonth: String(payroll.payroll_month),
  });
  const report = evaluatePayrollIntegrity({
    items,
    headerGross: Number(payroll.total_gross ?? 0),
    headerDeductions: Number(payroll.total_deductions ?? 0),
    headerNet: Number(payroll.total_net ?? 0),
    periodEnd,
    requireActiveEmployment,
  });

  if (!report.ok) {
    await supabase
      .schema("hrms")
      .from("payrolls")
      .update({
        notes: mergePayrollIntegrityNotes(payroll.notes, report.issues),
      })
      .eq("id", payrollId);
    throw new PayrollIntegrityError(report.issues);
  }
}

async function resolvePayslipSalaryComponents(
  supabase: AuthSupabaseClient,
  employeeId: string,
  payrollMonth: string,
  salaryStructureId: string | null | undefined,
  breakdown?: PayrollBreakdown | null,
): Promise<Record<string, unknown> | null> {
  const snapshotComponents = breakdown?.salaryStructureSnapshot?.components;
  if (snapshotComponents && typeof snapshotComponents === "object") {
    return snapshotComponents;
  }

  if (salaryStructureId) {
    const { data, error } = await supabase
      .schema("hrms")
      .from("salary_structures")
      .select("components")
      .eq("id", salaryStructureId)
      .eq("employee_id", employeeId)
      .is("deleted_at", null)
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (data?.components) {
      return data.components as Record<string, unknown>;
    }
  }

  const monthDate = payrollMonth.slice(0, 10);
  const parsed = new Date(`${monthDate}T00:00:00.000Z`);
  const month = parsed.getUTCMonth() + 1;
  const year = parsed.getUTCFullYear();
  const structure = await getEffectiveSalaryStructure(supabase, employeeId, month, year);
  return (structure?.components as Record<string, unknown> | null) ?? null;
}

async function getSalaryStructuresForMonth(
  supabase: AuthSupabaseClient,
  employeeId: string,
  month: number,
  year: number,
): Promise<SalaryStructureRow[]> {
  const { endDate } = getMonthDateRange(month, year);
  const monthDate = getPayrollMonthDate(month, year);
  const { data, error } = await supabase
    .schema("hrms")
    .from("salary_structures")
    .select("*")
    .eq("employee_id", employeeId)
    .lte("effective_from", endDate)
    .is("deleted_at", null)
    .or(`effective_to.is.null,effective_to.gte.${monthDate}`)
    .order("effective_from", { ascending: true });

  if (error) throw new Error(error.message);
  return (data ?? [])
    .map((row) => toSalaryStructureRow(row as Record<string, unknown>))
    .filter((row): row is SalaryStructureRow => Boolean(row));
}

async function getEffectiveSalaryStructure(
  supabase: AuthSupabaseClient,
  employeeId: string,
  month: number,
  year: number,
) {
  const structures = await getSalaryStructuresForMonth(supabase, employeeId, month, year);
  return structures.length > 0 ? structures[structures.length - 1] : null;
}

function sandwichDatesFromBreakdown(breakdown: unknown): string[] {
  if (!breakdown || typeof breakdown !== "object") return [];
  const days = (breakdown as { days?: unknown }).days;
  if (!Array.isArray(days)) return [];
  return days
    .filter((day) => {
      if (!day || typeof day !== "object") return false;
      return (day as { kind?: unknown }).kind === "sandwich";
    })
    .map((day) => String((day as { date?: unknown }).date ?? "").slice(0, 10))
    .filter(Boolean);
}

function occupiedAttendanceDate(status: string | null | undefined): boolean {
  return status === "absent" || status === "half_day" || status === "on_leave";
}

async function loadOfficialHolidayDates(
  supabase: AuthSupabaseClient,
  organizationId: string | null | undefined,
  startDate: string,
  endDate: string,
): Promise<string[]> {
  if (!organizationId) return [];
  const { data, error } = await supabase
    .schema("hrms")
    .from("holidays")
    .select("holiday_date")
    .eq("organization_id", organizationId)
    .eq("is_optional", false)
    .is("deleted_at", null)
    .gte("holiday_date", startDate)
    .lte("holiday_date", endDate);
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => String(row.holiday_date).slice(0, 10));
}

function applyPeriodSandwichLop(
  summary: AttendanceSummary,
  occupiedDates: Iterable<string>,
  leaveSandwichDates: Iterable<string> | undefined,
  officialHolidays: string[],
) {
  summary.sandwichLopDays = extraSandwichLopDays(occupiedDates, leaveSandwichDates ?? [], {
    ...DEFAULT_LEAVE_CALENDAR,
    holidays: officialHolidays,
  });
}

async function getAttendanceSummary(
  supabase: AuthSupabaseClient,
  employeeId: string,
  month: number,
  year: number,
  options?: {
    asOfDate?: Date;
    employee?: { organization_id: string | null; date_of_joining: string | null };
  },
): Promise<{ attendance: AttendanceSummary; leaveSummary: LeaveMonthSummary }> {
  const monthRange = getMonthDateRange(month, year);
  const applicable = resolvePayrollApplicablePeriod(month, year, { today: options?.asOfDate });
  const queryEnd =
    applicable.kind === "future"
      ? (options?.asOfDate ?? new Date()).toLocaleDateString("en-CA", {
          timeZone: PAYROLL_BUSINESS_TIMEZONE,
        })
      : applicable.periodEnd;
  const { data, error } = await supabase
    .schema("hrms")
    .from("attendance")
    .select("attendance_status, overtime_hours, attendance_date, organization_id, notes")
    .eq("employee_id", employeeId)
    .gte("attendance_date", monthRange.startDate)
    .lte("attendance_date", queryEnd)
    .is("deleted_at", null);

  if (error) throw new Error(error.message);

  const summary = emptyAttendanceSummary();
  const occupiedDates: string[] = [];
  const statusByDate = new Map<string, string | null | undefined>();
  const attendanceRows: PayrollAttendanceDayRow[] = [];
  let organizationId: string | null = null;
  let joiningDate: string | null = null;

  for (const row of data ?? []) {
    const date = String(row.attendance_date).slice(0, 10);
    statusByDate.set(date, row.attendance_status);
    attendanceRows.push({
      attendance_status: row.attendance_status,
      notes: row.notes,
      overtime_hours: row.overtime_hours,
      attendance_date: date,
    });
    applyPayrollAttendanceDay(
      summary,
      row.attendance_status,
      Number(row.overtime_hours ?? 0),
      row.notes,
    );
    if (occupiedAttendanceDate(row.attendance_status)) {
      occupiedDates.push(date);
    }
    if (!organizationId && row.organization_id) {
      organizationId = String(row.organization_id);
    }
  }

  if (!organizationId || joiningDate == null) {
    const employee = options?.employee ?? (await supabase
      .schema("hrms")
      .from("employees")
      .select("organization_id, date_of_joining")
      .eq("id", employeeId)
      .maybeSingle()).data;
    if (!organizationId) {
      organizationId = employee?.organization_id ? String(employee.organization_id) : null;
    }
    joiningDate = employee?.date_of_joining
      ? String(employee.date_of_joining).slice(0, 10)
      : null;
  }

  // Holidays and Sundays credit only through the applicable window (today when open).
  const holidayCreditEnd = queryEnd;

  const [leaveRequestSummary, officialHolidays] = await Promise.all([
    getLeaveMonthSummary(supabase, employeeId, month, year, { asOfDate: options?.asOfDate }),
    loadOfficialHolidayDates(
      supabase,
      organizationId,
      monthRange.startDate,
      holidayCreditEnd,
    ),
  ]);

  const leaveSummary = mergePayrollLeaveSummary({
    attendanceRows,
    requestSummary: leaveRequestSummary,
  });

  const holidayPeriodStart =
    joiningDate && joiningDate > monthRange.startDate ? joiningDate : monthRange.startDate;
  applyOfficialHolidaysToAttendanceSummary(summary, {
    officialHolidayDates: officialHolidays,
    statusByDate,
    periodStart: holidayPeriodStart,
    periodEnd: holidayCreditEnd,
  });
  // Excel: Sundays are paid Holiday (H) for every Sunday in the selected month.
  applySundayHolidaysToAttendanceSummary(summary, {
    statusByDate,
    periodStart: holidayPeriodStart,
    periodEnd: holidayCreditEnd,
  });
  summary.paidDates = collectPaidPayrollDates(
    statusByDate,
    holidayPeriodStart,
    holidayCreditEnd,
  );

  applyPeriodSandwichLop(
    summary,
    occupiedDates,
    leaveSummary.sandwichDates,
    officialHolidays,
  );

  return { attendance: summary, leaveSummary };
}

async function getLeaveMonthSummary(
  supabase: AuthSupabaseClient,
  employeeId: string,
  month: number,
  year: number,
  options?: { asOfDate?: Date },
): Promise<LeaveMonthSummary> {
  const monthRange = getMonthDateRange(month, year);
  const applicable = resolvePayrollApplicablePeriod(month, year, { today: options?.asOfDate });
  const queryEnd =
    applicable.kind === "future"
      ? (options?.asOfDate ?? new Date()).toLocaleDateString("en-CA", {
          timeZone: PAYROLL_BUSINESS_TIMEZONE,
        })
      : applicable.periodEnd;
  const { data, error } = await supabase
    .schema("hrms")
    .from("leave_requests")
    .select(
      "employee_id, start_date, end_date, total_days, duration_breakdown, leave_types!inner(code, is_paid)",
    )
    .eq("employee_id", employeeId)
    .eq("leave_status", "approved")
    .lte("start_date", queryEnd)
    .gte("end_date", monthRange.startDate)
    .is("deleted_at", null);

  if (error) throw new Error(error.message);
  return summarizeLeaveRows(data ?? [], {
    periodStart: monthRange.startDate,
    periodEnd: queryEnd,
  });
}

type LeavePeriodBounds = { periodStart: string; periodEnd: string };

type LeaveSummaryAcc = Required<
  Pick<LeaveMonthSummary, "lopDays" | "paidLeaveDays" | "clDays" | "elDays">
> & { sandwichDates: string[]; clDates: string[]; elDates: string[] };

function emptyLeaveSummaryAcc(): LeaveSummaryAcc {
  return {
    lopDays: 0,
    paidLeaveDays: 0,
    clDays: 0,
    elDays: 0,
    sandwichDates: [],
    clDates: [],
    elDates: [],
  };
}

/** Dates already visited while splitting paid leave. Does not change day counts. */
function withLeaveDates(
  sum: LeaveSummaryAcc,
  leaveCode: string | undefined,
  dates: string[],
): Pick<LeaveSummaryAcc, "clDates" | "elDates"> {
  const code = String(leaveCode ?? "").trim().toUpperCase();
  if (code === "CL" && dates.length > 0) {
    return { clDates: [...sum.clDates, ...dates], elDates: sum.elDates };
  }
  if (code === "EL" && dates.length > 0) {
    return { clDates: sum.clDates, elDates: [...sum.elDates, ...dates] };
  }
  return { clDates: sum.clDates, elDates: sum.elDates };
}

/** Split paid leave into CL/EL for Team Payroll display only (formula still uses paidLeaveDays). */
function addPaidLeaveByType(
  sum: LeaveSummaryAcc,
  leaveCode: string | undefined,
  paid: number,
): Pick<LeaveSummaryAcc, "clDays" | "elDays" | "paidLeaveDays"> {
  const code = String(leaveCode ?? "").trim().toUpperCase();
  const clDays = sum.clDays + (code === "CL" ? paid : 0);
  const elDays = sum.elDays + (code === "EL" ? paid : 0);
  return {
    paidLeaveDays: sum.paidLeaveDays + paid,
    clDays,
    elDays,
  };
}

function summarizeLeaveRows(
  rows: Array<{
    start_date?: string | null;
    end_date?: string | null;
    total_days?: number | string | null;
    duration_breakdown?: {
      lopDays?: unknown;
      paidDays?: unknown;
      days?: unknown;
      startDate?: string;
      endDate?: string;
      totalLeaveDays?: number;
      dayAllocations?: Array<{ date: string; kind: string; counted: number }>;
    } | null;
    leave_types?: { code?: string; is_paid?: boolean } | { code?: string; is_paid?: boolean }[] | null;
  }>,
  period?: LeavePeriodBounds,
): LeaveMonthSummary {
  return rows.reduce(
    (sum, row) => {
      const leaveType = Array.isArray(row.leave_types) ? row.leave_types[0] : row.leave_types;
      const breakdown = row.duration_breakdown;
      const total = Number(row.total_days) || 0;
      let explicitPaidDates: string[] = [];
      let sandwichDates = [
        ...sum.sandwichDates,
        ...sandwichDatesFromBreakdown(breakdown),
      ];

      if (period) {
        const leaveStart = String(
          row.start_date ?? breakdown?.startDate ?? "",
        ).slice(0, 10);
        const leaveEnd = String(row.end_date ?? breakdown?.endDate ?? "").slice(0, 10);
        if (
          (leaveEnd && leaveEnd < period.periodStart) ||
          (leaveStart && leaveStart > period.periodEnd)
        ) {
          return sum;
        }
      }

      if (period && breakdown?.dayAllocations?.length) {
        let lop = 0;
        let paid = 0;
        const paidDates: string[] = [];
        for (const day of breakdown.dayAllocations) {
          if (day.date < period.periodStart || day.date > period.periodEnd) continue;
          if (day.counted <= 0) continue;
          if (day.kind === "paid") {
            paid += day.counted;
            paidDates.push(String(day.date).slice(0, 10));
          } else if (day.kind === "lop") lop += day.counted;
        }
        return {
          lopDays: sum.lopDays + lop,
          ...addPaidLeaveByType(sum, leaveType?.code, paid),
          ...withLeaveDates(sum, leaveType?.code, paidDates),
          sandwichDates,
        };
      }

      if (period && Array.isArray(breakdown?.days) && breakdown.days.length > 0) {
        const inPeriodDays = (
          breakdown.days as Array<{
            date: string;
            counted: number;
            inRequestedRange?: boolean;
          }>
        ).filter(
          (day) =>
            day.date >= period.periodStart &&
            day.date <= period.periodEnd &&
            day.inRequestedRange !== false &&
            day.counted > 0,
        );
        const periodTotal = inPeriodDays.reduce((acc, day) => acc + day.counted, 0);
        if (periodTotal <= 0) {
          return sum;
        }
        const fullTotal =
          Number(row.total_days) ||
          (typeof breakdown.totalLeaveDays === "number" ? breakdown.totalLeaveDays : 0);
        if (fullTotal > 0 && periodTotal < fullTotal) {
          const fullLop = typeof breakdown.lopDays === "number" ? breakdown.lopDays : 0;
          const fullPaid =
            typeof breakdown.paidDays === "number"
              ? breakdown.paidDays
              : Math.max(0, fullTotal - fullLop);
          const scale = periodTotal / fullTotal;
          sandwichDates = [
            ...sandwichDates,
            ...sandwichDatesFromBreakdown(breakdown).filter(
              (date) => date >= period.periodStart && date <= period.periodEnd,
            ),
          ];
          if (leaveType?.is_paid === false) {
            return {
              lopDays: sum.lopDays + periodTotal,
              paidLeaveDays: sum.paidLeaveDays,
              clDays: sum.clDays,
              elDays: sum.elDays,
              clDates: sum.clDates,
              elDates: sum.elDates,
              sandwichDates,
            };
          }
          return {
            lopDays: sum.lopDays + fullLop * scale,
            ...addPaidLeaveByType(sum, leaveType?.code, fullPaid * scale),
            ...withLeaveDates(
              sum,
              leaveType?.code,
              inPeriodDays.map((day) => String(day.date).slice(0, 10)),
            ),
            sandwichDates,
          };
        }
        explicitPaidDates = inPeriodDays.map((day) => String(day.date).slice(0, 10));
      }

      if (leaveType?.is_paid === false) {
        return {
          lopDays: sum.lopDays + total,
          paidLeaveDays: sum.paidLeaveDays,
          clDays: sum.clDays,
          elDays: sum.elDays,
          clDates: sum.clDates,
          elDates: sum.elDates,
          sandwichDates,
        };
      }
      const lop = typeof breakdown?.lopDays === "number" ? breakdown.lopDays : 0;
      const paid =
        typeof breakdown?.paidDays === "number" ? breakdown.paidDays : Math.max(0, total - lop);
      return {
        lopDays: sum.lopDays + lop,
        ...addPaidLeaveByType(sum, leaveType?.code, paid),
        ...withLeaveDates(sum, leaveType?.code, explicitPaidDates),
        sandwichDates,
      };
    },
    emptyLeaveSummaryAcc(),
  );
}

function toSalaryStructureRow(row: Record<string, unknown> | null): SalaryStructureRow | null {
  if (!row) return null;
  return {
    id: String(row.id),
    employee_id: String(row.employee_id),
    basic_salary: row.basic_salary as number | string,
    hra_amount: row.hra_amount as number | string,
    transport_allowance: row.transport_allowance as number | string,
    other_allowances: row.other_allowances as number | string,
    tax_deduction: row.tax_deduction as number | string,
    other_deductions: row.other_deductions as number | string,
    gross_salary: row.gross_salary as number | string,
    net_salary: row.net_salary as number | string,
    components: (row.components as Record<string, unknown> | null) ?? null,
    effective_from: row.effective_from ? String(row.effective_from).slice(0, 10) : null,
    effective_to: row.effective_to ? String(row.effective_to).slice(0, 10) : null,
  };
}

const QUERY_IN_CHUNK = 80;

function emptyAttendanceSummary(): AttendanceSummary {
  return {
    presentDays: 0,
    absentDays: 0,
    halfDays: 0,
    onLeaveDays: 0,
    weekOffDays: 0,
    holidayDays: 0,
    overtimeHours: 0,
    lateDays: 0,
    sandwichLopDays: 0,
    paidDates: [],
  };
}

function applyAttendanceStatus(
  summary: AttendanceSummary,
  status: string | null | undefined,
  overtimeHours: number,
  notes?: string | null,
) {
  applyPayrollAttendanceDay(summary, status, overtimeHours, notes);
}

async function loadPayrollPeriodFacts(
  supabase: AuthSupabaseClient,
  employeeIds: string[],
  month: number,
  year: number,
  options?: { asOfDate?: Date; organizationId?: string },
) {
  const admin = createAdminClient();
  const structuresByEmployee = new Map<string, SalaryStructureRow>();
  const allStructuresByEmployee = new Map<string, SalaryStructureRow[]>();
  const attendanceByEmployee = new Map<string, AttendanceSummary>();
  const leaveByEmployee = new Map<string, LeaveMonthSummary>();
  const attendanceRowsByEmployee = new Map<string, PayrollAttendanceDayRow[]>();
  const bonusesByEmployee = new Map<string, Array<{ amount: number | string; bonus_type: string }>>();
  const reimbursementsByEmployee = new Map<
    string,
    Array<{ amount: number | string; category: string }>
  >();

  for (const id of employeeIds) {
    attendanceByEmployee.set(id, emptyAttendanceSummary());
    leaveByEmployee.set(id, { lopDays: 0, paidLeaveDays: 0, sandwichDates: [] });
    attendanceRowsByEmployee.set(id, []);
    bonusesByEmployee.set(id, []);
    reimbursementsByEmployee.set(id, []);
    allStructuresByEmployee.set(id, []);
  }

  if (employeeIds.length === 0) {
    return {
      structuresByEmployee,
      allStructuresByEmployee,
      attendanceByEmployee,
      leaveByEmployee,
      bonusesByEmployee,
      reimbursementsByEmployee,
    };
  }

  const monthRange = getMonthDateRange(month, year);
  const applicable = resolvePayrollApplicablePeriod(month, year, { today: options?.asOfDate });
  const queryStart = monthRange.startDate;
  const queryEnd =
    applicable.kind === "future"
      ? (options?.asOfDate ?? new Date()).toLocaleDateString("en-CA", {
          timeZone: PAYROLL_BUSINESS_TIMEZONE,
        })
      : applicable.periodEnd;
  const monthDate = getPayrollMonthDate(month, year);
  const structureRank = new Map<string, string>();
  const occupiedByEmployee = new Map<string, string[]>();
  const organizationByEmployee = new Map<string, string>();
  const statusByEmployeeDate = new Map<string, Map<string, string | null | undefined>>();
  const joiningByEmployee = new Map<string, string | null>();

  for (let i = 0; i < employeeIds.length; i += QUERY_IN_CHUNK) {
    const chunk = employeeIds.slice(i, i + QUERY_IN_CHUNK);

    const [structuresResult, attendanceResult, leaveResult, bonusesResult, employeesResult] =
      await Promise.all([
        admin
          .schema("hrms")
          .from("salary_structures")
          .select("*")
          .in("employee_id", chunk)
          .lte("effective_from", monthRange.endDate)
          .is("deleted_at", null)
          .or(`effective_to.is.null,effective_to.gte.${monthDate}`),
        admin
          .schema("hrms")
          .from("attendance")
          .select("employee_id, organization_id, attendance_date, attendance_status, overtime_hours, notes")
          .in("employee_id", chunk)
          .gte("attendance_date", queryStart)
          .lte("attendance_date", queryEnd)
          .is("deleted_at", null),
        admin
          .schema("hrms")
          .from("leave_requests")
          .select(
            "employee_id, start_date, end_date, total_days, duration_breakdown, leave_types!inner(code, is_paid)",
          )
          .in("employee_id", chunk)
          .eq("leave_status", "approved")
          .lte("start_date", queryEnd)
          .gte("end_date", queryStart)
          .is("deleted_at", null),
        admin
          .schema("hrms")
          .from("employee_bonuses")
          .select("employee_id, amount, bonus_type, bonus_month")
          .in("employee_id", chunk)
          .in("bonus_status", ["pending", "approved"])
          .eq("bonus_month", monthDate)
          .is("payroll_id", null)
          .is("deleted_at", null),
        admin
          .schema("hrms")
          .from("employees")
          .select("id, organization_id, date_of_joining")
          .in("id", chunk)
          .is("deleted_at", null),
      ]);

    if (structuresResult.error) throw new Error(structuresResult.error.message);
    if (attendanceResult.error) throw new Error(attendanceResult.error.message);
    if (leaveResult.error) throw new Error(leaveResult.error.message);
    if (bonusesResult.error) throw new Error(bonusesResult.error.message);
    if (employeesResult.error) throw new Error(employeesResult.error.message);

    for (const row of employeesResult.data ?? []) {
      const employeeId = String(row.id);
      joiningByEmployee.set(
        employeeId,
        row.date_of_joining ? String(row.date_of_joining).slice(0, 10) : null,
      );
      if (row.organization_id && !organizationByEmployee.has(employeeId)) {
        organizationByEmployee.set(employeeId, String(row.organization_id));
      }
    }

    for (const row of structuresResult.data ?? []) {
      const employeeId = String(row.employee_id);
      const from = String(row.effective_from ?? "");
      const mapped = toSalaryStructureRow(row as Record<string, unknown>);
      if (mapped) {
        const list = allStructuresByEmployee.get(employeeId) ?? [];
        list.push(mapped);
        allStructuresByEmployee.set(employeeId, list);
      }
      const previous = structureRank.get(employeeId);
      if (!previous || from > previous) {
        structureRank.set(employeeId, from);
        if (mapped) structuresByEmployee.set(employeeId, mapped);
      }
    }

    for (const row of attendanceResult.data ?? []) {
      const summary = attendanceByEmployee.get(row.employee_id);
      if (!summary) continue;
      const date = String(row.attendance_date).slice(0, 10);
      let statusMap = statusByEmployeeDate.get(row.employee_id);
      if (!statusMap) {
        statusMap = new Map();
        statusByEmployeeDate.set(row.employee_id, statusMap);
      }
      statusMap.set(date, row.attendance_status);
      const dayRow: PayrollAttendanceDayRow = {
        attendance_status: row.attendance_status,
        notes: row.notes,
        overtime_hours: row.overtime_hours,
        attendance_date: date,
      };
      attendanceRowsByEmployee.get(row.employee_id)?.push(dayRow);
      applyPayrollAttendanceDay(
        summary,
        row.attendance_status,
        Number(row.overtime_hours ?? 0),
        row.notes,
      );
      if (row.organization_id) {
        organizationByEmployee.set(row.employee_id, String(row.organization_id));
      }
      if (occupiedAttendanceDate(row.attendance_status)) {
        const dates = occupiedByEmployee.get(row.employee_id) ?? [];
        dates.push(date);
        occupiedByEmployee.set(row.employee_id, dates);
      }
    }

    const leaveRowsByEmployee = new Map<
      string,
      Array<{
        start_date?: string | null;
        end_date?: string | null;
        total_days?: number | string | null;
        duration_breakdown?: { lopDays?: unknown; paidDays?: unknown } | null;
        leave_types?: { code?: string; is_paid?: boolean } | { code?: string; is_paid?: boolean }[] | null;
      }>
    >();
    for (const row of leaveResult.data ?? []) {
      const list = leaveRowsByEmployee.get(row.employee_id) ?? [];
      list.push(row);
      leaveRowsByEmployee.set(row.employee_id, list);
    }

    for (const [employeeId, rows] of leaveRowsByEmployee) {
      const requestSummary = summarizeLeaveRows(rows, {
        periodStart: queryStart,
        periodEnd: queryEnd,
      });
      leaveByEmployee.set(
        employeeId,
        mergePayrollLeaveSummary({
          attendanceRows: attendanceRowsByEmployee.get(employeeId) ?? [],
          requestSummary,
        }),
      );
    }

    // Employees with attendance leave markers but no approved leave requests still need CL/EL/LOP sync.
    for (const employeeId of chunk) {
      if (leaveRowsByEmployee.has(employeeId)) continue;
      const attendanceRows = attendanceRowsByEmployee.get(employeeId) ?? [];
      if (attendanceRows.length === 0) continue;
      leaveByEmployee.set(
        employeeId,
        mergePayrollLeaveSummary({
          attendanceRows,
          requestSummary: leaveByEmployee.get(employeeId) ?? {
            lopDays: 0,
            paidLeaveDays: 0,
            sandwichDates: [],
          },
        }),
      );
    }

    for (const row of bonusesResult.data ?? []) {
      if (monthKey(row.bonus_month) !== monthKey(monthDate)) continue;
      bonusesByEmployee.get(row.employee_id)?.push({
        amount: row.amount,
        bonus_type: row.bonus_type,
      });
    }
  }

  // Canonical approved reimbursement source (full payroll month by expense_date).
  let organizationId = options?.organizationId;
  if (!organizationId) {
    organizationId = [...organizationByEmployee.values()][0];
  }
  if (!organizationId && employeeIds[0]) {
    const { data: employeeOrg } = await admin
      .schema("hrms")
      .from("employees")
      .select("organization_id")
      .eq("id", employeeIds[0])
      .maybeSingle();
    organizationId = employeeOrg?.organization_id
      ? String(employeeOrg.organization_id)
      : undefined;
  }

  if (organizationId) {
    const claims = await listApprovedReimbursementsForPeriod(supabase, {
      organizationId,
      employeeIds,
      month,
      year,
    });
    for (const claim of claims) {
      reimbursementsByEmployee.get(claim.employeeId)?.push(
        ...toCalculatorReimbursementRows([claim]),
      );
    }
  }

  const holidayDatesByOrg = new Map<string, string[]>();
  const organizationIds = [
    ...new Set(
      [...organizationByEmployee.values(), ...(organizationId ? [organizationId] : [])],
    ),
  ];
  // Official holidays credit only through the applicable as-of window (open month =
  // through today). Do not invent future H days before they occur.
  const holidayCreditEnd = queryEnd;
  await Promise.all(
    organizationIds.map(async (orgId) => {
      holidayDatesByOrg.set(
        orgId,
        await loadOfficialHolidayDates(admin, orgId, queryStart, holidayCreditEnd),
      );
    }),
  );

  for (const employeeId of employeeIds) {
    const summary = attendanceByEmployee.get(employeeId);
    if (!summary) continue;
    const orgId = organizationByEmployee.get(employeeId);
    const officialHolidays = orgId ? (holidayDatesByOrg.get(orgId) ?? []) : [];
    const joiningDate = joiningByEmployee.get(employeeId) ?? null;
    const holidayPeriodStart =
      joiningDate && joiningDate > queryStart ? joiningDate : queryStart;
    applyOfficialHolidaysToAttendanceSummary(summary, {
      officialHolidayDates: officialHolidays,
      statusByDate: statusByEmployeeDate.get(employeeId) ?? new Map(),
      periodStart: holidayPeriodStart,
      periodEnd: holidayCreditEnd,
    });
    // Excel: Sundays are paid Holiday (H). Credit only through as-of; no future Sundays.
    applySundayHolidaysToAttendanceSummary(summary, {
      statusByDate: statusByEmployeeDate.get(employeeId) ?? new Map(),
      periodStart: holidayPeriodStart,
      periodEnd: holidayCreditEnd,
    });
    summary.paidDates = collectPaidPayrollDates(
      statusByEmployeeDate.get(employeeId) ?? new Map(),
      holidayPeriodStart,
      holidayCreditEnd,
    );
    applyPeriodSandwichLop(
      summary,
      occupiedByEmployee.get(employeeId) ?? [],
      leaveByEmployee.get(employeeId)?.sandwichDates,
      officialHolidays,
    );
  }

  return {
    structuresByEmployee,
    allStructuresByEmployee,
    attendanceByEmployee,
    leaveByEmployee,
    bonusesByEmployee,
    reimbursementsByEmployee,
  };
}


function monthKey(value: string | null | undefined): string {
  return String(value ?? "").slice(0, 7);
}

async function getPayableBonuses(
  supabase: AuthSupabaseClient,
  employeeId: string,
  monthDates: string[],
  options?: { includeAttached?: boolean },
) {
  const dates = [...new Set(monthDates.filter(Boolean))];
  if (dates.length === 0) return [];
  const monthKeys = new Set(dates.map((date) => monthKey(date)));

  let query = supabase
    .schema("hrms")
    .from("employee_bonuses")
    .select("amount, bonus_type, bonus_month")
    .eq("employee_id", employeeId)
    .in("bonus_status", ["pending", "approved"])
    .in("bonus_month", dates)
    .is("deleted_at", null);

  if (!options?.includeAttached) {
    query = query.is("payroll_id", null);
  }

  const { data, error } = await query;
  if (error) throw new Error(error.message);

  return (data ?? []).filter((row) => monthKeys.has(monthKey(row.bonus_month)));
}

async function getPayableReimbursements(
  supabase: AuthSupabaseClient,
  employeeId: string,
  ranges: Array<{ startDate: string; endDate: string }>,
  options?: { includeAttached?: boolean; organizationId?: string },
) {
  const uniqueRanges = ranges.filter(
    (range, index, all) =>
      all.findIndex(
        (item) => item.startDate === range.startDate && item.endDate === range.endDate,
      ) === index,
  );
  if (uniqueRanges.length === 0) return [];

  // Prefer the shared period helper when a single calendar month is requested.
  if (uniqueRanges.length === 1 && options?.includeAttached) {
    const start = uniqueRanges[0].startDate;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(start);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      let organizationId = options.organizationId;
      if (!organizationId) {
        const admin = createAdminClient();
        const { data } = await admin
          .schema("hrms")
          .from("employees")
          .select("organization_id")
          .eq("id", employeeId)
          .maybeSingle();
        organizationId = data?.organization_id ? String(data.organization_id) : undefined;
      }
      if (organizationId) {
        const claims = await listApprovedReimbursementsForPeriod(supabase, {
          organizationId,
          employeeId,
          month,
          year,
        });
        return toCalculatorReimbursementRows(claims);
      }
    }
  }

  let query = supabase
    .schema("hrms")
    .from("employee_reimbursements")
    .select("amount, category, expense_date")
    .eq("employee_id", employeeId)
    .in("reimbursement_status", ["approved"])
    .is("deleted_at", null);

  if (!options?.includeAttached) {
    query = query.is("payroll_id", null);
  }

  const { data, error } = await query;
  if (error) throw new Error(error.message);

  return (data ?? []).filter((row) =>
    uniqueRanges.some(
      (range) => row.expense_date >= range.startDate && row.expense_date <= range.endDate,
    ),
  );
}

/**
 * Recalculate unlocked payroll lines for an employee after reimbursement
 * approve / reject / delete so Team Payroll Reimb. updates without a manual rerun.
 */
export async function syncPayrollAfterReimbursementChange(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  input: { employeeId: string; expenseDate: string },
): Promise<void> {
  const expenseDate = String(input.expenseDate).slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expenseDate);
  if (!match) {
    await refreshDraftPayrollItemsForEmployee(supabase, profile, input.employeeId);
    return;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  await refreshEmployeePayrollItemForMonth(supabase, profile, {
    employeeId: input.employeeId,
    month,
    year,
  });
}

async function refreshEmployeePayrollItemForMonth(
  _supabase: AuthSupabaseClient,
  profile: UserProfile,
  input: { employeeId: string; month: number; year: number },
): Promise<void> {
  const organizationId = profile.employee.organizationId;
  const { employeeId, month, year } = input;
  const payrollMonth = getPayrollMonthDate(month, year);
  const admin = createAdminClient();

  const { data: targetEmployee, error: targetError } = await admin
    .schema("hrms")
    .from("employees")
    .select(
      "id, employee_code, first_name, last_name, email, date_of_joining, employment_status, app_hidden_at, deleted_at, designations:designation_id (title)",
    )
    .eq("id", employeeId)
    .maybeSingle();
  if (targetError) throw new Error(targetError.message);
  const mappedTarget = payrollEmployeeFromJoin(targetEmployee);
  const periodEnd = getMonthDateRange(month, year).endDate;
  if (!isPayrollEligibleEmployee(mappedTarget, periodEnd)) return;

  const { data: payroll, error } = await admin
    .schema("hrms")
    .from("payrolls")
    .select("id, payroll_month, payroll_status, is_locked, total_gross, total_deductions, total_net, notes")
    .eq("organization_id", organizationId)
    .eq("payroll_month", payrollMonth)
    .in("payroll_status", [...RECALCULABLE_PAYROLL_STATUSES])
    .eq("is_locked", false)
    .is("deleted_at", null)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!payroll) return;

  const mayCreateItems = canRewritePayrollHeader({
    payrollStatus: payroll.payroll_status,
    isLocked: payroll.is_locked,
    payrollMonth: payroll.payroll_month,
  });
  if (!mayCreateItems) return;

  if (
    !isActiveEmploymentStatus(mappedTarget?.employment_status) &&
    payrollRunIncludesOnlyActiveWorkforce({
      payrollStatus: payroll.payroll_status,
      isLocked: payroll.is_locked,
      payrollMonth: payroll.payroll_month,
    })
  ) {
    const removed = await detachInactiveWorkforceFromPayrollRun(profile, payroll, {
      employeeId,
    });
    if (removed) await persistPayrollHeaderFromValidItems(admin, profile, payroll);
    return;
  }

  const payrollSettings = await getPayrollSettings(admin, organizationId);
  const calcSettings = calcSettingsFromPayroll(payrollSettings);
  const asOfDate = new Date();
  const calendar = await loadPayrollCalendarContext(
    admin,
    organizationId,
    month,
    year,
    asOfDate,
  );

  const [salaryStructures, attendanceFacts, bonuses, reimbursements] =
    await Promise.all([
      getSalaryStructuresForMonth(admin, employeeId, month, year),
      getAttendanceSummary(admin, employeeId, month, year, { asOfDate }),
      getPayableBonuses(admin, employeeId, [getPayrollMonthDate(month, year)], {
        includeAttached: true,
      }),
      getPayableReimbursements(admin, employeeId, [getMonthDateRange(month, year)], {
        includeAttached: true,
        organizationId,
      }),
    ]);
  const { attendance, leaveSummary } = attendanceFacts;
  const salaryStructure =
    salaryStructures.length > 0 ? salaryStructures[salaryStructures.length - 1]! : null;

  const { data: existingItem } = await admin
    .schema("hrms")
    .from("payroll_items")
    .select("id, breakdown")
    .eq("payroll_id", payroll.id)
    .eq("employee_id", employeeId)
    .is("deleted_at", null)
    .maybeSingle();

  const existingBreakdown = existingItem?.breakdown as PayrollBreakdown | null;
  const existingAdjustments = existingBreakdown?.hrAdjustments;
  const existingLifecycle = existingBreakdown?.payrollLifecycle;
  if (existingLifecycle?.itemStatus === "sent" || existingLifecycle?.itemStatus === "locked") {
    return;
  }

  const calc = calculateEmployeePayroll({
    month,
    year,
    salaryStructure,
    salaryStructures,
    attendance,
    leaveSummary,
    bonuses,
    reimbursements,
    settings: calcSettings,
    adjustments: existingAdjustments,
    asOfDate,
    joiningDate: mappedTarget?.date_of_joining ?? null,
    calendar,
  });

  const actorId = actorUserId(profile);
  const amounts = payrollItemAmountFields(calc);
  const merged = applyPreservedHrAdjustmentsToItem(amounts, existingBreakdown);

  if (existingItem) {
    const { error: updateError } = await admin
      .schema("hrms")
      .from("payroll_items")
      .update({
        salary_structure_id: salaryStructure?.id ?? null,
        basic_salary: amounts.basic_salary,
        total_deductions: amounts.total_deductions,
        gross_salary: amounts.gross_salary,
        net_salary: amounts.net_salary,
        total_allowances: merged.total_allowances,
        breakdown: merged.breakdown,
        updated_by: actorId,
      })
      .eq("id", existingItem.id);
    if (updateError) throwPayrollItemPersistenceError(updateError);
  } else if (calc.grossSalary > 0 || calc.totalAllowances > 0 || calc.netSalary > 0) {
    const { error: insertError } = await admin.schema("hrms").from("payroll_items").insert({
      payroll_id: payroll.id,
      employee_id: employeeId,
      salary_structure_id: salaryStructure?.id ?? null,
      ...amounts,
      created_by: actorId,
      updated_by: actorId,
    });
    if (insertError && insertError.code !== "23505") {
      throwPayrollItemPersistenceError(insertError);
    }
  }

  await admin
    .schema("hrms")
    .from("employee_reimbursements")
    .update({ payroll_id: payroll.id, updated_by: actorId })
    .eq("employee_id", employeeId)
    .eq("organization_id", organizationId)
    .eq("reimbursement_status", "approved")
    .is("payroll_id", null)
    .is("deleted_at", null)
    .gte("expense_date", getMonthDateRange(month, year).startDate)
    .lte("expense_date", getMonthDateRange(month, year).endDate);

  await persistPayrollHeaderFromValidItems(admin, profile, payroll);

  try {
    await generatePayslips(admin, profile, payroll.id);
  } catch (payslipError) {
    if (!isRowLevelSecurityError(payslipError)) {
      console.error("[payroll] generatePayslips after reimbursement sync failed:", payslipError);
    }
  }
}


export async function deleteReimbursement(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  reimbursementId: string,
): Promise<void> {
  const organizationId = profile.employee.organizationId;
  const admin = createAdminClient();

  const { data: existing, error: loadError } = await admin
    .schema("hrms")
    .from("employee_reimbursements")
    .select(
      "id, employee_id, reimbursement_status, payroll_id, expense_date, organization_id, amount",
    )
    .eq("id", reimbursementId)
    .eq("organization_id", organizationId)
    .is("deleted_at", null)
    .maybeSingle();

  if (loadError) throw new Error(loadError.message);
  if (!existing) throw new Error("Reimbursement request not found.");

  const status = String(existing.reimbursement_status);
  if (status === "paid") {
    throw new Error("Paid reimbursements cannot be deleted.");
  }

  await assertReimbursementDecisionAccess(profile);

  if (existing.payroll_id) {
    const { data: payroll, error: payrollError } = await admin
      .schema("hrms")
      .from("payrolls")
      .select("id, is_locked, payroll_status")
      .eq("id", existing.payroll_id)
      .eq("organization_id", organizationId)
      .is("deleted_at", null)
      .maybeSingle();
    if (payrollError) throw new Error(payrollError.message);
    if (
      payroll &&
      (payroll.is_locked ||
        payroll.payroll_status === "paid" ||
        payroll.payroll_status === "approved")
    ) {
      throw new Error(
        "This reimbursement is locked in a finalized payroll run and cannot be deleted.",
      );
    }
  }

  // Soft-delete via service role after access checks — CEO/HR user RLS must not block reviewers.
  const { data: deleted, error } = await admin
    .schema("hrms")
    .from("employee_reimbursements")
    .update({
      deleted_at: new Date().toISOString(),
      updated_by: profile.userId,
    })
    .eq("id", reimbursementId)
    .eq("organization_id", organizationId)
    .is("deleted_at", null)
    .select("id, employee_id, expense_date")
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!deleted) throw new Error("Reimbursement was already deleted.");

  try {
    await syncPayrollAfterReimbursementChange(supabase, profile, {
      employeeId: String(deleted.employee_id),
      expenseDate: String(deleted.expense_date ?? existing.expense_date),
    });
  } catch (syncError) {
    console.error("[payroll] sync after reimbursement delete failed:", syncError);
  }
}

export async function buildPayrollPreview(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  input: PayrollRunInput,
): Promise<PayrollPreviewResult> {
  const { month, year } = input;
  const organizationId = profile.employee.organizationId;
  const asOfDate = new Date();
  const monthRange = getMonthDateRange(month, year);

  const [employees, payrollSettings, calendar] = await Promise.all([
    getActiveEmployees(supabase, organizationId, monthRange.endDate),
    getPayrollSettings(supabase, organizationId),
    loadPayrollCalendarContext(supabase, organizationId, month, year, asOfDate),
  ]);
  const calcSettings = calcSettingsFromPayroll(payrollSettings);

  const facts = await loadPayrollPeriodFacts(
    supabase,
    employees.map((employee) => employee.id),
    month,
    year,
    { asOfDate, organizationId },
  );

  const items = employees.map((employee) => {
    const department = unwrapRelation(
      employee.departments as { name: string } | { name: string }[] | null,
    );
    const salaryStructure = facts.structuresByEmployee.get(employee.id) ?? null;
    const salaryStructures = facts.allStructuresByEmployee.get(employee.id) ?? [];
    const attendance = facts.attendanceByEmployee.get(employee.id) ?? emptyAttendanceSummary();
    const leaveSummary = facts.leaveByEmployee.get(employee.id) ?? {
      lopDays: 0,
      paidLeaveDays: 0,
    };
    const bonuses = facts.bonusesByEmployee.get(employee.id) ?? [];
    const reimbursements = facts.reimbursementsByEmployee.get(employee.id) ?? [];

    const calc = calculateEmployeePayroll({
      month,
      year,
      salaryStructure,
      salaryStructures,
      attendance,
      leaveSummary,
      bonuses,
      reimbursements,
      settings: calcSettings,
      asOfDate,
      joiningDate: employee.date_of_joining ?? null,
      calendar,
    });

    const designation = unwrapRelation(
      employee.designations as { title: string } | { title: string }[] | null,
    );
    const employmentType = unwrapRelation(
      employee.employment_types as { name: string } | { name: string }[] | null,
    );

    return {
      employeeId: employee.id,
      employeeCode: employee.employee_code,
      employeeName: `${employee.first_name} ${employee.last_name}`,
      departmentName: department?.name ?? null,
      designationTitle: designation?.title ?? null,
      employmentTypeName: employmentType?.name ?? null,
      salaryStructureId: salaryStructure?.id ?? null,
      hasSalaryStructure: Boolean(salaryStructure),
      basicSalary: calc.basicSalary,
      totalAllowances: calc.totalAllowances,
      totalDeductions: calc.totalDeductions,
      grossSalary: calc.grossSalary,
      netSalary: calc.netSalary,
      breakdown: calc.breakdown,
    };
  });

  const totals = sumPayrollEmployeeRowTotals(items);

  return {
    month,
    year,
    payrollMonth: getPayrollMonthDate(month, year),
    items,
    totalGross: totals.totalGross,
    totalDeductions: totals.totalDeductions,
    totalNet: totals.totalNet,
    employeeCount: totals.employeeCount,
  };
}

export async function previewPayrollRun(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  input: PayrollRunInput,
): Promise<PayrollPreviewResult> {
  return buildPayrollPreview(supabase, profile, input);
}

export async function getEmployeeRunBreakdown(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  input: { employeeId: string; month: number; year: number },
): Promise<EmployeePayrollRunBreakdown> {
  const { employeeId, month, year } = input;
  const organizationId = profile.employee.organizationId;
  const selectedMonthDate = getPayrollMonthDate(month, year);
  const today = new Date();
  const currentMonthDate = getPayrollMonthDate(today.getMonth() + 1, today.getFullYear());

  const { data: employee, error } = await supabase
    .schema("hrms")
    .from("employees")
    .select(
      `
        id,
        employee_code,
        first_name,
        last_name,
        date_of_joining,
        departments:department_id (name),
        designations:designation_id (title),
        employment_types:employment_type_id (name)
      `,
    )
    .eq("id", employeeId)
    .eq("organization_id", organizationId)
    .is("deleted_at", null)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!employee) throw new Error("Employee not found");

  const department = unwrapRelation(
    employee.departments as { name: string } | { name: string }[] | null,
  );
  const designation = unwrapRelation(
    employee.designations as { title: string } | { title: string }[] | null,
  );
  const employmentType = unwrapRelation(
    employee.employment_types as { name: string } | { name: string }[] | null,
  );

  const payrollSettings = await getPayrollSettings(supabase, organizationId);
  const asOfDate = new Date();
  const calendar = await loadPayrollCalendarContext(
    supabase,
    organizationId,
    month,
    year,
    asOfDate,
  );

  const [salaryStructures, attendanceFacts, bonuses, reimbursements] =
    await Promise.all([
      getSalaryStructuresForMonth(supabase, employeeId, month, year),
      getAttendanceSummary(supabase, employeeId, month, year, { asOfDate }),
      getPayableBonuses(
        supabase,
        employeeId,
        [selectedMonthDate, currentMonthDate],
        { includeAttached: true },
      ),
      getPayableReimbursements(
        supabase,
        employeeId,
        [
          getMonthDateRange(month, year),
          getMonthDateRange(today.getMonth() + 1, today.getFullYear()),
        ],
        { includeAttached: true },
      ),
    ]);
  const { attendance, leaveSummary } = attendanceFacts;
  const salaryStructure =
    salaryStructures.length > 0 ? salaryStructures[salaryStructures.length - 1]! : null;

  const calc = calculateEmployeePayroll({
    month,
    year,
    salaryStructure,
    salaryStructures,
    attendance,
    leaveSummary,
    bonuses,
    reimbursements,
    settings: {
      workingDaysCalculation: payrollSettings.settings.workingDaysCalculation,
      lossOfPayDeduction: payrollSettings.settings.leaveIntegration.lossOfPayDeduction,
      halfDayDeduction: payrollSettings.settings.leaveIntegration.halfDayDeduction,
      paidLeaveDeduction: payrollSettings.settings.leaveIntegration.paidLeaveDeduction,
    },
    asOfDate,
    joiningDate: (employee.date_of_joining as string | null) ?? null,
    calendar,
  });

  const bonusTotal = roundCurrency(
    bonuses.reduce((sum, row) => sum + Number(row.amount || 0), 0),
  );
  const claimsTotal = roundCurrency(
    reimbursements.reduce((sum, row) => sum + Number(row.amount || 0), 0),
  );

  return {
    employeeId: employee.id,
    employeeCode: employee.employee_code,
    employeeName: `${employee.first_name} ${employee.last_name}`.trim(),
    departmentName: department?.name ?? null,
    designationTitle: designation?.title ?? null,
    employmentTypeName: employmentType?.name ?? null,
    basicSalary: calc.basicSalary,
    totalAllowances: calc.totalAllowances,
    totalDeductions: calc.totalDeductions,
    grossSalary: calc.grossSalary,
    netSalary: calc.netSalary,
    bonusTotal,
    claimsTotal,
    salaryTotal: roundCurrency(calc.grossSalary - bonusTotal - claimsTotal),
    breakdown: calc.breakdown,
    hasSalaryStructure: Boolean(salaryStructure),
    periodLabel: formatPayrollMonth(month, year),
  };
}

export async function generatePayrollRun(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  input: PayrollRunInput,
): Promise<string> {
  const preview = await buildPayrollPreview(supabase, profile, input);
  const organizationId = profile.employee.organizationId;
  const payrollMonth = preview.payrollMonth;

  const { data: existing } = await supabase
    .schema("hrms")
    .from("payrolls")
    .select("id, payroll_status, is_locked")
    .eq("organization_id", organizationId)
    .eq("payroll_month", payrollMonth)
    .is("deleted_at", null)
    .maybeSingle();

  if (existing?.is_locked) {
    throw new Error("Payroll for this month is locked and cannot be regenerated.");
  }

  if (
    existing &&
    existing.payroll_status !== "draft" &&
    existing.payroll_status !== "processing"
  ) {
    throw new Error(
      "Payroll for the selected period has already been generated. Open Company Payroll to review the existing run.",
    );
  }

  let payrollId = existing?.id;
  const actorId = actorUserId(profile);

  if (!payrollId) {
    const { data: created, error: createError } = await supabase
      .schema("hrms")
      .from("payrolls")
      .insert({
        organization_id: organizationId,
        payroll_month: payrollMonth,
        payroll_status: "draft",
        total_gross: preview.totalGross,
        total_deductions: preview.totalDeductions,
        total_net: preview.totalNet,
        notes: input.notes ?? null,
        created_by: actorId,
        updated_by: actorId,
      })
      .select("id")
      .single();

    if (createError) throw new Error(createError.message);
    payrollId = created.id;
  } else {
    const { error: updateError } = await supabase
      .schema("hrms")
      .from("payrolls")
      .update({
        total_gross: preview.totalGross,
        total_deductions: preview.totalDeductions,
        total_net: preview.totalNet,
        notes: input.notes ?? null,
        payroll_status: "draft",
        updated_by: actorId,
      })
      .eq("id", payrollId);

    if (updateError) throw new Error(updateError.message);

    const { error: deleteItemsError } = await supabase
      .schema("hrms")
      .from("payroll_items")
      .delete()
      .eq("payroll_id", payrollId);

    if (deleteItemsError) {
      throw new Error(
        "Payroll for the selected period has already been generated and cannot be regenerated while payslips exist.",
      );
    }
  }

  const employees = await getActiveEmployees(
    supabase,
    organizationId,
    getMonthDateRange(input.month, input.year).endDate,
  );

  const itemRows = preview.items.map((item) => ({
    payroll_id: payrollId,
    employee_id: item.employeeId,
    salary_structure_id: item.salaryStructureId ?? null,
    ...payrollItemAmountFields({
      basicSalary: item.basicSalary,
      totalAllowances: item.totalAllowances,
      totalDeductions: item.totalDeductions,
      grossSalary: item.grossSalary,
      netSalary: item.netSalary,
      breakdown: item.breakdown,
    }),
    created_by: actorId,
    updated_by: actorId,
  }));

  if (itemRows.length > 0) {
    const { error: itemError } = await supabase.schema("hrms").from("payroll_items").insert(itemRows);
    if (itemError) {
      if (itemError.code === "23505") {
        throw new Error(
          "Payroll for the selected period has already been generated. Open Company Payroll to review the existing run.",
        );
      }
      if (isRowLevelSecurityError(itemError)) {
        throw new Error(
          "Payroll lines could not be saved for this run. Open Company Payroll and try again.",
        );
      }
      throwPayrollItemPersistenceError(itemError);
    }
  }

  const month = input.month;
  const year = input.year;
  const range = getMonthDateRange(month, year);
  const employeeIds = employees.map((employee) => employee.id);

  for (let i = 0; i < employeeIds.length; i += QUERY_IN_CHUNK) {
    const chunk = employeeIds.slice(i, i + QUERY_IN_CHUNK);
    const { error: bonusAttachError } = await supabase
      .schema("hrms")
      .from("employee_bonuses")
      .update({ payroll_id: payrollId, updated_by: actorId })
      .in("employee_id", chunk)
      .eq("bonus_month", payrollMonth)
      .in("bonus_status", ["pending", "approved"])
      .is("payroll_id", null);
    if (bonusAttachError) throw new Error(bonusAttachError.message);

    const { error: claimAttachError } = await supabase
      .schema("hrms")
      .from("employee_reimbursements")
      .update({ payroll_id: payrollId, updated_by: actorId })
      .in("employee_id", chunk)
      .in("reimbursement_status", ["approved"])
      .is("payroll_id", null)
      .gte("expense_date", range.startDate)
      .lte("expense_date", range.endDate);
    if (claimAttachError) throw new Error(claimAttachError.message);
  }

  await persistPayrollHeaderFromValidItems(supabase, profile, {
    id: payrollId,
    payroll_month: payrollMonth,
    payroll_status: "draft",
    is_locked: false,
    total_gross: preview.totalGross,
    total_deductions: preview.totalDeductions,
    total_net: preview.totalNet,
    notes: input.notes ?? null,
  });

  return payrollId;
}

/** Unlocked runs that still follow live salary structure / attendance / leave. */
const RECALCULABLE_PAYROLL_STATUSES = ["draft", "processing", "processed"] as const;

function canRecalculatePayrollRun(payroll: {
  payroll_status: string;
  is_locked?: boolean | null;
}) {
  if (payroll.is_locked) return false;
  return (RECALCULABLE_PAYROLL_STATUSES as readonly string[]).includes(
    payroll.payroll_status,
  );
}

function isImmutablePayrollItem(breakdown: PayrollBreakdown | null | undefined): boolean {
  const status = breakdown?.payrollLifecycle?.itemStatus;
  return status === "sent" || status === "locked";
}

/** Single-pass recalc for one payroll run — replaces per-employee draft refresh on page open. */
async function refreshPayrollRunCalculations(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payrollId: string,
  input: PayrollRunInput,
  payroll: { payroll_status: string; is_locked?: boolean | null },
): Promise<void> {
  const preview = await buildPayrollPreview(supabase, profile, input);
  const actorId = actorUserId(profile);

  // Include soft-deleted rows: unique(payroll_id, employee_id) still blocks inserts.
  const adminForItems = createAdminClient();
  const { data: existingItems, error: itemsError } = await adminForItems
    .schema("hrms")
    .from("payroll_items")
    .select("id, employee_id, breakdown, deleted_at")
    .eq("payroll_id", payrollId);

  if (itemsError) throw new Error(itemsError.message);

  const existingByEmployee = new Map(
    (existingItems ?? []).map((row) => [String(row.employee_id), row]),
  );

  const { error: headerError } = await supabase
    .schema("hrms")
    .from("payrolls")
    .update({
      total_gross: preview.totalGross,
      total_deductions: preview.totalDeductions,
      total_net: preview.totalNet,
      updated_by: actorId,
    })
    .eq("id", payrollId);

  if (headerError) throw new Error(headerError.message);

  for (const item of preview.items) {
    const existing = existingByEmployee.get(item.employeeId);
    const existingBreakdown = existing?.breakdown as PayrollBreakdown | null | undefined;
    // Soft-deleted rows must be restorable even if previously marked sent/locked.
    if (existing && !existing.deleted_at && isImmutablePayrollItem(existingBreakdown)) continue;

    const amounts = payrollItemAmountFields({
      basicSalary: item.basicSalary,
      totalAllowances: item.totalAllowances,
      totalDeductions: item.totalDeductions,
      grossSalary: item.grossSalary,
      netSalary: item.netSalary,
      breakdown: item.breakdown,
    });
    const merged = applyPreservedHrAdjustmentsToItem(amounts, existingBreakdown);

    if (existing) {
      const { error: updateError } = await adminForItems
        .schema("hrms")
        .from("payroll_items")
        .update({
          salary_structure_id: item.salaryStructureId ?? null,
          basic_salary: amounts.basic_salary,
          total_deductions: amounts.total_deductions,
          gross_salary: amounts.gross_salary,
          net_salary: amounts.net_salary,
          total_allowances: merged.total_allowances,
          breakdown: merged.breakdown,
          deleted_at: null,
          updated_by: actorId,
        })
        .eq("id", existing.id);
      if (updateError && !isRowLevelSecurityError(updateError)) {
        throwPayrollItemPersistenceError(updateError);
      }
      continue;
    }

    // Always include eligible employees — missing salary shows as zero/config state.
    const { error: insertError } = await adminForItems.schema("hrms").from("payroll_items").insert({
      payroll_id: payrollId,
      employee_id: item.employeeId,
      salary_structure_id: item.salaryStructureId ?? null,
      ...amounts,
      created_by: actorId,
      updated_by: actorId,
    });
    if (insertError && insertError.code !== "23505" && !isRowLevelSecurityError(insertError)) {
      throwPayrollItemPersistenceError(insertError);
    }
  }

  await persistPayrollHeaderFromValidItems(supabase, profile, {
    id: payrollId,
    payroll_month: preview.payrollMonth,
    payroll_status: payroll.payroll_status,
    is_locked: payroll.is_locked ?? false,
    total_gross: preview.totalGross,
    total_deductions: preview.totalDeductions,
    total_net: preview.totalNet,
    notes: null,
  });
}

export async function ensureCompanyPayrollRun(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  input: PayrollRunInput,
): Promise<string> {
  const { month, year } = input;
  const organizationId = profile.employee.organizationId;
  const payrollMonth = getPayrollMonthDate(month, year);

  const { data: existing, error } = await supabase
    .schema("hrms")
    .from("payrolls")
    .select("id, payroll_status, is_locked")
    .eq("organization_id", organizationId)
    .eq("payroll_month", payrollMonth)
    .is("deleted_at", null)
    .maybeSingle();

  if (error) throw new Error(error.message);

  if (!existing) {
    return generatePayrollRun(supabase, profile, input);
  }

  if (canRecalculatePayrollRun(existing)) {
    await refreshPayrollRunCalculations(supabase, profile, existing.id, input, existing);
  }

  // Always pull in newly eligible employees (e.g. IT Team) for unlocked runs,
  // even when full recalculation is skipped or an insert was previously missed.
  if (!existing.is_locked) {
    await syncActiveEmployeesIntoPayrollRun(supabase, profile, existing.id);
  }

  return existing.id;
}

export async function processPayrollRun(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payrollId: string,
): Promise<void> {
  const { data: payroll, error } = await supabase
    .schema("hrms")
    .from("payrolls")
    .select(
      "id, payroll_status, is_locked, organization_id, payroll_month, total_gross, total_deductions, total_net, notes",
    )
    .eq("id", payrollId)
    .is("deleted_at", null)
    .single();

  if (error || !payroll) throw new Error("Payroll run not found.");
  if (payroll.is_locked) throw new Error("Payroll is locked.");
  if (payroll.organization_id !== profile.employee.organizationId) {
    throw new Error("Unauthorized payroll access.");
  }

  await detachInactiveWorkforceFromPayrollRun(profile, payroll);
  await persistPayrollHeaderFromValidItems(supabase, profile, payroll);
  await assertPayrollIntegrityForFinalize(supabase, payrollId);

  const { error: updateError } = await supabase
    .schema("hrms")
    .from("payrolls")
    .update({
      payroll_status: "processed",
      processed_at: new Date().toISOString(),
      processed_by: actorUserId(profile),
      updated_by: actorUserId(profile),
    })
    .eq("id", payrollId);

  if (updateError) throw new Error(updateError.message);

  // Cron/system actors have no employee row; skip multi-level approvals (auto-finalize locks next).
  if (actorUserId(profile) && profile.employee.id) {
    await initializePayrollApprovals(supabase, profile, payrollId);
  }
  emitHrmsWebhook(profile.employee.organizationId, "payroll.processed", {
    id: payrollId,
  });

  await generatePayslips(supabase, profile, payrollId);
}

async function initializePayrollApprovals(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payrollId: string,
) {
  const organizationId = profile.employee.organizationId;

  const { data: hrApprovers } = await supabase
    .schema("hrms")
    .from("user_roles")
    .select("employee_id, roles!inner (code)")
    .eq("organization_id", organizationId)
    .in("roles.code", ["hr_admin", "super_admin"]);

  const approverIds = [
    ...new Set(
      (hrApprovers ?? [])
        .map((row) => row.employee_id)
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const levels = [1, 2, 3];
  for (const level of levels) {
    const approverEmployeeId =
      approverIds[level - 1] ?? profile.employee.id;

    const { error } = await supabase.schema("hrms").from("payroll_approvals").upsert(
      {
        payroll_id: payrollId,
        approver_employee_id: approverEmployeeId,
        approval_level: level,
        approval_status: level === 1 ? "pending" : "pending",
        created_by: profile.userId,
        updated_by: profile.userId,
      },
      { onConflict: "payroll_id,approval_level" },
    );

    if (error) throw new Error(error.message);
  }
}

export async function approvePayrollStep(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payrollId: string,
  comments?: string,
): Promise<void> {
  const { data: payroll, error } = await supabase
    .schema("hrms")
    .from("payrolls")
    .select(
      "id, payroll_status, is_locked, organization_id, payroll_month, total_gross, total_deductions, total_net, notes",
    )
    .eq("id", payrollId)
    .is("deleted_at", null)
    .single();

  if (error || !payroll) throw new Error("Payroll run not found.");
  if (payroll.is_locked) throw new Error("Payroll is already locked.");

  const { data: approvals, error: approvalsError } = await supabase
    .schema("hrms")
    .from("payroll_approvals")
    .select("id, approval_level, approval_status")
    .eq("payroll_id", payrollId)
    .is("deleted_at", null)
    .order("approval_level", { ascending: true });

  if (approvalsError) throw new Error(approvalsError.message);

  const pending = (approvals ?? []).find((a) => a.approval_status === "pending");
  if (!pending) throw new Error("No pending approval step.");

  const { error: approveError } = await supabase
    .schema("hrms")
    .from("payroll_approvals")
    .update({
      approval_status: "approved",
      comments: comments ?? null,
      acted_at: new Date().toISOString(),
      approver_employee_id: profile.employee.id,
      updated_by: profile.userId,
    })
    .eq("id", pending.id);

  if (approveError) throw new Error(approveError.message);

  const remaining = (approvals ?? []).filter(
    (a) => a.id !== pending.id && a.approval_status === "pending",
  );

  if (remaining.length === 0) {
    await persistPayrollHeaderFromValidItems(supabase, profile, payroll);
    await assertPayrollIntegrityForFinalize(supabase, payrollId);
    await supabase
      .schema("hrms")
      .from("payrolls")
      .update({
        payroll_status: "approved",
        approved_at: new Date().toISOString(),
        approved_by: profile.userId,
        is_locked: true,
        updated_by: profile.userId,
      })
      .eq("id", payrollId);

    await generatePayslips(supabase, profile, payrollId);
  }
}

export async function rejectPayrollRun(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payrollId: string,
  comments: string,
): Promise<void> {
  const { data: pending } = await supabase
    .schema("hrms")
    .from("payroll_approvals")
    .select("id")
    .eq("payroll_id", payrollId)
    .eq("approval_status", "pending")
    .order("approval_level", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (pending) {
    await supabase
      .schema("hrms")
      .from("payroll_approvals")
      .update({
        approval_status: "rejected",
        comments,
        acted_at: new Date().toISOString(),
        approver_employee_id: profile.employee.id,
        updated_by: profile.userId,
      })
      .eq("id", pending.id);
  }

  const { error } = await supabase
    .schema("hrms")
    .from("payrolls")
    .update({
      payroll_status: "cancelled",
      updated_by: profile.userId,
    })
    .eq("id", payrollId);

  if (error) throw new Error(error.message);
}

export async function markPayrollPaid(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payrollId: string,
): Promise<void> {
  const { error } = await supabase
    .schema("hrms")
    .from("payrolls")
    .update({
      payroll_status: "paid",
      updated_by: profile.userId,
    })
    .eq("id", payrollId)
    .eq("payroll_status", "approved");

  if (error) throw new Error(error.message);

  await supabase
    .schema("hrms")
    .from("employee_bonuses")
    .update({ bonus_status: "paid", updated_by: profile.userId })
    .eq("payroll_id", payrollId);

  await supabase
    .schema("hrms")
    .from("employee_reimbursements")
    .update({ reimbursement_status: "paid", updated_by: profile.userId })
    .eq("payroll_id", payrollId)
    .eq("reimbursement_status", "approved");
}

export async function generatePayslips(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payrollId: string,
): Promise<void> {
  const { data: payroll } = await supabase
    .schema("hrms")
    .from("payrolls")
    .select("payroll_month, payroll_status, is_locked")
    .eq("id", payrollId)
    .single();

  if (!payroll) throw new Error("Payroll not found.");

  const payrollSettings = await getPayrollSettings(
    supabase,
    profile.employee.organizationId,
  );
  const schedule = computePayslipSchedule(payroll.payroll_month, {
    salaryCreditDay: payrollSettings.settings.salaryCreditDate,
    publishDay: payrollSettings.settings.payslipAvailableDay,
  });

  const { data: items, error } = await supabase
    .schema("hrms")
    .from("payroll_items")
    .select(
      `
        id,
        employee_id,
        employees (
          id,
          employee_code,
          first_name,
          last_name,
          email,
          date_of_joining,
          app_hidden_at,
          deleted_at,
          employment_status,
          designations:designation_id (title)
        )
      `,
    )
    .eq("payroll_id", payrollId)
    .is("deleted_at", null);

  if (error) throw new Error(error.message);

  const periodEnd = getMonthDateRange(
    new Date(`${String(payroll.payroll_month).slice(0, 10)}T00:00:00.000Z`).getUTCMonth() + 1,
    new Date(`${String(payroll.payroll_month).slice(0, 10)}T00:00:00.000Z`).getUTCFullYear(),
  ).endDate;
  const seenEmails = new Set<string>();
  const seenIds = new Set<string>();

  for (const item of items ?? []) {
    const employee = payrollEmployeeFromJoin(
      unwrapRelation(
        item.employees as
          | Parameters<typeof payrollEmployeeFromJoin>[0]
          | Parameters<typeof payrollEmployeeFromJoin>[0][]
          | null,
      ),
    );
    if (
      payrollRunIncludesOnlyActiveWorkforce({
        payrollStatus: String(payroll.payroll_status ?? ""),
        isLocked: payroll.is_locked,
        payrollMonth: String(payroll.payroll_month),
      })
        ? !isActiveWorkforcePayrollEmployee(employee, periodEnd)
        : !isPayrollEligibleEmployee(employee, periodEnd)
    ) {
      continue;
    }
    if (seenIds.has(item.employee_id)) continue;
    const email = String(employee?.email ?? "").trim().toLowerCase();
    if (email) {
      if (seenEmails.has(email)) continue;
      seenEmails.add(email);
    }
    seenIds.add(item.employee_id);

    const payslipNumber = officialPayslipNumber(
      employee?.employee_code,
      payroll.payroll_month,
    );
    if (!payslipNumber) continue;

    const { data: existing } = await supabase
      .schema("hrms")
      .from("payslips")
      .select("id")
      .eq("payroll_item_id", item.id)
      .maybeSingle();

    if (existing) {
      await persistOfficialPayslipNumber(existing.id, payslipNumber);
      continue;
    }

    const actorId = actorUserId(profile);
    const { error: insertError } = await supabase.schema("hrms").from("payslips").insert({
      payroll_id: payrollId,
      payroll_item_id: item.id,
      employee_id: item.employee_id,
      payslip_number: payslipNumber,
      salary_credit_date: schedule.salaryCreditDate,
      published_at: null,
      payroll_generated_at: new Date().toISOString(),
      payment_mode: "Bank Transfer",
      payslip_version: PAYSLIP_VERSION,
      created_by: actorId,
      updated_by: actorId,
    });

    if (insertError) {
      const duplicate =
        insertError.code === "23505" ||
        insertError.message.toLowerCase().includes("duplicate");
      if (duplicate) continue;
      throw new Error(insertError.message);
    }
  }
}

export async function emailPayslip(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payslipId: string,
  appOrigin: string,
): Promise<void> {
  const payslip = await getPayslipById(supabase, profile, payslipId, {
    bypassAccessCheck: true,
  });
  if (!payslip) throw new PayslipEmailError("Payslip not found.");

  if (!payslip.canEmployeeAccess) {
    const isOwnPayslip = payslip.employee.id === profile.employee.id;
    if (isOwnPayslip || !canAccessPayslipDuringReview(profile.permissionCodes)) {
      throw new PayslipEmailError("Payslip is not yet published to employees.");
    }
  }

  if (!payslip.storagePath) {
    await storePayslipPdf(supabase, payslip, profile.employee.organizationId, {
      actorUserId: profile.userId,
    });
  } else {
    try {
      await upsertPayslipEmployeeDocument({
        organizationId: profile.employee.organizationId,
        payslip,
        storagePath: payslip.storagePath,
        actorUserId: profile.userId,
      });
    } catch (error) {
      console.error("[payroll] payslip → employee Documents mirror failed", {
        payslipId: payslip.id,
        message: error instanceof Error ? error.message : "unknown",
      });
    }
  }

  const emailResult = await sendPayslipReadyEmail(payslip, appOrigin);
  if (!emailResult.delivered) {
    throw new PayslipEmailError(
      emailResult.skipped
        ? "Email delivery is not configured yet. Contact your administrator."
        : "The payslip email could not be delivered. Please try again.",
    );
  }

  // The email has already been delivered at this point, so bookkeeping failures must
  // not be reported back as a failed send. Log them and let the caller report success.
  const monthLabel = formatPayrollMonthLabel(payslip.payrollMonth);
  try {
    await notifyEmployee(supabase, {
      organizationId: profile.employee.organizationId,
      employeeId: payslip.employee.id,
      title: "Payslip available",
      message: `Your payslip for ${monthLabel} (${payslip.payslipNumber}) is ready to view.`,
      notificationType: "payslip_available",
      module: "payroll",
      priority: "medium",
      actionUrl: PAYROLL_ROUTES.payslipDetail(payslipId),
      sourceEventKey: `payslip_available:${payslipId}`,
      templateKey: "payslip_available",
      templateVariables: { month: monthLabel, payslipNumber: payslip.payslipNumber },
      createdBy: profile.userId,
    });

    await supabase
      .schema("hrms")
      .from("payslips")
      .update({ email_sent_at: new Date().toISOString() })
      .eq("id", payslipId);
  } catch (error) {
    console.error("[payroll] payslip email sent but bookkeeping failed", {
      payslipId,
      name: error instanceof Error ? error.name : "unknown",
      message: error instanceof Error ? error.message : "unknown",
    });
  }
}

export async function archivePayslip(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payslipId: string,
): Promise<void> {
  const { error } = await supabase
    .schema("hrms")
    .from("payslips")
    .update({
      archived_at: new Date().toISOString(),
      status: "archived",
      updated_by: profile.userId,
    })
    .eq("id", payslipId)
    .is("deleted_at", null);

  if (error) throw new Error(error.message);
}

const MANUAL_HR_EARNING_CODES = new Set(["hr_bonus", "hr_incentive", "hr_reimbursement"]);

/**
 * Sync manual HR bonus/incentive/reimbursement lines.
 * When `replaceAllReimbursements` is true (HR explicitly saved reimbursement,
 * including 0), strip claim reimbursement lines too so 0 stays 0 after reload.
 */
function syncManualHrEarningLines(
  earnings: PayrollBreakdownLine[] | undefined,
  bonus: number,
  incentive: number,
  reimbursement: number,
  options?: { replaceAllReimbursements?: boolean },
): PayrollBreakdownLine[] {
  const base = (earnings ?? []).filter((line) => {
    if (MANUAL_HR_EARNING_CODES.has(line.code)) return false;
    if (options?.replaceAllReimbursements && isReimbursementEarningLine(line)) return false;
    return true;
  });
  const next = [...base];
  if (bonus > 0) {
    next.push({
      code: "hr_bonus",
      label: "Bonus (HR adjustment)",
      amount: bonus,
      type: "earning",
    });
  }
  if (incentive > 0) {
    next.push({
      code: "hr_incentive",
      label: "Incentive",
      amount: incentive,
      type: "earning",
    });
  }
  if (reimbursement > 0) {
    next.push({
      code: "hr_reimbursement",
      label: "Reimbursement (HR adjustment)",
      amount: reimbursement,
      type: "earning",
    });
  }
  return next;
}

/** Re-apply saved manual HR bonus/incentive/reimbursement after attendance recalc. */
function applyPreservedHrAdjustmentsToItem(
  amounts: {
    basic_salary: number;
    total_allowances: number;
    total_deductions: number;
    gross_salary: number;
    net_salary: number;
    breakdown: PayrollBreakdown;
  },
  existingBreakdown: PayrollBreakdown | null | undefined,
): {
  total_allowances: number;
  breakdown: PayrollBreakdown;
} {
  const adj = existingBreakdown?.hrAdjustments;
  const lifecycle =
    existingBreakdown?.payrollLifecycle ?? amounts.breakdown.payrollLifecycle;

  if (!adj) {
    return {
      total_allowances: amounts.total_allowances,
      breakdown: {
        ...amounts.breakdown,
        // Keep Excel-authoritative stamps across attendance refresh.
        excel: existingBreakdown?.excel ?? amounts.breakdown.excel,
        payrollLifecycle: lifecycle,
      },
    };
  }

  const bonus = roundCurrency(Math.max(0, adj.bonus ?? 0));
  const incentive = roundCurrency(Math.max(0, adj.incentive ?? 0));
  const hrReimbursementExplicit = hasExplicitHrReimbursementAdjustment({
    ...amounts.breakdown,
    hrAdjustments: adj,
  });
  const reimbursements = roundCurrency(Math.max(0, Number(adj.reimbursements ?? 0)));

  const calcEmbeddedReimb = roundCurrency(
    (amounts.breakdown.earnings ?? [])
      .filter((line) => isReimbursementEarningLine(line))
      .reduce((sum, line) => sum + Number(line.amount || 0), 0),
  );
  const claimReimbursement = roundCurrency(
    (amounts.breakdown.earnings ?? [])
      .filter((line) => isReimbursementEarningLine(line) && !MANUAL_HR_EARNING_CODES.has(line.code))
      .reduce((sum, line) => sum + Number(line.amount || 0), 0),
  );

  // Strip whatever reimbursement is already in the calculated allowances, then
  // re-add either HR override (including 0) or claim + HR portions.
  const structuralAllowances = roundCurrency(
    Math.max(0, amounts.total_allowances - calcEmbeddedReimb),
  );
  const nextTotalAllowances = hrReimbursementExplicit
    ? roundCurrency(structuralAllowances + reimbursements)
    : roundCurrency(structuralAllowances + claimReimbursement + reimbursements);

  const preservedExcel = existingBreakdown?.excel ?? amounts.breakdown.excel;
  const nextExcel = hrReimbursementExplicit
    ? { ...(preservedExcel ?? {}), reimbursement: reimbursements, finalPayout: preservedExcel?.finalPayout }
    : preservedExcel;

  return {
    total_allowances: nextTotalAllowances,
    breakdown: {
      ...amounts.breakdown,
      earnings: syncManualHrEarningLines(
        amounts.breakdown.earnings,
        bonus,
        incentive,
        reimbursements,
        { replaceAllReimbursements: hrReimbursementExplicit },
      ),
      hrAdjustments: adj,
      excel: nextExcel,
      payrollLifecycle: lifecycle,
    },
  };
}

export async function updatePayrollItemAdjustments(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  input: {
    payrollItemId: string;
    additionalEarnings: number;
    bonus: number;
    incentive: number;
    reimbursements: number;
    additionalDeductions: number;
    tdsOverride?: number | null;
    otherDeductionsOverride?: number | null;
    lopDaysOverride?: number | null;
    confirmReopen?: boolean;
  },
): Promise<void> {
  const { data: item, error } = await supabase
    .schema("hrms")
    .from("payroll_items")
    .select(
      `
        id,
        employee_id,
        net_salary,
        total_allowances,
        breakdown,
        payrolls!inner (id, organization_id, is_locked, payroll_status, payroll_month, total_gross, total_deductions, total_net, notes),
        payslips (id, email_sent_at, published_at)
      `,
    )
    .eq("id", input.payrollItemId)
    .is("deleted_at", null)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!item) throw new Error("Payroll line not found.");

  const payroll = unwrapRelation(
    item.payrolls as
      | {
          id: string;
          organization_id: string;
          is_locked: boolean;
          payroll_status: string;
          payroll_month: string;
        }
      | {
          id: string;
          organization_id: string;
          is_locked: boolean;
          payroll_status: string;
          payroll_month: string;
        }[]
      | null,
  );
  if (!payroll || payroll.organization_id !== profile.employee.organizationId) {
    throw new Error("Payroll line not found.");
  }
  if (payroll.is_locked) {
    throw new Error("This payroll period is locked. Reopen it before editing.");
  }

  const payslip = unwrapRelation(
    item.payslips as
      | { id: string; email_sent_at: string | null; published_at?: string | null }
      | { id: string; email_sent_at: string | null; published_at?: string | null }[]
      | null,
  );
  if ((payslip?.email_sent_at || payslip?.published_at) && !input.confirmReopen) {
    throw new Error(
      "This payslip was already sent. Confirm reopen to update payroll before sending again.",
    );
  }

  const existingBreakdown = (item.breakdown as PayrollBreakdown) ?? {
    earnings: [],
    deductions: [],
    attendance: {
      workingDays: 0,
      presentDays: 0,
      absentDays: 0,
      lopDays: 0,
      leaveLopDays: 0,
      overtimeHours: 0,
    },
  };

  const bonus = roundCurrency(Math.max(0, input.bonus));
  const incentive = roundCurrency(Math.max(0, input.incentive));
  // `0` is a valid explicit reimbursement — persist exactly as entered.
  const reimbursements = roundCurrency(Math.max(0, Number(input.reimbursements) || 0));
  const previousAllowances = roundCurrency(Number(item.total_allowances ?? 0));
  const previousReimbursement = resolvePayrollReimbursement(existingBreakdown, previousAllowances);
  const structuralAllowances = roundCurrency(
    Math.max(0, previousAllowances - previousReimbursement),
  );
  const nextTotalAllowances = roundCurrency(structuralAllowances + reimbursements);

  const nextExcel = existingBreakdown.excel
    ? { ...existingBreakdown.excel, reimbursement: reimbursements }
    : { reimbursement: reimbursements };

  const nextBreakdown: PayrollBreakdown = {
    ...existingBreakdown,
    earnings: syncManualHrEarningLines(
      existingBreakdown.earnings,
      bonus,
      incentive,
      reimbursements,
      { replaceAllReimbursements: true },
    ),
    excel: nextExcel,
    hrAdjustments: {
      ...existingBreakdown.hrAdjustments,
      bonus,
      incentive,
      reimbursements,
      additionalEarnings: 0,
      additionalDeductions: 0,
      tdsOverride: null,
      otherDeductionsOverride: null,
      lopDaysOverride: null,
      itemStatus: "reviewed",
    },
    payrollLifecycle: {
      itemStatus: "reviewed",
      sentAt: existingBreakdown.payrollLifecycle?.sentAt ?? null,
    },
  };

  const { error: updateError } = await supabase
    .schema("hrms")
    .from("payroll_items")
    .update({
      breakdown: nextBreakdown,
      total_allowances: nextTotalAllowances,
      updated_by: actorUserId(profile),
    })
    .eq("id", input.payrollItemId);

  if (updateError) throwPayrollItemPersistenceError(updateError);

  if (input.confirmReopen && payslip?.id) {
    await supabase
      .schema("hrms")
      .from("payslips")
      .update({
        published_at: null,
        email_sent_at: null,
        updated_by: actorUserId(profile),
      })
      .eq("id", payslip.id);
  }

  await supabase
    .schema("hrms")
    .from("payrolls")
    .update({
      payroll_status: payroll.payroll_status === "draft" ? "processed" : payroll.payroll_status,
      updated_by: actorUserId(profile),
    })
    .eq("id", payroll.id);

  await persistPayrollHeaderFromValidItems(supabase, profile, {
    ...payroll,
    payroll_status: payroll.payroll_status === "draft" ? "processed" : payroll.payroll_status,
  });
}

async function findPayslipIdForPayrollItem(
  payrollItemId: string,
  options?: { restoreIfSoftDeleted?: boolean; actorId?: string | null },
): Promise<string | null> {
  // Service role: RLS hides soft-deleted payslips while UNIQUE still blocks inserts.
  const admin = createAdminClient();
  const { data, error } = await admin
    .schema("hrms")
    .from("payslips")
    .select("id, deleted_at")
    .eq("payroll_item_id", payrollItemId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data?.id) return null;

  if (data.deleted_at) {
    if (!options?.restoreIfSoftDeleted) return null;
    const { error: restoreError } = await admin
      .schema("hrms")
      .from("payslips")
      .update({
        deleted_at: null,
        is_current: true,
        archived_at: null,
        updated_by: options.actorId ?? null,
      })
      .eq("id", data.id);
    if (restoreError) throw new Error(restoreError.message);
  }

  return data.id;
}

async function restorePayslipRow(
  payslipId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const admin = createAdminClient();
  const { error } = await admin
    .schema("hrms")
    .from("payslips")
    .update(patch)
    .eq("id", payslipId);
  if (error) throw new Error(error.message);
}

async function findPayslipIdForEmployeePayroll(
  employeeId: string,
  payrollId: string,
  options?: {
    restoreIfSoftDeleted?: boolean;
    actorId?: string | null;
    payrollItemId?: string;
  },
): Promise<string | null> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .schema("hrms")
    .from("payslips")
    .select("id, deleted_at, payroll_item_id, payroll_id, employee_id")
    .eq("employee_id", employeeId)
    .eq("payroll_id", payrollId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data?.id) return null;

  const needsRestore = Boolean(data.deleted_at && options?.restoreIfSoftDeleted);
  const needsRelink = Boolean(
    options?.payrollItemId && data.payroll_item_id !== options.payrollItemId,
  );

  if (needsRestore || needsRelink) {
    await restorePayslipRow(data.id, {
      updated_by: options?.actorId ?? null,
      ...(needsRestore
        ? { deleted_at: null, is_current: true, archived_at: null }
        : {}),
      ...(needsRelink
        ? {
            payroll_item_id: options!.payrollItemId,
            payroll_id: payrollId,
          }
        : {}),
    });
  }

  if (data.deleted_at && !options?.restoreIfSoftDeleted) return null;
  return data.id;
}

async function findPayslipIdByNumberForEmployee(
  payslipNumber: string,
  employeeId: string,
  payrollId: string,
  options?: { restoreIfSoftDeleted?: boolean; actorId?: string | null; payrollItemId?: string },
): Promise<string | null> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .schema("hrms")
    .from("payslips")
    .select("id, deleted_at, payroll_id, payroll_item_id, employee_id")
    .eq("payslip_number", payslipNumber)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data?.id) return null;

  // Number belongs to a different employee — caller must mint a new number.
  if (data.employee_id !== employeeId) return null;

  const needsRestore = Boolean(data.deleted_at && options?.restoreIfSoftDeleted);
  const needsRelink = Boolean(
    options?.payrollItemId &&
      (data.payroll_item_id !== options.payrollItemId || data.payroll_id !== payrollId),
  );

  if (needsRestore || needsRelink) {
    await restorePayslipRow(data.id, {
      updated_by: options?.actorId ?? null,
      ...(needsRestore
        ? { deleted_at: null, is_current: true, archived_at: null }
        : {}),
      ...(needsRelink
        ? {
            payroll_item_id: options!.payrollItemId,
            payroll_id: payrollId,
            employee_id: employeeId,
          }
        : {}),
    });
  }

  if (data.deleted_at && !options?.restoreIfSoftDeleted) return null;
  return data.id;
}

async function recoverPayslipIdForPayrollItem(input: {
  payrollItemId: string;
  employeeId: string;
  payrollId: string;
  payslipNumber: string;
  actorId: string | null;
}): Promise<string | null> {
  return (
    (await findPayslipIdForPayrollItem(input.payrollItemId, {
      restoreIfSoftDeleted: true,
      actorId: input.actorId,
    })) ??
    (await findPayslipIdForEmployeePayroll(input.employeeId, input.payrollId, {
      restoreIfSoftDeleted: true,
      actorId: input.actorId,
      payrollItemId: input.payrollItemId,
    })) ??
    (await findPayslipIdByNumberForEmployee(
      input.payslipNumber,
      input.employeeId,
      input.payrollId,
      {
        restoreIfSoftDeleted: true,
        actorId: input.actorId,
        payrollItemId: input.payrollItemId,
      },
    ))
  );
}

export async function ensureUnpublishedPayslipForPayrollItem(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payrollItemId: string,
): Promise<string> {
  const { data: item, error } = await supabase
    .schema("hrms")
    .from("payroll_items")
    .select(
      `
        id,
        employee_id,
        payrolls!inner (id, organization_id, payroll_month),
        employees (employee_code)
      `,
    )
    .eq("id", payrollItemId)
    .is("deleted_at", null)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!item) throw new Error("Payroll line not found.");

  const payroll = unwrapRelation(
    item.payrolls as
      | { id: string; organization_id: string; payroll_month: string }
      | { id: string; organization_id: string; payroll_month: string }[]
      | null,
  );
  if (!payroll || payroll.organization_id !== profile.employee.organizationId) {
    throw new Error("Payroll line not found.");
  }

  const actorId = actorUserId(profile);
  const employee = unwrapRelation(
    item.employees as { employee_code: string } | { employee_code: string }[] | null,
  );
  const payslipNumber = officialPayslipNumber(
    employee?.employee_code,
    payroll.payroll_month,
  );
  if (!payslipNumber) {
    throw new Error("Employee code is required to create a payslip.");
  }

  const recovered = await recoverPayslipIdForPayrollItem({
    payrollItemId: item.id,
    employeeId: item.employee_id as string,
    payrollId: payroll.id,
    payslipNumber,
    actorId,
  });
  if (recovered) {
    await persistOfficialPayslipNumber(recovered, payslipNumber);
    return recovered;
  }

  const nowIso = new Date().toISOString();
  const payrollSettings = await getPayrollSettings(supabase, profile.employee.organizationId);
  const schedule = computePayslipSchedule(payroll.payroll_month, {
    salaryCreditDay: payrollSettings.settings.salaryCreditDate,
    publishDay: payrollSettings.settings.payslipAvailableDay,
  });
  const admin = createAdminClient();
  const attemptInsert = async (number: string) =>
    admin
      .schema("hrms")
      .from("payslips")
      .insert({
        payroll_id: payroll.id,
        payroll_item_id: item.id,
        employee_id: item.employee_id,
        payslip_number: number,
        salary_credit_date: schedule.salaryCreditDate,
        published_at: null,
        payroll_generated_at: nowIso,
        payment_mode: "Bank Transfer",
        payslip_version: PAYSLIP_VERSION,
        created_by: actorId,
        updated_by: actorId,
      })
      .select("id")
      .single();

  const { data: created, error: insertError } = await attemptInsert(payslipNumber);

  if (insertError) {
    const isDuplicate =
      insertError.code === "23505" ||
      /duplicate key|unique constraint/i.test(insertError.message);
    if (isDuplicate) {
      const again = await recoverPayslipIdForPayrollItem({
        payrollItemId: item.id,
        employeeId: item.employee_id as string,
        payrollId: payroll.id,
        payslipNumber,
        actorId,
      });
      if (again) {
        await persistOfficialPayslipNumber(again, payslipNumber);
        return again;
      }
      throw new Error(insertError.message);
    } else {
      throw new Error(insertError.message);
    }
  }

  if (!created?.id) {
    throw new Error("Payslip could not be created.");
  }
  return created.id;
}

async function archiveDuplicateEmployeePayslipsForMonth(
  supabase: AuthSupabaseClient,
  employeeId: string,
  payrollMonth: string,
  keepPayslipId: string,
  actorId: string | null,
) {
  const monthKey = payrollMonth.slice(0, 7);
  const { data: siblings, error } = await supabase
    .schema("hrms")
    .from("payslips")
    .select("id, payrolls!inner (payroll_month)")
    .eq("employee_id", employeeId)
    .eq("is_current", true)
    .is("archived_at", null)
    .is("deleted_at", null)
    .neq("id", keepPayslipId);

  if (error || !siblings?.length) return;

  const duplicateIds = siblings
    .filter((row) => {
      const payroll = unwrapRelation(
        row.payrolls as { payroll_month: string } | { payroll_month: string }[] | null,
      );
      return payroll?.payroll_month?.slice(0, 7) === monthKey;
    })
    .map((row) => row.id);

  if (duplicateIds.length === 0) return;

  await supabase
    .schema("hrms")
    .from("payslips")
    .update({
      is_current: false,
      archived_at: new Date().toISOString(),
      updated_by: actorId,
    })
    .in("id", duplicateIds);
}

export async function releaseEmployeePayslip(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payrollItemId: string,
  appOrigin: string,
): Promise<{ emailed: boolean }> {
  const { data: item, error } = await supabase
    .schema("hrms")
    .from("payroll_items")
    .select(
      `
        id,
        employee_id,
        breakdown,
        payroll_id,
        payrolls!inner (id, organization_id, payroll_month, payroll_status, is_locked),
        employees (employee_code)
      `,
    )
    .eq("id", payrollItemId)
    .is("deleted_at", null)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!item) throw new Error("Payroll line not found.");

  const payroll = unwrapRelation(
    item.payrolls as
      | { id: string; organization_id: string; payroll_month: string; payroll_status: PayrollStatus; is_locked: boolean }
      | { id: string; organization_id: string; payroll_month: string; payroll_status: PayrollStatus; is_locked: boolean }[]
      | null,
  );
  if (!payroll || payroll.organization_id !== profile.employee.organizationId) {
    throw new Error("Payroll line not found.");
  }
  if (!payroll.is_locked || !["approved", "paid"].includes(payroll.payroll_status)) {
    throw new Error("Finalize and lock payroll before releasing employee payslips.");
  }

  const actorId = actorUserId(profile);
  const admin = createAdminClient();
  const { data: existingPayslipRow, error: existingPayslipError } = await admin
    .schema("hrms")
    .from("payslips")
    .select("id, email_sent_at, published_at, payslip_number, deleted_at")
    .eq("payroll_item_id", item.id)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (existingPayslipError) throw new Error(existingPayslipError.message);

  if (existingPayslipRow?.email_sent_at && !existingPayslipRow.deleted_at) {
    throw new Error("Payslip already sent for this employee and period.");
  }

  const employee = unwrapRelation(
    item.employees as { employee_code: string } | { employee_code: string }[] | null,
  );
  const nowIso = new Date().toISOString();
  const payrollSettings = await getPayrollSettings(supabase, profile.employee.organizationId);
  const schedule = computePayslipSchedule(payroll.payroll_month, {
    salaryCreditDay: payrollSettings.settings.salaryCreditDate,
    publishDay: payrollSettings.settings.payslipAvailableDay,
  });
  if (!isPayslipPublishedToEmployee(schedule.publishedAt)) {
    const releaseDate = new Intl.DateTimeFormat("en-IN", {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: PAYROLL_BUSINESS_TIMEZONE,
    }).format(new Date(schedule.publishedAt));
    throw new Error(`Payslips can be released on or after ${releaseDate}.`);
  }
  let payslipId = existingPayslipRow?.id ?? null;
  let payslipNumber = String(existingPayslipRow?.payslip_number ?? "");

  if (!payslipId) {
    const officialNumber = officialPayslipNumber(
      employee?.employee_code,
      payroll.payroll_month,
    );
    if (!officialNumber) {
      throw new Error("Employee code is required to create a payslip.");
    }
    payslipNumber = officialNumber;
    const byNumber = await findPayslipIdByNumberForEmployee(
      payslipNumber,
      item.employee_id as string,
      payroll.id,
      {
        restoreIfSoftDeleted: true,
        actorId,
        payrollItemId: item.id,
      },
    );
    if (byNumber) {
      payslipId = byNumber;
      const { data: recoveredRow } = await admin
        .schema("hrms")
        .from("payslips")
        .select("payslip_number, email_sent_at")
        .eq("id", byNumber)
        .maybeSingle();
      if (recoveredRow?.email_sent_at) {
        throw new Error("Payslip already sent for this employee and period.");
      }
      await admin
        .schema("hrms")
        .from("payslips")
        .update({
          published_at: nowIso,
          email_sent_at: nowIso,
          salary_credit_date: schedule.salaryCreditDate,
          deleted_at: null,
          updated_by: actorId,
        })
        .eq("id", payslipId);
    } else {
      const { data: created, error: insertError } = await admin
        .schema("hrms")
        .from("payslips")
        .insert({
          payroll_id: payroll.id,
          payroll_item_id: item.id,
          employee_id: item.employee_id,
          payslip_number: payslipNumber,
          salary_credit_date: schedule.salaryCreditDate,
          published_at: nowIso,
          email_sent_at: nowIso,
          payroll_generated_at: nowIso,
          payment_mode: "Bank Transfer",
          payslip_version: PAYSLIP_VERSION,
          created_by: actorId,
          updated_by: actorId,
        })
        .select("id")
        .single();
      if (insertError) {
        const isDuplicate =
          insertError.code === "23505" ||
          /duplicate key|unique constraint/i.test(insertError.message);
        if (isDuplicate) {
          const recovered =
            (await findPayslipIdForPayrollItem(item.id, {
              restoreIfSoftDeleted: true,
              actorId,
            })) ??
            (await findPayslipIdByNumberForEmployee(
              payslipNumber,
              item.employee_id as string,
              payroll.id,
              {
                restoreIfSoftDeleted: true,
                actorId,
                payrollItemId: item.id,
              },
            ));
          if (!recovered) throw new Error(insertError.message);
          payslipId = recovered;
          const { data: recoveredRow } = await admin
            .schema("hrms")
            .from("payslips")
            .select("payslip_number, email_sent_at")
            .eq("id", recovered)
            .maybeSingle();
          if (recoveredRow?.email_sent_at) {
            throw new Error("Payslip already sent for this employee and period.");
          }
          await admin
            .schema("hrms")
            .from("payslips")
            .update({
              published_at: nowIso,
              email_sent_at: nowIso,
              salary_credit_date: schedule.salaryCreditDate,
              deleted_at: null,
              updated_by: actorId,
            })
            .eq("id", payslipId);
        } else {
          throw new Error(insertError.message);
        }
      } else {
        payslipId = created.id;
      }
    }
  } else {
    await admin
      .schema("hrms")
      .from("payslips")
      .update({
        published_at: nowIso,
        email_sent_at: nowIso,
        salary_credit_date: schedule.salaryCreditDate,
        deleted_at: null,
        updated_by: actorId,
      })
      .eq("id", payslipId);
  }

  const breakdown = (item.breakdown as PayrollBreakdown) ?? {
    earnings: [],
    deductions: [],
    attendance: {
      workingDays: 0,
      presentDays: 0,
      absentDays: 0,
      lopDays: 0,
      leaveLopDays: 0,
      overtimeHours: 0,
    },
  };

  const bankSnapshot = await loadPrimaryBankSnapshot(
    supabase,
    item.employee_id as string,
  );

  await supabase
    .schema("hrms")
    .from("payroll_items")
    .update({
      breakdown: {
        ...breakdown,
        ...(bankSnapshot ? { bankAccountSnapshot: bankSnapshot } : {}),
        payrollLifecycle: { itemStatus: "sent", sentAt: nowIso },
      },
      updated_by: actorId,
    })
    .eq("id", item.id);

  if (!payslipId) {
    throw new Error("Payslip could not be created.");
  }

  if (payslipNumber) {
    await persistOfficialPayslipNumber(payslipId, payslipNumber);
  }

  await archiveDuplicateEmployeePayslipsForMonth(
    supabase,
    item.employee_id as string,
    payroll.payroll_month,
    payslipId,
    actorId,
  );

  // Place PDF in Documents → Payslips even if email delivery fails later.
  try {
    const releasedPayslip = await getPayslipById(supabase, profile, payslipId, {
      bypassAccessCheck: true,
    });
    if (releasedPayslip) {
      if (!releasedPayslip.storagePath) {
        await storePayslipPdf(
          supabase,
          releasedPayslip,
          profile.employee.organizationId,
          { actorUserId: profile.userId },
        );
      } else {
        await upsertPayslipEmployeeDocument({
          organizationId: profile.employee.organizationId,
          payslip: releasedPayslip,
          storagePath: releasedPayslip.storagePath,
          actorUserId: profile.userId,
        });
      }
    }
  } catch (error) {
    console.error("[payroll] payslip Documents folder sync failed", {
      payslipId,
      message: error instanceof Error ? error.message : "unknown",
    });
  }

  const monthLabel = formatPayrollMonthLabel(payroll.payroll_month);
  try {
    await notifyEmployee(supabase, {
      organizationId: profile.employee.organizationId,
      employeeId: item.employee_id as string,
      title: "Payslip available",
      message: `Your payslip for ${monthLabel}${payslipNumber ? ` (${payslipNumber})` : ""} is ready to view.`,
      notificationType: "payslip_available",
      module: "payroll",
      priority: "medium",
      actionUrl: `/employee/payroll?id=${payslipId}`,
      sourceEventKey: `payslip_available:${payslipId}`,
      templateKey: "payslip_available",
      templateVariables: { month: monthLabel, payslipNumber },
      createdBy: profile.userId,
    });
  } catch (error) {
    console.error("[payroll] payslip portal release notification failed", {
      payslipId,
      message: error instanceof Error ? error.message : "unknown",
    });
  }

  try {
    await emailPayslip(supabase, profile, payslipId, appOrigin);
    return { emailed: true };
  } catch {
    return { emailed: false };
  }
}

export async function snapshotPayslipVersion(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payslipId: string,
): Promise<void> {
  const payslip = await getPayslipById(supabase, profile, payslipId, {
    bypassAccessCheck: true,
  });
  if (!payslip) throw new Error("Payslip not found.");

  const { count } = await supabase
    .schema("hrms")
    .from("payslip_versions")
    .select("id", { count: "exact", head: true })
    .eq("payslip_id", payslipId);

  const versionNumber = (count ?? 0) + 1;
  const numericVersion = Number.parseFloat(payslip.payslipVersion) || 1;

  const { error: versionError } = await supabase.schema("hrms").from("payslip_versions").insert({
    payslip_id: payslipId,
    version_number: versionNumber,
    payslip_number: payslip.payslipNumber,
    storage_path: payslip.storagePath,
    snapshot: {
      grossSalary: payslip.grossSalary,
      netSalary: payslip.netSalary,
      breakdown: payslip.breakdown,
      employee: payslip.employee,
    },
    salary_credit_date: payslip.salaryCreditDate,
    published_at: payslip.publishedAt,
    payroll_generated_at: payslip.payrollGeneratedAt,
    payment_mode: payslip.paymentMode,
    transaction_reference: payslip.transactionReference,
    created_by: profile.userId,
  });

  if (versionError) throw new Error(versionError.message);

  const { error: updateError } = await supabase
    .schema("hrms")
    .from("payslips")
    .update({
      payslip_version: String(numericVersion + 1),
      storage_path: null,
      email_sent_at: null,
      updated_by: profile.userId,
    })
    .eq("id", payslipId);

  if (updateError) throw new Error(updateError.message);
}

export async function createSalaryStructure(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  input: unknown,
): Promise<string> {
  const parsed = salaryStructureFormSchema.parse(input);

  const { data: previous } = await supabase
    .schema("hrms")
    .from("salary_structures")
    .select("id, effective_from")
    .eq("employee_id", parsed.employeeId)
    .is("deleted_at", null)
    .is("effective_to", null)
    .order("effective_from", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (previous) {
    if (previous.effective_from === parsed.effectiveFrom) {
      throw new Error(
        "A salary structure already exists for this employee with the same effective date. Edit that record or choose a different effective date.",
      );
    }
    const dayBefore = new Date(parsed.effectiveFrom);
    dayBefore.setDate(dayBefore.getDate() - 1);
    const effectiveTo = dayBefore.toISOString().slice(0, 10);

    await supabase
      .schema("hrms")
      .from("salary_structures")
      .update({
        effective_to: effectiveTo,
        updated_by: profile.userId,
      })
      .eq("id", previous.id);
  }

  const { data, error } = await supabase
    .schema("hrms")
    .from("salary_structures")
    .insert({
      employee_id: parsed.employeeId,
      effective_from: parsed.effectiveFrom,
      effective_to: parsed.effectiveTo ?? null,
      currency_code: parsed.currencyCode,
      basic_salary: parsed.basicSalary,
      hra_amount: parsed.hraAmount,
      transport_allowance: parsed.transportAllowance,
      other_allowances: parsed.otherAllowances,
      tax_deduction: parsed.taxDeduction,
      other_deductions: parsed.otherDeductions,
      gross_salary: parsed.grossSalary,
      net_salary: parsed.netSalary,
      components: parsed.components,
      created_by: profile.userId,
      updated_by: profile.userId,
    })
    .select("id")
    .single();

  if (error) throw new Error(error.message);

  await syncEmployeeEmploymentType(
    supabase,
    profile,
    parsed.employeeId,
    parsed.employmentTypeId,
  );

  await syncPayrollAfterSalaryChange(
    supabase,
    profile,
    parsed.employeeId,
  );

  return data.id;
}

async function isSalaryStructureUsedInFinalizedPayroll(
  supabase: AuthSupabaseClient,
  structureId: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .schema("hrms")
    .from("payroll_items")
    .select(
      "id, payrolls!inner(is_locked, payroll_status, deleted_at)",
    )
    .eq("salary_structure_id", structureId)
    .is("deleted_at", null)
    .limit(25);

  if (error) throw new Error(error.message);

  for (const row of data ?? []) {
    const payroll = unwrapRelation(
      row.payrolls as
        | { is_locked: boolean; payroll_status: string; deleted_at: string | null }
        | { is_locked: boolean; payroll_status: string; deleted_at: string | null }[]
        | null,
    );
    if (!payroll || payroll.deleted_at) continue;
    if (
      payroll.is_locked ||
      payroll.payroll_status === "approved" ||
      payroll.payroll_status === "paid"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Recalculate this employee's line items on any unlocked draft/processing/processed payroll
 * so salary-structure edits flow into Company Payroll without a second manual run.
 * Finalized (locked/approved/paid) runs are never touched.
 */
export async function refreshDraftPayrollItemsForEmployee(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  employeeId: string,
): Promise<void> {
  const organizationId = profile.employee.organizationId;

  const { data: targetEmployee, error: targetError } = await supabase
    .schema("hrms")
    .from("employees")
    .select(
      "id, organization_id, employee_code, first_name, last_name, email, date_of_joining, employment_status, app_hidden_at, deleted_at, designations:designation_id (title)",
    )
    .eq("id", employeeId)
    .maybeSingle();
  if (targetError) throw new Error(targetError.message);
  const mappedTarget = payrollEmployeeFromJoin(targetEmployee);
  if (!isPayrollEligibleEmployee(mappedTarget)) {
    return;
  }

  const { data: draftPayrolls, error } = await supabase
    .schema("hrms")
    .from("payrolls")
    .select("id, payroll_month, payroll_status, is_locked, total_gross, total_deductions, total_net, notes")
    .eq("organization_id", organizationId)
    .in("payroll_status", [...RECALCULABLE_PAYROLL_STATUSES])
    .eq("is_locked", false)
    .is("deleted_at", null);

  if (error) throw new Error(error.message);
  if (!draftPayrolls?.length) return;

  const payrollSettings = await getPayrollSettings(supabase, organizationId, {
    includeDisplayMetadata: false,
  });
  const calcSettings = calcSettingsFromPayroll(payrollSettings);
  const asOfDate = new Date();

  for (const payroll of draftPayrolls) {
    const monthDate = new Date(`${payroll.payroll_month.slice(0, 10)}T00:00:00.000Z`);
    if (Number.isNaN(monthDate.getTime())) continue;
    const month = monthDate.getUTCMonth() + 1;
    const year = monthDate.getUTCFullYear();
    const period = resolvePayrollApplicablePeriod(month, year, { today: asOfDate });
    if (
      !isActiveEmploymentStatus(mappedTarget?.employment_status) &&
      payrollRunIncludesOnlyActiveWorkforce({
        payrollStatus: payroll.payroll_status,
        isLocked: payroll.is_locked,
        payrollMonth: payroll.payroll_month,
      })
    ) {
      const removed = await detachInactiveWorkforceFromPayrollRun(profile, payroll, {
        employeeId,
      });
      if (removed) await persistPayrollHeaderFromValidItems(supabase, profile, payroll);
      continue;
    }
    if (period.kind !== "current") continue;

    const periodEnd = getMonthDateRange(month, year).endDate;
    if (!isPayrollEligibleEmployee(mappedTarget, periodEnd)) continue;
    const mayCreateItems = canRewritePayrollHeader({
      payrollStatus: payroll.payroll_status,
      isLocked: payroll.is_locked,
      payrollMonth: payroll.payroll_month,
    });
    if (!mayCreateItems) {
      await persistPayrollHeaderFromValidItems(supabase, profile, payroll);
      continue;
    }

    // Only independent reads overlap. Preserve calendar-first error precedence and
    // finish all reads before calculating or writing any payroll item/header.
    const [calendarResult, factsResult] = await Promise.allSettled([
      loadPayrollCalendarContext(supabase, organizationId, month, year, asOfDate),
      Promise.all([
        getSalaryStructuresForMonth(supabase, employeeId, month, year),
        getAttendanceSummary(supabase, employeeId, month, year, {
          asOfDate,
          employee: targetEmployee ?? undefined,
        }),
        getPayableBonuses(supabase, employeeId, [getPayrollMonthDate(month, year)], {
          includeAttached: true,
        }),
        getPayableReimbursements(supabase, employeeId, [getMonthDateRange(month, year)], {
          includeAttached: true,
        }),
      ]),
    ]);
    if (calendarResult.status === "rejected") throw calendarResult.reason;
    if (factsResult.status === "rejected") throw factsResult.reason;
    const calendar = calendarResult.value;
    const [salaryStructures, attendanceFacts, bonuses, reimbursements] = factsResult.value;
    const { attendance, leaveSummary } = attendanceFacts;
    const salaryStructure =
      salaryStructures.length > 0 ? salaryStructures[salaryStructures.length - 1]! : null;

    // Keep this guard immediately before calculation: another request may have
    // sent/locked the item while its payroll inputs were loading.
    const { data: existingItem } = await supabase
      .schema("hrms")
      .from("payroll_items")
      .select("id, breakdown")
      .eq("payroll_id", payroll.id)
      .eq("employee_id", employeeId)
      .is("deleted_at", null)
      .maybeSingle();

    const existingBreakdown = existingItem?.breakdown as PayrollBreakdown | null;
    const existingAdjustments = existingBreakdown?.hrAdjustments;
    const existingLifecycle = existingBreakdown?.payrollLifecycle;
    if (existingLifecycle?.itemStatus === "sent" || existingLifecycle?.itemStatus === "locked") {
      continue;
    }

    const calc = calculateEmployeePayroll({
      month,
      year,
      salaryStructure,
      salaryStructures,
      attendance,
      leaveSummary,
      bonuses,
      reimbursements,
      settings: calcSettings,
      adjustments: existingAdjustments,
      asOfDate,
      joiningDate: mappedTarget?.date_of_joining ?? null,
      calendar,
    });

    if (existingItem) {
      const { error: updateError } = await supabase
        .schema("hrms")
        .from("payroll_items")
        .update({
          salary_structure_id: salaryStructure?.id ?? null,
          ...payrollItemAmountFields(calc),
          breakdown: {
            ...calc.breakdown,
            payrollLifecycle: existingLifecycle ?? calc.breakdown.payrollLifecycle,
          },
          updated_by: actorUserId(profile),
        })
        .eq("id", existingItem.id);
      if (updateError && !isRowLevelSecurityError(updateError)) {
        throwPayrollItemPersistenceError(updateError);
      }
    } else if (mayCreateItems && (salaryStructure || calc.grossSalary > 0)) {
      const actorId = actorUserId(profile);
      const { error: insertError } = await supabase.schema("hrms").from("payroll_items").insert({
        payroll_id: payroll.id,
        employee_id: employeeId,
        salary_structure_id: salaryStructure?.id ?? null,
        ...payrollItemAmountFields(calc),
        created_by: actorId,
        updated_by: actorId,
      });
      if (
        insertError &&
        insertError.code !== "23505" &&
        !isRowLevelSecurityError(insertError)
      ) {
        throwPayrollItemPersistenceError(insertError);
      }
    }

    await persistPayrollHeaderFromValidItems(supabase, profile, payroll);
  }
}

export async function updateSalaryStructure(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  structureId: string,
  input: unknown,
): Promise<void> {
  const parsed = salaryStructureFormSchema.parse(input);

  const { data: existing, error: fetchError } = await supabase
    .schema("hrms")
    .from("salary_structures")
    .select(
      "id, employee_id, effective_from, effective_to, employees!inner(organization_id)",
    )
    .eq("id", structureId)
    .is("deleted_at", null)
    .maybeSingle();

  if (fetchError) throw new Error(fetchError.message);
  if (!existing) throw new Error("Salary structure not found");

  const employee = unwrapRelation(
    existing.employees as { organization_id: string } | { organization_id: string }[] | null,
  );
  if (employee?.organization_id !== profile.employee.organizationId) {
    throw new Error("Salary structure not found");
  }

  if (parsed.employeeId !== existing.employee_id) {
    throw new Error("Employee cannot be changed when editing a salary structure.");
  }

  const usedInFinalized = await isSalaryStructureUsedInFinalizedPayroll(
    supabase,
    structureId,
  );
  const effectiveFromChanged = existing.effective_from !== parsed.effectiveFrom;

  // Preserve historical payroll: never mutate a structure already used on a locked run.
  // Instead close it and insert a new effective version (source of truth going forward).
  if (usedInFinalized || effectiveFromChanged) {
    if (usedInFinalized && !effectiveFromChanged) {
      throw new Error(
        "This salary structure is already used on a finalized payroll. Save a new structure with a later Effective from date so historical payslips stay unchanged.",
      );
    }

    const dayBefore = new Date(parsed.effectiveFrom);
    dayBefore.setDate(dayBefore.getDate() - 1);
    const effectiveTo = dayBefore.toISOString().slice(0, 10);

    const { error: closeError } = await supabase
      .schema("hrms")
      .from("salary_structures")
      .update({
        effective_to: effectiveTo,
        updated_by: profile.userId,
      })
      .eq("id", structureId);
    if (closeError) throw new Error(closeError.message);

    const { error: insertError } = await supabase.schema("hrms").from("salary_structures").insert({
      employee_id: parsed.employeeId,
      effective_from: parsed.effectiveFrom,
      effective_to: parsed.effectiveTo ?? null,
      currency_code: parsed.currencyCode,
      basic_salary: parsed.basicSalary,
      hra_amount: parsed.hraAmount,
      transport_allowance: parsed.transportAllowance,
      other_allowances: parsed.otherAllowances,
      tax_deduction: parsed.taxDeduction,
      other_deductions: parsed.otherDeductions,
      gross_salary: parsed.grossSalary,
      net_salary: parsed.netSalary,
      components: parsed.components,
      created_by: profile.userId,
      updated_by: profile.userId,
    });
    if (insertError) throw new Error(insertError.message);
  } else {
    const { error } = await supabase
      .schema("hrms")
      .from("salary_structures")
      .update({
        effective_from: parsed.effectiveFrom,
        effective_to: parsed.effectiveTo ?? null,
        currency_code: parsed.currencyCode,
        basic_salary: parsed.basicSalary,
        hra_amount: parsed.hraAmount,
        transport_allowance: parsed.transportAllowance,
        other_allowances: parsed.otherAllowances,
        tax_deduction: parsed.taxDeduction,
        other_deductions: parsed.otherDeductions,
        gross_salary: parsed.grossSalary,
        net_salary: parsed.netSalary,
        components: parsed.components,
        updated_by: profile.userId,
      })
      .eq("id", structureId);

    if (error) throw new Error(error.message);
  }

  await syncEmployeeEmploymentType(
    supabase,
    profile,
    parsed.employeeId,
    parsed.employmentTypeId,
  );

  await syncPayrollAfterSalaryChange(supabase, profile, parsed.employeeId);
}

export async function deleteSalaryStructure(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  structureId: string,
): Promise<void> {
  const { data: existing, error: fetchError } = await supabase
    .schema("hrms")
    .from("salary_structures")
    .select("employee_id")
    .eq("id", structureId)
    .is("deleted_at", null)
    .maybeSingle();

  if (fetchError) throw new Error(fetchError.message);

  const { data, error } = await supabase.schema("hrms").rpc("soft_delete_salary_structure", {
    p_structure_id: structureId,
  });

  if (error) throw new Error(error.message);
  if (!data) throw new Error("Salary structure not found or already deleted.");

  if (existing?.employee_id) {
    await syncPayrollAfterSalaryChange(supabase, profile, existing.employee_id);
  }
}

export async function createBonus(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  input: {
    employeeId: string;
    bonusType: string;
    amount: number;
    bonusMonth: number;
    bonusYear: number;
    reason?: string;
    remarks?: string;
    attachmentPath?: string;
  },
): Promise<string> {
  const bonusMonth = getPayrollMonthDate(input.bonusMonth, input.bonusYear);

  const { data, error } = await supabase
    .schema("hrms")
    .from("employee_bonuses")
    .insert({
      organization_id: profile.employee.organizationId,
      employee_id: input.employeeId,
      bonus_type: input.bonusType,
      amount: input.amount,
      bonus_month: bonusMonth,
      reason: input.reason ?? null,
      remarks: input.remarks ?? null,
      attachment_path: input.attachmentPath ?? null,
      created_by: profile.userId,
      updated_by: profile.userId,
    })
    .select("id")
    .single();

  if (error) throw new Error(error.message);

  await initializeBonusApprovals(supabase, profile, data.id);
  return data.id;
}

async function initializeBonusApprovals(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  bonusId: string,
) {
  const levels = [1, 2, 3];
  for (const level of levels) {
    const { error } = await supabase.schema("hrms").from("bonus_approvals").insert({
      bonus_id: bonusId,
      approval_level: level,
      approval_status: "pending",
      created_by: profile.userId,
      updated_by: profile.userId,
    });

    if (error) throw new Error(error.message);
  }
}

export async function approveBonus(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  bonusId: string,
  comments?: string,
): Promise<void> {
  const { data: bonus, error: bonusError } = await supabase
    .schema("hrms")
    .from("employee_bonuses")
    .select("id, bonus_status, organization_id")
    .eq("id", bonusId)
    .is("deleted_at", null)
    .single();

  if (bonusError || !bonus) throw new Error("Bonus not found.");
  if (bonus.bonus_status === "approved" || bonus.bonus_status === "paid") {
    throw new Error("Bonus is already approved.");
  }

  const { data: approvals, error: approvalsError } = await supabase
    .schema("hrms")
    .from("bonus_approvals")
    .select("id, approval_level, approval_status")
    .eq("bonus_id", bonusId)
    .is("deleted_at", null)
    .order("approval_level", { ascending: true });

  if (approvalsError) throw new Error(approvalsError.message);

  const pending = (approvals ?? []).find((row) => row.approval_status === "pending");

  if (!pending) {
    await supabase
      .schema("hrms")
      .from("employee_bonuses")
      .update({
        bonus_status: "approved",
        approved_by: profile.userId,
        approved_at: new Date().toISOString(),
        approver_employee_id: profile.employee.id,
        updated_by: profile.userId,
      })
      .eq("id", bonusId);
    return;
  }

  const { error: approveError } = await supabase
    .schema("hrms")
    .from("bonus_approvals")
    .update({
      approval_status: "approved",
      comments: comments ?? null,
      acted_at: new Date().toISOString(),
      approver_employee_id: profile.employee.id,
      updated_by: profile.userId,
    })
    .eq("id", pending.id);

  if (approveError) throw new Error(approveError.message);

  const remaining = (approvals ?? []).filter(
    (row) => row.id !== pending.id && row.approval_status === "pending",
  );

  if (remaining.length === 0) {
    const { error } = await supabase
      .schema("hrms")
      .from("employee_bonuses")
      .update({
        bonus_status: "approved",
        approved_by: profile.userId,
        approved_at: new Date().toISOString(),
        approver_employee_id: profile.employee.id,
        updated_by: profile.userId,
      })
      .eq("id", bonusId);

    if (error) throw new Error(error.message);
  }
}

export async function createReimbursement(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  input: {
    employeeId: string;
    category: string;
    amount: number;
    expenseDate: string;
    description?: string;
    receiptPaths?: string[];
  },
): Promise<string> {
  const receiptPaths = (input.receiptPaths ?? []).filter(Boolean).slice(0, 5);
  assertReimbursementReceiptPaths({
    organizationId: profile.employee.organizationId,
    employeeId: input.employeeId,
    paths: receiptPaths,
  });

  // Own claims always use the authenticated employee id (never name matching).
  const targetEmployeeId = input.employeeId;
  if (targetEmployeeId !== profile.employee.id) {
    const canCreateForOthers =
      profile.permissionCodes.includes("reimbursement.create") ||
      profile.permissionCodes.includes("payroll.create") ||
      profile.permissionCodes.includes(PORTAL_PERMISSIONS.hr) ||
      profile.permissionCodes.includes(PORTAL_PERMISSIONS.ceo);
    if (!canCreateForOthers) {
      throw new Error("You can only submit reimbursement claims for yourself.");
    }
  }

  const admin = createAdminClient();
  const { data: employee, error: employeeError } = await admin
    .schema("hrms")
    .from("employees")
    .select("id, organization_id, deleted_at")
    .eq("id", targetEmployeeId)
    .eq("organization_id", profile.employee.organizationId)
    .is("deleted_at", null)
    .maybeSingle();
  if (employeeError) throw new Error(employeeError.message);
  if (!employee) throw new Error("Employee not found.");

  const { data, error } = await admin
    .schema("hrms")
    .from("employee_reimbursements")
    .insert({
      organization_id: profile.employee.organizationId,
      employee_id: targetEmployeeId,
      category: input.category,
      amount: input.amount,
      expense_date: input.expenseDate,
      description: input.description ?? null,
      receipt_path: receiptPaths[0] ?? null,
      receipt_paths: receiptPaths,
      reimbursement_status: "pending",
      created_by: profile.userId,
      updated_by: profile.userId,
    })
    .select("id")
    .single();

  if (error) throw new Error(error.message);
  return data.id;
}

export async function approveReimbursement(
  _supabase: AuthSupabaseClient,
  profile: UserProfile,
  reimbursementId: string,
  remarks?: string | null,
): Promise<void> {
  const organizationId = profile.employee.organizationId;
  const admin = createAdminClient();

  const { data: existing, error: loadError } = await admin
    .schema("hrms")
    .from("employee_reimbursements")
    .select("id, employee_id, reimbursement_status, payroll_id, organization_id, expense_date")
    .eq("id", reimbursementId)
    .eq("organization_id", organizationId)
    .is("deleted_at", null)
    .maybeSingle();

  if (loadError) throw new Error(loadError.message);
  if (!existing) throw new Error("Reimbursement request not found.");
  if (existing.reimbursement_status !== "pending") {
    throw new Error("Only pending reimbursement requests can be approved.");
  }
  if (existing.payroll_id) {
    throw new Error("This reimbursement is already linked to a payroll run.");
  }

  await assertReimbursementDecisionAccess(profile);

  const { error } = await admin
    .schema("hrms")
    .from("employee_reimbursements")
    .update({
      reimbursement_status: "approved",
      approver_employee_id: profile.employee.id,
      approved_at: new Date().toISOString(),
      review_remarks: remarks?.trim() || null,
      rejection_reason: null,
      updated_by: profile.userId,
    })
    .eq("id", reimbursementId)
    .eq("organization_id", organizationId)
    .eq("reimbursement_status", "pending");

  if (error) throw new Error(error.message);

  try {
    await syncPayrollAfterReimbursementChange(_supabase, profile, {
      employeeId: String(existing.employee_id),
      expenseDate: String(existing.expense_date),
    });
  } catch (syncError) {
    console.error("[payroll] sync after reimbursement approve failed:", syncError);
  }
}

export async function rejectReimbursement(
  _supabase: AuthSupabaseClient,
  profile: UserProfile,
  reimbursementId: string,
  remarks?: string | null,
): Promise<void> {
  const organizationId = profile.employee.organizationId;
  const admin = createAdminClient();

  const { data: existing, error: loadError } = await admin
    .schema("hrms")
    .from("employee_reimbursements")
    .select("id, employee_id, reimbursement_status, payroll_id, organization_id, expense_date")
    .eq("id", reimbursementId)
    .eq("organization_id", organizationId)
    .is("deleted_at", null)
    .maybeSingle();

  if (loadError) throw new Error(loadError.message);
  if (!existing) throw new Error("Reimbursement request not found.");
  if (existing.reimbursement_status !== "pending") {
    throw new Error("Only pending reimbursement requests can be rejected.");
  }
  if (existing.payroll_id) {
    throw new Error("This reimbursement is already linked to a payroll run.");
  }

  await assertReimbursementDecisionAccess(profile);

  const trimmed = remarks?.trim() || null;
  const { error } = await admin
    .schema("hrms")
    .from("employee_reimbursements")
    .update({
      reimbursement_status: "rejected",
      approver_employee_id: profile.employee.id,
      approved_at: new Date().toISOString(),
      rejection_reason: trimmed,
      review_remarks: trimmed,
      updated_by: profile.userId,
    })
    .eq("id", reimbursementId)
    .eq("organization_id", organizationId)
    .eq("reimbursement_status", "pending");

  if (error) throw new Error(error.message);

  try {
    await syncPayrollAfterReimbursementChange(_supabase, profile, {
      employeeId: String(existing.employee_id),
      expenseDate: String(existing.expense_date),
    });
  } catch (syncError) {
    console.error("[payroll] sync after reimbursement reject failed:", syncError);
  }
}

async function assertReimbursementDecisionAccess(
  profile: UserProfile,
): Promise<void> {
  assertCeoOnlyReimbursementDecision(profile);
}

export async function updatePendingReimbursement(
  _supabase: AuthSupabaseClient,
  profile: UserProfile,
  input: {
    reimbursementId: string;
    category: string;
    amount: number;
    expenseDate: string;
    description: string;
    receiptPaths: string[];
  },
  options?: { employeeId?: string },
): Promise<void> {
  const receiptPaths = (input.receiptPaths ?? []).filter(Boolean).slice(0, 5);
  const admin = createAdminClient();
  let query = admin
    .schema("hrms")
    .from("employee_reimbursements")
    .update({
      category: input.category,
      amount: input.amount,
      expense_date: input.expenseDate,
      description: input.description,
      receipt_path: receiptPaths[0] ?? null,
      receipt_paths: receiptPaths,
      updated_by: profile.userId,
    })
    .eq("id", input.reimbursementId)
    .eq("organization_id", profile.employee.organizationId)
    .eq("reimbursement_status", "pending")
    .is("payroll_id", null)
    .is("deleted_at", null);

  if (options?.employeeId) {
    query = query.eq("employee_id", options.employeeId);
  }

  const { data, error } = await query.select("id").maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Pending reimbursement not found or cannot be edited.");
}

export async function cancelPendingReimbursement(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  reimbursementId: string,
  options?: { employeeId?: string },
): Promise<void> {
  let query = supabase
    .schema("hrms")
    .from("employee_reimbursements")
    .update({
      reimbursement_status: "cancelled",
      updated_by: profile.userId,
    })
    .eq("id", reimbursementId)
    .eq("organization_id", profile.employee.organizationId)
    .eq("reimbursement_status", "pending")
    .is("payroll_id", null)
    .is("deleted_at", null);

  if (options?.employeeId) {
    query = query.eq("employee_id", options.employeeId);
  }

  const { data, error } = await query.select("id").maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Pending reimbursement not found or cannot be cancelled.");
}

export async function createSalaryRevision(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  input: unknown,
): Promise<string> {
  const parsed = salaryRevisionFormSchema.parse(input);

  const { data: currentStructure } = await supabase
    .schema("hrms")
    .from("salary_structures")
    .select("id, gross_salary, net_salary")
    .eq("employee_id", parsed.employeeId)
    .is("deleted_at", null)
    .is("effective_to", null)
    .order("effective_from", { ascending: false })
    .limit(1)
    .maybeSingle();

  const newStructureId = await createSalaryStructure(supabase, profile, input);

  const { data, error } = await supabase
    .schema("hrms")
    .from("salary_revisions")
    .insert({
      organization_id: profile.employee.organizationId,
      employee_id: parsed.employeeId,
      previous_structure_id: currentStructure?.id ?? null,
      new_structure_id: newStructureId,
      old_gross_salary: currentStructure ? Number(currentStructure.gross_salary) : 0,
      new_gross_salary: parsed.grossSalary,
      old_net_salary: currentStructure ? Number(currentStructure.net_salary) : 0,
      new_net_salary: parsed.netSalary,
      effective_from: parsed.effectiveFrom,
      revision_status: "applied",
      reason: parsed.reason,
      approver_employee_id: profile.employee.id,
      approved_at: new Date().toISOString(),
      created_by: profile.userId,
      updated_by: profile.userId,
    })
    .select("id")
    .single();

  if (error) throw new Error(error.message);

  const { autoGenerateLetterForEmployee } = await import(
    "@/lib/documents/services/document-mutations"
  );
  await autoGenerateLetterForEmployee(supabase, profile, {
    employeeId: parsed.employeeId,
    letterType: "salary_revision_letter",
    salaryOverride: new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 0,
    }).format(parsed.grossSalary),
    sourceModule: "payroll",
    sourceRecordId: data.id,
    publishNow: true,
  });

  return data.id;
}

/**
 * Drop resigned/terminated employees from the open payroll run.
 * Approved, paid, locked, and past-month rows are left in place.
 */
async function detachInactiveWorkforceFromPayrollRun(
  profile: UserProfile,
  payroll: {
    id: string;
    payroll_month: string;
    payroll_status: string;
    is_locked?: boolean | null;
  },
  options?: { employeeId?: string },
): Promise<boolean> {
  if (
    !payrollRunIncludesOnlyActiveWorkforce({
      payrollStatus: payroll.payroll_status,
      isLocked: payroll.is_locked,
      payrollMonth: String(payroll.payroll_month),
    })
  ) {
    return false;
  }

  const admin = createAdminClient();
  let query = admin
    .schema("hrms")
    .from("payroll_items")
    .select("id, employee_id, breakdown, employees!inner(employment_status)")
    .eq("payroll_id", payroll.id)
    .is("deleted_at", null);
  if (options?.employeeId) {
    query = query.eq("employee_id", options.employeeId);
  }

  const { data, error } = await query;
  if (error) throw new Error(error.message);

  const staleIds = (data ?? [])
    .filter((row) => {
      if (isImmutablePayrollItem(row.breakdown as PayrollBreakdown | null)) return false;
      const employee = unwrapRelation(
        row.employees as
          | { employment_status?: string | null }
          | { employment_status?: string | null }[]
          | null,
      );
      return !isActiveEmploymentStatus(employee?.employment_status);
    })
    .map((row) => String(row.id));

  if (staleIds.length === 0) return false;

  const now = new Date().toISOString();
  const { error: itemError } = await admin
    .schema("hrms")
    .from("payroll_items")
    .update({
      deleted_at: now,
      updated_by: actorUserId(profile),
    })
    .in("id", staleIds)
    .is("deleted_at", null);
  if (itemError) throw new Error(itemError.message);

  const { error: payslipError } = await admin
    .schema("hrms")
    .from("payslips")
    .update({ deleted_at: now })
    .in("payroll_item_id", staleIds)
    .is("deleted_at", null)
    .is("email_sent_at", null)
    .is("published_at", null);
  if (payslipError && !isRowLevelSecurityError(payslipError)) {
    throw new Error(payslipError.message);
  }

  return true;
}

export async function syncActiveEmployeesIntoPayrollRun(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payrollId: string,
): Promise<void> {
  const organizationId = profile.employee.organizationId;
  const admin = createAdminClient();
  const { data: payroll, error } = await admin
    .schema("hrms")
    .from("payrolls")
    .select("id, organization_id, payroll_month, payroll_status, is_locked, total_gross, total_deductions, total_net, notes")
    .eq("id", payrollId)
    .eq("organization_id", organizationId)
    .is("deleted_at", null)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!payroll || payroll.is_locked) return;

  const detachedFormerEmployees = await detachInactiveWorkforceFromPayrollRun(
    profile,
    payroll,
  );

  const monthDate = new Date(`${String(payroll.payroll_month).slice(0, 10)}T00:00:00.000Z`);
  const month = monthDate.getUTCMonth() + 1;
  const year = monthDate.getUTCFullYear();
  const periodEnd = getMonthDateRange(month, year).endDate;

  const [{ data: existingItems, error: itemsError }, employees] = await Promise.all([
    admin
      .schema("hrms")
      .from("payroll_items")
      .select("id, employee_id, deleted_at")
      .eq("payroll_id", payrollId),
    getActiveEmployees(supabase, organizationId, periodEnd),
  ]);

  if (itemsError) throw new Error(itemsError.message);

  const activeIds = new Set<string>();
  const softDeletedByEmployee = new Map<string, string>();
  for (const row of existingItems ?? []) {
    const employeeId = String(row.employee_id);
    if (row.deleted_at) {
      softDeletedByEmployee.set(employeeId, String(row.id));
    } else {
      activeIds.add(employeeId);
    }
  }

  const missing = employees.filter((employee) => !activeIds.has(employee.id));
  if (missing.length === 0) {
    if (detachedFormerEmployees) {
      try {
        await persistPayrollHeaderFromValidItems(supabase, profile, payroll);
      } catch (headerError) {
        if (!isRowLevelSecurityError(headerError)) throw headerError;
      }
    }
    return;
  }

  const payrollSettings = await getPayrollSettings(supabase, organizationId);
  const asOfDate = new Date();
  const calendar = await loadPayrollCalendarContext(
    supabase,
    organizationId,
    month,
    year,
    asOfDate,
  );
  const facts = await loadPayrollPeriodFacts(
    supabase,
    missing.map((employee) => employee.id),
    month,
    year,
    { asOfDate, organizationId },
  );
  const actorId = actorUserId(profile);
  const calcSettings = calcSettingsFromPayroll(payrollSettings);

  const insertRows: Array<Record<string, unknown>> = [];
  for (const employee of missing) {
    const salaryStructure = facts.structuresByEmployee.get(employee.id) ?? null;
    const salaryStructures = facts.allStructuresByEmployee.get(employee.id) ?? [];
    const calc = calculateEmployeePayroll({
      month,
      year,
      salaryStructure,
      salaryStructures,
      attendance: facts.attendanceByEmployee.get(employee.id) ?? emptyAttendanceSummary(),
      leaveSummary: facts.leaveByEmployee.get(employee.id) ?? { lopDays: 0, paidLeaveDays: 0 },
      bonuses: facts.bonusesByEmployee.get(employee.id) ?? [],
      reimbursements: facts.reimbursementsByEmployee.get(employee.id) ?? [],
      settings: calcSettings,
      asOfDate,
      joiningDate: (employee.date_of_joining as string | null) ?? null,
      calendar,
    });
    const amounts = payrollItemAmountFields(calc);
    const softDeletedId = softDeletedByEmployee.get(employee.id);
    if (softDeletedId) {
      // Unique (payroll_id, employee_id) still holds soft-deleted rows — restore them.
      const { error: restoreError } = await admin
        .schema("hrms")
        .from("payroll_items")
        .update({
          salary_structure_id: salaryStructure?.id ?? null,
          ...amounts,
          deleted_at: null,
          updated_by: actorId,
        })
        .eq("id", softDeletedId);
      if (restoreError) throwPayrollItemPersistenceError(restoreError);
      continue;
    }

    insertRows.push({
      payroll_id: payrollId,
      employee_id: employee.id,
      salary_structure_id: salaryStructure?.id ?? null,
      ...amounts,
      created_by: actorId,
      updated_by: actorId,
    });
  }

  if (insertRows.length > 0) {
    const { error: insertError } = await admin.schema("hrms").from("payroll_items").insert(insertRows);
    if (insertError && insertError.code !== "23505") {
      throwPayrollItemPersistenceError(insertError);
    }
  }

  try {
    await persistPayrollHeaderFromValidItems(supabase, profile, payroll);
  } catch (headerError) {
    if (!isRowLevelSecurityError(headerError)) throw headerError;
  }

  try {
    await generatePayslips(supabase, profile, payrollId);
  } catch (payslipError) {
    // New employees must still appear in the run even if payslip generation fails.
    if (!isRowLevelSecurityError(payslipError)) {
      console.error("[payroll] generatePayslips after sync failed:", payslipError);
    }
  }
}

/** Display-only CL/EL dates from attendance already classified for payroll. Does not change amounts. */
async function loadPayrollLeaveDatesByEmployee(
  admin: ReturnType<typeof createAdminClient>,
  employeeIds: string[],
  month: number,
  year: number,
): Promise<Map<string, { clDates: string[]; elDates: string[] }>> {
  const datesByEmployee = new Map<string, { clDates: string[]; elDates: string[] }>();
  if (employeeIds.length === 0) return datesByEmployee;

  const applicable = resolvePayrollApplicablePeriod(month, year);
  if (applicable.kind === "future" || applicable.periodEnd < applicable.periodStart) {
    return datesByEmployee;
  }

  const { data, error } = await admin
    .schema("hrms")
    .from("attendance")
    .select("employee_id, attendance_date, attendance_status, notes")
    .in("employee_id", employeeIds)
    .gte("attendance_date", applicable.periodStart)
    .lte("attendance_date", applicable.periodEnd)
    .is("deleted_at", null);

  if (error) throw new Error(error.message);

  const rowsByEmployee = new Map<string, PayrollAttendanceDayRow[]>();
  for (const row of data ?? []) {
    const employeeId = String(row.employee_id);
    const rows = rowsByEmployee.get(employeeId) ?? [];
    rows.push({
      attendance_status: row.attendance_status,
      notes: row.notes,
      attendance_date: String(row.attendance_date).slice(0, 10),
    });
    rowsByEmployee.set(employeeId, rows);
  }

  for (const [employeeId, rows] of rowsByEmployee) {
    const markers = tallyAttendanceLeaveMarkers(rows);
    datesByEmployee.set(employeeId, {
      clDates: [...markers.clDates].sort(),
      elDates: [...markers.elDates].sort(),
    });
  }

  return datesByEmployee;
}

export async function getPayrollRunById(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payrollId: string,
  options?: { syncActiveEmployees?: boolean },
): Promise<PayrollDetail | null> {
  const organizationId = profile.employee.organizationId;
  const admin = createAdminClient();

  // Page renders pass syncActiveEmployees: false and only read persisted items.
  // Explicit payroll refresh/detail workflows keep the default sync.
  if (options?.syncActiveEmployees !== false) {
    try {
      await syncActiveEmployeesIntoPayrollRun(supabase, profile, payrollId);
    } catch (error) {
      console.error("[payroll] syncActiveEmployeesIntoPayrollRun failed:", error);
    }
  }

  const { data: payroll, error } = await admin
    .schema("hrms")
    .from("payrolls")
    .select("*")
    .eq("id", payrollId)
    .eq("organization_id", organizationId)
    .is("deleted_at", null)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!payroll) return null;

  const [{ data: items, error: itemsError }, { data: approvals, error: approvalsError }] =
    await Promise.all([
      admin
        .schema("hrms")
        .from("payroll_items")
        .select(
          `
        id,
        employee_id,
        basic_salary,
        total_allowances,
        total_deductions,
        gross_salary,
        net_salary,
        breakdown,
        employees (
          id,
          employee_code,
          first_name,
          last_name,
          email,
          date_of_joining,
          app_hidden_at,
          deleted_at,
          employment_status,
          departments:department_id (name),
          designations:designation_id (title),
          employment_types:employment_type_id (name)
        ),
        payslips (id, email_sent_at, published_at)
      `,
        )
        .eq("payroll_id", payrollId)
        .is("deleted_at", null)
        .order("created_at", { ascending: true }),
      admin
        .schema("hrms")
        .from("payroll_approvals")
        .select(
          `
        id,
        approval_level,
        approval_status,
        approver_employee_id,
        comments,
        acted_at,
        employees:approver_employee_id (first_name, last_name)
      `,
        )
        .eq("payroll_id", payrollId)
        .is("deleted_at", null)
        .order("approval_level", { ascending: true }),
    ]);

  if (itemsError) throw new Error(itemsError.message);
  if (approvalsError) throw new Error(approvalsError.message);

  const monthDate = new Date(`${String(payroll.payroll_month).slice(0, 10)}T00:00:00.000Z`);
  const leaveDatesByEmployee = await loadPayrollLeaveDatesByEmployee(
    admin,
    (items ?? []).map((row) => String(row.employee_id)),
    monthDate.getUTCMonth() + 1,
    monthDate.getUTCFullYear(),
  );
  const periodEnd = getMonthDateRange(
    monthDate.getUTCMonth() + 1,
    monthDate.getUTCFullYear(),
  ).endDate;
  const activeWorkforceOnly = payrollRunIncludesOnlyActiveWorkforce({
    payrollStatus: payroll.payroll_status,
    isLocked: payroll.is_locked,
    payrollMonth: String(payroll.payroll_month),
  });

  const visibleItems = (items ?? []).flatMap((row) => {
      const employee = unwrapRelation(row.employees);
      const mappedEmployee = payrollEmployeeFromJoin(
        employee as Parameters<typeof payrollEmployeeFromJoin>[0],
      );
      const eligible = activeWorkforceOnly
        ? isActiveWorkforcePayrollEmployee(mappedEmployee, periodEnd)
        : isPayrollEligibleEmployee(mappedEmployee, periodEnd);
      if (!eligible) {
        return [];
      }
      const department = employee
        ? unwrapRelation(
            employee.departments as { name: string } | { name: string }[] | null,
          )
        : null;
      const employmentType = employee
        ? unwrapRelation(
            employee.employment_types as { name: string } | { name: string }[] | null,
          )
        : null;
      const payslip = unwrapRelation(
        row.payslips as
          | { id: string; email_sent_at: string | null; published_at?: string | null }
          | { id: string; email_sent_at: string | null; published_at?: string | null }[]
          | null,
      );
      const storedBreakdown = (row.breakdown as PayrollBreakdown) ?? {
        earnings: [],
        deductions: [],
        attendance: {
          workingDays: 0,
          presentDays: 0,
          absentDays: 0,
          lopDays: 0,
          leaveLopDays: 0,
          overtimeHours: 0,
        },
      };
      const leaveDates = leaveDatesByEmployee.get(String(row.employee_id));
      const breakdown: PayrollBreakdown = {
        ...storedBreakdown,
        attendance: {
          ...storedBreakdown.attendance,
          clDates:
            leaveDates && leaveDates.clDates.length > 0
              ? leaveDates.clDates
              : (storedBreakdown.attendance.clDates ?? []),
          elDates:
            leaveDates && leaveDates.elDates.length > 0
              ? leaveDates.elDates
              : (storedBreakdown.attendance.elDates ?? []),
        },
      };
      const payslipSent =
        isPayslipHrSent({ emailSentAt: payslip?.email_sent_at ?? null }) ||
        breakdown.payrollLifecycle?.itemStatus === "sent";
      const itemStatus = payslipSent
        ? "sent"
        : breakdown.payrollLifecycle?.itemStatus ?? "draft";
      return [{
        id: row.id,
        employeeId: row.employee_id,
        employeeCode: employee?.employee_code ?? "",
        employeeName: employee
          ? `${employee.first_name} ${employee.last_name}`
          : "",
        employeeEmail: (employee as { email?: string | null } | null)?.email ?? null,
        departmentName: department?.name ?? null,
        designationTitle: mappedEmployee?.designationTitle ?? null,
        employmentTypeName: employmentType?.name ?? null,
        basicSalary: Number(row.basic_salary),
        totalAllowances: Number(row.total_allowances),
        totalDeductions: Number(row.total_deductions),
        grossSalary: Number(row.gross_salary),
        netSalary: Number(row.net_salary),
        breakdown,
        hasSalaryStructure: Boolean(
          breakdown.salaryStructureSnapshot?.salaryStructureId ||
            Number(row.basic_salary) > 0,
        ),
        itemStatus,
        payslipSent,
        payslipId: payslip?.id ?? null,
      }];
  });

  const totals = sumPayrollEmployeeRowTotals(visibleItems);

  return {
    id: payroll.id,
    payrollMonth: payroll.payroll_month,
    payrollStatus: payroll.payroll_status,
    totalGross: totals.totalGross,
    totalDeductions: totals.totalDeductions,
    totalNet: totals.totalNet,
    isLocked: Boolean(payroll.is_locked),
    notes: payroll.notes,
    processedAt: payroll.processed_at,
    approvedAt: payroll.approved_at,
    items: visibleItems,
    approvals: (approvals ?? []).map((row) => {
      const approver = unwrapRelation(
        row.employees as
          | { first_name: string; last_name: string }
          | { first_name: string; last_name: string }[]
          | null,
      );
      return {
        id: row.id,
        approvalLevel: row.approval_level,
        approvalStatus: row.approval_status,
        approverEmployeeId: row.approver_employee_id,
        approverName: approver
          ? `${approver.first_name} ${approver.last_name}`
          : "",
        comments: row.comments,
        actedAt: row.acted_at,
      };
    }),
  };
}

export async function getPayslipById(
  supabase: AuthSupabaseClient,
  profile: UserProfile,
  payslipId: string,
  options?: { bypassAccessCheck?: boolean },
): Promise<PayslipDetail | null> {
  const organizationId = profile.employee.organizationId;

  const { data: payslip, error } = await supabase
    .schema("hrms")
    .from("payslips")
    .select(
      `
        id,
        payslip_number,
        issued_at,
        employee_id,
        payroll_id,
        storage_path,
        salary_credit_date,
        published_at,
        email_sent_at,
        payroll_generated_at,
        payment_mode,
        transaction_reference,
        payslip_version,
        payroll_items:payroll_item_id (
          basic_salary,
          total_allowances,
          total_deductions,
          gross_salary,
          net_salary,
          breakdown,
          salary_structure_id
        ),
        payrolls:payroll_id (
          payroll_month,
          payroll_status,
          organization_id,
          processed_at,
          organizations:organization_id (name)
        ),
        employees:employee_id (
          employee_code,
          first_name,
          last_name,
          email,
          date_of_joining,
          organization_id,
          departments:department_id (name),
          designations:designation_id (title),
          branches:branch_id (name),
          employment_types:employment_type_id (name)
        )
      `,
    )
    .eq("id", payslipId)
    .is("deleted_at", null)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!payslip) return null;

  const employee = unwrapRelation(payslip.employees);
  const joinedPayroll = unwrapRelation(payslip.payrolls);
  const payrollItem = unwrapRelation(payslip.payroll_items);

  type PayslipPayrollContext = {
    payroll_month: string;
    payroll_status: PayrollStatus;
    organization_id: string;
    processed_at: string | null;
  };

  let resolvedPayroll: PayslipPayrollContext | null = joinedPayroll
    ? {
        payroll_month: joinedPayroll.payroll_month,
        payroll_status: joinedPayroll.payroll_status as PayrollStatus,
        organization_id: joinedPayroll.organization_id,
        processed_at: joinedPayroll.processed_at ?? null,
      }
    : null;

  if (!resolvedPayroll && payslip.payroll_id) {
    const { data: payrollRow } = await supabase
      .schema("hrms")
      .from("payrolls")
      .select("payroll_month, payroll_status, organization_id, processed_at")
      .eq("id", payslip.payroll_id)
      .is("deleted_at", null)
      .maybeSingle();
    if (payrollRow) {
      resolvedPayroll = {
        payroll_month: payrollRow.payroll_month,
        payroll_status: payrollRow.payroll_status as PayrollStatus,
        organization_id: payrollRow.organization_id,
        processed_at: payrollRow.processed_at ?? null,
      };
    }
  }

  if (!employee || employee.organization_id !== organizationId) {
    return null;
  }

  const payrollMonthFallback = parsePayrollMonthFromPayslipNumber(payslip.payslip_number);
  if (!resolvedPayroll) {
    if (!payrollMonthFallback) return null;
    resolvedPayroll = {
      payroll_month: payrollMonthFallback,
      payroll_status: "processed",
      organization_id: organizationId,
      processed_at: null,
    };
  }

  const payroll = resolvedPayroll;

  const payrollSettings = await getPayrollSettings(supabase, organizationId);
  const schedule = resolvePayslipSchedule(
    payroll.payroll_month,
    {
      salaryCreditDate: payslip.salary_credit_date ?? undefined,
      publishedAt: payslip.published_at ?? undefined,
    },
    {
      salaryCreditDay: payrollSettings.settings.salaryCreditDate,
      publishDay: payrollSettings.settings.payslipAvailableDay,
    },
  );

  const isOwnPayslip = payslip.employee_id === profile.employee.id;
  const payrollItemBreakdown = (payrollItem?.breakdown as PayrollBreakdown | null) ?? null;
  const effectiveEmailSentAt = resolveEmployeePayslipReleaseAt({
    emailSentAt: payslip.email_sent_at,
    payrollLifecycle: payrollItemBreakdown?.payrollLifecycle,
  });
  const access = resolvePayslipAvailability(
    schedule.publishedAt,
    profile.permissionCodes,
    new Date(),
    {
      employeeFacing: isOwnPayslip,
      emailSentAt: effectiveEmailSentAt,
      payrollMonth: payroll.payroll_month,
      payrollStatus: payroll.payroll_status,
    },
  );

  if (
    !options?.bypassAccessCheck &&
    !access.canEmployeeAccess &&
    !(
      !isOwnPayslip && canAccessPayslipDuringReview(profile.permissionCodes)
    )
  ) {
    return null;
  }

  const department = unwrapRelation(
    employee.departments as { name: string } | { name: string }[] | null,
  );
  const designation = unwrapRelation(
    employee.designations as { title: string } | { title: string }[] | null,
  );
  const branch = unwrapRelation(
    employee.branches as { name: string } | { name: string }[] | null,
  );
  const employmentType = unwrapRelation(
    employee.employment_types as { name: string } | { name: string }[] | null,
  );

  // Prefer payroll_item.breakdown snapshot — never recompute historical amounts from live salary.
  const breakdown = (payrollItem?.breakdown as PayrollBreakdown) ?? {
    earnings: [],
    deductions: [],
    attendance: {
      workingDays: 0,
      presentDays: 0,
      absentDays: 0,
      lopDays: 0,
      leaveLopDays: 0,
      overtimeHours: 0,
    },
  };

  const payrollMonthDate = new Date(payroll.payroll_month);
  const payrollYear = Number.isNaN(payrollMonthDate.getTime())
    ? new Date().getFullYear()
    : payrollMonthDate.getFullYear();
  const payrollMonthNum = Number.isNaN(payrollMonthDate.getTime())
    ? new Date().getMonth() + 1
    : payrollMonthDate.getMonth() + 1;
  const leaveMonthKey = `${payrollYear}-${String(payrollMonthNum).padStart(2, "0")}-01`;

  // Independent enrichment queries — run in parallel (speed only; same results).
  const [bankAccount, components, branding, leaveSnapshots] = await Promise.all([
    supabase
      .schema("hrms")
      .from("bank_accounts")
      .select("id, bank_name, account_number, ifsc_code, account_holder_name, branch_name")
      .eq("employee_id", payslip.employee_id)
      .eq("is_primary", true)
      .is("deleted_at", null)
      .maybeSingle()
      .then((res) => res.data),
    resolvePayslipSalaryComponents(
      supabase,
      payslip.employee_id,
      payroll.payroll_month,
      payrollItem?.salary_structure_id as string | null | undefined,
      breakdown,
    ),
    getPayslipBranding(supabase, organizationId),
    getEmployeeLeaveBalanceSnapshot(
      supabase,
      payslip.employee_id,
      getCurrentBalanceYear(leaveMonthKey),
      { month: payrollMonthNum, year: payrollYear },
      organizationId,
    ).catch(() => null),
  ]);

  const statutory = parseStatutoryIds(components);

  const employerContributions = buildEmployerContributions(components, breakdown);
  const employerContributionTotal = employerContributions
    .filter((line) => !Array.isArray(breakdown.employerContributions) ||
      ["employer_pf", "employer_edli", "employer_pf_admin"].includes(line.code))
    .reduce((sum, line) => sum + line.amount, 0);

  const leaveBalances: PayslipDetail["leaveBalances"] = {
    casual: { usedInMonth: 0, balance: 0 },
    earned: { usedInMonth: 0, balance: 0 },
  };
  if (leaveSnapshots) {
    for (const code of LEAVE_BALANCE_CARD_CODES) {
      const row = leaveSnapshots.find((item) => item.leaveTypeCode === code);
      if (!row) continue;
      const entry = {
        usedInMonth: Number(row.monthUsedDays) || 0,
        balance: Number(row.balanceDays) || 0,
      };
      if (code === "CL") leaveBalances.casual = entry;
      if (code === "EL") leaveBalances.earned = entry;
    }
  }

  const payslipNumber = resolveDisplayedPayslipNumber({
    storedNumber: payslip.payslip_number,
    employeeCode: employee.employee_code,
    payrollMonth: payroll.payroll_month,
  });
  if (payslipNumber && payslipNumber !== payslip.payslip_number) {
    await persistOfficialPayslipNumber(payslip.id, payslipNumber);
  }

  const detail: PayslipDetail = {
    id: payslip.id,
    payslipNumber,
    issuedAt: payslip.issued_at,
    payrollMonth: payroll.payroll_month,
    payrollStatus: payroll.payroll_status,
    salaryCreditDate: schedule.salaryCreditDate,
    publishedAt: schedule.publishedAt,
    payrollGeneratedAt:
      payslip.payroll_generated_at ?? payroll.processed_at ?? payslip.issued_at,
    paymentMode: payslip.payment_mode ?? "Bank Transfer",
    transactionReference: payslip.transaction_reference ?? null,
    payslipVersion: payslip.payslip_version ?? PAYSLIP_VERSION,
    availability: access.availability,
    canEmployeeAccess: access.canEmployeeAccess,
    reviewMessage: access.reviewMessage,
    employee: {
      id: payslip.employee_id,
      employeeCode: employee.employee_code,
      firstName: employee.first_name,
      lastName: employee.last_name,
      email: employee.email,
      departmentName: department?.name ?? null,
      designationTitle: formatDesignationDisplay(designation?.title ?? null, {
        person: {
          employeeCode: employee.employee_code,
          firstName: employee.first_name,
          lastName: employee.last_name,
        },
        fallback: "",
      }) || null,
      employmentType: employmentType?.name ?? null,
      branchName: branch?.name ?? null,
      dateOfJoining: employee.date_of_joining,
      pan: statutory.pan,
      uan: statutory.uan,
      pfNumber: statutory.pfNumber,
    },
    organization: {
      name: branding.companyName,
      addressLines: branding.addressLines,
      logoUrl: branding.logoUrl,
      email: branding.email,
      phone: branding.phone,
      footerMessage: branding.footerMessage,
      gstNumber: branding.gstNumber,
      cin: branding.cin,
    },
    currencyCode: branding.currencyCode,
    basicSalary: Number(payrollItem?.basic_salary ?? 0),
    totalAllowances: Number(payrollItem?.total_allowances ?? 0),
    totalDeductions: Number(payrollItem?.total_deductions ?? 0),
    grossSalary: Number(payrollItem?.gross_salary ?? 0),
    netSalary: Number(payrollItem?.net_salary ?? 0),
    totalEarnings: 0,
    employerContributionTotal,
    breakdown,
    employerContributions,
    bankAccount: await (async () => {
      const isReleased = Boolean(payslip.published_at || payslip.email_sent_at);
      const resolved = resolvePayslipBankAccount(breakdown, bankAccount, isReleased);
      if (!resolved) return null;
      const { resolveMissingBankBranch } = await import(
        "@/lib/payroll/services/ifsc-branch-lookup"
      );
      const enriched = await resolveMissingBankBranch(resolved, {
        bankAccountId: bankAccount?.id,
      });
      return {
        bankName: enriched.bankName || resolved.bankName,
        accountNumberMasked: resolved.accountNumber,
        ifscCode: enriched.ifscCode
          ? String(enriched.ifscCode).trim().toUpperCase()
          : resolved.ifscCode,
        accountHolderName: resolved.accountHolderName,
        branchName: enriched.branchName ?? resolved.branchName,
      };
    })(),
    leaveBalances,
    storagePath: payslip.storage_path ?? null,
  };

  detail.totalEarnings = totalEarnings(detail);
  return detail;
}
