import { addDays, differenceInCalendarDays, format, parseISO } from "date-fns";

import type {
  HrPayrollAdjustments,
  PayrollBreakdown,
  PayrollBreakdownLine,
  PayrollItemLifecycleStatus,
  SalaryComponents,
} from "@/types/payroll";
import type { WorkingDaysCalculation } from "@/types/payroll-settings";
import type { LeaveCalendarContext } from "@/lib/leave/services/leave-calendar-engine";
import {
  calendarDaysInYearMonth,
} from "@/lib/payroll/salary-structure-period";
import {
  countPayrollEligibleWorkingDays,
  resolvePayrollApplicablePeriod,
  type PayrollApplicablePeriod,
} from "@/lib/payroll/payroll-period";
import {
  buildStandardEarningsLines,
  PF_CONTRIBUTION_EFFECTIVE_DATE,
  PF_WAGE_CEILING_FROM_SEP_17_2026,
  PF_WAGE_CEILING_BEFORE_SEP_17_2026,
  resolveSalaryBreakdownFromStructure,
} from "@/lib/payroll/salary-structure-breakdown";
import { formatCurrency, roundCurrency } from "@/lib/payroll/services/payroll-utils";

export type SalaryStructureRow = {
  id: string;
  employee_id: string;
  basic_salary: number | string;
  hra_amount: number | string;
  transport_allowance: number | string;
  other_allowances: number | string;
  tax_deduction: number | string;
  other_deductions: number | string;
  gross_salary: number | string;
  net_salary: number | string;
  components: Record<string, unknown> | null;
  /** Inclusive effective window for mid-month blends. */
  effective_from?: string | null;
  effective_to?: string | null;
};

export type SalaryStructureSegment = {
  salaryStructureId: string;
  startDate: string;
  endDate: string;
  calendarDays: number;
  monthlyGrossSalary: number;
  dailyRate: number;
  segmentGross: number;
  structure: SalaryStructureRow;
  paidDays?: number;
  payableGross?: number;
};

export type AttendanceSummary = {
  presentDays: number;
  absentDays: number;
  halfDays: number;
  onLeaveDays: number;
  weekOffDays: number;
  holidayDays: number;
  overtimeHours: number;
  lateDays: number;
  sandwichLopDays?: number;
  /** Paid yyyy-MM-dd dates after holiday overlay; used to split mid-month salary. */
  paidDates?: string[];
};

export type LeaveMonthSummary = {
  lopDays: number;
  paidLeaveDays: number;
  /** Display split of paid leave (CL); included in paidLeaveDays for the formula. */
  clDays?: number;
  /** Display split of paid leave (EL); included in paidLeaveDays for the formula. */
  elDays?: number;
  /** Display-only CL dates. Not used by the salary formula. */
  clDates?: string[];
  /** Display-only EL dates. Not used by the salary formula. */
  elDates?: string[];
  sandwichDates?: string[];
};

export type BonusRow = { amount: number | string; bonus_type: string };
export type ReimbursementRow = { amount: number | string; category: string };

export type PayrollCalcSettings = {
  workingDaysCalculation?: WorkingDaysCalculation;
  lossOfPayDeduction?: boolean;
  halfDayDeduction?: boolean;
  paidLeaveDeduction?: boolean;
  salaryComponents?: {
    pf?: boolean;
    esi?: boolean;
    professionalTax?: boolean;
    incomeTax?: boolean;
  };
};

export type PayrollCalculationInput = {
  month: number;
  year: number;
  salaryStructure: SalaryStructureRow | null;
  /**
   * All salary structures overlapping the payroll month (ordered any way).
   * When more than one covers the applicable period, gross is day-weighted
   * using calendar days in the payroll month (monthly ÷ days-in-month per segment).
   */
  salaryStructures?: SalaryStructureRow[] | null;
  attendance: AttendanceSummary;
  leaveLopDays?: number;
  leaveSummary?: LeaveMonthSummary;
  bonuses: BonusRow[];
  reimbursements: ReimbursementRow[];
  adjustments?: HrPayrollAdjustments | null;
  settings?: PayrollCalcSettings;
  /** Payroll preview boundary (defaults to today in business timezone). */
  asOfDate?: Date;
  joiningDate?: string | null;
  calendar?: LeaveCalendarContext;
};

export type PayrollCalculationResult = {
  basicSalary: number;
  totalAllowances: number;
  totalDeductions: number;
  grossSalary: number;
  netSalary: number;
  breakdown: PayrollBreakdown;
};

function num(value: number | string | null | undefined): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Deductions reduced first when gross cannot cover the calculated total (attendance LOP is most variable). */
const DEDUCTION_REDUCE_ORDER = [
  "lop",
  "hr_additional_deduction",
  "other_ded",
  "income_tax",
  "pt",
  "esi",
  "pf",
] as const;

function sanitizeCurrencyAmount(value: number | string | null | undefined): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 0;
  return parsed;
}

function normalizeBreakdownLines(lines: PayrollBreakdownLine[]): PayrollBreakdownLine[] {
  return lines
    .map((line) => ({
      ...line,
      amount: roundCurrency(Math.max(0, sanitizeCurrencyAmount(line.amount))),
    }))
    .filter((line) => line.amount > 0);
}

