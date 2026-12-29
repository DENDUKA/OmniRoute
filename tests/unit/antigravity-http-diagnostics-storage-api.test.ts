import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-ag-http-diag-storage-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_ENCRYPTION_KEY = "synthetic-ag-http-diagnostics-storage-api-test-key-0001";

const core = await import("../../src/lib/db/core.ts");
const db = await import("../../src/lib/db/antigravityHttpDiagnostics.ts");
const diagnosticsStorage = await import("../../src/lib/db/antigravityHttpDiagnosticsStorage.ts");
const capture = await import("../../open-sse/utils/antigravityHttpDiagnostics.ts");
const params = await import("../../src/lib/api/antigravityHttpDiagnosticsParams.ts");
const routeGuard = await import("../../src/server/authz/routeGuard.ts");

const DEFAULTS = db.DEFAULT_ANTIGRAVITY_HTTP_LIMITS;

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function resetDiagnostics() {
  const raw = diagnosticsStorage.getAntigravityHttpDiagnosticsStorage();
  raw.prepare("DELETE FROM antigravity_http_diagnostics_records").run();
  raw
    .prepare(
      `UPDATE antigravity_http_diagnostics_config
          SET enabled = 0, enabled_at = NULL, disabled_at = NULL, expires_at = NULL,
              connection_filter_json = NULL, max_record_bytes = ?, max_total_bytes = ?,
              max_records = ?, retention_ms = ?, max_stream_fragments = ?,
              evicted_count = 0, dropped_write_count = 0, last_cleanup_at = NULL, updated_at = 0
        WHERE id = 1`
    )
    .run(
      DEFAULTS.maxRecordBytes,
      DEFAULTS.maxTotalBytes,
      DEFAULTS.maxRecords,
      DEFAULTS.retentionMs,
      DEFAULTS.maxStreamFragments
    );
}

function enable(
  overrides: Partial<Parameters<typeof db.updateAntigravityHttpDiagnosticsConfig>[0]> = {}
) {
  return db.updateAntigravityHttpDiagnosticsConfig({
    enabled: true,
    durationMinutes: 10,
    ...overrides,
  });
}

let sequence = 0;
function attemptInput(
  overrides: Partial<Parameters<typeof db.insertAntigravityHttpAttempt>[0]> = {}
) {
  sequence++;
  const now = Date.now();
  return {
    id: `record-${sequence}`,
    attemptId: `attempt-${sequence}`,
    logicalId: `logical-${sequence}`,
    attemptNumber: 1,
    operation: "generate",
    provider: "antigravity",
    connectionId: "conn-default",
    model: "model-default",
    background: false,
    retryReason: null,
    startedAt: now,
    method: "POST",
    url: "https://example.invalid/v1internal:streamGenerateContent?alt=sse",
    requestHeaders: { authorization: "Bearer __STORAGE_FAKE_TOKEN__" },
    requestBody: JSON.stringify({ prompt: "__STORAGE_FAKE_PROMPT__" }),
    requestBytes: Buffer.byteLength(JSON.stringify({ prompt: "__STORAGE_FAKE_PROMPT__" })),
    requestTruncated: false,
    observationPoint: "application_before_transport",
    transport: "node_fetch",
    noLog: false,
    state: "complete" as const,
    outcome: "success" as const,
    ...overrides,
  };
}

test("storage is disabled by default and exposes its full status contract", () => {
  resetDiagnostics();
  const status = db.getAntigravityHttpDiagnosticsStatus();
  assert.equal(status.version, db.ANTIGRAVITY_HTTP_DIAGNOSTICS_FORMAT_VERSION);
  assert.equal(status.enabled, false);
  assert.equal(status.active, false);
  assert.equal(status.enabledAt, null);
  assert.equal(status.expiresAt, null);
  assert.equal(status.connectionIds, null);
  assert.deepEqual(status.limits, DEFAULTS);
  assert.equal(status.usage.recordCount, 0);
  assert.equal(status.usage.totalBytes, 0);
  assert.equal(status.usage.inProgressCount, 0);
  assert.equal(status.counters.evictedRecords, 0);
  assert.equal(status.counters.droppedWrites, 0);
  assert.ok(status.supported.operations.includes("generate"));
  assert.ok(status.supported.recordStates.includes("truncated"));
  assert.ok(status.supported.outcomes.includes("cancelled"));
  assert.ok(status.supported.observationPoints.includes("transport_bridge_request"));
  assert.ok(status.supported.transports.includes("antigravity_go_tls"));
  assert.equal(db.getAntigravityHttpDiagnosticsCaptureConfig(), null);
});

