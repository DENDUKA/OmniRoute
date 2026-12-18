import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildUsagePage,
  buildUsageWindowSql,
  normalizeUsageLimit,
  projectUsageRow,
} from "../../../src/lib/integrations/orrSubscriptionUsage.ts";
import { ORR_MACHINE_ID } from "../../../src/lib/integrations/orrContracts.ts";

const BASE_ROW = {
  id: 42,
  connection_id: "conn-1",
  provider: "antigravity",
  model: "gemini-3-pro",
  account_label: "sub-1",
  api_key_id: "key-1",
  api_key_name: "orr key",
  tokens_input: 100,
  tokens_output: 200,
  tokens_cache_read: 300,
  tokens_cache_creation: 400,
  tokens_reasoning: 500,
  success: 1,
  status: "200",
  usage_provenance: "reported",
  timestamp: "2026-01-01T00:00:10.000Z",
};

test("projectUsageRow maps a usage_history row onto the ORR contract", () => {
  const projected = projectUsageRow(BASE_ROW);
  assert.deepEqual(projected, {
    id: 42,
    connectionId: "conn-1",
    provider: "antigravity",
    model: "gemini-3-pro",
    accountLabel: "sub-1",
    apiKeyId: "key-1",
    apiKeyName: "orr key",
    tokensInput: 100,
    tokensOutput: 200,
    tokensCacheRead: 300,
    tokensCacheCreation: 400,
    tokensReasoning: 500,
    success: true,
    status: "200",
    usageProvenance: "reported",
    timestamp: "2026-01-01T00:00:10.000Z",
  });
});

test("projectUsageRow turns null/undefined numeric fields into 0 and success into a boolean", () => {
  const projected = projectUsageRow({
    id: 7,
    connection_id: "conn-2",
    tokens_input: null,
    tokens_output: undefined,
    tokens_cache_read: null,
    tokens_cache_creation: undefined,
    tokens_reasoning: null,
    success: 0,
    timestamp: "2026-01-01T00:00:00.000Z",
  });

  assert.equal(projected?.tokensInput, 0);
  assert.equal(projected?.tokensOutput, 0);
  assert.equal(projected?.tokensCacheRead, 0);
  assert.equal(projected?.tokensCacheCreation, 0);
  assert.equal(projected?.tokensReasoning, 0);
  assert.equal(projected?.success, false);
  assert.equal(typeof projected?.success, "boolean");
  assert.equal(projected?.usageProvenance, null);
  assert.equal(projected?.accountLabel, null);
  assert.equal(projected?.apiKeyId, null);
});

test("projectUsageRow drops rows without a connection_id", () => {
  assert.equal(projectUsageRow({ ...BASE_ROW, connection_id: null }), null);
  assert.equal(projectUsageRow({ ...BASE_ROW, connection_id: undefined }), null);
  assert.equal(projectUsageRow({ ...BASE_ROW, connection_id: "" }), null);
});

test("projectUsageRow keeps failed rows with their tokens (the subscription was loaded anyway)", () => {
  const projected = projectUsageRow({
    ...BASE_ROW,
    success: 0,
    status: "499",
    tokens_input: 1234,
    tokens_output: 0,
  });

  assert.notEqual(projected, null);
  assert.equal(projected?.success, false);
  assert.equal(projected?.status, "499");
  assert.equal(projected?.tokensInput, 1234);
});

test("buildUsageWindowSql selects a half-open (since, until] window on ORR-owned keys", () => {
  const sql = buildUsageWindowSql(true);

  assert.match(sql, /FROM usage_history u/);
  assert.match(sql, /JOIN api_keys k ON k\.id = u\.api_key_id/);
  assert.match(sql, /k\.machine_id = \?/);
  assert.match(sql, /u\.timestamp > \?/);
  assert.match(sql, /u\.timestamp <= \?/);
  assert.match(sql, /ORDER BY u\.timestamp/);
  assert.match(sql, /LIMIT \?/);
  assert.match(sql, /u\.usage_provenance/);
});

test("buildUsageWindowSql never reads usage_provenance when the column is absent", () => {
  const sql = buildUsageWindowSql(false);
  // The key is kept in the result shape as a constant NULL so projection and
  // the contract stay identical; only the column reference must disappear.
  assert.doesNotMatch(sql, /u\.usage_provenance/);
  assert.match(sql, /NULL AS usage_provenance/);
  assert.match(sql, /u\.timestamp > \?/);
  assert.match(sql, /u\.timestamp <= \?/);
  assert.match(sql, /LIMIT \?/);
});

test("buildUsageWindowSql carries the ORR machine id through a bound parameter only", () => {
  const sql = buildUsageWindowSql(true);
  assert.equal(sql.includes(ORR_MACHINE_ID), false, "machine id must stay a bound parameter");
});

test("normalizeUsageLimit falls back to 1000 for anything non-numeric", () => {
  assert.equal(normalizeUsageLimit(null), 1000);
  assert.equal(normalizeUsageLimit(""), 1000);
  assert.equal(normalizeUsageLimit("abc"), 1000);
  assert.equal(normalizeUsageLimit("NaN"), 1000);
});

test("normalizeUsageLimit clamps to [1, 10000]", () => {
  assert.equal(normalizeUsageLimit("0"), 1);
  assert.equal(normalizeUsageLimit("-5"), 1);
  assert.equal(normalizeUsageLimit("1"), 1);
  assert.equal(normalizeUsageLimit("250"), 250);
  assert.equal(normalizeUsageLimit("10001"), 10000);
  assert.equal(normalizeUsageLimit("999999999"), 10000);
});

test("buildUsagePage reports a full page by what SQL returned, not by what survived projection", () => {
  // 3 rows read, one of them unprojectable: the page is still full.
  const page = buildUsagePage(
    [
      { ...BASE_ROW, id: 1, timestamp: "2026-01-01T00:00:01.000Z" },
      { ...BASE_ROW, id: 2, connection_id: null, timestamp: "2026-01-01T00:00:02.000Z" },
      { ...BASE_ROW, id: 3, timestamp: "2026-01-01T00:00:03.000Z" },
    ],
    3
  );

  assert.equal(page.rows.length, 2, "the row without connection_id is projected away");
  assert.equal(page.fullPage, true, "a full SQL page must stay full after projection");
  assert.equal(page.nextSince, "2026-01-01T00:00:03.000Z");
});

test("buildUsagePage advances nextSince on a projected-away row so the collector cannot loop", () => {
  const page = buildUsagePage(
    [
      { ...BASE_ROW, id: 1, timestamp: "2026-01-01T00:00:01.000Z" },
      { ...BASE_ROW, id: 2, connection_id: null, timestamp: "2026-01-01T00:00:09.000Z" },
    ],
    10
  );

  assert.equal(page.rows.length, 1);
  assert.equal(page.nextSince, "2026-01-01T00:00:09.000Z");
  assert.equal(page.fullPage, false);
});

test("buildUsagePage reports an empty page with a null watermark", () => {
  const page = buildUsagePage([], 1000);
  assert.deepEqual(page, { rows: [], nextSince: null, fullPage: false });
});

test("buildUsagePage reports a short page as not full", () => {
  const page = buildUsagePage([BASE_ROW], 1000);
  assert.equal(page.rows.length, 1);
  assert.equal(page.fullPage, false);
  assert.equal(page.nextSince, "2026-01-01T00:00:10.000Z");
});
