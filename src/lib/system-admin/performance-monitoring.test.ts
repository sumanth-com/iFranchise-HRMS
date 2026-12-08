import assert from "node:assert/strict";
import { test } from "node:test";

import type { AuthSupabaseClient } from "@/lib/auth/profile-loader";
import { getSystemPerformanceSnapshot } from "./performance-monitoring";

test("database availability probe reads at most one employee id", async () => {
  const calls: Array<{ table: string; method: string; args: unknown[] }> = [];
  const responses: Record<string, { data: unknown[] | null; count: number | null; error: null }> = {
    employees: { data: [{ id: "employee-1" }], count: null, error: null },
    audit_logs: { data: null, count: 0, error: null },
    notification_deliveries: { data: null, count: 0, error: null },
  };

  const supabase = {
    schema: () => ({
      from: (table: string) => {
        const query = {
          select: (...args: unknown[]) => {
            calls.push({ table, method: "select", args });
            return query;
          },
          eq: (...args: unknown[]) => {
            calls.push({ table, method: "eq", args });
            return query;
          },
          is: (...args: unknown[]) => {
            calls.push({ table, method: "is", args });
            return query;
          },
          gte: (...args: unknown[]) => {
            calls.push({ table, method: "gte", args });
            return query;
          },
          limit: (...args: unknown[]) => {
            calls.push({ table, method: "limit", args });
            return query;
          },
          then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
            Promise.resolve(responses[table]).then(resolve, reject),
        };
        return query;
      },
    }),
  } as unknown as AuthSupabaseClient;

  const snapshot = await getSystemPerformanceSnapshot(supabase, "org-1");
  const employeeSelect = calls.find((call) => call.table === "employees" && call.method === "select");

  assert.deepEqual(employeeSelect?.args, ["id"]);
  assert.deepEqual(
    calls.find((call) => call.table === "employees" && call.method === "limit")?.args,
    [1],
  );
  assert.equal(calls.some((call) => call.table === "employees" && call.args.includes("exact")), false);
  assert.equal(snapshot.databaseAvailable, true);
  assert.equal(snapshot.failedAuditEvents24h, 0);
  assert.equal(snapshot.failedNotificationDeliveries24h, 0);
});
