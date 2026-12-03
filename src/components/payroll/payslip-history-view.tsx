"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import { format, parseISO } from "date-fns";
import {
  ChevronRight,
  Download,
  Eye,
  History,
  Loader2,
  Mail,
  Search,
  Send,
} from "lucide-react";
import { toast } from "sonner";

import { EmployeePayslipDrawer } from "@/components/employee/payroll/employee-payslip-drawer";
import { EmployeeDetailPayslipDrawer } from "@/components/employees/employee-detail-payslip-drawer";
import {
  prefetchEmployeePayslipDetail,
  prefetchHrPayslipDetail,
} from "@/lib/payroll/payslip-detail-client-cache";
import { PayrollSendPayslipDialog } from "@/components/payroll/payroll-run-item-dialogs";
import { PayslipTemplate } from "@/components/payroll/payslip-template";
import {
  ApprovalSelectCheckbox,
  useApprovalSelection,
} from "@/components/approvals/approval-bulk-selection";
import { Button, buttonVariants } from "@/components/common/button";
import { Modal } from "@/components/common/modal";
import {
  TABLE_HEADER_CELL_CLASS,
  TABLE_HEADER_ROW_CLASS,
  TABLE_HEADER_STICKY_CLASS,
  PAYROLL_TABLE_SCROLL_CLASS,
  payrollStickyActionsBodyClass,
  payrollStickyActionsHeaderClass,
  payrollStickyEmployeeBodyClass,
  payrollStickyEmployeeHeaderClass,
  payrollStickyHeaderCellClass,
} from "@/components/common/table-header-classes";
import { Input } from "@/components/common/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { emailMyPayslipAction } from "@/lib/employee/actions/employee-payroll-actions";
import {
  emailPayslipAction,
  ensurePayrollItemPayslipAction,
  releaseEmployeePayslipAction,
} from "@/lib/payroll/actions";
import { formatReviewBannerMessage } from "@/lib/payroll/services/payslip-publication";
import {
  formatCurrency,
  formatPayrollMonthLabel,
  mapPayrollDisplayAmounts,
} from "@/lib/payroll/services/payroll-utils";
import { getHrmsYears } from "@/lib/date/hrms-year";
import type { PayslipDetail, PayslipHistoryResult, PayslipListItem } from "@/types/payroll";
import { cn } from "@/lib/utils";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

type Props = {
  history: PayslipHistoryResult;
  mode: "employee" | "hr";
  basePath: string;
  month: number;
  year: number;
  currencyCode?: string;
  /** When true, omits standalone page header (e.g. inside Team Payroll hub). */
  embedded?: boolean;
};

function fmtDate(value: string | null | undefined): string {
  if (!value) return "—";
  try {
    return format(parseISO(value.length === 10 ? value : value.slice(0, 10)), "dd MMM yyyy");
  } catch {
    return "—";
  }
}

function getMonthFilterLabel(value: string): string {
  const index = Number(value) - 1;
  return MONTHS[index] ?? "this month";
}

function getRunSectionLabel(basePath: string): string {
  return basePath.startsWith("/ceo/payroll") ? "Team Payroll" : "Company Payroll";
}

