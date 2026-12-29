import assert from "node:assert/strict";
import { createCipheriv, randomBytes, randomUUID, scryptSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-ag-diag-encryption-"));
const STORAGE_KEY = "synthetic-ag-diagnostics-storage-encryption-key-0001";
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_ENCRYPTION_KEY = STORAGE_KEY;

const core = await import("../../src/lib/db/core.ts");
const db = await import("../../src/lib/db/antigravityHttpDiagnostics.ts");
const storage = await import("../../src/lib/db/antigravityHttpDiagnosticsStorage.ts");
const backupDb = await import("../../src/lib/db/backup.ts");
const { tryOpenSync } = await import("../../src/lib/db/adapters/driverFactory.ts");
const { GET: getRecordRoute } =
  await import("../../src/app/api/diagnostics/antigravity-http/records/[id]/route.ts");
const { POST: enableRoute } =
  await import("../../src/app/api/diagnostics/antigravity-http/enable/route.ts");
const { PUT: putConfigRoute } =
  await import("../../src/app/api/diagnostics/antigravity-http/config/route.ts");

const DEFAULTS = db.DEFAULT_ANTIGRAVITY_HTTP_LIMITS;
const SENSITIVE_COLUMNS = storage.SENSITIVE_CONTENT_COLUMNS;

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
  storage.checkpointAntigravityHttpDiagnosticsStorage(raw);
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
    id: `enc-record-${sequence}`,
    attemptId: `enc-attempt-${sequence}`,
    logicalId: `enc-logical-${sequence}`,
    attemptNumber: 1,
    operation: "generate",
    provider: "antigravity",
    connectionId: "conn-encrypted",
    model: "gemini-2.5-flash",
    background: false,
    retryReason: null,
    startedAt: now,
    method: "POST",
    url: "https://example.invalid/v1internal:generateContent",
    requestHeaders: { authorization: "Bearer __UNSET__" },
    requestBody: JSON.stringify({ prompt: "__UNSET__" }),
    requestBytes: null,
    requestTruncated: false,
    observationPoint: "application_before_transport",
    transport: "node_fetch",
    noLog: false,
    state: "complete" as const,
    outcome: "success" as const,
    ...overrides,
  };
}

function marker(): string {
  return `__FAKE_DIAGNOSTIC_AT_REST_${randomUUID()}__`;
}

function sensitiveRecord(markerValue: string) {
  return {
    url: `https://example.invalid/v1internal:generateContent?key=${markerValue}`,
    requestHeaders: {
      authorization: `Bearer ${markerValue}`,
      cookie: `session=${markerValue}`,
    },
    requestBody: JSON.stringify({ prompt: markerValue }),
    requestBytes: Buffer.byteLength(JSON.stringify({ prompt: markerValue })),
    responseHeaders: { "set-cookie": `session=${markerValue}`, "x-echo": markerValue },
    responseBody: JSON.stringify({ echo: markerValue }),
    responseFragments: [
      { seq: 1, atMs: 5, bytes: Buffer.byteLength(markerValue), data: markerValue },
    ],
    error: { kind: "http_error", name: "Error", message: markerValue, code: "EFAKE" },
  };
}

function sidecarFiles(base: string): string[] {
  return [base, `${base}-wal`, `${base}-shm`, `${base}-journal`].filter((file) =>
    fs.existsSync(file)
  );
}

function mainStorageFiles(): string[] {
  return sidecarFiles(path.join(TEST_DATA_DIR, "storage.sqlite"));
}

function diagnosticStorageFiles(): string[] {
  return sidecarFiles(storage.getAntigravityHttpDiagnosticsStoragePath());
}

function allStorageFiles(): string[] {
  return [...mainStorageFiles(), ...diagnosticStorageFiles()];
}

function assertMarkerAbsent(files: string[], markerValue: string) {
  const needle = Buffer.from(markerValue, "utf8");
  assert.ok(files.length > 0, "at least one storage file must be inspected");
  for (const file of files) {
    const bytes = fs.readFileSync(file);
    assert.equal(
      bytes.includes(needle),
      false,
      `${path.basename(file)} must not contain plaintext diagnostic content`
    );
  }
}

