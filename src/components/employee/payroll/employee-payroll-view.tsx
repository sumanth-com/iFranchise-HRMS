"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { format, parseISO } from "date-fns";
import {
  Award,
  Banknote,
  CalendarDays,
  Check,
  Clock3,
  Download,
  FileText,
  Gift,
  Landmark,
  ReceiptText,
  Wallet,
} from "lucide-react";

import {
  EmployeeSectionCard,
  EmployeeStatCard,
} from "@/components/employee/dashboard/employee-module-primitives";
import { EmployeePayslipDrawer } from "@/components/employee/payroll/employee-payslip-drawer";
import { prefetchEmployeePayslipDetail } from "@/lib/payroll/payslip-detail-client-cache";
import { PaymentTimeline } from "@/components/employee/payroll/payment-timeline";
import { EarningsDeductionsTable } from "@/components/payroll/earnings-deductions-table";
import { Button, POLICY_HEADER_BUTTON_CLASS } from "@/components/common/button";
import { EMPLOYEE_ROUTES } from "@/lib/employee/constants";
import {
  BONUS_STATUS_LABELS,
  BONUS_TYPE_LABELS,
} from "@/lib/payroll/constants";
import {
  formatCurrency,
  formatPayrollMonthLabel,
  formatReadableAccountNumber,
  formatReadableIfsc,
} from "@/lib/payroll/services/payroll-utils";
import { useModuleSoftData } from "@/lib/perf/use-module-soft-data";
import type { EmployeePayrollData } from "@/types/employee-payroll";
import type {
  BonusItem,
  PayslipListItem,
} from "@/types/payroll";
import { cn } from "@/lib/utils";

const RECEIVED_PILL_CLASS =
  "inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-700 ring-1 ring-emerald-500/20 dark:bg-emerald-400/12 dark:text-emerald-300 dark:ring-emerald-400/25";

const PROCESSING_PILL_CLASS =
  "inline-flex items-center gap-1 rounded-full bg-sky-500/10 px-2.5 py-0.5 text-xs font-medium text-sky-700 ring-1 ring-sky-500/20 dark:bg-sky-400/12 dark:text-sky-300 dark:ring-sky-400/25";

const AWAITING_PILL_CLASS =
  "inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-800 ring-1 ring-amber-500/20 dark:bg-amber-400/12 dark:text-amber-300 dark:ring-amber-400/25";

const PAYSLIP_HISTORY_GRID =
  "grid w-full min-w-[40rem] grid-cols-[minmax(0,1fr)_minmax(0,1.55fr)_minmax(0,0.9fr)_minmax(0,0.8fr)_minmax(0,1.2fr)] items-center";

const PAYSLIP_HISTORY_HEADER_CELL =
  "h-11 px-4 py-3 text-xs font-semibold uppercase tracking-wide text-white";

const PAYSLIP_HISTORY_CELL = "min-w-0 px-4 py-2.5 text-sm";

function EmployeePayslipStatusPill({ row }: { row: PayslipListItem }) {
  if (row.canEmployeeAccess) {
    return (
      <span className={RECEIVED_PILL_CLASS}>
        <Check className="size-3" aria-hidden />
        Received
      </span>
    );
  }
  return <span className={PROCESSING_PILL_CLASS}>Processing</span>;
}

function fmtDate(value: string | null): string {
  if (!value) return "—";
  try {
    return format(parseISO(value.length === 7 ? `${value}-01` : value), "dd MMM yyyy");
  } catch {
    return "—";
  }
}

function fmtMonth(value: string): string {
  return formatPayrollMonthLabel(value);
}

function AwaitingHrPanel({
  title = "Awaiting HR",
  description,
}: {
  title?: string;
  description: string;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-border/80 bg-muted/20 px-5 py-10 text-center">
      <span className="mb-3 flex size-12 items-center justify-center rounded-2xl bg-amber-500/10 text-amber-700 ring-1 ring-amber-500/20 dark:text-amber-300">
        <Clock3 className="size-5" aria-hidden />
      </span>
      <p className="text-sm font-semibold tracking-tight text-foreground">{title}</p>
      <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-muted-foreground sm:text-sm">
        {description}
      </p>
    </div>
  );
}

