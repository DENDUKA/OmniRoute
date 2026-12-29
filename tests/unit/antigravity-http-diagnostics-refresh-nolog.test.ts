// Antigravity request-time token refresh must inherit the request's noLog policy and
// logical request id (API-key no_log and x-omniroute-no-log), while a standalone
// background refresh keeps an explicit background context.
import assert from "node:assert/strict";
import test from "node:test";

import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const originalPostUsageRefreshDelay = process.env.PROVIDER_LIMITS_POST_USAGE_REFRESH_DELAY_MS;
process.env.PROVIDER_LIMITS_POST_USAGE_REFRESH_DELAY_MS = String(60 * 60 * 1_000);
process.env.STORAGE_ENCRYPTION_KEY =
  "synthetic-ag-http-diagnostics-refresh-nolog-test-key-0001";

const harness = await createChatPipelineHarness("antigravity-refresh-nolog");
const { BaseExecutor, buildRequest, handleChat, resetStorage, seedApiKey, settingsDb } =
  harness;
const providersDb = await import("../../src/lib/db/providers.ts");
const db = await import("../../src/lib/db/antigravityHttpDiagnostics.ts");
const diagnosticsStorage =
  await import("../../src/lib/db/antigravityHttpDiagnosticsStorage.ts");
const { clearAntigravityProjectCache } =
  await import("../../open-sse/services/antigravityProjectBootstrap.ts");
const { seedAntigravityIdeVersionCache, seedAntigravityCliVersionCache } =
  await import("../../open-sse/services/antigravityVersion.ts");
const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.ts");
const { AntigravityExecutor } = await import("../../open-sse/executors/antigravity.ts");
const { POST: imagePOST } = await import("../../src/app/api/v1/images/generations/route.ts");

const AG_IMAGE_MODEL = "antigravity/gemini-3.1-flash-image";
const CHAT_MODEL = "antigravity/gemini-2.5-flash";

type FakeTokens = {
  initialAccess: string;
  refresh: string;
  refreshedAccess: string;
  rotatedRefresh: string;
  imagePrompt: string;
};

function makeFakeTokens(): FakeTokens {
  const suffix = crypto.randomUUID().slice(0, 8);
  return {
    initialAccess: `__FAKE_AG_INITIAL_ACCESS_${suffix}__`,
    refresh: `__FAKE_AG_REFRESH_${suffix}__`,
    refreshedAccess: `__FAKE_AG_REFRESHED_ACCESS_${suffix}__`,
    rotatedRefresh: `__FAKE_AG_ROTATED_REFRESH_${suffix}__`,
    imagePrompt: `__FAKE_AG_REFRESH_IMAGE_PROMPT_${suffix}__`,
  };
}

function jsonResponse(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function sseResponse(text: string) {
  return new Response(text, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function chatSse(chunk: string) {
  return `data: {"response":{"candidates":[{"content":{"parts":[{"text":${JSON.stringify(
    chunk
  )}}]},"finishReason":"STOP"}]}}\n\n`;
}

function imageJson() {
  return jsonResponse({
    response: {
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: "image/png", data: "ZWRpdGVk" } }],
          },
        },
      ],
    },
  });
}

function enableDiagnostics() {
  db.updateAntigravityHttpDiagnosticsConfig({ enabled: true, durationMinutes: 10 });
}

function resetDiagnostics() {
  const raw = diagnosticsStorage.getAntigravityHttpDiagnosticsStorage();
  raw.prepare("DELETE FROM antigravity_http_diagnostics_records").run();
}

function listAll(filters: Parameters<typeof db.listAntigravityHttpAttempts>[0] = {}) {
  return db.listAntigravityHttpAttempts(filters, { limit: 200, offset: 0 }).data;
}

function detailFor(id: string) {
  const record = db.getAntigravityHttpAttempt(id);
  assert.ok(record, `record ${id} must exist`);
  return record;
}

