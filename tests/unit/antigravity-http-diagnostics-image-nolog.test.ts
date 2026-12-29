import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-ag-image-diag-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_ENCRYPTION_KEY =
  "synthetic-ag-http-diagnostics-image-nolog-test-key-0001";
process.env.API_KEY_SECRET ||= "ag-image-diag-test-api-key-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const combosDb = await import("../../src/lib/db/combos.ts");
const db = await import("../../src/lib/db/antigravityHttpDiagnostics.ts");
const diagnosticsStorage =
  await import("../../src/lib/db/antigravityHttpDiagnosticsStorage.ts");
const { closeCallLogSaves, waitForCallLogSaves } =
  await import("../../src/lib/usage/callLogs.ts");
const { POST: genPOST } = await import("../../src/app/api/v1/images/generations/route.ts");
const { POST: editPOST } = await import("../../src/app/api/v1/images/edits/route.ts");
const providerImageRoute =
  await import("../../src/app/api/v1/providers/[provider]/images/generations/route.ts");

const AG_MODEL = "antigravity/gemini-3.1-flash-image";
const AG_SECRET_TOKEN = "__FAKE_AG_IMAGE_ACCESS_TOKEN__";
const AG_PROMPT_SECRET = "__FAKE_IMAGE_PROMPT_SECRET__";
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 11, 22, 33]);

const agConnection = await providersDb.createProviderConnection({
  provider: "antigravity",
  authType: "oauth",
  name: "ag-image-diag-conn",
  accessToken: AG_SECRET_TOKEN,
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  projectId: "ag-image-diag-project",
  isActive: true,
  testStatus: "active",
  providerSpecificData: {},
});

const noLogKey = await apiKeysDb.createApiKey("ag-image-no-log-key", "ag-image-diag-machine-1");
await apiKeysDb.updateApiKeyPermissions(noLogKey.id, { noLog: true });
const normalKey = await apiKeysDb.createApiKey("ag-image-normal-key", "ag-image-diag-machine-2");

await combosDb.createCombo({
  name: "ag-image-gen-combo",
  strategy: "priority",
  models: [AG_MODEL],
});
await combosDb.createCombo({
  name: "ag-image-edit-combo",
  strategy: "priority",
  models: [AG_MODEL],
});