function mainTableNames(): string[] {
  return (
    core
      .getDbInstance()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function assertNoDiagnosticsInMainDatabase() {
  const names = mainTableNames();
  assert.equal(
    names.some((name) => name.startsWith("antigravity_http_diagnostics")),
    false,
    "storage.sqlite must not contain diagnostics tables"
  );
}

function managementRequest(url: string, method = "GET", body?: unknown): Request {
  const headers: Record<string, string> = {
    "x-omniroute-auth-kind": "management_key",
    "x-omniroute-auth-label": "local-cli-token",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * Build exactly the envelope the field cipher expects, under a separate key.
 * Used to prove a wrong-key ciphertext is rejected instead of returned as garbage.
 */
function encryptDiagnosticValueWithKey(plaintext: string, secret: string): string {
  const key = scryptSync(secret, "omniroute-field-encryption-v1", 32);
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  let encrypted = cipher.update(JSON.stringify({ v: 1, d: plaintext }), "utf8", "hex");
  encrypted += cipher.final("hex");
  const tag = cipher.getAuthTag().toString("hex");
  return `enc:v1:${iv.toString("hex")}:${encrypted}:${tag}`;
}

function rawRecord(idOrAttemptId: string) {
  const row = storage
    .getAntigravityHttpDiagnosticsStorage()
    .prepare(
      "SELECT * FROM antigravity_http_diagnostics_records WHERE id = ? OR attempt_id = ? LIMIT 1"
    )
    .get(idOrAttemptId, idOrAttemptId) as Record<string, unknown> | undefined;
  assert.ok(row, `record ${idOrAttemptId} must exist`);
  return row;
}

test("diagnostic content is encrypted in its dedicated SQLite/WAL and round-trips unmasked with the key", () => {
  resetDiagnostics();
  const status = enable();
  assert.equal(status.storageEncryption.algorithm, "aes-256-gcm");
  assert.equal(status.storageEncryption.keyAvailable, true);
  assert.equal(status.storageEncryption.legacyPlaintextRecords, 0);

  const secret = marker();
  const content = sensitiveRecord(secret);
  const input = attemptInput({
    logicalId: "encrypted-roundtrip",
    ...content,
    responseHeaders: null,
    responseBody: null,
    responseFragments: null,
    error: null,
  });
  assert.equal(db.insertAntigravityHttpAttempt(input), true);
  assert.equal(
    db.updateAntigravityHttpAttempt(input.attemptId, {
      status: 200,
      outcome: "success",
      state: "complete",
      responseHeaders: content.responseHeaders,
      responseBody: content.responseBody,
      responseFragments: content.responseFragments,
      error: content.error,
      endedAt: Date.now(),
      durationMs: 10,
    }),
    true
  );

  const raw = rawRecord(input.attemptId);
  for (const column of SENSITIVE_COLUMNS) {
    assert.match(
      String(raw[column]),
      /^enc:v1:/,
      `${column} must be ciphertext in SQLite, not plaintext`
    );
  }
  assert.equal(String(raw.request_body).includes(secret), false);
  assertNoDiagnosticsInMainDatabase();
  assertMarkerAbsent(allStorageFiles(), secret);

  const detail = db.getAntigravityHttpAttempt(input.attemptId);
  assert.ok(detail);
  assert.equal(detail!.url, content.url);
  assert.equal(detail!.requestHeaders?.authorization, `Bearer ${secret}`);
  assert.equal(detail!.requestHeaders?.cookie, `session=${secret}`);
  assert.equal(detail!.requestBody, content.requestBody);
  assert.equal(detail!.responseHeaders?.["x-echo"], secret);
  assert.equal(detail!.responseBody, content.responseBody);
  assert.equal(detail!.responseFragments?.[0].data, secret);
  assert.equal(detail!.error?.message, secret);

  const summary = db.listAntigravityHttpAttempts({ logicalId: "encrypted-roundtrip" }).data[0];
  assert.equal(summary.url, content.url);
  assert.equal(summary.error?.message, secret);
  assert.equal(summary.hasRequestBody, true);
  assert.equal(summary.hasResponseFragments, true);

  const exported = db.listAntigravityHttpAttemptsForExport({ logicalId: "encrypted-roundtrip" });
  assert.equal(exported.length, 1);
  assert.equal(exported[0].requestBody, content.requestBody);
  assert.equal(exported[0].responseBody, content.responseBody);
  assert.equal(exported[0].error?.message, secret);
});

test("main database backup excludes diagnostics; restoring main DB leaves the single journal readable and exportable", async () => {
  resetDiagnostics();
  enable();
  const secret = marker();
  const content = sensitiveRecord(secret);
  const input = attemptInput({
    logicalId: "backup-roundtrip",
    ...content,
    responseHeaders: null,
    responseBody: null,
    responseFragments: null,
    error: null,
  });
  assert.equal(db.insertAntigravityHttpAttempt(input), true);
  assert.equal(
    db.updateAntigravityHttpAttempt(input.attemptId, {
      status: 200,
      outcome: "success",
      state: "complete",
      responseHeaders: content.responseHeaders,
      responseBody: content.responseBody,
      responseFragments: content.responseFragments,
      error: content.error,
      endedAt: Date.now(),
      durationMs: 10,
    }),
    true
  );

  const backup = await backupDb.backupDbFileAwaited("manual", { mandatory: true });
  assert.ok(backup, "manual backup must be created");
  const backupPath = path.join(core.DB_BACKUPS_DIR, backup!.filename);
  assert.equal(fs.existsSync(backupPath), true);
  assertMarkerAbsent([backupPath], secret);

  const backupDbConn = tryOpenSync(backupPath, { readonly: true });
  assert.ok(backupDbConn);
  try {
    const tableNames = (
      backupDbConn!.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    assert.equal(
      tableNames.some((name) => name.startsWith("antigravity_http_diagnostics")),
      false,
      "the main database backup must not contain diagnostic tables"
    );
  } finally {
    backupDbConn!.close();
  }
  assert.equal(
    fs.readdirSync(core.DB_BACKUPS_DIR).some((name) => name.toLowerCase().includes("antigravity")),
    false,
    "no separate diagnostics backup may be created"
  );

  // The diagnostics file is independent: main-DB restore neither duplicates nor
  // replaces it, and the same single copy stays readable with the key.
  await backupDb.restoreDbBackup(backup!.filename);
  const restored = db.getAntigravityHttpAttempt(input.attemptId);
  assert.ok(restored, "journal record must stay readable after main DB restore");
  assert.equal(restored!.requestBody, content.requestBody);
  assert.equal(restored!.responseBody, content.responseBody);
  assert.equal(db.getAntigravityHttpDiagnosticsStatus().storageEncryption.keyAvailable, true);
  assertMarkerAbsent(allStorageFiles(), secret);
  for (const name of fs
    .readdirSync(core.DB_BACKUPS_DIR)
    .filter((entry) => entry.endsWith(".sqlite"))) {
    assertMarkerAbsent([path.join(core.DB_BACKUPS_DIR, name)], secret);
  }

  const exported = db.listAntigravityHttpAttemptsForExport({}, [input.attemptId]);
  assert.equal(exported[0].requestBody, content.requestBody);
  assert.equal(exported[0].responseHeaders?.["x-echo"], secret);

  assert.equal(db.clearAntigravityHttpDiagnosticsRecords(), 1);
  assert.equal(db.getAntigravityHttpAttempt(input.attemptId), null);
  assertMarkerAbsent(allStorageFiles(), secret);
});

test("wrong-key ciphertext and a missing key fail closed for reads, export, writes and enable", async () => {
  resetDiagnostics();
  enable();
  const secret = marker();
  const content = sensitiveRecord(secret);
  const input = attemptInput({
    logicalId: "wrong-key",
    ...content,
    responseHeaders: null,
    responseBody: null,
    responseFragments: null,
    error: null,
  });
  assert.equal(db.insertAntigravityHttpAttempt(input), true);
  assert.equal(
    db.updateAntigravityHttpAttempt(input.attemptId, {
      status: 200,
      outcome: "success",
      state: "complete",
      responseHeaders: content.responseHeaders,
      responseBody: content.responseBody,
      responseFragments: content.responseFragments,
      error: content.error,
      endedAt: Date.now(),
      durationMs: 10,
    }),
    true
  );

  const wrongKeyCiphertext = encryptDiagnosticValueWithKey(
    content.responseBody,
    "a-different-storage-encryption-key-for-the-test"
  );
  storage
    .getAntigravityHttpDiagnosticsStorage()
    .prepare(
      "UPDATE antigravity_http_diagnostics_records SET response_body = ? WHERE attempt_id = ?"
    )
    .run(wrongKeyCiphertext, input.attemptId);

  assert.throws(
    () => db.getAntigravityHttpAttempt(input.attemptId),
    (error: unknown) =>
      error instanceof db.AntigravityHttpDiagnosticsContentUnavailableError &&
      error.code === "storage_encryption_failed"
  );
  assert.throws(
    () => db.listAntigravityHttpAttemptsForExport({ logicalId: "wrong-key" }),
    (error: unknown) =>
      error instanceof db.AntigravityHttpDiagnosticsContentUnavailableError &&
      error.code === "storage_encryption_failed"
  );
  assert.throws(
    () => db.listAntigravityHttpAttempts({ logicalId: "wrong-key" }),
    (error: unknown) =>
      error instanceof db.AntigravityHttpDiagnosticsContentUnavailableError &&
      error.code === "storage_encryption_failed"
  );
  const wrongKeyResponse = await getRecordRoute(
    managementRequest(
      `http://localhost/api/diagnostics/antigravity-http/records/${input.attemptId}`
    ) as never,
    { params: Promise.resolve({ id: input.attemptId }) }
  );
  assert.equal(wrongKeyResponse.status, 503);
  const wrongKeyBody = (await wrongKeyResponse.json()) as {
    error: { message: string; type: string; details?: { code?: string } };
  };
  assert.equal(wrongKeyBody.error.details?.code, "storage_encryption_failed");
  assert.equal(JSON.stringify(wrongKeyBody).includes(secret), false);
  assert.equal(wrongKeyBody.error.message.includes(secret), false);

  const savedKey = process.env.STORAGE_ENCRYPTION_KEY;
  delete process.env.STORAGE_ENCRYPTION_KEY;
  try {
    const status = db.getAntigravityHttpDiagnosticsStatus();
    assert.equal(status.storageEncryption.keyAvailable, false);
    assert.equal(db.getAntigravityHttpDiagnosticsCaptureConfig(), null);
    assert.throws(
      () => db.getAntigravityHttpAttempt(input.attemptId),
      (error: unknown) =>
        error instanceof db.AntigravityHttpDiagnosticsContentUnavailableError &&
        error.code === "storage_encryption_key_missing"
    );
    assert.throws(
      () => db.listAntigravityHttpAttemptsForExport({ logicalId: "wrong-key" }),
      (error: unknown) =>
        error instanceof db.AntigravityHttpDiagnosticsContentUnavailableError &&
        error.code === "storage_encryption_key_missing"
    );

    db.updateAntigravityHttpDiagnosticsConfig({ enabled: false });
    assert.throws(
      () => db.updateAntigravityHttpDiagnosticsConfig({ enabled: true }),
      (error: unknown) => error instanceof db.AntigravityHttpDiagnosticsEncryptionRequiredError
    );
    assert.equal(db.getAntigravityHttpDiagnosticsStatus().enabled, false);

    const noKeySecret = marker();
    const noKeyInput = attemptInput({
      logicalId: "no-key-write",
      requestBody: JSON.stringify({ prompt: noKeySecret }),
      requestHeaders: { authorization: `Bearer ${noKeySecret}` },
    });
    assert.equal(db.insertAntigravityHttpAttempt(noKeyInput), false);
    assert.equal(
      db.getAntigravityHttpAttempt(noKeyInput.attemptId),
      null,
      "no row may be persisted without encryption"
    );
    assertMarkerAbsent(allStorageFiles(), noKeySecret);

    const enableResponse = await enableRoute(
      managementRequest("http://localhost/api/diagnostics/antigravity-http/enable", "POST", {
        durationMinutes: 5,
      }) as never
    );
    assert.equal(enableResponse.status, 409);
    const enableBody = (await enableResponse.json()) as {
      error: { type: string; details?: { code?: string } };
    };
    assert.equal(enableBody.error.type, "conflict");
    assert.equal(enableBody.error.details?.code, "storage_encryption_key_missing");
  } finally {
    process.env.STORAGE_ENCRYPTION_KEY = savedKey;
  }
  assert.equal(db.getAntigravityHttpDiagnosticsStatus().storageEncryption.keyAvailable, true);
});

test("re-enabling an already active config without the key returns 409 and capture stays off", async () => {
  resetDiagnostics();
  enable();
  assert.equal(db.getAntigravityHttpDiagnosticsStatus().active, true);

  const savedKey = process.env.STORAGE_ENCRYPTION_KEY;
  delete process.env.STORAGE_ENCRYPTION_KEY;
  try {
    assert.throws(
      () => db.updateAntigravityHttpDiagnosticsConfig({ enabled: true }),
      (error: unknown) => error instanceof db.AntigravityHttpDiagnosticsEncryptionRequiredError
    );

    const enableResponse = await enableRoute(
      managementRequest("http://localhost/api/diagnostics/antigravity-http/enable", "POST", {
        durationMinutes: 5,
      }) as never
    );
    assert.equal(enableResponse.status, 409);
    const enableBody = (await enableResponse.json()) as {
      error: { type: string; details?: { code?: string } };
    };
    assert.equal(enableBody.error.type, "conflict");
    assert.equal(enableBody.error.details?.code, "storage_encryption_key_missing");

    const configResponse = await putConfigRoute(
      managementRequest("http://localhost/api/diagnostics/antigravity-http/config", "PUT", {
        enabled: true,
        durationMinutes: 5,
      }) as never
    );
    assert.equal(configResponse.status, 409);
    const configBody = (await configResponse.json()) as {
      error: { type: string; details?: { code?: string } };
    };
    assert.equal(configBody.error.type, "conflict");
    assert.equal(configBody.error.details?.code, "storage_encryption_key_missing");

    // The stored row may still say enabled, but capture is fail-closed and no
    // diagnostic content (or even metadata) is persisted without the key.
    assert.equal(db.getAntigravityHttpDiagnosticsCaptureConfig(), null);
    const secret = marker();
    const input = attemptInput({
      logicalId: "active-no-key-write",
      requestBody: JSON.stringify({ prompt: secret }),
      requestHeaders: { authorization: `Bearer ${secret}` },
    });
    assert.equal(db.insertAntigravityHttpAttempt(input), false);
    assert.equal(db.getAntigravityHttpAttempt(input.attemptId), null);
    assertMarkerAbsent(allStorageFiles(), secret);
  } finally {
    process.env.STORAGE_ENCRYPTION_KEY = savedKey;
  }
  assert.equal(db.getAntigravityHttpDiagnosticsStatus().storageEncryption.keyAvailable, true);
});

test("cleanup, retention and clearing remove encrypted rows without putting plaintext in DB or WAL", () => {
  resetDiagnostics();
  enable({ retentionMs: 60_000 });
  const now = Date.now();
  // Keep insert's throttled cleanup from deleting the expired fixture before
  // the explicit cleanup call under test.
  storage
    .getAntigravityHttpDiagnosticsStorage()
    .prepare("UPDATE antigravity_http_diagnostics_config SET last_cleanup_at = ? WHERE id = 1")
    .run(now);
  const expiredSecret = marker();
  const freshSecret = marker();
  const expiredContent = sensitiveRecord(expiredSecret);
  const freshContent = sensitiveRecord(freshSecret);
  db.insertAntigravityHttpAttempt(
    attemptInput({
      logicalId: "expired-encrypted",
      startedAt: now - 120_000,
      ...expiredContent,
      responseHeaders: null,
      responseBody: null,
      responseFragments: null,
      error: null,
    })
  );
  db.insertAntigravityHttpAttempt(
    attemptInput({
      logicalId: "fresh-encrypted",
      startedAt: now - 1_000,
      ...freshContent,
      responseHeaders: null,
      responseBody: null,
      responseFragments: null,
      error: null,
    })
  );

  const cleanup = db.cleanupAntigravityHttpDiagnostics();
  assert.equal(cleanup.errors, 0);
  assert.equal(cleanup.deleted, 1);
  assert.equal(
    db
      .listAntigravityHttpAttempts({}, { limit: 10 })
      .data.some((record) => record.logicalId === "expired-encrypted"),
    false
  );
  assertMarkerAbsent(allStorageFiles(), expiredSecret);
  assertMarkerAbsent(allStorageFiles(), freshSecret);
  const walPath = `${storage.getAntigravityHttpDiagnosticsStoragePath()}-wal`;
  if (fs.existsSync(walPath)) {
    assert.equal(fs.statSync(walPath).size, 0, "cleanup must truncate the diagnostics WAL");
  }

  assert.equal(db.clearAntigravityHttpDiagnosticsRecords(), 1);
  assert.equal(db.listAntigravityHttpAttempts({}, { limit: 10 }).meta.total, 0);
  assertMarkerAbsent(allStorageFiles(), freshSecret);
  if (fs.existsSync(walPath)) {
    assert.equal(fs.statSync(walPath).size, 0, "clearing must truncate the diagnostics WAL");
  }
});

test("noLog rows stay metadata-only shells without plaintext markers", () => {
  resetDiagnostics();
  enable();
  const secret = marker();
  const content = sensitiveRecord(secret);
  const input = attemptInput({
    logicalId: "no-log-encrypted",
    noLog: true,
    state: "skipped",
    outcome: "cancelled",
    ...content,
  });
  assert.equal(db.insertAntigravityHttpAttempt(input), true);

  const raw = rawRecord(input.attemptId);
  assert.equal(raw.no_log, 1);
  assert.equal(raw.state, "skipped");
  for (const column of SENSITIVE_COLUMNS) assert.equal(raw[column], null);

  const detail = db.getAntigravityHttpAttempt(input.attemptId);
  assert.ok(detail);
  assert.equal(detail!.noLog, true);
  assert.equal(detail!.state, "skipped");
  assert.equal(detail!.url, null);
  assert.equal(detail!.requestHeaders, null);
  assert.equal(detail!.requestBody, null);
  assert.equal(detail!.responseHeaders, null);
  assert.equal(detail!.responseBody, null);
  assert.equal(detail!.responseFragments, null);
  assert.equal(detail!.error, null);
  assert.equal(JSON.stringify(detail).includes(secret), false);
  assertMarkerAbsent(allStorageFiles(), secret);

  assert.equal(db.updateAntigravityHttpAttempt(input.attemptId, { responseBody: secret }), true);
  const afterUpdate = db.getAntigravityHttpAttempt(input.attemptId);
  assert.equal(afterUpdate?.responseBody, null);
  assert.equal(JSON.stringify(afterUpdate).includes(secret), false);
  assertMarkerAbsent(allStorageFiles(), secret);
});

test("legacy plaintext rows in the dedicated journal are encrypted before being served", () => {
  resetDiagnostics();
  enable();
  const secret = marker();
  const input = attemptInput({ logicalId: "legacy-plaintext" });
  assert.equal(db.insertAntigravityHttpAttempt(input), true);
  const raw = storage.getAntigravityHttpDiagnosticsStorage();
  const legacy = sensitiveRecord(secret);
  raw
    .prepare(
      `UPDATE antigravity_http_diagnostics_records
          SET url = ?, request_headers_json = ?, request_body = ?,
              response_headers_json = ?, response_body = ?, response_fragments_json = ?,
              error_json = ?, request_bytes = ?, response_bytes = ?
        WHERE attempt_id = ?`
    )
    .run(
      legacy.url,
      JSON.stringify(legacy.requestHeaders),
      legacy.requestBody,
      JSON.stringify(legacy.responseHeaders),
      legacy.responseBody,
      JSON.stringify(legacy.responseFragments),
      JSON.stringify(legacy.error),
      legacy.requestBytes,
      Buffer.byteLength(legacy.responseBody),
      input.attemptId
    );
  const before = rawRecord(input.attemptId);
  assert.equal(before.request_body, legacy.requestBody);

  const status = db.getAntigravityHttpDiagnosticsStatus();
  assert.equal(status.storageEncryption.legacyPlaintextRecords, 0);
  const after = rawRecord(input.attemptId);
  for (const column of SENSITIVE_COLUMNS) {
    assert.match(String(after[column]), /^enc:v1:/, `${column} must be migrated to ciphertext`);
  }
  assertMarkerAbsent(allStorageFiles(), secret);

  const detail = db.getAntigravityHttpAttempt(input.attemptId);
  assert.ok(detail);
  assert.equal(detail!.requestBody, legacy.requestBody);
  assert.equal(detail!.responseBody, legacy.responseBody);
  assert.equal(detail!.error?.message, secret);
});

test("legacy main-database diagnostics are moved once, encrypted, and removed before backups", async () => {
  resetDiagnostics();
  const main = core.getDbInstance();
  main.exec(storage.ANTIGRAVITY_HTTP_DIAGNOSTICS_SCHEMA_SQL);
  const secret = marker();
  const now = Date.now();
  main
    .prepare(
      `INSERT INTO antigravity_http_diagnostics_records (
         id, attempt_id, logical_id, attempt_number, operation, provider, started_at,
         url, request_headers_json, request_body, state, outcome, observation_point,
         transport, created_at, updated_at
       ) VALUES (?, ?, ?, 1, 'generate', 'antigravity', ?, ?, ?, ?, 'complete', 'success',
                 'application_before_transport', 'node_fetch', ?, ?)`
    )
    .run(
      "legacy-main-record",
      "legacy-main-attempt",
      "legacy-main-logical",
      now,
      `https://example.invalid/v1internal:generateContent?key=${secret}`,
      JSON.stringify({ authorization: `Bearer ${secret}` }),
      JSON.stringify({ prompt: secret }),
      now,
      now
    );
  main
    .prepare(
      "UPDATE antigravity_http_diagnostics_config SET enabled = 1, enabled_at = ?, expires_at = ? WHERE id = 1"
    )
    .run(now, now + 60_000);

  assert.equal(storage.migrateLegacyAntigravityHttpDiagnosticsFromMainDb(main), true);
  assertNoDiagnosticsInMainDatabase();
  assertMarkerAbsent(mainStorageFiles(), secret);
  assertMarkerAbsent(diagnosticStorageFiles(), secret);

  const migrated = db.getAntigravityHttpAttempt("legacy-main-attempt");
  assert.ok(migrated, "legacy record must be readable from the dedicated store");
  assert.equal(migrated!.requestBody, JSON.stringify({ prompt: secret }));
  assert.equal(migrated!.requestHeaders?.authorization, `Bearer ${secret}`);
  const raw = rawRecord("legacy-main-attempt");
  for (const column of SENSITIVE_COLUMNS) {
    if (raw[column] === null) continue;
    assert.match(String(raw[column]), /^enc:v1:/, `${column} must be encrypted after the move`);
  }

  const backup = await backupDb.backupDbFileAwaited("manual", { mandatory: true });
  assert.ok(backup);
  const backupPath = path.join(core.DB_BACKUPS_DIR, backup!.filename);
  assertMarkerAbsent([backupPath], secret);
  const backupConn = tryOpenSync(backupPath, { readonly: true });
  assert.ok(backupConn);
  try {
    const tableNames = (
      backupConn!.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    assert.equal(
      tableNames.some((name) => name.startsWith("antigravity_http_diagnostics")),
      false
    );
  } finally {
    backupConn!.close();
  }
});
