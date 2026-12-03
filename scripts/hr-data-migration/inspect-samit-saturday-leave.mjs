import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { loadEnv, requireSupabaseEnv } from "./lib/env.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const env = loadEnv(ROOT);
const { url, key } = requireSupabaseEnv(env);
const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

const { data: emp, error } = await sb
  .schema("hrms")
  .from("employees")
  .select("id, employee_code, first_name, last_name, organization_id")
  .or("employee_code.eq.IF2026017,first_name.ilike.%samit%")
  .is("deleted_at", null);
if (error) throw error;

const employee = (emp ?? []).find((row) =>
  `${row.first_name} ${row.last_name}`.toLowerCase().includes("samit"),
);
if (!employee) throw new Error("Samit not found");

const { data: settings } = await sb
  .schema("hrms")
  .from("organization_settings")
  .select("settings, work_week_start_day")
  .eq("organization_id", employee.organization_id)
  .maybeSingle();

const { data: attendance } = await sb
  .schema("hrms")
  .from("attendance_records")
  .select("id, attendance_date, attendance_status, check_in_at, check_out_at, source, remarks, notes")
  .eq("employee_id", employee.id)
  .gte("attendance_date", "2026-11-01")
  .lte("attendance_date", "2026-11-09")
  .is("deleted_at", null)
  .order("attendance_date");

const { data: requests } = await sb
  .schema("hrms")
  .from("leave_requests")
  .select(
    "id, start_date, end_date, total_days, request_status, day_period, reason, leave_types:leave_type_id (code, name)",
  )
  .eq("employee_id", employee.id)
  .is("deleted_at", null)
  .order("start_date", { ascending: false })
  .limit(15);

console.log(
  JSON.stringify(
    {
      employee,
      weekend: settings?.settings?.weekend_rules ?? settings?.settings,
      attendance,
      requests,
    },
    null,
    2,
  ),
);