function dataUrl(bytes: Buffer, mime = "image/png"): string {
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

function antigravityOkResponse() {
  return new Response(
    JSON.stringify({
      response: {
        candidates: [
          {
            content: {
              parts: [{ inlineData: { mimeType: "image/png", data: "ZWRpdGVk" } }],
            },
          },
        ],
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function mockUpstream(t: TestContext) {
  t.mock.method(globalThis, "fetch", async () => antigravityOkResponse());
}

function enableDiagnostics() {
  db.updateAntigravityHttpDiagnosticsConfig({ enabled: true, durationMinutes: 10 });
}

function clearDiagnostics() {
  diagnosticsStorage
    .getAntigravityHttpDiagnosticsStorage()
    .prepare("DELETE FROM antigravity_http_diagnostics_records")
    .run();
}

function imageRecords() {
  return db.listAntigravityHttpAttempts(
    { operations: ["image_generation"] },
    { limit: 50, offset: 0 }
  ).data;
}

function detailFor(id: string) {
  const record = db.getAntigravityHttpAttempt(id);
  assert.ok(record, `record ${id} must exist`);
  return record;
}

function assertSkippedShell(
  record: ReturnType<typeof detailFor>,
  expected: { correlationId: string; model?: string }
) {
  assert.equal(record.operation, "image_generation");
  assert.equal(record.provider, "antigravity");
  assert.equal(record.connectionId, agConnection.id);
  assert.equal(record.model, expected.model ?? "gemini-3.1-flash-image");
  assert.equal(record.noLog, true);
  assert.equal(record.state, "skipped");
  assert.equal(record.background, false);
  assert.equal(record.logicalId, expected.correlationId);
  assert.equal(record.url, null);
  assert.equal(record.requestHeaders, null);
  assert.equal(record.requestBody, null);
  assert.equal(record.requestBytes, null);
  assert.equal(record.responseHeaders, null);
  assert.equal(record.responseBody, null);
  assert.equal(record.responseFragments, null);
  assert.equal(record.responseBytes, null);
  assert.equal(record.error, null);
  assert.equal(record.status, 200);
  assert.equal(record.outcome, "success");
  const serialized = JSON.stringify(record);
  for (const secret of [AG_SECRET_TOKEN, AG_PROMPT_SECRET]) {
    assert.equal(
      serialized.includes(secret),
      false,
      `noLog image record must not contain ${secret}`
    );
  }
}

function assertNoFakeSecretsInLogs(logs: string[]) {
  const allLogs = logs.join("\n");
  for (const secret of [AG_SECRET_TOKEN, AG_PROMPT_SECRET]) {
    assert.equal(allLogs.includes(secret), false, `application logs must not contain ${secret}`);
  }
}

async function captureApplicationLogs<T>(fn: () => Promise<T>): Promise<{ value: T; logs: string[] }> {
  const logs: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  const push = (...args: unknown[]) => {
    logs.push(args.map((value) => String(value)).join(" "));
  };
  console.log = push;
  console.warn = push;
  console.error = push;
  try {
    const value = await fn();
    return { value, logs };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
}

function genRequest(body: Record<string, unknown>, headers: Record<string, string>) {
  return new Request("http://localhost/api/v1/images/generations", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function editRequest(body: Record<string, unknown>, headers: Record<string, string>) {
  return new Request("http://localhost/api/v1/images/edits", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test.beforeEach(() => {
  clearDiagnostics();
  enableDiagnostics();
});

test.afterEach(async () => {
  await waitForCallLogSaves();
});

test.after(async () => {
  apiKeysDb.resetApiKeyState();
  await closeCallLogSaves();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("image generation route honors API-key no_log and links to client correlation id", async (t) => {
  mockUpstream(t);
  const correlationId = "corr-image-api-key-no-log";

  const { value: response, logs } = await captureApplicationLogs(() =>
    genPOST(
      genRequest(
        { model: AG_MODEL, prompt: AG_PROMPT_SECRET },
        {
          authorization: `Bearer ${noLogKey.key}`,
          "x-correlation-id": correlationId,
        }
      )
    )
  );

  assert.equal(response.status, 200);
  const records = imageRecords();
  assert.equal(records.length, 1);
  const record = detailFor(records[0].id);
  assertSkippedShell(record, { correlationId });
  assertNoFakeSecretsInLogs(logs);
});

test("image generation route honors x-omniroute-no-log header and links to client correlation id", async (t) => {
  mockUpstream(t);
  const correlationId = "corr-image-header-no-log";

  const { value: response, logs } = await captureApplicationLogs(() =>
    genPOST(
      genRequest(
        { model: AG_MODEL, prompt: AG_PROMPT_SECRET },
        {
          authorization: `Bearer ${normalKey.key}`,
          "x-omniroute-no-log": "true",
          "x-correlation-id": correlationId,
        }
      )
    )
  );

  assert.equal(response.status, 200);
  const records = imageRecords();
  assert.equal(records.length, 1);
  const record = detailFor(records[0].id);
  assertSkippedShell(record, { correlationId });
  assertNoFakeSecretsInLogs(logs);
});

test("image generation noLog keeps upstream error content out of diagnostics and logs", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    new Response(
      JSON.stringify({ error: { message: `upstream rejected ${AG_PROMPT_SECRET}` } }),
      { status: 400, headers: { "content-type": "application/json" } }
    )
  );
  const correlationId = "corr-image-nolog-upstream-error";

  const { value: response, logs } = await captureApplicationLogs(() =>
    genPOST(
      genRequest(
        { model: AG_MODEL, prompt: AG_PROMPT_SECRET },
        {
          authorization: `Bearer ${normalKey.key}`,
          "x-omniroute-no-log": "true",
          "x-correlation-id": correlationId,
        }
      )
    )
  );

  assert.equal(response.status, 400);
  const records = imageRecords();
  assert.equal(records.length, 1);
  const record = detailFor(records[0].id);
  assert.equal(record.noLog, true);
  assert.equal(record.state, "skipped");
  assert.equal(record.status, 400);
  assert.equal(record.outcome, "http_error");
  assert.equal(record.url, null);
  assert.equal(record.requestHeaders, null);
  assert.equal(record.requestBody, null);
  assert.equal(record.responseHeaders, null);
  assert.equal(record.responseBody, null);
  assert.equal(record.responseFragments, null);
  assert.equal(record.error, null);
  assert.equal(JSON.stringify(record).includes(AG_SECRET_TOKEN), false);
  assert.equal(JSON.stringify(record).includes(AG_PROMPT_SECRET), false);
  assertNoFakeSecretsInLogs(logs);
});

test("image generation route stores unmasked diagnostics when noLog is off", async (t) => {  mockUpstream(t);
  const correlationId = "corr-image-normal-unmasked";

  const response = await genPOST(
    genRequest(
      { model: AG_MODEL, prompt: AG_PROMPT_SECRET },
      {
        authorization: `Bearer ${normalKey.key}`,
        "x-correlation-id": correlationId,
      }
    )
  );

  assert.equal(response.status, 200);
  const records = imageRecords();
  assert.equal(records.length, 1);
  const record = detailFor(records[0].id);
  assert.equal(record.noLog, false);
  assert.equal(record.state, "complete");
  assert.equal(record.background, false);
  assert.equal(record.logicalId, correlationId);
  assert.match(record.url ?? "", /generateContent/);
  assert.equal(record.requestHeaders?.authorization, `Bearer ${AG_SECRET_TOKEN}`);
  assert.match(String(record.requestBody), new RegExp(AG_PROMPT_SECRET));
  assert.match(String(record.responseBody), /ZWRpdGVk/);
  const serialized = JSON.stringify(record);
  assert.equal(serialized.includes(AG_SECRET_TOKEN), true);
  assert.equal(serialized.includes(AG_PROMPT_SECRET), true);
});

test("image generation combo applies noLog and shares the client correlation id", async (t) => {
  mockUpstream(t);
  const correlationId = "corr-image-combo-no-log";

  const { value: response, logs } = await captureApplicationLogs(() =>
    genPOST(
      genRequest(
        { model: "ag-image-gen-combo", prompt: AG_PROMPT_SECRET },
        {
          authorization: `Bearer ${normalKey.key}`,
          "x-omniroute-no-log": "true",
          "x-correlation-id": correlationId,
        }
      )
    )
  );

  assert.equal(response.status, 200);
  const records = imageRecords();
  assert.equal(records.length, 1);
  const record = detailFor(records[0].id);
  assertSkippedShell(record, { correlationId });
  assertNoFakeSecretsInLogs(logs);
});

test("Antigravity image edit route honors x-omniroute-no-log header", async (t) => {
  mockUpstream(t);
  const correlationId = "corr-image-edit-header-no-log";

  const { value: response, logs } = await captureApplicationLogs(() =>
    editPOST(
      editRequest(
        {
          model: AG_MODEL,
          prompt: AG_PROMPT_SECRET,
          image: dataUrl(PNG_BYTES),
        },
        {
          authorization: `Bearer ${normalKey.key}`,
          "x-omniroute-no-log": "true",
          "x-correlation-id": correlationId,
        }
      )
    )
  );

  assert.equal(response.status, 200);
  const records = imageRecords();
  assert.equal(records.length, 1);
  const record = detailFor(records[0].id);
  assertSkippedShell(record, { correlationId });
  assertNoFakeSecretsInLogs(logs);
});

test("Antigravity image edit combo honors API-key no_log", async (t) => {
  mockUpstream(t);
  const correlationId = "corr-image-edit-combo-api-key-no-log";

  const { value: response, logs } = await captureApplicationLogs(() =>
    editPOST(
      editRequest(
        {
          model: "ag-image-edit-combo",
          prompt: AG_PROMPT_SECRET,
          image: dataUrl(PNG_BYTES),
        },
        {
          authorization: `Bearer ${noLogKey.key}`,
          "x-correlation-id": correlationId,
        }
      )
    )
  );

  assert.equal(response.status, 200);
  const records = imageRecords();
  assert.equal(records.length, 1);
  const record = detailFor(records[0].id);
  assertSkippedShell(record, { correlationId });
  assertNoFakeSecretsInLogs(logs);
});

test("provider-scoped Antigravity image route honors x-omniroute-no-log header", async (t) => {
  mockUpstream(t);
  const correlationId = "corr-image-provider-header-no-log";

  const { value: response, logs } = await captureApplicationLogs(() =>
    providerImageRoute.POST(
      genRequest(
        { model: "gemini-3.1-flash-image", prompt: AG_PROMPT_SECRET },
        {
          authorization: `Bearer ${normalKey.key}`,
          "x-omniroute-no-log": "true",
          "x-correlation-id": correlationId,
        }
      ),
      { params: Promise.resolve({ provider: "antigravity" }) }
    )
  );

  assert.equal(response.status, 200);
  const records = imageRecords();
  assert.equal(records.length, 1);
  const record = detailFor(records[0].id);
  assertSkippedShell(record, { correlationId });
  assertNoFakeSecretsInLogs(logs);
});
