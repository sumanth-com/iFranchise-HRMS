import assert from "node:assert/strict";
import { test } from "node:test";

import { createIntentPrefetch } from "./intent-prefetch";

test("intent prefetch only warms the latest focused destination", async () => {
  const warmed: string[] = [];
  const intent = createIntentPrefetch((path) => warmed.push(path), 5);

  intent.hover("/employee/attendance");
  intent.hover("/employee/payroll");
  await new Promise((resolve) => setTimeout(resolve, 15));

  assert.deepEqual(warmed, ["/employee/payroll"]);
});

test("press prefetches immediately and cancels the pending hover", async () => {
  const warmed: string[] = [];
  const intent = createIntentPrefetch((path) => warmed.push(path), 20);

  intent.hover("/employee/attendance");
  intent.press("/employee/payroll");
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.deepEqual(warmed, ["/employee/payroll"]);
});