function reduceDeductionsToFitGross(
  deductions: PayrollBreakdownLine[],
  grossSalary: number,
): PayrollBreakdownLine[] {
  let lines = normalizeBreakdownLines(deductions);
  let total = roundCurrency(lines.reduce((sum, line) => sum + line.amount, 0));
  if (total <= grossSalary) return lines;

  let excess = roundCurrency(total - grossSalary);
  for (const code of DEDUCTION_REDUCE_ORDER) {
    if (excess <= 0) break;
    const index = lines.findIndex((line) => line.code === code);
    if (index < 0) continue;
    const reduceBy = Math.min(lines[index].amount, excess);
    lines[index] = {
      ...lines[index],
      amount: roundCurrency(lines[index].amount - reduceBy),
    };
    excess = roundCurrency(excess - reduceBy);
  }

  lines = lines.filter((line) => line.amount > 0);
  total = roundCurrency(lines.reduce((sum, line) => sum + line.amount, 0));
  if (total <= grossSalary) return lines;

  let remaining = roundCurrency(total - grossSalary);
  const largestFirst = [...lines].sort((a, b) => b.amount - a.amount);
  for (const line of largestFirst) {
    if (remaining <= 0) break;
    const index = lines.findIndex((entry) => entry.code === line.code);
    if (index < 0) continue;
    const reduceBy = Math.min(lines[index].amount, remaining);
    lines[index] = {
      ...lines[index],
      amount: roundCurrency(lines[index].amount - reduceBy),
    };
    remaining = roundCurrency(remaining - reduceBy);
  }

  return lines.filter((line) => line.amount > 0);
}

/**
 * LOP days are excluded from paid working days (Excel Total Working Days).
 * The LOP line remains on the breakdown for display but must not reduce net again.
 */
function deductionsForNetPay(lines: PayrollBreakdownLine[]): PayrollBreakdownLine[] {
  return lines.filter((line) => line.code !== "lop");
}

/**
 * Ensures payroll item amounts satisfy payroll_items DB checks:
 * - all amounts >= 0
 * - net_salary = gross_salary - total_deductions
 */
export function normalizePayrollCalculationResult(
  result: PayrollCalculationResult,
): PayrollCalculationResult {
  const grossSalary = roundCurrency(Math.max(0, sanitizeCurrencyAmount(result.grossSalary)));
  const basicSalary = roundCurrency(Math.max(0, sanitizeCurrencyAmount(result.basicSalary)));
  const earnings = normalizeBreakdownLines(result.breakdown.earnings ?? []);
  const allDeductionLines = normalizeBreakdownLines(result.breakdown.deductions ?? []);
  const lopLines = allDeductionLines.filter((line) => line.code === "lop");
  const netDeductions = reduceDeductionsToFitGross(
    deductionsForNetPay(allDeductionLines),
    grossSalary,
  );

  let totalDeductions = roundCurrency(
    netDeductions.reduce((sum, line) => sum + line.amount, 0),
  );
  totalDeductions = roundCurrency(Math.min(totalDeductions, grossSalary));
  let netSalary = roundCurrency(grossSalary - totalDeductions);

  if (netSalary < 0) {
    totalDeductions = grossSalary;
    netSalary = 0;
  }

  // Reconcile any rounding drift so net_salary = gross_salary - total_deductions exactly.
  if (roundCurrency(grossSalary - totalDeductions) !== netSalary) {
    totalDeductions = roundCurrency(grossSalary - netSalary);
  }

  const totalAllowances = roundCurrency(Math.max(0, sanitizeCurrencyAmount(result.totalAllowances)));

  return {
    basicSalary,
    totalAllowances,
    totalDeductions,
    grossSalary,
    netSalary,
    breakdown: {
      ...result.breakdown,
      earnings,
      deductions: [...netDeductions, ...lopLines].filter((line) => line.amount > 0),
    },
  };
}

function parseComponents(raw: Record<string, unknown> | null): SalaryComponents {
  if (!raw) return {};
  return {
    specialAllowance: num(raw.specialAllowance as number),
    medical: num(raw.medical as number),
    pf: num(raw.pf as number),
    esi: num(raw.esi as number),
    professionalTax: num(raw.professionalTax as number),
    incomeTax: num(raw.incomeTax as number),
    other: num(raw.other as number),
    pfEligible: typeof raw.pfEligible === "boolean" ? raw.pfEligible : undefined,
    pfBasicWage: typeof raw.pfBasicWage === "number" ? num(raw.pfBasicWage) : undefined,
    pfDaWage: typeof raw.pfDaWage === "number" ? num(raw.pfDaWage) : undefined,
    pfWagesConfirmed:
      typeof raw.pfWagesConfirmed === "boolean" ? raw.pfWagesConfirmed : undefined,
    pfPreviouslyMember:
      typeof raw.pfPreviouslyMember === "boolean" ? raw.pfPreviouslyMember : undefined,
    epsMember: typeof raw.epsMember === "boolean" ? raw.epsMember : undefined,
  };
}

export function calendarDaysInMonth(month: number, year: number): number {
  return calendarDaysInYearMonth(month, year);
}

export const LATE_ENTRIES_PER_HALF_DAY_LOP = 3;

export function lateEntryPenaltyDays(lateDays: number): number {
  if (!(lateDays > 0)) return 0;
  return Math.floor(lateDays / LATE_ENTRIES_PER_HALF_DAY_LOP) * 0.5;
}