function PayslipRowActions({
  row,
  mode,
  onPreview,
  onSend,
  viewingId,
}: {
  row: PayslipListItem;
  mode: "employee" | "hr";
  onPreview: (row: PayslipListItem) => void;
  onSend?: (row: PayslipListItem) => void;
  viewingId?: string | null;
}) {
  const [emailPending, startEmail] = useTransition();
  const disabled = !row.canEmployeeAccess && mode === "employee";

  async function downloadPdf() {
    if (disabled || !row.hasPayslip) return;
    try {
      const response = await fetch(`/api/payslips/${row.id}/pdf`);
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as { message?: string } | null;
        throw new Error(payload?.message ?? "Download failed");
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `Payslip-${row.payslipNumber}.pdf`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to download payslip PDF");
    }
  }

  function emailCopy() {
    if (disabled) return;
    startEmail(async () => {
      const result =
        mode === "employee"
          ? await emailMyPayslipAction(row.id)
          : await emailPayslipAction(row.id);
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      toast.success(
        mode === "employee"
          ? "Payslip sent to your registered email"
          : "Payslip sent to employee's registered email",
      );
    });
  }

  if (mode === "hr") {
    return (
      <div className="flex justify-end gap-1.5">
        <Button
          size="sm"
          variant="outline"
          className="h-8 px-2.5"
          title={row.isEstimate ? "View live payslip estimate" : "View"}
          disabled={Boolean(viewingId)}
          onClick={() => onPreview(row)}
        >
          {viewingId === row.payrollItemId ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Eye className="size-3.5" />
          )}
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-8 px-2.5"
          title={canSendPayslipRow(row) ? "Send payslip" : row.reviewMessage ?? row.paymentStatus}
          disabled={!canSendPayslipRow(row)}
          onClick={() => onSend?.(row)}
        >
          <Send className="size-3.5" />
        </Button>
      </div>
    );
  }

  return (
    <div className="flex justify-end gap-1.5">
      <Button
        size="sm"
        variant="outline"
        className="h-8 gap-1 px-2.5"
        disabled={disabled}
        onClick={() => onPreview(row)}
      >
        <Eye className="size-3.5" />
        Preview
      </Button>
      <Button
        size="sm"
        variant="outline"
        className="h-8 gap-1 px-2.5"
        disabled={disabled}
        onClick={() => void downloadPdf()}
      >
        <Download className="size-3.5" />
        PDF
      </Button>
      <Button
        size="sm"
        variant="outline"
        className="h-8 gap-1 px-2.5"
        disabled={disabled || emailPending}
        onClick={emailCopy}
      >
        {emailPending ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : (
          <Mail className="size-3.5" />
        )}
        Email
      </Button>
    </div>
  );
}

function payslipAmounts(row: PayslipListItem) {
  return mapPayrollDisplayAmounts({
    basicSalary: row.basicSalary ?? 0,
    grossSalary: row.grossSalary,
    netSalary: row.netSalary,
    totalDeductions: row.totalDeductions ?? 0,
    totalAllowances: row.totalAllowances ?? 0,
    breakdown: row.breakdown,
  });
}

