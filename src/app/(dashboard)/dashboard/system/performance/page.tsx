import { SystemPerformanceDashboard } from "@/components/system-admin/system-performance-dashboard";
import { requireSuperAdminProfile } from "@/lib/system-admin/guards";
import { getSystemPerformanceSnapshot } from "@/lib/system-admin/performance-monitoring";
import { createClient } from "@/lib/supabase/server";

export default async function SystemPerformancePage() {
  const profile = await requireSuperAdminProfile();
  let initialSnapshot;

  try {
    const supabase = await createClient();
    initialSnapshot = await getSystemPerformanceSnapshot(
      supabase,
      profile.employee.organizationId,
    );
  } catch {
    initialSnapshot = {
      sampledAt: new Date().toISOString(),
      applicationAvailable: true,
      databaseAvailable: false,
      databaseResponseMs: null,
      failedAuditEvents24h: null,
      failedNotificationDeliveries24h: null,
    };
  }

  return <SystemPerformanceDashboard initialSnapshot={initialSnapshot} />;
}