function resolveClosedPayrollWorkingDays(
  month: number,
  year: number,
  attendance: AttendanceSummary,
  calculation: WorkingDaysCalculation | undefined,
): number {
  const calendarDays = calendarDaysInMonth(month, year);
  if (calculation === "fixed_30") return 30;
  if (calculation === "working_days") {
    return Math.max(
      1,
      calendarDays - attendance.weekOffDays - attendance.holidayDays,
    );
  }
  return calendarDays;
}

export function resolvePayrollWorkingDays(
  month: number,
  year: number,
  attendance: AttendanceSummary,
  calculation: WorkingDaysCalculation | undefined,
  options?: {
    period?: PayrollApplicablePeriod;
    calendar?: LeaveCalendarContext;
    asOfDate?: Date;
    joiningDate?: string | null;
  },
): number {
  const period =
    options?.period ??
    resolvePayrollApplicablePeriod(month, year, {
      today: options?.asOfDate,
      joiningDate: options?.joiningDate,
    });

  if (period.kind === "future" || period.periodStart > period.periodEnd) {
    return 0;
  }

  if (!period.isClosed) {
    if (options?.calendar) {
      return countPayrollEligibleWorkingDays(
        period.periodStart,
        period.periodEnd,
        options.calendar,
      );
    }
    return Math.max(0, period.periodEnd >= period.periodStart ? 
      // Fallback without calendar: elapsed calendar days in the applicable window.
      Math.ceil(
        (new Date(`${period.periodEnd}T00:00:00.000Z`).getTime() -
          new Date(`${period.periodStart}T00:00:00.000Z`).getTime()) /
          86400000,
      ) + 1 : 0);
  }

  return resolveClosedPayrollWorkingDays(month, year, attendance, calculation);
}

/**
 * Excel payroll daily-rate denominator is calendar days in the payroll month
 * (30 in September, 31 in October). Kept as 30 only as a September-compatible alias.
 */
export const EXCEL_PAYROLL_DAY_DENOMINATOR = 30;

export function excelPayrollDayDenominator(month: number, year: number): number {
  return calendarDaysInYearMonth(month, year);
}

function inclusiveCalendarDays(startDate: string, endDate: string): number {
  if (startDate > endDate) return 0;
  const start = parseISO(startDate.slice(0, 10));
  const end = parseISO(endDate.slice(0, 10));
  return differenceInCalendarDays(end, start) + 1;
}

function structureCoversDay(
  structure: SalaryStructureRow,
  day: string,
): boolean {
  const from = (structure.effective_from ?? "").slice(0, 10);
  const to = structure.effective_to?.slice(0, 10) ?? null;
  if (!from) return true;
  if (from > day) return false;
  if (to != null && to < day) return false;
  return true;
}

function dayDenominatorForPeriod(periodStart: string, periodEnd: string): number {
  const end = periodEnd.slice(0, 10);
  const year = Number(end.slice(0, 4));
  const month = Number(end.slice(5, 7));
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1) {
    return EXCEL_PAYROLL_DAY_DENOMINATOR;
  }
  return excelPayrollDayDenominator(month, year);
}

/**
 * Build day-weighted salary segments for an applicable payroll period.
 * Daily rate per segment = monthly gross ÷ calendar days in that month.
 */
export function buildSalaryStructureSegments(
  structures: SalaryStructureRow[],
  periodStart: string,
  periodEnd: string,
  dayDenominator?: number,
): SalaryStructureSegment[] {
  if (periodStart > periodEnd || structures.length === 0) return [];
  const denominator = dayDenominator ?? dayDenominatorForPeriod(periodStart, periodEnd);

  const dated = structures
    .filter((row) => row.effective_from)
    .slice()
    .sort((a, b) =>
      String(a.effective_from).slice(0, 10).localeCompare(String(b.effective_from).slice(0, 10)),
    );

  const pool = dated.length > 0 ? dated : structures;
  const boundaries = new Set<string>([periodStart.slice(0, 10)]);
  for (const row of pool) {
    const from = row.effective_from?.slice(0, 10);
    if (from && from > periodStart && from <= periodEnd) {
      boundaries.add(from);
    }
    const to = row.effective_to?.slice(0, 10);
    if (to && to >= periodStart && to < periodEnd) {
      const next = format(addDays(parseISO(to), 1), "yyyy-MM-dd");
      if (next <= periodEnd) boundaries.add(next);
    }
  }
  const starts = Array.from(boundaries).sort();
  const segments: SalaryStructureSegment[] = [];

  for (let i = 0; i < starts.length; i += 1) {
    const startDate = starts[i]!;
    const endDate =
      i + 1 < starts.length
        ? format(addDays(parseISO(starts[i + 1]!), -1), "yyyy-MM-dd")
        : periodEnd.slice(0, 10);
    if (startDate > endDate) continue;

    const active =
      pool
        .filter((row) => structureCoversDay(row, startDate))
        .sort((a, b) =>
          String(b.effective_from ?? "").localeCompare(String(a.effective_from ?? "")),
        )[0] ?? null;
    if (!active) continue;

    const split = resolveSalaryBreakdownFromStructure(active);
    const fromComponents = split.basic + split.hra + split.lta + split.special;
    // Prefer stored gross when present (canonical).
    const monthly = roundCurrency(
      num(active.gross_salary) > 0 ? num(active.gross_salary) : fromComponents,
    );
    const calendarDays = inclusiveCalendarDays(startDate, endDate);
    const dailyRate = roundCurrency(monthly / denominator);
    const segmentGross = roundCurrency((monthly / denominator) * calendarDays);

    segments.push({
      salaryStructureId: active.id,
      startDate,
      endDate,
      calendarDays,
      monthlyGrossSalary: monthly,
      dailyRate,
      segmentGross,
      structure: active,
    });
  }

  // Merge adjacent identical structures
  const merged: SalaryStructureSegment[] = [];
  for (const segment of segments) {
    const prev = merged[merged.length - 1];
    if (prev && prev.salaryStructureId === segment.salaryStructureId) {
      prev.endDate = segment.endDate;
      prev.calendarDays += segment.calendarDays;
      prev.segmentGross = roundCurrency(prev.segmentGross + segment.segmentGross);
    } else {
      merged.push({ ...segment });
    }
  }
  return merged;
}