export function EmployeePayrollView({
  data: serverData,
  policyHref = EMPLOYEE_ROUTES.payrollPolicy,
  showPolicyLink = true,
  showHeaderActions = true,
  showPageHeading = true,
  heading = "My Payroll",
  headingDescription = "View salary, payslips, earnings, deductions and payment history.",
  extraHeaderActions,
}: {
  data: EmployeePayrollData;
  policyHref?: string;
  showPolicyLink?: boolean;
  showHeaderActions?: boolean;
  showPageHeading?: boolean;
  heading?: string;
  headingDescription?: string;
  extraHeaderActions?: ReactNode;
}) {
  const data = useModuleSoftData(serverData, { moduleId: "employee-payroll" });
  const [activePayslipId, setActivePayslipId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const money = (value: number) => formatCurrency(value, data.currencyCode);
  const releasedPayslips = data.payslips;
  const latestPayslip = releasedPayslips[0] ?? null;
  const hasPublishedPayroll = Boolean(latestPayslip && data.latest?.canEmployeeAccess);
  const canOpenLatestPayslip = Boolean(latestPayslip?.canEmployeeAccess);

  function openPayslip(id: string) {
    // Start detail fetch immediately so the drawer can paint from cache/inflight.
    void prefetchEmployeePayslipDetail(id).catch(() => null);
    setActivePayslipId(id);
    setDrawerOpen(true);
  }

  const headerActions = showHeaderActions ? (
    <div className="flex shrink-0 items-center gap-2">
      <Button
        variant="outline"
        size="sm"
        className="gap-1.5"
        disabled={!canOpenLatestPayslip}
        onPointerEnter={() => latestPayslip && canOpenLatestPayslip && void prefetchEmployeePayslipDetail(latestPayslip.id).catch(() => null)}
        onFocus={() => latestPayslip && canOpenLatestPayslip && void prefetchEmployeePayslipDetail(latestPayslip.id).catch(() => null)}
        onClick={() => latestPayslip && canOpenLatestPayslip && openPayslip(latestPayslip.id)}
      >
        <Download className="size-4" />
        Latest Payslip
      </Button>
      {extraHeaderActions}
      {showPolicyLink ? (
        <Button
          variant="outline"
          size="sm"
          className={cn("gap-1.5", POLICY_HEADER_BUTTON_CLASS)}
          nativeButton={false}
          render={<Link href={policyHref} />}
        >
          <FileText className="size-4" />
          Payroll Policy
        </Button>
      ) : null}
    </div>
  ) : extraHeaderActions ? (
    <div className="flex shrink-0 items-center gap-2">{extraHeaderActions}</div>
  ) : null;

  const header = showPageHeading ? (
    <div>
      <div className="flex flex-nowrap items-center justify-between gap-3">
        <h1 className="min-w-0 truncate text-2xl font-semibold tracking-tight">{heading}</h1>
        {headerActions}
      </div>
      {headingDescription ? (
        <p className="mt-1 text-sm text-muted-foreground">{headingDescription}</p>
      ) : null}
    </div>
  ) : headerActions ? (
    <div className="flex items-center justify-end gap-2">{headerActions}</div>
  ) : null;

  const breakdown = data.displaySummary;
  const earnings = breakdown.earnings;
  const deductions = breakdown.deductions;
  const gross = breakdown.grossSalary;
  const totalDeductions = breakdown.totalDeductions;
  const net = breakdown.netSalary;

  return (
    <>
      {header}

      {data.pendingPromotion ? (
        <section className="relative overflow-hidden rounded-xl border border-amber-500/40 bg-gradient-to-br from-amber-500/15 via-card to-card px-4 py-4 shadow-sm dark:border-amber-400/45 dark:from-amber-500/20 dark:via-[#0a0f1c] dark:to-[#060914] dark:shadow-[0_0_24px_-8px_rgba(251,191,36,0.35)]">
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-0 left-0 w-1 bg-gradient-to-b from-amber-400 via-amber-500 to-orange-500"
          />
          <div className="relative flex items-start gap-3 pl-2">
            <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-700 ring-1 ring-amber-500/30 dark:bg-amber-400/15 dark:text-amber-300 dark:ring-amber-400/40">
              <Award className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold tracking-tight text-amber-950 dark:text-amber-200">
                Promotion pending approval
              </p>
              <p className="mt-1.5 text-sm leading-relaxed text-foreground/85 dark:text-white/90">
                {data.pendingPromotion.recommendedDesignation
                  ? `Proposed role: ${data.pendingPromotion.recommendedDesignation}. `
                  : null}
                {data.pendingPromotion.currentSalary != null &&
                data.pendingPromotion.recommendedSalary != null
                  ? `Proposed salary: ${money(data.pendingPromotion.currentSalary)} → ${money(
                      data.pendingPromotion.recommendedSalary,
                    )}. `
                  : data.pendingPromotion.recommendedSalary != null
                    ? `Proposed salary: ${money(data.pendingPromotion.recommendedSalary)}. `
                    : null}
                Payroll uses your current approved salary until the CEO approves this promotion.
              </p>
            </div>
          </div>
        </section>
      ) : null}

      {/* KPI cards — always visible; use — when no published figures */}
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <EmployeeStatCard
          label="Monthly Salary"
          value={
            data.salaryStructure?.grossSalary
              ? `${formatCurrency(
                  data.salaryStructure.grossSalary,
                  data.currencyCode,
                  Number.isInteger(data.salaryStructure.grossSalary) ? 0 : 2,
                )}/month`
              : "—"
          }
          hint="Fixed monthly salary"
          icon={Banknote}
          tone="violet"
          accent="text-violet-600 dark:text-violet-400"
          iconBg="bg-violet-500/10"
        />
        <EmployeeStatCard
          label="Net Salary"
          value={
            hasPublishedPayroll && data.kpis.currentNetSalary != null
              ? money(data.kpis.currentNetSalary)
              : "—"
          }
          hint={hasPublishedPayroll ? "Gross − deductions" : "Awaiting HR publish"}
          icon={Wallet}
          tone="emerald"
          accent="text-emerald-600 dark:text-emerald-400"
          iconBg="bg-emerald-500/10"
        />
        <EmployeeStatCard
          label="Last Payment"
          value={fmtDate(hasPublishedPayroll ? data.kpis.lastPaymentDate : null)}
          hint="2nd of every month"
          icon={CalendarDays}
          tone="sky"
          accent="text-sky-600 dark:text-sky-400"
          iconBg="bg-sky-500/10"
        />
        <EmployeeStatCard
          label="Total Deductions"
          value={hasPublishedPayroll ? money(totalDeductions) : "—"}
          hint="PF, PT, TDS, LOP"
          icon={ReceiptText}
          tone="amber"
          accent="text-amber-600 dark:text-amber-400"
          iconBg="bg-amber-500/10"
        />
      </section>

      <div className="grid gap-4 xl:grid-cols-3 xl:items-stretch">
        <EmployeeSectionCard
          className="h-full xl:col-span-2"
          title="Current Payroll Summary"
          description={
            hasPublishedPayroll && data.latest
              ? `${fmtMonth(data.latest.payrollMonth)} · Payslip ${data.latest.payslipNumber}`
              : "Payroll summary appears here after HR publishes your payslip."
          }
          action={
            hasPublishedPayroll && data.latest?.canEmployeeAccess ? (
              <span className={RECEIVED_PILL_CLASS}>
                <Check className="size-3" aria-hidden />
                Received
              </span>
            ) : hasPublishedPayroll ? (
              <span className={PROCESSING_PILL_CLASS}>Processing</span>
            ) : (
              <span className={AWAITING_PILL_CLASS}>
                <Clock3 className="size-3" aria-hidden />
                Awaiting HR
              </span>
            )
          }
          bodyClassName="flex h-full flex-col gap-4"
        >
          {hasPublishedPayroll ? (
            <>
              <EarningsDeductionsTable
                variant="dashboard"
                earnings={earnings}
                deductions={deductions}
                grossSalary={gross}
                totalDeductions={totalDeductions}
                money={money}
              />

              {breakdown.periodMonth !== null && breakdown.periodMonth >= "2026-11" && breakdown.employerContributions.length > 0 ? (
                <section className="rounded-xl border border-border bg-card p-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Employer contributions (company paid)
                  </h3>
                  <div className="mt-2 divide-y divide-border">
                    {breakdown.employerContributions.map((line) => (
                      <div key={line.code} className="flex items-center justify-between gap-3 py-2 text-sm">
                        <span>{line.label}</span><span className="tabular-nums">{money(line.amount)}</span>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

              <div className="mt-auto rounded-xl border border-border bg-card px-4 py-3">
                <div className="flex flex-wrap items-baseline justify-center gap-x-2 gap-y-1 text-sm font-semibold tabular-nums text-foreground">
                  <span>Gross Earning</span>
                  <span>{money(gross)}</span>
                  <span aria-hidden>−</span>
                  <span>Deductions</span>
                  <span>{money(totalDeductions)}</span>
                  <span aria-hidden>=</span>
                  <span>Net Salary</span>
                  <span className="text-emerald-600 dark:text-emerald-400">{money(net)}</span>
                </div>
              </div>
            </>
          ) : (
            <AwaitingHrPanel description="Your payroll is being processed. Current earnings, deductions, and net salary will appear here once HR publishes your payslip." />
          )}
        </EmployeeSectionCard>

        <EmployeeSectionCard
          className="h-full"
          bodyClassName="flex min-h-0 flex-1 flex-col"
          title="Payment Timeline"
          description={
            data.latestTimeline
              ? "Updates on the 2nd of every month, then HR review and payslip send."
              : "Timeline updates when payroll is published."
          }
        >
          {data.latestTimeline ? (
            <PaymentTimeline stages={data.latestTimeline.stages} />
          ) : (
            <AwaitingHrPanel
              title="No timeline yet"
              description="Payment stages will show here after HR releases your payslip for this period."
            />
          )}
        </EmployeeSectionCard>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 sm:items-stretch">
        <EmployeeSectionCard
          className="h-full"
          title="My Bonuses"
          description="Bonuses awarded to you and their status."
        >
          {data.bonuses.length > 0 ? (
            <ul className="divide-y">
              {data.bonuses.map((bonus: BonusItem) => (
                <li key={bonus.id} className="flex items-center gap-3 py-2.5">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-fuchsia-500/10 text-fuchsia-600 dark:text-fuchsia-400">
                    <Gift className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {BONUS_TYPE_LABELS[bonus.bonusType] ?? bonus.bonusType}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {fmtMonth(bonus.bonusMonth)}
                      {bonus.reason ? ` · ${bonus.reason}` : ""}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="text-sm font-semibold tabular-nums">{money(bonus.amount)}</p>
                    <p className="text-[11px] capitalize text-muted-foreground">
                      {BONUS_STATUS_LABELS[bonus.bonusStatus] ?? bonus.bonusStatus}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="py-6 text-center text-sm text-muted-foreground">
              No bonuses recorded yet.
            </p>
          )}
        </EmployeeSectionCard>

        <EmployeeSectionCard className="h-full" title="Bank Details">
          {data.bank ? (
            <div className="space-y-2.5">
              <div className="flex items-center gap-2.5">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <Landmark className="size-4" />
                </span>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{data.bank.bankName}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {formatReadableAccountNumber(data.bank.accountNumberMasked)} · {data.bank.accountType}
                  </p>
                </div>
              </div>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3">
                <Detail label="Bank Name" value={data.bank.bankName} />
                <Detail label="Account Holder Name" value={data.bank.accountHolderName} />
                <Detail
                  label="Account Number"
                  value={formatReadableAccountNumber(data.bank.accountNumberMasked)}
                />
                <Detail label="IFSC Code" value={formatReadableIfsc(data.bank.ifscCode)} />
                <Detail label="Bank Branch" value={data.bank.branchName} />
              </dl>
              <p className="pt-1 text-[11px] text-muted-foreground">
                To update bank details, please contact HR.
              </p>
            </div>
          ) : (
            <p className="py-6 text-center text-sm text-muted-foreground">
              No bank account details on file. Contact HR to update your salary account.
            </p>
          )}
        </EmployeeSectionCard>
      </div>

      <EmployeeSectionCard
        title="Payslip History"
        description="Your salary statements and their delivery status."
        bodyClassName="overflow-x-auto"
      >
        {releasedPayslips.length > 0 ? (
          <div role="table" aria-label="Payslip history" className="w-full">
            <div
              role="row"
              className={cn(
                PAYSLIP_HISTORY_GRID,
                "bg-blue-600 bg-gradient-to-r from-blue-600 to-violet-600",
              )}
            >
              <div role="columnheader" className={cn(PAYSLIP_HISTORY_HEADER_CELL, "text-left")}>
                Month
              </div>
              <div role="columnheader" className={cn(PAYSLIP_HISTORY_HEADER_CELL, "text-left")}>
                Payslip ID
              </div>
              <div role="columnheader" className={cn(PAYSLIP_HISTORY_HEADER_CELL, "text-right")}>
                Net Salary
              </div>
              <div role="columnheader" className={cn(PAYSLIP_HISTORY_HEADER_CELL, "text-center")}>
                Status
              </div>
              <div role="columnheader" className={cn(PAYSLIP_HISTORY_HEADER_CELL, "text-right")}>
                Actions
              </div>
            </div>
            {releasedPayslips.map((row: PayslipListItem) => (
              <div
                key={row.id}
                role="row"
                className={cn(PAYSLIP_HISTORY_GRID, "border-b last:border-0")}
              >
                <div role="cell" className={cn(PAYSLIP_HISTORY_CELL, "text-left font-medium")}>
                  {fmtMonth(row.payrollMonth)}
                </div>
                <div
                  role="cell"
                  className={cn(PAYSLIP_HISTORY_CELL, "truncate text-left text-muted-foreground")}
                  title={row.payslipNumber}
                >
                  {row.payslipNumber}
                </div>
                <div
                  role="cell"
                  className={cn(PAYSLIP_HISTORY_CELL, "text-right font-medium tabular-nums")}
                >
                  {money(row.netSalary)}
                </div>
                <div role="cell" className={cn(PAYSLIP_HISTORY_CELL, "flex justify-center")}>
                  <EmployeePayslipStatusPill row={row} />
                </div>
                <div role="cell" className={cn(PAYSLIP_HISTORY_CELL, "flex justify-end")}>
                  <div className="inline-flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      className="gap-1.5"
                      disabled={!row.canEmployeeAccess}
                      onPointerEnter={() => row.canEmployeeAccess && void prefetchEmployeePayslipDetail(row.id).catch(() => null)}
                      onFocus={() => row.canEmployeeAccess && void prefetchEmployeePayslipDetail(row.id).catch(() => null)}
                      onClick={() => openPayslip(row.id)}
                    >
                      <FileText className="size-3.5" />
                      View
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="gap-1.5"
                      disabled={!row.canEmployeeAccess}
                      onClick={async () => {
                        if (!row.canEmployeeAccess) return;
                        try {
                          const response = await fetch(`/api/payslips/${row.id}/pdf`);
                          if (!response.ok) throw new Error("Download failed");
                          const blob = await response.blob();
                          const url = URL.createObjectURL(blob);
                          const anchor = document.createElement("a");
                          anchor.href = url;
                          anchor.download = `payslip-${row.payslipNumber}.pdf`;
                          anchor.click();
                          URL.revokeObjectURL(url);
                        } catch {
                          openPayslip(row.id);
                        }
                      }}
                    >
                      <Download className="size-3.5" />
                      PDF
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="py-6 text-center text-sm text-muted-foreground">
            No payslips have been sent to you yet. They will appear here once HR publishes them.
          </p>
        )}
      </EmployeeSectionCard>

      <EmployeePayslipDrawer
        payslipId={activePayslipId}
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
      />
    </>
  );
}

function Detail({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="truncate font-medium" title={value || undefined}>
        {value || "—"}
      </dd>
    </div>
  );
}