test("enable/disable persist mode lifetime, filters and limits; expiry closes the mode", () => {
  resetDiagnostics();
  const before = Date.now();
  const enabled = enable({
    durationMinutes: 5,
    connectionIds: [" conn-a ", "conn-b", "conn-a"],
    maxRecordBytes: 2_048,
    maxTotalBytes: 10_000,
    maxRecords: 25,
    retentionMs: 120_000,
    maxStreamFragments: 12,
  });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.active, true);
  assert.ok(enabled.enabledAt !== null);
  assert.ok(enabled.expiresAt !== null);
  const expiresAt = Date.parse(enabled.expiresAt!);
  assert.ok(expiresAt >= before + 5 * 60_000 - 1_000);
  assert.ok(expiresAt <= Date.now() + 5 * 60_000 + 1_000);
  assert.deepEqual(enabled.connectionIds, ["conn-a", "conn-b"]);
  assert.deepEqual(enabled.limits, {
    maxRecordBytes: 2_048,
    maxTotalBytes: 10_000,
    maxRecords: 25,
    retentionMs: 120_000,
    maxStreamFragments: 12,
  });
  assert.deepEqual(db.getAntigravityHttpDiagnosticsCaptureConfig(), {
    maxRecordBytes: 2_048,
    maxTotalBytes: 10_000,
    maxRecords: 25,
    retentionMs: 120_000,
    maxStreamFragments: 12,
    connectionIds: ["conn-a", "conn-b"],
  });

  const disabled = db.updateAntigravityHttpDiagnosticsConfig({ enabled: false });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.active, false);
  assert.equal(disabled.expiresAt, null);
  assert.equal(db.getAntigravityHttpDiagnosticsCaptureConfig(), null);

  const reenabled = enable({ durationMinutes: 1 });
  assert.equal(reenabled.active, true);
  // Force expiry to verify the effective state closes without a request-side write.
  diagnosticsStorage
    .getAntigravityHttpDiagnosticsStorage()
    .prepare("UPDATE antigravity_http_diagnostics_config SET expires_at = ? WHERE id = 1")
    .run(Date.now() - 1_000);
  assert.equal(db.getAntigravityHttpDiagnosticsCaptureConfig(), null);
  const expiredStatus = db.getAntigravityHttpDiagnosticsStatus();
  assert.equal(expiredStatus.enabled, false);
  assert.equal(expiredStatus.active, false);
  assert.equal(expiredStatus.expiresAt, null);
  assert.throws(
    () => db.updateAntigravityHttpDiagnosticsConfig({ maxRecordBytes: 100 }),
    /maxRecordBytes/
  );
  assert.throws(
    () => db.updateAntigravityHttpDiagnosticsConfig({ durationMinutes: 9_999 }),
    /durationMinutes/
  );
});

test("connection filter limits capture to the configured connections", async () => {
  resetDiagnostics();
  enable({ connectionIds: ["conn-allowed"] });
  const calls: string[] = [];
  const fakeFetch = async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const send = (logicalId: string, connectionId: string) =>
    capture.runWithAntigravityDiagnosticContext(
      {
        logicalId,
        operation: "generate",
        provider: "antigravity",
        connectionId,
        model: "m",
        background: false,
        noLog: false,
      },
      async () => {
        const response = await capture.sendWithAntigravityDiagnostics(
          fakeFetch,
          "https://example.invalid/v1internal:generateContent",
          { method: "POST", body: "{}" },
          { transport: "node_fetch" }
        );
        await response.text();
      }
    );
  await send("logical-blocked", "conn-blocked");
  await send("logical-allowed", "conn-allowed");
  assert.equal(calls.length, 2);
  const records = db.listAntigravityHttpAttempts({}, { limit: 20 }).data;
  assert.equal(records.length, 1);
  assert.equal(records[0].connectionId, "conn-allowed");
  assert.equal(records[0].logicalId, "logical-allowed");
});

