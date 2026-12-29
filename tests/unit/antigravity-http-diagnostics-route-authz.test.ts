import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeManagementSessionRequest } from "../helpers/managementSession.ts";

// The diagnostics journal returns unmasked credentials and can turn capture on
// or clear it. Every route must be management-authenticated (even in open mode)
// AND require an admin-scoped CLI access token: read/write `oma_` tokens must
// never reach GET records/{id}, export, status/config or any mutating endpoint.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-ag-diag-authz-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_ENCRYPTION_KEY = "synthetic-ag-diagnostics-route-authz-key-0001";
process.env.INITIAL_PASSWORD = "test-bootstrap-password-for-diagnostics-authz";
process.env.JWT_SECRET = "test-jwt-secret-for-diagnostics-authz";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const core = await import("../../src/lib/db/core.ts");
const db = await import("../../src/lib/db/antigravityHttpDiagnostics.ts");
const storage = await import("../../src/lib/db/antigravityHttpDiagnosticsStorage.ts");
const accessTokens = await import("../../src/lib/db/accessTokens.ts");
const recordsRoute =
  await import("../../src/app/api/diagnostics/antigravity-http/records/route.ts");
const recordRoute =
  await import("../../src/app/api/diagnostics/antigravity-http/records/[id]/route.ts");
const exportRoute = await import("../../src/app/api/diagnostics/antigravity-http/export/route.ts");
const statusRoute = await import("../../src/app/api/diagnostics/antigravity-http/status/route.ts");
const configRoute = await import("../../src/app/api/diagnostics/antigravity-http/config/route.ts");
const enableRoute = await import("../../src/app/api/diagnostics/antigravity-http/enable/route.ts");
const disableRoute =
  await import("../../src/app/api/diagnostics/antigravity-http/disable/route.ts");
const cleanupRoute =
  await import("../../src/app/api/diagnostics/antigravity-http/cleanup/route.ts");