export function formatSalarySegmentNote(segment: SalaryStructureSegment): string {
  const paid = segment.paidDays;
  const payable = segment.payableGross;
  if (paid != null && payable != null) {
    return `${segment.startDate}–${segment.endDate}: ${formatCurrency(segment.monthlyGrossSalary)}/mo × ${paid} paid day(s) @ ${formatCurrency(segment.dailyRate)}/day = ${formatCurrency(payable)}`;
  }
  return `${segment.startDate}–${segment.endDate}: ${formatCurrency(segment.monthlyGrossSalary)}/mo × ${segment.calendarDays} day(s) @ ${formatCurrency(segment.dailyRate)}/day = ${formatCurrency(segment.segmentGross)}`;
}

/** Karnataka PT slabs used by the Excel September payroll sheet (Feb adjustment from policy). */
export function resolveProfessionalTaxForMonthlySalary(
  monthlyGrossSalary: number,
  month: number,
): number {
  if (!(monthlyGrossSalary >= 25_000)) return 0;
  return month === 2 ? 300 : 200;
}

/** Denominator for daily rate — Salary / calendar days in the payroll month. */
function resolveDailyRateWorkingDays(
  month: number,
  year: number,
  attendance: AttendanceSummary,
  calculation: WorkingDaysCalculation | undefined,
  options?: {
    period?: PayrollApplicablePeriod;
    calendar?: LeaveCalendarContext;
    asOfDate?: Date;
    joiningDate?: string | null;
  },
): number {
  void attendance;
  void calculation;
  void options?.calendar;
  const period =
    options?.period ??
    resolvePayrollApplicablePeriod(month, year, {
      today: options?.asOfDate,
      joiningDate: options?.joiningDate,
    });

  if (period.kind === "future" || period.periodStart > period.periodEnd) {
    return 0;
  }

  return excelPayrollDayDenominator(month, year);
}

/**
 * Excel total working / paid days (exact):
 * Present + Holiday + CL + EL
 *
 * LOP and Absent do not count.
 * week_off is NOT added (Sundays/other offs count only when marked as Holiday/H).
 * Half-day attendance is treated as one paid day for payroll.
 * Paid leave (CL/EL) comes from approved leave summary (or on_leave fallback).
 */
export function computeExcelPaidWorkingDays(
  attendance: AttendanceSummary,
  leave: LeaveMonthSummary,
): number {
  const paidLeaveDays =
    leave.paidLeaveDays > 0
      ? leave.paidLeaveDays
      : leave.lopDays > 0
        ? 0
        : attendance.onLeaveDays;
  return roundCurrency(
    attendance.presentDays +
      attendance.halfDays +
      attendance.holidayDays +
      paidLeaveDays,
  );
}

function computePresentPaidDays(
  attendance: AttendanceSummary,
  leave: LeaveMonthSummary,
  period: PayrollApplicablePeriod,
): number {
  if (period.kind === "future" || period.periodStart > period.periodEnd) {
    return 0;
  }
  return computeExcelPaidWorkingDays(attendance, leave);
}

function proratePayrollComponentAmount(amount: number, factor: number): number {
  if (!(amount > 0) || !(factor > 0)) return 0;
  return roundCurrency(amount * factor);
}

function prorateEarningsLines(
  lines: PayrollBreakdownLine[],
  factor: number,
): PayrollBreakdownLine[] {
  return lines
    .map((line) => ({
      ...line,
      amount: proratePayrollComponentAmount(line.amount, factor),
    }))
    .filter((line) => line.amount > 0);
}

/**
 * Display LOP = recorded LOP leave only (src:LOP). Absent, half-day, late, and
 * sandwich days are not LOP — they simply do not count as paid working days.
 */
export function resolveLopDays(input: {
  attendance: AttendanceSummary;
  leaveLopDays: number;
  paidLeaveDays: number;
  settings?: PayrollCalcSettings;
  lopDaysOverride?: number | null;
}): number {
  void input.attendance;
  void input.paidLeaveDays;
  if (input.lopDaysOverride != null && Number.isFinite(input.lopDaysOverride)) {
    return Math.max(0, roundCurrency(input.lopDaysOverride));
  }
  if (input.settings?.lossOfPayDeduction === false) {
    return 0;
  }
  return Math.max(0, roundCurrency(input.leaveLopDays));
}

function countPaidDatesInRange(
  dates: string[] | undefined,
  startDate: string,
  endDate: string,
): number {
  if (!dates?.length) return 0;
  const start = startDate.slice(0, 10);
  const end = endDate.slice(0, 10);
  return dates.filter((date) => date >= start && date <= end).length;
}

