import type { AuthSupabaseClient } from "@/lib/auth/profile-loader";

export type SystemPerformanceSnapshot = {
  sampledAt: string;
  applicationAvailable: boolean;
  databaseAvailable: boolean;
  databaseResponseMs: number | null;
  failedAuditEvents24h: number | null;
  failedNotificationDeliveries24h: number | null;
};

export async function getSystemPerformanceSnapshot(
  supabase: AuthSupabaseClient,
  organizationId: string,
): Promise<SystemPerformanceSnapshot> {
  const sampledAt = new Date().toISOString();
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const databaseProbePromise = (async () => {
    const startedAt = performance.now();
    const result = await supabase
      .schema("hrms")
      .from("employees")
      .select("id")
      .eq("organization_id", organizationId)
      .is("deleted_at", null)
      .limit(1);

    return {
      result: { error: result.error },
      responseMs: Math.round(performance.now() - startedAt),
    };
  })();

  const [databaseProbe, failedAuditEvents, failedDeliveries] = await Promise.all([
    databaseProbePromise,
    supabase
      .schema("hrms")
      .from("audit_logs")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", organizationId)
      .eq("event_status", "failed")
      .gte("occurred_at", since24h)
      .is("deleted_at", null)
      .is("archived_at", null),
    supabase
      .schema("hrms")
      .from("notification_deliveries")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", organizationId)
      .eq("delivery_status", "failed")
      .gte("created_at", since24h)
      .is("deleted_at", null),
  ]);

  const databaseAvailable = !databaseProbe.result.error;

  return {
    sampledAt,
    applicationAvailable: true,
    databaseAvailable,
    databaseResponseMs: databaseAvailable ? databaseProbe.responseMs : null,
    failedAuditEvents24h: failedAuditEvents.error ? null : (failedAuditEvents.count ?? 0),
    failedNotificationDeliveries24h: failedDeliveries.error ? null : (failedDeliveries.count ?? 0),
  };
}