const BASE = "http://localhost/api/diagnostics/antigravity-http";
const DEFAULTS = db.DEFAULT_ANTIGRAVITY_HTTP_LIMITS;
const FAKE_SECRET = "__FAKE_AUTHZ_DIAGNOSTICS_SECRET_DO_NOT_LEAK__";
const RECORD_ID = "authz-attempt-1";

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function resetDiagnostics() {
  const raw = storage.getAntigravityHttpDiagnosticsStorage();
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

function seedRecord(): void {
  const now = Date.now();
  const body = JSON.stringify({ prompt: FAKE_SECRET });
  assert.equal(
    db.insertAntigravityHttpAttempt({
      id: "authz-record-1",
      attemptId: RECORD_ID,
      logicalId: "authz-logical-1",
      attemptNumber: 1,
      operation: "generate",
      provider: "antigravity",
      connectionId: "conn-authz",
      model: "gemini-2.5-flash",
      background: false,
      retryReason: null,
      startedAt: now,
      method: "POST",
      url: "https://example.invalid/v1internal:generateContent",
      requestHeaders: { authorization: `Bearer ${FAKE_SECRET}` },
      requestBody: body,
      requestBytes: Buffer.byteLength(body),
      requestTruncated: false,
      observationPoint: "application_before_transport",
      transport: "node_fetch",
      noLog: false,
      state: "complete",
      outcome: "success",
    }),
    true
  );
}

function bearerRequest(pathname: string, method: string, token?: string, body?: unknown): Request {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`${BASE}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

type Endpoint = {
  label: string;
  method: string;
  path: string;
  call: (req: Request) => Promise<Response>;
};

function endpoints(): Endpoint[] {
  return [
    {
      label: "GET /records",
      method: "GET",
      path: "/records",
      call: (req) => recordsRoute.GET(req as never),
    },
    {
      label: "DELETE /records",
      method: "DELETE",
      path: "/records",
      call: (req) => recordsRoute.DELETE(req as never),
    },
    {
      label: "GET /records/{id}",
      method: "GET",
      path: `/records/${RECORD_ID}`,
      call: (req) => recordRoute.GET(req as never, { params: Promise.resolve({ id: RECORD_ID }) }),
    },
    {
      label: "GET /export",
      method: "GET",
      path: "/export",
      call: (req) => exportRoute.GET(req as never),
    },
    {
      label: "GET /status",
      method: "GET",
      path: "/status",
      call: (req) => statusRoute.GET(req as never),
    },
    {
      label: "GET /config",
      method: "GET",
      path: "/config",
      call: (req) => configRoute.GET(req as never),
    },
    {
      label: "PUT /config",
      method: "PUT",
      path: "/config",
      call: (req) => configRoute.PUT(req as never),
    },
    {
      label: "POST /enable",
      method: "POST",
      path: "/enable",
      call: (req) => enableRoute.POST(req as never),
    },
    {
      label: "POST /disable",
      method: "POST",
      path: "/disable",
      call: (req) => disableRoute.POST(req as never),
    },
    {
      label: "POST /cleanup",
      method: "POST",
      path: "/cleanup",
      call: (req) => cleanupRoute.POST(req as never),
    },
  ];
}

test("read/write access tokens and anonymous callers are rejected on every diagnostics endpoint", async () => {
  resetDiagnostics();
  db.updateAntigravityHttpDiagnosticsConfig({ enabled: true, durationMinutes: 10 });
  seedRecord();

  const readToken = accessTokens.createAccessToken({ name: "diag-read", scope: "read" }).secret;
  const writeToken = accessTokens.createAccessToken({ name: "diag-write", scope: "write" }).secret;

  for (const endpoint of endpoints()) {
    const body = endpoint.method === "GET" || endpoint.method === "DELETE" ? undefined : {};
    for (const [label, token, expected] of [
      ["read", readToken, 403],
      ["write", writeToken, 403],
      ["anonymous", undefined, 401],
    ] as const) {
      const response = await endpoint.call(
        bearerRequest(endpoint.path, endpoint.method, token, body)
      );
      assert.equal(
        response.status,
        expected,
        `${label} token on ${endpoint.label} must be ${expected}`
      );
      const text = await response.text();
      assert.equal(
        text.includes(FAKE_SECRET),
        false,
        `${label} token response on ${endpoint.label} must not leak diagnostic content`
      );
    }
  }

  // None of the rejected requests may have enabled capture or altered records.
  assert.equal(db.getAntigravityHttpDiagnosticsStatus().enabled, true);
  assert.ok(db.getAntigravityHttpAttempt(RECORD_ID));
});

test("admin access token and dashboard admin session still reach representative GET and POST", async () => {
  resetDiagnostics();
  db.updateAntigravityHttpDiagnosticsConfig({ enabled: true, durationMinutes: 10 });
  seedRecord();

  const adminToken = accessTokens.createAccessToken({ name: "diag-admin", scope: "admin" }).secret;
  const readToken = accessTokens.createAccessToken({ name: "diag-read-2", scope: "read" }).secret;

  // Representative GET: the full record is admin-only; read is refused with no body leak.
  const deniedGet = await recordRoute.GET(
    bearerRequest(`/records/${RECORD_ID}`, "GET", readToken) as never,
    { params: Promise.resolve({ id: RECORD_ID }) }
  );
  assert.equal(deniedGet.status, 403);
  assert.equal((await deniedGet.text()).includes(FAKE_SECRET), false);

  const adminGet = await recordRoute.GET(
    bearerRequest(`/records/${RECORD_ID}`, "GET", adminToken) as never,
    { params: Promise.resolve({ id: RECORD_ID }) }
  );
  assert.equal(adminGet.status, 200);
  const adminGetBody = (await adminGet.json()) as { data: { requestBody: string } };
  assert.ok(adminGetBody.data.requestBody.includes(FAKE_SECRET));

  const dashboardGet = await recordRoute.GET(
    (await makeManagementSessionRequest(`${BASE}/records/${RECORD_ID}`)) as never,
    { params: Promise.resolve({ id: RECORD_ID }) }
  );
  assert.equal(dashboardGet.status, 200);
  const dashboardGetBody = (await dashboardGet.json()) as { data: { requestBody: string } };
  assert.ok(dashboardGetBody.data.requestBody.includes(FAKE_SECRET));

  // Representative POST: enable is refused for read/write, accepted for admin and dashboard session.
  db.updateAntigravityHttpDiagnosticsConfig({ enabled: false });
  const writeToken = accessTokens.createAccessToken({
    name: "diag-write-2",
    scope: "write",
  }).secret;
  for (const [label, token] of [
    ["read", readToken],
    ["write", writeToken],
  ] as const) {
    const denied = await enableRoute.POST(
      bearerRequest("/enable", "POST", token, { durationMinutes: 5 }) as never
    );
    assert.equal(denied.status, 403, `${label} token must not enable diagnostics`);
    assert.equal(db.getAntigravityHttpDiagnosticsStatus().enabled, false);
  }

  const adminEnable = await enableRoute.POST(
    bearerRequest("/enable", "POST", adminToken, { durationMinutes: 5 }) as never
  );
  assert.equal(adminEnable.status, 200);
  assert.equal(db.getAntigravityHttpDiagnosticsStatus().active, true);

  db.updateAntigravityHttpDiagnosticsConfig({ enabled: false });
  const dashboardEnable = await enableRoute.POST(
    (await makeManagementSessionRequest(`${BASE}/enable`, {
      method: "POST",
      body: { durationMinutes: 5 },
    })) as never
  );
  assert.equal(dashboardEnable.status, 200);
  const dashboardEnableBody = (await dashboardEnable.json()) as {
    success: boolean;
    data: { enabled: boolean; active: boolean };
  };
  assert.equal(dashboardEnableBody.success, true);
  assert.equal(dashboardEnableBody.data.enabled, true);
  assert.equal(dashboardEnableBody.data.active, true);
});