function buildEstimatePayslip(row: PayslipListItem): PayslipDetail {
  const breakdown = row.breakdown ?? {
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
  const [firstName = row.employeeName, ...lastNameParts] = row.employeeName.split(" ");
  const employerContributions = breakdown.employerContributions ?? [];
  const publishedAt = row.publishedAt || new Date().toISOString();

  return {
    id: row.id,
    payslipNumber: "DRAFT ESTIMATE",
    issuedAt: new Date().toISOString(),
    payrollMonth: row.payrollMonth,
    payrollStatus: "draft",
    salaryCreditDate: row.salaryCreditDate,
    publishedAt,
    payrollGeneratedAt: new Date().toISOString(),
    paymentMode: "Pending payroll approval",
    transactionReference: null,
    payslipVersion: "Estimate",
    availability: "under_review",
    canEmployeeAccess: false,
    reviewMessage: "Live HR estimate. This is not an official or released payslip.",
    employee: {
      id: row.employeeId,
      employeeCode: row.employeeCode,
      firstName,
      lastName: lastNameParts.join(" "),
      email: "",
      departmentName: row.departmentName ?? null,
      designationTitle: row.designationTitle ?? null,
      employmentType: row.employmentTypeName ?? null,
      branchName: null,
      dateOfJoining: null,
      pan: null,
      uan: null,
      pfNumber: null,
    },
    organization: {
      name: "iFranchise",
      addressLines: [],
      logoUrl: null,
      email: null,
      phone: null,
      footerMessage: "Draft estimate for HR review only.",
      gstNumber: null,
      cin: null,
    },
    currencyCode: "INR",
    basicSalary: row.basicSalary ?? 0,
    totalAllowances: row.totalAllowances ?? 0,
    totalDeductions: row.totalDeductions ?? 0,
    grossSalary: row.grossSalary,
    netSalary: row.netSalary,
    totalEarnings: breakdown.earnings.reduce((total, line) => total + line.amount, 0),
    employerContributionTotal: employerContributions.reduce((total, line) => total + line.amount, 0),
    breakdown,
    employerContributions,
    bankAccount: null,
    leaveBalances: {
      casual: { usedInMonth: breakdown.attendance.clDays ?? 0, balance: 0 },
      earned: { usedInMonth: breakdown.attendance.elDays ?? 0, balance: 0 },
    },
    storagePath: null,
  };
}

function PayslipStatusIndicator({ row }: { row: PayslipListItem }) {
  const statusClass = row.isEstimate
    ? "bg-blue-500/10 text-blue-700 dark:text-blue-300"
    : row.payslipSent
      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
      : row.paymentStatus === "Ready to Send"
        ? "bg-amber-500/10 text-amber-800 dark:text-amber-300"
        : "bg-muted text-muted-foreground";
  return (
    <span
      className={cn("inline-flex whitespace-nowrap rounded-full px-2 py-1 text-xs font-medium", statusClass)}
      title={row.reviewMessage ?? row.paymentStatus}
    >
      {row.paymentStatus}
    </span>
  );
}

function canSendPayslipRow(row: PayslipListItem) {
  return Boolean(row.payrollItemId) &&
    !row.isEstimate &&
    !row.payslipSent &&
    row.releaseDateReached === true &&
    ["approved", "paid"].includes(row.payrollStatus);
}

function PayslipTable({
  rows,
  mode,
  showEmployee,
  onPreview,
  onSend,
  viewingId,
  selection,
  selectionDisabled,
}: {
  rows: PayslipListItem[];
  mode: "employee" | "hr";
  showEmployee?: boolean;
  onPreview: (row: PayslipListItem) => void;
  onSend?: (row: PayslipListItem) => void;
  viewingId?: string | null;
  selection?: ReturnType<typeof useApprovalSelection>;
  selectionDisabled?: boolean;
}) {
  if (mode === "hr") {
    const showSelect = Boolean(selection);
    return (
      <table className="w-full min-w-[90rem] bg-white text-sm dark:bg-input">
        <thead className={TABLE_HEADER_STICKY_CLASS}>
          <tr className={TABLE_HEADER_ROW_CLASS}>
            {showSelect ? (
              <th
                className={cn(
                  TABLE_HEADER_CELL_CLASS,
                  "sticky left-0 top-0 z-40 w-[2.75rem] min-w-[2.75rem] bg-blue-600 px-2",
                )}
              >
                <ApprovalSelectCheckbox
                  checked={selection!.allSelected}
                  indeterminate={selection!.someSelected}
                  disabled={selectionDisabled}
                  ariaLabel="Select all sendable payslips"
                  onCheckedChange={selection!.toggleAll}
                />
              </th>
            ) : null}
            <th
              className={cn(
                payrollStickyEmployeeHeaderClass("min-w-[14rem]"),
                showSelect && "left-[2.75rem]",
              )}
            >
              Employee
            </th>
            <th className={payrollStickyHeaderCellClass("min-w-[11rem]")}>Department</th>
            <th className={cn(payrollStickyHeaderCellClass("min-w-[10rem]"), "text-right")}>Monthly salary</th>
            <th className={cn(payrollStickyHeaderCellClass("min-w-[10rem]"), "text-right")}>Gross earning</th>
            <th className={cn(payrollStickyHeaderCellClass("min-w-[10rem]"), "text-right")}>Deductions</th>
            <th className={cn(payrollStickyHeaderCellClass("min-w-[9rem]"), "text-right")}>Net salary</th>
            <th className={cn(payrollStickyHeaderCellClass("min-w-[7rem]"), "text-right")}>Reimb.</th>
            <th className={cn(payrollStickyHeaderCellClass("min-w-[10rem]"), "text-right")}>Final payable</th>
            <th className={payrollStickyHeaderCellClass("min-w-[9rem]")}>Status</th>
            <th className={payrollStickyActionsHeaderClass()}>Actions</th>
          </tr>
        </thead>
        <tbody className="bg-white dark:bg-input">
          {rows.map((row) => {
            const amounts = payslipAmounts(row);
            const selectable = canSendPayslipRow(row);
            const rowKey = row.payrollItemId ?? row.id;
            return (
            <tr key={rowKey} className="group border-b last:border-b-0 hover:bg-zinc-50 dark:hover:bg-input/80">
              {showSelect ? (
                <td
                  className={cn(
                    "sticky left-0 z-20 w-[2.75rem] min-w-[2.75rem] border-r border-input/40 bg-white px-2 py-3 table-sticky-solid",
                    "group-hover:bg-zinc-50 dark:group-hover:bg-input/80",
                  )}
                >
                  {selectable ? (
                    <ApprovalSelectCheckbox
                      checked={selection!.selectedIds.has(row.payrollItemId!)}
                      disabled={selectionDisabled}
                      ariaLabel={`Select payslip for ${row.employeeName}`}
                      onCheckedChange={(checked) =>
                        selection!.toggleOne(row.payrollItemId!, checked)
                      }
                    />
                  ) : null}
                </td>
              ) : null}
              <td
                className={cn(
                  payrollStickyEmployeeBodyClass("min-w-[14rem]"),
                  showSelect && "left-[2.75rem]",
                )}
              >
                <div className="truncate whitespace-nowrap font-medium" title={row.employeeName}>
                  {row.employeeName}
                </div>
                <div
                  className="truncate whitespace-nowrap text-xs text-muted-foreground"
                  title={row.employeeCode}
                >
                  {row.employeeCode}
                </div>
              </td>
              <td className="min-w-[11rem] whitespace-nowrap px-4 py-3">{row.departmentName ?? "—"}</td>
              <td className="min-w-[10rem] whitespace-nowrap px-4 py-3 text-right tabular-nums">{formatCurrency(amounts.monthlySalary)}</td>
              <td className="min-w-[10rem] whitespace-nowrap px-4 py-3 text-right tabular-nums">
                {formatCurrency(amounts.attendanceEarnings)}
              </td>
              <td className="min-w-[10rem] whitespace-nowrap px-4 py-3 text-right tabular-nums">{formatCurrency(amounts.deductions)}</td>
              <td className="min-w-[9rem] whitespace-nowrap px-4 py-3 text-right tabular-nums font-medium">
                {formatCurrency(amounts.netSalary)}
              </td>
              <td className="min-w-[7rem] whitespace-nowrap px-4 py-3 text-right tabular-nums">
                {amounts.reimbursement > 0 ? formatCurrency(amounts.reimbursement) : "—"}
              </td>
              <td className="min-w-[10rem] whitespace-nowrap px-4 py-3 text-right tabular-nums font-medium">
                {formatCurrency(amounts.finalPayable)}
              </td>
              <td className="min-w-[9rem] whitespace-nowrap px-4 py-3">
                <PayslipStatusIndicator row={row} />
              </td>
              <td className={payrollStickyActionsBodyClass()}>
                <PayslipRowActions
                  row={row}
                  mode={mode}
                  onPreview={onPreview}
                  onSend={onSend}
                  viewingId={viewingId}
                />
              </td>
            </tr>
            );
          })}
        </tbody>
      </table>
    );
  }

  return (
    <table className="w-full min-w-[56rem] text-sm">
      <thead className={TABLE_HEADER_STICKY_CLASS}>
        <tr className={TABLE_HEADER_ROW_CLASS}>
          <th className={TABLE_HEADER_CELL_CLASS}>Payroll Month</th>
          {showEmployee ? <th className={TABLE_HEADER_CELL_CLASS}>Employee</th> : null}
          <th className={TABLE_HEADER_CELL_CLASS}>Credit Date</th>
          <th className={TABLE_HEADER_CELL_CLASS}>Published</th>
          <th className={TABLE_HEADER_CELL_CLASS}>Gross</th>
          <th className={TABLE_HEADER_CELL_CLASS}>Net</th>
          <th className={TABLE_HEADER_CELL_CLASS}>Payment</th>
          <th className={TABLE_HEADER_CELL_CLASS}>Version</th>
          <th className={cn(TABLE_HEADER_CELL_CLASS, "text-right")}>Actions</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr
            key={row.id}
            className={cn("border-b last:border-0", row.isArchived && "opacity-60")}
          >
            <td className="px-4 py-3">
              <div className="font-medium">{formatPayrollMonthLabel(row.payrollMonth)}</div>
              <div className="text-xs text-muted-foreground">{row.payslipNumber}</div>
            </td>
            {showEmployee ? (
              <td className="px-4 py-3">
                <div>{row.employeeName}</div>
                <div className="text-xs text-muted-foreground">{row.employeeCode}</div>
              </td>
            ) : null}
            <td className="px-4 py-3 text-muted-foreground">
              {fmtDate(row.salaryCreditDate)}
            </td>
            <td className="px-4 py-3 text-muted-foreground">{fmtDate(row.publishedAt)}</td>
            <td className="px-4 py-3 tabular-nums">{formatCurrency(row.grossSalary)}</td>
            <td className="px-4 py-3 tabular-nums font-medium">
              {formatCurrency(row.netSalary)}
            </td>
            <td className="px-4 py-3">
              {row.availability === "under_review" ? (
                <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-800">
                  HR Review
                </span>
              ) : row.isArchived ? (
                <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                  Archived
                </span>
              ) : (
                <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-800">
                  {row.paymentStatus}
                </span>
              )}
            </td>
            <td className="px-4 py-3 text-muted-foreground">
              v{row.payslipVersion}
              {row.versionCount > 1 ? (
                <span className="ml-1 text-[10px]">({row.versionCount})</span>
              ) : null}
            </td>
            <td className="px-4 py-3">
              <PayslipRowActions row={row} mode={mode} onPreview={onPreview} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function PayslipHistoryView({
  history,
  mode,
  basePath,
  month,
  year,
  embedded = false,
}: Props) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [isPending, startTransition] = useTransition();
  const [activePayslipId, setActivePayslipId] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [estimatePreviewRow, setEstimatePreviewRow] = useState<PayslipListItem | null>(null);
  const [viewingId, setViewingId] = useState<string | null>(null);
  const [sendTarget, setSendTarget] = useState<PayslipListItem | null>(null);
  const [bulkSendOpen, setBulkSendOpen] = useState(false);
  const [bulkSending, setBulkSending] = useState(false);
  const [rows, setRows] = useState(history.data);
  const [searchInput, setSearchInput] = useState(searchParams.get("search") ?? "");
  const [monthValue, setMonthValue] = useState(String(month));
  const [yearValue, setYearValue] = useState(String(year));
  const statusValue = searchParams.get("payslipStatus") ?? "all";

  useEffect(() => {
    setRows(history.data);
  }, [history]);

  useEffect(() => {
    setMonthValue(String(month));
    setYearValue(String(year));
  }, [month, year]);

  const yearOptions = useMemo(() => getHrmsYears(), []);
  const currentDate = new Date();
  const isCurrentPeriod =
    Number(monthValue) === currentDate.getMonth() + 1 &&
    Number(yearValue) === currentDate.getFullYear();

  const sendableIds = useMemo(
    () =>
      mode === "hr"
        ? rows.filter(canSendPayslipRow).map((row) => row.payrollItemId!)
        : [],
    [mode, rows],
  );
  const selection = useApprovalSelection(sendableIds);
  const updateParams = useCallback(
    (nextMonth: string, nextYear: string, extra?: Record<string, string | undefined>) => {
      const params = new URLSearchParams(searchParams.toString());
      params.set("month", nextMonth);
      params.set("year", nextYear);
      if (statusValue && statusValue !== "all") params.set("payslipStatus", statusValue);
      else params.delete("payslipStatus");
      params.delete("yearFilter");
      params.delete("page");
      if (extra) {
        Object.entries(extra).forEach(([key, value]) => {
          if (!value) params.delete(key);
          else params.set(key, value);
        });
      }
      startTransition(() => router.push(`${basePath}?${params.toString()}`));
    },
    [basePath, router, searchParams, startTransition, statusValue],
  );

  const underReview =
    mode === "employee"
      ? rows.find((row) => row.availability === "under_review")
      : undefined;

  function openPreview(row: PayslipListItem) {
    if (mode === "hr" && row.isEstimate) {
      setEstimatePreviewRow(row);
      return;
    }

    if (mode !== "hr") {
      if (!row.id) {
        toast.error("Payslip is not available for this employee yet.");
        return;
      }
      void prefetchEmployeePayslipDetail(row.id).catch(() => null);
      setActivePayslipId(row.id);
      setPreviewOpen(true);
      return;
    }

    // Open immediately when the row already has a payslip id — no extra round trip.
    if (row.hasPayslip && row.id) {
      void prefetchHrPayslipDetail(row.id);
      setActivePayslipId(row.id);
      setPreviewOpen(true);
      return;
    }

    if (!row.payrollItemId) {
      toast.error("Payslip is not available for this employee yet.");
      return;
    }

    setViewingId(row.payrollItemId);
    void (async () => {
      const result = await ensurePayrollItemPayslipAction(row.payrollItemId!);
      setViewingId(null);
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      setRows((prev) =>
        prev.map((entry) =>
          entry.payrollItemId === row.payrollItemId
            ? {
                ...entry,
                id: result.data,
                hasPayslip: true,
                paymentStatus: entry.payslipSent ? entry.paymentStatus : "Ready to Send",
              }
            : entry,
        ),
      );
      void prefetchHrPayslipDetail(result.data);
      setActivePayslipId(result.data);
      setPreviewOpen(true);
    })();
  }

  function markRowSent(payrollItemId: string) {
    const sentAt = new Date().toISOString();
    setRows((prev) =>
      prev.map((entry) =>
        entry.payrollItemId === payrollItemId
          ? {
              ...entry,
              payslipSent: true,
              paymentStatus: "Sent",
              availability: "available",
              canEmployeeAccess: true,
              reviewMessage: null,
              publishedAt: entry.publishedAt || sentAt,
            }
          : entry,
      ),
    );
  }

  function markRowsSent(payrollItemIds: string[]) {
    if (payrollItemIds.length === 0) return;
    const sentAt = new Date().toISOString();
    const idSet = new Set(payrollItemIds);
    setRows((prev) =>
      prev.map((entry) =>
        entry.payrollItemId && idSet.has(entry.payrollItemId)
          ? {
              ...entry,
              payslipSent: true,
              paymentStatus: "Sent",
              availability: "available",
              canEmployeeAccess: true,
              reviewMessage: null,
              publishedAt: entry.publishedAt || sentAt,
            }
          : entry,
      ),
    );
  }

  async function handleBulkSend() {
    if (bulkSending || selection.selectedList.length === 0) return;
    setBulkSending(true);
    const ids = selection.selectedList;
    let succeeded = 0;
    let failed = 0;
    let firstError: string | null = null;
    const sentIds: string[] = [];

    try {
      for (const payrollItemId of ids) {
        const result = await releaseEmployeePayslipAction(payrollItemId);
        if (!result.success) {
          failed += 1;
          if (!firstError) firstError = result.message;
          continue;
        }
        succeeded += 1;
        sentIds.push(payrollItemId);
      }

      if (sentIds.length > 0) {
        markRowsSent(sentIds);
        selection.clearSelection();
      }

      if (succeeded === 0) {
        toast.error(firstError ?? "Failed to send selected payslips");
        return;
      }

      setBulkSendOpen(false);
      if (failed > 0) {
        toast.warning(`Sent ${succeeded} of ${ids.length}. ${failed} failed.`);
      } else {
        toast.success(
          succeeded === 1
            ? "Payslip sent successfully."
            : `Sent ${succeeded} payslips successfully.`,
        );
      }
    } finally {
      setBulkSending(false);
    }
  }

  return (
    <div className="space-y-4">
      {!embedded ? (
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-muted-foreground">
              <History className="size-4" />
              <span className="text-xs font-medium uppercase tracking-wide">Payroll Archive</span>
            </div>
            <h1 className="mt-1 text-2xl font-semibold tracking-tight">Payslip History</h1>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
              Secure access to all salary statements issued during employment. Records are
              permanently retained and never deleted.
            </p>
          </div>
          {mode === "employee" ? (
            <Link
              href="/employee/payroll"
              className={buttonVariants({ variant: "outline" })}
            >
              <ChevronRight className="mr-1 size-4 rotate-180" />
              Back to Payroll
            </Link>
          ) : null}
        </div>
      ) : null}

      <div
        className={cn(
          "sticky z-10 -mx-1 px-1",
          embedded ? "top-0" : "top-0",
        )}
      >
        <div
          className="rounded-xl border bg-card/95 p-4 shadow-sm backdrop-blur supports-[backdrop-filter]:bg-card/80"
        >
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
            <div className="relative min-w-[12rem] flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="pl-9"
                placeholder="Search month, payslip number, year…"
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    updateParams(monthValue, yearValue, {
                      search: searchInput.trim() || undefined,
                    });
                  }
                }}
              />
            </div>
            <Select
              value={yearValue}
              onValueChange={(value) => {
                if (!value) return;
                setYearValue(value);
                updateParams(monthValue, value);
              }}
            >
              <SelectTrigger className="w-full lg:w-44">
                <SelectValue>{yearValue}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {yearOptions.map((optionYear) => (
                  <SelectItem key={optionYear} value={String(optionYear)}>
                    {optionYear}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={monthValue}
              onValueChange={(value) => {
                if (!value) return;
                setMonthValue(value);
                updateParams(value, yearValue);
              }}
            >
              <SelectTrigger className="w-full lg:w-44">
                <SelectValue>{getMonthFilterLabel(monthValue)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {MONTHS.map((label, index) => (
                  <SelectItem key={label} value={String(index + 1)}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {mode === "hr" ? (
              <Select
                value={statusValue}
                onValueChange={(value) => {
                  if (!value) return;
                  updateParams(monthValue, yearValue, {
                    payslipStatus: value === "all" ? undefined : value,
                  });
                }}
              >
                <SelectTrigger className="w-full lg:w-44">
                  <SelectValue>
                    {statusValue === "sent"
                      ? "Sent"
                      : statusValue === "pending"
                        ? "Pending"
                        : "All statuses"}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All statuses</SelectItem>
                  <SelectItem value="pending">Pending</SelectItem>
                  <SelectItem value="sent">Sent</SelectItem>
                </SelectContent>
              </Select>
            ) : null}
          </div>
        </div>
      </div>

      {underReview ? (
        <div className="rounded-lg border border-amber-200/80 bg-amber-50/80 px-4 py-3 text-sm text-amber-950">
          {formatReviewBannerMessage(underReview.publishedAt)}
        </div>
      ) : null}

      {mode === "hr" && rows.some((row) => row.isEstimate) ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50/70 px-4 py-3 text-sm dark:border-blue-900 dark:bg-blue-950/30">
          <p className="text-muted-foreground">
            Live estimate from current attendance, approved leave, salary and payroll inputs. It refreshes when HR opens this page and is not released to employees. Confirm the final run in Company Payroll at month end.
          </p>
          <Link
            href={`${basePath.replace(/\/payslips\/?$/, "/run")}?month=${monthValue}&year=${yearValue}`}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            Review Company Payroll
          </Link>
        </div>
      ) : null}

      {mode === "hr" && selection.selectedCount > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-violet-500/20 bg-violet-500/5 px-3 py-2">
          <p className="text-sm font-medium text-foreground">
            {selection.selectedCount} selected
          </p>
          <Button
            size="sm"
            className="h-8 gap-1.5"
            disabled={bulkSending || isPending}
            onClick={() => setBulkSendOpen(true)}
          >
            <Send className="size-3.5" />
            Send selected
          </Button>
        </div>
      ) : null}

      <div className="overflow-hidden rounded-xl border bg-card shadow-sm">
        <div className={PAYROLL_TABLE_SCROLL_CLASS}>
          {isPending ? (
            <div className="flex items-center justify-center gap-2 px-4 py-16 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Loading payslips...
            </div>
          ) : rows.length > 0 ? (
            <PayslipTable
              rows={rows}
              mode={mode}
              showEmployee={mode === "hr"}
              onPreview={openPreview}
              onSend={mode === "hr" ? setSendTarget : undefined}
              viewingId={viewingId}
              selection={mode === "hr" ? selection : undefined}
              selectionDisabled={bulkSending || isPending}
            />
          ) : (
            <div className="flex flex-col items-center justify-center gap-3 px-4 py-16 text-center">
              <p className="text-sm text-muted-foreground">
                {isCurrentPeriod
                  ? mode === "hr"
                    ? `${getMonthFilterLabel(monthValue)} payroll is in progress. Estimated amounts are in Company Payroll; official payslips will appear here after approval.`
                    : `${getMonthFilterLabel(monthValue)} payslip will be available after payroll is approved.`
                  : mode === "hr"
                    ? `No payslips are available for ${getMonthFilterLabel(monthValue)} ${yearValue}.`
                    : `No payslips found for ${getMonthFilterLabel(monthValue)} ${yearValue}.`}
              </p>
              {mode === "hr" && isCurrentPeriod ? (
                <Link
                  href={`${basePath.replace(/\/payslips\/?$/, "/run")}?month=${monthValue}&year=${yearValue}`}
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                >
                  View payroll estimate
                </Link>
              ) : null}
            </div>
          )}
        </div>
      </div>

      {history.total > history.pageSize ? (
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={history.page <= 1}
            onClick={() => {
              const params = new URLSearchParams(searchParams.toString());
              params.set("month", monthValue);
              params.set("year", yearValue);
              params.set("page", String(history.page - 1));
              router.push(`${basePath}?${params.toString()}`);
            }}
          >
            Previous
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={history.page * history.pageSize >= history.total}
            onClick={() => {
              const params = new URLSearchParams(searchParams.toString());
              params.set("month", monthValue);
              params.set("year", yearValue);
              params.set("page", String(history.page + 1));
              router.push(`${basePath}?${params.toString()}`);
            }}
          >
            Next
          </Button>
        </div>
      ) : null}

      {mode === "hr" ? (
        <>
          <Modal
            open={Boolean(estimatePreviewRow)}
            onOpenChange={(open) => {
              if (!open) setEstimatePreviewRow(null);
            }}
            title={estimatePreviewRow ? `${estimatePreviewRow.employeeName} · Payroll estimate` : "Payroll estimate"}
            description={estimatePreviewRow ? formatPayrollMonthLabel(estimatePreviewRow.payrollMonth) : undefined}
            contentClassName="sm:max-w-5xl"
          >
            {estimatePreviewRow ? (
              <div className="space-y-4">
                <p className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900 dark:border-blue-900 dark:bg-blue-950/40 dark:text-blue-100">
                  Draft estimate for HR review only. It is not official and cannot be sent to the employee.
                </p>
                <PayslipTemplate payslip={buildEstimatePayslip(estimatePreviewRow)} />
              </div>
            ) : null}
          </Modal>
          <EmployeeDetailPayslipDrawer
            payslipId={activePayslipId}
            open={previewOpen}
            onOpenChange={setPreviewOpen}
            canEmail
          />
          <PayrollSendPayslipDialog
            target={
              sendTarget?.payrollItemId
                ? {
                    payrollItemId: sendTarget.payrollItemId,
                    employeeName: sendTarget.employeeName,
                    employeeCode: sendTarget.employeeCode,
                    netPay: sendTarget.netSalary,
                    periodLabel: formatPayrollMonthLabel(sendTarget.payrollMonth),
                    payslipSent: sendTarget.payslipSent,
                  }
                : null
            }
            open={Boolean(sendTarget)}
            onOpenChange={(open) => {
              if (!open) setSendTarget(null);
            }}
            onSent={(payrollItemId) => {
              markRowSent(payrollItemId);
              setSendTarget(null);
            }}
          />
          <Modal
            open={bulkSendOpen}
            onOpenChange={(open) => {
              if (bulkSending) return;
              setBulkSendOpen(open);
            }}
            title="Send selected payslips"
            description={`Release ${selection.selectedCount} payslip${selection.selectedCount === 1 ? "" : "s"} to employees?`}
            contentClassName="sm:max-w-md"
            showCancel={false}
            footer={
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={bulkSending}
                  onClick={() => setBulkSendOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  disabled={bulkSending || selection.selectedCount === 0}
                  onClick={() => void handleBulkSend()}
                >
                  {bulkSending ? (
                    <>
                      <Loader2 className="mr-2 size-4 animate-spin" />
                      Sending…
                    </>
                  ) : (
                    `Send ${selection.selectedCount}`
                  )}
                </Button>
              </>
            }
          >
            <p className="text-sm text-muted-foreground">
              Employees will be able to view these payslips in their portal. Email delivery is
              attempted when an address is on file.
            </p>
          </Modal>
        </>
      ) : (
        <EmployeePayslipDrawer
          payslipId={activePayslipId}
          open={previewOpen}
          onOpenChange={setPreviewOpen}
        />
      )}
    </div>
  );
}