test("per-record size limit truncates bodies, records original sizes and marks the record truncated", async () => {
  resetDiagnostics();
  enable({ maxRecordBytes: 1_024 });
  const bigRequest = JSON.stringify({ prompt: "R".repeat(5_000) });
  const bigResponse = JSON.stringify({ echo: "S".repeat(5_000) });
  const fakeFetch = async () =>
    new Response(bigResponse, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  await capture.runWithAntigravityDiagnosticContext(
    {
      logicalId: "logical-big",
      operation: "generate",
      provider: "antigravity",
      connectionId: "conn-big",
      model: "m",
      background: false,
      noLog: false,
    },
    async () => {
      const response = await capture.sendWithAntigravityDiagnostics(
        fakeFetch,
        "https://example.invalid/v1internal:generateContent",
        { method: "POST", body: bigRequest },
        { transport: "node_fetch" }
      );
      assert.equal(await response.text(), bigResponse);
    }
  );
  const record = db.getAntigravityHttpAttempt(
    db.listAntigravityHttpAttempts({}, { limit: 5 }).data[0].id
  );
  assert.ok(record);
  assert.equal(record!.state, "truncated");
  assert.equal(record!.requestTruncated, true);
  assert.equal(record!.responseTruncated, true);
  assert.equal(record!.requestBytes, Buffer.byteLength(bigRequest));
  assert.equal(record!.responseBytes, Buffer.byteLength(bigResponse));
  assert.ok(
    record!.requestBody === null ||
      Buffer.byteLength(record!.requestBody) < Buffer.byteLength(bigRequest)
  );
  assert.ok(
    record!.responseBody === null ||
      Buffer.byteLength(record!.responseBody) < Buffer.byteLength(bigResponse)
  );
  const raw = diagnosticsStorage
    .getAntigravityHttpDiagnosticsStorage()
    .prepare("SELECT record_bytes FROM antigravity_http_diagnostics_records WHERE id = ?")
    .get(record!.id) as { record_bytes: number };
  assert.ok(raw.record_bytes <= 1_024, `record_bytes ${raw.record_bytes} must stay bounded`);
});

test("record-count and total-volume limits evict oldest records and expose counters", () => {
  resetDiagnostics();
  const now = Date.now();
  enable({ maxRecords: 2, maxTotalBytes: 1_000_000 });
  assert.equal(
    db.insertAntigravityHttpAttempt(attemptInput({ logicalId: "oldest", startedAt: now - 3_000 })),
    true
  );
  assert.equal(
    db.insertAntigravityHttpAttempt(attemptInput({ logicalId: "middle", startedAt: now - 2_000 })),
    true
  );
  assert.equal(
    db.insertAntigravityHttpAttempt(attemptInput({ logicalId: "newest", startedAt: now - 1_000 })),
    true
  );
  const afterCount = db.listAntigravityHttpAttempts({}, { limit: 10 });
  assert.equal(afterCount.meta.total, 2);
  assert.deepEqual(
    afterCount.data.map((record) => record.logicalId),
    ["newest", "middle"]
  );
  assert.equal(db.getAntigravityHttpDiagnosticsStatus().counters.evictedRecords, 1);

  resetDiagnostics();
  enable({ maxRecords: 100, maxTotalBytes: 1_500 });
  const hugeBody = "T".repeat(700);
  for (let i = 0; i < 4; i++) {
    db.insertAntigravityHttpAttempt(
      attemptInput({
        logicalId: `volume-${i}`,
        startedAt: now - 4_000 + i * 100,
        requestBody: hugeBody,
        requestBytes: hugeBody.length,
        responseHeaders: { "x-large": "H".repeat(300) },
      })
    );
  }
  const status = db.getAntigravityHttpDiagnosticsStatus();
  assert.ok(status.usage.totalBytes <= 1_500, `totalBytes ${status.usage.totalBytes} exceeds cap`);
  assert.ok(status.usage.recordCount < 4);
  assert.ok(status.counters.evictedRecords >= 1);
  assert.equal(
    db.listAntigravityHttpAttempts({}, { limit: 20 }).meta.total,
    status.usage.recordCount
  );
});

test("a failed insert increments droppedWrites without throwing or corrupting stored rows", () => {
  resetDiagnostics();
  enable();
  const input = attemptInput({ logicalId: "dedupe-attempt" });
  assert.equal(db.insertAntigravityHttpAttempt(input), true);
  const before = db.getAntigravityHttpDiagnosticsStatus();
  assert.equal(before.counters.droppedWrites, 0);
  // Same attempt_id violates the unique key: persistence fails closed to a counter.
  assert.equal(db.insertAntigravityHttpAttempt({ ...input, id: "record-duplicate" }), false);
  const after = db.getAntigravityHttpDiagnosticsStatus();
  assert.equal(after.counters.droppedWrites, 1);
  assert.equal(after.usage.recordCount, 1);
  assert.equal(db.getAntigravityHttpAttempt(input.attemptId)?.id, input.id);
});

test("retention cleanup deletes old records, marks stale in-progress rows incomplete and clears all", () => {
  resetDiagnostics();
  enable({ retentionMs: 10 * 60_000 });
  const now = Date.now();
  db.insertAntigravityHttpAttempt(
    attemptInput({ logicalId: "expired-record", startedAt: now - 120_000 })
  );
  const fresh = attemptInput({ logicalId: "fresh-record", startedAt: now - 1_000 });
  db.insertAntigravityHttpAttempt(fresh);
  const inProgress = attemptInput({
    logicalId: "stale-in-progress",
    startedAt: now - 30_000,
    state: "in_progress",
    outcome: "in_progress",
  });
  db.insertAntigravityHttpAttempt(inProgress);
  diagnosticsStorage
    .getAntigravityHttpDiagnosticsStorage()
    .prepare("UPDATE antigravity_http_diagnostics_records SET updated_at = ? WHERE attempt_id = ?")
    .run(now - 10 * 60_000, inProgress.attemptId);
  db.updateAntigravityHttpDiagnosticsConfig({ retentionMs: 60_000 });

  const cleanup = db.cleanupAntigravityHttpDiagnostics();
  assert.equal(cleanup.errors, 0);
  assert.equal(cleanup.deleted, 1);
  assert.equal(cleanup.markedIncomplete, 1);
  assert.equal(db.getAntigravityHttpAttempt(fresh.attemptId)?.state, "complete");
  const stale = db.getAntigravityHttpAttempt(inProgress.attemptId);
  assert.ok(stale);
  assert.equal(stale!.state, "incomplete");
  assert.equal(stale!.outcome, "incomplete");
  assert.ok(stale!.endedAt !== null);
  assert.equal(db.getAntigravityHttpAttempt("expired-record"), null);
  assert.ok(db.getAntigravityHttpDiagnosticsStatus().counters.lastCleanupAt !== null);

  const remaining = db.listAntigravityHttpAttempts({}, { limit: 10 }).data;
  assert.equal(remaining.length, 2);
  const cleared = db.clearAntigravityHttpDiagnosticsRecords();
  assert.equal(cleared, 2);
  assert.equal(db.listAntigravityHttpAttempts({}, { limit: 10 }).meta.total, 0);
});

test("list filters, grouping order and pagination work over the stored journal", () => {
  resetDiagnostics();
  enable();
  const now = Date.now();
  const records = [
    attemptInput({
      logicalId: "logical-filter",
      attemptNumber: 1,
      operation: "generate",
      connectionId: "conn-a",
      model: "model-a",
      status: 200,
      outcome: "success",
      startedAt: now - 3_000,
    }),
    attemptInput({
      logicalId: "logical-filter",
      attemptNumber: 2,
      operation: "generate",
      connectionId: "conn-a",
      model: "model-b",
      status: 429,
      outcome: "http_error",
      startedAt: now - 2_000,
      responseBody: JSON.stringify({ error: "rate limited" }),
    }),
    attemptInput({
      logicalId: "logical-oauth",
      attemptNumber: 1,
      operation: "oauth_refresh",
      connectionId: "conn-b",
      model: null,
      status: 200,
      outcome: "success",
      background: true,
      startedAt: now - 1_000,
    }),
  ];
  for (const record of records) {
    assert.equal(db.insertAntigravityHttpAttempt(record), true);
    if (record.status !== null) {
      assert.equal(
        db.updateAntigravityHttpAttempt(record.attemptId, {
          status: record.status,
          outcome: record.outcome,
          state: record.state,
          responseBody: record.responseBody ?? null,
          endedAt: record.startedAt + 5,
          durationMs: 5,
        }),
        true
      );
    }
  }

  const grouped = db.listAntigravityHttpAttempts(
    { logicalId: "logical-filter", order: "asc" },
    { limit: 10, offset: 0 }
  );
  assert.equal(grouped.meta.total, 2);
  assert.deepEqual(
    grouped.data.map((record) => record.attemptNumber),
    [1, 2]
  );
  const filtered = db.listAntigravityHttpAttempts({
    operations: ["oauth_refresh"],
    connectionIds: ["conn-b"],
    statuses: [200],
    outcomes: ["success"],
    states: ["complete"],
    background: true,
    from: now - 1_500,
    to: now,
  });
  assert.equal(filtered.meta.total, 1);
  assert.equal(filtered.data[0].logicalId, "logical-oauth");
  const page = db.listAntigravityHttpAttempts({}, { limit: 1, offset: 1 });
  assert.equal(page.meta.total, 3);
  assert.equal(page.data.length, 1);
  assert.equal(page.meta.limit, 1);
  assert.equal(page.meta.offset, 1);
  const byModel = db.listAntigravityHttpAttempts({ model: "model-b" });
  assert.equal(byModel.meta.total, 1);
  const byAttempt = db.listAntigravityHttpAttempts({ attemptId: records[1].attemptId });
  assert.equal(byAttempt.meta.total, 1);
  assert.equal(byAttempt.data[0].logicalId, "logical-filter");
});

test("API query/config validation rejects malformed inputs with clear messages", () => {
  const valid = params.parseRecordListQuery(
    new URLSearchParams({
      operation: "generate,oauth_refresh",
      connectionId: "conn-a,conn-b",
      status: "200,429",
      outcome: "success,http_error",
      state: "complete,truncated",
      logicalId: "logical-1",
      model: "model-1",
      background: "true",
      noLog: "false",
      from: "2026-01-01T00:00:00.000Z",
      to: String(Date.now()),
      limit: "25",
      offset: "5",
      order: "asc",
    })
  );
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.deepEqual(valid.value.filters.operations, ["generate", "oauth_refresh"]);
    assert.deepEqual(valid.value.filters.connectionIds, ["conn-a", "conn-b"]);
    assert.deepEqual(valid.value.filters.statuses, [200, 429]);
    assert.equal(valid.value.filters.background, true);
    assert.equal(valid.value.filters.noLog, false);
    assert.equal(valid.value.limit, 25);
    assert.equal(valid.value.offset, 5);
    assert.equal(valid.value.filters.order, "asc");
  }
  for (const [query, pattern] of [
    [{ operation: "unknown_op" }, /operation/],
    [{ status: "abc" }, /status/],
    [{ status: "99" }, /status/],
    [{ outcome: "nope" }, /outcome/],
    [{ state: "nope" }, /state/],
    [{ background: "maybe" }, /background/],
    [{ from: "not-a-date" }, /from/],
    [{ from: "2000", to: "1000" }, /from/],
    [{ limit: "0" }, /limit/],
    [{ limit: "201" }, /limit/],
    [{ offset: "-1" }, /offset/],
    [{ order: "sideways" }, /order/],
  ] as Array<[Record<string, string>, RegExp]>) {
    const result = params.parseRecordListQuery(new URLSearchParams(query));
    assert.equal(result.ok, false, JSON.stringify(query));
    if (!result.ok) assert.match(result.message, pattern);
  }
  assert.equal(params.parseConfigBody({ unknown: 1 }).ok, false);
  assert.equal(params.parseConfigBody({ maxRecordBytes: 100 }).ok, false);
  assert.equal(params.parseConfigBody({ durationMinutes: 0 }).ok, false);
  assert.equal(params.parseConfigBody({ connectionIds: ["ok"] }).ok, true);
  assert.equal(params.parseEnableBody({}).ok, true);
  assert.equal(params.parseExportQuery(new URLSearchParams({ ids: "a,b" })).ok, true);
  const tooManyIds = Array.from({ length: 101 }, (_, i) => `id-${i}`).join(",");
  assert.equal(params.parseExportQuery(new URLSearchParams({ ids: tooManyIds })).ok, false);
});

