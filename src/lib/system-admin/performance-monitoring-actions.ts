"use server";

import { requireSuperAdminProfile } from "@/lib/system-admin/guards";
import { getSystemPerformanceSnapshot } from "@/lib/system-admin/performance-monitoring";
import { createClient } from "@/lib/supabase/server";

export async function refreshSystemPerformanceSnapshotAction() {
  const profile = await requireSuperAdminProfile();

  try {
    const supabase = await createClient();
    const data = await getSystemPerformanceSnapshot(
      supabase,
      profile.employee.organizationId,
    );
    return { success: true as const, data };
  } catch {
    return {
      success: false as const,
      message: "The monitoring snapshot could not be refreshed. HRMS workflows are unaffected.",
    };
  }
}