function emptyAttendanceBreakdown(
  workingDays: number,
  attendance: AttendanceSummary,
  leave: LeaveMonthSummary,
  lopDays: number,
  period: PayrollApplicablePeriod,
  options?: {
    dailyRate?: number;
    monthlyGrossSalary?: number;
    lopDeductionAmount?: number;
  },
) {
  return {
    workingDays,
    presentDays: attendance.presentDays,
    absentDays: attendance.absentDays,
    lopDays,
    leaveLopDays: leave.lopDays,
    overtimeHours: 0,
    leaveDays: attendance.onLeaveDays,
    paidDays: Math.min(workingDays, computePresentPaidDays(attendance, leave, period)),
    paidLeaveDays: leave.paidLeaveDays,
    clDays: leave.clDays ?? 0,
    elDays: leave.elDays ?? 0,
    clDates: leave.clDates ?? [],
    elDates: leave.elDates ?? [],
    holidayCount: attendance.holidayDays,
    weekOffDays: attendance.weekOffDays,
    dailyRate: options?.dailyRate,
    monthlyGrossSalary: options?.monthlyGrossSalary,
    lopDeductionAmount: options?.lopDeductionAmount,
  };
}

function isPayrollReimbursementLineCode(code: string): boolean {
  const normalized = code.toLowerCase();
  return (
    normalized.startsWith("reimb_") ||
    normalized === "hr_reimbursement" ||
    normalized === "reimbursement"
  );
}

function sumReimbursementLines(
  lines: Array<{ code: string; amount: number }>,
): number {
  return roundCurrency(
    lines
      .filter((line) => isPayrollReimbursementLineCode(line.code))
      .reduce((sum, line) => sum + line.amount, 0),
  );
}

function sumNonReimbursementLines(
  lines: Array<{ code: string; amount: number }>,
): number {
  return roundCurrency(
    lines
      .filter((line) => !isPayrollReimbursementLineCode(line.code))
      .reduce((sum, line) => sum + line.amount, 0),
  );
}