async function captureApplicationLogs<T>(fn: () => Promise<T>) {
  const logs: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  const push = (...args: unknown[]) => {
    logs.push(JSON.stringify(args));
  };
  console.log = push;
  console.warn = push;
  console.error = push;
  try {
    return { value: await fn(), logs };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
}

function assertNoSecretsInLogs(logs: string[], tokens: FakeTokens) {
  const allLogs = logs.join("\n");
  for (const secret of [
    tokens.initialAccess,
    tokens.refresh,
    tokens.refreshedAccess,
    tokens.rotatedRefresh,
    tokens.imagePrompt,
  ]) {
    assert.equal(allLogs.includes(secret), false, `application logs must not contain ${secret}`);
  }
}

function assertRecordHasNoFakeSecrets(record: unknown, tokens: FakeTokens) {
  const serialized = JSON.stringify(record);
  for (const secret of [
    tokens.initialAccess,
    tokens.refresh,
    tokens.refreshedAccess,
    tokens.rotatedRefresh,
    tokens.imagePrompt,
  ]) {
    assert.equal(serialized.includes(secret), false, `record must not contain ${secret}`);
  }
}

async function createAntigravityConnection(tokens: FakeTokens, options: { expiresAt: string }) {
  const connection = await providersDb.createProviderConnection({
    provider: "antigravity",
    authType: "oauth",
    name: `ag-refresh-${crypto.randomUUID().slice(0, 8)}`,
    email: `ag-refresh-${crypto.randomUUID().slice(0, 8)}@example.test`,
    accessToken: tokens.initialAccess,
    refreshToken: tokens.refresh,
    expiresAt: options.expiresAt,
    projectId: "project-refresh-nolog",
    providerSpecificData: { clientProfile: "ide" },
    isActive: true,
    testStatus: "active",
  });
  assert(connection && typeof connection.id === "string");
  return connection;
}

function expireNow() {
  return new Date(Date.now() - 60_000).toISOString();
}

function futureExpiry() {
  return new Date(Date.now() + 60 * 60 * 1_000).toISOString();
}

function installUpstreamMock(
  tokens: FakeTokens,
  {
    generateStatuses = [] as number[],
    image = false,
  }: {
    generateStatuses?: number[];
    image?: boolean;
  } = {}
) {
  const tokenRequests: string[] = [];
  const generateRequests: Array<{ authorization: string | null }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = request.url;
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      tokenRequests.push(await request.text().catch(() => ""));
      return jsonResponse({
        access_token: tokens.refreshedAccess,
        refresh_token: tokens.rotatedRefresh,
        expires_in: 3600,
        token_type: "Bearer",
      });
    }
    if (url.includes("streamGenerateContent") || url.includes(":generateContent")) {
      generateRequests.push({ authorization: request.headers.get("authorization") });
      const status = generateStatuses[generateRequests.length - 1];
      if (status === 401) {
        return jsonResponse(
          { error: { code: 401, message: "token expired", status: "UNAUTHENTICATED" } },
          401
        );
      }
      if (image) return imageJson();
      return sseResponse(chatSse("ok from refreshed token"));
    }
    throw new Error(`Unexpected external fetch in refresh-noLog test: ${url}`);
  }) as typeof fetch;
  return {
    tokenRequests,
    generateRequests,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

function imageRequest(body: Record<string, unknown>, headers: Record<string, string>) {
  return new Request("http://localhost/api/v1/images/generations", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function requestCorrelationId(response: Response, fallback: string): string {
  return response.headers.get("x-correlation-id") || fallback;
}

test.beforeEach(async () => {
  BaseExecutor.RETRY_CONFIG.delayMs = 0;
  process.env.ANTIGRAVITY_CREDITS = "off";
  await resetStorage();
  await settingsDb.updateSettings({ requestRetry: 0, maxRetryIntervalSec: 0 });
  clearAntigravityProjectCache();
  seedAntigravityIdeVersionCache("2026.12.29-refresh-nolog-test");
  seedAntigravityCliVersionCache("2026.12.29-refresh-nolog-test");
  resetDiagnostics();
});

test.afterEach(() => {
  clearAntigravityProjectCache();
  delete process.env.ANTIGRAVITY_CREDITS;
});

test.after(async () => {
  await harness.cleanup();
  if (originalPostUsageRefreshDelay === undefined) {
    delete process.env.PROVIDER_LIMITS_POST_USAGE_REFRESH_DELAY_MS;
  } else {
    process.env.PROVIDER_LIMITS_POST_USAGE_REFRESH_DELAY_MS = originalPostUsageRefreshDelay;
  }
});

test("chat API-key no_log: proactive refresh is a skipped noLog record linked to the request", async () => {
  enableDiagnostics();
  const tokens = makeFakeTokens();
  const connection = await createAntigravityConnection(tokens, { expiresAt: expireNow() });
  const apiKey = await seedApiKey({ name: "ag-refresh-nolog-key", noLog: true });
  const upstream = installUpstreamMock(tokens);

  try {
    const { value: response, logs } = await captureApplicationLogs(() =>
      handleChat(
        buildRequest({
          authKey: apiKey.key,
          headers: { "x-correlation-id": "corr-chat-refresh-api-key-no-log" },
          body: {
            model: CHAT_MODEL,
            stream: false,
            messages: [{ role: "user", content: "hello" }],
          },
        })
      )
    );
    const requestLogicalId = requestCorrelationId(response, "corr-chat-refresh-api-key-no-log");
    const bodyText = await response.text();
    assert.equal(response.status, 200, bodyText);
    assert.match(bodyText, /ok from refreshed token/);
    assert.equal(upstream.tokenRequests.length, 1);
    assert.equal(upstream.generateRequests[0]?.authorization, `Bearer ${tokens.refreshedAccess}`);

    const refreshRecords = listAll({
      operations: ["oauth_refresh"],
      connectionIds: [connection.id],
    });
    assert.equal(refreshRecords.length, 1);
    const refresh = detailFor(refreshRecords[0].id);
    assert.equal(refresh.operation, "oauth_refresh");
    assert.equal(refresh.provider, "antigravity");
    assert.equal(refresh.connectionId, connection.id);
    assert.equal(refresh.model, "gemini-2.5-flash");
    assert.equal(refresh.noLog, true);
    assert.equal(refresh.state, "skipped");
    assert.equal(refresh.background, false);
    assert.equal(refresh.logicalId, requestLogicalId);
    assert.equal(refresh.url, null);
    assert.equal(refresh.requestHeaders, null);
    assert.equal(refresh.requestBody, null);
    assert.equal(refresh.responseHeaders, null);
    assert.equal(refresh.responseBody, null);
    assert.equal(refresh.responseFragments, null);
    assert.equal(refresh.error, null);

    const allRecords = listAll({ connectionIds: [connection.id] });
    assert.ok(allRecords.length >= 2, "refresh and generation attempts were recorded");
    for (const summary of allRecords) {
      const record = detailFor(summary.id);
      assert.equal(record.noLog, true, `${record.operation} must inherit noLog`);
      assert.equal(record.state, "skipped");
      assertRecordHasNoFakeSecrets(record, tokens);
    }
    assertNoSecretsInLogs(logs, tokens);
  } finally {
    upstream.restore();
  }
});

test("chat x-omniroute-no-log header: proactive refresh is a skipped noLog record linked to the request", async () => {
  enableDiagnostics();
  const tokens = makeFakeTokens();
  const connection = await createAntigravityConnection(tokens, { expiresAt: expireNow() });
  const apiKey = await seedApiKey({ name: "ag-refresh-header-key" });
  const upstream = installUpstreamMock(tokens);

  try {
    const { value: response, logs } = await captureApplicationLogs(() =>
      handleChat(
        buildRequest({
          authKey: apiKey.key,
          headers: {
            "x-omniroute-no-log": "true",
            "x-correlation-id": "corr-chat-refresh-header-no-log",
          },
          body: {
            model: CHAT_MODEL,
            stream: false,
            messages: [{ role: "user", content: "hello" }],
          },
        })
      )
    );
    const requestLogicalId = requestCorrelationId(response, "corr-chat-refresh-header-no-log");
    const bodyText = await response.text();
    assert.equal(response.status, 200, bodyText);

    const refreshRecords = listAll({
      operations: ["oauth_refresh"],
      connectionIds: [connection.id],
    });
    assert.equal(refreshRecords.length, 1);
    const refresh = detailFor(refreshRecords[0].id);
    assert.equal(refresh.noLog, true);
    assert.equal(refresh.state, "skipped");
    assert.equal(refresh.background, false);
    assert.equal(refresh.logicalId, requestLogicalId);
    assert.equal(refresh.url, null);
    assert.equal(refresh.requestHeaders, null);
    assert.equal(refresh.requestBody, null);
    assert.equal(refresh.responseHeaders, null);
    assert.equal(refresh.responseBody, null);
    assert.equal(refresh.error, null);
    assertRecordHasNoFakeSecrets(refresh, tokens);

    for (const summary of listAll({ connectionIds: [connection.id] })) {
      const record = detailFor(summary.id);
      assert.equal(record.noLog, true, `${record.operation} must inherit noLog`);
      assertRecordHasNoFakeSecrets(record, tokens);
    }
    assertNoSecretsInLogs(logs, tokens);
  } finally {
    upstream.restore();
  }
});

test("chat without noLog stores unmasked fake refresh values and links them to the request", async () => {
  enableDiagnostics();
  const tokens = makeFakeTokens();
  const connection = await createAntigravityConnection(tokens, { expiresAt: expireNow() });
  const apiKey = await seedApiKey({ name: "ag-refresh-full-key" });
  const upstream = installUpstreamMock(tokens);

  try {
    const { value: response, logs } = await captureApplicationLogs(() =>
      handleChat(
        buildRequest({
          authKey: apiKey.key,
          headers: { "x-correlation-id": "corr-chat-refresh-full" },
          body: {
            model: CHAT_MODEL,
            stream: false,
            messages: [{ role: "user", content: "hello" }],
          },
        })
      )
    );
    const requestLogicalId = requestCorrelationId(response, "corr-chat-refresh-full");
    const bodyText = await response.text();
    assert.equal(response.status, 200, bodyText);

    const refreshRecords = listAll({
      operations: ["oauth_refresh"],
      connectionIds: [connection.id],
    });
    assert.equal(refreshRecords.length, 1);
    const refresh = detailFor(refreshRecords[0].id);
    assert.equal(refresh.noLog, false);
    assert.equal(refresh.state, "complete");
    assert.equal(refresh.background, false);
    assert.equal(refresh.logicalId, requestLogicalId);
    assert.equal(refresh.url, "https://oauth2.googleapis.com/token");
    assert.equal(refresh.requestBody?.includes(`refresh_token=${tokens.refresh}`), true);
    assert.equal(refresh.requestBody?.includes("client_secret="), true);
    assert.equal(refresh.responseBody?.includes(tokens.refreshedAccess), true);
    assert.equal(refresh.responseBody?.includes(tokens.rotatedRefresh), true);
    assertNoSecretsInLogs(logs, tokens);
  } finally {
    upstream.restore();
  }
});

test("reactive chat refresh after a 401 inherits noLog and the request logical id", async () => {
  enableDiagnostics();
  const tokens = makeFakeTokens();
  const connection = await createAntigravityConnection(tokens, { expiresAt: futureExpiry() });
  const apiKey = await seedApiKey({ name: "ag-refresh-reactive-key", noLog: true });
  const upstream = installUpstreamMock(tokens, { generateStatuses: [401] });

  try {
    const { value: response, logs } = await captureApplicationLogs(() =>
      handleChat(
        buildRequest({
          authKey: apiKey.key,
          headers: { "x-correlation-id": "corr-chat-refresh-reactive-no-log" },
          body: {
            model: CHAT_MODEL,
            stream: false,
            messages: [{ role: "user", content: "hello" }],
          },
        })
      )
    );
    const requestLogicalId = requestCorrelationId(response, "corr-chat-refresh-reactive-no-log");
    const bodyText = await response.text();
    assert.equal(response.status, 200, bodyText);
    assert.match(bodyText, /ok from refreshed token/);
    assert.equal(upstream.generateRequests.length, 2, "a 401 must refresh and retry once");
    assert.equal(upstream.tokenRequests.length, 1);
    assert.equal(upstream.generateRequests[0]?.authorization, `Bearer ${tokens.initialAccess}`);
    assert.equal(upstream.generateRequests[1]?.authorization, `Bearer ${tokens.refreshedAccess}`);

    const refreshRecords = listAll({
      operations: ["oauth_refresh"],
      connectionIds: [connection.id],
    });
    assert.equal(refreshRecords.length, 1);
    const refresh = detailFor(refreshRecords[0].id);
    assert.equal(refresh.noLog, true);
    assert.equal(refresh.state, "skipped");
    assert.equal(refresh.background, false);
    assert.equal(refresh.logicalId, requestLogicalId);
    assert.equal(refresh.url, null);
    assert.equal(refresh.requestHeaders, null);
    assert.equal(refresh.requestBody, null);
    assert.equal(refresh.responseHeaders, null);
    assert.equal(refresh.responseBody, null);
    assert.equal(refresh.error, null);
    for (const summary of listAll({ connectionIds: [connection.id] })) {
      const record = detailFor(summary.id);
      assert.equal(record.noLog, true, `${record.operation} must inherit noLog`);
      assertRecordHasNoFakeSecrets(record, tokens);
    }
    assertNoSecretsInLogs(logs, tokens);
  } finally {
    upstream.restore();
  }
});

test("standalone background Antigravity refresh uses an explicit background context without noLog", async () => {
  enableDiagnostics();
  const tokens = makeFakeTokens();
  const connection = await createAntigravityConnection(tokens, { expiresAt: expireNow() });
  const upstream = installUpstreamMock(tokens);

  try {
    await checkAndRefreshToken("antigravity", {
      connectionId: connection.id,
      accessToken: tokens.initialAccess,
      refreshToken: tokens.refresh,
      expiresAt: expireNow(),
      projectId: "project-refresh-nolog",
      providerSpecificData: { clientProfile: "ide" },
    });
    assert.equal(upstream.tokenRequests.length, 1);

    const refreshRecords = listAll({
      operations: ["oauth_refresh"],
      connectionIds: [connection.id],
    });
    assert.equal(refreshRecords.length, 1);
    const refresh = detailFor(refreshRecords[0].id);
    assert.equal(refresh.noLog, false);
    assert.equal(refresh.state, "complete");
    assert.equal(refresh.background, true);
    assert.equal(refresh.url, "https://oauth2.googleapis.com/token");
    assert.equal(refresh.requestBody?.includes(`refresh_token=${tokens.refresh}`), true);
    assert.equal(refresh.responseBody?.includes(tokens.refreshedAccess), true);
  } finally {
    upstream.restore();
  }
});

test("reactive streaming chat refresh after a 401 honors x-omniroute-no-log", async () => {
  enableDiagnostics();
  const tokens = makeFakeTokens();
  const connection = await createAntigravityConnection(tokens, { expiresAt: futureExpiry() });
  const apiKey = await seedApiKey({ name: "ag-refresh-stream-key" });
  const upstream = installUpstreamMock(tokens, { generateStatuses: [401] });

  try {
    const { value: response, logs } = await captureApplicationLogs(() =>
      handleChat(
        buildRequest({
          authKey: apiKey.key,
          headers: {
            "x-omniroute-no-log": "true",
            "x-correlation-id": "corr-chat-refresh-stream-no-log",
          },
          body: {
            model: CHAT_MODEL,
            stream: true,
            messages: [{ role: "user", content: "hello" }],
          },
        })
      )
    );
    const requestLogicalId = requestCorrelationId(response, "corr-chat-refresh-stream-no-log");
    const bodyText = await response.text();
    assert.equal(response.status, 200, bodyText);
    assert.match(bodyText, /ok from refreshed token/);
    assert.equal(upstream.generateRequests.length, 2, "a 401 must refresh and retry once");
    assert.equal(upstream.tokenRequests.length, 1);

    const refreshRecords = listAll({
      operations: ["oauth_refresh"],
      connectionIds: [connection.id],
    });
    assert.equal(refreshRecords.length, 1);
    const refresh = detailFor(refreshRecords[0].id);
    assert.equal(refresh.noLog, true);
    assert.equal(refresh.state, "skipped");
    assert.equal(refresh.background, false);
    assert.equal(refresh.logicalId, requestLogicalId);
    assert.equal(refresh.url, null);
    assert.equal(refresh.requestBody, null);
    assert.equal(refresh.responseBody, null);
    for (const summary of listAll({ connectionIds: [connection.id] })) {
      const record = detailFor(summary.id);
      assert.equal(record.noLog, true, `${record.operation} must inherit noLog`);
      assertRecordHasNoFakeSecrets(record, tokens);
    }
    assertNoSecretsInLogs(logs, tokens);
  } finally {
    upstream.restore();
  }
});

test("standalone AntigravityExecutor refresh uses an explicit background context", async () => {
  enableDiagnostics();
  const tokens = makeFakeTokens();
  const connection = await createAntigravityConnection(tokens, { expiresAt: expireNow() });
  const upstream = installUpstreamMock(tokens);

  try {
    const result = await new AntigravityExecutor().refreshCredentials(
      {
        connectionId: connection.id,
        accessToken: tokens.initialAccess,
        refreshToken: tokens.refresh,
        projectId: "project-refresh-nolog",
        providerSpecificData: { clientProfile: "ide" },
      } as never,
      null
    );
    assert.equal(result?.accessToken, tokens.refreshedAccess);
    assert.equal(upstream.tokenRequests.length, 1);

    const refreshRecords = listAll({
      operations: ["oauth_refresh"],
      connectionIds: [connection.id],
    });
    assert.equal(refreshRecords.length, 1);
    const refresh = detailFor(refreshRecords[0].id);
    assert.equal(refresh.noLog, false);
    assert.equal(refresh.state, "complete");
    assert.equal(refresh.background, true);
    assert.equal(refresh.logicalId.length > 0, true);
    assert.equal(refresh.requestBody?.includes(`refresh_token=${tokens.refresh}`), true);
    assert.equal(refresh.responseBody?.includes(tokens.refreshedAccess), true);
  } finally {
    upstream.restore();
  }
});

test("image generation request-time refresh honors x-omniroute-no-log header", async () => {
  enableDiagnostics();
  const tokens = makeFakeTokens();
  const connection = await createAntigravityConnection(tokens, { expiresAt: expireNow() });
  const apiKey = await seedApiKey({ name: "ag-refresh-image-header-key" });
  const upstream = installUpstreamMock(tokens, { image: true });
  const correlationId = "corr-image-refresh-header-no-log";

  try {
    const { value: response, logs } = await captureApplicationLogs(() =>
      imagePOST(
        imageRequest(
          { model: AG_IMAGE_MODEL, prompt: tokens.imagePrompt },
          {
            authorization: `Bearer ${apiKey.key}`,
            "x-omniroute-no-log": "true",
            "x-correlation-id": correlationId,
          }
        )
      )
    );
    const bodyText = await response.text();
    assert.equal(response.status, 200, bodyText);
    assert.equal(upstream.tokenRequests.length, 1, "the expired image token must refresh");

    const refreshRecords = listAll({
      operations: ["oauth_refresh"],
      connectionIds: [connection.id],
    });
    assert.equal(refreshRecords.length, 1);
    const refresh = detailFor(refreshRecords[0].id);
    assert.equal(refresh.noLog, true);
    assert.equal(refresh.state, "skipped");
    assert.equal(refresh.background, false);
    assert.equal(refresh.logicalId, correlationId);
    assert.equal(refresh.url, null);
    assert.equal(refresh.requestBody, null);
    assert.equal(refresh.responseBody, null);
    for (const summary of listAll({ connectionIds: [connection.id] })) {
      const record = detailFor(summary.id);
      assert.equal(record.noLog, true, `${record.operation} must inherit noLog`);
      assertRecordHasNoFakeSecrets(record, tokens);
    }
    assertNoSecretsInLogs(logs, tokens);
  } finally {
    upstream.restore();
  }
});

test("image generation request-time refresh honors API-key no_log", async () => {
  enableDiagnostics();
  const tokens = makeFakeTokens();
  const connection = await createAntigravityConnection(tokens, { expiresAt: expireNow() });
  const apiKey = await seedApiKey({ name: "ag-refresh-image-nolog-key", noLog: true });
  const upstream = installUpstreamMock(tokens, { image: true });
  const correlationId = "corr-image-refresh-api-key-no-log";

  try {
    const { value: response, logs } = await captureApplicationLogs(() =>
      imagePOST(
        imageRequest(
          { model: AG_IMAGE_MODEL, prompt: tokens.imagePrompt },
          {
            authorization: `Bearer ${apiKey.key}`,
            "x-correlation-id": correlationId,
          }
        )
      )
    );
    const bodyText = await response.text();
    assert.equal(response.status, 200, bodyText);
    assert.equal(upstream.tokenRequests.length, 1, "the expired image token must refresh");
    assert.equal(upstream.generateRequests[0]?.authorization, `Bearer ${tokens.refreshedAccess}`);

    const refreshRecords = listAll({
      operations: ["oauth_refresh"],
      connectionIds: [connection.id],
    });
    assert.equal(refreshRecords.length, 1);
    const refresh = detailFor(refreshRecords[0].id);
    assert.equal(refresh.noLog, true);
    assert.equal(refresh.state, "skipped");
    assert.equal(refresh.background, false);
    assert.equal(refresh.logicalId, correlationId);
    assert.equal(refresh.url, null);
    assert.equal(refresh.requestHeaders, null);
    assert.equal(refresh.requestBody, null);
    assert.equal(refresh.responseHeaders, null);
    assert.equal(refresh.responseBody, null);
    assert.equal(refresh.error, null);

    const imageRecords = listAll({
      operations: ["image_generation"],
      connectionIds: [connection.id],
    });
    assert.equal(imageRecords.length, 1);
    const image = detailFor(imageRecords[0].id);
    assert.equal(image.noLog, true);
    assert.equal(image.state, "skipped");
    assert.equal(image.logicalId, correlationId);
    for (const summary of listAll({ connectionIds: [connection.id] })) {
      const record = detailFor(summary.id);
      assert.equal(record.noLog, true, `${record.operation} must inherit noLog`);
      assertRecordHasNoFakeSecrets(record, tokens);
    }
    assertNoSecretsInLogs(logs, tokens);
  } finally {
    upstream.restore();
  }
});
