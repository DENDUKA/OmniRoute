import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "omniroute-ag-http-diag-legacy-migration-")
);
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_ENCRYPTION_KEY = "synthetic-ag-http-diagnostics-legacy-migration-key-0001";

const db = await import("../../src/lib/db/antigravityHttpDiagnostics.ts");
const diagnosticsStorage = await import("../../src/lib/db/antigravityHttpDiagnosticsStorage.ts");

test.after(() => {
  diagnosticsStorage.closeAntigravityHttpDiagnosticsStorage();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("pre-encoding diagnostics rows gain utf8/legacy markers without losing stored text", () => {
  const raw = diagnosticsStorage.getAntigravityHttpDiagnosticsStorage();
  raw.prepare("DELETE FROM antigravity_http_diagnostics_records").run();
  // Simulate a dedicated journal created before the body-encoding columns existed.
  raw.exec("ALTER TABLE antigravity_http_diagnostics_records DROP COLUMN request_body_capture");
  raw.exec("ALTER TABLE antigravity_http_diagnostics_records DROP COLUMN request_body_encoding");
  const now = Date.now();
  const payload = JSON.stringify({ prompt: "__FAKE_LEGACY_TEXT__" });
  const encryptedBody = diagnosticsStorage.encryptDiagnosticContent(payload);
  raw
    .prepare(
      `INSERT INTO antigravity_http_diagnostics_records (
         id, attempt_id, logical_id, attempt_number, operation, provider, started_at,
         method, request_body, request_bytes, request_truncated, request_body_status,
         request_body_reason, state, outcome, observation_point, transport, created_at, updated_at
       ) VALUES (?, ?, ?, 1, 'generate', 'antigravity', ?, 'POST', ?, ?, 0, 'captured', NULL,
                 'complete', 'success', 'application_before_transport', 'node_fetch', ?, ?)`
    )
    .run(
      "legacy-encoding-record",
      "legacy-encoding-attempt",
      "legacy-encoding-logical",
      now,
      encryptedBody,
      Buffer.byteLength(payload),
      now,
      now
    );
  diagnosticsStorage.closeAntigravityHttpDiagnosticsStorage();

  const detail = db.getAntigravityHttpAttempt("legacy-encoding-attempt");
  assert.ok(detail, "legacy record must remain readable");
  assert.equal(detail!.requestBody, payload);
  assert.equal(detail!.requestBodyEncoding, "utf8");
  assert.equal(detail!.requestBodyCapture, "legacy");
  assert.equal(detail!.requestBodyStatus, "captured");
  assert.equal(detail!.requestBytes, Buffer.byteLength(payload));
  const stored = diagnosticsStorage
    .getAntigravityHttpDiagnosticsStorage()
    .prepare(
      "SELECT request_body_encoding, request_body_capture FROM antigravity_http_diagnostics_records WHERE id = ?"
    )
    .get("legacy-encoding-record") as {
    request_body_encoding: string | null;
    request_body_capture: string | null;
  };
  assert.equal(stored.request_body_encoding, "utf8");
  assert.equal(stored.request_body_capture, "legacy");
});

test("very old rows without body-completeness columns are migrated conservatively", () => {
  const raw = diagnosticsStorage.getAntigravityHttpDiagnosticsStorage();
  raw.prepare("DELETE FROM antigravity_http_diagnostics_records").run();
  raw.exec("ALTER TABLE antigravity_http_diagnostics_records DROP COLUMN request_body_capture");
  raw.exec("ALTER TABLE antigravity_http_diagnostics_records DROP COLUMN request_body_encoding");
  raw.exec("ALTER TABLE antigravity_http_diagnostics_records DROP COLUMN request_body_reason");
  raw.exec("ALTER TABLE antigravity_http_diagnostics_records DROP COLUMN request_body_status");
  const now = Date.now();
  const payload = JSON.stringify({ prompt: "__FAKE_VERY_OLD_TEXT__" });
  const insert = raw.prepare(
    `INSERT INTO antigravity_http_diagnostics_records (
       id, attempt_id, logical_id, attempt_number, operation, provider, started_at,
       method, request_body, request_bytes, request_truncated, state, outcome,
       observation_point, transport, created_at, updated_at
     ) VALUES (?, ?, ?, 1, 'generate', 'antigravity', ?, ?, ?, ?, 0, ?, 'success',
               'application_before_transport', 'node_fetch', ?, ?)`
  );
  insert.run(
    "very-old-body-record",
    "very-old-body-attempt",
    "very-old-body-logical",
    now,
    "POST",
    diagnosticsStorage.encryptDiagnosticContent(payload),
    Buffer.byteLength(payload),
    "complete",
    now,
    now
  );
  insert.run(
    "very-old-missing-record",
    "very-old-missing-attempt",
    "very-old-missing-logical",
    now,
    "POST",
    null,
    null,
    "complete",
    now,
    now
  );
  diagnosticsStorage.closeAntigravityHttpDiagnosticsStorage();

  const withBody = db.getAntigravityHttpAttempt("very-old-body-attempt");
  assert.ok(withBody);
  assert.equal(withBody!.requestBody, payload);
  assert.equal(withBody!.requestBodyStatus, "captured");
  assert.equal(withBody!.requestBodyReason, null);
  assert.equal(withBody!.requestBodyEncoding, "utf8");
  assert.equal(withBody!.requestBodyCapture, "legacy");

  const missing = db.getAntigravityHttpAttempt("very-old-missing-attempt");
  assert.ok(missing);
  assert.equal(missing!.requestBody, null);
  assert.equal(missing!.requestBodyStatus, "unavailable");
  assert.equal(missing!.requestBodyReason, "legacy_not_recorded");
  assert.equal(missing!.requestBodyEncoding, null);
  assert.equal(missing!.requestBodyCapture, null);
  assert.equal(missing!.state, "incomplete", "a missing legacy body must not claim complete");
});