test("every diagnostics API route enforces management auth and is ALWAYS_PROTECTED", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const routeFiles = [
    "src/app/api/diagnostics/antigravity-http/status/route.ts",
    "src/app/api/diagnostics/antigravity-http/config/route.ts",
    "src/app/api/diagnostics/antigravity-http/enable/route.ts",
    "src/app/api/diagnostics/antigravity-http/disable/route.ts",
    "src/app/api/diagnostics/antigravity-http/cleanup/route.ts",
    "src/app/api/diagnostics/antigravity-http/records/route.ts",
    "src/app/api/diagnostics/antigravity-http/records/[id]/route.ts",
    "src/app/api/diagnostics/antigravity-http/export/route.ts",
  ];
  for (const relative of routeFiles) {
    const source = fs.readFileSync(path.join(repoRoot, relative), "utf8");
    assert.match(
      source,
      /requireManagementAuth\(req, \{\s*alwaysRequireAuth: true,\s*requiredAccessTokenScope: "admin",?\s*\}\)/,
      `${relative} must enforce management auth and admin access-token scope even in open mode`
    );
    const handlers = [...source.matchAll(/export async function (GET|PUT|POST|DELETE)\s*\(/g)];
    assert.ok(handlers.length > 0, `${relative} must export at least one handler`);
    for (let i = 0; i < handlers.length; i++) {
      const start = handlers[i].index ?? 0;
      const end =
        i + 1 < handlers.length ? (handlers[i + 1].index ?? source.length) : source.length;
      const body = source.slice(start, end);
      const authIndex = body.indexOf("requireManagementAuth(req");
      const dataIndexes = [
        body.indexOf("updateAntigravityHttpDiagnosticsConfig("),
        body.indexOf("listAntigravityHttpAttempts("),
        body.indexOf("getAntigravityHttpAttempt("),
        body.indexOf("getAntigravityHttpDiagnosticsStatus("),
        body.indexOf("cleanupAntigravityHttpDiagnostics("),
        body.indexOf("clearAntigravityHttpDiagnosticsRecords("),
        body.indexOf("listAntigravityHttpAttemptsForExport("),
        body.indexOf("parseConfigBody("),
        body.indexOf("parseEnableBody("),
        body.indexOf("parseRecordListQuery("),
        body.indexOf("parseExportQuery("),
      ].filter((index) => index >= 0);
      assert.ok(authIndex >= 0, `${relative} handler must call requireManagementAuth`);
      for (const dataIndex of dataIndexes) {
        assert.ok(
          authIndex < dataIndex,
          `${relative} must authenticate before reading/mutating diagnostics state`
        );
      }
    }
  }
  assert.ok(routeGuard.ALWAYS_PROTECTED_API_PATHS.includes("/api/diagnostics/antigravity-http"));
  for (const route of routeFiles) {
    const apiPath =
      `/api/${route.replace(/^src\/app\/api\//, "").replace(/\/route\.ts$/, "")}`.replace(
        /\[id\]/g,
        "record-id"
      );
    assert.equal(
      routeGuard.isAlwaysProtectedPath(apiPath),
      true,
      `${apiPath} must stay management-protected in open mode`
    );
  }
});

test("export returns full records for selected ids or filters and includes only those ids", () => {
  resetDiagnostics();
  enable();
  const first = attemptInput({ logicalId: "export-1" });
  const second = attemptInput({ logicalId: "export-2" });
  db.insertAntigravityHttpAttempt(first);
  db.insertAntigravityHttpAttempt(second);
  const byIds = db.listAntigravityHttpAttemptsForExport({}, [first.id]);
  assert.equal(byIds.length, 1);
  assert.equal(byIds[0].id, first.id);
  assert.equal(byIds[0].requestHeaders?.authorization, "Bearer __STORAGE_FAKE_TOKEN__");
  const byAttemptId = db.listAntigravityHttpAttemptsForExport({}, [second.attemptId]);
  assert.equal(byAttemptId.length, 1);
  assert.equal(byAttemptId[0].logicalId, "export-2");
  const byFilter = db.listAntigravityHttpAttemptsForExport({ logicalId: "export-2" });
  assert.equal(byFilter.length, 1);
  assert.equal(byFilter[0].logicalId, "export-2");
});