export function calculateEmployeePayroll(
  input: PayrollCalculationInput,
): PayrollCalculationResult {
  const { month, year, attendance, bonuses, reimbursements } = input;
  const leave: LeaveMonthSummary = input.leaveSummary ?? {
    lopDays: input.leaveLopDays ?? 0,
    paidLeaveDays: attendance.onLeaveDays,
  };
  const adjustments = input.adjustments ?? {};
  const period = resolvePayrollApplicablePeriod(month, year, {
    today: input.asOfDate,
    joiningDate: input.joiningDate,
  });
  const displayWorkingDays =
    period.kind === "future" || period.periodStart > period.periodEnd
      ? 0
      : excelPayrollDayDenominator(month, year);
  const lopDays = resolveLopDays({
    attendance,
    leaveLopDays: leave.lopDays,
    paidLeaveDays: leave.paidLeaveDays,
    settings: input.settings,
    lopDaysOverride: adjustments.lopDaysOverride,
  });
  const workingDaysForRate = resolveDailyRateWorkingDays(
    month,
    year,
    attendance,
    input.settings?.workingDaysCalculation,
    {
      period,
      calendar: input.calendar,
      asOfDate: input.asOfDate,
      joiningDate: input.joiningDate,
    },
  );

  const structurePool = (() => {
    const fromList = (input.salaryStructures ?? []).filter(Boolean);
    if (fromList.length > 0) return fromList;
    return input.salaryStructure ? [input.salaryStructure] : [];
  })();
  const salarySegments =
    period.kind === "future" || period.periodStart > period.periodEnd
      ? []
      : buildSalaryStructureSegments(
          structurePool,
          period.periodStart,
          period.periodEnd,
          displayWorkingDays,
        );
  const midMonthBlend = salarySegments.length > 1;
  const salaryStructure =
    (midMonthBlend
      ? salarySegments[salarySegments.length - 1]?.structure
      : null) ??
    input.salaryStructure ??
    salarySegments[0]?.structure ??
    null;

  const bonusEarnings = bonuses
    .map((bonus) => ({
      code: `bonus_${bonus.bonus_type}`,
      label: `Bonus (${bonus.bonus_type})`,
      amount: roundCurrency(num(bonus.amount)),
      type: "earning" as const,
    }))
    .filter((line) => line.amount > 0);

  // One aggregated reimbursement earning line — never per-category duplicates.
  const claimReimbursementTotal = roundCurrency(
    reimbursements.reduce((sum, claim) => sum + num(claim.amount), 0),
  );
  const reimbursementBreakdown = Object.entries(
    reimbursements.reduce<Record<string, number>>((acc, claim) => {
      const category = String(claim.category || "other");
      acc[category] = roundCurrency((acc[category] ?? 0) + num(claim.amount));
      return acc;
    }, {}),
  )
    .filter(([, amount]) => amount > 0)
    .map(([category, amount]) => ({ category, amount }));

  const reimbursementEarnings =
    claimReimbursementTotal > 0
      ? [
          {
            code: "reimbursement",
            label: "Reimbursement",
            amount: claimReimbursementTotal,
            type: "earning" as const,
          },
        ]
      : [];

  const extraEarnings = [...bonusEarnings, ...reimbursementEarnings];

  if (!salaryStructure) {
    const reimbTotal = sumReimbursementLines(extraEarnings);
    const salaryExtras = sumNonReimbursementLines(extraEarnings);
    const extraReimb = Math.max(0, roundCurrency(adjustments.reimbursements ?? 0));
    const totalReimbursement = roundCurrency(reimbTotal + extraReimb);
    return normalizePayrollCalculationResult({
      basicSalary: 0,
      totalAllowances: totalReimbursement,
      totalDeductions: 0,
      grossSalary: salaryExtras,
      netSalary: salaryExtras,
      breakdown: {
        earnings: extraEarnings,
        deductions: [],
        attendance: emptyAttendanceBreakdown(
          displayWorkingDays,
          attendance,
          leave,
          lopDays,
          period,
        ),
        notes: extraEarnings.length
          ? ["No salary structure configured. Totals include bonuses and expense claims."]
          : ["No salary structure configured"],
        reimbursementBreakdown:
          reimbursementBreakdown.length > 0 ? reimbursementBreakdown : undefined,
        hrAdjustments: adjustments,
        payrollLifecycle: { itemStatus: "draft" },
      },
    });
  }

  const components = parseComponents(salaryStructure.components);
  const split = resolveSalaryBreakdownFromStructure(salaryStructure);
  const basic = split.basic;
  const hra = split.hra;
  const lta = split.lta;
  const specialAllowance = split.special;
  const salaryGross = roundCurrency(basic + hra + lta + specialAllowance);

  const statutory = input.settings?.salaryComponents;
  const payrollMonthKey = `${year}-${String(month).padStart(2, "0")}-01`;
  const pfEffective = payrollMonthKey >= PF_CONTRIBUTION_EFFECTIVE_DATE;
  const pfPausedForNovember = payrollMonthKey === "2026-11-01";
  const pfCeiling = pfEffective
    ? PF_WAGE_CEILING_FROM_SEP_17_2026
    : PF_WAGE_CEILING_BEFORE_SEP_17_2026;
  const legacyPfConfigured = (components.pf ?? 0) > 0;
  const pfPreviouslyMember = components.pfPreviouslyMember ?? legacyPfConfigured;
  const pfConfigured = components.pfEligible ?? legacyPfConfigured;
  const pfStatutoryEnabled = statutory?.pf !== false;
  const pfBasicWage = Math.max(0, components.pfBasicWage ?? num(salaryStructure.basic_salary));
  const pfDaWage = Math.max(0, components.pfDaWage ?? 0);
  const monthlyPfWages = roundCurrency(pfBasicWage + pfDaWage);
  const pfEligible =
    pfStatutoryEnabled && pfConfigured && (pfPreviouslyMember || monthlyPfWages <= pfCeiling);
  const pf = pfPausedForNovember
    ? 0
    : !pfEffective
    ? (pfStatutoryEnabled ? (components.pf ?? 0) : 0)
    : 0;
  const esi = statutory?.esi === false ? 0 : (components.esi ?? 0);
  const professionalTax =
    statutory?.professionalTax === false
      ? 0
      : resolveProfessionalTaxForMonthlySalary(
          midMonthBlend &&
            salarySegments[0] &&
            salarySegments[0].monthlyGrossSalary < 25_000
            ? salarySegments[0].monthlyGrossSalary
            : salaryGross,
          month,
        );
  const structureTds =
    statutory?.incomeTax === false ? 0 : (components.incomeTax ?? 0);
  const structureOtherDeduction = components.other ?? 0;

  // Daily rate = monthly salary ÷ calendar days in the month (Excel sheet).
  // Payable gross = daily rate × paid days (Present + Holiday + CL + EL).
  // Mid-month revision: each salary period uses its own monthly rate × paid days
  // in that period (e.g. 1–13 @ probation, 14–31 @ full-time).
  const salaryWindowClosed =
    period.kind === "future" || period.periodStart > period.periodEnd;
  const paidWorkingDays = salaryWindowClosed
    ? 0
    : Math.min(displayWorkingDays, computePresentPaidDays(attendance, leave, period));
  const hasPaidDates = (attendance.paidDates?.length ?? 0) > 0;
  let remainingPaidDays = paidWorkingDays;
  if (midMonthBlend && !salaryWindowClosed) {
    for (const segment of salarySegments) {
      const paidInSegment = hasPaidDates
        ? countPaidDatesInRange(attendance.paidDates, segment.startDate, segment.endDate)
        : Math.min(segment.calendarDays, Math.max(0, remainingPaidDays));
      if (!hasPaidDates) {
        remainingPaidDays = Math.max(0, remainingPaidDays - paidInSegment);
      }
      segment.paidDays = paidInSegment;
      segment.payableGross = roundCurrency(
        workingDaysForRate > 0
          ? (segment.monthlyGrossSalary / workingDaysForRate) * paidInSegment
          : 0,
      );
    }
  }
  const blendedGrossBeforeLop = midMonthBlend
    ? roundCurrency(
        salarySegments.reduce((sum, segment) => sum + segment.segmentGross, 0),
      )
    : salaryGross;
  const totalSegmentDays = midMonthBlend
    ? salarySegments.reduce((sum, segment) => sum + segment.calendarDays, 0)
    : workingDaysForRate;
  const rawPerDay =
    midMonthBlend
      ? totalSegmentDays > 0
        ? blendedGrossBeforeLop / totalSegmentDays
        : 0
      : workingDaysForRate > 0
        ? salaryGross / workingDaysForRate
        : 0;
  const perDay = roundCurrency(rawPerDay);
  const lopDeduction = salaryWindowClosed
    ? 0
    : roundCurrency(rawPerDay * lopDays);
  const payableGross = salaryWindowClosed
    ? 0
    : midMonthBlend
      ? roundCurrency(
          salarySegments.reduce((sum, segment) => sum + (segment.payableGross ?? 0), 0),
        )
      : roundCurrency(
          Math.max(
            0,
            workingDaysForRate > 0
              ? (salaryGross / workingDaysForRate) * paidWorkingDays
              : 0,
          ),
        );
  const earningsScaleGross = salaryGross;
  const prorateFactor =
    earningsScaleGross > 0 ? payableGross / earningsScaleGross : 0;
  const proratedBasic = proratePayrollComponentAmount(basic, prorateFactor);
  const proratedHra = proratePayrollComponentAmount(hra, prorateFactor);
  const proratedLta = proratePayrollComponentAmount(lta, prorateFactor);
  const proratedSpecial = proratePayrollComponentAmount(specialAllowance, prorateFactor);
  // PF uses the full monthly Basic + DA wage basis. LOP reduces earned gross,
  // but does not prorate the monthly PF contribution. For a mid-month salary
  // structure change, weight each structure by its calendar days in the month.
  const pfWagesForSalaryPeriod = midMonthBlend
    ? salarySegments.reduce((sum, segment) => {
        const segmentComponents = parseComponents(segment.structure.components);
        const segmentBasic = Math.max(
          0,
          segmentComponents.pfBasicWage ?? num(segment.structure.basic_salary),
        );
        const segmentDa = Math.max(0, segmentComponents.pfDaWage ?? 0);
        return (
          sum +
          ((segmentBasic + segmentDa) / Math.max(1, workingDaysForRate)) *
            segment.calendarDays
        );
      }, 0)
    : monthlyPfWages;
  if (pfEffective && pfEligible && components.pfWagesConfirmed !== true) {
    throw new Error(
      "Confirm this employee’s monthly PF Basic + DA wages in the salary structure before calculating December 2026 or later payroll.",
    );
  }
  const pfWages = pfEffective && pfEligible
    ? Math.min(pfCeiling, Math.max(0, roundCurrency(pfWagesForSalaryPeriod)))
    : 0;
  const employeePf = pfEffective ? Math.round(pfWages * 0.12) : pf;
  const employerPfTotal = pfEffective ? Math.round(pfWages * 0.12) : 0;
  const epsEligible = components.epsMember ?? false;
  const epsWages = pfEffective && pfEligible && epsEligible
    ? Math.min(pfCeiling, pfWages)
    : 0;
  const epsContribution = Math.round(epsWages * 0.0833);
  const employerEpf = Math.max(0, employerPfTotal - epsContribution);
  const edli = pfEffective && pfEligible ? Math.round(pfWages * 0.005) : 0;
  const pfAdminCharge = pfEffective && pfEligible ? Math.round(pfWages * 0.005) : 0;

  const tds =
    adjustments.tdsOverride != null && Number.isFinite(adjustments.tdsOverride)
      ? Math.max(0, roundCurrency(adjustments.tdsOverride))
      : structureTds;
  const otherDeduction =
    adjustments.otherDeductionsOverride != null &&
    Number.isFinite(adjustments.otherDeductionsOverride)
      ? Math.max(0, roundCurrency(adjustments.otherDeductionsOverride))
      : structureOtherDeduction;

  const extraBonus = Math.max(0, roundCurrency(adjustments.bonus ?? 0));
  const incentive = Math.max(0, roundCurrency(adjustments.incentive ?? 0));
  const extraReimb = Math.max(0, roundCurrency(adjustments.reimbursements ?? 0));
  const additionalEarnings = Math.max(0, roundCurrency(adjustments.additionalEarnings ?? 0));
  const additionalDeductions = Math.max(0, roundCurrency(adjustments.additionalDeductions ?? 0));

  const earnings = midMonthBlend
    ? salarySegments
        .filter((segment) => (segment.payableGross ?? 0) > 0)
        .map((segment, index) => ({
          code: `salary_period_${index + 1}`,
          label: `Salary (${format(parseISO(segment.startDate), "d MMM")}–${format(parseISO(segment.endDate), "d MMM")} at ${formatCurrency(segment.monthlyGrossSalary)}/mo)`,
          amount: segment.payableGross ?? 0,
          type: "earning" as const,
        }))
    : prorateEarningsLines(buildStandardEarningsLines(split), prorateFactor);

  earnings.push(...extraEarnings);

  if (extraBonus > 0) {
    earnings.push({
      code: "hr_bonus",
      label: "Bonus (HR adjustment)",
      amount: extraBonus,
      type: "earning",
    });
  }
  if (incentive > 0) {
    earnings.push({
      code: "hr_incentive",
      label: "Incentive",
      amount: incentive,
      type: "earning",
    });
  }
  if (extraReimb > 0) {
    earnings.push({
      code: "hr_reimbursement",
      label: "Reimbursement (HR adjustment)",
      amount: extraReimb,
      type: "earning",
    });
  }
  if (additionalEarnings > 0) {
    earnings.push({
      code: "hr_additional_earning",
      label: "Additional earnings",
      amount: additionalEarnings,
      type: "earning",
    });
  }

  const deductions = [
    {
      code: "pf",
      label: pfEffective ? "Employee PF (12%)" : "Provident Fund (PF)",
      amount: employeePf,
      type: "deduction" as const,
    },
    { code: "esi", label: "Employee State Insurance (ESI)", amount: esi, type: "deduction" as const },
    {
      code: "pt",
      label: "Professional Tax",
      amount: professionalTax,
      type: "deduction" as const,
    },
    {
      code: "income_tax",
      label: "Tax Deducted at Source (TDS)",
      amount: tds,
      type: "deduction" as const,
    },
    {
      code: "other_ded",
      label: "Other Applicable Deductions",
      amount: otherDeduction,
      type: "deduction" as const,
    },
    {
      code: "lop",
      label: pfEffective ? "LOP (already reflected in gross earnings)" : "Loss of Pay (LOP)",
      amount: lopDeduction,
      type: "deduction" as const,
    },
  ];

  if (additionalDeductions > 0) {
    deductions.push({
      code: "hr_additional_deduction",
      label: "Additional deduction",
      amount: additionalDeductions,
      type: "deduction",
    });
  }

  const reimbFromClaims = sumReimbursementLines(extraEarnings);
  const salaryExtrasFromClaims = sumNonReimbursementLines(extraEarnings);

  const extraTotals = roundCurrency(
    salaryExtrasFromClaims + additionalEarnings,
  );
  const grossSalary = roundCurrency(payableGross + extraTotals);
  const totalDeductions = roundCurrency(
    deductions
      .filter((line) => line.amount > 0 && line.code !== "lop")
      .reduce((sum, line) => sum + line.amount, 0),
  );
  const netSalary = roundCurrency(grossSalary - totalDeductions);
  const employerContributions: PayrollBreakdownLine[] = pfEffective
    ? [
        { code: "employer_pf", label: "Employer PF (12%)", amount: employerPfTotal, type: "earning" as const },
        { code: "employer_epf", label: "Employer EPF", amount: employerEpf, type: "earning" as const },
        { code: "employer_eps", label: "Employer EPS", amount: epsContribution, type: "earning" as const },
        { code: "employer_edli", label: "EDLI", amount: edli, type: "earning" as const },
        { code: "employer_pf_admin", label: "EPF administrative charges", amount: pfAdminCharge, type: "earning" as const },
      ].filter((line) => line.amount > 0)
    : [];
  const totalAllowances = roundCurrency(
    Math.max(0, proratedHra + proratedLta + proratedSpecial) + extraReimb + reimbFromClaims,
  );

  const lifecycleStatus: PayrollItemLifecycleStatus = adjustments.itemStatus ?? "draft";

  return normalizePayrollCalculationResult({
    basicSalary: proratedBasic,
    totalAllowances,
    totalDeductions,
    grossSalary,
    netSalary,
    breakdown: {
      earnings: earnings.filter((line) => line.amount > 0),
      deductions: deductions.filter((line) => line.amount > 0),
      employerContributions,
      attendance: emptyAttendanceBreakdown(
        displayWorkingDays,
        attendance,
        leave,
        lopDays,
        period,
        {
          dailyRate: perDay,
          monthlyGrossSalary: midMonthBlend ? blendedGrossBeforeLop : salaryGross,
          lopDeductionAmount: lopDeduction,
        },
      ),
      salaryStructureSnapshot: {
        salaryStructureId: salaryStructure.id,
        basicSalary: basic,
        hraAmount: hra,
        transportAllowance: lta,
        otherAllowances: 0,
        components: {
          ...(salaryStructure.components ?? {}),
          specialAllowance,
          medical: 0,
          pf: employeePf,
          employeePf,
          employerPf: employerPfTotal,
          employer_epf: employerEpf,
          employer_eps: epsContribution,
          employer_edli: edli,
          employer_pf_admin: pfAdminCharge,
          pf_wages: pfWages,
          pfPreviouslyMember,
          pfEligible,
          pfBasicWage,
          pfDaWage,
          pfWagesConfirmed: components.pfWagesConfirmed ?? false,
          epsMember: epsEligible,
          esi,
          professionalTax,
          incomeTax: tds,
          other: otherDeduction,
        },
      },
      hrAdjustments: adjustments,
      payrollLifecycle: { itemStatus: lifecycleStatus },
      reimbursementBreakdown:
        reimbursementBreakdown.length > 0 ? reimbursementBreakdown : undefined,
      salarySegments: midMonthBlend
        ? salarySegments.map(({ structure: _structure, ...rest }) => rest)
        : undefined,
      notes: [
        midMonthBlend
          ? `Mid-month salary revision (daily rate = monthly ÷ ${displayWorkingDays} calendar days): ${salarySegments.map(formatSalarySegmentNote).join("; ")}.`
          : `Daily rate ${formatCurrency(roundCurrency(perDay))} (monthly ÷ ${displayWorkingDays} calendar days). Gross = daily rate × ${paidWorkingDays} paid day(s) (Present + Holiday + CL + EL).`,
        midMonthBlend
          ? `Reference salary if every calendar day were paid ${formatCurrency(blendedGrossBeforeLop)}; payable for ${paidWorkingDays} paid day(s) ${formatCurrency(payableGross)}.`
          : null,
        lopDays > 0
          ? `Recorded LOP ${lopDays} day(s) is unpaid and excluded from paid days (${formatCurrency(roundCurrency(lopDeduction))} at the applicable daily rate). Absent days are also unpaid but are not LOP.`
          : null,
      ].filter(Boolean) as string[],
    },
  });
}
