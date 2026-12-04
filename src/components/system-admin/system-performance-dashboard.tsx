"use client";

import {
  Activity,
  AlertTriangle,
  CircleCheck,
  ExternalLink,
  RefreshCw,
  Server,
} from "lucide-react";
import { useCallback, useEffect, useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/common/button";
import { refreshSystemPerformanceSnapshotAction } from "@/lib/system-admin/performance-monitoring-actions";
import type { SystemPerformanceSnapshot } from "@/lib/system-admin/performance-monitoring";
import { cn } from "@/lib/utils";

type BrowserMetrics = {
  ttfbMs: number | null;
  pageLoadMs: number | null;
  javascriptErrors: number;
};

function MetricCard({
  label,
  value,
  hint,
  tone = "neutral",
}: {
  label: string;
  value: string | number;
  hint?: string;
  tone?: "neutral" | "good" | "warning" | "bad";
}) {
  return (
    <div className="flex min-h-[112px] flex-col rounded-xl border bg-card px-4 py-3 shadow-sm">
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p
        className={cn(
          "mt-1 text-2xl font-semibold tabular-nums tracking-tight",
          tone === "good" && "text-emerald-600",
          tone === "warning" && "text-amber-600",
          tone === "bad" && "text-red-600",
        )}
      >
        {value}
      </p>
      {hint ? <p className="mt-auto pt-1 text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function formatMetric(value: number | null) {
  return value === null ? "Unavailable" : `${value} ms`;
}

function formatTime(value: string) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

export function SystemPerformanceDashboard({
  initialSnapshot,
}: {
  initialSnapshot: SystemPerformanceSnapshot;
}) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [browserMetrics, setBrowserMetrics] = useState<BrowserMetrics>({
    ttfbMs: null,
    pageLoadMs: null,
    javascriptErrors: 0,
  });
  const [isPending, startTransition] = useTransition();

  const refresh = useCallback(
    (quiet = false) => {
      startTransition(async () => {
        try {
          const result = await refreshSystemPerformanceSnapshotAction();
          if (result.success) {
            setSnapshot(result.data);
          } else if (!quiet) {
            toast.error(result.message);
          }
        } catch {
          if (!quiet) toast.error("Could not refresh performance data.");
        }
      });
    },
    [startTransition],
  );

  useEffect(() => {
    const navigation = performance.getEntriesByType(
      "navigation",
    )[0] as PerformanceNavigationTiming | undefined;

    if (navigation) {
      setBrowserMetrics((current) => ({
        ...current,
        ttfbMs:
          navigation.responseStart > 0
            ? Math.round(navigation.responseStart - navigation.requestStart)
            : null,
        pageLoadMs: navigation.loadEventEnd > 0 ? Math.round(navigation.loadEventEnd) : null,
      }));
    }

    const recordBrowserError = () => {
      setBrowserMetrics((current) => ({
        ...current,
        javascriptErrors: current.javascriptErrors + 1,
      }));
    };

    window.addEventListener("error", recordBrowserError);
    window.addEventListener("unhandledrejection", recordBrowserError);

    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") refresh(true);
    };
    const timer = window.setInterval(refreshWhenVisible, 60_000);
    document.addEventListener("visibilitychange", refreshWhenVisible);

    return () => {
      window.removeEventListener("error", recordBrowserError);
      window.removeEventListener("unhandledrejection", recordBrowserError);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      window.clearInterval(timer);
    };
  }, [refresh]);

  const databaseSlow =
    snapshot.databaseResponseMs !== null && snapshot.databaseResponseMs >= 1000;
  const alerts = [
    !snapshot.databaseAvailable
      ? {
          title: "Database probe failed",
          detail: "Check Supabase health and recent application logs.",
          severity: "bad" as const,
        }
      : databaseSlow
        ? {
            title: "Database response is slow",
            detail: "The latest probe exceeded one second. Review Supabase query performance.",
            severity: "warning" as const,
          }
        : null,
    snapshot.failedAuditEvents24h && snapshot.failedAuditEvents24h > 0
      ? {
          title: `${snapshot.failedAuditEvents24h} failed audit events`,
          detail: "Review the recent audit trail for affected operations.",
          severity: "warning" as const,
        }
      : null,
    snapshot.failedNotificationDeliveries24h && snapshot.failedNotificationDeliveries24h > 0
      ? {
          title: `${snapshot.failedNotificationDeliveries24h} failed deliveries`,
          detail: "Review notification delivery records and retry where appropriate.",
          severity: "warning" as const,
        }
      : null,
  ].filter((alert): alert is NonNullable<typeof alert> => alert !== null);

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-4 md:p-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold tracking-tight md:text-2xl">
          System Performance &amp; Monitoring
        </h1>
        <div className="flex items-center gap-3">
          <span className="hidden text-xs text-muted-foreground sm:inline">
            Updated {formatTime(snapshot.sampledAt)} · Auto-refresh 1 min
          </span>
          <Button size="sm" variant="outline" disabled={isPending} onClick={() => refresh()}>
            <RefreshCw className={cn("size-4", isPending && "animate-spin")} />
            Refresh
          </Button>
        </div>
      </header>

      <section aria-label="System status" className="grid auto-rows-fr gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          label="Application"
          value={snapshot.applicationAvailable ? "Responding" : "Unavailable"}
          tone={snapshot.applicationAvailable ? "good" : "bad"}
          hint="Live page request"
        />
        <MetricCard
          label="Supabase database"
          value={snapshot.databaseAvailable ? "Connected" : "Unavailable"}
          tone={snapshot.databaseAvailable ? (databaseSlow ? "warning" : "good") : "bad"}
          hint={`Probe ${formatMetric(snapshot.databaseResponseMs)}`}
        />
        <MetricCard
          label="Failed audit events · 24h"
          value={snapshot.failedAuditEvents24h ?? "Unavailable"}
          tone={snapshot.failedAuditEvents24h ? "warning" : "neutral"}
        />
        <MetricCard
          label="Failed deliveries · 24h"
          value={snapshot.failedNotificationDeliveries24h ?? "Unavailable"}
          tone={snapshot.failedNotificationDeliveries24h ? "warning" : "neutral"}
        />
      </section>

      <section aria-label="Browser performance and alerts" className="grid gap-3 xl:grid-cols-2">
        <div className="rounded-xl border bg-card shadow-sm">
          <div className="border-b px-4 py-3 text-sm font-semibold">Browser performance</div>
          <div className="grid gap-3 p-3 sm:grid-cols-3">
            <MetricCard label="Document TTFB" value={formatMetric(browserMetrics.ttfbMs)} />
            <MetricCard label="Document load" value={formatMetric(browserMetrics.pageLoadMs)} />
            <MetricCard
              label="JavaScript errors"
              value={browserMetrics.javascriptErrors}
              hint="This page session"
              tone={browserMetrics.javascriptErrors ? "warning" : "neutral"}
            />
          </div>
        </div>

        <div className="rounded-xl border bg-card shadow-sm">
          <div className="border-b px-4 py-3 text-sm font-semibold">Current alerts</div>
          <div className="space-y-3 p-4">
            {alerts.length ? (
              alerts.map((alert) => (
                <div className="flex items-start gap-2.5" key={alert.title}>
                  <AlertTriangle
                    className={cn(
                      "mt-0.5 size-4 shrink-0",
                      alert.severity === "bad" ? "text-red-600" : "text-amber-600",
                    )}
                  />
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{alert.title}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">{alert.detail}</p>
                  </div>
                </div>
              ))
            ) : (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <CircleCheck className="size-4 text-emerald-600" />
                No active alerts in the available checks
              </div>
            )}
          </div>
        </div>

      </section>

      <section aria-label="Monitoring coverage" className="rounded-xl border bg-card shadow-sm">
        <div className="border-b px-4 py-3 text-sm font-semibold">Monitoring coverage</div>
        <div className="grid auto-rows-fr gap-3 p-3 md:grid-cols-2 xl:grid-cols-3">
          <MetricCard label="Alert history" value="Unavailable" hint="No provider connected" />
          <MetricCard label="Performance trends" value="Unavailable" hint="No provider connected" />
          <div className="flex min-h-[112px] flex-col justify-between gap-4 rounded-xl border bg-card px-4 py-3 shadow-sm">
            <div className="flex items-start gap-3">
              <Activity className="mt-0.5 size-4 shrink-0 text-amber-600" />
              <div>
                <p className="text-sm font-medium">New Relic connection required</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  APM, alert history, and trends will appear after the Vercel integration is connected.
                </p>
              </div>
            </div>
            <a
              href="https://vercel.com/marketplace/newrelic"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-2 text-sm font-medium text-primary hover:underline"
            >
              <Server className="size-4" />
              Open Vercel integration <ExternalLink className="size-3.5" />
            </a>
          </div>
        </div>
      </section>
    </div>
  );
}
